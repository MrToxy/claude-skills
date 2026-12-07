import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import type { Agents } from "./agents.ts";
import type { Classification, Demo, Evidence, Review } from "./artifacts.ts";
import { openPrs } from "./deliver.ts";
import type { Heads } from "./shell.ts";
import type { Run } from "./state.ts";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// One changed repo whose name has a slash: a catalog name is its path from the entries' common ancestor.
function workspace(): { run: Run; start: Heads } {
  const root = mkdtempSync(join(tmpdir(), "factory-nested-"));
  const ws = join(root, "pay");
  const name = "websites/server";
  const origin = join(root, "server.git");
  const repo = join(ws, name);
  git({ cwd: root, args: ["init", "-q", "--bare", origin] });
  mkdirSync(repo, { recursive: true });
  git({ cwd: repo, args: ["init", "-q", "-b", "main"] });
  writeFileSync(join(repo, "server.ts"), "serve();\n");
  git({ cwd: repo, args: ["add", "."] });
  git({ cwd: repo, args: ["commit", "-q", "-m", "base"] });
  git({ cwd: repo, args: ["remote", "add", "origin", origin] });
  git({ cwd: repo, args: ["push", "-q", "origin", "main"] });
  git({ cwd: repo, args: ["checkout", "-q", "-b", "factory/pay"] });
  const start = { [name]: git({ cwd: repo, args: ["rev-parse", "HEAD"] }) };
  writeFileSync(join(repo, "server.ts"), "changed\n");
  git({ cwd: repo, args: ["commit", "-q", "-am", "phase"] });
  const run: Run = {
    input: join(ws, "plan.md"), slug: "pay", workspace: ws, dir: join(ws, ".factory"), store: join(ws, ".store"),
    repos: [{ name, host: repo, base: "main", branch: "factory/pay" }],
    maxRounds: 1, noPr: false, yes: true, agent: [], replan: null,
  };
  mkdirSync(run.dir, { recursive: true });
  writeFileSync(join(run.dir, "phase.json"), JSON.stringify({ title: "Pay", goal: "Take payments", acceptance: [], context: "" }));
  process.env.GH_LOG = join(root, "gh.log");
  return { run, start };
}

describe("openPrs", () => {
  before(() => {
    const stubs = mkdtempSync(join(tmpdir(), "factory-stubs-"));
    const script = ({ name, body }: { name: string; body: string }) => {
      writeFileSync(join(stubs, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(stubs, name), 0o755);
    };
    script({
      name: "gh",
      body: `case "$1 $2" in
  "pr create") echo "https://github.com/o/server/pull/1" ;;
  "pr view") [ "$5" = body ] && echo "visual-pr body" || exit 1 ;;
esac`,
    });
    script({ name: "codex", body: `cat > /dev/null; while [ $# -gt 0 ]; do [ "$1" = -o ] && : > "$2"; shift; done` });
    process.env.PATH = `${stubs}:${process.env.PATH}`;
  });

  const agents = { pr: { name: "pr", purpose: "", models: [{ model: "codex", effort: "low" }], tools: ["Read"], prompt: "{{url}} {{dir}} {{decisions}}" } } as unknown as Agents;
  const shown = {
    classification: { risk: "LOW", flags: [], disagreements: [], reviewMap: [] } as Classification,
    review: { toFix: [], dropped: [], unmet: [] } as Review,
    demo: { command: "just demo", howToTest: [], starts: true, output: "" } as Demo,
    evidence: { items: [] } as Evidence,
  };

  it("opens the PR of a repo named websites/server", async () => {
    const { run, start } = workspace();

    await openPrs({ run, agents, start, ...shown });

    assert.deepEqual(JSON.parse(readFileSync(join(run.dir, "pr.json"), "utf8")), { prs: [{ repo: "websites/server", url: "https://github.com/o/server/pull/1" }] });
  });
});
