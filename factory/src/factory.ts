import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadAgents, resumeSessions, setBudget, tokens, type Usage } from "./agents.ts";
import { buildPhase, progress, type Outcome } from "./flow.ts";
import { idle, line } from "./ledger.ts";
import { extractPhase } from "./phase.ts";
import { git, head } from "./shell.ts";
import { answer, createRun, openRun, readJsonl, UI_PORT, watchSteering, writeJson, type Run } from "./state.ts";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string", default: "main" },
      repo: { type: "string", default: process.cwd() },
      agent: { type: "string", multiple: true, default: [] },
      "max-rounds": { type: "string", default: "3" },
      budget: { type: "string" },
      yes: { type: "boolean", default: false },
      "no-pr": { type: "boolean", default: false },
      resume: { type: "string" },
    },
  });
  const budget = values.budget === undefined ? undefined : parseTokens(values.budget);
  const run = values.resume ? resumeRun({ worktree: resolve(values.resume), budget }) : await startRun({ values, positionals, budget });
  setBudget({ limit: run.budget ?? Infinity, spent: spentSoFar(run), raise: (b) => raiseBudget({ run, ...b }) });
  await ensureUi(run);
  watchSteering(run);

  let outcome: Outcome;
  try {
    outcome = await buildPhase({ run, agents: loadAgents({ overrides: run.agent }) });
  } catch (error) {
    outcome = { outcome: "failed", reason: error instanceof Error ? error.message : String(error) };
    idle();
    console.error(`\n✗ ${outcome.reason}`);
  }
  const result = { worktree: run.worktree, branch: run.branch, ...progress(run), ...outcome, head: head({ cwd: run.worktree }) };
  writeJson({ run, name: "result.json", value: result });
  idle();
  console.log(`\nworktree: ${run.worktree}\nbranch:   ${run.branch}\noutcome:  ${result.outcome}${result.prUrl ? `\npr:       ${result.prUrl}` : ""}${result.reason && result.outcome !== "failed" ? `\nleft:     ${result.reason}` : ""}`);
  console.log(`FACTORY_RESULT ${join(run.dir, "result.json")}`);
  process.exitCode = result.outcome === "failed" ? 1 : 0;
}

// A new run: extract the phase, cut the worktree, record how it was started.
async function startRun({ values, positionals, budget }: {
  values: { base: string; repo: string; agent: string[]; "max-rounds": string; yes: boolean; "no-pr": boolean };
  positionals: string[];
  budget?: number;
}): Promise<Run> {
  const [input, phaseArg = ""] = positionals;
  const maxRounds = Number(values["max-rounds"]);
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error(`--max-rounds must be a whole number ≥ 1, got ${values["max-rounds"]}`);
  if (!input) throw new Error("usage: factory <plan-file | prompt> [phase] [--base main] [--repo .] [--agent agent=model:effort] [--budget 60M] [--yes] [--no-pr] | --resume <worktree> [--budget 80M]");
  const repo = git({ args: ["rev-parse", "--show-toplevel"], cwd: resolve(values.repo) });
  const inputPath = existsSync(input) ? resolve(input) : input;
  const agents = loadAgents({ overrides: values.agent });

  const { phase } = await extractPhase({ input: inputPath, phaseArg, agents, cwd: repo });
  const slug = `${phase.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}-${stamp()}`;
  const branch = `factory/${slug}`;
  const worktree = join(dirname(repo), `${basename(repo)}.worktrees`, slug);
  git({ args: ["worktree", "add", "-b", branch, worktree, values.base], cwd: repo });
  ignoreFactoryDir(worktree);

  const run = createRun({ repo, input: inputPath, slug, worktree, branch, base: values.base, maxRounds, budget, noPr: values["no-pr"], yes: values.yes, agent: values.agent });
  // Drafted criteria reach me in preflight's design note.
  writeJson({ run, name: "phase.json", value: phase });
  return run;
}

// A run picked up again: stages with an artifact are skipped. The stage that was cut short either
// resumes its Claude session (its edits stay), or starts over from the commit it started on.
function resumeRun({ worktree, budget }: { worktree: string; budget?: number }): Run {
  const run = openRun({ worktree, change: budget === undefined ? {} : { budget } });
  rmSync(join(run.dir, "result.json"), { force: true });
  const { sessions, startedAt } = cutShort(run);
  if (sessions.size) {
    resumeSessions(sessions);
    line(`↻ resuming ${[...sessions.keys()].join(", ")}`);
  } else if (startedAt) {
    git({ args: ["reset", "--hard", startedAt], cwd: worktree });
    line(`↻ worktree reset to ${startedAt.slice(0, 7)}, where the unfinished stage began`);
  }
  return run;
}

// "60M", "500k" or a plain count.
function parseTokens(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(text.trim());
  if (!m) throw new Error(`--budget must be a token count such as 60M or 500k, got ${text}`);
  return Math.round(Number(m[1]) * { "": 1, k: 1e3, m: 1e6 }[m[2].toLowerCase() as "" | "k" | "m"]);
}

// Tokens every finished agent call of this run used, from events.jsonl, so a resumed run keeps its count.
function spentSoFar(run: Run): number {
  return readJsonl<{ type?: string; status?: string; usage?: Usage }>({ file: join(run.dir, "events.jsonl") })
    .reduce((sum, e) => sum + (e.type === "agent" && e.status === "done" && e.usage ? tokens(e.usage) : 0), 0);
}

// Budget reached, before the next agent call: I raise it or the run stops (resumable with a higher --budget). --yes stops.
async function raiseBudget({ run, limit, spent }: { run: Run; limit: number; spent: number }): Promise<number> {
  const { answer: reply } = await answer({
    run,
    question: { question: `Token budget reached: ${millions(spent)} used of ${millions(limit)}. Allow how many more? (e.g. 20M, or enter to stop)`, checked: [], default: "stop the run", blocking: true },
  });
  const more = /^\d/.test(reply.trim()) ? parseTokens(reply) : 0;
  if (!more) throw new Error(`token budget reached: ${millions(spent)} used of ${millions(limit)}. Resume with --resume ${run.worktree} --budget <higher>`);
  const raised = spent + more;
  writeJson({ run, name: "run.json", value: { ...JSON.parse(readFileSync(join(run.dir, "run.json"), "utf8")), budget: raised } });
  return raised;
}

function millions(n: number): string {
  return `${(n / 1e6).toFixed(1)}M`;
}

// From events.jsonl: the last stage that started without finishing, and its Claude sessions that never ended.
function cutShort(run: Run): { sessions: Map<string, string>; startedAt?: string } {
  const file = join(run.dir, "events.jsonl");
  const events = readJsonl<Record<string, string>>({ file });
  const lastStart = events.findLastIndex((e) => e.type === "stage" && e.status === "start");
  if (lastStart < 0) return { sessions: new Map() };
  const after = events.slice(lastStart + 1);
  if (after.some((e) => e.type === "stage" && e.status === "done")) return { sessions: new Map() };
  const sessions = new Map<string, string>();
  for (const e of after) {
    if (e.type === "session") sessions.set(e.label, e.sessionId);
    if (e.type === "session-end") sessions.delete(e.label);
  }
  return { sessions, startedAt: events[lastStart].head };
}

// The progress page: one server for every run on this machine, started by the first run that finds none.
async function ensureUi(run: Run): Promise<void> {
  const url = `http://localhost:${UI_PORT}`;
  const up = await fetch(`${url}/api/runs`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
  if (!up) {
    const child = spawn(join(HERE, "node_modules", ".bin", "tsx"), [join(HERE, "src", "serve.ts")], { detached: true, stdio: "ignore" });
    child.unref();
  }
  line(`ui: ${url}/#${run.slug}`);
}

// .factory/ is run state, never part of the branch.
function ignoreFactoryDir(worktree: string): void {
  const exclude = resolve(worktree, git({ args: ["rev-parse", "--git-path", "info/exclude"], cwd: worktree }));
  if (!existsSync(exclude) || !readFileSync(exclude, "utf8").includes("/.factory/")) appendFileSync(exclude, "\n/.factory/\n");
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
}

await main();
