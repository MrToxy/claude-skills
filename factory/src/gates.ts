import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { spawnSync } from "node:child_process";
import { runAgent, type Agents } from "./agents.ts";
import { CHECKS, type Check, type Commands, type GatesRun, type RepoCommands } from "./artifacts.ts";
import { newViolations, violationsText } from "./conventions.ts";
import { changed, commitAll, discard, heads, isProof, live, tail, type Heads, type Run as RunResult } from "./shell.ts";
import { line } from "./ledger.ts";
import { limitWrites, owned } from "./guard.ts";
import type { Repo } from "./repos.ts";
import { answer, approve, record, type Run } from "./state.ts";

// The gate contract: the script only ever calls these recipes, and only their exit codes count.
// REQUIRED must exist (drafted when missing); format and build run only when the repo defines them.
const REQUIRED = ["setup", "typecheck", "lint", "test"] as const;

// Finds or drafts one repo's recipes, runs setup, and records which checks were green before any change.
// A drafted recipe red on untouched code is presumed wrong: the bootstrap agent gets its output and fixes it, twice
// at most. typecheck, lint or test still red at the base goes to me: run without it, or stop. Other checks red at
// the base are reported, not required: the phase can't be blamed for them.
export async function prepareGates({ run, agents, repo }: { run: Run; agents: Agents; repo: Repo }): Promise<RepoCommands> {
  const cwd = join(run.workspace, repo.name);
  const existing = ["justfile", "Justfile", ".justfile"].map((f) => join(cwd, f)).find((f) => existsSync(f));
  const missing = existing ? REQUIRED.filter((recipe) => !hasRecipe({ cwd, justfile: existing, recipe })) : [...REQUIRED];
  const draft = missing.length ? await draftRecipes({ run, agents, repo, existing, missing }) : null;
  const justfile = draft ? proposalFile({ run, repo }) : existing!;
  line(`  … just setup (${repo.name})`);
  const setup = await just({ cwd, justfile, recipe: "setup" });
  if (setup.code !== 0) throw new Error(`just setup failed in ${repo.name} (exit ${setup.code}):\n${tail({ text: setup.out, lines: 40 })}`);
  let red = await baseline({ cwd, justfile, checks: CHECKS.filter((check) => hasRecipe({ cwd, justfile, recipe: check })) });
  for (let attempt = 1; draft && red.length && attempt <= 2; attempt++) {
    await draftRecipes({ run, agents, repo, existing, missing, red });
    red = await baseline({ cwd, justfile, checks: red.map((r) => r.check).filter((check) => hasRecipe({ cwd, justfile, recipe: check })) });
  }
  for (const r of red.filter((r) => (REQUIRED as readonly string[]).includes(r.check))) await allowRed({ run, repo, ...r });
  const used = draft ? await adopt({ run, repo, existing, notes: draft.notes }) : justfile;
  const present = CHECKS.filter((check) => hasRecipe({ cwd, justfile: used, recipe: check }));
  const baselineRed = red.map((r) => r.check);
  return { justfile: used, required: present.filter((c) => !baselineRed.includes(c)), baselineRed };
}

// Where a repo's drafted recipes wait for my approval: .factory/justfiles/<name>/justfile.
function proposalFile({ run, repo }: { run: Run; repo: Repo }): string {
  const dir = join(run.dir, "justfiles", repo.name);
  mkdirSync(dir, { recursive: true });
  return join(dir, "justfile");
}

async function baseline({ cwd, justfile, checks }: { cwd: string; justfile: string; checks: Check[] }): Promise<{ check: Check; out: string }[]> {
  const red: { check: Check; out: string }[] = [];
  for (const check of checks) {
    line(`  … just ${check} (baseline)`);
    const { code, out } = await just({ cwd, justfile, recipe: check });
    line(`  ${code === 0 ? "✓" : "✗"} just ${check} (baseline)`);
    if (code !== 0) red.push({ check, out });
  }
  return red;
}

// A required check red before any change: I decide whether the phase runs without it. --yes stops.
async function allowRed({ run, repo, check, out }: { run: Run; repo: Repo; check: Check; out: string }): Promise<void> {
  const { answer: reply } = await answer({
    run,
    question: { question: `\`just ${check}\` is red in ${repo.name} on its base, before any change. Run this phase without it? (yes, or enter to stop)`, checked: [tail({ text: out, lines: 15 })], default: "stop the run", blocking: true },
  });
  if (!/^y(es)?\b/i.test(reply.trim())) throw new Error(`just ${check} is red in ${repo.name} on its base; stopped:\n${tail({ text: out, lines: 40 })}`);
}

// Runs every repo's required checks, in --repo order; on the first red one a fix agent in the workspace gets the
// output tail and the repo it is in. Exit code decides. Every repo is checked again after any fix: a change in one
// can break another. The same check still red: the next attempt continues the last one's session, so it sees what
// it already tried. A prove test Bash changed (the hook can't see Bash) is put back before each commit.
export async function gatesUntilGreen({ run, gates, agents, attempts = 3 }: { run: Run; gates: Commands; agents: Agents; attempts?: number }): Promise<GatesRun> {
  let last = null as { red: string; sessionId: string | null } | null;
  for (let attempt = 1; ; attempt++) {
    const red = await firstRed({ run, gates });
    if (!red) {
      const now = heads({ run });
      return Object.fromEntries(run.repos.map((r) => [r.name, { green: gates[r.name].required, fixes: attempt - 1, head: now[r.name] }]));
    }
    if (attempt > attempts) throw new Error(`gate ${red.check} in ${red.repo} still red after ${attempts} fix attempts:\n${tail({ text: red.out, lines: 40 })}`);
    const id = `${red.repo}:${red.check}`;
    const { sessionId } = await runAgent({
      role: agents["fix-gate"],
      label: `fix:${id}`,
      cwd: run.workspace,
      resume: last?.red === id ? (last.sessionId ?? undefined) : undefined,
      hooks: { PreToolUse: [limitWrites({ cwd: run.workspace, allow: ({ path }) => !isProof(path), why: "A prove test is a review finding's spec: fix the code, not the test." })] },
      vars: {
        failing: `${red.failing}, run in ${red.repo}/,`,
        format_hint: red.check === "format" ? `; run ${red.repo}'s own formatter on the files the phase changed` : "",
        output: tail({ text: red.out, lines: 200 }),
      },
    });
    last = { red: id, sessionId };
    discard({ run, files: changed({ run, from: "HEAD", to: null }).filter(isProof) });
    commitAll({ run, message: `fix: make ${red.check} pass in ${red.repo}` });
  }
}

// `lint` is the repo's recipe, then the factory's convention rules. These run even when the repo's lint was
// red at base: only violations base did not have count.
async function firstRed({ run, gates }: { run: Run; gates: Commands }): Promise<{ repo: string; check: Check; failing: string; out: string } | null> {
  for (const repo of run.repos) {
    const cwd = join(run.workspace, repo.name);
    const { justfile, required } = gates[repo.name];
    for (const check of CHECKS) {
      if (required.includes(check)) {
        const result = await just({ cwd, justfile, recipe: check });
        line(`  ${result.code === 0 ? "✓" : "✗"} just ${check} (${repo.name})`);
        if (result.code !== 0) return { repo: repo.name, check, failing: `\`just ${check}\``, out: result.out };
      }
      if (check !== "lint") continue;
      const hits = newViolations({ cwd, dir: join(run.dir, "conventions", repo.name) }).map((h) => ({ ...h, file: `${repo.name}/${h.file}` }));
      line(`  ${hits.length ? "✗" : "✓"} conventions lint (${repo.name})${hits.length ? `: ${hits.length} new violation(s)` : ""}`);
      if (hits.length) return { repo: repo.name, check, failing: "The repo's convention rules (the factory's ast-grep lint)", out: violationsText(hits) };
    }
  }
  return null;
}

export function just({ cwd, justfile, recipe }: { cwd: string; justfile: string; recipe: string }): Promise<RunResult> {
  return live({ file: "just", args: ["--justfile", justfile, "--working-directory", ".", recipe], cwd, detail: `just ${recipe}` });
}

export function hasRecipe({ cwd, justfile, recipe }: { cwd: string; justfile: string; recipe: string }): boolean {
  return spawnSync("just", ["--justfile", justfile, "--show", recipe], { cwd }).status === 0;
}

const drafted = z.object({ justfile: z.string().describe("A complete justfile: setup, typecheck, lint, test, plus format and build when the repo has them"), notes: z.string() });

// An agent drafts the missing recipes from the repo's own tools into .factory/justfiles/<name>/. `red`: the recipes
// of its last draft that failed on the untouched base, with their output, to fix.
async function draftRecipes({ run, agents, repo, existing, missing, red = [] }: {
  run: Run; agents: Agents; repo: Repo; existing?: string; missing: string[]; red?: { check: Check; out: string }[];
}): Promise<{ notes: string }> {
  const proposal = proposalFile({ run, repo });
  const { data } = await runAgent({
    role: agents.bootstrap,
    label: `bootstrap:${repo.name}`,
    cwd: join(run.workspace, repo.name),
    schema: drafted,
    vars: {
      missing: missing.join(", "),
      existing: existing ? `Keep the existing recipes verbatim:\n\`\`\`\n${readFileSync(existing, "utf8")}\n\`\`\`` : "",
      red: red.length
        ? `Your last draft:\n\`\`\`\n${readFileSync(proposal, "utf8")}\n\`\`\`\nThese recipes failed on the untouched base, so the recipe is wrong, not the code. Fix them (check each command's flags against the tool):\n${red.map((r) => `just ${r.check}:\n${tail({ text: r.out, lines: 30 })}`).join("\n\n")}`
        : "",
    },
  });
  writeFileSync(proposal, data.justfile);
  owned({ file: proposal });
  return { notes: data.notes };
}

// Drafted recipes, checked on the base: approved → committed to the repo, not approved (or --yes) → used for
// this run from .factory/.
async function adopt({ run, repo, existing, notes }: { run: Run; repo: Repo; existing?: string; notes: string }): Promise<string> {
  const proposal = proposalFile({ run, repo });
  const target = existing ?? join(run.workspace, repo.name, "justfile");
  const text = readFileSync(proposal, "utf8");
  const ok = await approve({ run, title: `Gate recipes for ${target}`, body: `${text}\n${notes}` });
  record({
    run,
    decision: { question: `Add gate recipes to ${repo.name}'s justfile?`, checked: ["lockfile", "Makefile", "justfile", "package.json"], default: "use them for this run only", blocking: true, answer: ok ? "approved, committed" : `not applied; used from ${relative(run.workspace, proposal)}`, by: run.yes ? "auto" : "me" },
  });
  if (!ok) return proposal;
  writeFileSync(target, text);
  commitAll({ run: { workspace: run.workspace, repos: [repo] }, message: "chore: add factory gate recipes" });
  return target;
}
