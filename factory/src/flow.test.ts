import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Design } from "./artifacts.ts";
import { askUnprovenUi } from "./flow.ts";
import { loadRules } from "./rules.ts";
import type { Heads } from "./shell.ts";
import type { Run } from "./state.ts";

type Kind = Design["acceptance"][number]["evidence"]["kind"];

// A workspace whose one repo, app, changed `files` since `start`, with a design note whose criteria use `kinds`.
function phase({ files, kinds }: { files: string[]; kinds: Kind[] }): { run: Run; start: Heads } {
  const workspace = mkdtempSync(join(tmpdir(), "factory-flow-"));
  const worktree = join(workspace, "app");
  mkdirSync(worktree);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const start = { app: git("rev-parse", "HEAD") };
  for (const f of files) writeFileSync(join(worktree, f), "changed\n");
  git("add", "-A");
  git("commit", "-q", "-m", "phase");
  const dir = join(workspace, ".factory");
  mkdirSync(dir);
  const design: Design = {
    approach: "a",
    nonGoals: [],
    acceptance: kinds.map((kind, i) => ({ criterion: `c${i}`, tests: [], evidence: { kind, what: "w" } })),
    done: "d",
  };
  writeFileSync(join(dir, "preflight.json"), JSON.stringify({ answered: 0, asked: 0, design }));
  const run = { workspace, repos: [{ name: "app", host: worktree, base: "main", branch: "factory/p" }], dir, store: dir, slug: "p", yes: true } as unknown as Run;
  return { run, start };
}

describe("askUnprovenUi", () => {
  it("stops a --yes run whose phase changed UI files with no screenshot or video criterion", async () => {
    const { run, start } = phase({ files: ["index.html", "app.mjs"], kinds: ["test", "log"] });
    await assert.rejects(askUnprovenUi({ run, start }), /changes UI files \(app\/index\.html\)/);
    const asked = JSON.parse(readFileSync(join(run.store, "questions.jsonl"), "utf8").trim());
    assert.equal(asked.by, "auto");
    assert.equal(asked.answer, "stop the run");
  });

  it("lets a phase with a screenshot criterion through", async () => {
    const { run, start } = phase({ files: ["index.html"], kinds: ["test", "screenshot"] });
    await askUnprovenUi({ run, start });
  });

  it("lets a phase that changed no UI file through", async () => {
    const { run, start } = phase({ files: ["app.mjs"], kinds: ["test"] });
    await askUnprovenUi({ run, start });
  });

  it("does not count a UI test file as UI", async () => {
    const { run, start } = phase({ files: ["Counter.test.tsx"], kinds: ["test"] });
    await askUnprovenUi({ run, start });
  });
});

describe("loadRules", () => {
  const RULE = "- id: auth\n  why: decides who is signed in\n  globs: [src/auth/**]\n";
  const AUTH = [{ id: "auth", why: "decides who is signed in", globs: ["src/auth/**"] }];

  // A main checkout with one commit, `base`; its untracked .claude/review-rules.yml holds `text`, none when undefined.
  function repo({ text }: { text?: string }): { repo: string; base: string; git: (...args: string[]) => string } {
    const dir = mkdtempSync(join(tmpdir(), "factory-rules-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    if (text !== undefined) {
      mkdirSync(join(dir, ".claude"));
      writeFileSync(join(dir, ".claude", "review-rules.yml"), text);
    }
    return { repo: dir, base: git("rev-parse", "HEAD"), git };
  }

  it("says the repo has no rules yet when the file is missing", () => {
    assert.equal(loadRules(repo({})), null);
  });

  it("gives no rules for an empty rules file", () => {
    assert.deepEqual(loadRules(repo({ text: "" })), []);
  });

  it("reads each rule's id, why and globs from the main checkout while the file is untracked", () => {
    assert.deepEqual(loadRules(repo({ text: RULE })), AUTH);
  });

  it("reads base's copy once the file is committed there, not the main checkout's edits", () => {
    const r = repo({ text: RULE });
    r.git("add", ".claude/review-rules.yml");
    r.git("commit", "-q", "-m", "rules");
    const base = r.git("rev-parse", "HEAD");
    writeFileSync(join(r.repo, ".claude", "review-rules.yml"), "");
    assert.deepEqual(loadRules({ repo: r.repo, base }), AUTH);
  });

  it("ignores a copy committed after base, as on the run's branch", () => {
    const r = repo({ text: RULE });
    r.git("checkout", "-q", "-b", "run");
    writeFileSync(join(r.repo, ".claude", "review-rules.yml"), "");
    r.git("add", ".claude/review-rules.yml");
    r.git("commit", "-q", "-m", "loosen");
    r.git("checkout", "-q", "-");
    mkdirSync(join(r.repo, ".claude"), { recursive: true });
    writeFileSync(join(r.repo, ".claude", "review-rules.yml"), RULE);
    assert.deepEqual(loadRules({ repo: r.repo, base: r.base }), AUTH);
  });

  it("moves rules from .factory/review-rules.yml to .claude/ the first time, git-excluded", () => {
    const r = repo({});
    mkdirSync(join(r.repo, ".factory"));
    writeFileSync(join(r.repo, ".factory", "review-rules.yml"), RULE);
    assert.deepEqual(loadRules(r), AUTH);
    assert.equal(existsSync(join(r.repo, ".factory", "review-rules.yml")), false);
    assert.equal(r.git("status", "--porcelain", "--untracked-files=all"), "");
  });

  it("stops on a rule without globs instead of running with no rules", () => {
    assert.throws(() => loadRules(repo({ text: "- id: auth\n  why: decides who is signed in\n" })), /not a list of \{ id, why, globs \}/);
  });

  it("stops on a file that is not YAML", () => {
    assert.throws(() => loadRules(repo({ text: "- id: [unclosed\n" })));
  });
});
