import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import { answer, questionSchema, record, type Phase, type Run } from "./state.ts";

const extraction = z.object({
  status: z.enum(["found", "not_found", "ambiguous"]),
  message: z.string().describe("Why not found / which candidates matched; empty when found"),
  title: z.string().describe("Imperative summary, at most 60 characters, for the commit and PR title"),
  goal: z.string(),
  acceptance: z.array(z.string()),
  acceptanceDrafted: z.boolean().describe("true when the plan had no acceptance criteria and you wrote them"),
  context: z.string().describe("Everything else in the plan this phase needs: constraints, decisions, files, links. Verbatim where it matters."),
});

// The input is a plan file in any format, or a plain prompt. Not found or ambiguous → stop, never guess.
export async function extractPhase({ input, phaseArg, agents, cwd }: { input: string; phaseArg: string; agents: Agents; cwd: string }): Promise<{ phase: Phase; drafted: boolean }> {
  const plan = existsSync(input) ? readFileSync(input, "utf8") : input;
  const { data } = await runAgent({
    spec: agents.extract[0],
    label: "extract",
    cwd,
    access: "read",
    schema: extraction,
    prompt: `Extract one phase from this plan.

Phase: ${phaseArg ? `"${phaseArg}" — match it the way a person would (heading, number, or name). If no part of the plan is clearly that phase, status not_found; if several could be, status ambiguous and list them in message.` : "none given — the whole input is one phase."}

Return a short title, the phase's goal, its acceptance criteria as written (one testable statement each), and its context.
If the plan states no acceptance criteria for this phase, draft them from the goal (observable, testable) and set acceptanceDrafted.

<plan>
${plan}
</plan>`,
  });
  if (data.status !== "found") throw new Error(`Phase ${data.status.replace("_", " ")}: ${data.message}`);
  return { phase: { title: data.title, goal: data.goal, acceptance: data.acceptance, context: data.context }, drafted: data.acceptanceDrafted };
}

const preflightResult = z.object({
  answered: z.array(z.object({ question: z.string(), answer: z.string(), source: z.string() })),
  questions: z.array(questionSchema),
});

// Reads the phase plus the code, answers what it can, and asks me the rest in one batch.
export async function preflight({ run, phase, agents }: { run: Run; phase: Phase; agents: Agents }): Promise<void> {
  const { data } = await runAgent({
    spec: agents.preflight[0],
    label: "preflight",
    cwd: run.worktree,
    access: "read",
    schema: preflightResult,
    prompt: `You are preparing to implement this phase in this repository. Do not write code.

${phaseText(phase)}

Read the code the phase touches, plus any ADRs, docs, CLAUDE.md/AGENTS.md and READMEs.
List every open question an implementer would hit. Answer each one you can from the plan, code, ADRs or docs (answered, with the source).
Only what the sources cannot settle goes in questions, each with what you checked and the default you would pick.
blocking = the answer changes behavior, scope, data or acceptance criteria. A question the code answers is not a question.`,
  });
  for (const item of data.answered)
    record({ run, decision: { question: item.question, checked: [item.source], default: item.answer, blocking: false, answer: item.answer, by: "agent" } });
  for (const question of data.questions) await answer({ run, question });
}

export function phaseText(phase: Phase): string {
  return `<phase>
Goal: ${phase.goal}

Acceptance criteria:
${phase.acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")}

Context:
${phase.context}
</phase>`;
}
