import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import { spawn, spawnSync } from "node:child_process";
import { commitAll, tail, type Run as RunResult } from "./shell.ts";
import { busy, line } from "./ledger.ts";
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
  const setup = await just({ run, justfile, recipe: "setup" });
  if (setup.code !== 0) throw new Error(`just setup failed (exit ${setup.code}):\n${tail({ text: setup.out, lines: 40 })}`);
  const present = CHECKS.filter((check) => hasRecipe({ cwd: run.worktree, justfile, recipe: check }));
  const baselineRed: Check[] = [];
  for (const check of present) {
    const { code } = await just({ run, justfile, recipe: check });
    line(`  ${code === 0 ? "✓" : "✗"} just ${check} (baseline)`);
    if (code !== 0) baselineRed.push(check);
  }
  return { justfile, required: present.filter((c) => !baselineRed.includes(c)), baselineRed };
}

// Runs the required checks; on the first red one a fix agent gets the output tail. Exit code decides.
export async function gatesUntilGreen({ run, gates, agents, attempts = 3 }: { run: Run; gates: Gates; agents: Agents; attempts?: number }): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const red = await firstRed({ run, gates });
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

async function firstRed({ run, gates }: { run: Run; gates: Gates }): Promise<{ check: Check; out: string } | null> {
  for (const check of gates.required) {
    const result = await just({ run, justfile: gates.justfile, recipe: check });
    line(`  ${result.code === 0 ? "✓" : "✗"} just ${check}`);
    if (result.code !== 0) return { check, out: result.out };
  }
  return null;
}

// Async so the ledger's spinner keeps ticking through a long recipe; every chunk of output is a sign of life.
function just({ run, justfile, recipe }: { run: Run; justfile: string; recipe: string }): Promise<RunResult> {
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

function hasRecipe({ cwd, justfile, recipe }: { cwd: string; justfile: string; recipe: string }): boolean {
  return spawnSync("just", ["--justfile", justfile, "--show", recipe], { cwd }).status === 0;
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
