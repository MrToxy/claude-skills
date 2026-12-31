import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { findFreePort, HOME, readConfig, readVm, STATE, vmDir, writeVm, type Config, type Vm } from "./config.ts";
import { bringBack } from "./folder.ts";
import { findAccount, prepareMirror, readSlug } from "./github.ts";
import { PROVIDERS, type ProviderName } from "./provider.ts";
import { log, must, run } from "./run.ts";
import { readSecrets } from "./secrets.ts";
import { stage, stageDir } from "./stage.ts";

export const create = async ({ name, path }: { name: string; path: string }) => {
  const providerName: ProviderName = "microsandbox-local";
  const provider = PROVIDERS[providerName];
  const config = readConfig();
  const [{ folder, skip, repos }, { secrets, codexAccount }, image] = await Promise.all([findRepos({ path, config }), readSecrets(), provider.prepareImage()]);
  if (folder != null) log(`folder: ${folder}`);
  log(`repos: ${repos.map(({ slug, account }) => `${slug} as ${account}`).join(", ")}`);
  const vm: Vm = { name, provider: providerName, brokerPort: await findFreePort(), token: randomBytes(32).toString("hex"), repos, folder };
  writeVm(vm);
  try {
    await startBrokerProcess(vm);
    const { cpus, memory, disk, dockerDisk, carry } = config;
    const { orcaUrl } = await provider.create({ name, image, cpus, memory, disk, dockerDisk, secrets, brokerPort: vm.brokerPort });
    log("VM up");
    await stage({ vm, skip, carry, codexAccount, orcaUrl, brokerUrl: `http://${provider.macHost}:${vm.brokerPort}` });
    await sendStaged(vm);
    return await boot(vm);
  } catch (error) {
    await stopBroker(name);
    await provider.remove(name);
    rmSync(vmDir(name), { recursive: true, force: true });
    throw error;
  }
};

const findRepos = async ({ path, config }: { path: string; config: Config }) => {
  const shared = await run({ file: "git", args: ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"] });
  const checkout = shared.code === 0 ? shared.stdout.trim().replace(/\/\.git$/, "") : path;
  const hasRemote = (await run({ file: "git", args: ["-C", checkout, "config", "--get", "remote.origin.url"] })).code === 0;
  const { with: others = [], skip } = pickSettings({ config, key: hasRemote ? await readSlug(checkout) : checkout });
  const repos = await Promise.all(
    [...(hasRemote ? [checkout] : []), ...others].map(async (place) => {
      const slug = await readSlug(place);
      const { account, token } = await findAccount({ slug, preferred: pickSettings({ config, key: slug }).account });
      await prepareMirror({ slug, token, checkout: place });
      return { slug, path: place, account };
    }),
  );
  return { folder: hasRemote ? undefined : checkout, skip, repos };
};

const pickSettings = ({ config, key }: { config: Config; key: string }) => Object.entries(config.repos).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1] ?? {};

const sendStaged = async ({ name, provider }: Vm) => {
  const tar = spawn("tar", ["--no-xattrs", "-C", stageDir(name), "-cf", "-", "."], { env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: ["ignore", "pipe", "inherit"] });
  const isPacked = once(tar, "close").then(([code]) => code === 0);
  const unpack = "mkdir -p /host && tar -C /host --no-same-owner -xf - && chmod -R a+rX /host";
  const { code, stderr } = await PROVIDERS[provider].exec({ name, user: "root", command: ["bash", "-c", unpack], input: tar.stdout });
  if (code !== 0 || !(await isPacked)) throw new Error(`could not copy files into the VM: ${stderr.trim()}`);
  rmSync(stageDir(name), { recursive: true });
};

const boot = async (vm: Vm) => {
  const { code, stdout, stderr } = await PROVIDERS[vm.provider].exec({ name: vm.name, user: "root", command: ["bash", "/host/bin/boot.sh"] });
  if (code !== 0) throw new Error(`the VM did not start:\n${stderr.trim()}`);
  log("Orca up");
  return { ...(JSON.parse(stdout) as Record<string, unknown>), userData: { provider: vm.provider, resourceId: vm.name } };
};

export const suspend = async (name: string) => {
  const vm = readVm(name);
  await bringBack(vm).catch((error: Error) => log(error.message));
  await PROVIDERS[vm.provider].stop(name);
  await stopBroker(name);
};

export const resume = async (name: string) => {
  const vm = readVm(name);
  const { secrets } = await readSecrets();
  await startBrokerProcess(vm);
  await PROVIDERS[vm.provider].start({ name, secrets });
  return boot(vm);
};

export const destroy = async (name: string) => {
  if (existsSync(join(vmDir(name), "vm.json"))) {
    const vm = readVm(name);
    const provider = PROVIDERS[vm.provider];
    if (await provider.checkExists(name)) await saveWork(vm);
    await stopBroker(name);
    await provider.remove(name);
  }
  rmSync(vmDir(name), { recursive: true, force: true });
};

const saveWork = async (vm: Vm) => {
  const { name, provider: providerName } = vm;
  const provider = PROVIDERS[providerName];
  const isRunning = (await provider.exec({ name, user: "root", command: ["true"] })).code === 0;
  if (!isRunning) await provider.start({ name, secrets: (await readSecrets()).secrets });
  await bringBack(vm);
  const folder = join(STATE, "kept");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${new Date().toISOString().slice(0, 16).replace(":", "")}-${name}.tar`);
  const out = createWriteStream(`${file}.part`, { mode: 0o600 });
  const { code, stderr } = await provider.exec({ name, user: "node", env: { HOME }, command: ["bash", "/host/bin/save.sh"], stdoutTo: out });
  await finished(out);
  if (code !== 0) throw new Error(`nothing was destroyed, because the unpushed work could not be saved: ${stderr.trim()}\nTo drop it anyway, delete the VM ${name} in ${providerName}`);
  renameSync(`${file}.part`, file);
  log(`unpushed work kept in ${file} (${Math.ceil(statSync(file).size / 1024)} KB)`);
};

export const startBrokerProcess = async (vm: Vm) => {
  await stopBroker(vm.name);
  const tokens: Record<string, string> = {};
  for (const { slug, account } of vm.repos) tokens[slug] = await must({ file: "gh", args: ["auth", "token", "--user", account] });
  const logFile = join(vmDir(vm.name), "broker.log");
  const out = openSync(logFile, "a");
  const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "cli.ts"), "serve-broker", vm.name], {
    cwd: STATE,
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, ORCA_VM_TOKENS: JSON.stringify(tokens) },
  });
  child.unref();
  writeFileSync(join(vmDir(vm.name), "broker.pid"), String(child.pid));
  for (let i = 0; i < 50; i++) {
    if (await checkIsAnswering(vm)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the broker did not start: ${readFileSync(logFile, "utf8").trim().split("\n").at(-1)}`);
};

const stopBroker = async (name: string) => {
  const file = join(vmDir(name), "broker.pid");
  if (!existsSync(file)) return;
  const pid = readFileSync(file, "utf8");
  const { stdout } = await run({ file: "ps", args: ["-o", "command=", "-p", pid] });
  if (stdout.trim().endsWith(`serve-broker ${name}`)) process.kill(Number(pid));
  rmSync(file);
};

const checkIsAnswering = ({ brokerPort }: Vm) =>
  new Promise<boolean>((resolve) => {
    const sent = request({ host: "127.0.0.1", port: brokerPort, method: "POST" }, (response) => {
      response.resume();
      resolve(response.statusCode === 401);
    });
    sent.on("error", () => resolve(false));
    sent.end();
  });
