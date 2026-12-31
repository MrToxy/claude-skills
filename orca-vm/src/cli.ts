import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startBroker } from "./broker.ts";
import { readConfig, readOwned, readVm, setOwned, STATE, vmDir } from "./config.ts";
import { bringBack } from "./folder.ts";
import { readRemoteSha } from "./github.ts";
import { allowPublish } from "./publish.ts";
import { must } from "./run.ts";
import { create, destroy, resume, startBrokerProcess, suspend } from "./vm.ts";

const HELP = `orca-vm: each Orca workspace in its own microsandbox VM

  Orca runs these, with ORCA_VM_INSTANCE_ID set, from the repo:
    create | suspend | resume | destroy

  Yours:
    orca-vm ls                            VMs, their repos and the branches each may push
    orca-vm log <vm>                      every git, gh and aws call the VM made
    orca-vm allow <vm> <branch> [<repo>]  let a VM push a branch it did not create
    orca-vm allow-publish <vm>            let a VM publish one version of the packages, in the next 30 minutes
    orca-vm pull <vm>                     bring back what a VM changed in a folder that lives only on this Mac
    orca-vm broker <vm>                   start the broker of a running VM again`;

const [command = "help", ...args] = process.argv.slice(2);

const main = async () => {
  if (command === "create") return print(await create({ name: readInstance(), path: process.cwd() }));
  if (command === "resume") return print(await resume(readInstance()));
  if (command === "suspend") return suspend(readInstance());
  if (command === "destroy") return destroy(readInstance());
  if (command === "serve-broker") return serveBroker(args[0]);
  if (command === "ls") return list();
  if (command === "log") return console.log(readFileSync(join(vmDir(args[0] ?? ""), "broker.log"), "utf8"));
  if (command === "broker") return startBrokerProcess(readVm(args[0] ?? ""));
  if (command === "pull") return bringBack(readVm(args[0] ?? ""));
  if (command === "allow") return allow({ name: args[0] ?? "", branch: args[1], slug: args[2]?.toLowerCase() });
  if (command === "allow-publish") return approvePublish(args[0] ?? "");
  console.log(HELP);
};

const print = (value: unknown) => console.log(JSON.stringify(value));

const readInstance = () => {
  const name = process.env.ORCA_VM_INSTANCE_ID ?? args[0];
  if (name == null) throw new Error("ORCA_VM_INSTANCE_ID is not set");
  return name;
};

const serveBroker = async (name: string) => {
  const tokens = JSON.parse(process.env.ORCA_VM_TOKENS ?? "{}") as Record<string, string>;
  delete process.env.ORCA_VM_TOKENS;
  await startBroker({ name, tokens });
};

const list = () => {
  const folder = join(STATE, "vms");
  for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    console.log(name);
    const owned = readOwned(name);
    const { folder: opened, repos } = readVm(name);
    if (opened != null) console.log(`  ${opened}, copied from this Mac`);
    for (const { slug, account } of repos) console.log(`  ${slug} as ${account}: ${Object.keys(owned[slug] ?? {}).join(", ") || "nothing pushed"}`);
  }
};

const allow = async ({ name, branch, slug }: { name: string; branch?: string; slug?: string }) => {
  const { repos } = readVm(name);
  const repo = slug == null ? repos[0] : repos.find((one) => one.slug === slug);
  if (repo == null || branch == null) throw new Error(`usage: orca-vm allow <vm> <branch> [${repos.map((one) => one.slug).join(" | ")}]`);
  const token = await must({ file: "gh", args: ["auth", "token", "--user", repo.account] });
  const sha = await readRemoteSha({ slug: repo.slug, token, branch });
  if (sha == null) throw new Error(`${branch} is not on GitHub in ${repo.slug}`);
  setOwned({ name, repo: repo.slug, branch, sha });
  console.log(`${name} may now push ${branch} in ${repo.slug}`);
};

const approvePublish = (name: string) => {
  const { publish } = readConfig().aws ?? {};
  if (publish == null) throw new Error("the config has no aws.publish");
  readVm(name);
  const until = new Date(allowPublish({ name })).toLocaleTimeString();
  console.log(`${name} may publish one version until ${until}, to ${publish.profiles.join(" and ")}. What it uploads: orca-vm log ${name}`);
};

main().catch((error: Error) => {
  console.error(`orca-vm: ${error.message}`);
  process.exitCode = 1;
});
