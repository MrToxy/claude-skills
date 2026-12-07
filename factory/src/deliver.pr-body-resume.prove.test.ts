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

// --repo api bisondesk web: bisondesk changes its pay SDK, web depends on it, api changes too and has nothing to do with it.
function workspace(): { run: Run; start: Heads; log: string } {
  const root = mkdtempSync(join(tmpdir(), "factory-repin-"));
  const ws = join(root, "pay");
  const files: Record<string, Record<string, string>> = {
    api: { "server.ts": "serve();\n" },
    bisondesk: { "packages/pay-sdk/package.json": JSON.stringify({ name: "@b/pay-sdk" }), "packages/pay-sdk/index.ts": "export const v = 1;\n" },
    web: { "package.json": JSON.stringify({ name: "web", dependencies: { "@b/pay-sdk": "1.0.0" } }), "app.ts": "pay();\n" },
  };
  const edited: Record<string, string> = { api: "server.ts", bisondesk: "packages/pay-sdk/index.ts", web: "app.ts" };
  const start: Heads = {};
  for (const [name, tree] of Object.entries(files)) {
    const origin = join(root, `${name}.git`);
    const repo = join(ws, name);
    git({ cwd: root, args: ["init", "-q", "--bare", origin] });
    mkdirSync(repo, { recursive: true });
    git({ cwd: repo, args: ["init", "-q", "-b", "main"] });
    for (const [file, text] of Object.entries(tree)) {
      mkdirSync(join(repo, file, ".."), { recursive: true });
      writeFileSync(join(repo, file), text);
    }
    git({ cwd: repo, args: ["add", "."] });
    git({ cwd: repo, args: ["commit", "-q", "-m", "base"] });
    git({ cwd: repo, args: ["remote", "add", "origin", origin] });
    git({ cwd: repo, args: ["push", "-q", "origin", "main"] });
    git({ cwd: repo, args: ["checkout", "-q", "-b", "factory/pay"] });
    start[name] = git({ cwd: repo, args: ["rev-parse", "HEAD"] });
    writeFileSync(join(repo, edited[name]), "changed\n");
    git({ cwd: repo, args: ["commit", "-q", "-am", "phase"] });
  }
  const run: Run = {
    input: join(ws, "plan.md"), slug: "pay", workspace: ws, dir: join(ws, ".factory"), store: join(ws, ".store"),
    repos: ["api", "bisondesk", "web"].map((name) => ({ name, host: join(ws, name), base: "main", branch: "factory/pay" })),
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
  "pr edit") cp "$5" "$GH_LOG.$repo.md" ;;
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

  it("keeps the body /visual-pr wrote when a resumed run edits a PR recorded before the agent finished", async () => {
    const { run, start, log } = workspace();
    mkdirSync(join(run.dir, "pr"));
    writeFileSync(join(run.dir, "pr", "web.md"), "Take payments");
    writeFileSync(join(run.dir, "pr.json"), JSON.stringify({ prs: [{ repo: "web", url: "https://github.com/o/web/pull/7" }] }));

    await openPrs({ run, agents, start, ...shown });

    assert.match(readFileSync(`${log}.web.md`, "utf8"), /visual-pr body for web/);
  });
});
