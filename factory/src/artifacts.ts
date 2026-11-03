import { z } from "zod";

// What each stage of the flow (flow.ts) leaves in .factory/<stage>[-<round>].json. The file is the
// stage's checkpoint: present and valid → the stage is done, and a resumed run reads it instead of running it.

export const CHECKS = ["format", "typecheck", "lint", "build", "test"] as const; // cheapest first
export type Check = (typeof CHECKS)[number];

// commands.json: the justfile the gates run, and which checks it can hold the phase to.
export const Commands = z.object({
  justfile: z.string(),
  required: z.array(z.enum(CHECKS)).describe("Green at the base, so the phase must keep them green"),
  baselineRed: z.array(z.enum(CHECKS)).describe("Already red at the base: reported, not required"),
});
export type Commands = z.infer<typeof Commands>;

// conventions.json: the rules this run enforces, frozen into .factory/conventions/ with base's own violations.
export const Conventions = z.object({
  home: z.string().describe("~/.factory/repos/<owner>/<repo>/conventions, where they were built"),
  rules: z.number().describe("ast-grep rules: the edit hook and the lint gate"),
  semantic: z.number().describe("rules in semantic.md: the prompts and the conventions reviewer"),
  pending: z.array(z.string()).describe("inferred rules not approved yet, unused"),
  dropped: z.array(z.string()).describe("proposed rules the code checks threw out, with why"),
  baseline: z.number().describe("violations base already has; never reported"),
});
export type Conventions = z.infer<typeof Conventions>;

// preflight.json: how many open questions the sources answered and how many went to me (the decisions store has them).
export const Preflight = z.object({ answered: z.number(), asked: z.number() });

// implement.json: the phase's first commit, or the reason it no longer holds.
export const Implemented = z.object({
  start: z.string().describe("HEAD before implement: every later diff is from here"),
  head: z.string(),
  replan: z.object({ found: z.string(), why: z.string() }).nullable(),
});
export type Implemented = z.infer<typeof Implemented>;

// gates.<after>[-<round>].json: every required check green, after this many fix agents.
export const GatesRun = z.object({ green: z.array(z.enum(CHECKS)), fixes: z.number(), head: z.string() });

// simplify.json, fix-<round>.json: the commit before and after the agent's change.
export const Change = z.object({ before: z.string(), after: z.string() });
export type Change = z.infer<typeof Change>;

// fix-<round>.json: also how many findings were dropped because they would undo a recorded decision.
export const Fixed = Change.extend({ dropped: z.number().default(0) }); // default: fix-N.json from before decisions
export type Fixed = z.infer<typeof Fixed>;

// classify.json
export const Classification = z.object({
  risk: z.enum(["HIGH", "LOW"]),
  flags: z.array(z.object({ rule: z.string(), file: z.string(), lines: z.tuple([z.number(), z.number()]), by: z.string() })),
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
export const Finding = finding.extend({ by: z.array(z.string()) });
export type Finding = z.infer<typeof Finding>;

// review-<round>.json: what goes to fix, what a second model rejected, which criteria are unmet.
export const Review = z.object({
  toFix: z.array(Finding),
  dropped: z.array(Finding),
  unmet: z.array(z.object({ criterion: z.string(), evidence: z.string() })),
});
export type Review = z.infer<typeof Review>;
export type Unmet = Review["unmet"][number];

// demo.json
export const Demo = z.object({ command: z.string(), howToTest: z.array(z.string()), starts: z.boolean(), output: z.string() });
export type Demo = z.infer<typeof Demo>;

// pr.json
export const Pr = z.object({ url: z.string() });

// plan-update.json: the edits proposed to later phases, and whether I applied them.
export const PlanUpdate = z.object({ summary: z.array(z.string()), applied: z.boolean() });
