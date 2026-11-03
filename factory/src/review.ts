import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { runAgent, type Agents, type AgentSpec } from "./agents.ts";
import { finding, type Evidence, type Finding, type Review, type Unmet } from "./artifacts.ts";
import { semanticRules } from "./conventions.ts";
import { line } from "./ledger.ts";
import { phaseText } from "./phase.ts";
import { git } from "./shell.ts";
import { decisionsText, designText, readDecisions, readDesign, readPhase, record, runTools, type Conflict, type Recorded, type Run } from "./state.ts";

// One round: reviewers on the delta (`from`), conventions on the whole phase, verifier on the latest criteria.
export async function reviewRound({ run, agents, risk, from, start }: { run: Run; agents: Agents; risk: "HIGH" | "LOW"; from: string; start: string }): Promise<Review> {
  const reviewers = risk === "HIGH" ? agents.review.models : agents.review.models.slice(0, 1);
  const delta = git({ args: ["diff", from, "HEAD"], cwd: run.worktree });
  const [reviews, conventions, unmet] = await Promise.all([
    Promise.all(reviewers.map((spec) => review({ run, agents, spec, diff: delta }))),
    checkConventions({ run, agents, start }),
    verify({ run, agents, start }),
  ]);
  const { agreed, single } = group(reviews);
  // Confirmers are every review model, even on LOW risk where one reviewed: no single model's finding reaches fix unchecked.
  // One no other model confirmed goes to tiebreak; it is dropped only when tiebreak rejects it too.
  const { confirmed, rejected } = await crossCheck({ run, agents, findings: single, diff: delta });
  const upheld = await tiebreak({ run, agents, findings: rejected, diff: delta });
  const keep = (f: Finding) => f.severity !== "nit" || f.by.length > 1;
  const toFix = [...agreed, ...confirmed, ...upheld, ...conventions].filter(keep);
  const kept = new Set([...confirmed, ...upheld].map(key));
  return { toFix, dropped: single.filter((f) => !kept.has(key(f))), unmet };
}

const key = (f: Finding) => `${f.file}|${f.line}|${f.issue_identity}`;

async function review({ run, agents, spec, diff }: { run: Run; agents: Agents; spec: AgentSpec; diff: string }): Promise<Finding[]> {
  if (!diff.trim()) return [];
  const { data } = await runAgent({
    role: agents.review,
    spec,
    label: `review:${spec.model}`,
    cwd: run.worktree,
    schema: z.object({ findings: z.array(finding) }),
    vars: { phase: phaseText(readPhase(run)), decisions: decisionsText({ run }), diff },
  });
  return data.findings.map((f) => ({ ...f, by: [spec.model] }));
}

// Same file, lines within a hunk's reach, same identity or same line → the same issue.
function group(reviews: Finding[][]): { agreed: Finding[]; single: Finding[] } {
  const merged: Finding[] = [];
  for (const f of reviews.flat()) {
    const twin = merged.find((m) => m.file === f.file && Math.abs(m.line - f.line) <= 5 && (m.issue_identity === f.issue_identity || m.line === f.line) && !m.by.includes(f.by[0]));
    if (!twin) merged.push({ ...f });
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
        cwd: run.worktree,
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
    cwd: run.worktree,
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

// The conventions-reviewer agent (~/.claude/agents) on the whole phase. Its findings cite a rule, so they go straight to fix.
async function checkConventions({ run, agents, start }: { run: Run; agents: Agents; start: string }): Promise<Finding[]> {
  const { data } = await runAgent({
    role: agents.conventions,
    label: "conventions",
    cwd: run.worktree,
    schema: conventionsReport,
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [bashGuard] }] },
    vars: { repo: run.worktree, base: start, avoidFile: join(run.dir, "conventions", "semantic.md") },
  });
  writeConventionsCache(data);
  return data.findings.map((f) => ({
    severity: "should-fix",
    confidence: "high",
    file: f.file,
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
  criteria: z.array(z.object({ criterion: z.string(), met: z.boolean(), evidence: z.string().describe("file:line, test name, or command output that shows it") })),
  crossed: z.array(z.object({ nonGoal: z.string(), where: z.string().describe("file:line in the diff") })).describe("Non-goals the change does anyway"),
});

// The last word before the PR: the verifier with the captured evidence, plus every test the design names, present.
export async function verifyDone({ run, agents, start, evidence }: { run: Run; agents: Agents; start: string; evidence: Evidence }): Promise<Review> {
  const shown = evidence.items.map((e, i) => `${i + 1}. ${e.criterion}\n   ${e.kind}: ${e.file}\n   ${e.excerpt}`).join("\n");
  const unmet = await verify({ run, agents, start, evidence: shown, label: "verify-done" });
  return { toFix: [], dropped: [], unmet: [...missingTests({ run, start }), ...unmet] };
}

function missingTests({ run, start }: { run: Run; start: string }): Unmet[] {
  const changed = new Set(git({ args: ["diff", "--name-only", start, "HEAD"], cwd: run.worktree }).split("\n"));
  const present = ({ file, name }: { file: string; name: string }) =>
    changed.has(file) && existsSync(join(run.worktree, file)) && readFileSync(join(run.worktree, file), "utf8").includes(name);
  return readDesign(run).acceptance.flatMap((a) =>
    a.tests.filter((t) => !present(t)).map((t) => ({ criterion: a.criterion, evidence: `the design names test "${t.name}" in ${t.file}; it is not in this phase's diff` })));
}

// The verifier checks every acceptance criterion (latest version) against the whole phase diff.
async function verify({ run, agents, start, evidence = "Not captured yet: judge from the code and tests.", label = "verify" }: {
  run: Run; agents: Agents; start: string; evidence?: string; label?: string;
}): Promise<Unmet[]> {
  const { data } = await runAgent({
    role: agents.verify,
    label,
    cwd: run.worktree,
    schema: verification,
    vars: { start, phase: phaseText(readPhase(run)), design: designText(readDesign(run)), evidence, decisions: decisionsText({ run }) },
  });
  return [
    ...data.criteria.filter((c) => !c.met).map((c) => ({ criterion: c.criterion, evidence: c.evidence })),
    ...data.crossed.map((c) => ({ criterion: `non-goal crossed: ${c.nonGoal}`, evidence: c.where })),
  ];
}

// One fix agent for everything this round surfaced. A finding that would undo a recorded decision is skipped and
// reported: against one of mine it is dropped; against an agent's, tiebreak settles it, and an upheld finding
// supersedes the decision and goes to a second fix call. Returns how many findings were dropped that way.
export async function fixFindings({ run, agents, review: r, from }: { run: Run; agents: Agents; review: Review; from: string }): Promise<{ dropped: number }> {
  const conflicts: Conflict[] = [];
  await callFix({ run, agents, findings: r.toFix, unmet: r.unmet, conflicts });
  const all = readDecisions(run);
  const disputed: (Disputed & { decision: Recorded; why: string })[] = [];
  const unrecorded: Finding[] = [];
  let dropped = 0;
  for (const c of conflicts) {
    const f = r.toFix[c.finding];
    const decision = all.find((d) => d.id === c.decision);
    if (!f) continue;
    if (!decision) unrecorded.push(f);
    else if (decision.by === "me") dropped++;
    else disputed.push({ ...f, decision, why: c.why, rejected: `recorded decision ${decision.id} (by ${decision.by}): ${decision.question} → ${decision.answer}${decision.why ? ` — ${decision.why}` : ""}; fix: ${c.why}` });
  }
  const diff = git({ args: ["diff", from], cwd: run.worktree });
  const upheld = await tiebreak({ run, agents, findings: disputed, diff, label: "tiebreak:decisions" });
  dropped += disputed.length - upheld.length;
  for (const f of upheld) {
    const d = disputed.find((x) => key(x) === key(f));
    if (!d) continue;
    record({
      run,
      decision: { question: d.decision.question, answer: `${f.issue_identity}: ${f.fix ?? f.rationale}`, why: d.why, files: d.decision.files ?? [f.file], supersedes: d.decision.id, checked: [d.rejected], default: d.decision.answer, blocking: false, by: "tiebreak" },
    });
  }
  const again = [...upheld, ...unrecorded];
  if (again.length) await callFix({ run, agents, findings: again, unmet: [] });
  return { dropped };
}

// conflicts given: fix may report findings it skipped; without, it applies every one.
async function callFix({ run, agents, findings, unmet, conflicts }: { run: Run; agents: Agents; findings: Finding[]; unmet: Unmet[]; conflicts?: Conflict[] }): Promise<void> {
  const items = [
    ...findings.map((f, i) => `- [${i}] ${f.file}:${f.line} [${f.severity}, ${f.by.join("+")}] ${f.issue_identity}: ${f.rationale}${f.fix ? `\n  fix: ${f.fix}` : ""}`),
    ...unmet.map((u) => `- acceptance criterion not met: ${u.criterion}\n  verifier: ${u.evidence}`),
  ];
  await runAgent({
    role: agents.fix,
    label: conflicts ? "fix" : "fix:upheld",
    cwd: run.worktree,
    mcpServers: runTools({ run, by: "fix", conflicts }),
    vars: { phase: phaseText(readPhase(run)), findings: items.join("\n"), conventions: semanticRules({ cwd: run.worktree }) },
  });
}
