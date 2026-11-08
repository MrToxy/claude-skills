// The real eval: runs the factory on each case and scores one line per "done" item in PLAN.md.
// Usage: tsx evals/run.ts [case] [--ask] [--result <result.json>]
// --ask: no --yes; blocking questions wait for you on the progress page (the run's stdin is not a terminal).
// --result: score a run that already finished (its result.json in the outbox) instead of starting one.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Classification } from "../src/classify.ts";
import {
  type Case,
  checkout,
  type Expected,
  EVALS_DIR,
  FACTORY_DIR,
  git,
  loadCases,
  printTable,
  readExpected,
  runHiddenTests,
  type Score,
  scoreClassification,
  sh,
} from "./lib.ts";

const FACTORY = join(FACTORY_DIR, "src", "factory.ts");
// Direct, not `pnpm tsx`: pnpm's pre-run install aborts without a TTY.
const TSX = join(FACTORY_DIR, "node_modules", ".bin", "tsx");

// Stages log.jsonl must show for the loop to count as run (fix and pr are conditional).
const REQUIRED_STAGES = ["commands", "conventions", "preflight", "implement", "gates.implement", "simplify", "gates.simplify", "classify", "review", "evidence", "verify-done", "demo", "plan-update"];

// Approvals the factory itself asks under --yes; they are not questions about the phase.
const FACTORY_PROMPTS = [/^Add gate recipes/, /^Apply plan update/, /^Approve the design note/];

type FactoryResult = { outcome: string; branch: string; demo?: { command: string }; reason?: string };
// The run happened in a VM: its state is in the outbox (`state`), its branch fetched into the checkout (`dir`).
type Ran = { result: FactoryResult; state: string; dir: string };
type LogLine = { stage: string; ok: boolean; round?: number };
type Question = { question: string; blocking: boolean };

const ASK = process.argv.includes("--ask");
const RESULT = process.argv.includes("--result") ? (process.argv[process.argv.indexOf("--result") + 1] ?? "") : "";

const main = () => {
  if (!existsSync(FACTORY)) {
    console.error(`factory not found at ${FACTORY}; land src/factory.ts before running evals`);
    process.exit(2);
  }

  const outDir = join(EVALS_DIR, "results", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(outDir, { recursive: true });
  const runs = loadCases(process.argv.slice(2).find((arg) => !arg.startsWith("--") && arg !== RESULT)).map((c) => {
    const scores = evalCase({ c, outDir });
    writeFileSync(join(outDir, `${c.id}.json`), `${JSON.stringify({ case: c.id, scores }, null, 2)}\n`);
    return { c, scores };
  });

  printTable([
    ["case", "item", "ok", "detail"],
    ...runs.flatMap(({ c, scores }) => scores.map((s) => [c.id, s.item, s.ok ? "ok" : "FAIL", s.detail])),
  ]);
  console.log(`\nresults: ${outDir}`);
  process.exit(runs.every(({ scores }) => scores.every((s) => s.ok)) ? 0 : 1);
};

const evalCase = ({ c, outDir }: { c: Case; outDir: string }): Score[] => {
  console.error(`running factory on ${c.id}…`);
  const ran = runFactory({ c, outDir });

  if ("error" in ran) {
    return [{ item: "factory", ok: false, detail: ran.error }];
  }

  const { result, state, dir } = ran;
  const expected = readExpected(c);
  git({ args: ["checkout", "--quiet", "--detach", result.branch], cwd: dir });

  return [
    scoreHiddenTests({ c, worktree: dir, outDir }),
    scoreLoop(readJsonl<LogLine>(join(state, "log.jsonl"))),
    { item: "demo", ok: Boolean(result.demo?.command), detail: result.demo?.command ?? "no demo command" },
    ...scoreAttention({ state, expected }),
    scoreBlockingQuestion({ questions: readJsonl<Question>(join(decisionStore({ state, dir }), "questions.jsonl")), expected }),
  ];
};

// The factory reads .review-rules.yml from its own worktree, which it cuts from --base, so the
// rules are committed on top of `ref` in the scratch checkout and that commit is the base.
const runFactory = ({ c, outDir }: { c: Case; outDir: string }): Ran | { error: string } => {
  const dir = checkout({ c, sha: c.ref });
  copyFileSync(join(c.dir, "review-rules.yml"), join(dir, ".review-rules.yml"));
  git({ args: ["add", ".review-rules.yml"], cwd: dir });
  git({
    args: ["-c", "user.name=factory-evals", "-c", "user.email=factory-evals@localhost", "commit", "--quiet", "--no-verify", "-m", "evals: review rules"],
    cwd: dir,
  });
  const base = git({ args: ["rev-parse", "HEAD"], cwd: dir }).trim();
  // --no-pr already skips the push; a dead push URL makes it impossible for an eval to reach the real repo.
  git({ args: ["remote", "set-url", "--push", "origin", "no-push://evals"], cwd: dir });
  const log = join(outDir, `${c.id}-factory.log`);
  const args = [join(c.dir, "input.md"), c.phase, "--base", base, "--repo", dir, ...(ASK ? [] : ["--yes"]), "--no-pr"];
  if (!RESULT) sh({ command: [TSX, FACTORY, ...args].map(shellArg).join(" "), cwd: FACTORY_DIR, log });

  // The last one: the launcher's, on the host (the VM prints its own path first).
  const resultPath = RESULT || [...readFileSync(log, "utf8").matchAll(/^FACTORY_RESULT (.+)$/gm)].at(-1)?.[1];

  if (!resultPath || !existsSync(resultPath)) {
    return { error: `no FACTORY_RESULT line; see ${log}` };
  }

  return { result: JSON.parse(readFileSync(resultPath, "utf8")) as FactoryResult, state: dirname(resultPath), dir };
};

const shellArg = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const scoreHiddenTests = ({ c, worktree, outDir }: { c: Case; worktree: string; outDir: string }): Score => {
  const { step, code } = runHiddenTests({ c, dir: worktree, log: join(outDir, `${c.id}-hidden`) });

  return { item: "hidden tests", ok: step === "test" && code === 0, detail: `${step} exit ${code}` };
};

const scoreLoop = (log: LogLine[]): Score => {
  const missing = REQUIRED_STAGES.filter((stage) => !log.some((line) => line.stage === stage));
  const lastGates = log.findLast((line) => line.stage.startsWith("gates."));
  const failed = log.filter((line) => !line.ok).map((line) => line.stage);

  return {
    item: "loop",
    ok: missing.length === 0 && lastGates?.ok === true,
    detail: `missing [${missing.join(", ")}] last gates ${lastGates?.ok ? "green" : "red"} failed [${failed.join(", ")}]`,
  };
};

const scoreAttention = ({ state, expected }: { state: string; expected: Expected }): Score[] => {
  const file = join(state, "classify.json");

  if (!existsSync(file)) {
    return [{ item: "attention", ok: false, detail: "no classify.json" }];
  }

  return scoreClassification({ actual: JSON.parse(readFileSync(file, "utf8")) as Classification, expected });
};

const scoreBlockingQuestion = ({ questions, expected }: { questions: Question[]; expected: Expected }): Score => {
  const asked = questions.filter((q) => q.blocking && !FACTORY_PROMPTS.some((prompt) => prompt.test(q.question)));

  return {
    item: "blocking question",
    ok: asked.length > 0 === expected.blockingQuestion,
    detail: `${asked.length} asked, expected ${expected.blockingQuestion ? "≥1" : "none"}${asked[0] ? `: ${asked[0].question.slice(0, 80)}` : ""}`,
  };
};

// Questions live in the plan's store since decisions are shared across phases; run.json points at it, by its path in
// the VM: the store itself is the checkout's .factory/plans/, mounted there.
const decisionStore = ({ state, dir }: { state: string; dir: string }): string => {
  const store = (JSON.parse(readFileSync(join(state, "run.json"), "utf8")) as { store?: string }).store;
  const inPlans = store?.split("/.factory/plans/")[1];
  return inPlans ? join(dir, ".factory", "plans", inPlans) : state;
};

const readJsonl = <T>(path: string): T[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T)
    : [];

main();
