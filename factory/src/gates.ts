import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { spawn, spawnSync } from "node:child_process";
import { runAgent, type Agents } from "./agents.ts";
import { CHECKS, type Check, type Commands } from "./artifacts.ts";
import { newViolations, violationsText } from "./conventions.ts";
import { commitAll, git, head, isProof, tail, type Run as RunResult } from "./shell.ts";
import { busy, line } from "./ledger.ts";
import { limitWrites, owned } from "./guard.ts";
import { answer, approve, record, type Run } from "./state.ts";

// The gate contract: the script only ever calls these recipes, and only their exit codes count.
// REQUIRED must exist (drafted when missing); format and build run only when the repo defines them.
const REQUIRED = ["setup", "typecheck", "lint", "test"] as const;

// Finds or drafts the recipes, runs setup, and records which checks were green before any change.
// A drafted recipe red on untouched code is presumed wrong: the bootstrap agent gets its output and fixes it, twice
// at most. typecheck, lint or test still red at the base goes to me: run without it, or stop. Other checks red at
// the base are reported, not required: the phase can't be blamed for them.
export async function prepareGates({ run, agents }: { run: Run; agents: Agents }): Promise<Commands> {
  const existing = ["justfile", "Justfile", ".justfile"].map((f) => join(run.worktree, f)).find((f) => existsSync(f));
  const missing = existing ? REQUIRED.filter((recipe) => !hasRecipe({ cwd: run.worktree, justfile: existing, recipe })) : [...REQUIRED];
  const draft = missing.length ? await draftRecipes({ run, agents, existing, missing }) : null;
  const justfile = draft ? join(run.dir, "justfile") : existing!;
  line("  … just setup");
  const setup = await just({ run, justfile, recipe: "setup" });
  if (setup.code !== 0) throw new Error(`just setup failed (exit ${setup.code}):\n${tail({ text: setup.out, lines: 40 })}`);
  let red = await baseline({ run, justfile, checks: CHECKS.filter((check) => hasRecipe({ cwd: run.worktree, justfile, recipe: check })) });
  for (let attempt = 1; draft && red.length && attempt <= 2; attempt++) {
    await draftRecipes({ run, agents, existing, missing, red });
    red = await baseline({ run, justfile, checks: red.map((r) => r.check).filter((check) => hasRecipe({ cwd: run.worktree, justfile, recipe: check })) });
  }
  for (const r of red.filter((r) => (REQUIRED as readonly string[]).includes(r.check))) await allowRed({ run, ...r });
  const used = draft ? await adopt({ run, existing, notes: draft.notes }) : justfile;
  const present = CHECKS.filter((check) => hasRecipe({ cwd: run.worktree, justfile: used, recipe: check }));
  const baselineRed = red.map((r) => r.check);
  return { justfile: used, required: present.filter((c) => !baselineRed.includes(c)), baselineRed };
}

async function baseline({ run, justfile, checks }: { run: Run; justfile: string; checks: Check[] }): Promise<{ check: Check; out: string }[]> {
  const red: { check: Check; out: string }[] = [];
  for (const check of checks) {
    line(`  … just ${check} (baseline)`);
    const { code, out } = await just({ run, justfile, recipe: check });
    line(`  ${code === 0 ? "✓" : "✗"} just ${check} (baseline)`);
    if (code !== 0) red.push({ check, out });
  }
  return red;
}

// A required check red before any change: I decide whether the phase runs without it. --yes stops.
async function allowRed({ run, check, out }: { run: Run; check: Check; out: string }): Promise<void> {
  const { answer: reply } = await answer({
    run,
    question: { question: `\`just ${check}\` is red on the base, before any change. Run this phase without it? (yes, or enter to stop)`, checked: [tail({ text: out, lines: 15 })], default: "stop the run", blocking: true },
  });
  if (!/^y(es)?\b/i.test(reply.trim())) throw new Error(`just ${check} is red on the base; stopped:\n${tail({ text: out, lines: 40 })}`);
}

// Runs the required checks; on the first red one a fix agent gets the output tail. Exit code decides.
// The same check still red: the next attempt continues the last one's session, so it sees what it already tried.
export async function gatesUntilGreen({ run, gates, agents, attempts = 3 }: { run: Run; gates: Commands; agents: Agents; attempts?: number }): Promise<{ green: Check[]; fixes: number; head: string }> {
  let last = null as { check: Check; sessionId: string | null } | null;
  for (let attempt = 1; ; attempt++) {
    const red = await firstRed({ run, gates });
    if (!red) return { green: gates.required, fixes: attempt - 1, head: head({ cwd: run.worktree }) };
    if (attempt > attempts) throw new Error(`gate ${red.check} still red after ${attempts} fix attempts:\n${tail({ text: red.out, lines: 40 })}`);
    const { sessionId } = await runAgent({
      role: agents["fix-gate"],
      label: `fix:${red.check}`,
      cwd: run.worktree,
      resume: last?.check === red.check ? (last.sessionId ?? undefined) : undefined,
      hooks: { PreToolUse: [limitWrites({ cwd: run.worktree, allow: ({ path }) => !isProof(path), why: "A prove test is a review finding's spec: fix the code, not the test." })] },
      vars: {
        failing: red.failing,
        format_hint: red.check === "format" ? "; run the repo's own formatter on the files the phase changed" : "",
        output: tail({ text: red.out, lines: 200 }),
      },
    });
    last = { check: red.check, sessionId };
    const proofs = git({ args: ["diff", "--name-only"], cwd: run.worktree }).split("\n").filter(isProof);
    if (proofs.length) git({ args: ["checkout", "--", ...proofs], cwd: run.worktree }); // Bash edits the hook can't see
    commitAll({ cwd: run.worktree, message: `fix: make ${red.check} pass` });
  }
}

// `lint` is the repo's recipe, then the factory's convention rules. These run even when the repo's lint was
// red at base: only violations base did not have count.
async function firstRed({ run, gates }: { run: Run; gates: Commands }): Promise<{ check: Check; failing: string; out: string } | null> {
  for (const check of CHECKS) {
    if (gates.required.includes(check)) {
      const result = await just({ run, justfile: gates.justfile, recipe: check });
      line(`  ${result.code === 0 ? "✓" : "✗"} just ${check}`);
      if (result.code !== 0) return { check, failing: `\`just ${check}\``, out: result.out };
    }
    if (check !== "lint") continue;
    const hits = newViolations({ cwd: run.worktree });
    line(`  ${hits.length ? "✗" : "✓"} conventions lint${hits.length ? `: ${hits.length} new violation(s)` : ""}`);
    if (hits.length) return { check, failing: "The repo's convention rules (the factory's ast-grep lint)", out: violationsText(hits) };
  }
  return null;
}

// Async so the ledger's spinner keeps ticking through a long recipe; every chunk of output is a sign of life.
export function just({ run, justfile, recipe }: { run: Run; justfile: string; recipe: string }): Promise<RunResult> {
  busy({ detail: `just ${recipe}` });
  return new Promise((resolve, reject) => {
    const child = spawn("just", ["--justfile", justfile, "--working-directory", ".", recipe], { cwd: run.worktree });
    let out = "";
    const take = (chunk: Buffer) => {
      out += chunk.toString();
      busy({ detail: `just ${recipe}` });
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (status) => resolve({ code: status ?? 1, out }));
  });
}

export function hasRecipe({ cwd, justfile, recipe }: { cwd: string; justfile: string; recipe: string }): boolean {
  return spawnSync("just", ["--justfile", justfile, "--show", recipe], { cwd }).status === 0;
}

const drafted = z.object({ justfile: z.string().describe("A complete justfile: setup, typecheck, lint, test, plus format and build when the repo has them"), notes: z.string() });

// An agent drafts the missing recipes from the repo's own tools into .factory/justfile. `red`: the recipes of its
// last draft that failed on the untouched base, with their output, to fix.
async function draftRecipes({ run, agents, existing, missing, red = [] }: {
  run: Run; agents: Agents; existing?: string; missing: string[]; red?: { check: Check; out: string }[];
}): Promise<{ notes: string }> {
  const proposal = join(run.dir, "justfile");
  const { data } = await runAgent({
    role: agents.bootstrap,
    label: "bootstrap",
    cwd: run.worktree,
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
async function adopt({ run, existing, notes }: { run: Run; existing?: string; notes: string }): Promise<string> {
  const proposal = join(run.dir, "justfile");
  const target = existing ?? join(run.worktree, "justfile");
  const text = readFileSync(proposal, "utf8");
  const ok = await approve({ run, title: `Gate recipes for ${target}`, body: `${text}\n${notes}` });
  record({
    run,
    decision: { question: "Add gate recipes to the repo justfile?", checked: ["lockfile", "Makefile", "justfile", "package.json"], default: "use them for this run only", blocking: true, answer: ok ? "approved, committed" : "not applied; used from .factory/justfile", by: run.yes ? "auto" : "me" },
  });
  if (!ok) return proposal;
  writeFileSync(target, text);
  commitAll({ cwd: run.worktree, message: "chore: add factory gate recipes" });
  return target;
}
