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

// The browser session evidence uses: opened here, outside any sandbox, because Chrome can't start inside the agents'
// Bash sandbox; an agent can only drive a session that is already running.
export function browserSession(run: Run): string {
  return `factory-${run.slug.slice(-14)}`;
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

// Runs fn with what evidence needs: the browser session open, and the harness up when there is one; then closes
// both. The browser opens even without a harness: a screenshot of a page the agent serves itself needs it too.
export async function withHarness<T>({ run, fn }: { run: Run; fn: (up?: Ran) => Promise<T> }): Promise<T> {
  const session = browserSession(run);
  const opened = await live({ file: "agent-browser", args: ["--session", session, "open", "about:blank"], cwd: run.worktree, detail: "browser" }).catch((e: Error) => ({ code: 1, out: e.message }));
  line(`  ${opened.code === 0 ? "✓" : "✗"} browser session ${session}${opened.code === 0 ? "" : `: ${tail({ text: opened.out, lines: 3 })}`}`);
  const script = join(harnessDir(run), "harness.sh");
  try {
    if (!existsSync(script)) return await fn();
    line("  … harness up");
    const up = await live({ file: "bash", args: [script, "up"], cwd: run.worktree, detail: "harness up" });
    line(`  ${up.code === 0 ? "✓" : "✗"} harness up${up.code === 0 ? "" : ` (exit ${up.code})`}`);
    try {
      return await fn(up);
    } finally {
      const down = await live({ file: "bash", args: [script, "down"], cwd: run.worktree, detail: "harness down" });
      line(`  ${down.code === 0 ? "✓" : "✗"} harness down${down.code === 0 ? "" : `: ${tail({ text: down.out, lines: 5 })}`}`);
    }
  } finally {
    if (opened.code === 0) await live({ file: "agent-browser", args: ["--session", session, "close"], cwd: run.worktree, detail: "browser" });
  }
}
