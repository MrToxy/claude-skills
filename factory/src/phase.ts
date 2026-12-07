import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import type { Design } from "./artifacts.ts";
import { harnessText } from "./harness.ts";
import { decisionsText, readPhase, record, runTools, writeJson, type Phase, type Run } from "./state.ts";

const extraction = z.object({
  status: z.enum(["found", "not_found", "ambiguous"]),
  message: z.string().describe("Why not found / which candidates matched; empty when found"),
  title: z.string().describe("Imperative summary, at most 60 characters, for the commit and PR title"),
  goal: z.string(),
  acceptance: z.array(z.string()),
  acceptanceDrafted: z.boolean().describe("true when the plan had no acceptance criteria and you wrote them"),
  context: z.string().describe("Everything else in the plan this phase needs: constraints, decisions, files, links. Verbatim where it matters."),
  repos: z.array(z.string()).describe("The repositories the plan says this phase changes, as it names them; empty when it names none"),
});

// The input is a plan file in any format, or a plain prompt. Not found or ambiguous → stop, never guess.
export async function extractPhase({ input, phaseArg, agents, cwd }: { input: string; phaseArg: string; agents: Agents; cwd: string }): Promise<{ phase: Phase }> {
  const plan = existsSync(input) ? readFileSync(input, "utf8") : input;
  const { data } = await runAgent({
    role: agents.extract,
    label: "extract",
    cwd,
    schema: extraction,
    vars: {
      which: phaseArg ? `"${phaseArg}" — match it the way a person would (heading, number, or name). If no part of the plan is clearly that phase, status not_found; if several could be, status ambiguous and list them in message.` : "none given — the whole input is one phase.",
      plan,
    },
  });
  if (data.status !== "found") throw new Error(`Phase ${data.status.replace("_", " ")}: ${data.message}`);
  return { phase: { title: data.title, goal: data.goal, acceptance: data.acceptance, context: data.context, drafted: data.acceptanceDrafted, repos: data.repos } };
}

const preflightResult = z.object({
  answered: z.array(z.object({ question: z.string(), answer: z.string(), source: z.string() })),
});

// Reads the phase plus the code, answers what it can, asks me the rest as it goes, then proposes a design note
// until I approve it. The approved note's criteria become the phase's.
export async function preflight({ run, agents }: { run: Run; agents: Agents }): Promise<{ answered: number; asked: number; design: Design }> {
  const phase = readPhase(run);
  const out: { asked: number; design?: Design } = { asked: 0 };
  const { data, text } = await runAgent({
    role: agents.preflight,
    label: "preflight",
    cwd: run.workspace,
    schema: preflightResult,
    mcpServers: runTools({ run, by: "preflight", preflight: out }),
    vars: { phase: phaseText(phase), decisions: decisionsText({ run }), harness: harnessText({ run }) },
  });
  if (!out.design) throw new Error(`preflight ended without an approved design note. Its last words:\n${text.slice(-1500)}`);
  for (const item of data.answered)
    record({ run, decision: { question: item.question, checked: [item.source], default: item.answer, blocking: false, answer: item.answer, by: "agent" } });
  writeJson({ run, name: "phase.json", value: { ...phase, acceptance: out.design.acceptance.map((a) => a.criterion), drafted: false } });
  return { answered: data.answered.length, asked: out.asked, design: out.design };
}

export function phaseText(phase: Phase): string {
  return `<phase>
Goal: ${phase.goal}

Acceptance criteria${phase.drafted ? " (drafted by the factory: the plan has none)" : ""}:
${phase.acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")}

Context:
${phase.context}
</phase>`;
}
