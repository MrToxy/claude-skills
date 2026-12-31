import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { HOME, readJson, STATE, vmDir, writeJson, type Vm } from "./config.ts";
import { PROVIDERS } from "./provider.ts";
import { log, must, run } from "./run.ts";
import { copyCarried, LEFT_OUT } from "./stage.ts";

const MOST_BYTES = 1e9;
const RUNS_OR_INSTRUCTS = /(\.(sh|bash|zsh|command|[cm]?[jt]sx?|py|rb|pl)|(^|\/)(package\.json|makefile|justfile|claude\.md|agents\.md))$/i;

type Change = { path: string; before: string | null; isDeleted: boolean; isLink: boolean };
export type Outcome = { written: string[]; held: string[]; deleted: string[] };

export const stageFolder = async ({ path, to, skip = [], carry }: { path: string; to: string; skip?: string[]; carry: string[] }) => {
  const files = (await listFiles({ path, skip })).filter((file) => !checkStaysPut(file) && isPlainFile(join(path, file)));
  const bytes = files.reduce((sum, file) => sum + lstatSync(join(path, file)).size, 0);
  if (bytes > MOST_BYTES) throw new Error(`${path} would copy ${(bytes / 1e9).toFixed(1)} GB: name what to leave out under "skip" in the config`);
  mkdirSync(to, { recursive: true });
  for (const folder of new Set(files.map((file) => dirname(file)))) mkdirSync(join(to, folder), { recursive: true });
  for (const file of files) copyFileSync(join(path, file), join(to, file), constants.COPYFILE_FICLONE);
  for (const name of carry) await copyCarried({ from: join(path, name), to: join(to, name) });
  log(`${path}: ${files.length} files, ${Math.ceil(bytes / 1e6)} MB`);
};

const listFiles = async ({ path, skip }: { path: string; skip: string[] }) => {
  // Unlike --exclude-standard, this keeps what only .git/info/exclude hides: notes in use that are never committed.
  const only = ["--exclude-per-directory=.gitignore", "-z", "--", ".", ...skip.map((pattern) => `:(exclude,glob)${pattern}`)];
  if (existsSync(join(path, ".git"))) return split(await must({ file: "git", args: ["-C", path, "ls-files", "-co", ...only] }));
  const empty = mkdtempSync(join(tmpdir(), "orca-vm-list-"));
  try {
    await must({ file: "git", args: ["init", "-q", "--bare", empty] });
    return split(await must({ file: "git", args: [`--git-dir=${empty}`, `--work-tree=${path}`, "ls-files", "-o", ...only], cwd: path }));
  } finally {
    rmSync(empty, { recursive: true });
  }
};

/** Puts what the VM changed in the folder back on this Mac. */
export const bringBack = async (vm: Vm) => {
  if (vm.folder == null) return;
  const received = mkdtempSync(join(tmpdir(), "orca-vm-back-"));
  try {
    await receive({ vm, folder: vm.folder, received });
    report({ name: vm.name, folder: vm.folder, outcome: applyChanges({ name: vm.name, folder: vm.folder, received }) });
  } finally {
    rmSync(received, { recursive: true, force: true });
  }
};

const receive = async ({ vm: { name, provider }, folder, received }: { vm: Vm; folder: string; received: string }) => {
  const tar = spawn("tar", ["-xf", "-", "-C", received], { stdio: ["pipe", "ignore", "inherit"] });
  const isUnpacked = once(tar, "close").then(([code]) => code === 0);
  const { code, stderr } = await PROVIDERS[provider].exec({ name, user: "node", env: { HOME }, command: ["bash", "/host/bin/folder-changes.sh", folder], stdoutTo: tar.stdin });
  if (code !== 0 || !(await isUnpacked)) throw new Error(`could not read the changes in ${folder} from the VM: ${stderr.trim()}`);
};

export const applyChanges = ({ name, folder, received }: { name: string; folder: string; received: string }): Outcome => {
  const outcome: Outcome = { written: [], held: [], deleted: [] };
  const record = join(vmDir(name), "returned.json");
  const returned = existsSync(record) ? readJson<Record<string, string>>(record) : {};
  for (const [index, part] of readdirSync(received).sort().entries()) {
    const label = readFileSync(join(received, part, "label"), "utf8").trim();
    for (const { path, before, isDeleted, isLink } of readChanges(join(received, part, "changes"))) {
      const source = join(received, part, "files", path);
      const target = join(folder, path);
      if (isDeleted) {
        if (existsSync(target)) outcome.deleted.push(path);
        continue;
      }
      if (isLink || checkStaysPut(path) || !isPlainFile(source) || !checkIsInside({ path: source, root: received })) continue;
      const key = `${label}:${path}`;
      const after = hash(source);
      const current = isPlainFile(target) ? hash(target) : null;
      const isNew = returned[key] !== after && current !== after;
      const isUntouched = current === (returned[key] ?? before) && (current != null || lstatSync(target, { throwIfNoEntry: false }) == null);
      returned[key] = after;
      if (!isNew) continue;
      const isSafe = !/(^|\/)\./.test(path) && !(RUNS_OR_INSTRUCTS.test(path) && current != null) && checkIsInside({ path: target, root: folder });
      const isWritten = isUntouched && isSafe;
      const to = isWritten ? target : join(reviewDir(name), String(index), path);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(source, to);
      outcome[isWritten ? "written" : "held"].push(path);
    }
  }
  writeJson({ file: record, value: returned });
  return outcome;
};

const readChanges = (file: string): Change[] => {
  const parts = split(readFileSync(file, "utf8"));
  const changes: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, mode, before, , status] = parts[i].split(" ");
    const path = parts[i + 1];
    if (path.startsWith("/") || path.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")) throw new Error(`the VM sent a bad path: ${path}`);
    changes.push({ path, before: /^0+$/.test(before) ? null : before, isDeleted: status === "D", isLink: mode === "120000" });
  }
  return changes;
};

const checkStaysPut = (file: string) => file.split("/").some((part) => LEFT_OUT.test(part) || part === "settings.local.json");

const checkIsInside = ({ path, root }: { path: string; root: string }) => {
  let parent = dirname(path);
  while (!existsSync(parent)) parent = dirname(parent);
  return `${realpathSync(parent)}${sep}`.startsWith(`${realpathSync(root)}${sep}`);
};

const report = ({ name, folder, outcome: { written, held, deleted } }: { name: string; folder: string; outcome: Outcome }) => {
  log(`${folder}: ${written.length} files brought back`);
  if (deleted.length > 0) log(`deleted in the VM, kept here: ${deleted.join(", ")}`);
  if (held.length === 0) return;
  log(`not put in place, to review in ${reviewDir(name)}: ${held.join(", ")}`);
  void run({ file: "osascript", args: ["-e", `display notification "${held.length} files to review in ~/.orca-vm/kept" with title "orca-vm"`] });
};

const reviewDir = (name: string) => join(STATE, "kept", `${name}-review`);
const split = (text: string) => text.split("\0").filter(Boolean);
const isPlainFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const hash = (path: string) => {
  const content = readFileSync(path);
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
};
