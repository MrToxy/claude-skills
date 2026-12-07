import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { writeGuard } from "./guard.ts";

// A run's workspace: repos alpha and beta, each a worktree of a main checkout with untracked review rules.
function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "factory-guard-peer-"));
  const repos = ["alpha", "beta"].map((name) => {
    const main = mkdtempSync(join(tmpdir(), "factory-guard-main-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: main, encoding: "utf8" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    mkdirSync(join(main, ".claude"));
    writeFileSync(join(main, ".claude", "review-rules.yml"), "[]\n");
    git("worktree", "add", "-q", "-b", "factory/x", join(ws, name));
    return { name, host: main, base: "main", branch: "factory/x" };
  });
  mkdirSync(join(ws, ".factory"));
  writeFileSync(join(ws, ".factory", "run.json"), JSON.stringify({ workspace: ws, repos }));
  return ws;
}

async function denied({ cwd, file }: { cwd: string; file: string }): Promise<string | null> {
  const hook = writeGuard({ cwd }).hooks[0] as HookCallback;
  const out = (await hook({ tool_name: "Write", tool_input: { file_path: file } } as never, undefined, { signal: new AbortController().signal })) as {
    hookSpecificOutput?: { permissionDecisionReason?: string };
  };
  return out.hookSpecificOutput?.permissionDecisionReason ?? null;
}

// Per-repo stages (commands, review-rules, conventions, gates) run with cwd = <workspace>/<name>.
describe("writeGuard in a per-repo stage", () => {
  it("denies an agent in alpha editing beta's review rules", async () => {
    const ws = workspace();
    assert.match((await denied({ cwd: join(ws, "alpha"), file: "../beta/.claude/review-rules.yml" })) ?? "", /a person edits it/);
  });
});
