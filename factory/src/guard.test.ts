import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

// The same, with an untracked harness in the main checkout that the worktree links to (harness.ts linkHarness).
function repoWithHarness(): { main: string; worktree: string; harness: string } {
  const { main, worktree } = repo();
  const harness = join(main, ".claude", "skills", "verify");
  mkdirSync(join(harness, "mocks"), { recursive: true });
  writeFileSync(join(harness, "harness.json"), "{}\n");
  writeFileSync(join(harness, "mocks", "pay.ts"), "export const declines = true;\n");
  mkdirSync(join(worktree, ".claude", "skills"), { recursive: true });
  symlinkSync(harness, join(worktree, ".claude", "skills", "verify"));
  return { main, worktree, harness };
}

// What writeGuard decides for an agent in `cwd` writing `file`: the deny reason, or null when allowed.
async function denied({ cwd, file, editsHarness }: { cwd: string; file: string; editsHarness?: boolean }): Promise<string | null> {
  const hook = writeGuard({ cwd, editsHarness }).hooks[0] as HookCallback;
  const out = (await hook({ tool_name: "Write", tool_input: { file_path: file } } as never, undefined, { signal: new AbortController().signal })) as {
    hookSpecificOutput?: { permissionDecisionReason?: string };
  };
  return out.hookSpecificOutput?.permissionDecisionReason ?? null;
}

// A run's workspace: repos alpha and beta, each a worktree of a main checkout with untracked review rules.
function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "factory-guard-ws-"));
  const repos = ["alpha", "beta"].map((name) => {
    const { main } = repo();
    execFileSync("git", ["worktree", "add", "-q", "-b", "factory/x", join(ws, name)], { cwd: main });
    return { name, host: main, base: "main", branch: "factory/x" };
  });
  mkdirSync(join(ws, ".factory"));
  writeFileSync(join(ws, ".factory", "run.json"), JSON.stringify({ workspace: ws, repos }));
  return ws;
}

describe("writeGuard", () => {
  it("denies an agent in the workspace editing another repo's review rules", async () => {
    const ws = workspace();
    assert.match((await denied({ cwd: ws, file: "beta/.claude/review-rules.yml" })) ?? "", /a person edits it/);
    assert.equal(await denied({ cwd: ws, file: "beta/src/app.ts" }), null);
  });

  it("denies an agent in a worktree editing the main checkout's review rules", async () => {
    const { main, worktree } = repo();
    assert.match((await denied({ cwd: worktree, file: join(main, ".claude", "review-rules.yml") })) ?? "", /a person edits it/);
  });

  it("denies creating REVIEW.md in the agent's own checkout", async () => {
    const { worktree } = repo();
    assert.match((await denied({ cwd: worktree, file: "REVIEW.md" })) ?? "", /a person edits it/);
  });

  it("denies an agent editing a mock of the harness its worktree links to", async () => {
    const { worktree } = repoWithHarness();
    assert.match((await denied({ cwd: worktree, file: ".claude/skills/verify/mocks/pay.ts" })) ?? "", /only the local-stack stage builds it/);
  });

  it("lets the local-stack agent build the harness", async () => {
    const { worktree } = repoWithHarness();
    assert.equal(await denied({ cwd: worktree, file: ".claude/skills/verify/mocks/pay.ts", editsHarness: true }), null);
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

  it("stops the run when an agent weakened a harness mock through Bash", () => {
    const { worktree, harness } = repoWithHarness();
    const before = snapshot({ cwd: worktree });
    writeFileSync(join(harness, "mocks", "pay.ts"), "export const declines = false;\n");
    assert.throws(() => checkWrites({ cwd: worktree, before, label: "fix" }), /changed the repo's checks.*pay\.ts/);
  });

  it("ignores what the running stack writes into the harness: new files and its own state", () => {
    const { worktree, harness } = repoWithHarness();
    mkdirSync(join(harness, ".local-stack"));
    writeFileSync(join(harness, ".local-stack", "leases.json"), "[]\n");
    const before = snapshot({ cwd: worktree });
    writeFileSync(join(harness, "stack.log"), "up\n");
    writeFileSync(join(harness, ".local-stack", "leases.json"), "[{}]\n");
    checkWrites({ cwd: worktree, before, label: "evidence" });
  });

  it("lets the local-stack agent change the harness", () => {
    const { worktree, harness } = repoWithHarness();
    const before = snapshot({ cwd: worktree, editsHarness: true });
    writeFileSync(join(harness, "mocks", "pay.ts"), "export const declines = 'sometimes';\n");
    checkWrites({ cwd: worktree, before, label: "local-stack", editsHarness: true });
  });
});

// The main checkout (where the untracked review rules live) of the workspace's index-th repo.
function hostOf({ ws, index }: { ws: string; index: number }): string {
  return (JSON.parse(readFileSync(join(ws, ".factory", "run.json"), "utf8")) as { repos: { host: string }[] }).repos[index].host;
}

describe("workspace guard", () => {
  it("denies the workspace agent writing either repo's review rules and REVIEW.md, allows code in both", async () => {
    const ws = workspace();
    for (const name of ["alpha", "beta"]) {
      assert.match((await denied({ cwd: ws, file: `${name}/.claude/review-rules.yml` })) ?? "", /a person edits it/);
      assert.match((await denied({ cwd: ws, file: `${name}/REVIEW.md` })) ?? "", /a person edits it/);
      assert.equal(await denied({ cwd: ws, file: `${name}/src/app.ts` }), null);
    }
  });

  it("denies an absolute path through a symlink to a repo's review rules", async () => {
    const ws = workspace();
    symlinkSync(join(hostOf({ ws, index: 1 }), ".claude"), join(ws, "link"));
    assert.match((await denied({ cwd: ws, file: join(ws, "link", "review-rules.yml") })) ?? "", /a person edits it/);
  });

  it("stops the run when Bash rewrote the other repo's review rules from the workspace", () => {
    const ws = workspace();
    const before = snapshot({ cwd: ws });
    writeFileSync(join(hostOf({ ws, index: 1 }), ".claude", "review-rules.yml"), "- id: x\n");
    assert.throws(() => checkWrites({ cwd: ws, before, label: "fix" }), /changed the repo's checks.*review-rules\.yml/);
  });

  it("stops the run when Bash deleted a repo's review rules", () => {
    const ws = workspace();
    const before = snapshot({ cwd: ws });
    rmSync(join(hostOf({ ws, index: 0 }), ".claude", "review-rules.yml"));
    assert.throws(() => checkWrites({ cwd: ws, before, label: "fix" }), /changed the repo's checks/);
  });

  it("stops the run when Bash created REVIEW.md in a repo", () => {
    const ws = workspace();
    const before = snapshot({ cwd: ws });
    writeFileSync(join(ws, "beta", "REVIEW.md"), "# mine\n");
    assert.throws(() => checkWrites({ cwd: ws, before, label: "fix" }), /REVIEW\.md/);
  });
});
