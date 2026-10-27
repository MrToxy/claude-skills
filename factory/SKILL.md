---
name: factory
description: >-
  Runs the factory CLI: implements ONE phase of a plan (or a plain prompt) in an isolated
  worktree, runs the verification loop (gates, simplify, risk classification, Claude + Codex
  review rounds, conventions, acceptance verifier), builds a demo and opens one PR via
  /visual-pr. User-invoked only: /factory <plan-file | "prompt"> ["phase"] [--base <branch>]
  [--yes] [--no-pr] [--agent stage=model:effort]. Also: /factory eval [case], /factory status.
disable-model-invocation: true
metadata:
  author: joaopetinga
  version: "0.1.0"
---

# factory

Thin wrapper over the CLI in this directory. The CLI does the work; this skill starts it in
the right place, and reads its results back. Never reimplement a stage here.

`FACTORY` = the directory this SKILL.md lives in (resolve the symlink: `realpath`).

## Run a phase

1. Target repo = the current repo (`git rev-parse --show-toplevel`). Input = a plan path
   (make it absolute) or the prompt text. Phase = free text as written in the plan; empty
   means the whole input is one phase. Base defaults to `main`; for stacked phases pass the
   previous phase's branch.
2. The run asks blocking questions and approvals on stdin, so it needs a terminal João can
   type in. Start it in an Orca terminal (Bash with the sandbox disabled: Orca's socket,
   network, and writes outside the cwd are all blocked by the sandbox):

   ```
   orca terminal create --worktree path:<repo> --title "factory: <phase>" --focus --json \
     --command "just -f <FACTORY>/justfile phase '<input>' '<phase>' <base> <flags>"
   ```

   Orca unavailable → give João the same `just …` command to run in his own terminal, then stop.
   He said "unattended" / "overnight" / "don't ask me" → add `--yes` and run it with Bash
   in the background instead (sandbox disabled, timeout 600000; no Orca terminal needed).
   `--yes` never applies plan updates or gate recipes; blocking questions take the agent's
   default and are marked `by: auto` in the decisions log.
3. When it finishes (terminal exit, or the background notification), report from files,
   never from the terminal scroll:
   - `<worktree>/.factory/result.json` — outcome (`pr` | `no-pr` | `replan` | `failed`),
     PR url, risk, demo command, reason. The path is on the last line: `FACTORY_RESULT <path>`.
   - `log.jsonl` — stages, durations, which failed.
   - `decisions.md` — every question asked and who answered; list the `by: auto` ones,
     those are João's to confirm.
   - `replan.md` when the outcome is `replan`; `plan-update.md` when a plan update was proposed
     and not applied.

   Worktrees live next to the repo: `<repo>.worktrees/<slug>`, branch `factory/<slug>`.

## Evals

From `FACTORY` (sandbox disabled):

| Command | What it does | Cost |
|---|---|---|
| `just eval-check [case]` | golden set sanity: hidden tests fail before, pass after the shipped commit | no agents |
| `just eval-classify [case]` | classifier vs. João's labels on the shipped diff | 2 agents per case |
| `just eval [case]` | full factory run per case (`--yes --no-pr`), hidden tests, scoring | a full phase per case |

Report the summary table; a missed HIGH is the costly error, call it out first.

## Status

`/factory status`: list `factory/*` worktrees of the current repo (`git worktree list`) and,
for each, its `.factory/result.json` outcome and last `log.jsonl` stage.
