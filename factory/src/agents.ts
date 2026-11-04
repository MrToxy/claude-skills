import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query, type McpSdkServerConfigWithInstance, type Options, type SDKUserMessage, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { lintHook } from "./conventions.ts";
import { checkWrites, snapshot, writeGuard } from "./guard.ts";
import { busy, event, line } from "./ledger.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type AgentSpec = { model: string; effort: Effort };
export type Stage =
  | "extract" | "preflight" | "bootstrap" | "implement" | "fix-gate" | "fix" | "simplify" | "classify"
  | "simplify-net" | "review" | "prove" | "confirm" | "tiebreak" | "conventions" | "conventions-build" | "verify" | "evidence" | "demo" | "pr" | "plan";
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
};
export type AgentResult<T> = { text: string; data: T; sessionId: string | null };

// Runs one stage agent on Claude (Agent SDK) or Codex (`codex exec`), chosen by the spec's model.
export async function runAgent<T = undefined>(call: AgentCall<T>): Promise<AgentResult<T>> {
  const spec = call.spec ?? call.role.models[0];
  const prompt = render({ role: call.role, vars: call.vars ?? {} });
  const before = snapshot({ cwd: call.cwd });
  const result = isCodex(spec)
    ? await runCodex({ ...call, spec, prompt })
    : await runClaude({
        ...call, spec, prompt,
        hooks: {
          ...call.hooks,
          PreToolUse: [writeGuard({ cwd: call.cwd }), ...(call.hooks?.PreToolUse ?? [])],
          PostToolUse: [lintHook({ cwd: call.cwd }), ...(call.hooks?.PostToolUse ?? [])],
        },
      });
  checkWrites({ cwd: call.cwd, before, label: call.label });
  if (!call.schema) return { ...result, data: undefined as T };
  // An agent definition can answer in prose around the JSON instead of through structured output.
  const parsed = call.schema.safeParse(result.data ?? lastJson(result.text));
  if (!parsed.success) throw new Error(`${call.label}: output does not match the schema: ${parsed.error.message}\n${result.text.slice(-1500)}`);
  return { ...result, data: parsed.data };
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

// Subscription auth only: the API key is stripped and the session must report no key source.
const SUBSCRIPTION_SOURCES = new Set(["none", "oauth", "/login managed key"]);

type Resolved<T> = AgentCall<T> & { spec: AgentSpec; prompt: string };

async function runClaude<T>(call: Resolved<T>): Promise<{ text: string; data: unknown; sessionId: string | null }> {
  const env: Record<string, string | undefined> = { ...process.env, MCP_TOOL_TIMEOUT: "86400000" };
  delete env.ANTHROPIC_API_KEY;
  const { skills, definition, tools } = call.role;
  const builtIn = tools?.filter((t) => !t.startsWith("mcp__"));
  let text = "";
  let data: unknown;
  let sessionId: string | null = null;
  const resume = interrupted.get(call.label);
  interrupted.delete(call.label);
  const input = inbox({ label: call.label, prompt: resume ? `You were interrupted mid-task; your work so far is still in the worktree. Continue where you left off. The task:\n\n${call.prompt}` : call.prompt });
  try {
    for await (const m of query({
      prompt: input.messages,
      options: {
        resume: resume ?? call.resume,
        model: call.spec.model,
        effort: call.spec.effort,
        cwd: call.cwd,
        env,
        // Personal hooks (second brain, Orca) stay out of factory sessions.
        settings: { disableAllHooks: true },
        skills,
        ...(definition ? agentSession(definition) : { settingSources: ["user", "project"] as SettingSource[] }),
        hooks: call.hooks,
        mcpServers: call.mcpServers,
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
        line(`  [${call.label}] session ${sessionId}${resume ? " resumed" : ""} (${call.spec.model}, ${call.spec.effort})`);
        event({ type: "session", label: call.label, sessionId });
        if (!SUBSCRIPTION_SOURCES.has(m.apiKeySource))
          throw new Error(`${call.label}: Claude session uses ${m.apiKeySource}, not the subscription. Unset it and rerun.`);
      }
      busy({ detail: call.label });
      if (m.type === "assistant")
        for (const block of m.message.content) if (block.type === "tool_use") line(`  [${call.label}] ${block.name}`);
      if (m.type === "result") {
        if (m.subtype !== "success") throw new Error(`${call.label}: agent ended with ${m.subtype}`);
        text = m.result;
        data = m.structured_output;
        event({ type: "session-end", label: call.label, sessionId });
        input.close();
      }
    }
  } finally {
    input.close();
  }
  return { text, data, sessionId };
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

async function runCodex<T>(call: Resolved<T>): Promise<{ text: string; data: unknown; sessionId: string | null }> {
  try {
    return await runCodexOnce(call);
  } catch (error) {
    if (!(error instanceof CodexStalled)) throw error;
    line(`  [${call.label}] ${error.message}; retrying once`);
    return runCodexOnce(call);
  }
}

class CodexStalled extends Error {}

async function runCodexOnce<T>(call: Resolved<T>): Promise<{ text: string; data: unknown; sessionId: string | null }> {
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
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn("codex", [...args, "-"], { cwd: call.cwd, stdio: ["pipe", "pipe", "inherit"], detached: true });
    child.stdin.end(call.prompt);
    let buffer = "";
    let idle = setTimeout(stall, CODEX_IDLE_MS);
    function stall() {
      process.kill(-child.pid!, "SIGKILL"); // the whole group: a stalled pnpm/tsc under Codex dies too
      reject(new CodexStalled(`codex exec stalled: no output for ${CODEX_IDLE_MS / 60_000} min`));
    }
    child.stdout.on("data", (chunk: Buffer) => {
      clearTimeout(idle);
      idle = setTimeout(stall, CODEX_IDLE_MS);
      busy({ detail: call.label });
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const event = safeJson(raw) as { type?: string; thread_id?: string; item?: { type?: string } } | null;
        if (event?.type === "thread.started") sessionId = event.thread_id ?? null;
        if (event?.type === "item.completed" && event.item?.type === "command_execution") line(`  [${call.label}] shell`);
      }
    });
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(idle);
      resolve(status ?? 1);
    });
  });
  if (code !== 0) throw new Error(`${call.label}: codex exec exited ${code}`);
  const text = readFileSync(last, "utf8");
  return { text, data: call.schema ? JSON.parse(text) : undefined, sessionId };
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

// agents/*.md, then per-run overrides of an agent's models: "implement=opus:high", "review=opus:high,codex:high".
// `models: <agent>` shares that agent's models, overrides included (confirm runs on review's models).
export function loadAgents({ overrides }: { overrides: string[] }): Agents {
  const agents = Object.fromEntries(
    readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".md") && f !== "README.md").map((f) => {
      const file = join(AGENTS_DIR, f);
      const [, front, ...body] = readFileSync(file, "utf8").split(/^---\s*$/m);
      const meta = parseYaml(front) as Omit<Role, "prompt" | "tools"> & { tools?: string };
      const role: Role = { ...meta, tools: meta.tools?.split(/,\s*/), prompt: body.join("---").trim() };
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
