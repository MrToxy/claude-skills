import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import type { Check } from "./artifacts.ts";
import { lintHook } from "./conventions.ts";

// A workspace with one repo, app, whose justfile has a `lint-file` that fails on any file containing "bad", and the
// commands.json the commands stage leaves.
function worktree({ required }: { required: Check[] }): string {
  const cwd = mkdtempSync(join(tmpdir(), "factory-lint-"));
  mkdirSync(join(cwd, ".factory"));
  mkdirSync(join(cwd, "app"));
  writeFileSync(join(cwd, "app", "justfile"), '[positional-arguments]\nlint-file *files:\n    ! grep -n bad "$@"\n');
  writeFileSync(join(cwd, ".factory", "commands.json"), JSON.stringify({ app: { justfile: join(cwd, "app", "justfile"), required, baselineRed: [] } }));
  return cwd;
}

async function edit({ cwd, file, text }: { cwd: string; file: string; text: string }): Promise<string> {
  writeFileSync(join(cwd, file), text);
  const input = { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(cwd, file) } } as unknown as PostToolUseHookInput;
  const out = (await lintHook({ cwd }).hooks[0](input, undefined, { signal: new AbortController().signal })) as {
    hookSpecificOutput?: { additionalContext: string };
  };
  return out.hookSpecificOutput?.additionalContext ?? "";
}

describe("lintHook with the repo's linter", () => {
  it("puts the repo linter's errors on the edited file next to the edit", async () => {
    const cwd = worktree({ required: ["lint"] });
    const context = await edit({ cwd, file: "app/a.ts", text: "ok\nbad\n" });
    assert.match(context, /just lint-file a\.ts/);
    assert.match(context, /2:bad/);
  });

  it("says nothing when the file passes", async () => {
    const cwd = worktree({ required: ["lint"] });
    assert.equal(await edit({ cwd, file: "app/a.ts", text: "ok\n" }), "");
  });

  it("stays quiet when lint was red at base: the errors may not be the agent's", async () => {
    const cwd = worktree({ required: ["typecheck"] });
    assert.equal(await edit({ cwd, file: "app/a.ts", text: "bad\n" }), "");
  });
});
