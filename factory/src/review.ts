import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, normalize } from "node:path";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { runAgent, type Agents, type AgentSpec } from "./agents.ts";
import { finding, type Commands, type Contract, type Evidence, type Finding, type Review, type Unmet } from "./artifacts.ts";
import { semanticRules } from "./conventions.ts";
import { just } from "./gates.ts";
import { limitWrites } from "./guard.ts";
import { line } from "./ledger.ts";
import { phaseText } from "./phase.ts";
import { changed, clearScaffolding, diff as diffOf, discard, git, heads, isProof, isTest, perRepo, sh, since, tail, untracked, type Heads } from "./shell.ts";
import { answer, contractText, decisionsText, designText, readDecisions, readDesign, readPhase, record, runTools, type Conflict, type Recorded, type Run } from "./state.ts";

// One round: reviewers on the delta (`from`), conventions on the whole phase, verifier on the latest criteria.
// A reviewer told to find problems also finds ones that aren't there, and a second model shares that bias, so a
// review finding is fixed only when a new test shows it failing. One no test can show goes on only as must-fix,
// past a second model; below must-fix it is dropped, with why, in review-<n>.json. Convention findings cite a rule: fix.
/**
 * Every review model on every change: independent reviewers, and prove filters what one of them imagines.
 * Later rounds review only the fix; the criteria are judged again by verify-done at the end.
 * No evidence exists yet, so missing proof is expected here: only what shows a criterion broken goes to fix.
 * Confirmers are every review model, even on LOW risk where one reviewed. One no other model confirmed goes to
 * tiebreak; it is dropped only when tiebreak rejects it too.
 */
export async function reviewRound({ run, agents, commands, risk, from, start }: { run: Run; agents: Agents; commands: Commands; risk: "HIGH" | "LOW"; from: Heads; start: Heads }): Promise<Review> {
  const reviewers = agents.review.models;
  const reviewed = { from, head: heads({ run }) };
  const delta = diffOf({ run, from, to: reviewed.head });
  const [reviews, conventions, unmet] = await Promise.all([
    Promise.all(reviewers.map((spec) => review({ run, agents, spec, diff: delta }))),
    checkConventions({ run, agents, start: from }),
    JSON.stringify(from) === JSON.stringify(start) ? verify({ run, agents, start }).then((u) => u.filter((x) => x.verdict === "fail")) : [],
  ]);
  const { agreed, single } = group(reviews);
  const keep = (f: Finding) => f.severity !== "nit" || f.by.length > 1;
  const { proven, untestable, unreproduced } = await prove({ run, agents, commands, findings: [...agreed, ...single].filter(keep) });
  const serious = untestable.filter((f) => f.severity === "must-fix");
  const { confirmed, rejected } = await crossCheck({ run, agents, findings: serious.filter((f) => f.by.length === 1), diff: delta });
  const upheld = await tiebreak({ run, agents, findings: rejected, diff: delta });
  const kept = new Set(upheld.map(key));
  return {
    toFix: [...proven, ...serious.filter((f) => f.by.length > 1), ...confirmed, ...upheld, ...conventions].map(({ dropped: _, ...f }) => f),
    dropped: [
      ...unreproduced,
      ...untestable.filter((f) => f.severity !== "must-fix").map((f) => ({ ...f, dropped: `untestable, ${f.severity}: ${f.dropped}` })),
      ...rejected.filter((f) => !kept.has(key(f))).map(({ rejected: why, ...f }) => ({ ...f, dropped: `untestable, rejected: ${why}` })),
    ],
    unmet,
    raw: reviews.flat(),
    reviewed,
  };
}

const proofs = z.object({
  proofs: z.array(z.object({
    index: z.number(),
    outcome: z.enum(["proof", "untestable", "not-reproduced"]),
    file: z.string().nullable().describe("proof: the new test file, from the workspace root (<repo>/<path>)"),
    command: z.string().nullable().describe("proof: runs only that file, from the workspace root"),
    why: z.string().describe("untestable or not-reproduced: why; proof: what the failure shows"),
  })),
});

const PROOF_TIMEOUT_MS = 5 * 60_000;

// The prove agent writes a test per finding; the script runs each on the reviewed code and believes only the exit
// code: red → proven, the test stays for the fix; green, or no usable test → dropped, the file deleted. Proofs must
// pass typecheck and lint as they are: later agents can't edit them, so one that breaks a gate would stop the run.
// Bash can edit what the hook can't see: product code and existing tests are put back as reviewed.
/**
 * Base and the reviewed code were green, so the proofs broke it: the ones the output names, else all.
 */
async function prove({ run, agents, commands, findings }: { run: Run; agents: Agents; commands: Commands; findings: Finding[] }): Promise<{ proven: Finding[]; untestable: Finding[]; unreproduced: Finding[] }> {
  if (!findings.length) return { proven: [], untestable: [], unreproduced: [] };
  const cwd = run.workspace;
  clearScaffolding({ run, is: isProof });
  const before = new Set(untracked({ run }));
  const { data } = await runAgent({
    role: agents.prove,
    label: "prove",
    cwd,
    schema: proofs,
    hooks: { PreToolUse: [limitWrites({ cwd, allow: ({ path, exists }) => !exists && isProof(path), why: "prove only creates new test files with `prove` in the name" })] },
    vars: {
      design: designText(readDesign(run)),
      decisions: decisionsText({ run }),
      findings: findings.map((f, i) => `[${i}] ${f.file}:${f.line} (${f.severity}) ${f.issue_identity}: ${f.rationale}`).join("\n"),
    },
  });
  discard({ run });
  const created = new Set(untracked({ run }).filter((f) => !before.has(f)));
  const out = { proven: [] as Finding[], untestable: [] as Finding[], unreproduced: [] as Finding[] };
  const keepFiles = new Set<string>();
  findings.forEach((f, i) => {
    const p = data.proofs.find((x) => x.index === i);
    if (!p) return out.untestable.push({ ...f, dropped: "prove returned nothing for it" });
    if (p.outcome === "untestable") return out.untestable.push({ ...f, dropped: p.why });
    if (p.outcome === "not-reproduced") return out.unreproduced.push({ ...f, dropped: `not reproduced: ${p.why}` });
    const file = p.file && normalize(p.file);
    const { command } = p;
    if (!file || !command || !created.has(file) || !isProof(file) || !command.includes(basename(file)))
      return out.unreproduced.push({ ...f, dropped: `not reproduced: no usable test (${file ?? "no file"}: a new prove test file that the command names)` });
    const r = sh({ cmd: command, cwd, timeoutMs: PROOF_TIMEOUT_MS });
    line(`  ${r.timedOut ? "✗ hung" : r.code !== 0 ? "✓ red" : "✗ green"} prove ${f.issue_identity}: ${command}`);
    if (r.code === 0) return out.unreproduced.push({ ...f, dropped: `not reproduced: ${file} passes on the reviewed code` });
    if (r.timedOut) return out.unreproduced.push({ ...f, dropped: `not reproduced: ${file} hung past ${PROOF_TIMEOUT_MS / 60_000} min` });
    keepFiles.add(file);
    out.proven.push({ ...f, proof: { file, command } });
  });
  for (const file of created) if (!keepFiles.has(file)) rmSync(join(cwd, file), { force: true });
  for (const repo of run.repos) for (const check of (["typecheck", "lint"] as const).filter((c) => commands[repo.name].required.includes(c))) {
    if (!out.proven.some((f) => f.proof!.file.startsWith(`${repo.name}/`))) break;
    const r = await just({ cwd: join(cwd, repo.name), justfile: commands[repo.name].justfile, recipe: check });
    if (r.code === 0) continue;
    const named = out.proven.filter((f) => r.out.includes(basename(f.proof!.file)));
    const broken = new Set((named.length ? named : out.proven).map(key));
    for (const f of out.proven.filter((f) => broken.has(key(f)))) {
      rmSync(join(cwd, f.proof!.file), { force: true });
      out.unreproduced.push({ ...f, proof: undefined, dropped: `not reproduced: its test breaks \`just ${check}\` in ${repo.name}` });
    }
    out.proven = out.proven.filter((f) => !broken.has(key(f)));
  }
  return out;
}

const key = (f: Finding) => `${f.file}|${f.line}|${f.issue_identity}`;

async function review({ run, agents, spec, diff }: { run: Run; agents: Agents; spec: AgentSpec; diff: string }): Promise<Finding[]> {
  if (!diff.trim()) return [];
  const { data } = await runAgent({
    role: agents.review,
    spec,
    label: `review:${spec.model}`,
    cwd: run.workspace,
    schema: z.object({ findings: z.array(finding) }),
    vars: { phase: phaseText(readPhase(run)), design: designText(readDesign(run)), decisions: decisionsText({ run }), diff },
  });
  return data.findings.map((f) => ({ ...f, by: [spec.model] }));
}

// Same file, lines within a hunk's reach, same identity or same line → the same issue.
/**
 * its own `by`: the raw finding keeps only its reviewer
 */
function group(reviews: Finding[][]): { agreed: Finding[]; single: Finding[] } {
  const merged: Finding[] = [];
  for (const f of reviews.flat()) {
    const twin = merged.find((m) => m.file === f.file && Math.abs(m.line - f.line) <= 5 && (m.issue_identity === f.issue_identity || m.line === f.line) && !m.by.includes(f.by[0]));
    if (!twin) merged.push({ ...f, by: [...f.by] });
    else {
      twin.by.push(...f.by);
      if (rank(f.severity) > rank(twin.severity)) Object.assign(twin, { severity: f.severity, confidence: f.confidence });
    }
  }
  return { agreed: merged.filter((f) => f.by.length > 1), single: merged.filter((f) => f.by.length === 1) };
}

function rank(severity: Finding["severity"]): number {
  return { nit: 0, "should-fix": 1, "must-fix": 2 }[severity];
}

const verdicts = z.object({ verdicts: z.array(z.object({ index: z.number(), real: z.boolean(), why: z.string() })) });

type Disputed = Finding & { rejected: string };

// A finding only one model raised is fixed only after another model confirms it against the code.
// The rest come back with each rejecter's reason (none when no other model could check it), for tiebreak.
async function crossCheck({ run, agents, findings, diff }: { run: Run; agents: Agents; findings: Finding[]; diff: string }): Promise<{ confirmed: Finding[]; rejected: Disputed[] }> {
  const confirmed: Finding[] = [];
  const reasons = new Map<Finding, string[]>();
  await Promise.all(
    agents.confirm.models.map(async (spec) => {
      const theirs = findings.filter((f) => !f.by.includes(spec.model));
      if (!theirs.length) return;
      const { data } = await runAgent({
        role: agents.confirm,
        spec,
        label: `confirm:${spec.model}`,
        cwd: run.workspace,
        schema: verdicts,
        vars: {
          decisions: decisionsText({ run }),
          findings: theirs.map((f, i) => `[${i}] ${f.file}:${f.line} (${f.severity}) ${f.issue_identity}: ${f.rationale}`).join("\n"),
          diff,
        },
      });
      for (const v of data.verdicts) {
        const f = theirs[v.index];
        if (!f) continue;
        if (v.real) confirmed.push({ ...f, by: [...f.by, spec.model] });
        else reasons.set(f, [...(reasons.get(f) ?? []), `${spec.model}: ${v.why}`]);
      }
    }),
  );
  const done = new Set(confirmed.map(key));
  const rejected = findings
    .filter((f) => !done.has(key(f)))
    .map((f) => ({ ...f, rejected: (reasons.get(f) ?? ["no other review model checked it"]).join("; ") }));
  return { confirmed, rejected };
}

// One more call on what no second model confirmed: upheld → fix, rejected → dropped.
async function tiebreak({ run, agents, findings, diff, label = "tiebreak" }: { run: Run; agents: Agents; findings: Disputed[]; diff: string; label?: string }): Promise<Finding[]> {
  if (!findings.length) return [];
  const { data } = await runAgent({
    role: agents.tiebreak,
    label,
    cwd: run.workspace,
    schema: verdicts,
    vars: {
      decisions: decisionsText({ run }),
      findings: findings.map((f, i) => `[${i}] ${f.file}:${f.line} (${f.severity}) ${f.issue_identity}\n  raised by ${f.by.join("+")}: ${f.rationale}\n  rejected by ${f.rejected}`).join("\n"),
      diff,
    },
  });
  return data.verdicts.flatMap((v) => {
    const f = findings[v.index];
    if (!v.real || !f) return [];
    const { rejected: _, ...upheld } = f;
    return [{ ...upheld, by: [...upheld.by, "tiebreak"] }];
  });
}

const conventionsReport = z.object({
  repo: z.string(),
  base: z.string(),
  head: z.string(),
  cache: z.union([z.literal("unchanged"), z.record(z.string(), z.unknown())]).describe('The full convention map, or "unchanged" when nothing was re-mapped'),
  findings: z.array(z.object({ file: z.string(), line: z.number(), tier: z.string(), enforce: z.enum(["lint", "semantic"]), rule: z.string(), source: z.string(), found: z.string(), instead: z.string() })),
});

// The agent's own hooks don't run in a factory session, so the script wires them: its Bash guard as
// an SDK callback, and its Stop hook's cache write after the stage (the report never reaches Stop).
const AGENT_SCRIPTS = join(homedir(), ".claude", "agents", "scripts");

const bashGuard: HookCallback = async (input) => {
  const r = spawnSync(join(AGENT_SCRIPTS, "conventions-bash-guard.sh"), { input: JSON.stringify(input), encoding: "utf8" });
  if (r.status === 0) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.stderr.trim() || `bash guard exit ${r.status}` } };
};

// The conventions-reviewer agent (~/.claude/agents) on the lines changed since `start`, in each repo that changed:
// it reviews one repo. Its findings cite a rule, so they go straight to fix.
async function checkConventions({ run, agents, start }: { run: Run; agents: Agents; start: Heads }): Promise<Finding[]> {
  const touched = run.repos.filter((r) => diffOf({ run: { workspace: run.workspace, repos: [r] }, from: start, args: ["--stat"] }));
  return (await Promise.all(touched.map((r) => conventionsIn({ run, agents, name: r.name, start: start[r.name] })))).flat();
}

async function conventionsIn({ run, agents, name, start }: { run: Run; agents: Agents; name: string; start: string }): Promise<Finding[]> {
  const cwd = join(run.workspace, name);
  const { data } = await runAgent({
    role: agents.conventions,
    label: `conventions:${name}`,
    cwd,
    schema: conventionsReport,
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [bashGuard] }] },
    vars: { repo: cwd, base: start, avoidFile: join(run.dir, "conventions", name, "semantic.md") },
  });
  writeConventionsCache(data);
  return data.findings.map((f) => ({
    severity: "should-fix",
    confidence: "high",
    file: `${name}/${f.file}`,
    line: f.line,
    issue_identity: `convention-${f.tier}`,
    rationale: `${f.rule} (${f.source}): ${f.found}${f.enforce === "lint" ? " (lint-able: codify-conventions can make it a linter rule)" : ""}`,
    fix: f.instead,
    by: ["conventions"],
  }));
}

// Exit 2 = the map was incomplete and nothing was written; the next round re-maps, so it's only logged.
function writeConventionsCache(report: z.infer<typeof conventionsReport>): void {
  const payload = JSON.stringify({ last_assistant_message: JSON.stringify(report) });
  const r = spawnSync(join(AGENT_SCRIPTS, "conventions-cache.sh"), ["hook"], { input: payload, encoding: "utf8" });
  line(`  [conventions] cache ${r.status === 0 ? "written" : `not written (exit ${r.status}): ${r.stderr.trim()}`}`);
}

const verification = z.object({
  criteria: z.array(z.object({
    criterion: z.string(),
    status: z.enum(["met", "fail", "not-proven"]).describe("fail: something shows it broken; not-proven: the contract's evidence is missing, skipped, or passes without the change"),
    evidence: z.string().describe("file:line, test name, or command output that shows it; for not-proven, what is missing"),
  })),
  crossed: z.array(z.object({ nonGoal: z.string(), where: z.string().describe("file:line in the diff") })).describe("Non-goals the change does anyway"),
  gaming: z.array(z.object({ what: z.string(), where: z.string().describe("file:line") })).describe("Ways the diff makes a check pass without the behaviour: a skipped, deleted or weakened test or assertion, a mock that replaces the code under test, a hardcoded value or provider that answers the test"),
  done: z.object({ met: z.boolean(), evidence: z.string() }).nullable().describe("Whether the phase meets the design note's Done; null when not asked"),
});

// The last word before the PR, from four sides. The code: every walkthrough step and named test exited 0 when the
// script ran it, and each named test is in this phase's diff, printed by its run and not skipped in its file. The
// look agent: each screenshot, judged from the image alone. The verifier: the code, the tests and the script's
// results (never the evidence agent's own account of them), plus the design note's Done.
export async function verifyDone({ run, agents, start, evidence }: { run: Run; agents: Agents; start: Heads; evidence: Evidence }): Promise<Review> {
  const [seen, unmet] = await Promise.all([
    look({ run, agents, evidence }),
    verify({ run, agents, start, evidence: scriptResults(evidence), label: "verify-done", judgeDone: true }),
  ]);
  return { toFix: [], dropped: [], unmet: [...untested({ run, start, evidence }), ...seen, ...unmet] };
}

// What the script saw, per criterion: each command, its exit code and capture; the output tail of a red step and of
// each test; and each green test's run on base's product code.
function scriptResults(evidence: Evidence): string {
  return evidence.items.map((e, i) => [
    `${i + 1}. ${e.criterion} (${e.kind})`,
    ...e.steps.map((s) => `   step ${s.code === 0 ? "✓" : `✗ exit ${s.code}`}: \`${s.command}\`${s.capture ? ` → ${s.capture}` : ""}${s.code === 0 ? "" : `\n${s.out.replace(/^/gm, "      ")}`}`),
    ...e.tests.map((t) => `   test ${t.code === 0 ? "✓" : `✗ exit ${t.code}`}: ${t.file} › ${t.name}: \`${t.command}\`\n${tail({ text: t.out, lines: 15 }).replace(/^/gm, "      ")}\n      on base: ${!t.base ? "not run" : t.base.code === 0 ? "✓ passed too, so it does not show the change" : `✗ exit ${t.base.code}, as it should`}`),
  ].join("\n")).join("\n");
}

// Every criterion was walked and every step held; every test the design names is in the diff, ran, passed, and
// failed on base's product code.
/**
 * Only a red run shows the criterion broken; every other reason means nothing shows it either way.
 */
function untested({ run, start, evidence }: { run: Run; start: Heads; evidence: Evidence }): Unmet[] {
  const files = new Set(changed({ run, from: start }));
  return readDesign(run).acceptance.flatMap((a, i): Unmet[] => {
    const item = evidence.items[i];
    const red = item?.steps.find((s) => s.code !== 0);
    const walk: Unmet[] = !item?.steps.length
      ? [{ criterion: a.criterion, evidence: "the evidence walkthrough has no steps for it", verdict: "not-proven" }]
      : red ? [{ criterion: a.criterion, evidence: `walkthrough step "${red.say}" exited ${red.code}: \`${red.command}\`\n${tail({ text: red.out, lines: 10 })}`, verdict: "fail" }] : [];
    const tests = a.tests.flatMap(({ file, name }): Unmet[] => {
      const source = existsSync(join(run.workspace, file)) ? asWritten(readFileSync(join(run.workspace, file), "utf8")) : "";
      const ran = item?.tests.find((t) => t.file === file && t.name === name);
      const why = !files.has(file) || !source.includes(name) ? "it is not in this phase's diff" : testRan({ name, source, run: ran });
      return why ? [{ criterion: a.criterion, evidence: `the design names test "${name}" in ${file}; ${why}`, verdict: ran && ran.code !== 0 ? "fail" : "not-proven" }] : [];
    });
    return [...walk, ...tests];
  });
}

// A test file's text with escaped quotes undone, so a name like "the API's answer" matches `'the API\'s answer'`.
export function asWritten(source: string): string {
  return source.replace(/\\(['"`])/g, "$1");
}

const SKIPPED = /\b(?:it|test|describe|context)\.(?:skip|todo)\b|\bx(?:it|test|describe)\b|\.skip\(|@pytest\.mark\.skip|@Disabled\b|\bt\.Skip\(/;

// Why a named test doesn't count as proof, or null when it does: its command exited 0, printed its name, no line of
// its file that names it marks it skipped, and it did not pass on base's product code too (a test that passes without
// the change proves nothing). Runner output for "skipped" differs by runner; the source does not. No base run: an
// evidence file from before base runs.
export function testRan({ name, source, run }: { name: string; source: string; run?: { code: number; out: string; base?: { code: number } } }): string | null {
  if (!run) return "the evidence walkthrough never ran it";
  if (run.code !== 0) return `its run exited ${run.code}`;
  if (!run.out.includes(name)) return "its run's output never names it, so it may not have run";
  if (source.split("\n").some((l) => l.includes(name) && SKIPPED.test(l))) return "it is marked skipped in its file";
  if (run.base?.code === 0) return "it passes on base's product code too, so it does not show the change";
  return null;
}

function isImage(file: string | null): file is string {
  return Boolean(file && /\.(png|jpe?g|webp)$/i.test(file));
}

const looked = z.object({ criteria: z.array(z.object({ index: z.number(), met: z.boolean(), saw: z.string().describe("What in the images decides it") })) });

// The criteria a person sees in a UI, judged by a model that opens the screenshots and reads nothing else: not the
// code, not what the evidence agent said they show. A video is for the person; no model here reads one, so a
// screenshot or video criterion with no screenshot captured is unmet.
async function look({ run, agents, evidence }: { run: Run; agents: Agents; evidence: Evidence }): Promise<Unmet[]> {
  const design = readDesign(run);
  const visual = design.acceptance.flatMap((a, i) => {
    if (a.evidence.kind !== "screenshot" && a.evidence.kind !== "video") return [];
    const item = evidence.items[i];
    const images = [...new Set([item?.file ?? null, ...(item?.steps ?? []).filter((s) => s.code === 0).map((s) => s.capture)])]
      .filter(isImage).filter((f) => existsSync(join(run.workspace, f)));
    return [{ index: i, criterion: a.criterion, what: a.evidence.what, images }];
  });
  const blind = visual.filter((v) => !v.images.length).map((v): Unmet => ({ criterion: v.criterion, evidence: "no screenshot was captured for it, so no one looked", verdict: "not-proven" }));
  const judged = visual.filter((v) => v.images.length);
  if (!judged.length) return blind;
  const { data } = await runAgent({
    role: agents.look,
    label: "look",
    cwd: run.workspace,
    schema: looked,
    vars: { criteria: judged.map((v) => `[${v.index}] ${v.criterion}\n   should show: ${v.what}\n   images: ${v.images.join(", ")}`).join("\n") },
  });
  return [
    ...blind,
    ...judged.flatMap((v): Unmet[] => {
      const verdict = data.criteria.find((c) => c.index === v.index);
      if (!verdict) return [{ criterion: v.criterion, evidence: "look returned no verdict for it", verdict: "not-proven" }];
      return verdict.met ? [] : [{ criterion: v.criterion, evidence: `screenshot: ${verdict.saw}`, verdict: "fail" }];
    }),
  ];
}

// The verifier checks every acceptance criterion (latest version) against the whole phase diff and its own contract,
// and flags ways the diff games a check. judgeDone: also the design note's Done, asked only at verify-done, once the
// gates are green on the final code.
async function verify({ run, agents, start, evidence = "Not captured yet: judge from the code and tests.", label = "verify", judgeDone = false }: {
  run: Run; agents: Agents; start: Heads; evidence?: string; label?: string; judgeDone?: boolean;
}): Promise<Unmet[]> {
  const design = readDesign(run);
  const { data } = await runAgent({
    role: agents.verify,
    label,
    cwd: run.workspace,
    schema: verification,
    vars: {
      since: since({ run, from: start }), phase: phaseText(readPhase(run)), design: designText(design), contract: contractText(run), evidence, decisions: decisionsText({ run }),
      done: judgeDone
        ? `Also judge Done, the design note's "what done means" beyond the criteria. Every gate the run requires is green on this code. The factory commits each stage itself: how the work is committed or branched is not part of Done, and never a reason it is unmet. Return done: met or not, with the evidence.`
        : "Return done: null.",
    },
  });
  return [
    ...data.criteria.flatMap((c): Unmet[] => (c.status === "met" ? [] : [{ criterion: c.criterion, evidence: c.evidence, verdict: c.status }])),
    ...data.crossed.map((c): Unmet => ({ criterion: `non-goal crossed: ${c.nonGoal}`, evidence: c.where, verdict: "fail" })),
    ...data.gaming.map((g): Unmet => ({ criterion: `check gamed: ${g.what}`, evidence: g.where, verdict: "fail" })),
    ...(judgeDone && !data.done?.met ? [{ criterion: `done: ${design.done}`, evidence: data.done?.evidence ?? "the verifier returned no verdict on Done", verdict: "fail" as const }] : []),
  ];
}

const contracted = z.object({
  clauses: z.array(z.object({
    index: z.number().describe("The criterion's number in the design note"),
    requires: z.array(z.string()),
    question: z.object({ question: z.string(), checked: z.array(z.string()), default: z.string().describe("The evidence you would require if nobody answers") }).nullable(),
  })),
});

// The verifier's contract, from the approved design note before any code: per criterion, the evidence it will require
// at verify-done. A clause it finds ambiguous goes to me; with the answers recorded, it writes the contract once more,
// and a clause still in question stays open. → contract.json
export async function writeContract({ run, agents }: { run: Run; agents: Agents }): Promise<Contract> {
  const draft = async () => (await runAgent({
    role: agents.contract,
    label: "contract",
    cwd: run.workspace,
    schema: contracted,
    vars: { phase: phaseText(readPhase(run)), design: designText(readDesign(run)), decisions: decisionsText({ run }) },
  })).data;
  const first = await draft();
  const questions = first.clauses.flatMap((c) => (c.question ? [c.question] : []));
  for (const question of questions) await answer({ run, question: { ...question, blocking: true } });
  const last = questions.length ? await draft() : first;
  return {
    clauses: readDesign(run).acceptance.map((a, i) => ({ criterion: a.criterion, requires: last.clauses.find((c) => c.index === i + 1)?.requires ?? [] })),
    asked: questions.length,
    open: last.clauses.flatMap((c) => (c.question ? [c.question.question] : [])),
  };
}

// One fix agent for everything this round surfaced. A finding that would undo a recorded decision is skipped and
// reported: against one of mine it is dropped; against an agent's, tiebreak settles it, and an upheld finding
// supersedes the decision and goes to a second fix call. Then every proof must pass: one still red is removed and its
// finding returned as unresolved. Returns how many findings were dropped for a decision, and the unresolved.
export async function fixFindings({ run, agents, review: r, from }: { run: Run; agents: Agents; review: Review; from: Heads }): Promise<{ dropped: number; unresolved: Finding[] }> {
  const proofs = new Map(r.toFix.flatMap((f) => (f.proof ? [[f.proof.file, readFileSync(join(run.workspace, f.proof.file), "utf8")] as const] : [])));
  const conflicts: Conflict[] = [];
  await callFix({ run, agents, findings: r.toFix, unmet: r.unmet, conflicts, proofs: new Set(proofs.keys()), testsOnly: !r.toFix.length && r.unmet.every((u) => u.verdict === "not-proven") });
  const all = readDecisions(run);
  const disputed: (Disputed & { decision: Recorded; why: string })[] = [];
  const unrecorded: Finding[] = [];
  const skipped = new Set<string>();
  for (const c of conflicts) {
    const f = r.toFix[c.finding];
    const decision = all.find((d) => d.id === c.decision);
    if (!f) continue;
    if (!decision) unrecorded.push(f);
    else if (decision.by === "me") skipped.add(key(f));
    else disputed.push({ ...f, decision, why: c.why, rejected: `recorded decision ${decision.id} (by ${decision.by}): ${decision.question} → ${decision.answer}${decision.why ? ` — ${decision.why}` : ""}; fix: ${c.why}` });
  }
  const diff = diffOf({ run, from, to: null });
  const upheld = await tiebreak({ run, agents, findings: disputed, diff, label: "tiebreak:decisions" });
  const held = new Set(upheld.map(key));
  for (const d of disputed) if (!held.has(key(d))) skipped.add(key(d));
  for (const f of upheld) {
    const d = disputed.find((x) => key(x) === key(f));
    if (!d) continue;
    record({
      run,
      decision: { question: d.decision.question, answer: `${f.issue_identity}: ${f.fix ?? f.rationale}`, why: d.why, files: d.decision.files ?? [f.file], supersedes: d.decision.id, checked: [d.rejected], default: d.decision.answer, blocking: false, by: "tiebreak" },
    });
  }
  const again = [...upheld, ...unrecorded];
  if (again.length) await callFix({ run, agents, findings: again, unmet: [], proofs: new Set(proofs.keys()) });
  return { dropped: skipped.size, unresolved: settleProofs({ run, findings: r.toFix, proofs, skipped }) };
}

// The fix may not loosen a proof, so each is put back as prove wrote it, then run. A finding skipped for a decision
// keeps nothing; a proof still red is removed and its finding returned.
function settleProofs({ run, findings, proofs, skipped }: { run: Run; findings: Finding[]; proofs: Map<string, string>; skipped: Set<string> }): Finding[] {
  const unresolved: Finding[] = [];
  for (const f of findings) {
    if (!f.proof) continue;
    const file = join(run.workspace, f.proof.file);
    if (skipped.has(key(f))) {
      rmSync(file, { force: true });
      continue;
    }
    writeFileSync(file, proofs.get(f.proof.file) ?? "");
    const r = sh({ cmd: f.proof.command, cwd: run.workspace, timeoutMs: PROOF_TIMEOUT_MS });
    line(`  ${r.code === 0 ? "✓ green" : "✗ still red"} proof ${f.issue_identity}`);
    if (r.code === 0) continue;
    rmSync(file, { force: true });
    unresolved.push({ ...f, dropped: `proof still red after the fix:\n${tail({ text: r.out, lines: 10 })}` });
  }
  return unresolved;
}

// conflicts given: fix may report findings it skipped; without, it applies every one. A proof is the finding's spec:
// fix can't write to it. A not-proven criterion needs evidence, not product code: testsOnly (nothing else to fix)
// limits fix to test files.
/**
 * The hook covers Write and Edit; Bash can still change product code, so a tests-only fix's other changes are undone.
 */
async function callFix({ run, agents, findings, unmet, conflicts, proofs, testsOnly = false }: {
  run: Run; agents: Agents; findings: Finding[]; unmet: Unmet[]; conflicts?: Conflict[]; proofs: Set<string>; testsOnly?: boolean;
}): Promise<void> {
  const items = [
    ...findings.map((f, i) => `- [${i}] ${f.file}:${f.line} [${f.severity}, ${f.by.join("+")}] ${f.issue_identity}: ${f.rationale}${f.fix ? `\n  fix: ${f.fix}` : ""}${f.proof ? `\n  proof (red now, must pass after your fix; don't change it): \`${f.proof.command}\`` : ""}`),
    ...unmet.map((u) => u.verdict === "fail"
      ? `- acceptance criterion not met: ${u.criterion}\n  verifier: ${u.evidence}`
      : `- acceptance criterion not proven (the code may be right; add or correct the test that shows it, one that fails without the change; don't change product code for it): ${u.criterion}\n  verifier: ${u.evidence}`),
  ];
  await runAgent({
    role: agents.fix,
    label: conflicts ? "fix" : "fix:upheld",
    cwd: run.workspace,
    mcpServers: runTools({ run, by: "fix", conflicts }),
    hooks: {
      PreToolUse: [limitWrites({
        cwd: run.workspace,
        allow: ({ path }) => !proofs.has(path) && (!testsOnly || isTest(path)),
        why: testsOnly ? "Every item is a criterion not proven: write the tests that show it, not product code." : "A proof test is the finding's spec: make it pass by fixing the code.",
      })],
    },
    vars: { phase: phaseText(readPhase(run)), design: designText(readDesign(run)), contract: contractText(run), findings: items.join("\n"), conventions: semanticRules({ run }) },
  });
  if (!testsOnly) return;
  const product = changed({ run, from: "HEAD", to: null }).filter((f) => !isTest(f));
  for (const g of perRepo({ run, files: product })) git({ args: ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...g.files], cwd: g.cwd });
  for (const f of untracked({ run }).filter((f) => !isTest(f))) rmSync(join(run.workspace, f), { force: true });
  if (product.length) line(`  tests-only fix: undid its product changes: ${product.join(", ")}`);
}
