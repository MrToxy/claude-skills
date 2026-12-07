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

// Repo a gets an approved setup commit (a gate recipe) before implementation starts, so `start` already includes it;
// implementation then changes only b. Both branches differ from main.
function workspace(): { run: Run; start: Heads; log: string } {
  const root = mkdtempSync(join(tmpdir(), "factory-setup-"));
  const ws = join(root, "pay");
  const start: Heads = {};
  for (const name of ["a", "b"]) {
    const origin = join(root, `${name}.git`);
    const repo = join(ws, name);
    git({ cwd: root, args: ["init", "-q", "--bare", origin] });
    mkdirSync(repo, { recursive: true });
    git({ cwd: repo, args: ["init", "-q", "-b", "main"] });
    writeFileSync(join(repo, "app.ts"), "app();\n");
    git({ cwd: repo, args: ["add", "."] });
    git({ cwd: repo, args: ["commit", "-q", "-m", "base"] });
    git({ cwd: repo, args: ["remote", "add", "origin", origin] });
    git({ cwd: repo, args: ["push", "-q", "origin", "main"] });
    git({ cwd: repo, args: ["checkout", "-q", "-b", "factory/pay"] });
    if (name === "a") {
      writeFileSync(join(repo, "recipe.json"), "{}\n");
      git({ cwd: repo, args: ["add", "."] });
      git({ cwd: repo, args: ["commit", "-q", "-m", "gate recipe"] });
    }
    start[name] = git({ cwd: repo, args: ["rev-parse", "HEAD"] });
  }
  writeFileSync(join(ws, "b", "app.ts"), "changed\n");
  git({ cwd: join(ws, "b"), args: ["commit", "-q", "-am", "phase"] });
  const run: Run = {
    input: join(ws, "plan.md"), slug: "pay", workspace: ws, dir: join(ws, ".factory"), store: join(ws, ".store"),
    repos: ["a", "b"].map((name) => ({ name, host: join(ws, name), base: "main", branch: "factory/pay" })),
    maxRounds: 1, noPr: false, yes: true, agent: [], replan: null,
  };
  mkdirSync(run.dir, { recursive: true });
  writeFileSync(join(run.dir, "phase.json"), JSON.stringify({ title: "Pay", goal: "Take payments", acceptance: [], context: "" }));
  const log = join(root, "gh.log");
  process.env.GH_LOG = log;
  return { run, start, log };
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
      body: `repo=$(basename "$PWD"); echo "$repo $*" >> "$GH_LOG"
case "$1 $2" in
  "pr create") echo "https://github.com/o/$repo/pull/1" ;;
  "pr view") [ "$5" = body ] && echo "visual-pr body for $repo" || exit 1 ;;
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

  it("opens a PR for a repo whose branch holds only commits made before implementation", async () => {
    const { run, start, log } = workspace();

    await openPrs({ run, agents, start, ...shown });

    const created = readFileSync(log, "utf8").split("\n").filter((l) => l.includes(" pr create ")).map((l) => l.split(" ")[0]);
    assert.deepEqual(created, ["a", "b"]);
  });
});
