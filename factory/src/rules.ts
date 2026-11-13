import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { z } from "zod";
import { loadAgents, runAgent, type Agents } from "./agents.ts";
import { Rules } from "./artifacts.ts";
import { attach, busy, idle, line } from "./ledger.ts";
import { git } from "./shell.ts";
import { runTools, type Run } from "./state.ts";
import { ignoreFactoryDir } from "./vm.ts";

// The repo's review rules: the paths whose change needs a person, and why. They live in the main checkout's
// .factory/review-rules.yml (git-excluded: never committed, the same for every worktree, out of any agent's reach).
// A VM gets a copy (vm/enter.sh) and sends one it wrote back through its outbox (vm.ts deliver).
export function rulesFile({ repo }: { repo: string }): string {
  return join(repo, ".factory", "review-rules.yml");
}

// The rules on file, or null when the repo has none yet. A file that is unreadable or misshapen stops the run,
// rather than classifying with no rules and calling a sensitive change LOW.
export function loadRules({ repo }: { repo: string }): Rules | null {
  const file = rulesFile({ repo });
  if (!existsSync(file)) return null;
  const parsed = Rules.safeParse(parseYaml(readFileSync(file, "utf8")) ?? []);
  if (!parsed.success) throw new Error(`${file} is not a list of { id, why, globs }: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

// The first run on a repo: the agent reads it, asks me what only I know, and shows me the rules until I approve.
// Asked even on --yes: without them classify has nothing to go on, and they are set once per repo.
export async function interviewRules({ run, agents }: { run: Run; agents: Agents }): Promise<Rules> {
  const out: { approved?: Rules } = {};
  line(`No review rules for ${run.repo} yet: reading the repo to draft them, then a few questions for you.`);
  await runAgent({
    role: agents["review-rules"],
    label: "review-rules",
    cwd: run.worktree,
    mcpServers: runTools({ run: { ...run, yes: false }, by: "review-rules", rules: out }),
  });
  if (!out.approved) throw new Error("the review-rules agent ended without rules you approved; run again to resume the interview");
  saveRules({ repo: run.repo, rules: out.approved });
  return out.approved;
}

function saveRules({ repo, rules }: { repo: string; rules: Rules }): void {
  const text = `# Paths whose change needs a person, and why. Written by the factory's interview; edit freely.\n${toYaml(rules)}`;
  mkdirSync(dirname(rulesFile({ repo })), { recursive: true });
  writeFileSync(rulesFile({ repo }), text);
  // In a VM the checkout is a clone: the host's copy comes from the outbox (FACTORY_STATE is <outbox>/runs).
  if (process.env.FACTORY_STATE) writeFileSync(join(dirname(process.env.FACTORY_STATE), "review-rules.yml"), text);
  line(`Saved ${rules.length} review rule(s) to ${rulesFile({ repo })}: ${rules.map((r) => `${r.id} (${r.globs.length} path pattern${r.globs.length === 1 ? "" : "s"})`).join(", ")}`);
}

// `just review-rules`: the interview on its own, before a first run, from the repo you run it in.
async function main(): Promise<void> {
  const repo = git({ args: ["rev-parse", "--show-toplevel"], cwd: process.cwd() });
  if (existsSync(rulesFile({ repo })) && !process.argv.includes("--force")) {
    console.log(`${rulesFile({ repo })} exists; --force interviews again`);
    return;
  }
  // The raw record (every file the agent read, every search, its prompt) goes here; the terminal gets the findings.
  const dir = join(repo, ".factory", "review-rules-interview");
  mkdirSync(dir, { recursive: true });
  ignoreFactoryDir(repo);
  attach(join(dir, "events.jsonl"));
  console.log(`Full log of the interview: ${join(dir, "trace")}`);
  busy({ stage: "review rules" });
  const run = { repo, worktree: repo, dir, store: dir, slug: "review-rules", yes: false } as Run;
  await interviewRules({ run, agents: loadAgents({ overrides: [] }) });
  idle();
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    idle();
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
