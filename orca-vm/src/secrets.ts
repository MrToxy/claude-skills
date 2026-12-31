import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOME, readJson } from "./config.ts";
import { run } from "./run.ts";

export type Secret = { env: string; host: string; value: string };
type CodexLogin = { auth_mode?: string; tokens?: { access_token?: string; account_id?: string } };

const KEYCHAIN = [
  { env: "CLAUDE_CODE_OAUTH_TOKEN", host: "api.anthropic.com", item: "factory-claude", isRequired: true },
  { env: "NPM_TOKEN", host: "registry.npmjs.org", item: "factory-npm", isRequired: false },
];
export const CODEX_ENV = "CODEX_CHATGPT_TOKEN";
const MIN_LEFT_MS = 3_600_000;

export const readSecrets = async () => {
  const secrets: Secret[] = [];
  for (const { env, host, item, isRequired } of KEYCHAIN) {
    const { code, stdout } = await run({ file: "security", args: ["find-generic-password", "-s", item, "-a", "factory", "-w"] });
    if (code === 0 && stdout.trim() !== "") secrets.push({ env, host, value: stdout.trim() });
    else if (isRequired) throw new Error(`no ${item} in Keychain: see README, "Once"`);
    else console.error(`${env}: no ${item} in Keychain, private npm packages will not install`);
  }
  const codex = readCodexLogin();
  if (codex != null) secrets.push({ env: CODEX_ENV, host: "chatgpt.com", value: codex.token });
  return { secrets, codexAccount: codex?.account };
};

const readCodexLogin = () => {
  const file = join(HOME, ".codex/auth.json");
  const { auth_mode, tokens } = existsSync(file) ? readJson<CodexLogin>(file) : {};
  if (auth_mode !== "chatgpt" || tokens?.access_token == null || tokens.account_id == null) {
    console.error("codex: no ChatGPT login on this Mac, Codex will not work in the VM");
    return null;
  }
  const { exp } = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url").toString()) as { exp: number };
  if (exp * 1000 - Date.now() < MIN_LEFT_MS) {
    console.error("codex: the login on this Mac is about to expire, run codex once, then resume the VM");
    return null;
  }
  return { token: tokens.access_token, account: tokens.account_id };
};
