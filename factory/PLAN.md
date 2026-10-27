# Handoff: single-phase factory script

> Source plan for `factory/`. As-built notes and overnight decisions live in `README.md`.

## Goal
A TypeScript script on the Claude Agent SDK that implements ONE phase of a plan, runs my verification loop, and opens one PR.
- Keep it simple: v1 must be usable now.
- I maintain it myself, so readable TS only, no bash.
- Running a whole plan comes later, after this works for one phase.
- Replaces my own /implement-plan skill (in ~/Documents/Development/claude-skills). Read it first and reuse what's useful.

```just
# justfile (factory repo)
phase input phase="" base="main":
    pnpm tsx src/factory.ts "{{input}}" "{{phase}}" --base {{base}}

eval case="":
    pnpm tsx evals/run.ts {{case}}
```
- `input`: a plan file in any format, or a plain prompt
- `phase`: free text as written in the plan ("Phase 2", "auth migration"). If empty, the whole input is one phase.
- `base`: branch to start from. Defaults to main. Lets me stack phases manually for now.

## What done looks like
- I have an agent that implements a phase successfully
- The verification loop is run
- A demo is built
- My attention is brought to the code I should review
- Conventions and guidelines are respected

## Context
- Stack: Next.js, Koa, Capacitor. Repos use different package managers, Makefiles and justfiles.
- Reuse these, don't rebuild them: simplify skill, consult-llm review-panel (Claude + Codex), conventions agent (repo guidelines + existing patterns), Codex verifier (checks acceptance criteria), /visual-pr skill. My skills live in ~/Documents/Development/claude-skills.
- Today a phase takes 8h+, mostly verification.
- Inspiration: https://claude.dev/blog/solving-code-review-at-anthropic/

## Principles
- Must happen every time → code. Needs judgment → agent.
- Agents never decide pass/fail. Exit codes and the script do.
- Any plan format works. The plan isn't locked, but every change to it goes through me.
- Reviewers are read-only: no edit tools.

## Clarifications and plan changes
We often only learn what to build while building it. So:

1. **Pre-flight.** After extracting the phase, an agent reads it plus the code, answers what it can itself (plan, code, ADRs, docs), and asks me the rest in one batch before implementing.
2. **`ask` tool during implementation.** Every question says what was checked and proposes a default.
```ts
ask({
  question: "Soft-delete or hard-delete trucks?",
  checked:  ["plan: Phase 2", "src/trucks/repo.ts", "ADR-012"],
  default:  "soft-delete, matches ADR-012",
  blocking: true,   // changes behavior, scope, data or acceptance criteria
})

async function onAsk(q: Question) {
  if (!q.blocking) {                    // agent proceeds with its default
    logDecision({ ...q, answer: q.default, by: "agent" })
    return q.default
  }
  const answer = await waitForMe(q)     // v1: terminal prompt
  logDecision({ ...q, answer, by: "me" })
  return answer
}
```
3. **Decisions log.** `.factory/decisions.md` holds every answer and assumption. It goes to reviewers, the verifier and /visual-pr, so intended deviations aren't flagged as bugs and I can review the agent's assumptions in the PR.
4. **Acceptance criteria can change**, only with my approval. The verifier always checks the latest version.
5. **Replan exit.** If what it learns invalidates the phase, the agent stops with `replan`: keeps the branch, writes what it found and why, opens no PR.
6. **Plan update.** At the end of the phase, an agent proposes edits to the original plan for later phases. I approve; never applied silently.

## Agents per stage
Every stage runs as its own agent, with model and effort set in config (values are examples):
```yaml
# agents.yml
extract:     { model: haiku,  effort: low }
preflight:   { model: opus,   effort: medium }
implement:   { model: opus,   effort: high }
fix:         { model: sonnet, effort: medium }
simplify:    { model: sonnet, effort: medium }
classify:    [{ model: opus, effort: medium }, { model: codex, effort: medium }]
review:      [{ model: opus, effort: high },   { model: codex, effort: high }]
conventions: { model: sonnet, effort: medium }
verify:      { model: codex,  effort: medium }
demo:        { model: sonnet, effort: low }
pr:          { model: sonnet, effort: low }
```
Per-run override: `--agent implement=opus:high`

## Flow
```ts
// 1. Extract the phase + clarify
const phase = await extractPhase(input, phaseArg)
// { goal, acceptance: string[], context }
// phase not found or ambiguous → exit with a message, don't guess
// no acceptance criteria in plan → agent drafts them, saved to .factory/phase.json
await preflight(phase)                 // answers what it can, asks me the rest in one batch

// 2. Isolated workspace
git(`worktree add ${dir} -b ${branch} ${base}`)
await just("setup", { cwd: dir })

// 3. Implement + verify
const start = git("rev-parse HEAD")
const outcome = await implement(phase, { tools: [ask] })   // fresh context; script commits
if (outcome === "replan") return stopWithFindings()        // keep branch, no PR
await gatesUntilGreen()                // agent fixes; exit code decides
await simplify()
const { risk, reviewMap } = await classify(git(`diff ${start}`))

let from = start
for (let round = 0; round < MAX_ROUNDS; round++) {
  const findings = await Promise.all(
    reviewers(risk).map(r => r(git(`diff ${from}`), phase, decisions))
  )
  const toFix = triage(findings)       // both models agree → fix;
                                       // one model only → other model confirms first
  if (!toFix.length) break
  from = git("rev-parse HEAD")         // next round reviews only the fix
  await fix(toFix)
  await gatesUntilGreen()
}

// 4. Deliver
const demo = await buildDemo(phase)    // runnable with one command, so I can test the flow
const body = await runSkill("/visual-pr", { phase, risk, reviewMap, demo, decisions })
gh(`pr create --base ${base} --head ${branch} --body-file ${body}`)
// HIGH → review map at the top of the PR body, flagged for my review
await proposePlanUpdate(input, decisions)   // I approve; never applied silently
```

## Gates
```just
# justfile per repo: the gate contract
setup:
    pnpm install
typecheck:
    pnpm tsc --noEmit
lint:
    pnpm eslint .
test:
    make test
```
- The script only ever calls these four recipes. Exit code decides.
- Missing recipes → an agent reads the lockfile, Makefile and existing justfile, drafts recipes that wrap the repo's own tools, and I approve.

## Risk classification
```yaml
# .review-rules.yml
- id: tenant-isolation
  why: cross-tenant data access
  globs: [src/tenancy/**]
```
1. Code first: matching globs, dependency or lockfile changes, env or config changes, or 400+ changed lines → HIGH.
2. Then Claude and Codex, independently: same diff and rules, structured output. Each flag must cite a rule id, file and lines. Drop flags with unknown rule ids.
3. Union of all flags, never downgrade, log disagreements.
4. HIGH → full reviewers + review map. LOW → gates + one reviewer.

## Golden set + evals
Golden set: real phases from my repos that I already shipped and reviewed.
```
evals/cases/<id>/
  repo.ref        # commit before the phase
  input.md        # plan or prompt + phase name
  hidden.test.ts  # acceptance tests, never shown to the agent
  expected.yml    # expected risk, rules to flag, seeded convention violations
```
One eval per "done" item:

| Done item | Eval |
|---|---|
| Implements a phase | hidden tests pass |
| Loop is run | log shows every stage, gates green at the end, rounds ≤ cap |
| Demo is built | demo command starts without errors |
| Attention on the right code | classifier vs. my labels; a missed HIGH is the costly error |
| Conventions respected | seeded violations caught, lint clean |

- Labels: past PRs where I left review comments → those spots should have been flagged.
- Classifier evals run on diffs alone, so they're cheap. Rerun on every change to rules or prompts.
- Include ambiguous cases: they should trigger a blocking question, while things answerable from the code shouldn't.
- Start with 3–5 cases. Add a case whenever a real run fails.

## Milestones
1. Golden set (3–5 cases) + `just eval`
2. Extract phase → implement → gates → parallel reviewers → fix → gates → demo → PR via /visual-pr
3. Clarifications: pre-flight, `ask` tool, decisions log, replan exit, plan update proposal
4. Gate recipes + bootstrap
5. Per-stage agent config (agents.yml)
6. Classification + review map, tuned against the golden set
7. Round cap, delta-only re-review, finding cross-check
8. Log each stage's duration to .factory/log.jsonl

## Verify before building
- Does Agent SDK usage count against my Claude subscription? It must.
- How do I call Codex headlessly from TS?
- How do I set model and effort per agent, in the Agent SDK and in Codex?
- How can a running SDK agent ask a question and wait: a custom tool, or the built-in question tool? Can a session resume after the script exits?
- Can consult-llm's models and effort be set per call?
- Does consult-llm review-panel already merge or verify findings? Check its SKILL.md.
- How do I invoke my existing skills through the SDK?

## Later, not now
Running a whole plan (sequential phases, stacked PRs), routing by size to a planning skill, parallel phases, Linear polling (the Ralph pipeline on Hetzner), unattended questions (push notification or Linear comment, then resume the session), turning conventions into lint rules.
