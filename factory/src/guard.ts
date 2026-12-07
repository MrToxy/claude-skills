import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { HookCallbackMatcher, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { REVIEW_PATH, RULES_PATH, VERIFY_PATH } from "./artifacts.ts";

// .factory/ is the script's: the stage results a resumed run trusts, the decisions, the run's settings. Agents read
// it and write it only through the factory tools; demo/ and evidence/ are the demo and evidence agents' workspaces.
const WORKSPACES = ["demo/", "evidence/"];
// What the script and the page write while an agent runs and never read back as a result: logs (resume.log: a
// resume started from the page; review-rules-interview/: `just review-rules`, run outside a factory run), page messages.
// The repo's checks, set by a person and read by the factory, from the repo root: no agent edits them, in its own
// checkout or in the main checkout every worktree shares (where they live while untracked).
const PROTECTED = [RULES_PATH, REVIEW_PATH];
// The repo's local harness: what evidence runs on. Only the local-stack stage (editsHarness) builds it; a weakened mock
// in any other agent's hands would let evidence pass falsely. Files the running stack writes for itself (dot-named,
// node_modules) are not compared, nor are new files: only what was there is held to how it was.
const PROTECTED_DIRS = [VERIFY_PATH];
const UNCHECKED = [...WORKSPACES, "events.jsonl", "log.jsonl", "resume.log", "pending/", "answers/", "steer/", "trace/", "clock.json", "review-rules-interview/"];

// Claude agents: Edit, Write and NotebookEdit under .factory/ are denied before they run, the run's own and any
// other, such as the plan's decisions store in the main checkout; so are the PROTECTED files and, unless the agent
// builds the harness, the PROTECTED_DIRS.
export function writeGuard({ cwd, editsHarness = false }: { cwd: string; editsHarness?: boolean }): HookCallbackMatcher {
  const guarded = protectedFiles({ cwd });
  const dirs = editsHarness ? [] : protectedDirs({ cwd });
  return {
    matcher: "Write|Edit|MultiEdit|NotebookEdit",
    hooks: [
      async (input) => {
        const { tool_input } = input as PreToolUseHookInput;
        const { file_path, notebook_path } = tool_input as { file_path?: string; notebook_path?: string };
        const path = file_path ?? notebook_path;
        if (path == null) return {};
        const file = resolve(cwd, path);
        const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } });
        if (guarded.has(real(file))) return deny(`${basename(file)} is one of the repo's checks (${PROTECTED.join(", ")}): a person edits it, never an agent. Read it.`);
        if (dirs.some((dir) => real(file).startsWith(`${dir}${sep}`))) return deny(`${VERIFY_PATH} is the repo's local harness: only the local-stack stage builds it. Read it and use it.`);
        const inside = runPath({ cwd, file });
        if (inside == null ? !file.split(sep).includes(".factory") : WORKSPACES.some((w) => inside.startsWith(w))) return {};
        return deny(".factory/ is the factory's run state. Read it; record decisions with the factory tools.");
      },
    ],
  };
}

// A stage's own limit on top of writeGuard: Write, Edit and NotebookEdit only where `allow` says (the path relative to
// cwd, and whether it exists yet). Bash can still write; the stage checks the result.
export function limitWrites({ cwd, allow, why }: { cwd: string; allow: (p: { path: string; exists: boolean }) => boolean; why: string }): HookCallbackMatcher {
  return {
    matcher: "Write|Edit|MultiEdit|NotebookEdit",
    hooks: [
      async (input) => {
        const { tool_input } = input as PreToolUseHookInput;
        const { file_path, notebook_path } = tool_input as { file_path?: string; notebook_path?: string };
        const target = file_path ?? notebook_path;
        if (target == null) return {};
        const file = resolve(cwd, target);
        if (allow({ path: relative(cwd, file), exists: existsSync(file) })) return {};
        return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } };
      },
    ],
  };
}

// Every agent, Bash and Codex included: after the call, .factory/ must hold only what the script wrote, and the
// PROTECTED files must be as they were. The plan's decisions store is left out: another phase's run may append to it
// at any time.
// The script calls `owned` after each write it makes while an agent may be running.
const written = new Map<string, string>();

export function owned({ file }: { file: string }): void {
  written.set(file, digest({ file }));
}

export function snapshot({ cwd, editsHarness = false }: { cwd: string; editsHarness?: boolean }): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      const inside = `${runPath({ cwd, file })}/`;
      if (UNCHECKED.some((skip) => inside.startsWith(skip))) continue;
      if (statSync(file).isDirectory()) walk(file);
      else files.set(file, digest({ file }));
    }
  };
  const state = join(workspaceOf({ cwd }) ?? cwd, ".factory");
  if (existsSync(state)) walk(state);
  for (const file of protectedFiles({ cwd })) if (existsSync(file)) files.set(file, digest({ file }));
  if (!editsHarness) for (const dir of protectedDirs({ cwd })) for (const file of harnessFiles({ dir })) files.set(file, digest({ file }));
  return files;
}

// A harness's own files, without what its running stack writes for itself.
export function harnessFiles({ dir }: { dir: string }): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !name.startsWith(".") && name !== "node_modules").flatMap((name) => {
    const file = join(dir, name);
    return statSync(file).isDirectory() ? harnessFiles({ dir: file }) : [file];
  });
}

export function checkWrites({ cwd, before, label, editsHarness = false }: { cwd: string; before: Map<string, string>; label: string; editsHarness?: boolean }): void {
  const after = snapshot({ cwd, editsHarness });
  const dirs = protectedDirs({ cwd });
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (file) =>
      before.get(file) !== after.get(file) &&
      (!after.has(file) || written.get(file) !== after.get(file)) &&
      (before.has(file) || !dirs.some((dir) => file.startsWith(`${dir}${sep}`))),
  );
  const checks = changed.filter((file) => runPath({ cwd, file }) == null);
  if (checks.length) throw new Error(`${label} changed the repo's checks, which only a person edits: ${checks.join(", ")}`);
  if (changed.length)
    throw new Error(`${label} changed the factory's run state, which agents only read: ${changed.map((file) => relative(cwd, file)).join(", ")}`);
}

// The PROTECTED files an agent working in `cwd` could reach, as real paths: in its checkout and in the repo's main
// checkout; in a workspace, in every run repo's. Outside both, only under cwd.
function protectedFiles({ cwd }: { cwd: string }): Set<string> {
  return new Set(roots({ cwd }).flatMap((root) => PROTECTED.map((path) => join(root, path))));
}

// The PROTECTED_DIRS the same way, as real paths: a worktree's harness is a link to the main checkout's.
function protectedDirs({ cwd }: { cwd: string }): string[] {
  return [...new Set(roots({ cwd }).flatMap((root) => PROTECTED_DIRS.map((path) => real(join(root, path)))))];
}

function roots({ cwd }: { cwd: string }): string[] {
  const workspace = workspaceOf({ cwd });
  const dirs = [cwd, ...(workspace ? workspaceRepos({ cwd: workspace }).map((name) => join(workspace, name)) : [])];
  return [...new Set(dirs.flatMap((dir) => gitRoots({ cwd: dir })))];
}

function gitRoots({ cwd }: { cwd: string }): string[] {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { cwd, encoding: "utf8" });
  const [top, common] = r.status === 0 ? r.stdout.trim().split("\n") : [cwd, ""];
  return [...new Set([real(top), ...(basename(common) === ".git" ? [real(dirname(common))] : [])])];
}

// The run workspace `cwd` is, or is inside (an agent in <workspace>/<name> shares the run's repos and state).
function workspaceOf({ cwd }: { cwd: string }): string | null {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".factory", "run.json"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

// The repo names of the run whose workspace is `cwd` (its .factory/run.json), or none when cwd is not a workspace.
export function workspaceRepos({ cwd }: { cwd: string }): string[] {
  const file = join(cwd, ".factory", "run.json");
  if (!existsSync(file)) return [];
  const { repos } = JSON.parse(readFileSync(file, "utf8")) as { repos?: { name: string }[] };
  return (repos ?? []).map((r) => r.name);
}

// The path with symlinks resolved (/tmp is /private/tmp on macOS), for a file that may not exist yet.
function real(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return join(real(dirname(file)), basename(file));
  }
}

// The path inside <cwd>/.factory/, or null when the file is elsewhere.
function runPath({ cwd, file }: { cwd: string; file: string }): string | null {
  const inside = relative(join(workspaceOf({ cwd }) ?? cwd, ".factory"), file);
  return inside.startsWith("..") ? null : inside;
}

function digest({ file }: { file: string }): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
