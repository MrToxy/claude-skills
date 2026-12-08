import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { decisionsText, planStore, questionText, readDecisions, readRepos, resumeRun } from "./state.ts";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

// A repo web with one commit, the plan plans/pay.md beside it, and FACTORY_HOME under the same temp folder.
function planRepo(): { home: string; host: string; plan: string } {
  const root = tmp("factory-store-");
  const host = join(root, "web");
  mkdirSync(host);
  git({ cwd: host, args: ["init", "-q"] });
  git({ cwd: host, args: ["commit", "-q", "--allow-empty", "-m", "base"] });
  mkdirSync(join(root, "plans"));
  const plan = join(root, "plans", "pay.md");
  writeFileSync(plan, "# Pay\n");
  process.env.FACTORY_HOME = join(root, "home");
  return { home: join(root, "home"), host, plan };
}

const repos = ({ host }: { host: string }) => [{ name: "web", host, base: "main", branch: "factory/pay" }];

describe("planStore", () => {
  it("keeps the plan store under FACTORY_HOME/plans, not in the repo", () => {
    const { home, host, plan } = planRepo();

    const store = planStore({ input: plan, slug: "pay", repos: repos({ host }) });

    assert.match(store, new RegExp(`^${join(home, "plans")}/pay-[0-9a-f]{8}$`));
    assert.equal(JSON.parse(readFileSync(join(store, "plan.json"), "utf8")).path, plan);
    assert.ok(!existsSync(join(host, ".factory")));
  });

  it("selects the same store for one plan from any repo, and another for a plan of the same name elsewhere", () => {
    const { host, plan } = planRepo();
    const other = tmp("factory-other-");
    mkdirSync(join(other, "plans"));
    writeFileSync(join(other, "plans", "pay.md"), "# Other pay\n");

    const first = planStore({ input: plan, slug: "pay", repos: repos({ host }) });
    const second = planStore({ input: plan, slug: "pay-2", repos: [{ host: other }] });
    const elsewhere = planStore({ input: join(other, "plans", "pay.md"), slug: "pay", repos: repos({ host }) });

    assert.equal(first, second);
    assert.notEqual(first, elsewhere);
    assert.match(elsewhere, /\/pay-[0-9a-f]{8}$/);
  });

  it("puts stores, prompts and run records under ~/.factory unless FACTORY_HOME moves them", () => {
    const { host, plan } = planRepo();
    const moved = planStore({ input: plan, slug: "pay", repos: repos({ host }) });
    const prompt = planStore({ input: "just do it", slug: "quick", repos: repos({ host }) });
    assert.equal(prompt, join(process.env.FACTORY_HOME!, "prompts", "quick"));
    assert.ok(moved.startsWith(join(process.env.FACTORY_HOME!, "plans")));

    const fakeHome = tmp("factory-home-");
    const probe = execFileSync(process.execPath, ["--import", "tsx", "-e", `import { planStore } from ${JSON.stringify(fileURLToPath(new URL("./state.ts", import.meta.url)))}; console.log(planStore({ input: "just do it", slug: "zz-probe-never", repos: [] }))`], { encoding: "utf8", env: { ...process.env, HOME: fakeHome, FACTORY_HOME: undefined } }).trim();
    assert.equal(probe, join(fakeHome, ".factory", "prompts", "zz-probe-never"));
  });

  it("copies a legacy repo plan store on first use", () => {
    const { host, plan } = planRepo();
    const legacy = join(host, ".factory", "plans", `pay-${createHash("sha256").update(plan).digest("hex").slice(0, 8)}`);
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "plan.json"), JSON.stringify({ path: plan }));
    const old = { checked: [], default: "d", blocking: false, by: "agent" };
    writeFileSync(join(legacy, "questions.jsonl"), [
      { id: "p1.d1", phase: "one", question: "old q", answer: "first", ...old },
      { id: "p2.d1", phase: "two", question: "new q", answer: "second", supersedes: "p1.d1", ...old },
    ].map((d) => `${JSON.stringify(d)}\n`).join(""));

    const store = planStore({ input: plan, slug: "pay", repos: repos({ host }) });
    const run = { dir: store, store, slug: "three" };

    assert.deepEqual(readDecisions({ store }).map((d) => [d.id, d.supersededBy]), [["p1.d1", "p2.d1"], ["p2.d1", undefined]]);
    const active = decisionsText({ run });
    assert.match(active, /p2\.d1 · new q/);
    assert.doesNotMatch(active, /## p1\.d1/);
    assert.match(decisionsText({ run, which: "all" }), /superseded by: p2\.d1/);
    assert.ok(existsSync(join(legacy, "questions.jsonl")), "the legacy store stays");

    appendFileSync(join(store, "questions.jsonl"), `${JSON.stringify({ id: "p3.d1", phase: "three", question: "later", answer: "x", ...old })}\n`);
    planStore({ input: plan, slug: "pay", repos: repos({ host }) });
    assert.deepEqual(readDecisions({ store }).map((d) => d.id), ["p1.d1", "p2.d1", "p3.d1"]);
  });

  it("starts empty when no legacy store exists, and without repos.json the plan has no earlier phase", () => {
    const { host, plan } = planRepo();
    const store = planStore({ input: plan, slug: "pay", repos: repos({ host }) });
    assert.deepEqual(readDecisions({ store }), []);
    assert.deepEqual(readRepos({ store }).previous, {});
  });
});

describe("record", () => {
  it("gives concurrent records distinct ids under the lock", async () => {
    const store = tmp("factory-lock-");
    const state = fileURLToPath(new URL("./state.ts", import.meta.url));
    const script = join(store, "record.ts");
    writeFileSync(script, `import { record } from ${JSON.stringify(state)};
const [slug, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) {}
for (let i = 0; i < 15; i++) record({ run: { store: ${JSON.stringify(store)}, slug } as never, decision: { question: "q", checked: [], default: "d", blocking: false, answer: \`\${slug}:\${i}\`, by: "agent" } });
`);
    const startAt = String(Date.now() + 1500);
    await Promise.all(["run-a", "run-b", "run-c"].map((slug) => new Promise<void>((done, fail) => {
      spawn(process.execPath, ["--import", "tsx", script, slug, startAt], { stdio: "inherit" }).on("exit", (code) => (code === 0 ? done() : fail(new Error(`exit ${code}`))));
    })));

    const all = readDecisions({ store }) as (ReturnType<typeof readDecisions>[number] & { phase: string })[];
    assert.equal(all.length, 45);
    assert.equal(new Set(all.map((d) => d.id)).size, 45);
    assert.equal(new Set(all.map((d) => d.answer)).size, 45, "every submitted decision appears exactly once");
    const phaseNumber = new Map(all.map((d) => [d.phase, d.id.split(".")[0]]));
    assert.equal(new Set(phaseNumber.values()).size, 3);
    for (const d of all) assert.equal(d.id.split(".")[0], phaseNumber.get(d.phase));
  });
});

// A workspace with repos api and web, each moved one commit past where the cut-short stage began.
function workspace(): { workspace: string; began: Record<string, string> } {
  const ws = tmp("factory-resume-");
  const began: Record<string, string> = {};
  for (const name of ["api", "web"]) {
    const cwd = join(ws, name);
    mkdirSync(cwd);
    git({ cwd, args: ["init", "-q"] });
    git({ cwd, args: ["commit", "-q", "--allow-empty", "-m", `base ${name}`] });
    began[name] = git({ cwd, args: ["rev-parse", "HEAD"] });
    git({ cwd, args: ["commit", "-q", "--allow-empty", "-m", "stage work"] });
  }
  mkdirSync(join(ws, ".factory"));
  const options = { input: "x", slug: "pay", workspace: ws, repos: ["api", "web"].map((name) => ({ name, host: join(ws, name), base: "main", branch: "factory/pay" })), maxRounds: 1, noPr: true, yes: true, agent: [] };
  writeFileSync(join(ws, ".factory", "run.json"), JSON.stringify(options));
  writeFileSync(join(ws, ".factory", "events.jsonl"), `${JSON.stringify({ type: "stage", stage: "simplify", status: "start", heads: began })}\n`);
  return { workspace: ws, began };
}

describe("resumeRun", () => {
  it("resets each repo to its own head on resume", () => {
    const { workspace: ws, began } = workspace();

    resumeRun({ workspace: ws });

    for (const name of ["api", "web"]) assert.equal(git({ cwd: join(ws, name), args: ["rev-parse", "HEAD"] }), began[name]);
  });

  it("refuses to resume a run from before multi-repo runs", () => {
    const ws = tmp("factory-legacy-");
    mkdirSync(join(ws, ".factory"));
    writeFileSync(join(ws, ".factory", "run.json"), JSON.stringify({ input: "x", slug: "pay", worktree: ws, base: "main", maxRounds: 1, noPr: true, yes: true, agent: [] }));

    writeFileSync(join(ws, ".factory", "events.jsonl"), `${JSON.stringify({ type: "stage", stage: "simplify", status: "start", head: "abc" })}\n`);
    const before = [readFileSync(join(ws, ".factory", "run.json")), readFileSync(join(ws, ".factory", "events.jsonl"))];
    const { host, plan } = planRepo();
    const store = planStore({ input: plan, slug: "pay", repos: repos({ host }) });
    appendFileSync(join(store, "questions.jsonl"), `${JSON.stringify({ id: "p1.d1", phase: "x", question: "q", checked: [], default: "d", blocking: false, answer: "a", by: "agent" })}\n`);
    const decisions = readFileSync(join(store, "questions.jsonl"));

    assert.throws(() => resumeRun({ workspace: ws }), /started before multi-repo runs.*previous factory or start again/);

    assert.deepEqual([readFileSync(join(ws, ".factory", "run.json")), readFileSync(join(ws, ".factory", "events.jsonl"))], before);
    assert.deepEqual(readFileSync(join(store, "questions.jsonl")), decisions);
  });

  it("starts the unfinished stage over from each repo's own head, which differ between repos", () => {
    const { workspace: ws, began } = workspace();
    assert.notEqual(began.api, began.web);
    resumeRun({ workspace: ws });
    assert.equal(git({ cwd: join(ws, "api"), args: ["rev-parse", "HEAD"] }), began.api);
    assert.equal(git({ cwd: join(ws, "web"), args: ["rev-parse", "HEAD"] }), began.web);
  });
});

describe("questionText", () => {
  const question = {
    question: "Should the seller confirmation email be reviewed under the lead-capture rule, or as its own rule?",
    body: `${"The sell form sends the visitor's details to the CRM, then emails a confirmation. ".repeat(3)}\n\n(a) One rule: fold the email files into lead-capture, since the email only follows a lead send and lives in the same action.`,
    checked: ["src/app/api/actions.ts"],
    default: "One rule.",
    blocking: true,
  };

  it("keeps every line within 100 columns", () => {
    for (const line of questionText(question).split("\n")) assert.ok(line.length <= 100, line);
  });

  it("hangs an option's wrapped lines under its text", () => {
    const lines = questionText(question).split("\n");
    const option = lines.findIndex((l) => l.startsWith("   (a) "));
    assert.match(lines[option + 1], /^ {7}\S/);
  });

  it("separates the question, its context, what was checked and the default with blank lines", () => {
    assert.match(questionText(question), /rule\?\n\n {3}The sell form[\s\S]*\n\n {3}Checked:\n {3}- src\/app\/api\/actions\.ts\n\n {3}If you just press enter:\n {5}One rule\.$/);
  });
});
