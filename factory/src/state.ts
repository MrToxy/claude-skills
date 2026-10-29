import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { busy, idle, line } from "./ledger.ts";

export type Phase = { title: string; goal: string; acceptance: string[]; context: string };
export type Question = { question: string; checked: string[]; default: string; blocking: boolean };
export type Decision = Question & { answer: string; by: "agent" | "me" | "auto" };

// Everything one run knows about itself, persisted under <worktree>/.factory/.
export type Run = {
  worktree: string;
  dir: string;
  yes: boolean;
  replan: { found: string; why: string } | null;
};

export function createRun({ worktree, yes }: { worktree: string; yes: boolean }): Run {
  const dir = join(worktree, ".factory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "decisions.md"), "# Decisions\n\nEvery question, answer and assumption made while building this phase.\n");
  return { worktree, dir, yes, replan: null };
}

export function writeJson({ run, name, value }: { run: Run; name: string; value: unknown }): void {
  writeFileSync(join(run.dir, name), `${JSON.stringify(value, null, 2)}\n`);
}

export function readPhase(run: Run): Phase {
  return JSON.parse(readFileSync(join(run.dir, "phase.json"), "utf8")) as Phase;
}

export function decisionsText(run: Run): string {
  return readFileSync(join(run.dir, "decisions.md"), "utf8");
}

// Times one stage and appends it to log.jsonl, whether it succeeds or throws.
export async function stage<T>({ run, name, round, fn }: { run: Run; name: string; round?: number; fn: () => Promise<T> }): Promise<T> {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const label = `${name}${round === undefined ? "" : ` (round ${round})`}`;
  line(`▶ ${label}`);
  busy({ stage: label });
  const done = (ok: boolean, detail?: unknown) => {
    appendFileSync(join(run.dir, "log.jsonl"), `${JSON.stringify({ stage: name, startedAt, ms: Date.now() - t0, ok, round, detail })}\n`);
    line(`${ok ? "✓" : "✗"} ${label} ${Math.round((Date.now() - t0) / 1000)}s`);
  };
  try {
    const value = await fn();
    done(true, summarize(value));
    return value;
  } catch (error) {
    done(false, String(error));
    throw error;
  }
}

function summarize(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : value;
}

// Answers one question per the handoff's onAsk: non-blocking → the agent's default;
// blocking → me at the terminal, or the default marked `auto` when nobody is there (--yes).
export async function answer({ run, question }: { run: Run; question: Question }): Promise<Decision> {
  const decision: Decision = !question.blocking
    ? { ...question, answer: question.default, by: "agent" }
    : run.yes
      ? { ...question, answer: question.default, by: "auto" }
      : { ...question, answer: (await prompt(question)) || question.default, by: "me" };
  record({ run, decision });
  return decision;
}

export function record({ run, decision }: { run: Run; decision: Decision }): void {
  appendFileSync(join(run.dir, "questions.jsonl"), `${JSON.stringify(decision)}\n`);
  appendFileSync(
    join(run.dir, "decisions.md"),
    [
      `\n## ${decision.question}`,
      `- answer: ${decision.answer}`,
      `- by: ${decision.by}${decision.blocking ? " (blocking)" : ""}`,
      `- checked: ${decision.checked.join("; ") || "—"}`,
      `- proposed default: ${decision.default}`,
      "",
    ].join("\n"),
  );
}

// Yes/no for proposals that change the repo or the plan. --yes never approves.
export async function approve({ run, title, body }: { run: Run; title: string; body: string }): Promise<boolean> {
  if (run.yes) return false;
  const reply = await askTerminal({ text: `\n── ${title} ──\n${body}\n`, question: "Apply? [y/N] " });
  return /^y(es)?$/i.test(reply.trim());
}

async function prompt(question: Question): Promise<string> {
  const text = `\n❓ ${question.question}\n   checked: ${question.checked.join("; ")}\n   default: ${question.default}`;
  return (await askTerminal({ text, question: "   answer (enter = default): " })).trim();
}

// The spinner stops while the terminal waits on me, so the prompt stays the last line (`just wait` reads it).
async function askTerminal({ text, question }: { text: string; question: string }): Promise<string> {
  const resume = idle();
  console.log(text);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const reply = await rl.question(question);
  rl.close();
  resume();
  return reply;
}

const questionShape = {
  question: z.string(),
  checked: z.array(z.string()).describe("What you read before asking: plan sections, files, ADRs, docs"),
  default: z.string().describe("What you will do if nobody answers, and why"),
  blocking: z.boolean().describe("true when the answer changes behavior, scope, data or acceptance criteria, or your default departs from the plan"),
};
export const questionSchema = z.object(questionShape);

// The tools the implementing agents get: ask, propose_acceptance, replan.
export function runTools(run: Run) {
  const ask = tool(
    "ask",
    "Ask the operator a question you could not answer from the plan, code, ADRs or docs. Non-blocking questions return your default immediately.",
    questionShape,
    async (question) => text((await answer({ run, question })).answer),
  );
  const proposeAcceptance = tool(
    "propose_acceptance",
    "Propose a change to the phase's acceptance criteria. Applies only if the operator approves; otherwise keep building against the current criteria.",
    { acceptance: z.array(z.string()).describe("The full new list"), why: z.string() },
    async ({ acceptance, why }) => {
      const phase = readPhase(run);
      const body = `why: ${why}\n\nnow:\n${phase.acceptance.map((a) => `- ${a}`).join("\n")}\n\nproposed:\n${acceptance.map((a) => `- ${a}`).join("\n")}`;
      const ok = await approve({ run, title: "Acceptance criteria change", body });
      record({
        run,
        decision: { question: "Change acceptance criteria?", checked: [why], default: "keep current criteria", blocking: true, answer: ok ? `approved:\n${acceptance.map((a) => `  - ${a}`).join("\n")}` : "rejected — current criteria stand", by: run.yes ? "auto" : "me" },
      });
      if (ok) writeJson({ run, name: "phase.json", value: { ...phase, acceptance } });
      return text(ok ? "Approved. Build against the new criteria." : "Rejected. Keep the current criteria.");
    },
  );
  const replan = tool(
    "replan",
    "Stop the phase: what you learned invalidates it (wrong assumption, missing prerequisite, phase must be split). Call it, then end your turn.",
    { found: z.string(), why: z.string() },
    async ({ found, why }) => {
      run.replan = { found, why };
      return text("Recorded. End your turn now without further changes.");
    },
  );
  return { factory: createSdkMcpServer({ name: "factory", version: "1.0.0", tools: [ask, proposeAcceptance, replan] }) };
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}
