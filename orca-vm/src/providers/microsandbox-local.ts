import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findFreePort, HOME, ORCA_PORT } from "../config.ts";
import type { Provider } from "../provider.ts";
import { log, must, run } from "../run.ts";
import type { Secret } from "../secrets.ts";

const MAC_HOST = "host.microsandbox.internal";
const BASE_IMAGE = "docker.io/library/node:24-trixie";
/** Not the Mac's own: an office or home DNS server often drops a share of an install's lookups, and microsandbox then refuses the tokens too. */
const DNS_SERVER = "1.1.1.1";
const VM_SOURCE = join(import.meta.dirname, "../../vm");

export const microsandboxLocal: Provider = {
  macHost: MAC_HOST,
  prepareImage: () => ensureImage(),
  create: async ({ name, image, cpus, memory, disk, dockerDisk, secrets, brokerPort }) => {
    const orcaPort = await findFreePort();
    const args = [
      ...["create", "-q", "--name", name, "-c", String(cpus), "-m", memory],
      ...["-p", `127.0.0.1:${orcaPort}:${ORCA_PORT}`, "--net", "public", "--net-rule", `allow@host:tcp:${brokerPort}`, "--dns-nameserver", DNS_SERVER],
      ...["--mount-owned", `${HOME}:kind=disk,size=${disk}`, "--mount-owned", `/var/lib/docker:kind=disk,size=${dockerDisk}`, "--mount-owned", "/tmp:kind=disk,size=20G"],
      ...secrets.flatMap(({ env, host }) => ["--secret", `${env}@${host}`]),
      image,
    ];
    await must({ file: "msb", args, env: addSecrets(secrets) });
    return { orcaUrl: `ws://127.0.0.1:${orcaPort}` };
  },
  start: async ({ name, secrets }) => {
    await run({ file: "msb", args: ["stop", name] });
    await must({ file: "msb", args: ["start", name], env: addSecrets(secrets) });
  },
  stop: async (name) => {
    await must({ file: "msb", args: ["stop", name] });
  },
  remove: async (name) => {
    if (await microsandboxLocal.checkExists(name)) await must({ file: "msb", args: ["rm", "-f", "-q", name] });
  },
  checkExists: async (name) => (await run({ file: "msb", args: ["inspect", name] })).code === 0,
  exec: ({ name, user, command, env = {}, input, stdoutTo }) =>
    run({ file: "msb", args: ["exec", "-u", user, ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]), name, "--", ...command], input, stdoutTo }),
};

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

const addSecrets = (secrets: Secret[]) => ({ ...process.env, ...Object.fromEntries(secrets.map(({ env, value }) => [env, value])) });
