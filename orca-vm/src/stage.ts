import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { HOME, readJson, vmDir, writeJson, type Vm } from "./config.ts";
import { stageFolder } from "./folder.ts";
import { must, run } from "./run.ts";
import { CODEX_ENV } from "./secrets.ts";

type Settings = { permissions?: { deny?: string[] }; env?: Record<string, string> } & Record<string, unknown>;

const HOME_PARTS = [".claude/CLAUDE.md", ".claude/DESIGN.md", ".claude/agents", ".claude/skills", ".claude/output-styles", ".conventions"];
const KEPT_SETTINGS = ["model", "outputStyle", "attribution", "effortLevel"];
export const LEFT_OUT = /^(\.env.*|node_modules|\.git|\.DS_Store|credentials.*|secrets)$/;

export const stageDir = (name: string) => join(vmDir(name), "staged");

type Staged = { vm: Vm; skip?: string[]; carry: string[]; codexAccount?: string; orcaUrl: string; brokerUrl: string };

export const stage = async ({ vm, skip, carry, codexAccount, orcaUrl, brokerUrl }: Staged) => {
  const folder = stageDir(vm.name);
  cpSync(join(import.meta.dirname, "../vm"), join(folder, "bin"), { recursive: true });
  for (const part of HOME_PARTS) copyFollowingLinks({ from: join(HOME, part), to: join(folder, "home", part) });
  stageAgentConfig({ home: join(folder, "home"), codexAccount });
  stageConsultConfig(join(folder, "home"));
  for (const { slug, path } of vm.repos) for (const name of carry) await copyCarried({ from: join(path, name), to: join(folder, "carry", slug, name) });
  if (vm.folder != null) await stageFolder({ path: vm.folder, to: join(folder, "folder"), skip, carry });
  const opened = vm.folder == null ? null : { path: vm.folder, ...(await readIdentity(vm.folder)) };
  const repos = await Promise.all(vm.repos.map(async (repo) => ({ ...repo, ...(await readIdentity(repo.path)) })));
  writeJson({ file: join(folder, "vm.json"), value: { name: vm.name, orcaUrl, brokerUrl, token: vm.token, home: HOME, carry, folder: opened, repos } });
};

const copyFollowingLinks = ({ from, to }: { from: string; to: string }) => {
  if (existsSync(from)) cpSync(realpathSync(from), to, { recursive: true, dereference: true, filter: (path) => existsSync(path) && !LEFT_OUT.test(basename(path)) });
};

export const copyCarried = async ({ from, to }: { from: string; to: string }) => {
  if (!existsSync(from)) return;
  const ignored = existsSync(join(from, ".git")) ? await must({ file: "git", args: ["-C", from, "ls-files", "-oi", "--exclude-standard", "--directory", "-z"] }) : "";
  const skipped = new Set(ignored.split("\0").filter(Boolean).map((path) => join(from, path.replace(/\/$/, ""))));
  cpSync(from, to, { recursive: true, filter: (path) => !lstatSync(path).isSymbolicLink() && !LEFT_OUT.test(basename(path)) && !skipped.has(path) });
};

const stageAgentConfig = ({ home, codexAccount }: { home: string; codexAccount?: string }) => {
  const file = join(HOME, ".claude/settings.json");
  const settings = existsSync(file) ? readJson<Settings>(file) : {};
  const env = Object.fromEntries(Object.entries(settings.env ?? {}).filter(([key]) => key.startsWith("CLAUDE_CODE_") && !/TOKEN|KEY|SECRET/.test(key)));
  const kept = Object.fromEntries(KEPT_SETTINGS.filter((key) => settings[key] != null).map((key) => [key, settings[key]]));
  const permissions = { deny: settings.permissions?.deny ?? [], defaultMode: "bypassPermissions" };
  writeJson({ file: join(home, ".claude/settings.json"), value: { ...kept, env, permissions, skipDangerousModePermissionPrompt: true } });
  writeJson({ file: join(home, ".claude.json"), value: { hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true } });
  if (codexAccount == null) return;
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex/config.toml"), buildCodexConfig(codexAccount));
};

const buildCodexConfig = (account: string) => {
  const file = join(HOME, ".codex/config.toml");
  const top = existsSync(file) ? readFileSync(file, "utf8").split(/^\[/m)[0] : "";
  return [
    ...(top.match(/^(model|model_reasoning_effort)\s*=.*$/gm) ?? []),
    'model_provider = "chatgpt-broker"',
    "[model_providers.chatgpt-broker]",
    'name = "ChatGPT, token swapped in outside the VM"',
    'base_url = "https://chatgpt.com/backend-api/codex"',
    'wire_api = "responses"',
    `env_key = "${CODEX_ENV}"`,
    "requires_openai_auth = false",
    `http_headers = { "ChatGPT-Account-Id" = "${account}" }`,
    "",
  ].join("\n");
};

const stageConsultConfig = (home: string) => {
  const part = ".config/consult-llm";
  const file = join(HOME, part, "config.yaml");
  if (!existsSync(file)) return;
  mkdirSync(join(home, part), { recursive: true });
  writeFileSync(join(home, part, "config.yaml"), readFileSync(file, "utf8").replace(/^.*(api_?key|token\b|secret).*\n?/gim, ""));
};

const readIdentity = async (path: string) => {
  const read = async (key: string) => (await run({ file: "git", args: ["-C", path, "config", key] })).stdout.trim();
  return { name: await read("user.name"), email: await read("user.email") };
};
