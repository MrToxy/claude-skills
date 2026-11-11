import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Design } from "./artifacts.ts";
import { askUnprovenUi, loadRules } from "./flow.ts";
import type { Run } from "./state.ts";

type Kind = Design["acceptance"][number]["evidence"]["kind"];

// A repo whose phase changed `files` since `start`, with a design note whose criteria use `kinds`.
function phase({ files, kinds }: { files: string[]; kinds: Kind[] }): { run: Run; start: string } {
  const worktree = mkdtempSync(join(tmpdir(), "factory-flow-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const start = git("rev-parse", "HEAD");
  for (const f of files) writeFileSync(join(worktree, f), "changed\n");
  git("add", "-A");
  git("commit", "-q", "-m", "phase");
  const dir = join(worktree, ".factory");
  mkdirSync(dir);
  const design: Design = {
    approach: "a",
    nonGoals: [],
    acceptance: kinds.map((kind, i) => ({ criterion: `c${i}`, tests: [], evidence: { kind, what: "w" } })),
    done: "d",
  };
  writeFileSync(join(dir, "preflight.json"), JSON.stringify({ answered: 0, asked: 0, design }));
  const run = { worktree, dir, store: dir, slug: "p", yes: true } as Run;
  return { run, start };
}

describe("askUnprovenUi", () => {
  it("stops a --yes run whose phase changed UI files with no screenshot or video criterion", async () => {
    const { run, start } = phase({ files: ["index.html", "app.mjs"], kinds: ["test", "log"] });
    await assert.rejects(askUnprovenUi({ run, start }), /changes UI files \(index\.html\)/);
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
  // A repo whose base commit holds `.review-rules.yml` with `text`, or no such file when `text` is undefined.
  function repo({ text }: { text?: string }): { run: Run; rev: string } {
    const worktree = mkdtempSync(join(tmpdir(), "factory-rules-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, encoding: "utf8" }).trim();
    git("init", "-q");
    if (text !== undefined) writeFileSync(join(worktree, ".review-rules.yml"), text);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "base");
    return { run: { worktree } as Run, rev: git("rev-parse", "HEAD") };
  }

  it("gives no rules when the repo has no rules file", () => {
    assert.deepEqual(loadRules(repo({})), []);
  });

  it("gives no rules for an empty rules file", () => {
    assert.deepEqual(loadRules(repo({ text: "" })), []);
  });

  it("reads each rule's id, why and globs", () => {
    const rules = loadRules(repo({ text: "- id: auth\n  why: decides who is signed in\n  globs: [src/auth/**]\n" }));
    assert.deepEqual(rules, [{ id: "auth", why: "decides who is signed in", globs: ["src/auth/**"] }]);
  });

  it("stops on a rule without globs instead of running with no rules", () => {
    assert.throws(() => loadRules(repo({ text: "- id: auth\n  why: decides who is signed in\n" })), /not a list of \{ id, why, globs \}/);
  });

  it("stops on a file that is not YAML", () => {
    assert.throws(() => loadRules(repo({ text: "- id: [unclosed\n" })));
  });
});
