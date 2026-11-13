import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { HookCallbackMatcher, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";

// .factory/ is the script's: the stage results a resumed run trusts, the decisions, the run's settings. Agents read
// it and write it only through the factory tools; demo/ and evidence/ are the demo and evidence agents' workspaces.
const WORKSPACES = ["demo/", "evidence/"];
// What the script and the page write while an agent runs and never read back as a result: logs (resume.log: a
// resume started from the page; review-rules-interview/: `just review-rules`, run outside a factory run), page messages.
const UNCHECKED = [...WORKSPACES, "events.jsonl", "log.jsonl", "resume.log", "pending/", "answers/", "steer/", "trace/", "clock.json", "review-rules-interview/"];

// Claude agents: Edit, Write and NotebookEdit under .factory/ are denied before they run, the run's own and any
// other, such as the plan's decisions store in the main checkout.
export function writeGuard({ cwd }: { cwd: string }): HookCallbackMatcher {
  return {
    matcher: "Write|Edit|MultiEdit|NotebookEdit",
    hooks: [
      async (input) => {
        const { tool_input } = input as PreToolUseHookInput;
        const { file_path, notebook_path } = tool_input as { file_path?: string; notebook_path?: string };
        const path = file_path ?? notebook_path;
        if (path === undefined) return {};
        const file = resolve(cwd, path);
        const inside = runPath({ cwd, file });
        if (inside === null ? !file.split(sep).includes(".factory") : WORKSPACES.some((w) => inside.startsWith(w))) return {};
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse" as const,
            permissionDecision: "deny" as const,
            permissionDecisionReason: ".factory/ is the factory's run state. Read it; record decisions with the factory tools.",
          },
        };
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
        if (target === undefined) return {};
        const file = resolve(cwd, target);
        if (allow({ path: relative(cwd, file), exists: existsSync(file) })) return {};
        return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: why } };
      },
    ],
  };
}

// Every agent, Bash and Codex included: after the call, .factory/ must hold only what the script wrote. The plan's
// decisions store is left out: another phase's run may append to it at any time.
// The script calls `owned` after each write it makes while an agent may be running.
const written = new Map<string, string>();

export function owned({ file }: { file: string }): void {
  written.set(file, digest({ file }));
}

export function snapshot({ cwd }: { cwd: string }): Map<string, string> {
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
  if (existsSync(join(cwd, ".factory"))) walk(join(cwd, ".factory"));
  return files;
}

export function checkWrites({ cwd, before, label }: { cwd: string; before: Map<string, string>; label: string }): void {
  const after = snapshot({ cwd });
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (file) => before.get(file) !== after.get(file) && (!after.has(file) || written.get(file) !== after.get(file)),
  );
  if (changed.length)
    throw new Error(`${label} changed the factory's run state, which agents only read: ${changed.map((file) => relative(cwd, file)).join(", ")}`);
}

// The path inside <cwd>/.factory/, or null when the file is elsewhere.
function runPath({ cwd, file }: { cwd: string; file: string }): string | null {
  const inside = relative(join(cwd, ".factory"), file);
  return inside.startsWith("..") ? null : inside;
}

function digest({ file }: { file: string }): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
