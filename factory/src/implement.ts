import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import type { Commands, Implemented } from "./artifacts.ts";
import { semanticRules } from "./conventions.ts";
import { phaseText } from "./phase.ts";
import { limitWrites } from "./guard.ts";
import { clearScaffolding, commitAll, git, head, isTest, sh, untracked } from "./shell.ts";
import { contractText, decisionsText, designText, readDesign, readPhase, runTools, type Run } from "./state.ts";

export async function implementPhase({ run, agents, commands }: { run: Run; agents: Agents; commands: Commands }): Promise<Implemented> {
  const start = head({ cwd: run.worktree });
  const { text } = await runAgent({
    role: agents.implement,
    label: "implement",
    cwd: run.worktree,
    mcpServers: runTools({ run, by: "implement" }),
    vars: {
      phase: phaseText(readPhase(run)),
      design: designText(readDesign(run)),
      contract: contractText(run),
      decisions: decisionsText({ run }),
      conventions: semanticRules({ cwd: run.worktree }),
      gates: commands.required.map((g) => `\`just --justfile '${commands.justfile}' --working-directory . ${g}\``).join(", "),
    },
  });
  // An agent that ends its turn with a question in prose changes nothing; the review would then see an empty diff.
  if (!commitAll({ cwd: run.worktree, message: `feat: ${readPhase(run).title}` }) && !run.replan)
    throw new Error(`implement ended without changing any code. Its last words:\n${text.slice(-1500)}`);
  return { start, head: head({ cwd: run.worktree }), replan: run.replan };
}

const simplifyPlan = z.object({
  changes: z.array(z.object({
    files: z.array(z.string()).describe("Product files it edits, from the repository root"),
    what: z.string(),
    tests: z.array(z.object({ file: z.string(), name: z.string() })).describe("Tests that pin the behaviour it touches, existing or new"),
  })),
  command: z.string().describe("Runs every test in tests, from the repository root; empty only when there are no changes"),
});

const CHECK_TIMEOUT_MS = 10 * 60_000;
const isPin = (path: string) => isTest(path) && /(^|[._-])pin([._-]|$)/.test(basename(path));

// Plan, pin, simplify. simplify-net plans the changes and names or writes (new `pin` files) the tests that pin what
// each touches; they must pass on the code as it is. simplify applies only the plan, to only its files. The script
// then undoes edits outside the plan, and the whole simplify when it adds lines or turns a pin red. Pin files are
// scaffolding: removed before the commit. Returns what was undone, and why.
export async function simplifyChange({ run, agents, start }: { run: Run; agents: Agents; start: string }): Promise<string[]> {
  const cwd = run.worktree;
  clearScaffolding({ cwd, is: isPin });
  const before = new Set(untracked({ cwd }));
  const { data } = await runAgent({
    role: agents["simplify-net"],
    label: "simplify-net",
    cwd,
    schema: simplifyPlan,
    hooks: { PreToolUse: [limitWrites({ cwd, allow: ({ path, exists }) => !exists && isPin(path), why: "simplify-net only creates new test files with `pin` in the name" })] },
    vars: { start },
  });
  git({ args: ["checkout", "--", "."], cwd });
  const pins = untracked({ cwd }).filter((f) => !before.has(f));
  const undone: string[] = [];
  const named = (t: { file: string; name: string }) => existsSync(join(cwd, t.file)) && readFileSync(join(cwd, t.file), "utf8").includes(t.name);
  const changes = data.changes.filter((c) => {
    const ok = c.tests.length > 0 && c.tests.every(named) && c.files.every((f) => !isTest(f));
    if (!ok) undone.push(`not applied, no test pins it: ${c.what}`);
    return ok;
  });
  const pinned = () => sh({ cmd: data.command, cwd, timeoutMs: CHECK_TIMEOUT_MS });
  if (changes.length && (!data.command.trim() || pinned().code !== 0)) {
    undone.push("skipped: the pin tests don't pass on the code as it is");
    changes.length = 0;
  }
  if (changes.length) {
    const planned = new Set(changes.flatMap((c) => c.files));
    await runAgent({
      role: agents.simplify,
      label: "simplify",
      cwd,
      hooks: { PreToolUse: [limitWrites({ cwd, allow: ({ path }) => planned.has(path), why: "simplify edits only the files its plan names, never a test" })] },
      vars: { start, changes: changes.map((c) => `- ${c.what} (${c.files.join(", ")})`).join("\n") },
    });
    const keep = new Set([...before, ...pins]);
    undone.push(...undoOutside({ cwd, planned, keep }));
    const created = untracked({ cwd }).filter((f) => !keep.has(f));
    const added = addedLines({ cwd, created });
    const red = added <= 0 && pinned().code !== 0;
    if (added > 0 || red) {
      git({ args: ["checkout", "--", "."], cwd });
      for (const f of created) rmSync(join(cwd, f), { force: true });
      undone.push(added > 0 ? `undone: simplify added ${added} lines net` : "undone: a pin test went red");
    }
  }
  for (const f of pins) rmSync(join(cwd, f), { force: true });
  return undone;
}

// Bash edits the hook can't see: tracked files outside the plan go back, new files outside it are deleted.
function undoOutside({ cwd, planned, keep }: { cwd: string; planned: Set<string>; keep: Set<string> }): string[] {
  const modified = git({ args: ["diff", "--name-only"], cwd }).split("\n").filter((f) => f && !planned.has(f));
  const created = untracked({ cwd }).filter((f) => !keep.has(f) && !planned.has(f));
  if (modified.length) git({ args: ["checkout", "--", ...modified], cwd });
  for (const f of created) rmSync(join(cwd, f), { force: true });
  return [...modified, ...created].map((f) => `undone: ${f} is outside the plan`);
}

// Lines added minus lines removed: uncommitted changes to tracked files, plus every line of the new files.
function addedLines({ cwd, created }: { cwd: string; created: string[] }): number {
  const fresh = created.reduce((sum, f) => sum + readFileSync(join(cwd, f), "utf8").split("\n").length, 0);
  return fresh + git({ args: ["diff", "--numstat"], cwd })
    .split("\n")
    .filter(Boolean)
    .reduce((sum, row) => {
      const [add, del] = row.split("\t");
      return sum + (Number(add) || 0) - (Number(del) || 0);
    }, 0);
}
