import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";

const root = mkdtempSync(join(tmpdir(), "orca-vm-fetch-"));
process.env.ORCA_VM_HOME = join(root, "state");
process.env.ORCA_VM_GITHUB_URL = join(root, "github");
const { startBroker } = await import("../src/broker.ts");
const { findFreePort, mirrorDir, writeVm } = await import("../src/config.ts");
const { prepareMirror } = await import("../src/github.ts");

const work = join(root, "work");
const github = join(root, "github/acme/app.git");
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (text: string) => {
  writeFileSync(join(work, "file"), text);
  git("-C", work, "add", "file");
  git("-C", work, "commit", "-qm", text);
  git("-C", work, "push", "-q", github, "main");
  return git("-C", work, "rev-parse", "HEAD");
};

let server: Server;
let url: string;
const fetchAs = async ({ token = "vm-token", args }: { token?: string; args: string[] }) =>
  (await promisify(execFile)("git", ["-c", `http.extraHeader=Authorization: Bearer ${token}`, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();

before(async () => {
  mkdirSync(work, { recursive: true });
  git("init", "-q", "--bare", "-b", "main", github);
  git("init", "-q", "-b", "main", work);
  for (let i = 0; i < 40; i++) git("-C", work, "commit", "-q", "--allow-empty", "-m", `${i}`), git("-C", work, "tag", `t${i}`);
  commit("first");
  git("-C", work, "push", "-q", github, "--tags");
  await prepareMirror({ slug: "acme/app", token: "t", checkout: work });
  const brokerPort = await findFreePort();
  writeVm({ name: "vm1", provider: "microsandbox-local", brokerPort, token: "vm-token", repos: [{ slug: "acme/app", path: work, account: "me" }] });
  server = await startBroker({ name: "vm1", tokens: { "acme/app": "t" } });
  url = `http://127.0.0.1:${brokerPort}/git`;
});
after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

describe("fetching from a VM", () => {
  it("clones, then gets what landed on GitHub since", async (t) => {
    const clone = join(root, "clone.git");
    await fetchAs({ args: ["clone", "-q", "--mirror", `${url}/acme/app.git`, clone] });
    assert.equal(git("--git-dir", clone, "symbolic-ref", "HEAD"), "refs/heads/main");
    const later = commit("later");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 });
    await fetchAs({ args: ["--git-dir", clone, "fetch", "-q", "--prune", "origin"] });
    assert.equal(git("--git-dir", clone, "rev-parse", "refs/heads/main"), later);
  });
  it("refuses a wrong token and a repo that is not the VM's", async () => {
    await assert.rejects(fetchAs({ token: "nope", args: ["ls-remote", `${url}/acme/app.git`] }));
    await assert.rejects(fetchAs({ args: ["ls-remote", `${url}/acme/other.git`] }), /acme\/other is not a repo of this VM/);
  });
  it("cannot push that way", async () => {
    await assert.rejects(fetchAs({ args: ["-C", work, "push", `${url}/acme/app.git`, "main:me/new"] }));
  });
  it("survives a broken request", { timeout: 10_000 }, async () => {
    await fetch(`${url}/acme/app.git/git-upload-pack`, { method: "POST", headers: { authorization: "Bearer vm-token", "content-encoding": "gzip" }, body: "not gzip" }).then((answer) => answer.text()).catch(() => {});
    assert.match(await fetchAs({ args: ["ls-remote", `${url}/acme/app.git`, "main"] }), /refs\/heads\/main/);
  });
  it("leaves no git process behind when the VM hangs up", { timeout: 10_000 }, async () => {
    const mirror = mirrorDir("acme/app");
    const isServing = () => execFileSync("ps", ["-axo", "command"], { encoding: "utf8" }).includes(`upload-pack --stateless-rpc ${mirror}`);
    const sent = request(`${url}/acme/app.git/git-upload-pack`, { method: "POST", headers: { authorization: "Bearer vm-token" } });
    sent.on("error", () => {}).write("00");
    while (!isServing()) await new Promise((resolve) => setTimeout(resolve, 20));
    sent.destroy();
    while (isServing()) await new Promise((resolve) => setTimeout(resolve, 20));
  });
});
