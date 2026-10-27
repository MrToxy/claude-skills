# factory

Implements ONE phase of a plan, runs the verification loop, builds a demo, opens one PR.
TypeScript on the Claude Agent SDK + the Codex CLI. Plan: [`PLAN.md`](PLAN.md).

## Install

```sh
cd ~/Documents/Development/claude-skills/factory && pnpm install
ln -s ~/Documents/Development/claude-skills/factory ~/.claude/skills/factory   # the /factory skill
```

Needs: `just`, `gh` (logged in to the account that can push to the target repo), `codex`
(logged in), Claude Code logged in with your subscription. `ANTHROPIC_API_KEY` is stripped
from every agent's env, and a run aborts if a session reports any other key source.

## Run a phase

From the target repo:

```sh
just -f ~/Documents/Development/claude-skills/factory/justfile phase docs/plans/kanban.md "Phase 2"
just -f …/factory/justfile phase docs/plans/kanban.md "Phase 3" factory/phase-2-…   # stack on phase 2
just -f …/factory/justfile phase "Add a soft-delete to trucks"                     # a plain prompt
```

Or `/factory docs/plans/kanban.md "Phase 2"` from Claude Code. It opens the run in an Orca
terminal so you can answer its questions.

| Arg / flag | Meaning |
|---|---|
| `input` | plan file (any format) or a prompt |
| `phase` | as written in the plan; `""` = the whole input is one phase |
| `base` | branch to start from (default `main`) |
| `--agent stage=model:effort` | per-run override, repeatable; arrays: `review=opus:high,codex:high` |
| `--yes` | nobody at the terminal: blocking questions take the agent's default (`by: auto`); plan updates and gate recipes are proposed, never applied |
| `--no-pr` | everything except push + PR |
| `--max-rounds N` | review/fix rounds (default 3) |

TODO: fill from the smoke run.

## What a run does

```
extract phase ── not found / ambiguous → exit, no worktree
worktree <repo>.worktrees/<slug>, branch factory/<slug>
gates:prepare   justfile recipes (drafted + approved if missing), just setup, baseline
preflight       answers what the code answers, asks you the rest in one batch
implement       ask / propose_acceptance / replan tools; script commits
gates           typecheck, lint, test — fix agent until green (exit code decides)
simplify        /simplify skill, then gates
classify        globs + deps + config + size (code), then Claude and Codex (union) → risk, review map
review × N      reviewers on the delta, conventions-reviewer, Codex verifier on the latest criteria
                agreed → fix; one model only → the other confirms first; then gates
demo            one command in .factory/demo/, checked to start
pr              push, gh pr create, /visual-pr body, attention block on top (draft if anything is unresolved)
plan-update     proposed edits to later phases; applied only on your yes
```

Everything the run knows is in `<worktree>/.factory/` (git-ignored): `result.json`,
`log.jsonl` (stage durations), `decisions.md`, `questions.jsonl`, `phase.json`,
`classify.json`, `review-N.json`, `demo.json`, `replan.md`, `plan-update.md`.

## Configuration

- `agents.yml` — model + effort per stage. `codex` = Codex CLI with its configured model
  (`~/.codex/config.toml`); `codex:<model>` picks one.
- Target repo `justfile` — the gate contract: `setup`, `typecheck`, `lint`, `test`.
- Target repo `.review-rules.yml` — `[{ id, why, globs }]`; flags must cite these ids.

## Evals

```sh
just eval-check            # golden set sanity, no agents
just eval-classify [case]  # classifier vs. labels, cheap
just eval [case]           # full run per case
```

See [`evals/CONTRACT.md`](evals/CONTRACT.md).

## Verify-before-building answers

TODO

## Overnight decisions

TODO
