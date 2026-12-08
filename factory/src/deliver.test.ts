import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import type { Agents } from "./agents.ts";
import type { Classification, Demo, Evidence, Review } from "./artifacts.ts";
import { onBase, openPrs } from "./deliver.ts";
import type { Heads } from "./shell.ts";
import type { Run } from "./state.ts";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function run({ workspace, names }: { workspace: string; names: string[] }): Run {
  return {
    input: join(workspace, "plan.md"), slug: "pay", workspace, dir: join(workspace, ".factory"), store: join(workspace, ".store"),
    repos: names.map((name) => ({ name, host: join(workspace, name), base: "main", branch: "factory/pay" })),
    maxRounds: 1, noPr: false, yes: true, agent: [], replan: null,
  };
}

// A phase that changed app/price.txt, added app/tax.txt, removed app/legacy.txt and added a test file; start is the commit before.
function phase(): { run: Run; start: Heads; repo: string } {
  const workspace = mkdtempSync(join(tmpdir(), "factory-base-"));
  const repo = join(workspace, "app");
  mkdirSync(repo);
  git({ cwd: repo, args: ["init", "-q"] });
  writeFileSync(join(repo, "price.txt"), "10\n");
  writeFileSync(join(repo, "legacy.txt"), "old\n");
  git({ cwd: repo, args: ["add", "."] });
  git({ cwd: repo, args: ["commit", "-q", "-m", "base"] });
  const start = { app: git({ cwd: repo, args: ["rev-parse", "HEAD"] }) };
  writeFileSync(join(repo, "price.txt"), "12\n");
  writeFileSync(join(repo, "tax.txt"), "2\n");
  git({ cwd: repo, args: ["rm", "-q", "legacy.txt"] });
  mkdirSync(join(repo, "tests"));
  writeFileSync(join(repo, "tests", "price.test.sh"), "grep -q 12 app/price.txt\n");
  git({ cwd: repo, args: ["add", "."] });
  git({ cwd: repo, args: ["commit", "-q", "-m", "phase"] });
  return { run: run({ workspace, names: ["app"] }), start, repo };
}

describe("onBase", () => {
  const item = (tests: { command: string; code: number }[]): Evidence["items"][number] => ({
    criterion: "price includes tax", kind: "test", file: ".factory/evidence/1.txt", excerpt: "", steps: [],
    tests: tests.map((t) => ({ file: "app/tests/price.test.sh", name: "price", out: "", ...t })),
  });

  it("runs a green test on base's product files, keeping the phase's test file", () => {
    const { run, start } = phase();

    const [ran] = onBase({ run, start, items: [item([{ command: "bash app/tests/price.test.sh", code: 0 }])] });

    assert.notEqual(ran?.tests[0]?.base?.code, 0);
  });

  it("records a test that passes on base too", () => {
    const { run, start } = phase();

    const [ran] = onBase({ run, start, items: [item([{ command: "test -f app/tests/price.test.sh", code: 0 }])] });

    assert.equal(ran?.tests[0]?.base?.code, 0);
  });

  it("does not run a test that was red on the change", () => {
    const { run, start } = phase();

    const [ran] = onBase({ run, start, items: [item([{ command: "bash app/tests/price.test.sh", code: 1 }])] });

    assert.equal(ran?.tests[0]?.base, undefined);
  });

  it("puts every product file back as the phase left it", () => {
    const { run, start, repo } = phase();

    onBase({ run, start, items: [item([{ command: "test -f app/legacy.txt && ! test -f app/tax.txt", code: 0 }])] });

    assert.equal(git({ cwd: repo, args: ["status", "--porcelain"] }), "");
    assert.equal(readFileSync(join(repo, "price.txt"), "utf8"), "12\n");
    assert.ok(existsSync(join(repo, "tax.txt")));
    assert.ok(!existsSync(join(repo, "legacy.txt")));
  });
});

// bisondesk changes its pay SDK, web (a consumer of it) changes too, api changes nothing.
// `changed`: the repos the phase commits to; `reverted`: those it commits to and then puts back, so base and HEAD match.
function workspace({ changed = ["bisondesk", "web"], reverted = [] }: { changed?: string[]; reverted?: string[] } = {}): { run: Run; start: Heads; log: string } {
  const root = mkdtempSync(join(tmpdir(), "factory-prs-"));
  const ws = join(root, "pay");
  const files: Record<string, Record<string, string>> = {
    bisondesk: { "packages/pay-sdk/package.json": JSON.stringify({ name: "@b/pay-sdk" }), "packages/pay-sdk/index.ts": "export const v = 1;\n" },
    web: { "package.json": JSON.stringify({ name: "web", dependencies: { "@b/pay-sdk": "1.0.0" } }), "app.ts": "pay();\n" },
    api: { "server.ts": "serve();\n" },
  };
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
  }
  const edits: Record<string, string> = { bisondesk: "packages/pay-sdk/index.ts", web: "app.ts", api: "server.ts" };
  for (const name of [...changed, ...reverted]) {
    writeFileSync(join(ws, name, edits[name]), "changed\n");
    git({ cwd: join(ws, name), args: ["commit", "-q", "-am", "phase"] });
  }
  for (const name of reverted) git({ cwd: join(ws, name), args: ["revert", "--no-edit", "HEAD"] });
  const r = run({ workspace: ws, names: ["bisondesk", "web", "api"] });
  mkdirSync(r.dir, { recursive: true });
  writeFileSync(join(r.dir, "phase.json"), JSON.stringify({ title: "Pay", goal: "Take payments", acceptance: [], context: "" }));
  const log = join(root, "gh.log");
  process.env.GH_LOG = log;
  process.env.RUN_DIR = r.dir;
  delete process.env.FAIL_CREATE;
  delete process.env.OPEN_PR;
  return { run: r, start, log };
}

// gh and the pr agent (as Codex) stubbed on PATH. gh logs each call as "<repo> <args>", answers `pr create` with
// https://github.com/o/<repo>/pull/1, and keeps each edited body at <log>.<repo>.md.
describe("openPrs", () => {
  let stubs = "";
  before(() => {
    stubs = mkdtempSync(join(tmpdir(), "factory-stubs-"));
    const script = ({ name, body }: { name: string; body: string }) => {
      writeFileSync(join(stubs, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(stubs, name), 0o755);
    };
    script({
      name: "gh",
      body: `repo=$(basename "$PWD"); echo "$repo $*" >> "$GH_LOG"
case "$1 $2" in
  "pr create")
    [ "$repo" = "$FAIL_CREATE" ] && exit 1
    cp "$RUN_DIR/pr.json" "$GH_LOG.$repo.saved" 2>/dev/null
    echo "https://github.com/o/$repo/pull/1" ;;
  "pr view")
    if [ "$5" = body ]; then echo "visual-pr body for $repo"
    elif [ "$repo" = "$OPEN_PR" ]; then echo "https://github.com/o/$repo/pull/9"
    else exit 1; fi ;;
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
  const calls = ({ log, verb }: { log: string; verb: string }) => (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter((l) => l.includes(` pr ${verb} `));

  it("opens no PR for a repo with no changes", async () => {
    const { run, start, log } = workspace();

    await openPrs({ run, agents, start, ...shown });

    assert.deepEqual(calls({ log, verb: "create" }).map((l) => l.split(" ")[0]), ["bisondesk", "web"]);
  });

  it("records each opened PR in pr.json as { repo, url }", async () => {
    const { run, start } = workspace();

    await openPrs({ run, agents, start, ...shown });

    assert.deepEqual(JSON.parse(readFileSync(join(run.dir, "pr.json"), "utf8")), {
      prs: [{ repo: "bisondesk", url: "https://github.com/o/bisondesk/pull/1" }, { repo: "web", url: "https://github.com/o/web/pull/1" }],
    });
  });

  it("skips a repo whose PR pr.json already records", async () => {
    const { run, start, log } = workspace();
    mkdirSync(join(run.dir, "pr"));
    writeFileSync(join(run.dir, "pr", "bisondesk.md"), "earlier body");
    writeFileSync(join(run.dir, "pr.json"), JSON.stringify({ prs: [{ repo: "bisondesk", url: "https://github.com/o/bisondesk/pull/7" }] }));

    const { prs } = await openPrs({ run, agents, start, ...shown });

    assert.deepEqual(calls({ log, verb: "create" }).map((l) => l.split(" ")[0]), ["web"]);
    assert.deepEqual(prs.map((p) => p.url), ["https://github.com/o/bisondesk/pull/7", "https://github.com/o/web/pull/1"]);
  });

  it("opens each PR from its repo with that repo's base and branch, and saves one before the next opens", async () => {
    const { run, start, log } = workspace();

    await openPrs({ run, agents, start, ...shown });

    const creates = calls({ log, verb: "create" });
    assert.match(creates[0], /^bisondesk pr create --base main --head factory\/pay /);
    assert.match(creates[1], /^web pr create --base main --head factory\/pay /);
    assert.deepEqual(JSON.parse(readFileSync(`${log}.web.saved`, "utf8")).prs.map((p: { repo: string }) => p.repo), ["bisondesk"]);
  });

  it("gives each body its sibling, the merge order with the SDK first, and the heads verified", async () => {
    const { run, start, log } = workspace();
    run.repos.reverse();

    await openPrs({ run, agents, start, ...shown });

    const body = readFileSync(`${log}.bisondesk.md`, "utf8");
    assert.match(body, /1\. bisondesk: https:\/\/github.com\/o\/bisondesk\/pull\/1 \(this PR\)\n2\. web: https:\/\/github.com\/o\/web\/pull\/1/);
    for (const name of ["bisondesk", "web", "api"])
      assert.match(body, new RegExp(`- ${name}: \`${git({ cwd: join(run.workspace, name), args: ["rev-parse", "HEAD"] }).slice(0, 12)}\``));
  });

  it("opens nothing and pushes nothing when no repo changed, or a repo's final diff is empty", async () => {
    for (const setup of [{ changed: [] }, { changed: [], reverted: ["bisondesk"] }]) {
      const { run, start, log } = workspace(setup);

      const { prs } = await openPrs({ run, agents, start, ...shown });

      assert.deepEqual(prs, []);
      assert.deepEqual(calls({ log, verb: "create" }), []);
      for (const name of ["bisondesk", "web"]) assert.equal(git({ cwd: join(run.workspace, name), args: ["ls-remote", "--heads", "origin", "factory/pay"] }), "");
    }
  });

  it("resumes after a create failed: the recorded PR survives and only the missing one opens", async () => {
    const { run, start, log } = workspace();
    process.env.FAIL_CREATE = "web";
    await assert.rejects(() => openPrs({ run, agents, start, ...shown }));
    assert.deepEqual(JSON.parse(readFileSync(join(run.dir, "pr.json"), "utf8")).prs.map((p: { repo: string }) => p.repo), ["bisondesk"]);
    assert.ok(!existsSync(join(run.dir, "pr-final")), "a partial pr.json is not a finished stage");
    delete process.env.FAIL_CREATE;
    const before = calls({ log, verb: "create" }).length;

    const { prs } = await openPrs({ run, agents, start, ...shown });

    assert.deepEqual(calls({ log, verb: "create" }).slice(before).map((l) => l.split(" ")[0]), ["web"]);
    assert.deepEqual(prs.map((p) => p.repo), ["bisondesk", "web"]);
  });

  it("recovers a PR GitHub created before its URL was saved, without creating another", async () => {
    const { run, start, log } = workspace();
    process.env.OPEN_PR = "web";

    const { prs } = await openPrs({ run, agents, start, ...shown });

    assert.deepEqual(calls({ log, verb: "create" }).map((l) => l.split(" ")[0]), ["bisondesk"]);
    assert.equal(prs.find((p) => p.repo === "web")?.url, "https://github.com/o/web/pull/9");
    assert.equal(JSON.parse(readFileSync(join(run.dir, "pr.json"), "utf8")).prs.length, 2);
  });

  it("creates nothing when every PR is already recorded", async () => {
    const { run, start, log } = workspace();
    writeFileSync(join(run.dir, "pr.json"), JSON.stringify({ prs: ["bisondesk", "web"].map((repo) => ({ repo, url: `https://github.com/o/${repo}/pull/5` })) }));

    await openPrs({ run, agents, start, ...shown });

    assert.deepEqual(calls({ log, verb: "create" }), []);
  });

  it("opens the SDK consumer's PR as a draft with the re-pin line", async () => {
    const { run, start, log } = workspace();

    await openPrs({ run, agents, start, ...shown });

    const [sdk, consumer] = calls({ log, verb: "create" });
    assert.doesNotMatch(sdk, /--draft/);
    assert.match(consumer, /--draft/);
    assert.match(readFileSync(`${log}.web.md`, "utf8"), /needs SDK publish \+ re-pin before merge/);
    assert.doesNotMatch(readFileSync(`${log}.bisondesk.md`, "utf8"), /re-pin before merge/);
  });
});
