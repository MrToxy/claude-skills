import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import type { Classification } from "./classify.ts";
import { phaseText } from "./phase.ts";
import type { Review } from "./review.ts";
import { gh, git } from "./shell.ts";
import { approve, decisionsText, readPhase, record, type Run } from "./state.ts";

export type Demo = { command: string; howToTest: string[]; starts: boolean; output: string };

const demoPlan = z.object({ command: z.string().describe("One shell command, run from the worktree root"), howToTest: z.array(z.string()) });

// A one-command way for me to try the phase's flow. Its files live in .factory/demo/, never in the product code.
export async function buildDemo({ run, agents, start }: { run: Run; agents: Agents; start: string }): Promise<Demo> {
  const { data } = await runAgent({
    spec: agents.demo[0],
    label: "demo",
    cwd: run.worktree,
    access: "write",
    schema: demoPlan,
    prompt: `Make this phase's flow runnable with one command so a person can try it by hand: a seed + dev server, a script that calls the new endpoint, a story, a CLI call — whatever fits. Inspect the change with \`git diff ${start} HEAD\`.
Put every file you create under .factory/demo/. Do not change product code, tests, or config outside .factory/.
The command must start without errors from the worktree root (a server may keep running). Return it and the steps to test the flow with it.

${phaseText(readPhase(run))}`,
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
export async function openPr({ run, agents, base, branch, classification, review, demo }: {
  run: Run; agents: Agents; base: string; branch: string; classification: Classification; review: Review; demo: Demo;
}): Promise<string> {
  const phase = readPhase(run);
  const unresolved = review.toFix.length > 0 || review.unmet.length > 0;
  git({ args: ["push", "-u", "origin", branch], cwd: run.worktree });
  const placeholder = join(run.dir, "pr-body.md");
  writeFileSync(placeholder, phase.goal);
  const url = gh({
    args: ["pr", "create", "--base", base, "--head", branch, "--title", title(phase.goal), "--body-file", placeholder, ...(unresolved ? ["--draft"] : [])],
    cwd: run.worktree,
  });
  await runAgent({
    spec: agents.pr[0],
    label: "pr",
    cwd: run.worktree,
    access: "write",
    skills: ["visual-pr"],
    prompt: `/visual-pr for ${url}. The PR exists and the branch is pushed: do not commit, push, or create a PR; update its body.
Context files: .factory/phase.json (goal, acceptance), .factory/decisions.md (decisions and assumptions), .factory/classify.json (risk, review map), .factory/demo.json (demo command).`,
  });
  const body = gh({ args: ["pr", "view", url, "--json", "body", "-q", ".body"], cwd: run.worktree });
  writeFileSync(placeholder, `${attention({ classification, review, demo })}\n${body}\n\n<details><summary>Decisions log</summary>\n\n${decisionsText(run)}\n</details>\n`);
  gh({ args: ["pr", "edit", url, "--body-file", placeholder], cwd: run.worktree });
  return url;
}

function title(goal: string): string {
  const line = goal.split("\n")[0];
  return line.length > 72 ? `${line.slice(0, 69)}…` : line;
}

// The top of the PR body: what I must look at, before /visual-pr's description.
function attention({ classification, review, demo }: { classification: Classification; review: Review; demo: Demo }): string {
  const parts: string[] = [];
  if (classification.risk === "HIGH")
    parts.push(`> [!WARNING]\n> **HIGH risk — review these first**\n${classification.reviewMap.map((e) => `> - \`${e.file}:${e.lines[0]}-${e.lines[1]}\` — ${e.rules.join(", ")}: ${e.why}`).join("\n")}`);
  if (review.unmet.length)
    parts.push(`> [!CAUTION]\n> **Acceptance criteria not met**\n${review.unmet.map((u) => `> - ${u.criterion} — ${u.evidence}`).join("\n")}`);
  if (review.toFix.length)
    parts.push(`> [!CAUTION]\n> **Unresolved findings after the last round**\n${review.toFix.map((f) => `> - \`${f.file}:${f.line}\` ${f.issue_identity} (${f.by.join("+")})`).join("\n")}`);
  parts.push(`**Try it:** \`${demo.command}\`${demo.starts ? "" : " ⚠️ did not start cleanly"}\n${demo.howToTest.map((s) => `- ${s}`).join("\n")}`);
  return `${parts.join("\n\n")}\n\n---\n`;
}

const planUpdate = z.object({ summary: z.array(z.string()), plan: z.string().describe("The full updated plan text") });

// Proposes edits to the plan's later phases from what this phase learned. Applied only on my yes.
export async function proposePlanUpdate({ run, agents, input }: { run: Run; agents: Agents; input: string }): Promise<void> {
  if (!existsSync(input)) return;
  const { data } = await runAgent({
    spec: agents.plan[0],
    label: "plan",
    cwd: run.worktree,
    access: "read",
    schema: planUpdate,
    prompt: `This phase is built. From its decisions and what changed, propose edits to the plan's LATER phases only: assumptions that turned out wrong, new prerequisites, criteria that must change. No edits needed → empty summary and the plan unchanged.

${phaseText(readPhase(run))}

Decisions:
${decisionsText(run)}

<plan path="${input}">
${readFileSync(input, "utf8")}
</plan>`,
  });
  if (!data.summary.length) return;
  writeFileSync(join(run.dir, "plan-update.md"), `# Proposed plan update\n\n${data.summary.map((s) => `- ${s}`).join("\n")}\n\n---\n\n${data.plan}`);
  const ok = await approve({ run, title: `Plan update for ${input}`, body: data.summary.map((s) => `- ${s}`).join("\n") });
  record({ run, decision: { question: `Apply plan update to ${input}?`, checked: data.summary, default: "leave the plan unchanged", blocking: true, answer: ok ? "applied" : "not applied; proposal in .factory/plan-update.md", by: run.yes ? "auto" : "me" } });
  if (ok) writeFileSync(input, data.plan);
}
