# Calling the factory from an agent

One CLI, one skill (`SKILL.md` in this directory) shared by Claude Code, pi and Codex.
The agent's job is to start the CLI in the right place and read its result files back. It
never reimplements a stage.

## Install the skill

The links resolve through the main checkout, so merge `MrToxy/factory` first.

```sh
F=~/Documents/Development/claude-skills/factory
(cd $F && pnpm install)
ln -s $F ~/.claude/skills/factory                  # Claude Code
ln -s $F ~/.agents/skills/factory                  # pi (reads ~/.agents/skills)
ln -s ../../.agents/skills/factory ~/.codex/skills/factory   # Codex, same pattern as your other skills
```

## Invoke it

| Agent | Explicit call | Notes |
|---|---|---|
| Claude Code | `/factory docs/plans/kanban.md "Phase 2"` | `disable-model-invocation: true`: only an explicit call runs it |
| pi | `/skill:factory docs/plans/kanban.md "Phase 2"` | arguments after the name are passed through as the request |
| Codex | `$factory docs/plans/kanban.md "Phase 2"` | or pick it from `/skills` |

All three run the same command from the target repo:

```sh
just -f <factory>/justfile phase <input> [phase] [base] [flags…]
```

`<factory>` = the skill directory with the symlink resolved (`realpath`).

## Arguments

| Position / flag | Value | Default | Example |
|---|---|---|---|
| `input` | plan file (any format; absolute path is safest) or prompt text | required | `docs/plans/kanban.md`, `"Add soft-delete to trucks"` |
| `phase` | the phase as the plan writes it; `""` = the whole input is one phase | `""` | `"Phase 2"`, `"auth migration"` |
| `base` | branch to start from; pass the previous phase's branch to stack | `main` | `factory/phase-2-kanban-20261027101500` |
| `--yes` | nobody at the terminal: blocking questions take the agent's default (`by: auto`); plan updates and gate recipes are proposed, never applied | off | |
| `--no-pr` | everything except push + PR | off | |
| `--agent <agent>=model:effort` | per-run model override, repeatable; comma list for multi-model agents | `agents/*.md` | `--agent implement=opus:max --agent review=opus:high,codex:high` |
| `--budget <time>` | working-time budget (wall clock minus waits on answers); reached → agents stopped mid-call, run stops; `just resume <vm> --budget <higher>` continues (cut Claude sessions resume) | none | `3h`, `90m`, `2h30m` |
| `--max-rounds N` | cap on review/fix rounds, ≥ 1; round 2+ only when the fix strayed outside the findings' files | `3` | |
| `--repo <path>` | target repo when not run from inside it | cwd | |

Agents for `--agent` (one file each in `agents/`): `extract bootstrap preflight implement fix-gate fix
simplify-net simplify classify review prove confirm tiebreak conventions verify evidence demo pr plan`; `confirm` follows `review`'s models; prove, simplify-net, simplify and fix need a Claude model (they run write hooks). Models: Claude aliases or ids (`opus`, `sonnet`, `haiku`,
`claude-opus-5-5`), `codex` (Codex's configured default), `codex:<model>`.

GitHub account: push and PR go through the host's bastion, as whatever `gh` is logged in as on the Mac. For an org that needs another
account, prefix the command: `GH_TOKEN=$(gh auth token --user joaottc) just -f …`.

## Interactive or unattended

The run asks blocking questions (`❓ … answer (enter = default)`) and approvals (`[y/N]`) on
stdin. An agent's shell tool can't answer those, so pick one:

1. **Interactive (default)**: open it in an Orca terminal; the agent relays each question to
   you in its own session and types your answer into the terminal. You can also type there
   yourself.
   ```sh
   orca terminal create --worktree path:<repo> --title "factory: <phase>" --json \
     --command "just -f <factory>/justfile phase '<input>' '<phase>' <base>; echo \"FACTORY_EXIT \$?\""
   just -f <factory>/justfile wait <terminal> [<cursor answered>]   # blocks until a prompt or FACTORY_EXIT
   orca terminal send --terminal <terminal> --text '<answer>' --enter
   ```
   `wait` prints `cursor: N`, then the question block or the run's last lines. A question answered on the
   progress page moves the cursor too (the terminal prints `answered on the page: …`). Before `send`,
   run `wait` again: an unchanged cursor means nobody answered in the terminal meanwhile. Pass
   the answered cursor to the next `wait` so it skips that prompt. Loop in `SKILL.md` step 2.
   No Orca: the agent prints the `just …` command and you run it in your own terminal.
2. **Unattended** (you said "overnight", "don't ask me"): add `--yes`, run in the background,
   write the output to a log:
   ```sh
   nohup just -f <factory>/justfile phase '<input>' '<phase>' <base> --yes > <log> 2>&1 &
   ```
   Done when the log's last line starts with `FACTORY_RESULT `. A run takes 15–60 min.

## Resume a stopped run

Crash, sleep, kill, or `outcome: failed` you fixed by hand: `just -f <factory>/justfile resume <vm>` from the repo (the VM name is in the run's last lines)
(same terminal rules as `phase`), or Resume on the progress page (`http://localhost:4477`). Stages with an
artifact are skipped; the one cut short resumes its Claude sessions or restarts from the commit it began on.
`README.md` § Recovery lists what is not handled yet.

A run can also be started and steered from the progress page (`README.md` § Progress page); those are João's,
not yours to drive.

## Sandbox, per agent

The run needs network (Claude, Codex, npm registry, GitHub), writes outside the repo (the
worktree is a sibling: `<repo>.worktrees/<slug>`), and Orca's socket.

| Agent | What to do |
|---|---|
| Claude Code | every factory/orca command with the Bash sandbox disabled (`dangerouslyDisableSandbox: true`); in the foreground, `timeout: 600000`; long runs `run_in_background: true` |
| Codex | its `workspace-write` sandbox blocks network and writes outside the repo: approve escalation when it asks, or start Codex with `-s danger-full-access` for the session |
| pi | no sandbox by default; nothing to do. Under a container or sandbox extension, allow the same three things |

## Read the result

Report from files, never from terminal scroll. The last stdout line is
`FACTORY_RESULT <worktree>/.factory/result.json`.

| File | Look at |
|---|---|
| `result.json` | `outcome` (`pr` \| `no-pr` \| `replan` \| `failed`), `prUrl`, `risk`, `demo.command`, `reason`, `gates.baselineRed` |
| `questions.jsonl` in `run.json` `store` | the plan's questions + who answered; this run's have `phase` = its slug; the `by: auto` ones are yours to confirm |
| `log.jsonl` | one line per stage run: `stage`, `ms`, `ok`, `round` |
| `<stage>[-N].json` | each stage's artifact; schema in `src/artifacts.ts` |
| `review-N.json` | findings fixed per round; `unmet` acceptance criteria |
| `replan.md` | why the phase no longer holds (outcome `replan`) |
| `plan-update.md` | proposed plan edits that were not applied |

A good report from the calling agent: outcome + PR link, the `by: auto` decisions, unmet
criteria or unresolved findings, the demo command. Then stop: the PR is the hand-off.

## Status of earlier runs

```sh
git worktree list | grep factory/      # one worktree per run
cat <worktree>/.factory/result.json
tail -1 <worktree>/.factory/log.jsonl
```

Or the progress page: `just -f <factory>/justfile ui`, then `http://localhost:4477`.

## Evals

From `<factory>`, sandbox off: `just eval-check`, `just eval-classify [case]`, `just eval [case]`.
See `README.md` § Evals.
