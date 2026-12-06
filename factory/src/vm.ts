import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startBastion } from "./bastion.ts";
import { REVIEW_PATH, RULES_PATH, VERIFY_PATH } from "./artifacts.ts";
import { moveLegacyRules } from "./rules.ts";
import { exec, git, sh } from "./shell.ts";
import { RUNS, UI_PORT } from "./state.ts";

// Every run is one microsandbox VM: the factory, its agents, gates, harness and browser run inside it with no Claude
// sandbox. The VM gets no real credential: Claude's token is a microsandbox secret, swapped in at the network boundary
// for its own host only, and GitHub is reached only through the host's bastion (src/bastion.ts), with my gh login. It reads the host repo, factory and ~/.claude rules read-only, and writes only the plan's
// directory, the repo's plan stores and its outbox (<repo>/.factory/vms/<vm>/), where the branches and run state
// land when the factory exits. A VM is removed only after a no-pr run; `just resume <vm>` starts any other again.
const HERE = dirname(dirname(new URL(import.meta.url).pathname));
const IMAGE_DIR = join(HERE, "vm");
// Skills beside the factory whose SKILL.md is an agent's prompt (agents.ts skillBody); enter.sh copies each next to
// /opt/factory, so the same relative path finds it.
const SKILLS = ["review-rules", "local-stack"];

// Keychain items the launcher reads; the value goes to microsandbox, never into the VM.
const SECRETS = [{ env: "CLAUDE_CODE_OAUTH_TOKEN", item: "factory-claude", hosts: "api.anthropic.com" }];
// Codex on my ChatGPT subscription: the access token Codex keeps in ~/.codex/auth.json on the Mac (it lasts 10 days and
// Codex there refreshes it) is a secret for chatgpt.com. In the VM a custom model provider sends it from the env as a
// bearer token: no auth.json, so nothing in the VM refreshes it and no real token ever lands there.
const CODEX = { env: "CODEX_CHATGPT_TOKEN", hosts: "chatgpt.com", provider: "chatgpt-swap" };
const CODEX_MIN_LEFT_MS = 12 * 3600_000;

export async function runInVm({ argv }: { argv: string[] }): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      repo: { type: "string", default: process.cwd() },
      resume: { type: "string" },
      base: { type: "string", default: "main" },
      "no-pr": { type: "boolean", default: false },
      "vm-cpus": { type: "string", default: "6" },
      "vm-memory": { type: "string", default: "12G" },
    },
  });
  const repo = git({ args: ["rev-parse", "--show-toplevel"], cwd: resolve(String(values.repo)) });
  const name = typeof values.resume === "string" ? values.resume : `factory-${stamp()}`;
  const outbox = join(repo, ".factory", "vms", name);
  const env = { ...process.env, ...secretEnv() };
  const ghUser = values["no-pr"] ? "" : sh({ cmd: "gh api user --jq .login", cwd: repo }).out.trim();
  const noPr = !values["no-pr"] && !/^[\w-]+$/.test(ghUser);
  const args = innerArgs({ argv, noPr }).map((a) => (a === positionals[0] && existsSync(a) ? resolve(a) : a));
  if (noPr) console.log("gh is not logged in on this Mac: running with --no-pr");
  else if (ghUser) console.log(`github: as ${ghUser}, through the bastion`);

  if (values.resume) {
    if (!existsSync(outbox)) throw new Error(`no VM ${name} for ${repo}: ${outbox} is missing`);
    exec({ file: "msb", args: ["start", name], cwd: repo, env });
  } else {
    const input = positionals[0];
    try {
      await createVm({ name, repo, outbox, env, plan: input && existsSync(input) ? dirname(resolve(input)) : undefined, cpus: String(values["vm-cpus"]), memory: String(values["vm-memory"]) });
    } catch (error) {
      // msb can register the VM and then fail (an unset secret's env var): nothing ran in it, so it and its outbox go.
      sh({ cmd: `msb rm -f -q ${name}`, cwd: repo });
      rmSync(outbox, { recursive: true, force: true });
      throw error;
    }
  }
  // The Mac's page lists this run from the outbox; alive while this launcher is.
  writeFileSync(join(outbox, "pid"), `${process.pid}\n`);
  mkdirSync(dirname(RUNS), { recursive: true });
  appendFileSync(RUNS, `${JSON.stringify({ outbox, startedAt: new Date().toISOString() })}\n`);
  await ensureUi();
  const stopBastion = startBastion({ repo, outbox });
  const code = await enter({ name, repo, args, base: values.resume ? "" : String(values.base), resume: Boolean(values.resume) });
  stopBastion();
  return deliver({ name, repo, outbox, code });
}

// The token values, read from Keychain into the launcher's environment for msb, which keeps them on the host.
function secretEnv(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const s of SECRETS) {
    const r = sh({ cmd: `security find-generic-password -s ${s.item} -a factory -w`, cwd: homedir() });
    if (r.code === 0 && r.out.trim()) found[s.env] = r.out.trim();
    else throw new Error(`no ${s.item} token in Keychain: see README "VM"`);
  }
  const codex = chatgptLogin();
  if (codex) found[CODEX.env] = codex.token;
  return found;
}

// My Codex ChatGPT login, when it has the time left for a run; null (Codex agents fail in the VM) otherwise.
function chatgptLogin(): { token: string; account: string } | null {
  const file = join(homedir(), ".codex", "auth.json");
  const auth = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { auth_mode?: string; tokens?: { access_token?: string; account_id?: string } }) : {};
  const { access_token: token, account_id: account } = auth.tokens ?? {};
  if (auth.auth_mode !== "chatgpt" || !token || !account) {
    console.log("codex: not logged in with ChatGPT on this Mac (`codex login`): Codex agents will fail in the VM");
    return null;
  }
  const exp = (JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { exp: number }).exp * 1000;
  if (exp - Date.now() < CODEX_MIN_LEFT_MS) {
    console.log("codex: the ChatGPT token expires within 12 h: run any `codex` command on this Mac to refresh it, then retry");
    return null;
  }
  return { token, account };
}

// The factory's own arguments: the launcher's flags and --repo dropped (the VM sets its clone), --resume dropped
// (enter.sh finds the VM's one worktree).
function innerArgs({ argv, noPr }: { argv: string[]; noPr: boolean }): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (["--repo", "--resume", "--vm-cpus", "--vm-memory"].includes(a)) i++;
    else if (!/^--(repo|resume|vm-cpus|vm-memory)=/.test(a)) out.push(a);
  }
  return noPr ? [...out, "--no-pr"] : out;
}

async function createVm({ name, repo, outbox, env, plan, cpus, memory }: {
  name: string; repo: string; outbox: string; env: NodeJS.ProcessEnv; plan?: string; cpus: string; memory: string;
}): Promise<void> {
  mkdirSync(join(outbox, "runs"), { recursive: true });
  ignoreFactoryDir(repo);
  // The VM reads the host checkout read-only: rules from before the move to .claude/ are moved here.
  moveLegacyRules({ repo });
  if (!existsSync(join(outbox, "repo.git"))) git({ args: ["init", "-q", "--bare", join(outbox, "repo.git")], cwd: repo });
  const plans = join(repo, ".factory", "plans");
  mkdirSync(plans, { recursive: true });
  const home = stageHome({ outbox, codexAccount: env[CODEX.env] ? chatgptLogin()?.account : undefined });
  // Presented as the VM's node user (uid 1000), which runs the factory: git refuses a repo another uid owns.
  const node = "uid=1000,gid=1000";
  // A linked worktree's .git is a file naming the main repo's git dir by host path: mounted at that path, read-only.
  const common = resolve(repo, git({ args: ["rev-parse", "--git-common-dir"], cwd: repo }));
  const mounts = [
    ...(common === join(repo, ".git") ? [] : [`${common}:${common}:ro,${node}`]),
    `${repo}:/host/repo:ro,${node}`, `${HERE}:/host/factory:ro,${node}`,
    ...SKILLS.map((skill) => `${join(dirname(HERE), skill)}:/host/skills/${skill}:ro,${node}`), `${home}:/host/home:ro,${node}`,
    `${outbox}:/host/out:${node}`, `${plans}:/host/plans:${node}`, ...(plan ? [`${plan}:${plan}:${node}`] : []),
  ];
  const secrets = [...SECRETS, CODEX].filter((s) => env[s.env]).flatMap((s) => ["--secret", `${s.env}@${s.hosts}`]);
  exec({
    file: "msb",
    args: [
      "create", "--name", name, "-c", cpus, "-m", memory, "--net", "public",
      "--mount-owned", "/var/lib/docker:kind=disk,size=40G",
      ...mounts.flatMap((m) => ["--mount-dir", m]), ...secrets, ensureImage(),
    ],
    cwd: repo,
    env,
  });
  console.log(`vm: ${name} (${cpus} cpus, ${memory})`);
}

// The base image, tagged by its Dockerfile's hash: rebuilt with the host's Docker and loaded when the file changes.
function ensureImage(): string {
  const tag = `factory-vm:${createHash("sha256").update(readFileSync(join(IMAGE_DIR, "Dockerfile"))).digest("hex").slice(0, 12)}`;
  if (sh({ cmd: `msb image inspect ${tag}`, cwd: IMAGE_DIR }).code === 0) return tag;
  console.log(`building ${tag}`);
  const built = sh({ cmd: `docker build -q -t ${tag} . && docker save ${tag} | msb load -q -t ${tag}`, cwd: IMAGE_DIR });
  if (built.code !== 0) throw new Error(`building ${tag} failed:\n${built.out}`);
  return tag;
}

// What the agents keep from ~/.claude and ~/.codex: rules, agent definitions, skills (symlinks resolved) and Codex's
// model config, pointed at the swapped-token provider. Never settings.json (it turns the Claude sandbox on),
// credentials or transcripts.
function stageHome({ outbox, codexAccount }: { outbox: string; codexAccount?: string }): string {
  const home = join(outbox, "home");
  mkdirSync(join(home, "codex"), { recursive: true });
  const claude = join(homedir(), ".claude");
  // Links followed; links that resolve nowhere (a skill whose repo moved) are left out.
  rmSync(join(home, "claude"), { recursive: true, force: true });
  for (const part of ["CLAUDE.md", "agents", "skills"].filter((p) => existsSync(join(claude, p))))
    cpSync(join(claude, part), join(home, "claude", part), { recursive: true, dereference: true, filter: (src) => existsSync(src) });
  const codex = join(homedir(), ".codex", "config.toml");
  const config = existsSync(codex) ? readFileSync(codex, "utf8") : "";
  writeFileSync(join(home, "codex", "config.toml"), codexAccount ? codexConfig({ config, account: codexAccount }) : config);
  return home;
}

// My config with its model provider replaced (top-level keys must come before any table, so it goes first).
function codexConfig({ config, account }: { config: string; account: string }): string {
  return [
    `model_provider = "${CODEX.provider}"`,
    config.replace(/^model_provider\s*=.*$/m, ""),
    `[model_providers.${CODEX.provider}]`,
    `name = "ChatGPT, token swapped in at the VM boundary"`,
    `base_url = "https://chatgpt.com/backend-api/codex"`,
    `wire_api = "responses"`,
    `env_key = "${CODEX.env}"`,
    `requires_openai_auth = false`,
    `http_headers = { "ChatGPT-Account-Id" = "${account}" }`,
    "",
  ].join("\n");
}

// Runs enter.sh in the VM on this terminal, so questions and approvals reach me as they do on the host.
// No token values here: only `msb create` and `msb start` read them.
function enter({ name, repo, args, base, resume }: {
  name: string; repo: string; args: string[]; base: string; resume: boolean;
}): Promise<number> {
  const who = (key: string) => sh({ cmd: `git config ${key}`, cwd: repo }).out.trim();
  const vars = { GIT_NAME: who("user.name"), GIT_EMAIL: who("user.email"), VM_NAME: name, REPO_NAME: basename(repo), ORIGIN: httpsOrigin({ repo }), BASE: base, RESUME: resume ? "1" : "" };
  const child = spawn("msb", [
    "exec", ...(process.stdin.isTTY ? ["--tty"] : []), name, "--",
    "env", ...Object.entries(vars).map(([k, v]) => `${k}=${v}`), "bash", "/host/factory/vm/enter.sh", ...args,
  ], { cwd: repo, stdio: "inherit" });
  return new Promise((done) => child.on("close", (code) => done(code ?? 1)));
}

// The origin URL inside the VM, https like a clone's: conventions key their cache on it. Pushes go to the outbox.
function httpsOrigin({ repo }: { repo: string }): string {
  const r = sh({ cmd: "git remote get-url origin", cwd: repo });
  if (r.code !== 0) return "";
  const url = r.out.trim();
  const ssh = /^git@github\.com:(.+?)(\.git)?$/.exec(url);
  return ssh ? `https://github.com/${ssh[1]}.git` : url;
}

// The progress page on the Mac: one server for every run, VM or not, started by the first launcher that finds none.
async function ensureUi(): Promise<void> {
  const up = await fetch(`http://localhost:${UI_PORT}/api/runs`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
  if (!up) spawn(join(HERE, "node_modules", ".bin", "tsx"), [join(HERE, "src", "serve.ts")], { detached: true, stdio: "ignore" }).unref();
}

// Brings the factory branches into the host repo. A no-pr run's VM is removed; any other is stopped, its disk kept,
// for `just resume <vm>`: an opened PR's too, for the comments and CI that come after.
function deliver({ name, repo, outbox, code }: { name: string; repo: string; outbox: string; code: number }): number {
  sh({ cmd: `git fetch -q ${JSON.stringify(join(outbox, "repo.git"))} '+refs/heads/factory/*:refs/heads/factory/*'`, cwd: repo });
  // Rules and REVIEW.md the run's interview wrote (src/rules.ts); ones already on the host, written since, are kept.
  for (const path of [RULES_PATH, REVIEW_PATH]) {
    const sent = join(outbox, basename(path));
    if (!existsSync(sent) || existsSync(join(repo, path))) continue;
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    copyFileSync(sent, join(repo, path));
    gitExclude({ dir: repo, pattern: `/${path}` });
  }
  // The harness and recipes the local-stack stage built and proved (src/harness.ts sendBack): the harness into the
  // repo's git-excluded verify skill, the recipes into the local-stack skill beside the factory.
  if (existsSync(join(outbox, "verify"))) {
    cpSync(join(outbox, "verify"), join(repo, VERIFY_PATH), { recursive: true });
    gitExclude({ dir: repo, pattern: `/${VERIFY_PATH}` });
    console.log(`harness: copied to ${join(repo, VERIFY_PATH)}`);
  }
  if (existsSync(join(outbox, "recipes"))) cpSync(join(outbox, "recipes"), join(dirname(HERE), "local-stack", "recipes"), { recursive: true });
  const results = existsSync(join(outbox, "runs"))
    ? readdirSync(join(outbox, "runs")).map((slug) => join(outbox, "runs", slug, "result.json")).filter(existsSync)
    : [];
  const outcome = results.length ? (JSON.parse(readFileSync(results[0], "utf8")) as { outcome: string }).outcome : "unknown";
  // The VM printed its own FACTORY_RESULT, a path inside it; this one is on the host, and last.
  const report = () => results.length && console.log(`FACTORY_RESULT ${results[0]}`);
  if (outcome === "no-pr") {
    sh({ cmd: `msb stop ${name}; msb rm ${name}`, cwd: repo });
    console.log(`vm ${name} removed; run state in ${join(outbox, "runs")}`);
  } else {
    sh({ cmd: `msb stop ${name}`, cwd: repo });
    console.log(`vm ${name} stopped (${outcome}). Resume with: just resume ${name}`);
  }
  report();
  return code;
}

// .factory/ is run state (worktrees) or VM outboxes and plan stores (the checkout), never part of a branch.
export function ignoreFactoryDir(dir: string): void {
  // No trailing slash: in a VM run .factory is a symlink, which a directory-only pattern does not match.
  gitExclude({ dir, pattern: "/.factory" });
}

// A pattern in the repo's info/exclude, shared by every worktree of it: kept out of git without a .gitignore line.
export function gitExclude({ dir, pattern }: { dir: string; pattern: string }): void {
  const exclude = resolve(dir, git({ args: ["rev-parse", "--git-path", "info/exclude"], cwd: dir }));
  if (!existsSync(exclude) || !readFileSync(exclude, "utf8").split("\n").includes(pattern)) appendFileSync(exclude, `\n${pattern}\n`);
}

export function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
}
