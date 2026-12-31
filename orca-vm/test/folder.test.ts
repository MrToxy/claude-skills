import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-vm-folder-")));
process.env.ORCA_VM_HOME = join(root, "state");
const { applyChanges, stageFolder } = await import("../src/folder.ts");

const mac = join(root, "mac");
const inVm = join(root, "vm");
const review = join(root, "state/kept/vm1-review");
const COPIED = [".gitignore", ".implement/state.md", "AGENTS.md", "history/a.md", "plan.md", "run.sh"];
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "-C", inVm, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const write = ({ to, text }: { to: string; text: string }) => {
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, text);
};
const read = (file: string) => (existsSync(join(mac, file)) ? readFileSync(join(mac, file), "utf8") : null);
const copyIn = async () => {
  rmSync(inVm, { recursive: true, force: true });
  await stageFolder({ path: mac, to: inVm, skip: ["history/**/*.png"], carry: [".implement"] });
  git("init", "-q", "-b", "main");
  git("add", "-Af");
  git("commit", "-q", "-m", "copied");
  git("update-ref", "refs/orca-vm/copied", "HEAD");
};
const pull = () => {
  const received = mkdtempSync(join(root, "received-"));
  const tar = execFileSync("bash", [join(import.meta.dirname, "../vm/folder-changes.sh"), inVm]);
  execFileSync("tar", ["-xf", "-", "-C", received], { input: tar });
  return applyChanges({ name: "vm1", folder: mac, received });
};

beforeEach(async () => {
  rmSync(root, { recursive: true, force: true });
  const files = {
    "plan.md": "old", "AGENTS.md": "rules", "run.sh": "echo", "history/a.png": "img", "history/a.md": "a", ".env": "X=1", "x/.env.local": "X=1",
    "skipped/tmp": "t", ".gitignore": "skipped/\n.implement/\n", ".implement/state.md": "s",
  };
  for (const [file, text] of Object.entries(files)) write({ to: join(mac, file), text });
  await copyIn();
});
after(() => rmSync(root, { recursive: true, force: true }));

describe("a folder that lives only on the Mac", () => {
  it("goes in without env files, ignored files and what the config skips", () => {
    assert.deepEqual(git("ls-files").trim().split("\n").sort(), COPIED);
  });
  it("goes in the same way from a git repo, with files only hidden from commits", async () => {
    execFileSync("git", ["init", "-q", mac]);
    write({ to: join(mac, ".git/info/exclude"), text: "/project.json\n" });
    write({ to: join(mac, "project.json"), text: "{}" });
    await copyIn();
    assert.deepEqual(git("ls-files").trim().split("\n").sort(), [...COPIED, "project.json"].sort());
  });
  it("comes back from every worktree and branch, committed or not", () => {
    git("worktree", "add", "-q", "-b", "task", join(root, "task"));
    write({ to: join(root, "task/plan.md"), text: "new" });
    git("checkout", "-q", "-b", "side");
    write({ to: join(inVm, "history/side é.md"), text: "side" });
    git("add", ".");
    git("commit", "-qm", "side");
    git("checkout", "-q", "main");
    assert.deepEqual(pull().written.sort(), ["history/side é.md", "plan.md"]);
    assert.equal(read("plan.md"), "new");
    assert.equal(read("history/side é.md"), "side");
  });
  it("never replaces what changed on the Mac meanwhile", () => {
    write({ to: join(inVm, "plan.md"), text: "from the VM" });
    write({ to: join(inVm, "history/a.png"), text: "other" });
    write({ to: join(mac, "plan.md"), text: "from the Mac" });
    assert.deepEqual(pull().held.sort(), ["history/a.png", "plan.md"]);
    assert.equal(read("plan.md"), "from the Mac");
    assert.equal(readFileSync(join(review, "0/plan.md"), "utf8"), "from the VM");
  });
  it("comes back again after more work, and only once", () => {
    write({ to: join(inVm, "plan.md"), text: "one" });
    pull();
    write({ to: join(inVm, "plan.md"), text: "two" });
    assert.deepEqual(pull().written, ["plan.md"]);
    assert.equal(read("plan.md"), "two");
    assert.deepEqual(pull(), { written: [], held: [], deleted: [] });
  });
  it("holds back the second of two worktrees that changed one file", () => {
    git("worktree", "add", "-q", "-b", "task", join(root, "task"));
    write({ to: join(inVm, "plan.md"), text: "one" });
    write({ to: join(root, "task/plan.md"), text: "two" });
    assert.deepEqual(pull(), { written: ["plan.md"], held: ["plan.md"], deleted: [] });
    assert.equal(read("plan.md"), "one");
  });
  it("holds back changes to settings, scripts and agent instructions", () => {
    for (const file of [".claude/settings.json", "run.sh", "AGENTS.md"]) write({ to: join(inVm, file), text: "changed" });
    assert.deepEqual(pull().held.sort(), [".claude/settings.json", "AGENTS.md", "run.sh"]);
    assert.equal(read(".claude/settings.json"), null);
    assert.equal(read("run.sh"), "echo");
  });
  it("brings back no env files or installed packages", () => {
    for (const file of ["node_modules/x/index.md", ".env.test"]) write({ to: join(inVm, file), text: "x" });
    assert.deepEqual(pull(), { written: [], held: [], deleted: [] });
  });
  it("deletes nothing on the Mac", () => {
    rmSync(join(inVm, "plan.md"));
    assert.deepEqual(pull().deleted, ["plan.md"]);
    assert.equal(read("plan.md"), "old");
  });
  it("writes nothing outside the folder", () => {
    symlinkSync(root, join(mac, "out"));
    write({ to: join(inVm, "out/evil.md"), text: "x" });
    symlinkSync("/etc/hosts", join(inVm, "hosts.md"));
    assert.deepEqual(pull(), { written: [], held: ["out/evil.md"], deleted: [] });
    assert.equal(existsSync(join(root, "evil.md")), false);
    const received = mkdtempSync(join(root, "bad-"));
    write({ to: join(received, "0/label"), text: "x" });
    write({ to: join(received, "0/changes"), text: `:000000 100644 ${"0".repeat(40)} ${"1".repeat(40)} A\0../evil.md\0` });
    assert.throws(() => applyChanges({ name: "vm1", folder: mac, received }), /bad path/);
  });
});
