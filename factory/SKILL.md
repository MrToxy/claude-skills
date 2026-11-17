---
name: factory
description: >-
  Runs the factory CLI: implements ONE phase of a plan (or a plain prompt) in an isolated
  worktree, runs the verification loop (gates, simplify, risk classification, Claude + Codex
  review rounds, conventions, acceptance verifier), builds a demo and opens one PR via
  /visual-pr. User-invoked only (Claude Code /factory, pi /skill:factory, Codex $factory):
  <plan-file | "prompt"> ["phase"] [base] [--yes] [--no-pr] [--agent agent=model:effort].
  Also: setup, resume <worktree>, eval [case], status.
disable-model-invocation: true
metadata:
  author: joaopetinga
  version: "0.1.0"
---

# factory

Thin wrapper over the CLI in this directory. The CLI does the work; this skill starts it in
the right place, and reads its results back. Never reimplement a stage here.
Arguments, sandbox rules per agent (Claude Code, pi, Codex) and result files: `CALLING.md`.
Preparing a target repo (gate recipes, conventions files, `.claude/review-rules.yml` + `REVIEW.md`): `SETUP.md`.

## Set up a repo

`setup` / "is this repo ready": follow `SETUP.md` § 6 in the target repo and report each line:
recipes present, gates green on `main`, rule ids, conventions files found, `gh` + Codex logins.
Missing recipes or rules → draft them per `SETUP.md` §§ 1 and 3 and show them to João before
writing anything.

`FACTORY` = the directory this SKILL.md lives in (resolve the symlink: `realpath`).

## Run a phase

1. Target repo = the current repo (`git rev-parse --show-toplevel`). Input = a plan path
   (make it absolute) or the prompt text. Phase = free text as written in the plan; empty
   means the whole input is one phase. Base defaults to `main`; for stacked phases pass the
   previous phase's branch.
2. The run asks blocking questions and approvals on stdin. Start it in an Orca terminal,
   outside your sandbox (`CALLING.md` § Sandbox), and relay its questions to João in this
   session:

   ```
   orca terminal create --worktree path:<repo> --title "factory: <phase>" --json \
     --command "just -f <FACTORY>/justfile phase '<input>' '<phase>' <base> <flags>; echo \"FACTORY_EXIT \$?\""
   ```

   Loop, with `T` = the handle from `create` and `C` = the last cursor answered (empty at first):
   1. `just -f <FACTORY>/justfile wait <T> <C>` — blocks until a prompt or the end. It prints
      `cursor: N`, then the question block (`❓ …` or `── title ── … Apply? [y/N]`) or the run's
      last lines. Claude Code: Bash `run_in_background`; pi and Codex: foreground, longest
      timeout, re-run on timeout.
   2. Last lines contain `FACTORY_EXIT` → the run is over; report (step 3 below).
   3. Ask João with `AskUserQuestion`: a question gets its `default` as option 1
      "(Recommended)"; an approval gets Apply / Reject. pi and Codex: ask in chat.
   4. Run `wait <T>` once more: a different cursor means João answered in the terminal himself;
      go back to 2 with that output. Same cursor →
      `orca terminal send --terminal <T> --text '<answer>' --enter` (empty text = the default;
      approvals: `y` or `n`), set `C` to that cursor, repeat.

   Orca unavailable, or João would rather type in the terminal → give him the `just …` command
   and wait for him to say it is done.
   He said "unattended" / "overnight" / "don't ask me" → add `--yes` and run it in the
   background with its output in a log (`CALLING.md` § Interactive or unattended).
   `--yes` never applies plan updates or gate recipes; blocking questions take the agent's
   default and are marked `by: auto` in the decisions log.
3. When it finishes (`FACTORY_EXIT` from `wait`, or the background notification), report from files,
   never from the terminal scroll:
   - `<worktree>/.factory/result.json` — outcome (`pr` | `no-pr` | `replan` | `failed`),
     PR url, risk, demo command, reason. The path is on the last line: `FACTORY_RESULT <path>`.
   - `log.jsonl` — stages, durations, which failed; each stage's artifact is `<stage>[-N].json`.
   - `questions.jsonl` in the `store` dir from `run.json` — every question asked and who answered,
     the whole plan's; this run's have `phase` = its slug. List its `by: auto` ones, those are João's to confirm.
   - `replan.md` when the outcome is `replan`; `plan-update.md` when a plan update was proposed
     and not applied.

   Worktrees live next to the repo: `<repo>.worktrees/<slug>`, branch `factory/<slug>`.
   Live progress for João: the run prints `ui: http://localhost:4477/#<slug>`; he can answer and steer there too.
   He can also start runs from that page; `status` lists them like any other.

## Resume

`resume <worktree>`: same as Run a phase step 2, with the command
`just -f <FACTORY>/justfile resume '<worktree>'`. Done stages are skipped.

## Evals

From `FACTORY`, outside the sandbox:

| Command | What it does | Cost |
|---|---|---|
| `just eval-check [case]` | golden set sanity: hidden tests fail before, pass after the shipped commit | no agents |
| `just eval-classify [case]` | classifier vs. João's labels on the shipped diff | 2 agents per case |
| `just eval [case]` | full factory run per case (`--yes --no-pr`), hidden tests, scoring | a full phase per case |

Report the summary table; a missed HIGH is the costly error, call it out first.

## Status

`status`: list `factory/*` worktrees of the current repo (`git worktree list`) and,
for each, its `.factory/result.json` outcome and last `log.jsonl` stage.
