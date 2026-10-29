import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { query, type McpSdkServerConfigWithInstance, type Options, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { busy, line } from "./ledger.ts";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type AgentSpec = { model: string; effort: Effort };
export type Stage =
  | "extract" | "preflight" | "bootstrap" | "implement" | "fix" | "simplify" | "classify"
  | "review" | "conventions" | "verify" | "demo" | "pr" | "plan";
export type Agents = Record<Stage, AgentSpec[]>;

export type AgentCall<T> = {
  spec: AgentSpec;
  label: string;
  prompt: string;
  cwd: string;
  access: "read" | "write";
  schema?: z.ZodType<T>;
  mcpServers?: Record<string, McpSdkServerConfigWithInstance>;
  skills?: string[];
  agent?: string; // run a ~/.claude/agents/<name>.md definition as the session
  hooks?: Options["hooks"]; // SDK callbacks run even with disableAllHooks
};
export type AgentResult<T> = { text: string; data: T; sessionId: string | null };

// Runs one stage agent on Claude (Agent SDK) or Codex (`codex exec`), chosen by the spec's model.
export async function runAgent<T = undefined>(call: AgentCall<T>): Promise<AgentResult<T>> {
  const result = isCodex(call.spec) ? await runCodex(call) : await runClaude(call);
  if (!call.schema) return { ...result, data: undefined as T };
  // An agent definition can answer in prose around the JSON instead of through structured output.
  const parsed = call.schema.safeParse(result.data ?? lastJson(result.text));
  if (!parsed.success) throw new Error(`${call.label}: output does not match the schema: ${parsed.error.message}\n${result.text.slice(-1500)}`);
  return { ...result, data: parsed.data };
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

// Subscription auth only: the API key is stripped and the session must report no key source.
const SUBSCRIPTION_SOURCES = new Set(["none", "oauth", "/login managed key"]);

async function runClaude<T>(call: AgentCall<T>): Promise<{ text: string; data: unknown; sessionId: string | null }> {
  const env: Record<string, string | undefined> = { ...process.env, MCP_TOOL_TIMEOUT: "86400000" };
  delete env.ANTHROPIC_API_KEY;
  const readOnly = call.access === "read";
  const mcpTools = Object.keys(call.mcpServers ?? {}).map((name) => `mcp__${name}__*`);
  let text = "";
  let data: unknown;
  let sessionId: string | null = null;
  for await (const m of query({
    prompt: call.prompt,
    options: {
      model: call.spec.model,
      effort: call.spec.effort,
      cwd: call.cwd,
      env,
      // Personal hooks (second brain, Orca) stay out of factory sessions.
      settings: { disableAllHooks: true },
      skills: call.skills,
      ...(call.agent ? agentSession(call.agent) : { settingSources: ["user", "project"] as SettingSource[] }),
      hooks: call.hooks,
      mcpServers: call.mcpServers,
      allowedTools: mcpTools,
      ...(readOnly && !call.agent ? { tools: ["Read", "Grep", "Glob"] } : {}),
      ...(readOnly ? {} : { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }),
      disallowedTools: ["Bash(git push:*)", "Bash(git commit:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)"],
      outputFormat: call.schema ? { type: "json_schema", schema: jsonSchema(call.schema) } : undefined,
    },
  })) {
    if (m.type === "system" && m.subtype === "init") {
      sessionId = m.session_id;
      line(`  [${call.label}] session ${sessionId} (${call.spec.model}, ${call.spec.effort})`);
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
    }
  }
  return { text, data, sessionId };
}

// codex exec has no stall watchdog (one hung 7 h in an eval): no event for this long → kill, retry once.
const CODEX_IDLE_MS = 20 * 60_000;

async function runCodex<T>(call: AgentCall<T>): Promise<{ text: string; data: unknown; sessionId: string | null }> {
  try {
    return await runCodexOnce(call);
  } catch (error) {
    if (!(error instanceof CodexStalled)) throw error;
    line(`  [${call.label}] ${error.message}; retrying once`);
    return runCodexOnce(call);
  }
}

class CodexStalled extends Error {}

async function runCodexOnce<T>(call: AgentCall<T>): Promise<{ text: string; data: unknown; sessionId: string | null }> {
  if (call.mcpServers || call.skills || call.agent || call.hooks)
    throw new Error(`${call.label}: Codex cannot run SDK tools, skills, agents or hooks; give this stage a Claude model.`);
  const dir = mkdtempSync(join(tmpdir(), "factory-codex-"));
  const last = join(dir, "last.txt");
  const model = call.spec.model.split(":")[1];
  const args = [
    "exec", "--json", "--skip-git-repo-check", "-C", call.cwd, "-o", last,
    "-s", call.access === "read" ? "read-only" : "workspace-write",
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

// agents.yml, then per-run overrides: "implement=opus:high", "review=opus:high,codex:high".
export function loadAgents({ file, overrides }: { file: string; overrides: string[] }): Agents {
  const raw = parseYaml(readFileSync(file, "utf8")) as Record<string, AgentSpec | AgentSpec[]>;
  const agents = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v : [v]])) as Agents;
  for (const override of overrides) {
    const [stage, value] = override.split("=");
    if (!(stage in agents) || !value) throw new Error(`--agent ${override}: expected <stage>=<model>:<effort>[,…]`);
    agents[stage as Stage] = value.split(",").map((part) => {
      const at = part.lastIndexOf(":");
      return { model: part.slice(0, at), effort: part.slice(at + 1) as Effort };
    });
  }
  return agents;
}
