import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgents } from "./agents.ts";
import { STAGES } from "./flow.ts";
import { decisionsText, factoryHome, readJsonl, RUNS, UI_PORT, type RunOptions } from "./state.ts";

// The progress page for every run on this machine. Reads what runs leave in <workspace>/.factory/; writes
// only files a run picks up (an answer, a steer message), and starts runs: new ones and resumed ones.
const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
// https://factory.localhost is the portless route to UI_PORT (`just ui`).
const LOCAL = [`http://localhost:${UI_PORT}`, `http://127.0.0.1:${UI_PORT}`, "https://factory.localhost"];

createServer((req, res) => {
  route(req, res).catch((error) => send({ res, status: 500, body: { error: String(error) } }));
}).listen(UI_PORT, "127.0.0.1", () => console.log(`factory ui: https://factory.localhost (http://localhost:${UI_PORT})`));

/**
 * A page on another site can POST here too (no CORS preflight for a simple request); this one starts agents.
 */
async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === "POST" && req.headers.origin && !LOCAL.includes(req.headers.origin)) return send({ res, status: 403, body: { error: "not this page" } });
  const parts = (req.url ?? "/").split("?")[0].split("/").filter(Boolean).map(decodeURIComponent);
  if (!parts.length) return send({ res, status: 200, body: readFileSync(join(HERE, "ui", "index.html"), "utf8"), type: "text/html" });
  if (parts[0] !== "api" || parts[1] !== "runs") return send({ res, status: 404, body: { error: "not found" } });
  if (req.method === "POST" && parts.length === 2) return send({ res, status: 200, body: start(await json(req)) });
  if (parts.length === 2) return send({ res, status: 200, body: { stages: STAGES, agents: loadAgents({ overrides: [] }), runs: runs().map(summary), launches: starting() } });
  const run = runs().find((r) => r.slug === parts[2]);
  if (!run) return send({ res, status: 404, body: { error: `no run ${parts[2]}` } });
  if (req.method === "GET" && parts.length === 3) return send({ res, status: 200, body: detail(run) });
  if (req.method === "POST" && parts[3] === "answers" && parts[4]) return send({ res, status: 200, body: answer({ run, id: parts[4], body: await json(req) }) });
  if (req.method === "GET" && parts[3] === "evidence" && parts[4]) return evidenceFile({ res, run, name: parts[4] });
  if (req.method === "GET" && parts[3] === "trace" && parts[4]) return send({ res, status: 200, body: agentTrace({ run, id: parts[4] }) });
  if (req.method === "POST" && parts[3] === "resume") return send({ res, status: 200, body: resume(run) });
  if (req.method === "POST" && parts[3] === "steer") return send({ res, status: 200, body: steer({ run, body: await json(req) }) });
  send({ res, status: 404, body: { error: "not found" } });
}

// vm: a VM run's outbox, ~/.factory/vms/<vm>/. Its run.json has paths and a pid inside the VM.
type Known = RunOptions & { dir: string; store: string; pid?: number; vm?: string };

// Every registered run whose state still exists, newest first. A VM launcher registers its outbox; the runs in it
// are alive while that launcher is.
function runs(): Known[] {
  const entries = [...new Set(readJsonl<{ workspace?: string; outbox?: string }>({ file: RUNS }).map((r) => r.outbox ? `vm:${r.outbox}` : join(r.workspace ?? "", ".factory")))].reverse();
  return entries.flatMap((entry) => {
    if (!entry.startsWith("vm:")) return existsSync(join(entry, "run.json")) ? [known({ dir: entry })] : [];
    const outbox = entry.slice(3);
    const dirs = existsSync(join(outbox, "runs")) ? readdirSync(join(outbox, "runs")).map((slug) => join(outbox, "runs", slug)) : [];
    return dirs.filter((dir) => existsSync(join(dir, "run.json"))).map((dir) => known({ dir, outbox }));
  });
}

// A VM run's plan store is this Mac's ~/.factory/plans/ or prompts/, mounted at the VM's ~/.factory/.
/**
 * {} while run.json is half-written, as the spread of undefined gave before.
 */
function known({ dir, outbox }: { dir: string; outbox?: string }): Known {
  const options = (readJson(join(dir, "run.json")) ?? {}) as RunOptions & { pid?: number; store?: string };
  if (!outbox) return { ...options, dir, store: options.store ?? dir };
  const store = /\/\.factory\/((plans|prompts)\/.+)$/.exec(options.store ?? "")?.[1];
  const pid = Number(readJson(join(outbox, "pid"))) || undefined;
  return { ...options, dir, pid, vm: outbox, store: store ? join(factoryHome(), store) : dir };
}

function summary(run: Known) {
  const phase = readJson(join(run.dir, "phase.json")) as { title?: string } | undefined;
  const stages = events(run).filter((e) => e.type === "stage");
  return {
    slug: run.slug,
    pid: run.pid,
    title: phase?.title ?? run.slug,
    repo: (run.repos ?? []).map((r) => r.name).join(" "),
    branch: run.repos?.[0]?.branch,
    alive: alive(run),
    result: readJson(join(run.dir, "result.json")),
    current: stages.at(-1),
    startedAt: stages[0]?.t,
    pending: pending(run).length,
  };
}

// Everything the page shows for one run: its stages as events, every artifact, decisions and open questions.
function detail(run: Known) {
  const artifacts = Object.fromEntries(
    readdirSync(run.dir).filter((f) => f.endsWith(".json")).map((f) => [f, readJson(join(run.dir, f))]),
  );
  return {
    ...summary(run),
    run,
    agents: loadAgents({ overrides: run.agent }),
    events: events(run),
    sessions: alive(run) ? liveSessions(run) : [],
    artifacts,
    decisions: decisionsText({ run, which: "all" }),
    pending: pending(run),
  };
}

// Written whole, then renamed, so the run never reads half an answer.
function answer({ run, id, body }: { run: Known; id: string; body: unknown }) {
  if (!/^[a-z0-9]+$/.test(id) || !existsSync(join(run.dir, "pending", `${id}.json`))) return { ok: false, error: "no such open question" };
  const text = (body as { answer?: unknown }).answer;
  if (typeof text !== "string") return { ok: false, error: "answer must be a string" };
  mkdirSync(join(run.dir, "answers"), { recursive: true });
  const file = join(run.dir, "answers", `${id}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify({ answer: text }));
  renameSync(`${file}.tmp`, file);
  return { ok: true };
}

// Same as `just resume <vm>`, detached; with no terminal, its questions are answered here.
function resume(run: Known) {
  if (alive(run)) return { ok: false, error: "run is still going" };
  factory({ args: ["--resume", run.vm ? basename(run.vm) : run.workspace], cwd: homedir(), log: join(run.dir, "resume.log") });
  return { ok: true };
}

// Runs started here, until their run.json appears (same pid). Extracting the phase comes first and
// takes minutes; a start that dies before the run exists shows its log's last lines.
type Launch = { id: string; repo: string; input: string; pid: number; log: string; startedAt: string };
const launches: Launch[] = [];

// Same as `just phase`; with no terminal, its questions are answered here. repo, base: space-separated --repo and
// --base values; no repo, the factory picks.
function start(body: unknown) {
  const { repo, input, phase, base, noPr, agent } = body as { repo?: unknown; input?: unknown; phase?: unknown; base?: unknown; noPr?: unknown; agent?: unknown };
  const words = (value: unknown) => (typeof value === "string" ? value.split(/\s+/).filter(Boolean) : []);
  if (typeof input !== "string" || !input.trim()) return { ok: false, error: "give a plan path or a prompt" };
  const overrides = Array.isArray(agent) ? agent.filter((a): a is string => typeof a === "string" && a.trim() !== "") : [];
  try {
    loadAgents({ overrides });
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) };
  }
  const id = Date.now().toString(36);
  const log = join(dirname(RUNS), "launches", `${id}.log`);
  mkdirSync(dirname(log), { recursive: true });
  const args = [
    ...words(repo).flatMap((r) => ["--repo", r]), ...words(base).flatMap((b) => ["--base", b]),
    ...(noPr === true ? ["--no-pr"] : []), ...overrides.flatMap((a) => ["--agent", a.trim()]),
    "--", input.trim(), ...(typeof phase === "string" && phase.trim() ? [phase.trim()] : []),
  ];
  const pid = factory({ args, cwd: homedir(), log });
  launches.push({ id, repo: words(repo).join(" "), input: input.trim(), pid, log, startedAt: new Date().toISOString() });
  return { ok: true, pid };
}

// Plain node, not tsx: tsx runs the script in a child process, so its pid would not be the run's.
/**
 * the child has its own copy
 */
function factory({ args, cwd, log }: { args: string[]; cwd: string; log: string }): number {
  const out = openSync(log, "a");
  const child = spawn(process.execPath, [join(HERE, "src", "factory.ts"), ...args], { cwd, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  child.unref();
  return child.pid ?? 0;
}

// A launch is dropped once its run shows up: a resume rewrites run.json's pid, so it would not match again.
function starting() {
  const pids = new Set(runs().map((r) => r.pid));
  for (const l of launches.filter((l) => pids.has(l.pid))) launches.splice(launches.indexOf(l), 1);
  return launches.map((l) => ({ ...l, alive: alive(l), tail: alive(l) ? "" : readFileSync(l.log, "utf8").split("\n").slice(-15).join("\n") }));
}

// A message for the run's live Claude sessions; the run picks it up from .factory/steer/. One for a session that
// has ended is refused: its stage is done and the flow has used its output.
function steer({ run, body }: { run: Known; body: unknown }) {
  if (!alive(run)) return { ok: false, error: "run is not going" };
  const { message, to } = body as { message?: unknown; to?: unknown };
  if (typeof message !== "string" || !message.trim()) return { ok: false, error: "empty message" };
  const sessions = liveSessions(run);
  if (typeof to === "string" && to && to !== "all" && !sessions.includes(to))
    return { ok: false, error: `${to} ended; ${sessions.length ? `running now: ${sessions.map((s) => `@${s}`).join(", ")}` : "no agent running"}` };
  const file = join(run.dir, "steer", `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ message: message.trim(), to: typeof to === "string" && to ? to : "all" }));
  renameSync(`${file}.tmp`, file);
  return { ok: true };
}

// Claude sessions of the stage running now that have not ended.
function liveSessions(run: Known): string[] {
  const all = events(run);
  const sessions = new Set<string>();
  for (const e of all.slice(all.findLastIndex((e) => e.type === "stage" && e.status === "start") + 1)) {
    if (e.type === "session") sessions.add(String(e.label));
    if (e.type === "session-end") sessions.delete(String(e.label));
  }
  return [...sessions];
}

function alive(run: { pid?: number }): boolean {
  if (!run.pid) return false;
  try {
    process.kill(run.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function events(run: Known): Record<string, unknown>[] {
  return readJsonl({ file: join(run.dir, "events.jsonl") });
}

// Questions a live run waits on. A run that died mid-question leaves its file; resuming asks again.
function pending(run: Known): unknown[] {
  const dir = join(run.dir, "pending");
  if (!alive(run)) return [];
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => readJson(join(dir, f))) : [];
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

async function json(req: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
}

// One agent call's prompt, tool calls with input and output, and usage, as the run recorded them.
function agentTrace({ run, id }: { run: Known; id: string }): unknown[] {
  if (!/^[a-z0-9]+$/.test(id)) return [];
  return readJsonl({ file: join(run.dir, "trace", `${id}.jsonl`) });
}

// One file the evidence stage captured, for the page to show beside its criterion.
const MEDIA: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webm: "video/webm", mp4: "video/mp4", txt: "text/plain", log: "text/plain" };
function evidenceFile({ res, run, name }: { res: ServerResponse; run: Known; name: string }): void {
  const file = join(run.dir, "evidence", name);
  const type = MEDIA[name.split(".").at(-1) ?? ""];
  if (!/^[\w.-]+$/.test(name) || !type || !existsSync(file)) return send({ res, status: 404, body: { error: "no such evidence" } });
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  res.end(readFileSync(file));
}

function send({ res, status, body, type = "application/json" }: { res: ServerResponse; status: number; body: unknown; type?: string }): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
