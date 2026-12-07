import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadAgents } from "./agents.ts";
import { startBastion } from "./bastion.ts";
import { REVIEW_PATH, RULES_PATH, VERIFY_PATH } from "./artifacts.ts";
import { extractPhase } from "./phase.ts";
import { catalog, checkPicks, confirmPicks, outsideRepos, pick, projectsDir, resolveBases, type Entry } from "./repos.ts";
import { moveLegacyRules } from "./rules.ts";
import { exec, git, sh } from "./shell.ts";
import { factoryHome, planStore, readRepos, RUNS, UI_PORT } from "./state.ts";

// Every run is one microsandbox VM over the repos picked here, on the Mac: the factory, its agents, gates, harness
// and browser run inside it with no Claude sandbox. The VM gets no real credential: Claude's token is a microsandbox
// secret, swapped in at the network boundary for its own host only, and GitHub is reached only through the host's
// bastions (src/bastion.ts, one per repo), with my gh login. It reads the repos, the plan, the factory and ~/.claude
// rules read-only, and writes only the plan stores (~/.factory/plans/, prompts/) and its outbox (~/.factory/vms/<vm>/),
// where the branches and run state land when the factory exits. A VM is removed only after a no-pr run;
// `just resume <vm>` starts any other again.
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

// A run repo as the launcher knows it: its host checkout and base; <outbox>/repos.json keeps them for a resume.
type VmRepo = { name: string; host: string; base: string };

/**
 * msb can register the VM and then fail (an unset secret's env var): nothing ran in it, so it and its outbox go.
 * The Mac's page lists this run from the outbox; alive while this launcher is.
 */
export async function runInVm({ argv }: { argv: string[] }): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      repo: { type: "string", multiple: true, default: [] },
      base: { type: "string", multiple: true, default: [] },
      agent: { type: "string", multiple: true, default: [] },
      resume: { type: "string" },
      yes: { type: "boolean", default: false },
      "no-pr": { type: "boolean", default: false },
      "vm-cpus": { type: "string", default: "6" },
      "vm-memory": { type: "string", default: "12G" },
    },
  });
  const name = typeof values.resume === "string" ? values.resume : `factory-${stamp()}`;
  const outbox = join(factoryHome(), "vms", name);
  const input = positionals[0] && existsSync(positionals[0]) ? realpathSync(positionals[0]) : positionals[0];
  const env = { ...process.env, ...secretEnv() };
  const ghUser = values["no-pr"] ? "" : sh({ cmd: "gh api user --jq .login", cwd: homedir() }).out.trim();
  const noPr = !values["no-pr"] && !/^[\w-]+$/.test(ghUser);
  if (noPr) console.log("gh is not logged in on this Mac: running with --no-pr");
  else if (ghUser) console.log(`github: as ${ghUser}, through the bastion`);

  let repos: VmRepo[];
  if (values.resume) {
    if (!existsSync(join(outbox, "repos.json")))
      throw new Error(existsSync(outbox) ? `${name} started before multi-repo runs; finish it with the previous factory or start again` : `no VM ${name}: ${outbox} is missing`);
    repos = JSON.parse(readFileSync(join(outbox, "repos.json"), "utf8")) as VmRepo[];
    exec({ file: "msb", args: ["start", name], cwd: homedir(), env });
  } else {
    if (!input) throw new Error("usage: just phase <plan-file | prompt> [phase] [--repo <name>]… [--base [name=]branch]… [flags]");
    repos = await runRepos({ input, phase: String(positionals[1] ?? ""), repo: strings(values.repo), base: strings(values.base), agent: strings(values.agent), yes: values.yes === true });
    await checkPhaseRepos({ input, phaseArg: String(positionals[1] ?? ""), repos, agent: strings(values.agent) });
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, "repos.json"), `${JSON.stringify(repos, null, 2)}\n`);
    if (existsSync(input)) {
      mkdirSync(dirname(planMark({ name })), { recursive: true });
      writeFileSync(planMark({ name }), `${input}\n`);
    }
    try {
      createVm({ name, repos, outbox, env, plan: existsSync(input) ? dirname(input) : undefined, cpus: String(values["vm-cpus"]), memory: String(values["vm-memory"]) });
    } catch (error) {
      sh({ cmd: `msb rm -f -q ${name}`, cwd: homedir() });
      rmSync(outbox, { recursive: true, force: true });
      throw error;
    }
  }
  const args = innerArgs({ argv, noPr, repos }).map((a) => (a === positionals[0] ? input : a));
  writeFileSync(join(outbox, "pid"), `${process.pid}\n`);
  mkdirSync(dirname(RUNS), { recursive: true });
  appendFileSync(RUNS, `${JSON.stringify({ outbox, startedAt: new Date().toISOString() })}\n`);
  await ensureUi();
  const stops = repos.map((r) => startBastion({ repo: r.host, bare: join(outbox, "git", `${r.name}.git`), dir: join(outbox, "bastion", r.name) }));
  const code = await enter({ name, repos, args, resume: Boolean(values.resume) });
  for (const stop of stops) stop();
  return deliver({ name, repos, outbox, code, plan: planOf({ name }) });
}

// The plan file this VM was launched with, recorded beside the outbox (never mounted, so the VM cannot rewrite it)
// so a resume (which is given no plan) applies to it.
function planMark({ name }: { name: string }): string {
  return join(factoryHome(), "plan-marks", name);
}

function planOf({ name }: { name: string }): string | undefined {
  const file = planMark({ name });
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
}

// The run's repos, decided here before any VM: --repo names (or paths) from the projects folder, else the repos
// agent's pick, which I approve with each base unless --yes, no terminal, or the plan's last phase used the same.
// Each base from --base, the plan's previous phase (its store's repos.json), then main.
async function runRepos({ input, phase, repo, base, agent, yes }: {
  input: string; phase: string; repo: string[]; base: string[]; agent: string[]; yes: boolean;
}): Promise<VmRepo[]> {
  const entries = catalog();
  const saved = existsSync(input) ? readRepos({ store: planStore({ input, slug: "", repos: entries }) }) : { repos: [] as string[], previous: {} };
  let names = repo.map((r) => entries.find((e) => e.name === r || (existsSync(r) && e.host === realpathSync(r)))?.name ?? r);
  if (names.length) checkPicks({ picks: names, catalog: entries });
  else {
    const picks = await pick({ input, phase, catalog: entries, agents: loadAgents({ overrides: agent }) });
    names = picks.map((p) => p.repo);
    const same = names.length === saved.repos.length && names.every((n) => saved.repos.includes(n));
    if (!yes && !same && process.stdin.isTTY)
      names = await confirmPicks({ picks, bases: resolveBases({ repos: chosen({ entries, names }), base, previous: saved.previous }), catalog: entries });
  }
  const picked = chosen({ entries, names });
  const bases = resolveBases({ repos: picked, base, previous: saved.previous });
  return picked.map((e) => ({ name: e.name, host: e.host, base: bases[e.name] }));
}

// Before any VM: the phase's own repos, extracted here, must all be run repos. An extraction that fails here (no login
// on the Mac, say) is left to the factory in the VM, which extracts and checks again before its first stage.
async function checkPhaseRepos({ input, phaseArg, repos, agent }: { input: string; phaseArg: string; repos: VmRepo[]; agent: string[] }): Promise<void> {
  const phase = await extractPhase({ input, phaseArg, agents: loadAgents({ overrides: agent }), cwd: projectsDir() }).then((r) => r.phase, (error) => {
    console.log(`phase check skipped on the Mac: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    return null;
  });
  const outside = phase && outsideRepos({ phase, repos: repos.map((r) => r.name) });
  if (outside) throw new Error(outside);
}

function chosen({ entries, names }: { entries: Entry[]; names: string[] }): Entry[] {
  return names.map((n) => entries.find((e) => e.name === n)!);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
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

// The factory's own arguments: the launcher's flags dropped, --repo and --base replaced by the repos decided here
// (by name: the VM clones each into its projects folder), --resume dropped (enter.sh finds the VM's one workspace).
function innerArgs({ argv, noPr, repos }: { argv: string[]; noPr: boolean; repos: VmRepo[] }): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (LAUNCHER_FLAGS.includes(a)) i++;
    else if (!LAUNCHER_FLAGS.some((f) => a.startsWith(`${f}=`))) out.push(a);
  }
  const picked = repos.flatMap((r) => ["--repo", r.name, "--base", `${r.name}=${r.base}`]);
  const end = out.indexOf("--");
  const flags = [...picked, ...(noPr ? ["--no-pr"] : [])];
  return end < 0 ? [...out, ...flags] : [...out.slice(0, end), ...flags, ...out.slice(end)];
}

const LAUNCHER_FLAGS = ["--repo", "--base", "--resume", "--vm-cpus", "--vm-memory"];

// Per repo, first: the VM reads the host checkout read-only, so rules from before the move to .claude/ are moved here.
function createVm({ name, repos, outbox, env, plan, cpus, memory }: {
  name: string; repos: VmRepo[]; outbox: string; env: NodeJS.ProcessEnv; plan?: string; cpus: string; memory: string;
}): void {
  mkdirSync(join(outbox, "runs"), { recursive: true });
  for (const repo of repos) {
    moveLegacyRules({ repo: repo.host });
    const bare = join(outbox, "git", `${repo.name}.git`);
    if (!existsSync(bare)) {
      mkdirSync(dirname(bare), { recursive: true });
      git({ args: ["init", "-q", "--bare", bare], cwd: repo.host });
    }
  }
  for (const dir of ["plans", "prompts"]) mkdirSync(join(factoryHome(), dir), { recursive: true });
  const home = stageHome({ outbox, codexAccount: env[CODEX.env] ? chatgptLogin()?.account : undefined });
  const secrets = [...SECRETS, CODEX].filter((s) => env[s.env]).flatMap((s) => ["--secret", `${s.env}@${s.hosts}`]);
  exec({
    file: "msb",
    args: [
      "create", "--name", name, "-c", cpus, "-m", memory, "--net", "public",
      "--mount-owned", "/var/lib/docker:kind=disk,size=40G",
      ...vmArgs({ repos: repos.map((r) => ({ ...r, common: commonDir({ repo: r.host }) })), outbox, home, plan, factory: HERE, factoryHome: factoryHome() }),
      ...secrets, ensureImage(),
    ],
    cwd: homedir(),
    env,
  });
  console.log(`vm: ${name} (${cpus} cpus, ${memory}): ${repos.map((r) => `${r.name} ← ${r.base}`).join(", ")}`);
}

// A linked worktree's .git is a file naming the main repo's git dir by host path; the VM needs it at that path.
function commonDir({ repo }: { repo: string }): string {
  return resolve(repo, git({ args: ["rev-parse", "--git-common-dir"], cwd: repo }));
}

// The VM's mounts, as msb flags: each run repo read-only at /host/repos/<name> (with its git dir when it is a linked
// worktree), the plan's folder read-only at its own path (the plan store is keyed on it), the factory, skills and
// staged home read-only; writable only the outbox and the plan stores. Owned by the VM's node user (uid 1000), which
// runs the factory: git refuses a repo another uid owns.
export function vmArgs({ repos, outbox, home, plan, factory, factoryHome }: {
  repos: { name: string; host: string; common: string }[]; outbox: string; home: string; plan?: string; factory: string; factoryHome: string;
}): string[] {
  const node = "uid=1000,gid=1000";
  const mounts = [
    ...repos.flatMap((r) => [
      `${r.host}:/host/repos/${r.name}:ro,${node}`,
      ...(r.common === join(r.host, ".git") ? [] : [`${r.common}:${r.common}:ro,${node}`]),
    ]),
    `${factory}:/host/factory:ro,${node}`,
    ...SKILLS.map((skill) => `${join(dirname(factory), skill)}:/host/skills/${skill}:ro,${node}`),
    `${home}:/host/home:ro,${node}`,
    `${outbox}:/host/out:${node}`,
    `${join(factoryHome, "plans")}:/host/plans:${node}`,
    `${join(factoryHome, "prompts")}:/host/prompts:${node}`,
    ...(plan ? [`${plan}:${plan}:ro,${node}`] : []),
  ];
  return mounts.flatMap((m) => ["--mount-dir", m]);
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
/**
 * Links followed; links that resolve nowhere (a skill whose repo moved) are left out.
 */
function stageHome({ outbox, codexAccount }: { outbox: string; codexAccount?: string }): string {
  const home = join(outbox, "home");
  mkdirSync(join(home, "codex"), { recursive: true });
  const claude = join(homedir(), ".claude");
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
// No token values here: only `msb create` and `msb start` read them. REPOS: one "name base origin" line per repo.
function enter({ name, repos, args, resume }: { name: string; repos: VmRepo[]; args: string[]; resume: boolean }): Promise<number> {
  const who = (key: string) => sh({ cmd: `git config ${key}`, cwd: repos[0].host }).out.trim();
  const vars = {
    GIT_NAME: who("user.name"), GIT_EMAIL: who("user.email"), VM_NAME: name, RESUME: resume ? "1" : "",
    REPOS: repos.map((r) => `${r.name} ${r.base} ${httpsOrigin({ repo: r.host })}`).join("\n"),
  };
  const child = spawn("msb", [
    "exec", ...(process.stdin.isTTY ? ["--tty"] : []), name, "--",
    "env", ...Object.entries(vars).map(([k, v]) => `${k}=${v}`), "bash", "/host/factory/vm/enter.sh", ...args,
  ], { cwd: homedir(), stdio: "inherit" });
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

// Brings each repo's factory branches into its host checkout, then the plan update I approved into the plan (the VM
// mounts it read-only). A no-pr run's VM is removed; any other is stopped, its disk kept, for `just resume <vm>`:
// an opened PR's too, for the comments and CI that come after.
/**
 * The VM printed its own FACTORY_RESULT, a path inside it; this one is on the host, and last.
 */
function deliver({ name, repos, outbox, code, plan }: { name: string; repos: VmRepo[]; outbox: string; code: number; plan?: string }): number {
  for (const repo of repos) deliverRepo({ repo, outbox });
  if (existsSync(join(outbox, "recipes"))) cpSync(join(outbox, "recipes"), join(dirname(HERE), "local-stack", "recipes"), { recursive: true });
  const runs = existsSync(join(outbox, "runs")) ? readdirSync(join(outbox, "runs")).map((slug) => join(outbox, "runs", slug)) : [];
  if (plan) for (const dir of runs) applyPlanUpdate({ dir, plan });
  const results = runs.map((dir) => join(dir, "result.json")).filter(existsSync);
  const outcome = results.length ? (JSON.parse(readFileSync(results[0], "utf8")) as { outcome: string }).outcome : "unknown";
  const report = () => results.length && console.log(`FACTORY_RESULT ${results[0]}`);
  if (outcome === "no-pr") {
    sh({ cmd: `msb stop ${name}; msb rm ${name}`, cwd: homedir() });
    console.log(`vm ${name} removed; run state in ${join(outbox, "runs")}`);
  } else {
    sh({ cmd: `msb stop ${name}`, cwd: homedir() });
    console.log(`vm ${name} stopped (${outcome}). Resume with: just resume ${name}`);
  }
  report();
  return code;
}

// One repo's branches from its outbox git, the rules and REVIEW.md the run's interview wrote (src/rules.ts; ones
// already on the host, written since, are kept), and the harness the local-stack stage built and proved
// (src/harness.ts sendBack), into the repo's git-excluded verify skill.
function deliverRepo({ repo, outbox }: { repo: VmRepo; outbox: string }): void {
  const bare = join(outbox, "git", `${repo.name}.git`);
  if (existsSync(bare)) sh({ cmd: `git fetch -q ${JSON.stringify(bare)} '+refs/heads/factory/*:refs/heads/factory/*'`, cwd: repo.host });
  for (const path of [RULES_PATH, REVIEW_PATH]) {
    const sent = join(outbox, "rules", repo.name, basename(path));
    if (!existsSync(sent) || existsSync(join(repo.host, path))) continue;
    mkdirSync(dirname(join(repo.host, path)), { recursive: true });
    copyFileSync(sent, join(repo.host, path));
    gitExclude({ dir: repo.host, pattern: `/${path}` });
  }
  const harness = join(outbox, "verify", repo.name);
  if (existsSync(harness)) {
    cpSync(harness, join(repo.host, VERIFY_PATH), { recursive: true });
    gitExclude({ dir: repo.host, pattern: `/${VERIFY_PATH}` });
    console.log(`harness: copied to ${join(repo.host, VERIFY_PATH)}`);
  }
}

// The plan update I said yes to in the VM (plan-update.json applied): its new text, after the first separator of
// plan-update.md, written to the plan this launch was given, never to a path the VM names, and once: a marker beside
// it keeps a later resume from overwriting what I edited since.
function applyPlanUpdate({ dir, plan }: { dir: string; plan: string }): void {
  const file = join(dir, "plan-update.json");
  const applied = join(dir, "plan-update.applied");
  if (!existsSync(file) || existsSync(applied)) return;
  const update = JSON.parse(readFileSync(file, "utf8")) as { applied: boolean; plan?: string };
  const proposal = join(dir, "plan-update.md");
  if (!update.applied || !existsSync(proposal)) return;
  if (!update.plan || !existsSync(update.plan) || realpathSync(update.plan) !== realpathSync(plan)) {
    console.log(`plan: update names ${update.plan}, not ${plan}: not applied`);
    return;
  }
  const text = readFileSync(proposal, "utf8");
  const at = text.indexOf(PLAN_SEPARATOR);
  if (at < 0) return;
  writeFileSync(plan, text.slice(at + PLAN_SEPARATOR.length));
  writeFileSync(applied, "");
  console.log(`plan: updated ${plan}`);
}

const PLAN_SEPARATOR = "\n\n---\n\n";

// .factory/ is run state (worktrees) or VM outboxes and plan stores (the checkout), never part of a branch.
/**
 * No trailing slash: in a VM run .factory is a symlink, which a directory-only pattern does not match.
 */
export function ignoreFactoryDir(dir: string): void {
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
