import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { mirrorDir, readOwned, setOwned, vmDir } from "./config.ts";
import { must, run } from "./run.ts";

export type Update = { from: string; to: string; ref: string };
type Access = { slug: string; token: string };

const ZERO = /^0+$/;
const GITHUB = process.env.ORCA_VM_GITHUB_URL ?? "https://github.com";
const CREDENTIALS = ["-c", "credential.helper=", "-c", 'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'];

export const pushUpdates = async ({ vm, slug, token, updates, pack, protectedBranches }: Access & { vm: string; updates: Update[]; pack: Readable; protectedBranches: string[] }) => {
  const dir = await preparePushRepo({ vm, slug });
  await must({ file: "git", args: ["--git-dir", dir, "index-pack", "--stdin"], input: pack, env: gitEnv() });
  const planned = [];
  for (const update of updates) planned.push(await planPush({ vm, slug, token, dir, update, protectedBranches }));
  for (const { branch, to, expected } of planned) {
    const source = to == null ? "" : to;
    await must({
      file: "git",
      args: [...CREDENTIALS, "--git-dir", dir, "push", "-q", `--force-with-lease=refs/heads/${branch}:${expected}`, remoteOf(slug), `${source}:refs/heads/${branch}`],
      env: gitEnv(token),
    });
    setOwned({ name: vm, repo: slug, branch, sha: to });
  }
  await refreshMirror({ slug, token });
};

const preparePushRepo = async ({ vm, slug }: { vm: string; slug: string }) => {
  const dir = join(vmDir(vm), "push", `${slug}.git`);
  if (existsSync(dir)) return dir;
  await must({ file: "git", args: ["init", "-q", "--bare", dir], env: gitEnv() });
  mkdirSync(join(dir, "objects/info"), { recursive: true });
  writeFileSync(join(dir, "objects/info/alternates"), `${join(mirrorDir(slug), "objects")}\n`);
  return dir;
};

const planPush = async ({ vm, slug, token, dir, update, protectedBranches }: Access & { vm: string; dir: string; update: Update; protectedBranches: string[] }) => {
  const branch = /^refs\/heads\/([\w][\w./@+-]*)$/.exec(update.ref)?.[1];
  if (branch == null || !/^[0-9a-f]{40,64}$/.test(update.to)) throw new Error(`only branches can be pushed, not ${update.ref}`);
  if (protectedBranches.includes(branch) || branch === (await readDefaultBranch(slug))) throw new Error(`${branch} is protected`);
  const current = await readRemoteSha({ slug, token, branch });
  const own = readOwned(vm)[slug]?.[branch];
  const to = ZERO.test(update.to) ? null : update.to;
  if (current != null && own == null) throw new Error(`${branch} was on GitHub before this VM pushed it. To hand it over, on the Mac: orca-vm allow ${vm} ${branch} ${slug}`);
  if (current != null && current !== own && !(to != null && (await isAncestor({ dir, older: current, newer: to })))) {
    throw new Error(`${branch} moved on GitHub since this VM last pushed it: fetch and merge first`);
  }
  if (current == null && to == null) throw new Error(`${branch} is not on GitHub`);
  return { branch, to, expected: current ?? "" };
};

const readDefaultBranch = async (slug: string) => (await must({ file: "git", args: ["--git-dir", mirrorDir(slug), "symbolic-ref", "HEAD"], env: gitEnv() })).replace("refs/heads/", "");

export const readRemoteSha = async ({ slug, token, branch }: Access & { branch: string }) => {
  const line = await must({ file: "git", args: [...CREDENTIALS, "ls-remote", remoteOf(slug), `refs/heads/${branch}`], env: gitEnv(token) });
  return line === "" ? null : line.split(/\s/)[0];
};

const isAncestor = async ({ dir, older, newer }: { dir: string; older: string; newer: string }) =>
  (await run({ file: "git", args: ["--git-dir", dir, "merge-base", "--is-ancestor", older, newer], env: gitEnv() })).code === 0;

export const prepareMirror = async ({ slug, token, checkout }: Access & { checkout: string }) => {
  const dir = mirrorDir(slug);
  if (!existsSync(join(dir, "config"))) {
    await must({ file: "git", args: ["init", "-q", "--bare", dir], env: gitEnv() });
    await must({ file: "git", args: ["--git-dir", dir, "config", "gc.auto", "0"], env: gitEnv() });
    await must({ file: "git", args: ["--git-dir", dir, "remote", "add", "origin", remoteOf(slug)], env: gitEnv() });
    await run({ file: "git", args: ["--git-dir", dir, "fetch", "-q", checkout, "+refs/remotes/origin/*:refs/heads/*", "^refs/remotes/origin/HEAD"], env: gitEnv() });
  }
  await refreshMirror({ slug, token });
  const head = /^ref: (refs\/heads\/\S+)\s+HEAD/m.exec(await must({ file: "git", args: [...CREDENTIALS, "ls-remote", "--symref", remoteOf(slug), "HEAD"], env: gitEnv(token) }))?.[1];
  if (head == null) throw new Error(`${slug} has no default branch on GitHub`);
  await must({ file: "git", args: ["--git-dir", dir, "symbolic-ref", "HEAD", head], env: gitEnv() });
};

export const refreshMirror = async ({ slug, token, triesLeft = 3 }: Access & { triesLeft?: number }): Promise<void> => {
  const args = [...CREDENTIALS, "--git-dir", mirrorDir(slug), "fetch", "-q", "--prune", remoteOf(slug), "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
  const { code, stderr } = await run({ file: "git", args, env: gitEnv(token) });
  if (code === 0) return;
  if (triesLeft <= 1) throw new Error(`fetching ${slug} failed: ${stderr.trim()}`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  return refreshMirror({ slug, token, triesLeft: triesLeft - 1 });
};

/** Answers a git client's fetch over HTTP from the mirror. */
export const sendPack = async ({ slug, isListing, protocol, input, output }: { slug: string; isListing: boolean; protocol: string; input?: Readable; output: NodeJS.WritableStream }) => {
  if (isListing) output.write("001e# service=git-upload-pack\n0000");
  const args = ["upload-pack", "--stateless-rpc", ...(isListing ? ["--advertise-refs"] : []), mirrorDir(slug)];
  const { code, stderr } = await run({ file: "git", args, env: { ...gitEnv(), GIT_PROTOCOL: protocol }, input, stdoutTo: output });
  if (code !== 0) throw new Error(`sending ${slug} failed: ${stderr.trim()}`);
};

const remoteOf = (slug: string) => `${GITHUB}/${slug}.git`;

const gitEnv = (token?: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  ...(token == null ? {} : { GH_TOKEN: token }),
});

export const readSlug = async (path: string) => {
  const url = await must({ file: "git", args: ["-C", path, "config", "--get", "remote.origin.url"] });
  const slug = /github\.com[:/]([\w.-]+\/[\w.-]+?)(\.git)?\/?$/.exec(url)?.[1];
  if (slug == null) throw new Error(`${path}: origin is not on GitHub (${url.replace(/\/\/[^@/]*@/, "//")})`);
  return slug.toLowerCase();
};

export const findAccount = async ({ slug, preferred }: { slug: string; preferred?: string }) => {
  const { hosts } = JSON.parse(await must({ file: "gh", args: ["auth", "status", "--json", "hosts"] })) as { hosts: Record<string, { login: string; active: boolean }[]> };
  const logins = (hosts["github.com"] ?? []).sort((a, b) => Number(b.active) - Number(a.active)).map(({ login }) => login);
  for (const account of preferred == null ? logins : [preferred]) {
    const token = await must({ file: "gh", args: ["auth", "token", "--user", account] });
    const { code, stdout } = await run({ file: "gh", args: ["api", `repos/${slug}`, "--jq", ".permissions.push"], env: { ...process.env, GH_TOKEN: token } });
    if (code === 0 && stdout.trim() === "true") return { account, token };
  }
  throw new Error(`no gh login on this Mac can push to ${slug}`);
};
