import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { line } from "./ledger.ts";
import { live, tail, type Run as Ran } from "./shell.ts";
import type { Run } from "./state.ts";

// The operator's local test harness, kept in the main checkout's .factory/harness/ (git-excluded, so never committed,
// yet the same for every worktree): harness.sh up|down, run from a worktree root, and harness.md saying how to use
// what it starts. When it is there, evidence runs with it up, and preflight, evidence and demo read harness.md.
function harnessDir(run: Run): string {
  return join(run.repo, ".factory", "harness");
}

// For a prompt: harness.md, and, while it is up, what `up` printed.
export function harnessText({ run, up }: { run: Run; up?: Ran }): string {
  const md = join(harnessDir(run), "harness.md");
  if (!existsSync(md)) return "No local harness: start the app the way the repo's README or justfile does.";
  const state = !up
    ? ""
    : up.code === 0
      ? `\n\nThe script started it for this worktree and stops it after you: use it, don't start, stop or reload it. \`up\` printed:\n${tail({ text: up.out, lines: 20 })}`
      : `\n\n\`harness.sh up\` failed (exit ${up.code}): evidence that needs the running app can't be captured; save this output as that evidence and say so.\n${tail({ text: up.out, lines: 40 })}`;
  return `A local harness for this repo, outside git, at ${harnessDir(run)}; scripts run from the worktree root:\n\n${readFileSync(md, "utf8").trim()}${state}`;
}

// Runs fn with the harness up for this worktree, then takes it down; without a harness, just fn.
export async function withHarness<T>({ run, fn }: { run: Run; fn: (up?: Ran) => Promise<T> }): Promise<T> {
  const script = join(harnessDir(run), "harness.sh");
  if (!existsSync(script)) return fn();
  line("  … harness up");
  const up = await live({ file: "bash", args: [script, "up"], cwd: run.worktree, detail: "harness up" });
  line(`  ${up.code === 0 ? "✓" : "✗"} harness up${up.code === 0 ? "" : ` (exit ${up.code})`}`);
  try {
    return await fn(up);
  } finally {
    const down = await live({ file: "bash", args: [script, "down"], cwd: run.worktree, detail: "harness down" });
    line(`  ${down.code === 0 ? "✓" : "✗"} harness down${down.code === 0 ? "" : `: ${tail({ text: down.out, lines: 5 })}`}`);
  }
}
