import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import type { Agents, Stage } from "./agents.ts";
import {
  Classification, Commands, Conventions, Demo, Evidence, Fixed, GatesRun, Implemented, LocalStack, PlanUpdate, Pr, Preflight, Review, ReviewRules, Simplified,
  Contract, type Classification as Risk, type Commands as ProjectCommands, type Review as ReviewResult, type ReviewRules as ReviewRulesRun, type Unmet,
} from "./artifacts.ts";
import { classify, workspaceRules } from "./classify.ts";
import { interviewRules, loadRules } from "./rules.ts";
import { buildConventions, conventionsHome, freezeConventions } from "./conventions.ts";
import { buildDemo, captureEvidence, openPrs, proposePlanUpdate } from "./deliver.ts";
import { gatesUntilGreen, hasRecipe, prepareGates } from "./gates.ts";
import { prepareHarness, unrecorded, withHarness } from "./harness.ts";
import { implementPhase, simplifyChange } from "./implement.ts";
import { preflight } from "./phase.ts";
import { fixFindings, reviewRound, verifyDone, writeContract } from "./review.ts";
import { changed, commitAll, diff, git, heads, isTest, type Heads } from "./shell.ts";
import { line } from "./ledger.ts";
import { answer, readDecisions, readDesign, stage, type Checked, type Run } from "./state.ts";

// The factory's flow: one phase of a plan, from a fresh workspace (one worktree per run repo) to a PR per changed
// repo. Each call below is one stage; commands, review-rules and conventions run once per repo, in --repo order.
// A stage leaves an artifact, .factory/<stage>[-<round>].json (shapes in artifacts.ts); the lines after
// it read that artifact, and a resumed run skips every stage whose artifact is already there.
// Each stage's `checks` are what the code verifies about its output before trusting it.

type Ctx = { run: Run; agents: Agents };
export type Outcome = { outcome: "pr" | "no-pr" | "replan" | "failed"; prUrls?: string[]; reason?: string };

// The stages in the order the flow runs them, the agents (agents/*.md) each one runs, and the artifact
// it leaves; the progress page draws from this. review, fix and gates.fix repeat once per round.
export const STAGES: { stage: string; agents: Stage[]; artifact: string }[] = [
  { stage: "commands", agents: ["bootstrap"], artifact: "commands.json" },
  { stage: "review-rules", agents: ["review-rules"], artifact: "review-rules.json" },
  { stage: "conventions", agents: ["conventions-build"], artifact: "conventions.json" },
  { stage: "preflight", agents: ["preflight"], artifact: "preflight.json" },
  { stage: "contract", agents: ["contract"], artifact: "contract.json" },
  { stage: "local-stack", agents: ["local-stack"], artifact: "local-stack.json" },
  { stage: "implement", agents: ["implement"], artifact: "implement.json" },
  { stage: "gates.implement", agents: ["fix-gate"], artifact: "gates.implement.json" },
  { stage: "simplify", agents: ["simplify-net", "simplify"], artifact: "simplify.json" },
  { stage: "gates.simplify", agents: ["fix-gate"], artifact: "gates.simplify.json" },
  { stage: "classify", agents: ["classify"], artifact: "classify.json" },
  { stage: "review", agents: ["review", "prove", "confirm", "tiebreak", "conventions", "verify"], artifact: "review-<round>.json" },
  { stage: "fix", agents: ["fix", "tiebreak"], artifact: "fix-<round>.json" },
  { stage: "gates.fix", agents: ["fix-gate"], artifact: "gates.fix-<round>.json" },
  { stage: "evidence", agents: ["evidence"], artifact: "evidence-<round>.json" },
  { stage: "verify-done", agents: ["verify", "look"], artifact: "verify-done-<round>.json" },
  { stage: "demo", agents: ["demo"], artifact: "demo.json" },
  { stage: "pr", agents: ["pr"], artifact: "pr.json" },
  { stage: "plan-update", agents: ["plan"], artifact: "plan-update.json" },
];

/**
 * verify-done judged the final code, so its verdict replaces the last review's on the criteria.
 * the PR stands
 */
export async function buildPhase(c: Ctx): Promise<Outcome> {
  const commands = await determineProjectCommands(c);
  const rules = await reviewRules(c);
  await conventions(c);
  await preparePhase(c);
  await contract(c);
  await localStack(c);
  const { start, replan } = await implement({ ...c, commands });
  if (replan) return stopForReplan({ run: c.run, replan });
  await gates({ ...c, commands, after: "implement" });
  await simplify({ ...c, start });
  await gates({ ...c, commands, after: "simplify" });
  const classification = await classifyRisk({ ...c, start, rules });
  const reviewed = await reviewUntilClean({ ...c, commands, risk: classification.risk, start });
  const { done, evidence, fixReview } = await finalCheck({ ...c, commands, risk: classification.risk, start, round: reviewed.round });
  const review = {
    ...reviewed.review,
    toFix: [...reviewed.review.toFix, ...(fixReview?.toFix ?? [])],
    dropped: [...reviewed.review.dropped, ...(fixReview?.dropped ?? [])],
    unmet: done.unmet,
  };
  const demoRun = await demo({ ...c, start });
  const pr = c.run.noPr ? null : await pullRequest({ ...c, start, classification, review, demo: demoRun, evidence });
  const outcome: Outcome = { outcome: pr ? "pr" : "no-pr", prUrls: pr?.prs.map((p) => p.url), reason: leftover({ run: c.run, review, round: reviewed.round }) };
  try {
    await updatePlan(c);
  } catch (error) {
    return { ...outcome, reason: `plan update failed: ${error instanceof Error ? error.message : error}` };
  }
  return outcome;
}

// Per repo, the justfile recipes every gate runs: the repo's own, or drafted and approved. → commands.json
function determineProjectCommands({ run, agents }: Ctx): Promise<ProjectCommands> {
  return stage({
    run, name: "commands", schema: Commands,
    fn: async () => {
      const commands: ProjectCommands = {};
      for (const repo of run.repos) commands[repo.name] = await prepareGates({ run, agents, repo });
      return commands;
    },
    checks: (commands) => run.repos.flatMap(({ name }) => [
      { check: `${name}: justfile exists`, ok: existsSync(commands[name]?.justfile ?? ""), note: commands[name]?.justfile ?? "no entry" },
      ...(commands[name]?.required ?? []).map((recipe) => ({ check: `${name}: recipe ${recipe}`, ok: hasRecipe({ cwd: join(run.workspace, name), justfile: commands[name].justfile, recipe }), note: "just --show" })),
    ]),
  });
}

// Each repo's review rules, read once here from base or the main checkout so nothing the phase does can loosen them;
// the first run on a repo interviews me for them. → review-rules.json, <repo>/.claude/review-rules.yml + REVIEW.md
function reviewRules({ run, agents }: Ctx): Promise<ReviewRulesRun> {
  return stage({
    run, name: "review-rules", schema: ReviewRules,
    fn: async () => {
      const rules: ReviewRulesRun = {};
      for (const repo of run.repos) {
        const onFile = loadRules({ repo: repo.host, base: repo.base });
        rules[repo.name] = onFile ? { source: "file", rules: onFile } : { source: "interview", rules: await interviewRules({ run, agents, repo }) };
      }
      return rules;
    },
  });
}

// Per repo, the factory's own convention rules, rebuilt when their inputs changed, frozen for this run with a
// baseline of what base already breaks. HEAD is still base here. → conventions.json, .factory/conventions/<name>/
function conventions({ run, agents }: Ctx): Promise<Conventions> {
  return stage({
    run, name: "conventions", schema: Conventions,
    fn: async () => {
      const all: Conventions = {};
      for (const repo of run.repos) {
        const cwd = join(run.workspace, repo.name);
        const items = await buildConventions({
          cwd, base: repo.base, agents,
          review: run.yes ? undefined : async (question) => (await answer({ run, question })).answer,
        });
        const frozen = freezeConventions({ cwd, items, dir: join(run.dir, "conventions", repo.name) });
        all[repo.name] = {
          home: conventionsHome({ cwd }),
          ...frozen,
          pending: items.filter((i) => i.status === "pending").map((i) => i.id),
          dropped: items.filter((i) => i.status === "dropped").map((i) => `${i.id}: ${i.reason}`),
        };
      }
      return all;
    },
    checks: () => run.repos.map(({ name }) => {
      const dir = join(run.dir, "conventions", name);
      return { check: `${name}: rules frozen`, ok: existsSync(join(dir, "baseline.json")), note: dir };
    }),
  });
}

// Answers what the code answers, asks me the rest, then the design note I approve. → preflight.json, entries in the decisions store
/**
 * A screenshot or video criterion is proven by its walkthrough and the look agent; a test is optional there.
 */
function preparePhase({ run, agents }: Ctx): Promise<Preflight> {
  return stage({
    run, name: "preflight", schema: Preflight,
    fn: () => preflight({ run, agents }),
    checks: ({ answered, asked, design }) => {
      const logged = readDecisions(run).filter((d) => d.phase === run.slug).length;
      const untested = design.acceptance.filter((a) => !a.tests.length && a.evidence.kind !== "screenshot" && a.evidence.kind !== "video").map((a) => a.criterion);
      return [
        { check: "every question recorded", ok: logged >= answered + asked, note: `${logged} logged, ${answered} answered + ${asked} asked` },
        { check: "every criterion without a screenshot or video has a test", ok: untested.length === 0, note: untested.join("; ") || `${design.acceptance.length} criteria` },
      ];
    },
  });
}

// The verifier's contract: per criterion, the evidence verify-done will require, set before any code. → contract.json
function contract({ run, agents }: Ctx): Promise<Contract> {
  return stage({
    run, name: "contract", schema: Contract,
    fn: () => writeContract({ run, agents }),
    checks: ({ clauses, open }) => {
      const empty = clauses.filter((c) => !c.requires.length).map((c) => c.criterion);
      return [
        { check: "every criterion has required evidence", ok: empty.length === 0, note: empty.join("; ") || `${clauses.length} criteria` },
        { check: "no clause left ambiguous", ok: !open.length, note: open.join("; ") || "none" },
      ];
    },
  });
}

// What the phase needs running, checked against the repo's harness and built where missing, then proven by the
// script: NOT READY stops the run before any code is written. → local-stack.json
function localStack({ run, agents }: Ctx): Promise<LocalStack> {
  return stage({
    run, name: "local-stack", schema: LocalStack,
    fn: () => prepareHarness({ run, agents }),
    checks: ({ harness, needs, recipes, proof, changed }) => {
      const gaps = needs.filter((n) => n.status === "gap");
      const missing = unrecorded({ needs, recipes, changed });
      return [
        { check: "no gap left", ok: gaps.length === 0, note: gaps.map((g) => `${g.need}: ${g.feature}`).join("; ") || `${needs.length} need(s)` },
        { check: "every built need has its recipe or a reason", ok: missing.length === 0, note: missing.join("; ") || recipes.map((r) => r.recipe ?? `none (${r.why})`).join(", ") || "nothing built" },
        ...(harness
          ? [{ check: "harness READY", ok: proof?.code === 0, note: `${proof?.verdict}${proof?.red.length ? `; ${proof.red.join("; ")}` : ""}; report ${proof?.report}` }]
          : []),
      ];
    },
  });
}

// The implementing agent; the script commits its work. → implement.json
function implement({ run, agents, commands }: Ctx & { commands: ProjectCommands }): Promise<Implemented> {
  return stage({
    run, name: "implement", schema: Implemented,
    fn: () => implementPhase({ run, agents, commands }),
    checks: ({ start, head: end, replan }) => {
      if (replan) return [{ check: "replan has a reason", ok: Boolean(replan.why.trim()), note: replan.why.slice(0, 120) }];
      const files = changed({ run, from: start, to: end });
      const tests = files.filter(isTest);
      return [
        { check: "code changed", ok: files.length > 0, note: `${files.length} file(s)` },
        { check: "tests changed", ok: tests.length > 0, note: tests.slice(0, 5).join(", ") || "no test file in the diff" },
      ];
    },
  });
}

// Required checks green, a fix agent per red one (max 3). → gates.<after>[-<round>].json
function gates({ run, agents, commands, after, round }: Ctx & { commands: ProjectCommands; after: "implement" | "simplify" | "fix"; round?: number }) {
  return stage({
    run, name: `gates.${after}`, round, schema: GatesRun,
    fn: () => gatesUntilGreen({ run, gates: commands, agents }),
  });
}

// Planned simplifications, each pinned by a test first; anything the checks undo is listed. → simplify.json
function simplify({ run, agents, start }: Ctx & { start: Heads }): Promise<Simplified> {
  return stage({
    run, name: "simplify", schema: Simplified,
    fn: async () => {
      const before = heads({ run });
      const undone = await simplifyChange({ run, agents, start });
      commitAll({ run, message: "refactor: simplify" });
      return { before, after: heads({ run }), undone };
    },
    checks: ({ before, after }) => {
      const deleted = changed({ run, from: before, to: after, args: ["--diff-filter=D"] }).filter(isTest);
      return [{ check: "no test deleted", ok: deleted.length === 0, note: deleted.join(", ") || "none" }];
    },
  });
}

// Code rules, then Claude and Codex; union, never downgraded. Rules as read before implement, each repo's prefixed
// with its name like the workspace diff. → classify.json
function classifyRisk({ run, agents, start, rules }: Ctx & { start: Heads; rules: ReviewRulesRun }): Promise<Risk> {
  return stage({
    run, name: "classify", schema: Classification,
    fn: () => classify({
      diff: diff({ run, from: start }),
      rules: workspaceRules({ rules: Object.fromEntries(Object.entries(rules).map(([name, r]) => [name, r.rules])) }),
      cwd: run.workspace, agents,
    }),
    checks: ({ flags, reviewMap }) => {
      const mapped = new Set(reviewMap.map((e) => e.file));
      const unmapped = flags.filter((f) => !mapped.has(f.file));
      return [{ check: "every flag in the review map", ok: unmapped.length === 0, note: unmapped.map((f) => f.file).join(", ") || `${flags.length} flag(s)` }];
    },
  });
}

// Review → fix → gates, then the next round reviews what the fix (and its gate fixes) changed outside tests. Every
// round's findings get a fix, the last round's too; only that last fix goes unreviewed, and verify-done still reads
// the criteria on the final code. What is left goes to the PR as unresolved: every proven finding whose proof a fix
// left red, and every round's drops (untestable ones: known gaps).
async function reviewUntilClean({ run, agents, commands, risk, start }: Ctx & { commands: ProjectCommands; risk: Risk["risk"]; start: Heads }): Promise<{ review: ReviewResult; round: number }> {
  let from = start;
  const open: ReviewResult["toFix"] = [];
  const dropped: ReviewResult["dropped"] = [];
  for (let round = 1; ; round++) {
    const found = await review({ run, agents, commands, risk, from, start, round });
    dropped.push(...found.dropped);
    if (!found.toFix.length && !found.unmet.length) return { review: { ...found, toFix: open, dropped }, round };
    const fixed = await fix({ run, agents, review: found, from, round });
    open.push(...fixed.unresolved);
    await gates({ run, agents, commands, after: "fix", round });
    const code = codeChanged({ run, from: fixed.before });
    if (!code.length) {
      line(`  review: the fix changed only tests; no round ${round + 1}`);
      return { review: { ...found, toFix: open, dropped }, round };
    }
    if (round === run.maxRounds) {
      line(`  review: round cap ${run.maxRounds} reached; the last fix (${code.slice(0, 3).join(", ")}) is not reviewed`);
      return { review: { ...found, toFix: open, dropped }, round };
    }
    line(`  review: the fix changed ${code.length} file(s) (${code.slice(0, 3).join(", ")}); round ${round + 1} reviews it`);
    from = fixed.before;
  }
}

// Non-test files changed since `from`: what a fix did that a review has not seen.
function codeChanged({ run, from }: { run: Run; from: Heads }): string[] {
  return changed({ run, from }).filter((f) => !isTest(f));
}

// Reviewers and conventions on the delta since `from` (round 1: the whole phase), verifier on the criteria in round 1 only. → review-<round>.json
function review({ run, agents, commands, risk, from, start, round }: Ctx & { commands: ProjectCommands; risk: Risk["risk"]; from: Heads; start: Heads; round: number }): Promise<ReviewResult> {
  return stage({
    run, name: "review", round, schema: Review,
    fn: () => reviewRound({ run, agents, commands, risk, from, start }),
    checks: ({ toFix }) => {
      const missing = toFix.filter((f) => !existsSync(join(run.workspace, f.file)));
      return [{ check: "findings point at real files", ok: missing.length === 0, note: missing.map((f) => f.file).join(", ") || `${toFix.length} finding(s)` }];
    },
  });
}

// One fix agent for everything the round surfaced; findings that would undo a decision go to tiebreak. → fix-<round>.json
/**
 * Unmet criteria alone may need no code change (a walkthrough step that was wrong): the next evidence run retries.
 */
function fix({ run, agents, review: found, from, round }: Ctx & { review: ReviewResult; from: Heads; round: number }): Promise<Fixed> {
  return stage({
    run, name: "fix", round, schema: Fixed,
    fn: async () => {
      const before = heads({ run });
      const { dropped, unresolved } = await fixFindings({ run, agents, review: found, from });
      commitAll({ run, message: `fix: review round ${round}` });
      return { before, after: heads({ run }), dropped, unresolved };
    },
    checks: ({ before, after, dropped, unresolved }) => {
      const files = changed({ run, from: before, to: after });
      return [{ check: "fix changed code", ok: files.length > 0 || dropped > 0 || unresolved.length > 0 || found.toFix.length === 0, note: `${files.length} file(s) changed${dropped ? `, ${dropped} dropped for a recorded decision` : ""}${unresolved.length ? `, proof still red: ${unresolved.map((f) => f.issue_identity).join(", ")}` : ""}` }];
    },
  });
}

// Evidence from the final code, then verify-done with it. Anything unmet or out of scope gets one fix round, a review
// of what that fix changed, and one more look; still unmet goes to the PR, which opens as a draft. The review's
// findings are not fixed: they go to the PR as unresolved, and their proofs leave the workspace.
// → evidence-<n>.json, verify-done-<n>.json
async function finalCheck({ run, agents, commands, risk, start, round }: Ctx & { commands: ProjectCommands; risk: Risk["risk"]; start: Heads; round: number }): Promise<{ done: ReviewResult; evidence: Evidence; fixReview?: ReviewResult }> {
  const first = await check({ run, agents, start, round: 1, unproven: [] });
  if (!first.done.unmet.length) return first;
  const fixed = await fix({ run, agents, review: first.done, from: start, round: round + 1 });
  await gates({ run, agents, commands, after: "fix", round: round + 1 });
  const fixReview = codeChanged({ run, from: fixed.before }).length ? await review({ run, agents, commands, risk, from: fixed.before, start, round: round + 1 }) : undefined;
  for (const f of fixReview?.toFix ?? []) if (f.proof) rmSync(join(run.workspace, f.proof.file), { force: true });
  return { ...(await check({ run, agents, start, round: 2, unproven: first.done.unmet.filter((u) => u.verdict === "not-proven") })), fixReview };
}

// The script's run of the walkthrough, then verify-done. A red step is an unmet criterion, not a failed stage: only a
// walkthrough whose steps all held must have left its main capture.
async function check({ run, agents, start, round, unproven }: Ctx & { start: Heads; round: number; unproven: Unmet[] }): Promise<{ done: ReviewResult; evidence: Evidence }> {
  const evidence = await stage({
    run, name: "evidence", round, schema: Evidence,
    fn: async () => {
      await askUnprovenUi({ run, start });
      return withHarness({ run, fn: (stack) => captureEvidence({ run, agents, start, stack, unproven }) });
    },
    checks: ({ items }) => {
      const held = items.filter((e) => e.steps.length && e.steps.every((s) => s.code === 0));
      const missing = held.filter((e) => !e.file.startsWith(".factory/evidence/") || !existsSync(join(run.workspace, e.file)) || !statSync(join(run.workspace, e.file)).size);
      const expected = readDesign(run).acceptance.length;
      return [
        { check: "one item per criterion", ok: items.length === expected, note: `${items.length} of ${expected}` },
        { check: "every walkthrough that held left its file in .factory/evidence/", ok: missing.length === 0, note: missing.map((e) => e.file).join(", ") || `${held.length} of ${items.length} held` },
        cleanWorktree(run),
      ];
    },
  });
  const done = await stage({ run, name: "verify-done", round, schema: Review, fn: () => verifyDone({ run, agents, start, evidence }) });
  return { done, evidence };
}

// Files a person sees rendered. A test file is not one.
const UI_FILES = ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.astro", "**/*.html", "**/*.css", "**/*.scss"];

// The phase changed UI files, yet no criterion is proven by what a person sees: preflight picked how the phase is
// proven, and the diff says that misses the UI. I decide whether to go on without it; --yes stops.
export async function askUnprovenUi({ run, start }: { run: Run; start: Heads }): Promise<void> {
  const ui = changed({ run, from: start }).filter((f) => !isTest(f) && UI_FILES.some((glob) => matchesGlob(f, glob)));
  const seen = readDesign(run).acceptance.some((a) => a.evidence.kind === "screenshot" || a.evidence.kind === "video");
  if (!ui.length || seen) return;
  const { answer: reply } = await answer({
    run,
    question: {
      question: `This phase changes ${ui.length} UI file(s), but no acceptance criterion is proven by a screenshot or video, so no one checks what a person sees. Go on without it? (yes, or enter to stop)`,
      checked: ui.slice(0, 10),
      default: "stop the run",
      blocking: true,
    },
  });
  if (!/^y(es)?\b/i.test(reply.trim())) throw new Error(`the phase changes UI files (${ui.slice(0, 5).join(", ")}) and no criterion is proven by a screenshot or video; stopped. Resume and answer yes to go on, or replan with a screenshot criterion.`);
}

// One command to try the flow by hand, its files in .factory/demo/. → demo.json
function demo({ run, agents, start }: Ctx & { start: Heads }) {
  return stage({
    run, name: "demo", schema: Demo,
    fn: () => buildDemo({ run, agents, start }),
    checks: (d) => [{ check: "command given", ok: Boolean(d.command.trim()), note: d.command }, cleanWorktree(run)],
  });
}

// Per changed repo: push, open the PR, /visual-pr body, then attention block and sibling PRs on top. → pr.json
// pr.json is written as each PR opens, so the stage counts as done only once it has every changed repo: a run cut
// short in between runs the stage again, and openPrs skips the PRs already there.
function pullRequest({ run, agents, start, classification, review: found, demo: d, evidence }: Ctx & { start: Heads; classification: Risk; review: ReviewResult; demo: Demo; evidence: Evidence }) {
  const expected = run.repos.filter((r) => changed({ run: { workspace: run.workspace, repos: [r] }, from: start }).length).map((r) => r.name);
  return stage({
    run, name: "pr", schema: Pr.refine(({ prs }) => expected.every((name) => prs.some((p) => p.repo === name))),
    fn: () => openPrs({ run, agents, start, classification, review: found, demo: d, evidence }),
    checks: ({ prs }) => prs.map(({ repo, url }) => ({ check: `${repo}: PR url`, ok: /\/pull\/\d+$/.test(url), note: url })),
  });
}

// Edits to the plan's later phases, applied only on my yes. → plan-update.json
function updatePlan({ run, agents }: Ctx) {
  return stage({ run, name: "plan-update", schema: PlanUpdate, fn: () => proposePlanUpdate({ run, agents, input: run.input }) });
}

function stopForReplan({ run, replan }: { run: Run; replan: { found: string; why: string } }): Outcome {
  writeFileSync(join(run.dir, "replan.md"), `# Replan\n\n## Found\n${replan.found}\n\n## Why the phase no longer holds\n${replan.why}\n`);
  return { outcome: "replan", reason: replan.why };
}

// Cap reached with work left: the PR lists it, but a --no-pr run would end looking clean.
function leftover({ run, review: r, round }: { run: Run; review: ReviewResult; round: number }): string | undefined {
  if (!r.toFix.length && !r.unmet.length) return undefined;
  return `${r.toFix.length} finding(s) and ${r.unmet.length} unmet criteria left after ${round} review round(s): ${join(run.dir, `review-${round}.json`)}`;
}

// A tracked file changed and not committed in any repo: an agent touched what it was told to leave alone.
function cleanWorktree(run: Run): Checked {
  const dirty = run.repos.flatMap((r) =>
    git({ args: ["status", "--porcelain", "--untracked-files=no"], cwd: join(run.workspace, r.name) }).split("\n").filter(Boolean).map((l) => `${r.name}: ${l}`));
  return { check: "worktrees clean", ok: !dirty.length, note: dirty.slice(0, 5).join(", ") || "nothing uncommitted" };
}

// What result.json reports, read back from whatever artifacts exist, so a failed run still says how far it got.
export function progress(run: Run): {
  start?: Heads; risk?: Risk["risk"]; demo?: { command: string; starts: boolean }; prUrls?: string[]; gates?: Record<string, { required: string[]; baselineRed: string[] }>;
} {
  const read = (name: string) => {
    const file = join(run.dir, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  };
  const commands = read("commands.json") as ProjectCommands | undefined;
  const demoRun = read("demo.json") as Demo | undefined;
  return {
    start: (read("implement.json") as Implemented | undefined)?.start,
    risk: (read("classify.json") as Risk | undefined)?.risk,
    demo: demoRun && { command: demoRun.command, starts: demoRun.starts },
    prUrls: (read("pr.json") as Pr | undefined)?.prs.map((p) => p.url),
    gates: commands && Object.fromEntries(Object.entries(commands).map(([name, c]) => [name, { required: c.required, baselineRed: c.baselineRed }])),
  };
}
