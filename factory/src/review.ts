import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { runAgent, type Agents, type AgentSpec } from "./agents.ts";
import { finding, type Finding, type Review, type Unmet } from "./artifacts.ts";
import { line } from "./ledger.ts";
import { phaseText } from "./phase.ts";
import { git } from "./shell.ts";
import { decisionsText, readPhase, type Run } from "./state.ts";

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
  const confirmed = agents.review.models.length > 1 ? await crossCheck({ run, agents, findings: single, diff: delta }) : single;
  const keep = (f: Finding) => f.severity !== "nit" || f.by.length > 1;
  const toFix = [...agreed, ...confirmed, ...conventions].filter(keep);
  const key = (f: Finding) => `${f.file}|${f.line}|${f.issue_identity}`;
  const kept = new Set(confirmed.map(key));
  return { toFix, dropped: single.filter((f) => !kept.has(key(f))), unmet };
}

async function review({ run, agents, spec, diff }: { run: Run; agents: Agents; spec: AgentSpec; diff: string }): Promise<Finding[]> {
  if (!diff.trim()) return [];
  const { data } = await runAgent({
    role: agents.review,
    spec,
    label: `review:${spec.model}`,
    cwd: run.worktree,
    schema: z.object({ findings: z.array(finding) }),
    vars: { phase: phaseText(readPhase(run)), decisions: decisionsText(run), diff },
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

// A finding only one model raised is fixed only after another model confirms it against the code.
async function crossCheck({ run, agents, findings, diff }: { run: Run; agents: Agents; findings: Finding[]; diff: string }): Promise<Finding[]> {
  const confirmed: Finding[] = [];
  await Promise.all(
    agents.confirm.models.map(async (spec) => {
      const theirs = findings.filter((f) => !f.by.includes(spec.model) && f.severity !== "nit");
      if (!theirs.length) return;
      const { data } = await runAgent({
        role: agents.confirm,
        spec,
        label: `confirm:${spec.model}`,
        cwd: run.worktree,
        schema: verdicts,
        vars: {
          decisions: decisionsText(run),
          findings: theirs.map((f, i) => `[${i}] ${f.file}:${f.line} (${f.severity}) ${f.issue_identity}: ${f.rationale}`).join("\n"),
          diff,
        },
      });
      for (const v of data.verdicts) if (v.real && theirs[v.index]) confirmed.push({ ...theirs[v.index], by: [...theirs[v.index].by, spec.model] });
    }),
  );
  return confirmed;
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
    vars: { repo: run.worktree, base: start },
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
});

// The verifier checks every acceptance criterion (latest version) against the whole phase diff.
async function verify({ run, agents, start }: { run: Run; agents: Agents; start: string }): Promise<Unmet[]> {
  const phase = readPhase(run);
  const { data } = await runAgent({
    role: agents.verify,
    label: "verify",
    cwd: run.worktree,
    schema: verification,
    vars: { start, phase: phaseText(readPhase(run)), decisions: decisionsText(run) },
  });
  return data.criteria.filter((c) => !c.met).map((c) => ({ criterion: c.criterion, evidence: c.evidence }));
}

// One fix agent for everything this round surfaced.
export async function fixFindings({ run, agents, review: r }: { run: Run; agents: Agents; review: Review }): Promise<void> {
  const items = [
    ...r.toFix.map((f) => `- ${f.file}:${f.line} [${f.severity}, ${f.by.join("+")}] ${f.issue_identity}: ${f.rationale}${f.fix ? `\n  fix: ${f.fix}` : ""}`),
    ...r.unmet.map((u) => `- acceptance criterion not met: ${u.criterion}\n  verifier: ${u.evidence}`),
  ];
  await runAgent({
    role: agents.fix,
    label: "fix",
    cwd: run.worktree,
    vars: { phase: phaseText(readPhase(run)), decisions: decisionsText(run), findings: items.join("\n") },
  });
}
