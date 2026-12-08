import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadAgents, stopAgents } from "./agents.ts";
import { buildPhase, progress, type Outcome } from "./flow.ts";
import { idle, line, waited } from "./ledger.ts";
import { linkHarness } from "./harness.ts";
import { extractPhase } from "./phase.ts";
import { createWorkspace, linkSkills, outsideRepos, projectsDir, resolveBases, type Repo } from "./repos.ts";
import { git, heads } from "./shell.ts";
import { createRun, resumeRun, saveRepos, watchSteering, writeJson, type Run } from "./state.ts";
import { runInVm, stamp } from "./vm.ts";

// Runs in the run's VM (vm.ts launches it there): the repos are the ones the launcher picked on the Mac, each cloned
// at <projects>/<name> (FACTORY_PROJECTS, /work/.clones), each --base set by name.

async function main(): Promise<void> {
  if (!process.env.FACTORY_VM) {
    process.exitCode = await runInVm({ argv: process.argv.slice(2) });
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string", multiple: true, default: [] },
      repo: { type: "string", multiple: true, default: [] },
      agent: { type: "string", multiple: true, default: [] },
      "max-rounds": { type: "string", default: "3" },
      budget: { type: "string" },
      yes: { type: "boolean", default: false },
      "no-pr": { type: "boolean", default: false },
      resume: { type: "string" },
    },
  });
  const budget = values.budget == null ? undefined : parseDuration(values.budget);
  const run = values.resume ? resumeRun({ workspace: resolve(values.resume), budget }) : await startRun({ values, positionals, budget });
  watchClock(run);
  line(`ui: https://factory.localhost/#${run.slug}`);
  watchSteering(run);

  let outcome: Outcome;
  try {
    outcome = await buildPhase({ run, agents: loadAgents({ overrides: run.agent }) });
  } catch (error) {
    outcome = { outcome: "failed", reason: error instanceof Error ? error.message : String(error) };
    idle();
    console.error(`\n✗ ${outcome.reason}`);
  }
  saveRepos({ run, branches: Object.fromEntries(run.repos.filter((r) => committed({ run, repo: r })).map((r) => [r.name, r.branch])) });
  const result = { workspace: run.workspace, branch: run.repos[0].branch, ...progress(run), ...outcome, heads: heads({ run }) };
  writeJson({ run, name: "result.json", value: result });
  idle();
  console.log(`\nworkspace: ${run.workspace}\nbranch:    ${result.branch}\noutcome:   ${result.outcome}${(result.prUrls ?? []).map((url) => `\npr:        ${url}`).join("")}${result.reason && result.outcome !== "failed" ? `\nleft:      ${result.reason}` : ""}`);
  console.log(`FACTORY_RESULT ${join(run.dir, "result.json")}`);
  process.exitCode = result.outcome === "failed" ? 1 : 0;
}

// A new run: extract the phase, check it names no repo outside the run, cut the workspace, record how it was started.
// The workspace sits beside the clones: /work/<slug>/<name> in the VM, so ../<other repo> resolves as on the Mac.
/**
 * In the VM the run's state lives on the host from its first write (the outbox's runs/<slug>/), for the Mac's page.
 * Drafted criteria reach me in preflight's design note.
 */
async function startRun({ values, positionals, budget }: {
  values: { base: string[]; repo: string[]; agent: string[]; "max-rounds": string; yes: boolean; "no-pr": boolean };
  positionals: string[];
  budget?: number;
}): Promise<Run> {
  const [input, phaseArg = ""] = positionals;
  const maxRounds = Number(values["max-rounds"]);
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error(`--max-rounds must be a whole number ≥ 1, got ${values["max-rounds"]}`);
  if (!input || !values.repo.length) throw new Error("usage: factory <plan-file | prompt> [phase] --repo <name>… [--base [name=]branch]… [--agent agent=model:effort] [--budget 3h] [--yes] [--no-pr] | --resume <workspace> [--budget 4h]");
  const inputPath = existsSync(input) ? resolve(input) : input;
  const agents = loadAgents({ overrides: values.agent });
  const entries = values.repo.map((name) => ({ name, host: join(projectsDir(), name) }));

  const { phase } = await extractPhase({ input: inputPath, phaseArg, agents, cwd: projectsDir() });
  const outside = outsideRepos({ phase, repos: values.repo });
  if (outside) throw new Error(outside);
  const slug = `${phase.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}-${stamp()}`;
  const bases = resolveBases({ repos: entries, base: values.base, previous: {} });
  const { workspace, repos } = createWorkspace({ root: dirname(projectsDir()), slug, repos: entries.map((e) => ({ ...e, base: bases[e.name] })) });
  linkSkills({ workspace, repos: repos.map((r) => r.name) });
  for (const r of repos) linkHarness({ repo: r.host, worktree: join(workspace, r.name) });
  if (process.env.FACTORY_STATE) {
    mkdirSync(join(process.env.FACTORY_STATE, slug), { recursive: true });
    symlinkSync(join(process.env.FACTORY_STATE, slug), join(workspace, ".factory"));
  }

  const run = createRun({ input: inputPath, slug, workspace, repos, maxRounds, budget, noPr: values["no-pr"], yes: values.yes, agent: values.agent });
  writeJson({ run, name: "phase.json", value: phase });
  return run;
}

// "3h", "90m", "2h30m".
function parseDuration(text: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim());
  if (!m || (!m[1] && !m[2])) throw new Error(`--budget must be a duration such as 3h, 90m or 2h30m, got ${text}`);
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60_000;
}

// The run's working time: wall clock minus waits on my answers, carried across resumes in .factory/clock.json.
// Past the budget, the running agents are stopped mid-call and the run stops; resume with a higher --budget.
function watchClock(run: Run): void {
  const file = join(run.dir, "clock.json");
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { workedMs: number }).workedMs : 0;
  const started = Date.now();
  setInterval(() => {
    const workedMs = before + Date.now() - started - waited();
    writeFileSync(file, `${JSON.stringify({ workedMs })}\n`);
    if (run.budget && workedMs >= run.budget)
      stopAgents(`time budget reached: ${minutes(workedMs)} of work, budget ${minutes(run.budget)}. Resume with: just resume ${process.env.FACTORY_VM} --budget <higher>`);
  }, 10_000).unref();
}

// Whether the run left commits in this repo: the branch a later phase of the plan bases it on (state.ts repos.json).
function committed({ run, repo }: { run: Run; repo: Repo }): boolean {
  return git({ args: ["rev-list", "--count", `${repo.base}..HEAD`], cwd: join(run.workspace, repo.name) }) !== "0";
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}


await main();
