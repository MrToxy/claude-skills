import { runAgent, type Agents } from "./agents.ts";
import type { Commands, Implemented } from "./artifacts.ts";
import { semanticRules } from "./conventions.ts";
import { phaseText } from "./phase.ts";
import { commitAll, head } from "./shell.ts";
import { decisionsText, designText, readDesign, readPhase, runTools, type Run } from "./state.ts";

export async function implementPhase({ run, agents, commands }: { run: Run; agents: Agents; commands: Commands }): Promise<Implemented> {
  const start = head({ cwd: run.worktree });
  const { text } = await runAgent({
    role: agents.implement,
    label: "implement",
    cwd: run.worktree,
    mcpServers: runTools({ run, by: "implement" }),
    vars: {
      phase: phaseText(readPhase(run)),
      design: designText(readDesign(run)),
      decisions: decisionsText({ run }),
      conventions: semanticRules({ cwd: run.worktree }),
      gates: commands.required.map((g) => `\`just --justfile '${commands.justfile}' --working-directory . ${g}\``).join(", "),
    },
  });
  // An agent that ends its turn with a question in prose changes nothing; the review would then see an empty diff.
  if (!commitAll({ cwd: run.worktree, message: `feat: ${readPhase(run).title}` }) && !run.replan)
    throw new Error(`implement ended without changing any code. Its last words:\n${text.slice(-1500)}`);
  return { start, head: head({ cwd: run.worktree }), replan: run.replan };
}

export async function simplifyChange({ run, agents, start }: { run: Run; agents: Agents; start: string }): Promise<void> {
  await runAgent({
    role: agents.simplify,
    label: "simplify",
    cwd: run.worktree,
    vars: { start },
  });
}
