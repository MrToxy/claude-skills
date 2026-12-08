import { z } from "zod";

// What each stage of the flow (flow.ts) leaves in .factory/<stage>[-<round>].json. The file is the
// stage's checkpoint: present and valid → the stage is done, and a resumed run reads it instead of running it.

export const CHECKS = ["format", "typecheck", "lint", "build", "test"] as const; // cheapest first
export type Check = (typeof CHECKS)[number];

// commands.json: per run repo, the justfile the gates run in it, and which checks it can hold the phase to.
export const RepoCommands = z.object({
  justfile: z.string(),
  required: z.array(z.enum(CHECKS)).describe("Green at the base, so the phase must keep them green"),
  baselineRed: z.array(z.enum(CHECKS)).describe("Already red at the base: reported, not required"),
});
export type RepoCommands = z.infer<typeof RepoCommands>;
export const Commands = z.record(z.string(), RepoCommands);
export type Commands = z.infer<typeof Commands>;

// A revision of the whole run: each repo's commit sha, by repo name.
const Heads = z.record(z.string(), z.string());

// conventions.json: per run repo, the rules this run enforces, frozen into .factory/conventions/<name>/ with base's own violations.
export const RepoConventions = z.object({
  home: z.string().describe("~/.factory/repos/<owner>/<repo>/conventions, where they were built"),
  rules: z.number().describe("ast-grep rules: the edit hook and the lint gate"),
  semantic: z.number().describe("rules in semantic.md: the prompts and the conventions reviewer"),
  pending: z.array(z.string()).describe("inferred rules not approved yet, unused"),
  dropped: z.array(z.string()).describe("proposed rules the code checks threw out, with why"),
  baseline: z.number().describe("violations base already has; never reported"),
});
export type RepoConventions = z.infer<typeof RepoConventions>;
export const Conventions = z.record(z.string(), RepoConventions);
export type Conventions = z.infer<typeof Conventions>;

// The design note preflight proposes and I approve: what implement builds, evidence captures and verify-done holds it to.
export const Design = z.object({
  approach: z.string().describe("Files touched, the approach, and what existing code it reuses"),
  nonGoals: z.array(z.string()).describe("What this phase deliberately does not do"),
  acceptance: z.array(z.object({
    criterion: z.string().describe("One observable, testable statement; the plan's own verbatim, additions start with (added)"),
    tests: z.array(z.object({ file: z.string(), name: z.string().describe("The test's name as written in the file") })),
    evidence: z.object({
      kind: z.enum(["screenshot", "video", "test", "log"]).describe("screenshot or video when a person sees the result in a UI; test output or a log otherwise"),
      what: z.string().describe("What to capture and how: the page and state, or the command"),
    }),
  })),
  done: z.string().describe("What done means for this phase, beyond the criteria"),
});
export type Design = z.infer<typeof Design>;

// contract.json: per criterion, the evidence the verifier will require at verify-done, written by the verifier from
// the approved design note before any code exists, so the builder can't shape the bar around what was easy to prove.
// asked: how many clauses it found ambiguous, which went to me; open: the questions it still had after my answers.
export const Contract = z.object({
  clauses: z.array(z.object({ criterion: z.string(), requires: z.array(z.string()) })),
  asked: z.number(),
  open: z.array(z.string()),
});
export type Contract = z.infer<typeof Contract>;

// preflight.json: how many open questions the sources answered, how many went to me (the decisions store has
// them), and the design note I approved.
export const Preflight = z.object({ answered: z.number(), asked: z.number(), design: Design });
export type Preflight = z.infer<typeof Preflight>;

// implement.json: the phase's first commit, or the reason it no longer holds.
export const Implemented = z.object({
  start: Heads.describe("Each repo's HEAD before implement: every later diff is from here"),
  head: Heads,
  replan: z.object({ found: z.string(), why: z.string() }).nullable(),
});
export type Implemented = z.infer<typeof Implemented>;

// gates.<after>[-<round>].json, per repo: every required check green, after this many fix agents (one pool for the
// run: a fix may have touched any repo), at this commit.
export const GatesRun = z.record(z.string(), z.object({ green: z.array(z.enum(CHECKS)), fixes: z.number(), head: z.string() }));
export type GatesRun = z.infer<typeof GatesRun>;

// simplify.json, fix-<round>.json: the commit before and after the agent's change.
export const Change = z.object({ before: Heads, after: Heads });
export type Change = z.infer<typeof Change>;

// simplify.json: also what the code checks undid, and why (an unplanned file, lines added, a pin test gone red).
export const Simplified = Change.extend({ undone: z.array(z.string()).default([]) });
export type Simplified = z.infer<typeof Simplified>;

// classify.json
// A repo's review rules: paths whose change needs a person, and why. → review-rules.json, per run repo, with where they came from.
// globs: gitignore-style, from the repo root; a `!glob` takes files back out (`!**/*.test.*` keeps a folder's tests out).
export const Rules = z.array(z.object({
  id: z.string().min(1),
  why: z.string().min(1),
  globs: z.array(z.string().min(1)).refine((globs) => globs.some((g) => !g.startsWith("!")), "needs at least one glob that is not a !exclusion"),
}));
export type Rules = z.infer<typeof Rules>;
export const ReviewRules = z.record(z.string(), z.object({ source: z.enum(["file", "interview"]), rules: Rules }));
export type ReviewRules = z.infer<typeof ReviewRules>;
// Where they live in a repo, from its root: the rules, and the prose for reviewers that imports them.
export const RULES_PATH = ".claude/review-rules.yml";
export const REVIEW_PATH = "REVIEW.md";
// The repo's local harness: a project skill (SKILL.md, FEATURES.md, harness.json, mocks, seeds) that starts, seeds
// and checks the app, usable with or without the factory. Only the local-stack agent edits it (src/guard.ts).
export const VERIFY_PATH = ".claude/skills/verify";

export const Classification = z.object({
  risk: z.enum(["HIGH", "LOW"]),
  flags: z.array(z.object({ rule: z.string(), file: z.string(), lines: z.tuple([z.number(), z.number()]), by: z.string(), why: z.string().optional().describe("The model's own reason; none on a code flag") })),
  disagreements: z.array(z.object({ rule: z.string(), file: z.string(), by: z.string() })),
  reviewMap: z.array(z.object({ file: z.string(), lines: z.tuple([z.number(), z.number()]), rules: z.array(z.string()), why: z.string() })),
});
export type Classification = z.infer<typeof Classification>;

// review-panel's finding format, so reviews read the same as /review-panel.
export const finding = z.object({
  severity: z.enum(["must-fix", "should-fix", "nit"]),
  confidence: z.enum(["high", "medium", "low"]),
  file: z.string(),
  line: z.number(),
  issue_identity: z.string().describe("short kebab-case label two reviewers seeing the same issue would both choose"),
  rationale: z.string(),
  fix: z.string().nullable(),
});
export const Finding = finding.extend({
  by: z.array(z.string()),
  proof: z.object({ file: z.string(), command: z.string() }).optional().describe("A new test red on the reviewed code; the fix must turn it green"),
  dropped: z.string().optional().describe("Why it was not fixed: not reproduced, untestable below must-fix, or rejected"),
});
export type Finding = z.infer<typeof Finding>;

// fix-<round>.json: also how many findings were dropped because they would undo a recorded decision, and the
// proven findings whose test is still red after the fix (the test is removed; the finding goes to the PR).
export const Fixed = Change.extend({ dropped: z.number().default(0), unresolved: z.array(Finding).default([]) }); // defaults: older fix-N.json
export type Fixed = z.infer<typeof Fixed>;

// review-<round>.json: what goes to fix, what a second model rejected, which criteria are unmet.
// An unmet criterion is a fail (something shows it broken) or not-proven (nothing shows it either way: missing,
// skipped or green-on-base evidence), which calls for evidence, not product code. Default: older review-N.json.
export const Review = z.object({
  toFix: z.array(Finding),
  dropped: z.array(Finding),
  unmet: z.array(z.object({ criterion: z.string(), evidence: z.string(), verdict: z.enum(["fail", "not-proven"]).default("fail") })),
  // What each reviewer raised before findings were merged and filtered, and the commits the round read.
  raw: z.array(Finding).optional(),
  reviewed: z.object({ from: Heads, head: Heads }).optional(),
});
export type Review = z.infer<typeof Review>;
export type Unmet = Review["unmet"][number];

// The walkthrough the evidence agent writes, one item per acceptance criterion in the design's order: the steps a
// consumer of the change takes and the named tests, each a command the script then runs. Exit code decides.
const step = z.object({
  say: z.string().describe("What the step does, as the consumer would say it: open the sign-up page, submit the form"),
  command: z.string().describe("One shell command, run from the workspace root (each repo is a folder in it); exit 0 = the step held"),
  capture: z.string().nullable().describe("The file under .factory/evidence/ this command writes (a screenshot, a log), or null"),
});
const namedTest = z.object({
  file: z.string(),
  name: z.string(),
  command: z.string().describe("Runs only this test, from the workspace root, with a reporter that prints each test's name"),
});
const walked = z.object({
  criterion: z.string(),
  kind: Design.shape.acceptance.element.shape.evidence.shape.kind,
  file: z.string().describe("The main capture: one of the steps' capture paths, starting with .factory/evidence/; what a person looks at first"),
  excerpt: z.string().describe("For the person reading the PR: what the capture shows"),
});
export const Walkthrough = z.object({ items: z.array(walked.extend({ steps: z.array(step), tests: z.array(namedTest) })) });

// evidence-<round>.json: the walkthrough as the script ran it, each step and test with its exit code and output tail.
// A step after a red one is not run (code -1). base: a test green here, run again with the phase's product files as
// they were at start; absent when it was red here, or in older evidence-N.json. Defaults: from before the script ran steps.
const ran = { code: z.number(), out: z.string() };
export const Evidence = z.object({
  items: z.array(walked.extend({ steps: z.array(step.extend(ran)).default([]), tests: z.array(namedTest.extend({ ...ran, base: z.object(ran).optional() })).default([]) })),
});
export type Evidence = z.infer<typeof Evidence>;

// local-stack.json: the harness the phase runs on, what the phase needs from it, and the script's proof run.
// harness null: the phase needs nothing running (every criterion is proven by a test). repo: the run repo whose
// .claude/skills/verify the harness is; null with no harness.
export const LocalStack = z.object({
  harness: z.string().nullable(),
  repo: z.string().nullable().default(null).describe("The run repo whose verify harness this is"),
  needs: z.array(z.object({
    need: z.string(),
    status: z.enum(["covered", "built", "gap"]).describe("covered: a FEATURES.md line had it; built: you added it; gap: still missing"),
    feature: z.string().describe("The FEATURES.md line that covers it, or what is missing"),
  })),
  proof: z.object({ code: z.number(), verdict: z.string(), report: z.string(), red: z.array(z.string()) }).nullable(),
  recipes: z.array(z.object({
    need: z.string().describe("A built need, its text as in needs"),
    recipe: z.string().nullable().describe("The recipe you added or updated for it, as recipes/<file>.md; null when no other repo could reuse it"),
    why: z.string().describe("What the recipe now holds; or, with no recipe, why nothing here is reusable"),
  })).default([]),
  changed: z.array(z.string()).describe("Harness and recipe files this stage added or changed"),
});
export type LocalStack = z.infer<typeof LocalStack>;

// demo.json
export const Demo = z.object({ command: z.string(), howToTest: z.array(z.string()), starts: z.boolean(), output: z.string() });
export type Demo = z.infer<typeof Demo>;

// pr.json: one PR per changed repo, in --repo order, each saved as it opens.
export const Pr = z.object({ prs: z.array(z.object({ repo: z.string(), url: z.string() })) });
export type Pr = z.infer<typeof Pr>;

// plan-update.json: the edits proposed to later phases, and whether I applied them.
// plan: the plan file the host writes on a yes (the VM mounts it read-only).
export const PlanUpdate = z.object({ summary: z.array(z.string()), applied: z.boolean(), plan: z.string().optional() });
