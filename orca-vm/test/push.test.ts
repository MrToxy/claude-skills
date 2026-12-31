import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, beforeEach, describe, it } from "node:test";

const root = mkdtempSync(join(tmpdir(), "orca-vm-test-"));
process.env.ORCA_VM_HOME = join(root, "state");
process.env.ORCA_VM_GITHUB_URL = join(root, "github");
const { prepareMirror, pushUpdates } = await import("../src/github.ts");
const { mirrorDir, setOwned } = await import("../src/config.ts");

const ZERO = "0".repeat(40);
const slug = "acme/app";
const vm = "vm1";
const github = join(root, "github/acme/app.git");
const work = join(root, "work");
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const commit = (text: string) => {
  writeFileSync(join(work, "file"), text);
  git("-C", work, "add", "file");
  git("-C", work, "commit", "-qm", text);
  return git("-C", work, "rev-parse", "HEAD");
};
const push = ({ branch, to, ref = `refs/heads/${branch}`, name = vm }: { branch?: string; to: string; ref?: string; name?: string }) => {
  const pack = to === ZERO ? execFileSync("git", ["-C", work, "pack-objects", "-q", "--stdout"], { input: "" }) : execFileSync("git", ["-C", work, "pack-objects", "-q", "--revs", "--stdout"], { input: `${to}\n` });
  return pushUpdates({ vm: name, slug, token: "t", updates: [{ from: ZERO, to, ref }], pack: Readable.from([pack]), protectedBranches: ["develop"] });
};
const readBranch = (branch: string) => {
  try {
    return git("--git-dir", github, "rev-parse", "-q", "--verify", `refs/heads/${branch}`);
  } catch {
    return null;
  }
};

beforeEach(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  git("init", "-q", "--bare", "-b", "main", github);
  git("init", "-q", "-b", "main", work);
  commit("first");
  git("-C", work, "push", "-q", github, "main", "main:theirs", "main:develop");
  await prepareMirror({ slug, token: "t", checkout: work });
});
after(() => rmSync(root, { recursive: true, force: true }));

describe("pushing from a VM", () => {
  it("creates a branch, lands it on GitHub and in the VM's mirror", async () => {
    const to = commit("mine");
    await push({ branch: "me/new", to });
    assert.equal(readBranch("me/new"), to);
    assert.equal(git("--git-dir", mirrorDir(slug), "rev-parse", "refs/heads/me/new"), to);
  });
  it("rewrites and deletes a branch it created", async () => {
    await push({ branch: "me/new", to: commit("one") });
    git("-C", work, "reset", "-q", "--hard", "HEAD~1");
    const rewritten = commit("two");
    await push({ branch: "me/new", to: rewritten });
    assert.equal(readBranch("me/new"), rewritten);
    await push({ branch: "me/new", to: ZERO });
    assert.equal(readBranch("me/new"), null);
  });
  it("never touches a branch that was there before, unless it is handed over", async () => {
    const before = readBranch("theirs");
    const to = commit("mine");
    await assert.rejects(push({ branch: "theirs", to }), /was on GitHub before/);
    await assert.rejects(push({ branch: "theirs", to: ZERO }), /was on GitHub before/);
    assert.equal(readBranch("theirs"), before);
    setOwned({ name: vm, repo: slug, branch: "theirs", sha: before });
    await push({ branch: "theirs", to });
    assert.equal(readBranch("theirs"), to);
  });
  it("never touches a branch another VM created", async () => {
    await push({ branch: "me/new", to: commit("one") });
    await assert.rejects(push({ branch: "me/new", to: commit("two"), name: "vm2" }), /was on GitHub before/);
  });
  it("refuses protected branches, the default branch and tags", async () => {
    const to = commit("mine");
    await assert.rejects(push({ branch: "main", to }), /protected/);
    await assert.rejects(push({ branch: "develop", to }), /protected/);
    await assert.rejects(push({ ref: "refs/tags/v1", to }), /only branches/);
  });
  it("does not overwrite what someone else added to its branch, and goes on once that is merged", async () => {
    const mine = commit("mine");
    await push({ branch: "me/new", to: mine });
    const theirs = commit("theirs");
    git("-C", work, "push", "-q", github, `${theirs}:refs/heads/me/new`);
    git("-C", work, "reset", "-q", "--hard", mine);
    await assert.rejects(push({ branch: "me/new", to: commit("mine again") }), /moved on GitHub/);
    assert.equal(readBranch("me/new"), theirs);
    git("-C", work, "reset", "-q", "--hard", theirs);
    const merged = commit("on top");
    await push({ branch: "me/new", to: merged });
    assert.equal(readBranch("me/new"), merged);
  });
});
