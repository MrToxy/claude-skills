import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query, type McpSdkServerConfigWithInstance, type Options, type SDKUserMessage, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { lintHook } from "./conventions.ts";
import { checkWrites, snapshot, workspaceRepos, writeGuard } from "./guard.ts";
import { busy, event, line, scope, trace } from "./ledger.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type AgentSpec = { model: string; effort: Effort };
export type Stage =
  | "extract" | "preflight" | "bootstrap" | "review-rules" | "implement" | "fix-gate" | "fix" | "simplify" | "classify"
  | "simplify-net" | "review" | "prove" | "confirm" | "tiebreak" | "conventions" | "conventions-build" | "verify" | "look" | "evidence" | "demo" | "pr" | "plan" | "local-stack" | "contract"
  | "repos";
// One agent: agents/<name>.md, its frontmatter plus its body as the prompt.
export type Role = {
  name: string;
  purpose: string;
  models: AgentSpec[];
  tools?: string[]; // as in a Claude Code agent: built-in tools plus mcp__factory__* (state.ts runTools); omitted = all built-ins
  skills?: string[];
  definition?: string; // run a ~/.claude/agents/<name>.md definition as the session
  prompt: string; // the body, with {{var}} placeholders the stage fills
};
export type Agents = Record<Stage, Role>;

export type AgentCall<T> = {
  role: Role;
  spec?: AgentSpec; // which of the role's models; the first by default
  label: string;
  vars?: Record<string, string>; // fills the role's {{var}} placeholders
  cwd: string;
  schema?: z.ZodType<T>;
  mcpServers?: Record<string, McpSdkServerConfigWithInstance>;
  hooks?: Options["hooks"]; // SDK callbacks run even with disableAllHooks
  resume?: string; // a Claude session to continue, e.g. the last attempt at the same red gate
  editsHarness?: boolean; // the local-stack stage: may write the repo's harness (src/guard.ts PROTECTED_DIRS)
};
export type AgentResult<T> = { text: string; data: T; sessionId: string | null };
// Tokens across every model the call used; cost is the SDK's API-price estimate, null for Codex (no price reported).
// unsandboxed: Bash calls the agent ran with the sandbox turned off (dangerouslyDisableSandbox).
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number | null; tools: number; unsandboxed: number };
type Ran = { text: string; data: unknown; sessionId: string | null; usage: Usage };

// Agent calls running now, each with the function that stops it. stopAgents stops them all and fails every later
// call with the reason (the time budget): the run stops, resumable.
const running = new Set<() => void>();
let stopped: string | null = null;

export function stopAgents(reason: string): void {
  stopped = reason;
  for (const stop of running) stop();
}

// Runs one stage agent on Claude (Agent SDK) or Codex (`codex exec`), chosen by the spec's model.
export async function runAgent<T = undefined>(call: AgentCall<T>): Promise<AgentResult<T>> {
  if (stopped) throw new Error(stopped);
  const spec = call.spec ?? call.role.models[0];
  const prompt = `${repoRules({ cwd: call.cwd })}${render({ role: call.role, vars: call.vars ?? {} })}`;
  const before = snapshot({ cwd: call.cwd, editsHarness: call.editsHarness });
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const t0 = Date.now();
  const summary = { type: "agent", id, label: call.label, agent: call.role.name, model: spec.model, effort: spec.effort, ...scope };
  event({ ...summary, status: "start" });
  trace(id, { type: "prompt", text: prompt });
  let result: Awaited<ReturnType<typeof runClaude>>;
  try {
    result = isCodex(spec)
      ? await runCodex({ ...call, spec, prompt, traceId: id })
      : await runClaude({
          ...call, spec, prompt, traceId: id,
          hooks: {
            ...call.hooks,
            PreToolUse: [writeGuard({ cwd: call.cwd, editsHarness: call.editsHarness }), ...(call.hooks?.PreToolUse ?? [])],
            PostToolUse: [lintHook({ cwd: call.cwd }), ...(call.hooks?.PostToolUse ?? [])],
          },
        });
  } catch (error) {
    event({ ...summary, status: "failed", ms: Date.now() - t0, error: (stopped ?? String(error)).slice(0, 500) });
    throw stopped ? new Error(stopped) : error;
  }
  event({ ...summary, status: "done", ms: Date.now() - t0, usage: result.usage });
  trace(id, { type: "end", text: result.text, usage: result.usage });
  checkWrites({ cwd: call.cwd, before, label: call.label, editsHarness: call.editsHarness });
  if (!call.schema) return { ...result, data: undefined as T };
  // An agent definition can answer in prose around the JSON instead of through structured output.
  const parsed = call.schema.safeParse(result.data ?? lastJson(result.text));
  if (!parsed.success) throw new Error(`${call.label}: output does not match the schema: ${parsed.error.message}\n${result.text.slice(-1500)}`);
  return { ...result, data: parsed.data };
}

// An agent in a workspace is in no repo: Codex finds no AGENTS.md from there, and Claude sees a repo's CLAUDE.md only
// once it reads a file in it. So each run repo's CLAUDE.md and AGENTS.md go up front, by name; an AGENTS.md that is
// the CLAUDE.md (a link, a copy) once.
function repoRules({ cwd }: { cwd: string }): string {
  const texts = new Map<string, string>();
  for (const file of workspaceRepos({ cwd }).flatMap((name) => ["CLAUDE.md", "AGENTS.md"].map((f) => `${name}/${f}`))) {
    const text = existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), "utf8").trim() : "";
    if (text && ![...texts.values()].includes(text)) texts.set(file, text);
  }
  return [...texts].map(([file, text]) => `<repo-rules file="${file}">\n${text}\n</repo-rules>\n\n`).join("");
}

// Every {{var}} in the body must be given; a typo in either place fails before the agent runs.
function render({ role, vars }: { role: Role; vars: Record<string, string> }): string {
  const missing = [...role.prompt.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).filter((v) => !(v in vars));
  if (missing.length) throw new Error(`agents/${role.name}.md: no value for ${[...new Set(missing)].map((v) => `{{${v}}}`).join(", ")}`);
  return role.prompt.replace(/\{\{(\w+)\}\}/g, (_, v: string) => vars[v]);
}

function lastJson(text: string): unknown {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].map((m) => m[1]);
  for (const candidate of [blocks.at(-1), text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try {
      if (candidate) return JSON.parse(candidate);
    } catch {}
  }
  return undefined;
}

function isCodex(spec: AgentSpec): boolean {
  return spec.model === "codex" || spec.model.startsWith("codex:");
}

// Sessions a resumed run picks back up, by label: Claude agents that were killed mid-turn.
const interrupted = new Map<string, string>();

export function resumeSessions(sessions: Map<string, string>): void {
  for (const [label, id] of sessions) interrupted.set(label, id);
}

const CONTEXT_WINDOW = 150_000;

// Subscription auth only: the API key is stripped and the session must report no key source.
const SUBSCRIPTION_SOURCES = new Set(["none", "oauth", "/login managed key"]);

type Resolved<T> = AgentCall<T> & { spec: AgentSpec; prompt: string; traceId: string };

async function runClaude<T>(call: Resolved<T>): Promise<Ran> {
  // Every turn resends the whole context, so a session that grows to the model's window (about 1M) pays for it on each
  // call; compacting at CONTEXT_WINDOW caps that. 100k is the floor Claude Code accepts.
  // No MCP server but the factory's own: the operator's (plugins, claude.ai connectors) put ~65k tokens of tool
  // definitions into every turn of every agent, and none of them needs one.
  const env: Record<string, string | undefined> = {
    ...process.env,
    MCP_TOOL_TIMEOUT: "86400000",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(CONTEXT_WINDOW),
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  };
  delete env.ANTHROPIC_API_KEY;
  const { skills, definition, tools } = call.role;
  const builtIn = tools?.filter((t) => !t.startsWith("mcp__"));
  let text = "";
  let data: unknown;
  let sessionId: string | null = null;
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, tools: 0, unsandboxed: 0 };
  const tally: Tally = new Map();
  const resume = interrupted.get(call.label);
  interrupted.delete(call.label);
  const abort = new AbortController();
  const stop = () => abort.abort();
  running.add(stop);
  const input = inbox({ label: call.label, prompt: resume ? `You were interrupted mid-task; your work so far is still in the worktree. Continue where you left off. The task:\n\n${call.prompt}` : call.prompt });
  try {
    for await (const m of query({
      prompt: input.messages,
      options: {
        resume: resume ?? call.resume,
        abortController: abort,
        model: call.spec.model,
        effort: call.spec.effort,
        cwd: call.cwd,
        env,
        // Personal hooks (second brain, Orca) stay out of factory sessions.
        settings: { disableAllHooks: true },
        skills,
        ...(definition ? agentSession(definition) : { settingSources: ["user", "project"] as SettingSource[] }),
        hooks: call.hooks,
        mcpServers: call.mcpServers ?? {},
        strictMcpConfig: true,
        // `tools` limits the built-ins only; an MCP tool is reachable when allowed. Skills need the Skill tool.
        allowedTools: tools?.filter((t) => t.startsWith("mcp__")),
        ...(builtIn && !definition ? { tools: skills ? [...builtIn, "Skill"] : builtIn } : {}),
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        disallowedTools: ["Bash(git push:*)", "Bash(git commit:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)"],
        outputFormat: call.schema ? { type: "json_schema", schema: jsonSchema(call.schema) } : undefined,
      },
    })) {
      if (m.type === "system" && m.subtype === "init") {
        sessionId = m.session_id;
        event({ type: "session", label: call.label, sessionId, model: call.spec.model, effort: call.spec.effort, resumed: Boolean(resume) });
        if (!SUBSCRIPTION_SOURCES.has(m.apiKeySource))
          throw new Error(`${call.label}: Claude session uses ${m.apiKeySource}, not the subscription. Unset it and rerun.`);
      }
      busy({ detail: `${call.label}${tally.size ? ` · ${tallyText(tally)}` : ""}` });
      if (m.type === "assistant")
        for (const block of m.message.content) {
          if (block.type !== "tool_use") continue;
          const unsandboxed = block.name === "Bash" && (block.input as { dangerouslyDisableSandbox?: boolean }).dangerouslyDisableSandbox === true;
          count({ tally, name: block.name });
          if (unsandboxed) line(`  [${call.label}] ⚠ a command ran with the sandbox off: ${clip(String((block.input as { command?: unknown }).command ?? ""), 100)}`);
          usage.tools++;
          if (unsandboxed) usage.unsandboxed++;
          trace(call.traceId, { type: "tool", id: block.id, name: block.name, input: block.input, unsandboxed });
        }
      if (m.type === "user" && Array.isArray(m.message.content))
        for (const block of m.message.content)
          if (block.type === "tool_result") trace(call.traceId, { type: "result", id: block.tool_use_id, error: Boolean(block.is_error), output: toolText(block.content) });
      if (m.type === "result") {
        // Cumulative for the query, so the last result is the total; modelUsage includes subagents.
        const models = Object.values(m.modelUsage ?? {});
        Object.assign(usage, {
          input: models.reduce((s, u) => s + u.inputTokens, 0),
          output: models.reduce((s, u) => s + u.outputTokens, 0),
          cacheRead: models.reduce((s, u) => s + u.cacheReadInputTokens, 0),
          cacheWrite: models.reduce((s, u) => s + u.cacheCreationInputTokens, 0),
          costUsd: m.total_cost_usd,
        });
        if (m.subtype !== "success") throw new Error(`${call.label}: agent ended with ${m.subtype}`);
        text = m.result;
        data = m.structured_output;
        event({ type: "session-end", label: call.label, sessionId });
        input.close();
      }
    }
  } finally {
    running.delete(stop);
    input.close();
  }
  return { text, data, sessionId, usage };
}

function toolText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content.map((c: { type?: string; text?: string }) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
}

// Messages from the page, for the live Claude sessions by label. One sent to "all" while none is live waits in
// `queued` for the next Claude agent that starts; one for a session that has ended reaches no one. Codex runs one prompt, so it never gets one.
const live = new Map<string, (message: string) => void>();
const queued: string[] = [];

// Hands a message to the live session it names ("all" = every one, queued when none is). Returns who got it.
export function steer({ message, to }: { message: string; to: string }): string[] {
  const targets = to === "all" ? [...live.keys()] : live.has(to) ? [to] : [];
  if (!targets.length && to === "all") queued.push(message);
  for (const label of targets) live.get(label)?.(message);
  return targets;
}

// The prompt as a stream: the task, then each message from the page, which the agent reads once its running
// tool calls finish. Closed when the session ends; what it never read goes back to `queued`.
function inbox({ label, prompt }: { label: string; prompt: string }): { messages: AsyncGenerator<SDKUserMessage>; close: () => void } {
  const waiting = queued.splice(0);
  let wake = () => {};
  let closed = false;
  live.set(label, (message) => {
    waiting.push(message);
    wake();
  });
  async function* messages(): AsyncGenerator<SDKUserMessage> {
    yield user(prompt);
    while (!closed) {
      const message = waiting.shift();
      if (message === undefined) await new Promise<void>((resolve) => (wake = resolve));
      else {
        line(`  [${label}] ✉ ${message}`);
        yield user(`Message from the operator, mid-task:\n\n${message}`);
      }
    }
  }
  return {
    messages: messages(),
    close: () => {
      if (closed) return;
      closed = true;
      live.delete(label);
      queued.push(...waiting.splice(0));
      wake();
    },
  };
}

function user(text: string): SDKUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
}

// codex exec has no stall watchdog (one hung 7 h in an eval): no event for this long → kill, retry once.
const CODEX_IDLE_MS = 20 * 60_000;

async function runCodex<T>(call: Resolved<T>): Promise<Ran> {
  try {
    return await runCodexOnce(call);
  } catch (error) {
    if (!(error instanceof CodexStalled)) throw error;
    line(`  [${call.label}] ${error.message}; retrying once`);
    return runCodexOnce(call);
  }
}

class CodexStalled extends Error {}

async function runCodexOnce<T>(call: Resolved<T>): Promise<Ran> {
  if (call.mcpServers || call.role.skills || call.role.definition || call.role.tools?.some((t) => t.startsWith("mcp__")) || call.hooks)
    throw new Error(`${call.label}: Codex cannot run SDK tools, skills, agents or hooks; give this stage a Claude model.`);
  const dir = mkdtempSync(join(tmpdir(), "factory-codex-"));
  const last = join(dir, "last.txt");
  const model = call.spec.model.split(":")[1];
  const args = [
    "exec", "--json", "--skip-git-repo-check", "-C", call.cwd, "-o", last,
    // Codex's sandbox is all or nothing: any tool that edits files → workspace-write.
    "-s", !call.role.tools || call.role.tools.some((t) => ["Edit", "Write", "NotebookEdit"].includes(t)) ? "workspace-write" : "read-only",
    "-c", `model_reasoning_effort="${codexEffort(call.spec.effort)}"`,
    ...(model ? ["-m", model] : []),
  ];
  if (call.schema) {
    const schemaFile = join(dir, "schema.json");
    writeFileSync(schemaFile, JSON.stringify(strict(jsonSchema(call.schema))));
    args.push("--output-schema", schemaFile);
  }
  let sessionId: string | null = null;
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null, tools: 0, unsandboxed: 0 };
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn("codex", [...args, "-"], { cwd: call.cwd, stdio: ["pipe", "pipe", "inherit"], detached: true });
    child.stdin.end(call.prompt);
    let buffer = "";
    let idle = setTimeout(stall, CODEX_IDLE_MS);
    function stall() {
      process.kill(-child.pid!, "SIGKILL"); // the whole group: a stalled pnpm/tsc under Codex dies too
      reject(new CodexStalled(`codex exec stalled: no output for ${CODEX_IDLE_MS / 60_000} min`));
    }
    const stop = () => {
      process.kill(-child.pid!, "SIGKILL");
      reject(new Error("stopped"));
    };
    running.add(stop);
    child.stdout.on("data", (chunk: Buffer) => {
      clearTimeout(idle);
      idle = setTimeout(stall, CODEX_IDLE_MS);
      busy({ detail: call.label });
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const event = safeJson(raw) as CodexEvent | null;
        if (event?.type === "thread.started") sessionId = event.thread_id ?? null;
        if (event?.type === "item.completed" && event.item) codexItem({ call, item: event.item, usage });
        if (event?.type === "turn.completed" && event.usage) {
          // Codex counts cached tokens inside input_tokens.
          usage.input += event.usage.input_tokens - (event.usage.cached_input_tokens ?? 0);
          usage.cacheRead += event.usage.cached_input_tokens ?? 0;
          usage.output += event.usage.output_tokens;
        }
      }
    });
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(idle);
      running.delete(stop);
      resolve(status ?? 1);
    });
  });
  if (code !== 0) throw new Error(`${call.label}: codex exec exited ${code}`);
  const text = readFileSync(last, "utf8");
  return { text, data: call.schema ? JSON.parse(text) : undefined, sessionId, usage };
}

// The terminal gets what an agent has done so far, as counts on the spinner line; each call's inputs and outputs
// are in its trace file (.factory/trace/), never on the terminal.
type Tally = Map<string, number>;
const KINDS: Record<string, [string, string]> = {
  Read: ["file read", "files read"], Grep: ["search", "searches"], Glob: ["search", "searches"], Bash: ["command", "commands"], shell: ["command", "commands"],
  Edit: ["edit", "edits"], Write: ["edit", "edits"], MultiEdit: ["edit", "edits"],
};

function count({ tally, name }: { tally: Tally; name: string }): void {
  const kind = KINDS[name];
  if (kind) tally.set(kind[1], (tally.get(kind[1]) ?? 0) + 1);
}

function tallyText(tally: Tally): string {
  const one = Object.fromEntries(Object.values(KINDS).map(([singular, plural]) => [plural, singular]));
  return [...tally].map(([plural, n]) => `${n} ${n === 1 ? one[plural] : plural}`).join(" · ");
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

type CodexItem = { id?: string; type?: string; command?: string; aggregated_output?: string; exit_code?: number | null; changes?: unknown; query?: string; server?: string; tool?: string; arguments?: unknown; result?: unknown };
type CodexEvent = { type?: string; thread_id?: string; item?: CodexItem; usage?: { input_tokens: number; cached_input_tokens?: number; output_tokens: number } };

// A finished Codex item as a tool call in the trace: a shell command, a file edit, an MCP call, a web search.
function codexItem({ call, item, usage }: { call: Resolved<unknown>; item: CodexItem; usage: Usage }): void {
  const tool = ({ command_execution: "shell", file_change: "edit", mcp_tool_call: "mcp", web_search: "web_search" } as Record<string, string>)[item.type ?? ""];
  if (!tool) return;
  usage.tools++;
  const id = item.id ?? String(usage.tools);
  const input = tool === "shell" ? item.command : tool === "edit" ? item.changes : tool === "mcp" ? { server: item.server, tool: item.tool, arguments: item.arguments } : item.query;
  trace(call.traceId, { type: "tool", id, name: tool, input });
  trace(call.traceId, { type: "result", id, error: item.exit_code != null && item.exit_code !== 0, output: tool === "shell" ? item.aggregated_output : tool === "mcp" ? item.result : "" });
}

function codexEffort(effort: Effort): string {
  return effort === "max" ? "xhigh" : effort;
}

// A ~/.claude/agents/<name>.md file run as the session itself: its prompt and tools, no settings
// (so no operator CLAUDE.md; the agent reads rule files itself), as its own eval suite runs it.
function agentSession(name: string): { systemPrompt: string; tools?: string[]; settingSources: SettingSource[] } {
  const [, front, body] = readFileSync(join(homedir(), ".claude", "agents", `${name}.md`), "utf8").split(/^---\s*$/m);
  const meta = parseYaml(front) as { tools?: string };
  return { systemPrompt: body.trim(), tools: meta.tools?.split(/,\s*/), settingSources: [] };
}

// Draft-07 without the $schema key: the Claude CLI rejects zod's default 2020-12 meta-schema reference.
function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return rest;
}

// Codex structured output requires every object to be closed and every property required.
function strict(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strict);
  if (!schema || typeof schema !== "object") return schema;
  const node = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, strict(v)])) as Record<string, unknown>;
  if (node.type === "object" && node.properties) {
    node.additionalProperties = false;
    node.required = Object.keys(node.properties as object);
  }
  return node;
}

function safeJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const AGENTS_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "agents");

// A skill beside the factory in this skills repo (<skills>/<name>/SKILL.md), its body without the frontmatter: the
// prompt an agent shares with the skill a person runs by hand. Read by path, so it works before the skill is installed.
export function skillBody({ name }: { name: string }): string {
  const [, , ...body] = readFileSync(join(dirname(dirname(AGENTS_DIR)), name, "SKILL.md"), "utf8").split(/^---\s*$/m);
  return body.join("---").trim();
}

// agents/*.md, then per-run overrides of an agent's models: "implement=opus:high", "review=opus:high,codex:high".
// `models: <agent>` shares that agent's models, overrides included (confirm runs on review's models).
export function loadAgents({ overrides }: { overrides: string[] }): Agents {
  const agents = Object.fromEntries(
    readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".md") && f !== "README.md").map((f) => {
      const file = join(AGENTS_DIR, f);
      const [, front, ...body] = readFileSync(file, "utf8").split(/^---\s*$/m);
      const meta = parseYaml(front) as Omit<Role, "prompt" | "tools"> & { tools?: string };
      const role: Role = { ...meta, tools: meta.tools?.split(/,\s*/).filter(Boolean), prompt: body.join("---").trim() };
      if (role.name !== basename(f, ".md") || !role.purpose || !role.models)
        throw new Error(`${file}: needs name (= file name), purpose and models`);
      return [role.name, role];
    }),
  ) as Agents;
  for (const override of overrides) {
    const [stage, value] = override.split("=");
    if (!(stage in agents) || !value) throw new Error(`--agent ${override}: expected <agent>=<model>:<effort>[,…]`);
    agents[stage as Stage].models = value.split(",").map((part) => {
      const at = part.lastIndexOf(":");
      return { model: part.slice(0, at), effort: part.slice(at + 1) as Effort };
    });
  }
  for (const role of Object.values(agents) as { models: AgentSpec[] | Stage }[])
    if (typeof role.models === "string") role.models = agents[role.models].models;
  return agents;
}
