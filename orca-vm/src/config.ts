import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderName } from "./provider.ts";

export type Aws = { profile: string; region: string; downloads: string[]; publish?: { profiles: string[]; uploads: string[] } };
export type Grant = { expiresAt: number; version?: string; uploaded: number };
export type Config = {
  cpus: number;
  memory: string;
  disk: string;
  dockerDisk: string;
  carry: string[];
  protectedBranches: string[];
  repos: Record<string, { with?: string[]; account?: string; skip?: string[] }>;
  aws?: Aws;
};
export type Repo = { slug: string; path: string; account: string };
/** `folder`: where the workspace opens, when that folder lives only on this Mac. */
export type Vm = { name: string; provider: ProviderName; brokerPort: number; token: string; repos: Repo[]; folder?: string };
export type Owned = Record<string, Record<string, string>>;

export const ORCA_PORT = 6768;
export const HOME = homedir();
export const STATE = process.env.ORCA_VM_HOME ?? join(HOME, ".orca-vm");
export const CONFIG_FILE = process.env.ORCA_VM_CONFIG ?? join(HOME, ".config/orca-vm/config.json");

const DEFAULTS: Config = {
  cpus: 6,
  memory: "10G",
  disk: "60G",
  dockerDisk: "40G",
  carry: [".implement", ".conventions"],
  protectedBranches: ["main", "master", "develop"],
  repos: {},
};

export const readConfig = (): Config => ({ ...DEFAULTS, ...(existsSync(CONFIG_FILE) ? readJson<Partial<Config>>(CONFIG_FILE) : {}) });

export const vmDir = (name: string) => {
  if (!/^[A-Za-z0-9][\w-]{0,100}$/.test(name)) throw new Error(`bad VM name: ${name}`);
  return join(STATE, "vms", name);
};
export const mirrorDir = (slug: string) => join(STATE, "git", `${slug}.git`);

export const readVm = (name: string) => readJson<Vm>(join(vmDir(name), "vm.json"));
export const writeVm = (vm: Vm) => writeJson({ file: join(vmDir(vm.name), "vm.json"), value: vm });

export const readOwned = (name: string): Owned => {
  const file = join(vmDir(name), "owned.json");
  return existsSync(file) ? readJson<Owned>(file) : {};
};

export const setOwned = ({ name, repo, branch, sha }: { name: string; repo: string; branch: string; sha: string | null }) => {
  const owned = readOwned(name);
  const branches = { ...owned[repo] };
  if (sha == null) delete branches[branch];
  else branches[branch] = sha;
  writeJson({ file: join(vmDir(name), "owned.json"), value: { ...owned, [repo]: branches } });
};

const grantFile = (name: string) => join(vmDir(name), "publish.json");
export const readGrant = (name: string) => (existsSync(grantFile(name)) ? readJson<Grant>(grantFile(name)) : undefined);
export const setGrant = ({ name, grant }: { name: string; grant: Grant }) => writeJson({ file: grantFile(name), value: grant });

export const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

export const writeJson = ({ file, value }: { file: string; value: unknown }) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
};

export const findFreePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
