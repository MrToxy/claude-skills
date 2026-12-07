import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Evidence } from "./artifacts.ts";
import { onBase } from "./deliver.ts";
import type { Run } from "./state.ts";

describe("onBase", () => {
  // A phase that changed price.txt, added tax.txt, removed legacy.txt and added a test file; start is the commit before.
  function phase(): { run: Run; start: string; git: (...args: string[]) => string } {
    const worktree = mkdtempSync(join(tmpdir(), "factory-base-"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: worktree, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(join(worktree, "price.txt"), "10\n");
    writeFileSync(join(worktree, "legacy.txt"), "old\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const start = git("rev-parse", "HEAD");
    writeFileSync(join(worktree, "price.txt"), "12\n");
    writeFileSync(join(worktree, "tax.txt"), "2\n");
    git("rm", "-q", "legacy.txt");
    mkdirSync(join(worktree, "tests"));
    writeFileSync(join(worktree, "tests", "price.test.sh"), "grep -q 12 price.txt\n");
    git("add", ".");
    git("commit", "-q", "-m", "phase");
    return { run: { worktree } as Run, start, git };
  }

  const item = (tests: { command: string; code: number }[]): Evidence["items"][number] => ({
    criterion: "price includes tax", kind: "test", file: ".factory/evidence/1.txt", excerpt: "", steps: [],
    tests: tests.map((t) => ({ file: "tests/price.test.sh", name: "price", out: "", ...t })),
  });

  it("runs a green test on base's product files, keeping the phase's test file", () => {
    const { run, start } = phase();

    const [ran] = onBase({ run, start, items: [item([{ command: "bash tests/price.test.sh", code: 0 }])] });

    assert.notEqual(ran?.tests[0]?.base?.code, 0);
  });

  it("records a test that passes on base too", () => {
    const { run, start } = phase();

    const [ran] = onBase({ run, start, items: [item([{ command: "test -f tests/price.test.sh", code: 0 }])] });

    assert.equal(ran?.tests[0]?.base?.code, 0);
  });

  it("does not run a test that was red on the change", () => {
    const { run, start } = phase();

    const [ran] = onBase({ run, start, items: [item([{ command: "bash tests/price.test.sh", code: 1 }])] });

    assert.equal(ran?.tests[0]?.base, undefined);
  });

  it("puts every product file back as the phase left it", () => {
    const { run, start, git } = phase();

    onBase({ run, start, items: [item([{ command: "test -f legacy.txt && ! test -f tax.txt", code: 0 }])] });

    assert.equal(git("status", "--porcelain"), "");
    assert.equal(readFileSync(join(run.worktree, "price.txt"), "utf8"), "12\n");
    assert.ok(existsSync(join(run.worktree, "tax.txt")));
    assert.ok(!existsSync(join(run.worktree, "legacy.txt")));
  });
});
