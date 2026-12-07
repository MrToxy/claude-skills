import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { catalog } from "./repos.ts";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

describe("catalog", () => {
  it("rejects an origin on a host that only ends in github.com", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-host-")));
    const path = join(dir, "web");
    mkdirSync(path);
    git({ cwd: path, args: ["init", "-q", "-b", "main"] });
    git({ cwd: path, args: ["commit", "-q", "--allow-empty", "-m", "base"] });
    git({ cwd: path, args: ["remote", "add", "origin", "https://notgithub.com/o/web.git"] });

    assert.throws(() => catalog({ dir }), /web has no GitHub origin/);
  });
});
