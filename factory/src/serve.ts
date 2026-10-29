import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgents } from "./agents.ts";
import { STAGES } from "./flow.ts";
import { readJsonl, RUNS, UI_PORT, type RunOptions } from "./state.ts";

// The progress page for every run on this machine. Reads only what runs leave in <worktree>/.factory/;
// its one write is an answer file (.factory/answers/<id>.json), which the waiting run picks up.
const HERE = dirname(dirname(fileURLToPath(import.meta.url)));

createServer((req, res) => {
  route(req, res).catch((error) => send({ res, status: 500, body: { error: String(error) } }));
}).listen(UI_PORT, "127.0.0.1", () => console.log(`factory ui: http://localhost:${UI_PORT}`));

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parts = (req.url ?? "/").split("?")[0].split("/").filter(Boolean).map(decodeURIComponent);
  if (!parts.length) return send({ res, status: 200, body: readFileSync(join(HERE, "ui", "index.html"), "utf8"), type: "text/html" });
  if (parts[0] !== "api" || parts[1] !== "runs") return send({ res, status: 404, body: { error: "not found" } });
  if (parts.length === 2) return send({ res, status: 200, body: { stages: STAGES, agents: loadAgents({ overrides: [] }), runs: runs().map(summary) } });
  const run = runs().find((r) => r.slug === parts[2]);
  if (!run) return send({ res, status: 404, body: { error: `no run ${parts[2]}` } });
  if (req.method === "GET" && parts.length === 3) return send({ res, status: 200, body: detail(run) });
  if (req.method === "POST" && parts[3] === "answers" && parts[4]) return send({ res, status: 200, body: answer({ run, id: parts[4], body: await json(req) }) });
  if (req.method === "POST" && parts[3] === "resume") return send({ res, status: 200, body: resume(run) });
  send({ res, status: 404, body: { error: "not found" } });
}

type Known = RunOptions & { dir: string; pid?: number };

// Every registered run whose worktree still exists, newest first.
function runs(): Known[] {
  const worktrees = [...new Set(readJsonl<{ worktree: string }>({ file: RUNS }).map((r) => r.worktree))].reverse();
  return worktrees
    .map((worktree) => join(worktree, ".factory"))
    .filter((dir) => existsSync(join(dir, "run.json")))
    .map((dir) => ({ ...(readJson(join(dir, "run.json")) as RunOptions & { pid?: number }), dir }));
}

function summary(run: Known) {
  const phase = readJson(join(run.dir, "phase.json")) as { title?: string } | undefined;
  const stages = events(run).filter((e) => e.type === "stage");
  return {
    slug: run.slug,
    title: phase?.title ?? run.slug,
    repo: run.repo,
    branch: run.branch,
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
  const decisions = join(run.dir, "decisions.md");
  return {
    ...summary(run),
    run,
    agents: loadAgents({ overrides: run.agent }),
    events: events(run),
    artifacts,
    decisions: existsSync(decisions) ? readFileSync(decisions, "utf8") : "",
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

// Same as `just resume <worktree>`, detached; with no terminal, its questions are answered here.
function resume(run: Known) {
  if (alive(run)) return { ok: false, error: "run is still going" };
  const log = openSync(join(run.dir, "resume.log"), "a");
  const child = spawn(join(HERE, "node_modules", ".bin", "tsx"), [join(HERE, "src", "factory.ts"), "--resume", run.worktree], {
    cwd: run.worktree, detached: true, stdio: ["ignore", log, log],
  });
  child.unref();
  return { ok: true };
}

function alive(run: Known): boolean {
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

function send({ res, status, body, type = "application/json" }: { res: ServerResponse; status: number; body: unknown; type?: string }): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
