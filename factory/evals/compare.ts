// Compares a finished factory run with the PR that shipped: a judge reads both diffs and the input, says for
// each review finding on the shipped PR whether the factory avoided or repeated it, and scores both diffs.
// Usage: tsx evals/compare.ts <case> <factory worktree>
// Writes <worktree>/../<case>-compare.{json,md}: the verdicts, and both diffs side by side for review.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runAgent, type Role } from "../src/agents.ts";
import { git, loadCases, readExpected } from "./lib.ts";

const verdict = z.object({
  findings: z.array(z.object({
    finding: z.string(),
    verdict: z.enum(["avoided", "repeated", "not-applicable"]).describe("not-applicable: the factory's design has no such code at all"),
    evidence: z.string().describe("file:line in the factory's diff"),
  })),
  scores: z.array(z.object({
    axis: z.enum(["correctness", "scope", "conventions", "tests", "simplicity"]),
    factory: z.number().min(1).max(5),
    shipped: z.number().min(1).max(5),
    why: z.string(),
  })),
  overall: z.enum(["better", "comparable", "worse"]).describe("the factory's change against the shipped one"),
  summary: z.string(),
});

const judge: Role = {
  name: "judge",
  purpose: "Compare the factory's change with the shipped PR",
  models: [{ model: "opus", effort: "high" }],
  tools: ["Read", "Grep", "Glob", "Bash"],
  prompt: `Two changes implement the same request in this repository. Your working directory holds change A (the factory's) checked out. You are read-only.

The request, as the implementer got it:
<input>
{{input}}
</input>

Change A, the factory's (\`git diff {{start}} HEAD\` here):
<diff-a>
{{a}}
</diff-a>

Change B, what shipped after human review:
<diff-b>
{{b}}
</diff-b>

Review of an earlier version of B found these problems, all fixed in B:
{{findings}}

1. For each finding: did A avoid it, repeat it, or does A's design not have that code at all (not-applicable)? Cite A's code.
2. Score A and B from 1 to 5 on correctness (does what the request asks, no bugs you can show), scope (only what was asked), conventions (reads like this repo), tests (each behaviour covered, nothing hollow), simplicity. Judge the code, not its length.
3. Overall: is A better, comparable or worse than B?`,
};

/**
 * same clone: both commits are there
 */
const main = async () => {
  const [id, worktree] = process.argv.slice(2);
  if (!id || !worktree) throw new Error("usage: tsx evals/compare.ts <case> <factory worktree>");
  const [c] = loadCases(id);
  const result = JSON.parse(readFileSync(join(worktree, ".factory", "result.json"), "utf8")) as { start: string };
  const a = git({ args: ["diff", result.start, "HEAD"], cwd: worktree });
  const b = git({ args: ["diff", c.ref, c.shipped], cwd: worktree });
  const findings = readExpected(c).attention;
  const { data } = await runAgent({
    role: judge,
    label: "judge",
    cwd: worktree,
    schema: verdict,
    vars: {
      input: readFileSync(join(c.dir, "input.md"), "utf8"),
      start: result.start,
      a,
      b,
      findings: findings.map((f, i) => `${i + 1}. ${f.file}:${f.line} — ${f.why}`).join("\n"),
    },
  });
  const out = join(worktree, "..", `${id}-compare`);
  writeFileSync(`${out}.json`, `${JSON.stringify(data, null, 2)}\n`);
  writeFileSync(`${out}.md`, report({ id, data, a, b }));
  console.log(`${out}.md`);
};

const report = ({ id, data, a, b }: { id: string; data: z.infer<typeof verdict>; a: string; b: string }): string =>
  [
    `# ${id}: factory vs shipped`,
    "",
    `**Overall: ${data.overall}.** ${data.summary}`,
    "",
    "| axis | factory | shipped | why |",
    "|---|---|---|---|",
    ...data.scores.map((s) => `| ${s.axis} | ${s.factory} | ${s.shipped} | ${s.why.replaceAll("|", "\\|")} |`),
    "",
    "## Review findings on the shipped PR",
    "",
    ...data.findings.map((f) => `- **${f.verdict}**: ${f.finding} (${f.evidence})`),
    "",
    "## Factory diff",
    "",
    "```diff",
    a,
    "```",
    "",
    "## Shipped diff",
    "",
    "```diff",
    b,
    "```",
    "",
  ].join("\n");

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
