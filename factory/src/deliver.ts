import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import { Evidence, type Classification, type Demo, type Review } from "./artifacts.ts";
import { phaseText } from "./phase.ts";
import { browserSession, harnessText } from "./harness.ts";
import { gh, git, type Run as Ran } from "./shell.ts";
import { approve, decisionsText, designText, readDesign, readPhase, record, type Run } from "./state.ts";

// The proof the design note asks for, one file per criterion under .factory/evidence/, from the final code.
export async function captureEvidence({ run, agents, start, up }: { run: Run; agents: Agents; start: string; up?: Ran }): Promise<Evidence> {
  const { data } = await runAgent({
    role: agents.evidence,
    label: "evidence",
    cwd: run.worktree,
    schema: Evidence,
    vars: { start, design: designText(readDesign(run)), harness: harnessText({ run, up }), browser: browserSession(run) },
  });
  return data;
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
    parts.push(`> [!CAUTION]\n> **Acceptance criteria not met**\n${review.unmet.map((u) => `> - ${u.criterion} — ${u.evidence}`).join("\n")}`);
  if (review.toFix.length)
    parts.push(`> [!CAUTION]\n> **Unresolved findings after the last round**\n${review.toFix.map((f) => `> - \`${f.file}:${f.line}\` ${f.issue_identity} (${f.by.join("+")})`).join("\n")}`);
  const gaps = review.dropped.filter((f) => f.dropped?.startsWith("untestable"));
  if (gaps.length)
    parts.push(`**Known gaps**: review findings no test could show, not fixed\n${gaps.map((f) => `- \`${f.file}:${f.line}\` ${f.issue_identity} (${f.severity}, ${f.by.join("+")}): ${f.rationale.replaceAll("\n", " ").slice(0, 300)}`).join("\n")}`);
  // Images and video stay on the progress page: gh cannot upload them.
  parts.push(`**Evidence**\n${evidence.items.map((e) => `- ${e.criterion}\n  ${e.kind} \`${e.file}\`: ${e.excerpt.replaceAll("\n", " ").slice(0, 300)}`).join("\n")}`);
  parts.push(`**Try it:** \`${demo.command}\`${demo.starts ? "" : " ⚠️ did not start cleanly"}\n${demo.howToTest.map((s) => `- ${s}`).join("\n")}`);
  return `${parts.join("\n\n")}\n\n---\n`;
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
