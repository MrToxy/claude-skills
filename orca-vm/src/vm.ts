import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { HOME, mirrorDir, readConfig, readVm, STATE, vmDir, writeVm, type Config, type Vm } from "./config.ts";
import { findAccount, prepareMirror, readSlug } from "./github.ts";
import { must, run } from "./run.ts";
import { readSecrets, type Secret } from "./secrets.ts";
import { mountDir, stage } from "./stage.ts";

const NODE_USER = "uid=1000,gid=1000";
const BASE_IMAGE = "docker.io/library/node:24-trixie";
const VM_SOURCE = join(import.meta.dirname, "../vm");
const startedAt = Date.now();
const log = (text: string) => console.error(`${((Date.now() - startedAt) / 1000).toFixed(1)}s ${text}`);

export const create = async ({ name, path }: { name: string; path: string }) => {
  const config = readConfig();
  const [repos, { secrets, codexAccount }, image] = await Promise.all([findRepos({ path, config }), readSecrets(), ensureImage()]);
  log(`repos: ${repos.map(({ slug, account }) => `${slug} as ${account}`).join(", ")}`);
  const vm: Vm = { name, orcaPort: await findFreePort(), brokerPort: await findFreePort(), token: randomBytes(32).toString("hex"), repos };
  writeVm(vm);
  try {
    await stage({ vm, carry: config.carry, codexAccount });
    await startBrokerProcess(vm);
    await createMachine({ vm, config, secrets, image });
    log("VM up");
    return await boot(vm);
  } catch (error) {
    await stopBroker(name);
    await run({ file: "msb", args: ["rm", "-f", "-q", name] });
    rmSync(vmDir(name), { recursive: true, force: true });
    throw error;
  }
};

const findRepos = async ({ path, config }: { path: string; config: Config }) => {
  const checkout = (await must({ file: "git", args: ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"] })).replace(/\/\.git$/, "");
  const { with: others = [] } = pickSettings({ config, slug: await readSlug(checkout) });
  return Promise.all(
    [checkout, ...others].map(async (place) => {
      const slug = await readSlug(place);
      const { account, token } = await findAccount({ slug, preferred: pickSettings({ config, slug }).account });
      await prepareMirror({ slug, token, checkout: place });
      return { slug, path: place, account };
    }),
  );
};

const pickSettings = ({ config, slug }: { config: Config; slug: string }) => Object.entries(config.repos).find(([name]) => name.toLowerCase() === slug)?.[1] ?? {};

const ensureImage = async () => {
  const version = /\d+\.\d+\.\d+\S*/.exec(await must({ file: "orca", args: ["--version"] }))![0];
  const hash = createHash("sha256").update(version).update(BASE_IMAGE).update(readFileSync(join(VM_SOURCE, "build.sh"))).digest("hex");
  const tag = `orca-vm:${hash.slice(0, 12)}`;
  if ((await run({ file: "msb", args: ["image", "inspect", tag] })).code === 0) return tag;
  log(`building ${tag} for Orca ${version}: a few minutes, once per Orca version`);
  const builder = `orca-vm-build-${process.pid}`;
  try {
    await must({ file: "msb", args: ["create", "-q", "--name", builder, "-c", "6", "-m", "6G", "--root-disk", "16G", "--mount-owned", "/out:kind=disk,size=16G", "--mount-dir", `${VM_SOURCE}:/src:ro`, BASE_IMAGE] });
    const pack = 'msb exec -u root -e "ORCA_VERSION=$2" "$1" -- bash /src/build.sh | msb load -q -t "$3"';
    await must({ file: "bash", args: ["-o", "pipefail", "-c", pack, "bash", builder, version, tag] });
  } finally {
    await run({ file: "msb", args: ["rm", "-f", "-q", builder] });
  }
  await removeOldImages(tag);
  return tag;
};

export const removeOldImages = async (current: string) => {
  const { stdout } = await run({ file: "msb", args: ["image", "ls", "-q"] });
  const old = stdout.split("\n").filter((tag) => tag.startsWith("orca-vm:") && tag !== current);
  // Without -f, msb refuses to remove an image that a VM still uses, stopped or not.
  for (const tag of old) if ((await run({ file: "msb", args: ["image", "rm", tag] })).code === 0) log(`removed old image ${tag}`);
};

const createMachine = async ({ vm, config, secrets, image }: { vm: Vm; config: Config; secrets: Secret[]; image: string }) => {
  const args = [
    ...["create", "-q", "--name", vm.name, "-c", String(config.cpus), "-m", config.memory],
    ...["-p", `127.0.0.1:${vm.orcaPort}:6768`, "--net", "public", "--net-rule", `allow@host:tcp:${vm.brokerPort}`],
    ...["--mount-owned", `${HOME}:kind=disk,size=${config.disk}`, "--mount-owned", `/var/lib/docker:kind=disk,size=${config.dockerDisk}`, "--mount-owned", "/tmp:kind=disk,size=20G"],
    ...["--mount-dir", `${mountDir(vm.name)}:/host:ro,${NODE_USER}`],
    ...vm.repos.flatMap(({ slug }) => ["--mount-dir", `${mirrorDir(slug)}:/host-git/${slug}.git:ro,${NODE_USER}`]),
    ...secrets.flatMap(({ env, host }) => ["--secret", `${env}@${host}`]),
    image,
  ];
  await must({ file: "msb", args, env: addSecrets(secrets) });
};

const boot = async (vm: Vm) => {
  const { code, stdout, stderr } = await run({ file: "msb", args: ["exec", "-u", "root", vm.name, "--", "bash", "/host/bin/boot.sh"] });
  if (code !== 0) throw new Error(`the VM did not start:\n${stderr.trim()}`);
  log("Orca up");
  return { ...(JSON.parse(stdout) as Record<string, unknown>), userData: { provider: "microsandbox", resourceId: vm.name } };
};

export const suspend = async (name: string) => {
  await must({ file: "msb", args: ["stop", name] });
  await stopBroker(name);
};

export const resume = async (name: string) => {
  const vm = readVm(name);
  const { secrets } = await readSecrets();
  await startBrokerProcess(vm);
  await run({ file: "msb", args: ["stop", name] });
  await must({ file: "msb", args: ["start", name], env: addSecrets(secrets) });
  return boot(vm);
};

export const destroy = async (name: string) => {
  const hasMachine = (await run({ file: "msb", args: ["inspect", name] })).code === 0;
  if (hasMachine && existsSync(join(vmDir(name), "vm.json"))) await saveWork(name);
  await stopBroker(name);
  if (hasMachine) await must({ file: "msb", args: ["rm", "-f", "-q", name] });
  rmSync(vmDir(name), { recursive: true, force: true });
};

const saveWork = async (name: string) => {
  const isRunning = (await run({ file: "msb", args: ["exec", name, "--", "true"] })).code === 0;
  if (!isRunning) await must({ file: "msb", args: ["start", name], env: addSecrets((await readSecrets()).secrets) });
  const folder = join(STATE, "kept");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${new Date().toISOString().slice(0, 16).replace(":", "")}-${name}.tar`);
  const out = createWriteStream(`${file}.part`, { mode: 0o600 });
  const { code, stderr } = await run({ file: "msb", args: ["exec", "-u", "node", "-e", `HOME=${HOME}`, name, "--", "bash", "/host/bin/save.sh"], stdoutTo: out });
  await finished(out);
  if (code !== 0) throw new Error(`nothing was destroyed, because the unpushed work could not be saved: ${stderr.trim()}\nTo drop it anyway: msb rm -f ${name}`);
  renameSync(`${file}.part`, file);
  log(`unpushed work kept in ${file} (${Math.ceil(statSync(file).size / 1024)} KB)`);
};

const addSecrets = (secrets: Secret[]) => ({ ...process.env, ...Object.fromEntries(secrets.map(({ env, value }) => [env, value])) });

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

const findFreePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
