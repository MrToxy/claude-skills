import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { spawn, spawnSync } from "node:child_process";
import { runAgent, type Agents } from "./agents.ts";
import { CHECKS, type Check, type Commands } from "./artifacts.ts";
import { newViolations, violationsText } from "./conventions.ts";
import { commitAll, head, tail, type Run as RunResult } from "./shell.ts";
import { busy, line } from "./ledger.ts";
import { approve, record, type Run } from "./state.ts";

// The gate contract: the script only ever calls these recipes, and only their exit codes count.
// REQUIRED must exist (drafted when missing); format and build run only when the repo defines them.
const REQUIRED = ["setup", "typecheck", "lint", "test"] as const;

// Finds or drafts the recipes, runs setup, and records which checks were green before any change.
// A check already red at the base is reported, not required: the phase can't be blamed for it.
export async function prepareGates({ run, agents }: { run: Run; agents: Agents }): Promise<Commands> {
  const justfile = await resolveJustfile({ run, agents });
  line("  … just setup");
  const setup = await just({ run, justfile, recipe: "setup" });
  if (setup.code !== 0) throw new Error(`just setup failed (exit ${setup.code}):\n${tail({ text: setup.out, lines: 40 })}`);
  const present = CHECKS.filter((check) => hasRecipe({ cwd: run.worktree, justfile, recipe: check }));
  const baselineRed: Check[] = [];
  for (const check of present) {
    line(`  … just ${check} (baseline)`);
    const { code } = await just({ run, justfile, recipe: check });
    line(`  ${code === 0 ? "✓" : "✗"} just ${check} (baseline)`);
    if (code !== 0) baselineRed.push(check);
  }
  return { justfile, required: present.filter((c) => !baselineRed.includes(c)), baselineRed };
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
      vars: {
        failing: red.failing,
        format_hint: red.check === "format" ? "; run the repo's own formatter on the files the phase changed" : "",
        output: tail({ text: red.out, lines: 200 }),
      },
    });
    last = { check: red.check, sessionId };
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

export function hasRecipe({ cwd, justfile, recipe }: { cwd: string; justfile: string; recipe: string }): boolean {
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
    role: agents.bootstrap,
    label: "bootstrap",
    cwd: run.worktree,
    schema: drafted,
    vars: {
      missing: missing.join(", "),
      existing: existing ? `Keep the existing recipes verbatim:\n\`\`\`\n${readFileSync(existing, "utf8")}\n\`\`\`` : "",
    },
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
