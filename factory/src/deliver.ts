import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import { Walkthrough, type Classification, type Demo, type Evidence, type Review, type Unmet } from "./artifacts.ts";
import { line } from "./ledger.ts";
import { phaseText } from "./phase.ts";
import { browserSession, harnessText, type Stack } from "./harness.ts";
import { gh, git, isTest, sh, tail } from "./shell.ts";
import { approve, contractText, decisionsText, designText, readDesign, readPhase, record, type Run } from "./state.ts";

const STEP_TIMEOUT_MS = 5 * 60_000;

// The proof the design note asks for, from the final code. The agent uses the change as its consumer would and
// writes that down as commands; the script clears what the agent captured and runs the commands itself, so a step
// held only when its command exited 0 here, and every file under .factory/evidence/ comes from that run. With the
// stack up, every step runs with its slot's env. unproven: what the last check found not proven, for the agent to prove.
export async function captureEvidence({ run, agents, start, stack, unproven }: { run: Run; agents: Agents; start: string; stack?: Stack; unproven: Unmet[] }): Promise<Evidence> {
  const browser = browserSession(run);
  const { data } = await runAgent({
    role: agents.evidence,
    label: "evidence",
    cwd: run.worktree,
    schema: Walkthrough,
    vars: {
      start, design: designText(readDesign(run)), contract: contractText(run), harness: harnessText({ run, stack }), browser,
      unproven: unproven.map((u) => `- ${u.criterion}: ${u.evidence}`).join("\n") || "None: this is the first check.",
    },
  });
  const dir = join(run.dir, "evidence");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const env = stack?.up ? stack.env : undefined;
  // Each criterion's walkthrough starts where the agent's exploration left the browser; its first step opens a URL.
  const items = data.items.map((item) => {
      let red = false;
      const steps = item.steps.map((s) => {
        if (red) return { ...s, code: -1, out: "not run: an earlier step failed" };
        const r = runStep({ run, command: s.command, env });
        // Exit 0 without its capture: the command wrote it elsewhere (agent-browser resolves a relative path from its daemon's directory).
        const lost = r.code === 0 && s.capture !== null && !existsSync(join(run.worktree, s.capture));
        const result = lost ? { code: 1, out: `${r.out}\nexited 0 but ${s.capture} does not exist` } : r;
        red = result.code !== 0;
        return { ...s, ...result };
      });
      // A test's output is kept longer: verify-done looks for the test's name in it.
      return { ...item, steps, tests: item.tests.map((t) => ({ ...t, ...runStep({ run, command: t.command, lines: 400, env }) })) };
  });
  return { items: onBase({ run, start, items, env }) };
}

// Each test that passed, run again with the phase's product files as they were at start (its tests kept): one that
// passes there too doesn't show the change. Last, after every step, since a running stack may reload the files. Only
// the worktree's files move, never the index, and they are put back even when a run throws.
export function onBase({ run, start, items, env }: { run: Run; start: string; items: Evidence["items"]; env?: Record<string, string> }): Evidence["items"] {
  const diff = (filter: string) => git({ args: ["diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, start, "HEAD"], cwd: run.worktree }).split("\n").filter((f) => f && !isTest(f));
  const [kept, added, removed] = [diff("M"), diff("A"), diff("D")];
  const files = kept.length + added.length + removed.length;
  if (!files || !items.some((i) => i.tests.some((t) => t.code === 0))) return items;
  line(`  base: ${files} product file(s) back to ${start.slice(0, 7)}`);
  try {
    if (kept.length || removed.length) git({ args: ["restore", `--source=${start}`, "--worktree", "--", ...kept, ...removed], cwd: run.worktree });
    for (const f of added) rmSync(join(run.worktree, f), { force: true });
    return items.map((i) => ({ ...i, tests: i.tests.map((t) => (t.code === 0 ? { ...t, base: runStep({ run, command: t.command, env }) } : t)) }));
  } finally {
    if (kept.length || added.length) git({ args: ["restore", "--source=HEAD", "--worktree", "--", ...kept, ...added], cwd: run.worktree });
    for (const f of removed) rmSync(join(run.worktree, f), { force: true });
  }
}

function runStep({ run, command, lines = 40, env }: { run: Run; command: string; lines?: number; env?: Record<string, string> }): { code: number; out: string } {
  const r = sh({ cmd: command, cwd: run.worktree, timeoutMs: STEP_TIMEOUT_MS, env, shell: "bash" });
  line(`  ${r.code === 0 ? "✓" : "✗"} ${command.slice(0, 120)}`);
  return { code: r.timedOut ? 124 : r.code, out: tail({ text: r.timedOut ? `${r.out}\n(timed out after ${STEP_TIMEOUT_MS / 60_000} min)` : r.out, lines }) };
}

const demoPlan = z.object({ command: z.string().describe("One shell command, run from the worktree root"), howToTest: z.array(z.string()) });

// A one-command way for me to try the phase's flow. Its files live in .factory/demo/, never in the product code.
export async function buildDemo({ run, agents, start }: { run: Run; agents: Agents; start: string }): Promise<Demo> {
  const { data } = await runAgent({
    role: agents.demo,
    label: "demo",
    cwd: run.worktree,
    schema: demoPlan,
    vars: { start, phase: phaseText(readPhase(run)), harness: harnessText({ run }) },
  });
  const check = await startsCleanly({ cwd: run.worktree, command: data.command });
  return { ...data, ...check };
}

// Exit 0, or still running after the grace period (a server), counts as starting without errors.
async function startsCleanly({ cwd, command, graceMs = 45_000 }: { cwd: string; command: string; graceMs?: number }): Promise<{ starts: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (c: Buffer) => (output += c.toString()));
    child.stderr.on("data", (c: Buffer) => (output += c.toString()));
    const timer = setTimeout(() => {
      process.kill(-child.pid!, "SIGTERM");
      resolve({ starts: true, output: output.slice(-2000) });
    }, graceMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ starts: code === 0, output: output.slice(-2000) });
    });
  });
}

// Pushes, opens the PR, lets /visual-pr write the body, then puts what needs my attention on top.
export async function openPr({ run, agents, base, branch, classification, review, demo, evidence }: {
  run: Run; agents: Agents; base: string; branch: string; classification: Classification; review: Review; demo: Demo; evidence: Evidence;
}): Promise<string> {
  const phase = readPhase(run);
  const unresolved = review.toFix.length > 0 || review.unmet.length > 0;
  git({ args: ["push", "-u", "origin", branch], cwd: run.worktree });
  const placeholder = join(run.dir, "pr-body.md");
  writeFileSync(placeholder, phase.goal);
  // A run cut short after creating the PR finds it on resume instead of failing on "already exists".
  const url = openPrUrl({ cwd: run.worktree, branch }) ?? gh({
    args: ["pr", "create", "--base", base, "--head", branch, "--title", phase.title, "--body-file", placeholder, ...(unresolved ? ["--draft"] : [])],
    cwd: run.worktree,
  });
  await runAgent({
    role: agents.pr,
    label: "pr",
    cwd: run.worktree,
    vars: { url, decisions: decisionsText({ run, which: "mine" }) },
  });
  const body = gh({ args: ["pr", "view", url, "--json", "body", "-q", ".body"], cwd: run.worktree });
  writeFileSync(placeholder, `${attention({ classification, review, demo, evidence })}\n${body}\n\n<details><summary>Decisions log</summary>\n\n${decisionsText({ run, which: "mine" })}\n</details>\n`);
  gh({ args: ["pr", "edit", url, "--body-file", placeholder], cwd: run.worktree });
  return url;
}

function openPrUrl({ cwd, branch }: { cwd: string; branch: string }): string | null {
  try {
    return gh({ args: ["pr", "view", branch, "--json", "url,state", "-q", 'select(.state == "OPEN") | .url'], cwd }) || null;
  } catch {
    return null;
  }
}

// The top of the PR body: what I must look at, before /visual-pr's description.
function attention({ classification, review, demo, evidence }: { classification: Classification; review: Review; demo: Demo; evidence: Evidence }): string {
  const parts: string[] = [];
  if (classification.risk === "HIGH")
    parts.push(`> [!WARNING]\n> **HIGH risk — review these first**\n${classification.reviewMap.map((e) => `> - \`${e.file}:${e.lines[0]}-${e.lines[1]}\` — ${e.rules.join(", ")}: ${e.why}`).join("\n")}`);
  if (review.unmet.length)
    parts.push(`> [!CAUTION]\n> **Acceptance criteria not met**\n${review.unmet.map((u) => `> - ${u.verdict === "not-proven" ? "_not proven:_ " : ""}${u.criterion} — ${u.evidence}`).join("\n")}`);
  if (review.toFix.length)
    parts.push(`> [!CAUTION]\n> **Unresolved findings after the last round**\n${review.toFix.map((f) => `> - \`${f.file}:${f.line}\` ${f.issue_identity} (${f.by.join("+")})`).join("\n")}`);
  const gaps = review.dropped.filter((f) => f.dropped?.startsWith("untestable"));
  if (gaps.length)
    parts.push(`**Known gaps**: review findings no test could show, not fixed\n${gaps.map((f) => `- \`${f.file}:${f.line}\` ${f.issue_identity} (${f.severity}, ${f.by.join("+")}): ${f.rationale.replaceAll("\n", " ").slice(0, 300)}`).join("\n")}`);
  // Images and video stay on the progress page: gh cannot upload them.
  parts.push(`**Evidence**\n${evidence.items.map((e) => `- ${e.criterion}\n  ${e.kind} \`${e.file}\`: ${e.excerpt.replaceAll("\n", " ").slice(0, 300)}\n  ${walked(e)}`).join("\n")}`);
  parts.push(`**Try it:** \`${demo.command}\`${demo.starts ? "" : " ⚠️ did not start cleanly"}\n${demo.howToTest.map((s) => `- ${s}`).join("\n")}`);
  return `${parts.join("\n\n")}\n\n---\n`;
}

// How the script's run of the walkthrough went: steps and named tests that exited 0, of all.
function walked(e: Evidence["items"][number]): string {
  const ok = (rs: { code: number }[]) => rs.filter((r) => r.code === 0).length;
  return `script ran: ${ok(e.steps)}/${e.steps.length} steps ✓, ${ok(e.tests)}/${e.tests.length} named tests ✓`;
}

const planUpdate = z.object({ summary: z.array(z.string()), plan: z.string().describe("The full updated plan text") });

// Proposes edits to the plan's later phases from what this phase learned. Applied only on my yes.
export async function proposePlanUpdate({ run, agents, input }: { run: Run; agents: Agents; input: string }): Promise<{ summary: string[]; applied: boolean }> {
  if (!existsSync(input)) return { summary: [], applied: false };
  const { data } = await runAgent({
    role: agents.plan,
    label: "plan",
    cwd: run.worktree,
    schema: planUpdate,
    vars: { phase: phaseText(readPhase(run)), decisions: decisionsText({ run }), path: input, plan: readFileSync(input, "utf8") },
  });
  if (!data.summary.length) return { summary: [], applied: false };
  writeFileSync(join(run.dir, "plan-update.md"), `# Proposed plan update\n\n${data.summary.map((s) => `- ${s}`).join("\n")}\n\n---\n\n${data.plan}`);
  const ok = await approve({ run, title: `Plan update for ${input}`, body: data.summary.map((s) => `- ${s}`).join("\n") });
  record({ run, decision: { question: `Apply plan update to ${input}?`, checked: data.summary, default: "leave the plan unchanged", blocking: true, answer: ok ? "applied" : "not applied; proposal in .factory/plan-update.md", by: run.yes ? "auto" : "me" } });
  if (ok) writeFileSync(input, data.plan);
  return { summary: data.summary, applied: ok };
}
