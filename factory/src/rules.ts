import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { z } from "zod";
import { loadAgents, runAgent, skillBody, type Agents } from "./agents.ts";
import { REVIEW_PATH, Rules, RULES_PATH } from "./artifacts.ts";
import { attach, busy, idle, line } from "./ledger.ts";
import { git, setupFile } from "./shell.ts";
import type { Repo } from "./repos.ts";
import { runTools, type Run } from "./state.ts";
import { gitExclude, ignoreFactoryDir } from "./vm.ts";

// The repo's review rules: the paths whose change needs a person, and why, in .claude/review-rules.yml; REVIEW.md
// is the prose for reviewers that imports them. Untracked (git-excluded) in the main checkout until the team commits
// them; once committed, base's copy is the one read, never the run's branch. A VM gets copies (vm/enter.sh) and
// sends ones it wrote back through its outbox (vm.ts deliver).
export function rulesFile({ repo }: { repo: string }): string {
  return join(repo, RULES_PATH);
}

// The rules for a run on `base`, or null when the repo has none yet. A file that is unreadable or misshapen stops
// the run, rather than classifying with no rules and calling a sensitive change LOW.
export function loadRules({ repo, base }: { repo: string; base: string }): Rules | null {
  moveLegacyRules({ repo });
  const text = setupFile({ repo, base, path: RULES_PATH });
  if (text == null) return null;
  const parsed = Rules.safeParse(parseYaml(text) ?? []);
  if (!parsed.success) throw new Error(`${RULES_PATH} is not a list of { id, why, globs }: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

// Rules from before the move to .claude/: .factory/review-rules.yml goes to the new path once, the first time it is
// looked for.
export function moveLegacyRules({ repo }: { repo: string }): void {
  const legacy = join(repo, ".factory", "review-rules.yml");
  if (!existsSync(legacy) || existsSync(rulesFile({ repo }))) return;
  mkdirSync(dirname(rulesFile({ repo })), { recursive: true });
  renameSync(legacy, rulesFile({ repo }));
  gitExclude({ dir: repo, pattern: `/${RULES_PATH}` });
  line(`Moved ${legacy} to ${rulesFile({ repo })}`);
}

// The first run on a repo: the agent reads it, asks me what only I know, and shows me the rules and REVIEW.md until
// I approve. Asked even on --yes: without them classify has nothing to go on, and they are set once per repo.
export async function interviewRules({ run, agents, repo }: { run: Run; agents: Agents; repo: Repo }): Promise<Rules> {
  const out: { approved?: { rules: Rules; review: string } } = {};
  line(`No review rules for ${repo.name} yet: reading the repo to draft them, then a few questions for you.`);
  await runAgent({
    role: agents["review-rules"],
    label: `review-rules:${repo.name}`,
    cwd: join(run.workspace, repo.name),
    vars: { skill: skillBody({ name: "review-rules" }) },
    mcpServers: runTools({ run: { ...run, yes: false }, by: "review-rules", rules: out }),
  });
  if (!out.approved) throw new Error("the review-rules agent ended without rules you approved; run again to resume the interview");
  saveRules({ repo, ...out.approved });
  return out.approved.rules;
}

// Into the repo's main checkout (in a VM, its clone), git-excluded. In a VM the host's copy comes from the outbox
// (FACTORY_STATE is <outbox>/runs), per repo.
function saveRules({ repo: { name, host: repo }, rules, review }: { repo: Repo; rules: Rules; review: string }): void {
  const files = {
    [RULES_PATH]: `# Paths whose change needs a person, and why. Written by the review-rules interview; edit freely.\n${toYaml(rules)}`,
    [REVIEW_PATH]: review,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    gitExclude({ dir: repo, pattern: `/${path}` });
    if (!process.env.FACTORY_STATE) continue;
    const sent = join(dirname(process.env.FACTORY_STATE), "rules", name);
    mkdirSync(sent, { recursive: true });
    writeFileSync(join(sent, basename(path)), text);
  }
  line(`Saved ${rules.length} review rule(s) to ${rulesFile({ repo })} and reviewer notes to ${join(repo, REVIEW_PATH)}: ${rules.map((r) => `${r.id} (${r.globs.length} path pattern${r.globs.length === 1 ? "" : "s"})`).join(", ")}`);
}

// `just review-rules`: the interview on its own, before a first run, from the repo you run it in.
/**
 * The raw record (every file the agent read, every search, its prompt) goes here; the terminal gets the findings.
 */
async function main(): Promise<void> {
  const repo = git({ args: ["rev-parse", "--show-toplevel"], cwd: process.cwd() });
  if (!process.argv.includes("--force") && loadRules({ repo, base: "HEAD" })) {
    console.log(`${RULES_PATH} exists; --force interviews again`);
    return;
  }
  const dir = join(repo, ".factory", "review-rules-interview");
  mkdirSync(dir, { recursive: true });
  ignoreFactoryDir(repo);
  attach(join(dir, "events.jsonl"));
  console.log(`Full log of the interview: ${join(dir, "trace")}`);
  busy({ stage: "review rules" });
  const target: Repo = { name: basename(repo), host: repo, base: "HEAD", branch: "" };
  const run = { workspace: dirname(repo), repos: [target], dir, store: dir, slug: "review-rules", yes: false } as Run;
  await interviewRules({ run, agents: loadAgents({ overrides: [] }), repo: target });
  idle();
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    idle();
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
