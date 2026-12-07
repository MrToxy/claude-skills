import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, matchesGlob, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { HookCallbackMatcher, PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { stringify as toYaml, parse as parseYaml } from "yaml";
import { z } from "zod";
import { loadAgents, runAgent, type Agents } from "./agents.ts";
import { Commands, type RepoCommands } from "./artifacts.ts";
import { line } from "./ledger.ts";
import { git, tail } from "./shell.ts";
import { RUNS, type Question, type Run } from "./state.ts";

// The factory's own conventions layer, independent of the repo's linter. Per repo, under
// ~/.factory/repos/<owner>/<repo>/conventions/: ast-grep rules built from the repo's rule files, the
// global CLAUDE.md and the patterns the conventions-reviewer inferred, plus semantic.md for what needs
// judgment. A run freezes a copy per repo into .factory/conventions/<name>/ with a baseline of what base already
// breaks; the edit hook and the lint gate report only violations missing from that baseline.

const SG = join(dirname(dirname(fileURLToPath(import.meta.url))), "node_modules", ".bin", "ast-grep");
const GLOBAL_RULES = join(homedir(), ".claude", "CLAUDE.md");
const RULE_FILES = new Set(["CLAUDE.md", "AGENTS.md", "CONTEXT.md"]);
// More of its scope than this already breaks a rule at base: the rule, or the code, is not the convention.
const MAX_SCOPE_HIT = 0.1;
// Tsx parses TypeScript too, so one rule covers .ts and .tsx.
const SGCONFIG = { ruleDirs: ["rules"], testConfigs: [{ testDir: "tests" }], languageGlobs: { tsx: ["*.ts", "*.mts", "*.cts"] } };
const EXTENSIONS: Record<string, string[]> = {
  Tsx: ["ts", "tsx", "mts", "cts"], TypeScript: ["ts", "mts", "cts"], JavaScript: ["js", "jsx", "mjs", "cjs"],
  Python: ["py"], Go: ["go"], Rust: ["rs"], Css: ["css"], Html: ["html"], Json: ["json"], Yaml: ["yml", "yaml"],
};

const candidate = z.object({
  id: z.string().describe("short kebab-case, unique"),
  kind: z.enum(["lint", "semantic"]),
  origin: z.enum(["declared", "inferred"]),
  source: z.string().describe("<path>:<line> for a declared rule, inferred: <dir> for a pattern"),
  rule: z.string().describe("the convention, one line"),
  instead: z.string().describe("what to write instead"),
  language: z.string().optional().describe("lint only: ast-grep language, Tsx for TypeScript"),
  scope: z.array(z.string()).optional().describe("lint only: path globs from the repo root; [] = every file of its language"),
  yaml: z.string().optional().describe("lint only: the ast-grep rule body as YAML: `rule:` plus optional `constraints:`/`utils:`"),
  valid: z.array(z.string()).optional().describe("lint only: code the rule must not flag"),
  invalid: z.array(z.string()).optional().describe("lint only: code the rule must flag"),
});
type Candidate = z.infer<typeof candidate>;
const built = z.object({ conventions: z.array(candidate) });

type Status = "active" | "pending" | "rejected" | "dropped";
export type Item = Candidate & { hash: string; status: Status; reason?: string; hits?: number; inScope?: number };
// <home>/rules.json: every proposal and its status, plus the input hashes. The run's frozen copy,
// .factory/conventions/rules.json, holds only the active items (Item[]).
type Store = { inputs: Record<string, string>; items: Item[] };
export type Hit = { rule: string; file: string; line: number; text: string; message: string; note: string };

/** ~/.factory/repos/<owner>/<repo>/conventions, keyed by the origin remote so every clone and worktree shares it. */
export function conventionsHome({ cwd }: { cwd: string }): string {
  let slug = basename(git({ args: ["rev-parse", "--show-toplevel"], cwd }));
  try {
    const url = git({ args: ["remote", "get-url", "origin"], cwd });
    slug = url.replace(/\.git$/, "").split(/[/:]/).slice(-2).join("/");
  } catch {}
  return join(dirname(RUNS), "repos", slug, "conventions");
}

/**
 * Rebuilds the rules when any input changed since the last build (or `force`), then asks about inferred rules
 * still pending. `cwd` is a checkout of `base`. `review` asks me; absent (--yes), pending rules stay unused.
 */
export async function buildConventions({ cwd, base, agents, force, review }: {
  cwd: string; base: string; agents: Agents; force?: boolean; review?: (question: Question) => Promise<string>;
}): Promise<Item[]> {
  const home = conventionsHome({ cwd });
  const inputs = readInputs({ cwd, base });
  const hashes = Object.fromEntries(Object.entries(inputs).map(([path, text]) => [path, sha(text)]));
  let store = readStore({ home });
  const stale = force || !store || JSON.stringify(store.inputs) !== JSON.stringify(hashes);
  const rebuild = async (feedback?: string): Promise<Store> => {
    const previous = store?.items ?? [];
    return { inputs: hashes, items: validate({ cwd, inputs, previous, proposed: await propose({ cwd, agents, inputs, previous, feedback }) }) };
  };
  if (stale) {
    line(`  [conventions] ${store ? "inputs changed" : "first build"}: ${home}`);
    store = await rebuild();
  }
  let pending = store!.items.filter((i) => i.status === "pending");
  const reviewed = pending.length > 0 && review !== undefined;
  // What I want changed goes back to the agent; its new rules come back to me until I approve or refuse.
  while (pending.length && review) {
    const feedback = settle({ pending, reply: await review(approvalQuestion(pending)) });
    if (!feedback) break;
    line(`  [conventions] rebuilding: ${feedback}`);
    store = await rebuild(feedback);
    pending = store.items.filter((i) => i.status === "pending");
  }
  if (stale || reviewed) writeStore({ home, store: store! });
  report(store!.items);
  return store!.items;
}

// The repo's rule files at base, the global CLAUDE.md, and the reviewer's inferred patterns: path → text.
function readInputs({ cwd, base }: { cwd: string; base: string }): Record<string, string> {
  const files = git({ args: ["ls-tree", "-r", "--name-only", base], cwd })
    .split("\n")
    .filter((path) => RULE_FILES.has(basename(path)) || path === ".claude/conventions.md");
  const inputs: Record<string, string> = Object.fromEntries(files.map((path) => [path, git({ args: ["show", `${base}:${path}`], cwd })]));
  if (existsSync(GLOBAL_RULES)) inputs["global:~/.claude/CLAUDE.md"] = readFileSync(GLOBAL_RULES, "utf8");
  const map = join(git({ args: ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd }), "conventions-map.json");
  const patterns = readPatterns({ map });
  if (patterns) inputs["inferred"] = JSON.stringify(patterns, null, 1);
  return inputs;
}

// The reviewer's cache can be missing, empty or cut short (an interrupted write): then there are no patterns yet.
function readPatterns({ map }: { map: string }): unknown {
  try {
    return (JSON.parse(readFileSync(map, "utf8")) as { patterns?: unknown }).patterns;
  } catch {
    return undefined;
  }
}

async function propose({ cwd, agents, inputs, previous, feedback }: {
  cwd: string; agents: Agents; inputs: Record<string, string>; previous: Item[]; feedback?: string;
}): Promise<Candidate[]> {
  const { inferred, ...declared } = inputs;
  const numbered = Object.entries(declared).map(([path, text]) =>
    `<source path="${path}">\n${text.split("\n").map((l, i) => `${i + 1}: ${l}`).join("\n")}\n</source>`);
  const { data } = await runAgent({
    role: agents["conventions-build"],
    label: "conventions-build",
    cwd,
    schema: built,
    vars: {
      sources: numbered.join("\n\n") || "(none)",
      patterns: inferred ?? "(none yet)",
      previous: previous.length
        ? previous.map(({ id, kind, status, source, rule, reason }) => `- ${id} [${kind}, ${status}${reason ? `: ${reason}` : ""}] ${rule} (${source})`).join("\n")
        : "(first build)",
      feedback: feedback ?? "(none)",
    },
  });
  return data.conventions;
}

// Code decides which proposals become rules: a real source, a passing ast-grep test, and not already broken
// across more than MAX_SCOPE_HIT of its scope at base. Approval carries over while a rule is unchanged.
function validate({ cwd, inputs, previous, proposed }: { cwd: string; inputs: Record<string, string>; previous: Item[]; proposed: Candidate[] }): Item[] {
  const seen = new Set<string>();
  const items = proposed.flatMap((c): Item[] => {
    if (seen.has(c.id)) return [];
    seen.add(c.id);
    const hash = sha(JSON.stringify({ ...c, source: undefined }));
    const prior = previous.find((p) => p.id === c.id);
    const item: Item = { ...c, hash, status: c.origin === "declared" ? "active" : prior?.hash === hash && prior.status !== "dropped" ? prior.status : "pending" };
    const source = c.source.replace(/:\d+(-\d+)?$/, "");
    if (c.origin === "declared" ? !(source in inputs) || source === "inferred" : !c.source.startsWith("inferred"))
      return [{ ...item, status: "dropped", reason: `source ${c.source} is not one of the inputs` }];
    if (prior?.status === "rejected" && c.origin === "inferred") return [{ ...item, status: "rejected" }];
    if (c.kind === "semantic") return [item];
    const problem = lintProblem(c) ?? testRule({ item });
    return [problem ? { ...item, status: "dropped", reason: problem } : item];
  });
  measure({ cwd, items: items.filter((i) => i.kind === "lint" && i.status !== "dropped") });
  return items;
}

function lintProblem(c: Candidate): string | undefined {
  if (!c.yaml || !c.language || !c.valid?.length || !c.invalid?.length) return "lint rule without yaml, language, valid and invalid examples";
  try {
    const body = parseYaml(c.yaml) as Record<string, unknown> | null;
    if (!body?.rule) return "yaml has no `rule:`";
  } catch (error) {
    return `yaml does not parse: ${error instanceof Error ? error.message : error}`;
  }
  return undefined;
}

function testRule({ item }: { item: Item }): string | undefined {
  const dir = writeConfig({ dir: mkdtempSync(join(tmpdir(), "factory-sg-")), items: [item] });
  const r = spawnSync(SG, ["test", "--skip-snapshot-tests", "--config", join(dir, "sgconfig.yml")], { cwd: dir, encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  return r.status === 0 ? undefined : `ast-grep test failed: ${(r.stdout + r.stderr).split("\n").filter((l) => /\[|Error|FAIL/.test(l)).slice(0, 4).join(" ")}`;
}

// Hits and scope at base for every rule in one scan; a rule broken across too much of its scope is dropped.
function measure({ cwd, items }: { cwd: string; items: Item[] }): void {
  if (!items.length) return;
  const dir = writeConfig({ dir: mkdtempSync(join(tmpdir(), "factory-sg-")), items });
  const hits = sgScan({ cwd, config: join(dir, "sgconfig.yml"), items });
  rmSync(dir, { recursive: true, force: true });
  const files = git({ args: ["ls-files"], cwd }).split("\n").filter(Boolean);
  for (const item of items) {
    item.inScope = files.filter((file) => inScope({ item, file })).length;
    item.hits = new Set(hits.filter((h) => h.rule === item.id).map((h) => h.file)).size;
    if (item.inScope && item.hits / item.inScope > MAX_SCOPE_HIT) {
      item.status = "dropped";
      item.reason = `breaks ${item.hits} of ${item.inScope} files in its scope at base${item.origin === "declared" ? `: the code does not follow ${item.source}` : ""}`;
    }
  }
}

function inScope({ item, file }: { item: Pick<Item, "language" | "scope">; file: string }): boolean {
  const extensions = EXTENSIONS[item.language ?? ""];
  if (extensions && !extensions.some((ext) => file.endsWith(`.${ext}`))) return false;
  return !item.scope?.length || item.scope.some((glob) => matchesGlob(file, glob));
}

// sgconfig.yml, rules/<id>.yml and tests/<id>-test.yml for the lint items in `dir`.
function writeConfig({ dir, items }: { dir: string; items: Item[] }): string {
  rmSync(join(dir, "rules"), { recursive: true, force: true });
  rmSync(join(dir, "tests"), { recursive: true, force: true });
  mkdirSync(join(dir, "rules"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(join(dir, "sgconfig.yml"), toYaml(SGCONFIG));
  for (const item of items.filter((i) => i.kind === "lint")) {
    const body = parseYaml(item.yaml!) as Record<string, unknown>;
    writeFileSync(join(dir, "rules", `${item.id}.yml`), toYaml({ id: item.id, language: item.language, severity: "error", message: item.rule, note: item.instead, ...body }));
    writeFileSync(join(dir, "tests", `${item.id}-test.yml`), toYaml({ id: item.id, valid: item.valid, invalid: item.invalid }));
  }
  return dir;
}

function approvalQuestion(pending: Item[]): Question {
  const rows = pending.map((i) => `${i.id} · ${i.kind}${i.kind === "lint" ? ` · base ${i.hits}/${i.inScope} files` : ""}\n${i.rule}\n${i.source}`);
  return {
    question: `Approve ${pending.length} rule${pending.length > 1 ? "s" : ""} inferred from the code? Unused until approved.`,
    body: rows.join("\n\n"),
    checked: ["conventions-reviewer's inferred patterns"],
    default: "approve all",
    blocking: true,
    actions: { choices: [{ label: "Refuse all", value: "none" }, { label: "Approve all", value: "" }], steer: "Ids to refuse, or what to change" },
  };
}

// Approves the pending rules, or refuses all or the listed ids and approves the rest. A reply that is anything
// else settles nothing and comes back: it says what to change.
function settle({ pending, reply }: { pending: Item[]; reply: string }): string {
  const answer = reply.trim().toLowerCase();
  const refused = !answer || answer === "approve all" ? [] : answer === "none" ? pending.map((i) => i.id) : answer.split(/[,\s]+/).filter(Boolean);
  if (!refused.every((id) => pending.some((i) => i.id === id))) return reply.trim();
  for (const item of pending) item.status = refused.includes(item.id) ? "rejected" : "active";
  return "";
}

function report(items: Item[]): void {
  const count = (status: Status) => items.filter((i) => i.status === status).length;
  line(`  [conventions] ${count("active")} active, ${count("pending")} pending, ${count("rejected")} rejected, ${count("dropped")} dropped`);
  for (const i of items.filter((x) => x.status === "dropped" && x.origin === "declared"))
    line(`  [conventions] ✗ ${i.id} (${i.source}) dropped: ${i.reason}`);
}

function readStore({ home }: { home: string }): Store | undefined {
  const file = join(home, "rules.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Store) : undefined;
}

function writeStore({ home, store }: { home: string; store: Store }): void {
  mkdirSync(home, { recursive: true });
  const active = store.items.filter((i) => i.status === "active");
  writeConfig({ dir: home, items: active });
  writeFileSync(join(home, "semantic.md"), semanticText(active));
  writeFileSync(join(home, "rules.json"), `${JSON.stringify(store, null, 2)}\n`);
}

function semanticText(items: Item[]): string {
  const rows = items.filter((i) => i.kind === "semantic").map((i) => `- ${i.rule} (${i.source})\n  instead: ${i.instead}`);
  return `# Conventions that need judgment\n\nBuilt by the factory from this repo's rule files, the global CLAUDE.md and patterns in its code.\n\n${rows.join("\n") || "(none)"}\n`;
}

/** A repo's frozen copy for the run: active rules, semantic.md, and what base already breaks. → .factory/conventions/<name>/ */
export function freezeConventions({ cwd, items, dir }: { cwd: string; items: Item[]; dir: string }): { rules: number; semantic: number; baseline: number } {
  rmSync(dir, { recursive: true, force: true });
  const active = items.filter((i) => i.status === "active");
  writeConfig({ dir, items: active });
  writeFileSync(join(dir, "semantic.md"), semanticText(active));
  writeFileSync(join(dir, "rules.json"), `${JSON.stringify(active, null, 2)}\n`);
  const baseline = scan({ cwd, dir });
  writeFileSync(join(dir, "baseline.json"), `${JSON.stringify(baseline.map(key))}\n`);
  return { rules: active.filter((i) => i.kind === "lint").length, semantic: active.filter((i) => i.kind === "semantic").length, baseline: baseline.length };
}

/** The run's semantic rules, each repo's under its name, for the implement and fix prompts. */
export function semanticRules({ run }: { run: Pick<Run, "dir" | "repos"> }): string {
  const rules = run.repos.flatMap((r) => {
    const file = join(run.dir, "conventions", r.name, "semantic.md");
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const rows = text.slice(Math.max(text.indexOf("\n- "), 0)).trim();
    return rows ? [`In ${r.name}/:\n${rows}`] : [];
  });
  return rules.join("\n\n") || "(none)";
}

/**
 * Violations of a repo's frozen rules (`dir`) that base did not already have; `paths` limits the scan, from the repo
 * root (`cwd`). Empty with no rules.
 */
export function newViolations({ cwd, dir, paths }: { cwd: string; dir: string; paths?: string[] }): Hit[] {
  if (!existsSync(join(dir, "baseline.json"))) return [];
  const left = new Map<string, number>();
  for (const k of JSON.parse(readFileSync(join(dir, "baseline.json"), "utf8")) as string[]) left.set(k, (left.get(k) ?? 0) + 1);
  return scan({ cwd, dir, paths }).filter((hit) => {
    const n = left.get(key(hit)) ?? 0;
    if (n > 0) left.set(key(hit), n - 1);
    return n === 0;
  });
}

export function violationsText(hits: Hit[]): string {
  return hits.map((h) => `${h.file}:${h.line} ${h.rule}: ${h.message}\n  found: ${h.text.split("\n")[0].slice(0, 160)}\n  instead: ${h.note}`).join("\n");
}

/**
 * After every Write/Edit by a Claude agent in a run's workspace (`cwd`): the new violations in that file and its repo's
 * own linter on it, next to the tool result. The repo is the run repo (a commands.json key) the file is in.
 */
export function lintHook({ cwd }: { cwd: string }): HookCallbackMatcher {
  return {
    matcher: "Write|Edit|MultiEdit",
    hooks: [
      async (input) => {
        const { file_path } = (input as PostToolUseHookInput).tool_input as { file_path?: string };
        if (!file_path) return {};
        const path = relative(cwd, resolve(cwd, file_path));
        const commandsFile = join(cwd, ".factory", "commands.json");
        if (path.startsWith("..") || path.startsWith(".factory/") || !existsSync(join(cwd, path)) || !existsSync(commandsFile)) return {};
        const commands = Commands.parse(JSON.parse(readFileSync(commandsFile, "utf8")));
        const name = Object.keys(commands).sort((a, b) => b.length - a.length).find((n) => path.startsWith(`${n}/`));
        if (!name) return {};
        const repo = join(cwd, name);
        const file = path.slice(name.length + 1);
        const hits = newViolations({ cwd: repo, dir: join(cwd, ".factory", "conventions", name), paths: [file] }).map((h) => ({ ...h, file: `${name}/${h.file}` }));
        const linted = repoLint({ cwd: repo, commands: commands[name], file });
        const found = [
          hits.length ? `This edit breaks ${name}'s conventions (the lint gate fails on these):\n${violationsText(hits)}` : "",
          linted ? `${name}'s linter fails on this file (\`just lint-file ${file}\` in ${name}/; the lint gate fails on it too):\n${linted}` : "",
        ].filter(Boolean);
        if (!found.length) return {};
        return { hookSpecificOutput: { hookEventName: "PostToolUse" as const, additionalContext: found.join("\n\n") } };
      },
    ],
  };
}

// The repo's `lint-file` recipe on one file, only when `just lint` was green at base: any error in the file is then
// the agent's. Empty when the recipe is missing, passes or times out.
function repoLint({ cwd, commands, file }: { cwd: string; commands: RepoCommands; file: string }): string {
  const { justfile, required } = commands;
  if (!required.includes("lint")) return "";
  const just = ["--justfile", justfile, "--working-directory", "."];
  if (spawnSync("just", [...just, "--show", "lint-file"], { cwd }).status !== 0) return "";
  const result = spawnSync("just", [...just, "lint-file", file], { cwd, encoding: "utf8", timeout: 60_000 });
  if (result.status === 0 || result.status === null) return "";
  return tail({ text: `${result.stdout}${result.stderr}`.trim(), lines: 60 });
}

function scan({ cwd, dir, paths }: { cwd: string; dir: string; paths?: string[] }): Hit[] {
  const items = JSON.parse(readFileSync(join(dir, "rules.json"), "utf8")) as Item[];
  if (!items.some((i) => i.kind === "lint")) return [];
  return sgScan({ cwd, config: join(dir, "sgconfig.yml"), items, paths });
}

// ast-grep exits non-zero when it finds error-level hits; only a run that could not scan is a failure.
function sgScan({ cwd, config, items, paths = [] }: { cwd: string; config: string; items: Item[]; paths?: string[] }): Hit[] {
  const r = spawnSync(SG, ["scan", "--config", config, "--json=stream", ...paths], { cwd, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0 && !/error\(s\) found in code/.test(r.stderr)) throw new Error(`ast-grep scan failed (exit ${r.status}): ${r.stderr.slice(0, 600)}`);
  const byId = new Map(items.map((i) => [i.id, i]));
  return r.stdout.split("\n").filter(Boolean).flatMap((raw): Hit[] => {
    const m = JSON.parse(raw) as { ruleId: string; file: string; text: string; message: string; note?: string; range: { start: { line: number } } };
    const item = byId.get(m.ruleId);
    if (!item || !inScope({ item: { scope: item.scope }, file: m.file })) return [];
    return [{ rule: m.ruleId, file: m.file, line: m.range.start.line + 1, text: m.text, message: m.message, note: m.note ?? "" }];
  });
}

// A violation's identity survives line shifts: rule + file + the matched code.
function key(hit: Hit): string {
  return `${hit.rule}\0${hit.file}\0${sha(hit.text)}`;
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// `just conventions [repo] [--base main] [--force]`: build or rebuild outside a run, from a throwaway checkout of base.
async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { base: { type: "string", default: "main" }, force: { type: "boolean", default: false } } });
  const repo = git({ args: ["rev-parse", "--show-toplevel"], cwd: resolve(positionals[0] ?? ".") });
  const checkout = mkdtempSync(join(tmpdir(), "factory-conventions-"));
  git({ args: ["worktree", "add", "--detach", checkout, values.base], cwd: repo });
  try {
    await buildConventions({
      cwd: checkout, base: values.base, agents: loadAgents({ overrides: [] }), force: values.force,
      // No terminal to answer at: inferred rules stay pending, as with --yes.
      review: !process.stdin.isTTY ? undefined : async (q) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const reply = await rl.question(`\n❓ ${q.question}\n   answer (enter = ${q.default}): `);
        rl.close();
        return reply || q.default;
      },
    });
    console.log(conventionsHome({ cwd: checkout }));
  } finally {
    git({ args: ["worktree", "remove", "--force", checkout], cwd: repo });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
