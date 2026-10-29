import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { loadAgents, runAgent, type Agents } from "./agents.ts";
import { classify, DIFF_ARGS, type Classification, type Rule } from "./classify.ts";
import { buildDemo, openPr, proposePlanUpdate, type Demo } from "./deliver.ts";
import { gatesUntilGreen, prepareGates, type Gates } from "./gates.ts";
import { extractPhase, phaseText, preflight } from "./phase.ts";
import { fix, reviewRound, type Review } from "./review.ts";
import { idle } from "./ledger.ts";
import { commitAll, git } from "./shell.ts";
import { answer, createRun, decisionsText, readPhase, runTools, stage, writeJson, type Run } from "./state.ts";

type Result = {
  outcome: "pr" | "no-pr" | "replan" | "failed";
  worktree: string;
  branch: string;
  start?: string;
  head?: string;
  risk?: Classification["risk"];
  demo?: Pick<Demo, "command" | "starts">;
  prUrl?: string;
  gates?: Pick<Gates, "required" | "baselineRed">;
  reason?: string;
};

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string", default: "main" },
      repo: { type: "string", default: process.cwd() },
      agent: { type: "string", multiple: true, default: [] },
      "max-rounds": { type: "string", default: "3" },
      yes: { type: "boolean", default: false },
      "no-pr": { type: "boolean", default: false },
    },
  });
  const [input, phaseArg = ""] = positionals;
  const maxRounds = Number(values["max-rounds"]);
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error(`--max-rounds must be a whole number ≥ 1, got ${values["max-rounds"]}`);
  if (!input) throw new Error("usage: factory <plan-file | prompt> [phase] [--base main] [--repo .] [--agent stage=model:effort] [--yes] [--no-pr]");
  const repo = git({ args: ["rev-parse", "--show-toplevel"], cwd: resolve(values.repo) });
  const agents = loadAgents({ file: join(HERE, "agents.yml"), overrides: values.agent });
  const inputPath = existsSync(input) ? resolve(input) : input;

  const { phase, drafted } = await extractPhase({ input: inputPath, phaseArg, agents, cwd: repo });
  const slug = `${phase.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}-${stamp()}`;
  const branch = `factory/${slug}`;
  const worktree = join(dirname(repo), `${basename(repo)}.worktrees`, slug);
  git({ args: ["worktree", "add", "-b", branch, worktree, values.base], cwd: repo });
  ignoreFactoryDir(worktree);

  const run = createRun({ worktree, yes: values.yes });
  // Drafted criteria are a change to the plan, so they go through me; my answer replaces them ("a | b | c").
  if (drafted) {
    const proposed = phase.acceptance.join(" | ");
    const { answer: approved } = await answer({ run, question: { question: "The plan has no acceptance criteria for this phase. Use these drafted ones? (enter = yes, or type your own, separated by |)", checked: [inputPath.slice(0, 200)], default: proposed, blocking: true } });
    if (approved !== proposed) phase.acceptance = approved.split("|").map((a) => a.trim()).filter(Boolean);
  }
  writeJson({ run, name: "phase.json", value: phase });

  const result: Result = { outcome: "failed", worktree, branch };
  try {
    Object.assign(result, await runPhase({ run, agents, input: inputPath, base: values.base, branch, maxRounds, noPr: values["no-pr"], result }));
  } catch (error) {
    result.reason = error instanceof Error ? error.message : String(error);
    idle();
    console.error(`\n✗ ${result.reason}`);
  } finally {
    result.head = git({ args: ["rev-parse", "HEAD"], cwd: worktree });
    writeJson({ run, name: "result.json", value: result });
    idle();
    console.log(`\nworktree: ${worktree}\nbranch:   ${branch}\noutcome:  ${result.outcome}${result.prUrl ? `\npr:       ${result.prUrl}` : ""}${result.reason && result.outcome !== "failed" ? `\nleft:     ${result.reason}` : ""}`);
    console.log(`FACTORY_RESULT ${join(run.dir, "result.json")}`);
  }
  process.exitCode = result.outcome === "failed" ? 1 : 0;
}

// The handoff's flow, after the phase is extracted and the worktree exists. `result` is filled as it goes.
async function runPhase({ run, agents, input, base, branch, maxRounds, noPr, result }: {
  run: Run; agents: Agents; input: string; base: string; branch: string; maxRounds: number; noPr: boolean; result: Result;
}): Promise<Partial<Result>> {
  const gates = await stage({ run, name: "gates:prepare", fn: () => prepareGates({ run, agents }) });
  result.gates = { required: gates.required, baselineRed: gates.baselineRed };
  await stage({ run, name: "preflight", fn: () => preflight({ run, phase: readPhase(run), agents }) });

  const start = git({ args: ["rev-parse", "HEAD"], cwd: run.worktree });
  result.start = start;
  await stage({ run, name: "implement", fn: () => implement({ run, agents, gates }) });
  if (run.replan) {
    writeFileSync(join(run.dir, "replan.md"), `# Replan\n\n## Found\n${run.replan.found}\n\n## Why the phase no longer holds\n${run.replan.why}\n`);
    return { outcome: "replan", reason: run.replan.why };
  }
  await stage({ run, name: "gates", fn: () => gatesUntilGreen({ run, gates, agents }) });
  await stage({ run, name: "simplify", fn: () => simplify({ run, agents, start }) });
  await stage({ run, name: "gates", fn: () => gatesUntilGreen({ run, gates, agents }) });

  const classification = await stage({
    run,
    name: "classify",
    fn: () => classify({ diff: git({ args: [...DIFF_ARGS, start, "HEAD"], cwd: run.worktree }), rules: loadRules({ worktree: run.worktree, rev: start }), cwd: run.worktree, agents }),
  });
  writeJson({ run, name: "classify.json", value: classification });
  result.risk = classification.risk;

  let from = start;
  let review: Review = { toFix: [], dropped: [], unmet: [] };
  for (let round = 1; round <= maxRounds; round++) {
    review = await stage({ run, name: "review", round, fn: () => reviewRound({ run, agents, risk: classification.risk, from, start }) });
    writeJson({ run, name: `review-${round}.json`, value: review });
    if (!review.toFix.length && !review.unmet.length) break;
    if (round === maxRounds) break; // cap reached: what is left goes to the PR as unresolved
    from = git({ args: ["rev-parse", "HEAD"], cwd: run.worktree });
    await stage({ run, name: "fix", round, fn: () => fix({ run, agents, review }) });
    commitAll({ cwd: run.worktree, message: `fix: review round ${round}` });
    await stage({ run, name: "gates", round, fn: () => gatesUntilGreen({ run, gates, agents }) });
  }

  const demo = await stage({ run, name: "demo", fn: () => buildDemo({ run, agents, start }) });
  writeJson({ run, name: "demo.json", value: demo });
  result.demo = { command: demo.command, starts: demo.starts };

  const prUrl = noPr ? undefined : await stage({ run, name: "pr", fn: () => openPr({ run, agents, base, branch, classification, review, demo }) });
  // Cap reached with work left: the PR lists it, but a --no-pr run would end looking clean.
  const reason = review.toFix.length || review.unmet.length ? `${review.toFix.length} finding(s) and ${review.unmet.length} unmet criteria left after ${maxRounds} review rounds: ${join(run.dir, `review-${maxRounds}.json`)}` : undefined;
  Object.assign(result, { outcome: prUrl ? "pr" : "no-pr", prUrl, reason }); // the PR exists even if the plan update fails
  await stage({ run, name: "plan-update", fn: () => proposePlanUpdate({ run, agents, input }) });
  return { outcome: prUrl ? "pr" : "no-pr", prUrl, reason };
}

async function implement({ run, agents, gates }: { run: Run; agents: Agents; gates: Gates }): Promise<void> {
  const { text } = await runAgent({
    spec: agents.implement[0],
    label: "implement",
    cwd: run.worktree,
    access: "write",
    mcpServers: runTools(run),
    prompt: `Implement this phase in this repository.

${phaseText(readPhase(run))}

Decisions already made (follow them):
${decisionsText(run)}

How to work:
- Follow the repo's CLAUDE.md/AGENTS.md, .claude/conventions.md (avoid list) and CONTEXT.md (domain terms) when present, and the patterns of the code next to yours.
- Each acceptance criterion gets at least one test that fails without your change.
- Unsure about something the plan, code, ADRs and docs do not settle → the ask tool. Say what you checked and the default you'd pick; blocking only when the answer changes behavior, scope, data or acceptance criteria, or your default departs from the plan. Never ask what the code answers.
- Every question goes through the ask tool, never as text at the end of your turn: nobody reads that text, and ending your turn ends the phase. An answer that asks for more (an explanation, a comparison, a second opinion) → do it, then ask again with the ask tool, the result in the question.
- A criterion is wrong or incomplete → propose_acceptance. What you learned invalidates the phase → replan, then stop.
- Before finishing, run the gates and make them pass: ${gates.required.map((g) => `\`just --justfile '${gates.justfile}' --working-directory . ${g}\``).join(", ")}.
- Do not commit; the script commits.`,
  });
  // An agent that ends its turn with a question in prose changes nothing; the review would then see an empty diff.
  if (!commitAll({ cwd: run.worktree, message: `feat: ${readPhase(run).title}` }) && !run.replan)
    throw new Error(`implement ended without changing any code. Its last words:\n${text.slice(-1500)}`);
}

async function simplify({ run, agents, start }: { run: Run; agents: Agents; start: string }): Promise<void> {
  await runAgent({
    spec: agents.simplify[0],
    label: "simplify",
    cwd: run.worktree,
    access: "write",
    skills: ["simplify"],
    prompt: `/simplify the changes since ${start} (\`git diff ${start} HEAD\`). Keep behavior identical. Never delete or weaken a test. Do not commit.`,
  });
  commitAll({ cwd: run.worktree, message: "refactor: simplify" });
}

// Rules as of the phase's start: the branch under review can't loosen its own classification.
function loadRules({ worktree, rev }: { worktree: string; rev: string }): Rule[] {
  try {
    return (parseYaml(git({ args: ["show", `${rev}:.review-rules.yml`], cwd: worktree })) as Rule[] | null) ?? [];
  } catch {
    return [];
  }
}

// .factory/ is run state, never part of the branch.
function ignoreFactoryDir(worktree: string): void {
  const exclude = resolve(worktree, git({ args: ["rev-parse", "--git-path", "info/exclude"], cwd: worktree }));
  if (!existsSync(exclude) || !readFileSync(exclude, "utf8").includes("/.factory/")) appendFileSync(exclude, "\n/.factory/\n");
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
}

await main();
