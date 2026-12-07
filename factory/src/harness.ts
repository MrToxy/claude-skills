import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runAgent, skillBody, type Agents } from "./agents.ts";
import { LocalStack, VERIFY_PATH } from "./artifacts.ts";
import { harnessFiles, limitWrites } from "./guard.ts";
import { line } from "./ledger.ts";
import { phaseText } from "./phase.ts";
import { commitAll, git, live, tail } from "./shell.ts";
import type { Repo } from "./repos.ts";
import { contractText, designText, readDesign, readPhase, runTools, type Run } from "./state.ts";
import { gitExclude, stamp } from "./vm.ts";

// The repo's local harness follows the local-stack skill beside the factory: FEATURES.md (what it offers),
// harness.json (how prove.mjs starts and proves it), in the repo's verify skill (VERIFY_PATH) unless the repo keeps it
// elsewhere. The skill's recipes (how a kind of service is run) are shared by every repo.
const LOCAL_STACK = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "local-stack");
const PROVE = join(LOCAL_STACK, "scripts", "prove.mjs");
const RECIPES = join(LOCAL_STACK, "recipes");

// The stack as prove.mjs --up reported it: up, with the env every command on it needs; or why it is not.
export type Stack = { up: true; cwd: string; env: Record<string, string> } | { up: false; red: { kind: string; cmd: string; code: number; stderr?: string }[] };

const found = z.object({
  harness: z.string().nullable().describe("The harness folder, absolute; null when the phase needs nothing running"),
  needs: LocalStack.shape.needs,
  recipes: LocalStack.shape.recipes,
});

// What the phase needs running, against the harness: the agent finds or builds what is missing and loops on the
// skill's proof; then the script runs its own proof, whose exit code is the verdict. Built pieces leave the VM only
// once READY.
/**
 * A harness built here from nothing is untracked: kept out of the phase's commits like the main checkout's.
 */
export async function prepareHarness({ run, agents }: { run: Run; agents: Agents }): Promise<LocalStack> {
  const repo = harnessRepo(run);
  const code = join(run.workspace, repo.name);
  const home = join(code, VERIFY_PATH);
  const before = { harness: digests({ dir: home }), recipes: digests({ dir: RECIPES }) };
  const { data } = await runAgent({
    role: agents["local-stack"],
    label: "local-stack",
    cwd: code,
    schema: found,
    editsHarness: true,
    hooks: { PreToolUse: [limitWrites({ cwd: code, allow: ({ path }) => inside({ dirs: [home, RECIPES], file: resolve(code, path) }), why: `Only the harness (${VERIFY_PATH}) and the recipes (${RECIPES}) are yours to write; the implement stage builds the phase.` })] },
    mcpServers: runTools({ run, by: "local-stack" }),
    vars: {
      skill: skillBody({ name: "local-stack" }),
      phase: phaseText(readPhase(run)),
      design: designText(readDesign(run)),
      contract: contractText(run),
      home,
      skilldir: LOCAL_STACK,
      worktree: code,
      id: `factory-${run.slug}-agent-${stamp()}`,
    },
  });
  const outside = run.repos.flatMap((r) =>
    git({ args: ["status", "--porcelain", "--", ".", ...(r.name === repo.name ? [`:!${VERIFY_PATH}`] : [])], cwd: join(run.workspace, r.name) }).split("\n").filter(Boolean).map((l) => `${r.name}: ${l}`));
  if (outside.length) throw new Error(`the local-stack agent changed files outside the harness: ${outside.slice(0, 5).join(", ")}`);
  if (existsSync(home) && !tracked({ cwd: code })) gitExclude({ dir: code, pattern: `/${VERIFY_PATH}` });
  const changed = [
    ...changedFiles({ before: before.harness, after: digests({ dir: home }) }).map((f) => join(VERIFY_PATH, f)),
    ...changedFiles({ before: before.recipes, after: digests({ dir: RECIPES }) }).map((f) => join("recipes", f)),
  ];
  if (!data.harness) return { harness: null, repo: null, needs: data.needs, recipes: data.recipes, proof: null, changed };
  const dir = resolve(code, data.harness);
  const proof = await proveHarness({ dir, id: `factory-${run.slug}-${stamp()}`, code });
  if (proof.code === 0) sendBack({ run, repo, dir: home, changed });
  return { harness: dir, repo: repo.name, needs: data.needs, recipes: data.recipes, proof, changed };
}

// The run repo whose harness the phase uses: the one the local-stack stage settled, else the first in --repo order
// that has one, else the first.
function harnessRepo(run: Run): Repo {
  const settled = join(run.dir, "local-stack.json");
  const name = existsSync(settled) ? (JSON.parse(readFileSync(settled, "utf8")) as LocalStack).repo : null;
  return run.repos.find((r) => r.name === name)
    ?? run.repos.find((r) => existsSync(join(run.workspace, r.name, VERIFY_PATH, "harness.json")))
    ?? run.repos[0];
}

// The built needs with no account of their recipe: none named, a named one this stage did not write, or no reason
// given for having none.
export function unrecorded({ needs, recipes, changed }: Pick<LocalStack, "needs" | "recipes" | "changed">): string[] {
  return needs.filter((n) => n.status === "built").flatMap((n) => {
    const entry = recipes.find((r) => r.need === n.need);
    if (!entry) return [`${n.need}: no recipe entry`];
    if (entry.recipe == null) return entry.why.trim() ? [] : [`${n.need}: no recipe and no reason`];
    return changed.includes(entry.recipe) ? [] : [`${n.need}: ${entry.recipe} was not written by this stage`];
  });
}

// One full run of the harness by the script itself, under an id no agent used, on the worktree's code (CODE_DIR).
export async function proveHarness({ dir, id, code }: { dir: string; id: string; code: string }): Promise<NonNullable<LocalStack["proof"]>> {
  line("  … harness proof");
  const r = await live({ file: "node", args: [PROVE, dir, "--run", id, "--env", `CODE_DIR=${code}`], cwd: dir, detail: "harness proof" });
  const last = r.out.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  const said = last ? (JSON.parse(last) as { verdict: string; report: string }) : { verdict: `prove.mjs exited ${r.code}: ${tail({ text: r.out, lines: 10 })}`, report: "" };
  line(`  ${r.code === 0 ? "✓" : "✗"} harness proof: ${said.verdict}`);
  return { code: r.code, verdict: said.verdict, report: said.report, red: redSteps({ report: said.report }) };
}

// Each red step of the report's last run, with the end of what it printed: the evidence for whoever fixes it.
function redSteps({ report }: { report: string }): string[] {
  if (!report || !existsSync(report)) return [];
  const { runs } = JSON.parse(readFileSync(report, "utf8")) as { runs: { steps: { kind: string; cmd: string; code: number; stopped?: boolean; stdout?: string; stderr?: string }[] }[] };
  return (runs.at(-1)?.steps ?? [])
    .filter((s) => s.code !== 0 && s.kind !== "release" && s.kind !== "renew" && !(s.kind === "start" && s.stopped))
    .map((s) => `${s.kind} \`${s.cmd}\` exited ${s.code}: ${tail({ text: `${s.stdout ?? ""}${s.stderr ?? ""}`.trim(), lines: 3 })}`);
}

// A harness the repo tracks: committed on the run's branch, reviewed with the PR. An untracked one built in a VM: the
// clone goes when the VM does, so it and any recipe go out through the outbox and the launcher copies them to the Mac
// (vm.ts deliver). On the Mac itself, the worktree's harness is the main checkout's (linkHarness) and the recipes are
// the skill's own: already in place.
function sendBack({ run, repo, dir, changed }: { run: Run; repo: Repo; dir: string; changed: string[] }): void {
  if (!changed.length) return;
  const harness = tracked({ cwd: join(run.workspace, repo.name) });
  if (harness) commitAll({ run: { workspace: run.workspace, repos: [repo] }, message: `chore(verify): local harness for ${readPhase(run).title}` });
  if (!process.env.FACTORY_STATE) return;
  const outbox = dirname(process.env.FACTORY_STATE);
  const own = (src: string) => !basename(src).startsWith(".") && basename(src) !== "node_modules";
  if (!harness && existsSync(dir)) cpSync(dir, join(outbox, "verify", repo.name), { recursive: true, dereference: true, filter: (src) => src === dir || own(src) });
  if (existsSync(RECIPES)) cpSync(RECIPES, join(outbox, "recipes"), { recursive: true });
  line(`  harness: ${changed.length} file(s) sent back to the Mac: ${changed.slice(0, 5).join(", ")}`);
}

function tracked({ cwd }: { cwd: string }): boolean {
  return Boolean(git({ args: ["ls-files", "--", VERIFY_PATH], cwd }));
}

// An untracked harness lives once, in the main checkout; a new worktree links to it, so runs and people share one.
export function linkHarness({ repo, worktree }: { repo: string; worktree: string }): void {
  const source = join(repo, VERIFY_PATH);
  const target = join(worktree, VERIFY_PATH);
  if (!existsSync(source) || existsSync(target)) return;
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(source, target);
  gitExclude({ dir: repo, pattern: `/${VERIFY_PATH}` });
}

// The harness this run uses: what the local-stack stage settled, else the first verify skill a run repo has.
export function harnessDir(run: Run): string | null {
  const settled = join(run.dir, "local-stack.json");
  if (existsSync(settled)) return (JSON.parse(readFileSync(settled, "utf8")) as LocalStack).harness;
  const home = join(run.workspace, harnessRepo(run).name, VERIFY_PATH);
  return existsSync(join(home, "harness.json")) ? home : null;
}

// The code the harness runs (CODE_DIR): the harness repo's worktree in the workspace.
function codeDir(run: Run): string {
  return join(run.workspace, harnessRepo(run).name);
}

// The browser session evidence uses: opened here, outside any sandbox, because Chrome can't start inside the agents'
// Bash sandbox; an agent can only drive a session that is already running.
export function browserSession(run: Run): string {
  return `factory-${run.slug.slice(-14)}`;
}

// For a prompt: how to use the harness, its features, and the stack's state while it is held.
export function harnessText({ run, stack }: { run: Run; stack?: Stack }): string {
  const dir = harnessDir(run);
  if (!dir) return "No local harness: this phase needs nothing running. Start the app the way the repo's README or justfile does if you need it.";
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trim() : `(no ${name})`);
  const state = !stack
    ? `Bring the stack up only with \`node ${PROVE} ${dir} --up --env CODE_DIR=${codeDir(run)}\`: it prints one JSON line (cwd, env) and holds the stack until its stdin closes.`
    : stack.up
      ? `The script brought the stack up for you and stops it after you: use it, never start, stop or reload it. It runs from ${stack.cwd}; this env is the slot's, and every command you write is run with it:\n${Object.entries(stack.env).map(([k, v]) => `${k}=${v}`).join("\n")}`
      : `The stack failed to come up: evidence that needs the running app can't be captured; save this output as that evidence and say so.\n${JSON.stringify(stack.red, null, 2).slice(0, 4000)}`;
  return `The repo's local harness, at ${dir}:\n\n${read("SKILL.md")}\n\n${read("FEATURES.md")}\n\n${state}`;
}

// Runs fn with what evidence needs: the browser session open, and the stack held up when there is a harness; then
// closes both. The browser opens even without a harness: a screenshot of a page the agent serves itself needs it too.
export async function withHarness<T>({ run, fn }: { run: Run; fn: (stack?: Stack) => Promise<T> }): Promise<T> {
  const session = browserSession(run);
  const opened = await live({ file: "agent-browser", args: ["--session", session, "open", "about:blank"], cwd: run.workspace, detail: "browser" }).catch((e: Error) => ({ code: 1, out: e.message }));
  line(`  ${opened.code === 0 ? "✓" : "✗"} browser session ${session}${opened.code === 0 ? "" : `: ${tail({ text: opened.out, lines: 3 })}`}`);
  try {
    const dir = harnessDir(run);
    if (!dir) return await fn();
    line("  … harness up");
    const held = await holdStack({ dir, owner: `factory-${run.slug.slice(-20)}`, code: codeDir(run) });
    line(`  ${held.stack.up ? "✓" : "✗"} harness up${held.stack.up ? ` (${Object.entries(held.stack.env).map(([k, v]) => `${k}=${v}`).join(" ").slice(0, 120)})` : ""}`);
    try {
      return await fn(held.stack);
    } finally {
      await held.release();
      line("  ✓ harness down");
    }
  } finally {
    if (opened.code === 0) await live({ file: "agent-browser", args: ["--session", session, "close"], cwd: run.workspace, detail: "browser" });
  }
}

// prove.mjs --up: settles once it printed its line (or exited first); release closes its stdin, and it stops the
// stack and gives the slot back.
function holdStack({ dir, owner, code }: { dir: string; owner: string; code: string }): Promise<{ stack: Stack; release: () => Promise<void> }> {
  return new Promise((settle) => {
    const child = spawn("node", [PROVE, dir, "--up", "--run", owner, "--env", `CODE_DIR=${code}`], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise<void>((done) => child.on("exit", () => done()));
    const release = async () => {
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 120_000);
      await exited;
      clearTimeout(kill);
    };
    let out = "";
    let err = "";
    let settled = false;
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (settled || !out.includes("\n")) return;
      settled = true;
      settle({ stack: JSON.parse(out.slice(0, out.indexOf("\n"))) as Stack, release });
    });
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      settle({ stack: { up: false, red: [{ kind: "prove", cmd: `prove.mjs --up`, code: code ?? 1, stderr: tail({ text: err, lines: 20 }) }] }, release });
    });
  });
}

function digests({ dir }: { dir: string }): Map<string, string> {
  return new Map(harnessFiles({ dir }).map((file) => [relative(dir, file), createHash("sha256").update(readFileSync(file)).digest("hex")]));
}

function changedFiles({ before, after }: { before: Map<string, string>; after: Map<string, string> }): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f)).sort();
}

function inside({ dirs, file }: { dirs: string[]; file: string }): boolean {
  return dirs.some((dir) => !relative(dir, file).startsWith("..") && !relative(dir, file).startsWith("/"));
}
