import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { checkWrites, snapshot, writeGuard } from "./guard.ts";

// A main checkout with untracked review rules, and a linked worktree of it where the agent works.
function repo(): { main: string; worktree: string } {
  const main = mkdtempSync(join(tmpdir(), "factory-guard-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: main, encoding: "utf8" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  mkdirSync(join(main, ".claude"));
  writeFileSync(join(main, ".claude", "review-rules.yml"), "[]\n");
  const worktree = `${main}-wt`;
  git("worktree", "add", "-q", worktree);
  return { main, worktree };
}

// What writeGuard decides for an agent in `cwd` writing `file`: the deny reason, or null when allowed.
async function denied({ cwd, file }: { cwd: string; file: string }): Promise<string | null> {
  const hook = writeGuard({ cwd }).hooks[0] as HookCallback;
  const out = (await hook({ tool_name: "Write", tool_input: { file_path: file } } as never, undefined, { signal: new AbortController().signal })) as {
    hookSpecificOutput?: { permissionDecisionReason?: string };
  };
  return out.hookSpecificOutput?.permissionDecisionReason ?? null;
}

describe("writeGuard", () => {
  it("denies an agent in a worktree editing the main checkout's review rules", async () => {
    const { main, worktree } = repo();
    assert.match((await denied({ cwd: worktree, file: join(main, ".claude", "review-rules.yml") })) ?? "", /a person edits it/);
  });

  it("denies creating REVIEW.md in the agent's own checkout", async () => {
    const { worktree } = repo();
    assert.match((await denied({ cwd: worktree, file: "REVIEW.md" })) ?? "", /a person edits it/);
  });

  it("lets an agent write the code it is working on", async () => {
    const { worktree } = repo();
    assert.equal(await denied({ cwd: worktree, file: "src/app.ts" }), null);
  });
});

describe("checkWrites", () => {
  it("stops the run when an agent rewrote the main checkout's review rules through Bash", () => {
    const { main, worktree } = repo();
    const before = snapshot({ cwd: worktree });
    writeFileSync(join(main, ".claude", "review-rules.yml"), "- id: x\n");
    assert.throws(() => checkWrites({ cwd: worktree, before, label: "fix" }), /changed the repo's checks.*review-rules\.yml/);
  });

  it("stops the run when an agent created REVIEW.md", () => {
    const { worktree } = repo();
    const before = snapshot({ cwd: worktree });
    writeFileSync(join(worktree, "REVIEW.md"), "# mine\n");
    assert.throws(() => checkWrites({ cwd: worktree, before, label: "fix" }), /REVIEW\.md/);
  });

  it("passes when the checks are untouched", () => {
    const { worktree } = repo();
    const before = snapshot({ cwd: worktree });
    writeFileSync(join(worktree, "app.ts"), "export {};\n");
    checkWrites({ cwd: worktree, before, label: "fix" });
  });
});
