import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { commitAll, diff, heads } from "./shell.ts";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// A workspace with repos api, web and docs, each one committed file.
function workspace(): { workspace: string; repos: { name: string; host: string; base: string; branch: string }[] } {
  const ws = mkdtempSync(join(tmpdir(), "factory-shell-"));
  const names = ["api", "web", "docs"];
  for (const name of names) {
    const cwd = join(ws, name);
    mkdirSync(cwd);
    git({ cwd, args: ["init", "-q"] });
    git({ cwd, args: ["config", "user.name", "t"] });
    git({ cwd, args: ["config", "user.email", "t@t"] });
    writeFileSync(join(cwd, "old.txt"), "old\n");
    git({ cwd, args: ["add", "."] });
    git({ cwd, args: ["commit", "-q", "-m", "base"] });
  }
  return { workspace: ws, repos: names.map((name) => ({ name, host: join(ws, name), base: "main", branch: "factory/x" })) };
}

describe("commitAll", () => {
  it("commits only the repos that changed", () => {
    const run = workspace();
    const before = heads({ run });
    writeFileSync(join(run.workspace, "api", "new.txt"), "new\n");
    rmSync(join(run.workspace, "web", "old.txt"));

    const committed = commitAll({ run, message: "change" });

    assert.deepEqual(committed, ["api", "web"]);
    const after = heads({ run });
    assert.equal(after.docs, before.docs);
    assert.equal(git({ cwd: join(run.workspace, "api"), args: ["show", "--name-status", "--format=", "HEAD"] }), "A\tnew.txt");
    assert.equal(git({ cwd: join(run.workspace, "web"), args: ["show", "--name-status", "--format=", "HEAD"] }), "D\told.txt");
  });
});

describe("diff", () => {
  it("gives a single repo's diff with its name as the path prefix", () => {
    const run = workspace();
    const before = heads({ run });
    writeFileSync(join(run.workspace, "web", "old.txt"), "changed\n");
    commitAll({ run, message: "change" });

    const text = diff({ run, from: before });

    assert.match(text, /^diff --git a\/web\/old\.txt b\/web\/old\.txt$/m);
    assert.match(text, /^\+\+\+ b\/web\/old\.txt$/m);
    assert.doesNotMatch(text, /api|docs/);
  });
});
