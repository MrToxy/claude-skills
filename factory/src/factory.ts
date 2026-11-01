import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadAgents, resumeSessions } from "./agents.ts";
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
      yes: { type: "boolean", default: false },
      "no-pr": { type: "boolean", default: false },
      resume: { type: "string" },
    },
  });
  const run = values.resume ? resumeRun({ worktree: resolve(values.resume) }) : await startRun({ values, positionals });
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
async function startRun({ values, positionals }: {
  values: { base: string; repo: string; agent: string[]; "max-rounds": string; yes: boolean; "no-pr": boolean };
  positionals: string[];
}): Promise<Run> {
  const [input, phaseArg = ""] = positionals;
  const maxRounds = Number(values["max-rounds"]);
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error(`--max-rounds must be a whole number ≥ 1, got ${values["max-rounds"]}`);
  if (!input) throw new Error("usage: factory <plan-file | prompt> [phase] [--base main] [--repo .] [--agent agent=model:effort] [--yes] [--no-pr] | --resume <worktree>");
  const repo = git({ args: ["rev-parse", "--show-toplevel"], cwd: resolve(values.repo) });
  const inputPath = existsSync(input) ? resolve(input) : input;
  const agents = loadAgents({ overrides: values.agent });

  const { phase, drafted } = await extractPhase({ input: inputPath, phaseArg, agents, cwd: repo });
  const slug = `${phase.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}-${stamp()}`;
  const branch = `factory/${slug}`;
  const worktree = join(dirname(repo), `${basename(repo)}.worktrees`, slug);
  git({ args: ["worktree", "add", "-b", branch, worktree, values.base], cwd: repo });
  ignoreFactoryDir(worktree);

  const run = createRun({ repo, input: inputPath, slug, worktree, branch, base: values.base, maxRounds, noPr: values["no-pr"], yes: values.yes, agent: values.agent });
  // Drafted criteria are a change to the plan, so they go through me; my answer replaces them ("a | b | c").
  if (drafted) {
    const proposed = phase.acceptance.join(" | ");
    const { answer: approved } = await answer({ run, question: { question: "The plan has no acceptance criteria for this phase. Use these drafted ones? (enter = yes, or type your own, separated by |)", checked: [inputPath.slice(0, 200)], default: proposed, blocking: true } });
    if (approved !== proposed) phase.acceptance = approved.split("|").map((a) => a.trim()).filter(Boolean);
  }
  writeJson({ run, name: "phase.json", value: phase });
  return run;
}

// A run picked up again: stages with an artifact are skipped. The stage that was cut short either
// resumes its Claude session (its edits stay), or starts over from the commit it started on.
function resumeRun({ worktree }: { worktree: string }): Run {
  const run = openRun({ worktree });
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
