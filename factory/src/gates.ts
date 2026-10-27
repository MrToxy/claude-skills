import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import { spawnSync } from "node:child_process";
import { commitAll, tail, type Run as RunResult } from "./shell.ts";
import { approve, record, type Run } from "./state.ts";

// The gate contract: the script only ever calls these recipes, and only their exit codes count.
// REQUIRED must exist (drafted when missing); format and build run only when the repo defines them.
const REQUIRED = ["setup", "typecheck", "lint", "test"] as const;
const CHECKS = ["format", "typecheck", "lint", "build", "test"] as const; // cheapest first
type Check = (typeof CHECKS)[number];

export type Gates = { justfile: string; required: Check[]; baselineRed: Check[] };

// Finds or drafts the recipes, runs setup, and records which checks were green before any change.
// A check already red at the base is reported, not required: the phase can't be blamed for it.
export async function prepareGates({ run, agents }: { run: Run; agents: Agents }): Promise<Gates> {
  const justfile = await resolveJustfile({ run, agents });
  const setup = just({ run, justfile, recipe: "setup" });
  if (setup.code !== 0) throw new Error(`just setup failed (exit ${setup.code}):\n${tail({ text: setup.out, lines: 40 })}`);
  const present = CHECKS.filter((check) => hasRecipe({ cwd: run.worktree, justfile, recipe: check }));
  const baselineRed = present.filter((check) => just({ run, justfile, recipe: check }).code !== 0);
  return { justfile, required: present.filter((c) => !baselineRed.includes(c)), baselineRed };
}

// Runs the required checks; on the first red one a fix agent gets the output tail. Exit code decides.
export async function gatesUntilGreen({ run, gates, agents, attempts = 3 }: { run: Run; gates: Gates; agents: Agents; attempts?: number }): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const red = firstRed({ run, gates });
    if (!red) return;
    if (attempt > attempts) throw new Error(`gate ${red.check} still red after ${attempts} fix attempts:\n${tail({ text: red.out, lines: 40 })}`);
    await runAgent({
      spec: agents.fix[0],
      label: `fix:${red.check}`,
      cwd: run.worktree,
      access: "write",
      prompt: `\`just ${red.check}\` fails. Fix the cause in the code (never weaken the check, skip tests, or edit the justfile)${red.check === "format" ? "; run the repo's own formatter on the files the phase changed" : ""}. Do not commit.

Output (last 200 lines):
\`\`\`
${tail({ text: red.out, lines: 200 })}
\`\`\``,
    });
    commitAll({ cwd: run.worktree, message: `fix: make ${red.check} pass` });
  }
}

function firstRed({ run, gates }: { run: Run; gates: Gates }): { check: Check; out: string } | null {
  for (const check of gates.required) {
    const result = just({ run, justfile: gates.justfile, recipe: check });
    console.log(`  ${result.code === 0 ? "✓" : "✗"} just ${check}`);
    if (result.code !== 0) return { check, out: result.out };
  }
  return null;
}

function just({ run, justfile, recipe }: { run: Run; justfile: string; recipe: string }): RunResult {
  return justIn({ cwd: run.worktree, args: ["--justfile", justfile, "--working-directory", ".", recipe] });
}

function hasRecipe({ cwd, justfile, recipe }: { cwd: string; justfile: string; recipe: string }): boolean {
  return justIn({ cwd, args: ["--justfile", justfile, "--show", recipe] }).code === 0;
}

function justIn({ cwd, args }: { cwd: string; args: string[] }): RunResult {
  const r = spawnSync("just", args, { cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const drafted = z.object({ justfile: z.string().describe("A complete justfile: setup, typecheck, lint, test, plus format and build when the repo has them"), notes: z.string() });

// The repo's justfile when it has the required recipes. Otherwise an agent drafts them from the repo's own
// tools; approved → committed to the repo, not approved (or --yes) → used for this run from .factory/.
async function resolveJustfile({ run, agents }: { run: Run; agents: Agents }): Promise<string> {
  const existing = ["justfile", "Justfile", ".justfile"].map((f) => join(run.worktree, f)).find((f) => existsSync(f));
  const missing = existing ? REQUIRED.filter((recipe) => !hasRecipe({ cwd: run.worktree, justfile: existing, recipe })) : [...REQUIRED];
  if (existing && missing.length === 0) return existing;

  const { data } = await runAgent({
    spec: agents.bootstrap[0],
    label: "bootstrap",
    cwd: run.worktree,
    access: "read",
    schema: drafted,
    prompt: `This repo needs a justfile with these recipes: setup (install deps), typecheck, lint, test. Missing: ${missing.join(", ")}.
Also add format (check only, never writes: e.g. \`prettier --check .\`, \`biome format .\`) when the repo has a formatter, and build when it has a build step CI runs; leave them out otherwise.
Read the lockfile, package.json scripts, Makefile, existing justfile, CI config and CLAUDE.md/AGENTS.md. Each recipe wraps the repo's own command (e.g. \`make test\`, \`pnpm lint\`); never invent tooling.
${existing ? `Keep the existing recipes verbatim:\n\`\`\`\n${readFileSync(existing, "utf8")}\n\`\`\`` : ""}
test = the fast unit suite a developer runs before pushing; no deploys, no external services unless the repo's own test command starts them.`,
  });
  const proposal = join(run.dir, "justfile");
  writeFileSync(proposal, data.justfile);
  const target = existing ?? join(run.worktree, "justfile");
  const ok = await approve({ run, title: `Gate recipes for ${target}`, body: `${data.justfile}\n${data.notes}` });
  record({
    run,
    decision: { question: "Add gate recipes to the repo justfile?", checked: ["lockfile", "Makefile", "justfile", "package.json"], default: "use them for this run only", blocking: true, answer: ok ? "approved, committed" : "not applied; used from .factory/justfile", by: run.yes ? "auto" : "me" },
  });
  if (!ok) return proposal;
  writeFileSync(target, data.justfile);
  commitAll({ cwd: run.worktree, message: "chore: add factory gate recipes" });
  return target;
}
