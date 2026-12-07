# factory

Implements ONE phase of a plan over one or more repos, runs the verification loop, builds a demo, opens one PR per
repo it changed.
TypeScript on the Claude Agent SDK + the Codex CLI. Plan: [`PLAN.md`](PLAN.md).

## Install

```sh
cd ~/Documents/Development/claude-skills/factory && pnpm install
ln -s ~/Documents/Development/claude-skills/factory ~/.claude/skills/factory   # Claude Code; pi + Codex: CALLING.md
```

Needs: `just`, Docker (builds the VM image), [microsandbox](https://github.com/superradcompany/microsandbox)
(`brew install superradcompany/tap/microsandbox`; Apple Silicon or Linux with KVM), and the tokens in [VM](#vm).
`ANTHROPIC_API_KEY` is stripped from every agent's env, and a run aborts if a session reports any other key source.

## VM

Every run is one microsandbox VM (`src/vm.ts`, image `vm/Dockerfile`, entry `vm/enter.sh`): the factory, agents,
gates, the repo's harness, Docker and Chromium all run inside it, as the `node` user, with no Claude sandbox.

- **Credentials**: none enter the VM. Claude's token is a microsandbox secret: the VM sees a placeholder, swapped
  for the real value only on requests to `api.anthropic.com` (sent anywhere else → 403). Kept in Keychain:

  ```sh
  claude setup-token                                              # in your own terminal, not through an agent
  security add-generic-password -U -s factory-claude -a factory -w  # paste it at the prompt
  ```
- **GitHub**: through the bastion only (`src/bastion.ts`), with the Mac's `gh` login; not logged in → `--no-pr`.
  The VM's `gh` is a shim (`vm/gh`) that sends each call through the outbox to the bastion of the repo it runs in (`bastion/<repo>/<id>.req`, answered in
  `.res`, both kept as the run's GitHub log). Deny by default; allowed, on the run's own PR and branch only:
  `pr view|diff|checks|create|edit (title, body)|comment|ready`, `run list|view|rerun --failed` on the run's branch,
  `api` GET of the PR's comments, reviews and files, and replies to its review comments. Never a merge, close,
  reopen, base change, GraphQL, or another repo. `git push origin` in the VM lands in the outbox; the host pushes
  only `factory/<slug>`, fast-forward only, before each call. Tests: `just test`.
- **Reads** (read-only): each run repo at `/host/repos/<name>` (cloned inside, to `/work/.clones/<name>`), the plan
  file's folder, the factory, `~/.claude/{CLAUDE.md,agents,skills}` and `~/.codex/config.toml` copied per run (never
  settings.json, credentials or transcripts), each repo's `.claude/skills/verify/` (the harness, untracked: copied
  once; tracked: in the clone). **Writes**: the plan stores (`~/.factory/plans/`, `prompts/`) and the run's outbox
  `~/.factory/vms/<vm>/`: `git/<name>.git` (each repo's factory branches, fetched into it when the run exits),
  `runs/<slug>/` (the workspace's `.factory/`), `repos.json` (the run's repos and bases, for a resume). A plan update
  you approve in the VM is written to the plan file by the launcher.
- **Network**: public internet; not the Mac's services or the LAN.
- **Lifetime**: one VM per run (`factory-<stamp>`), removed after a `no-pr` run, stopped otherwise (disk kept, an
  opened PR's too): `just resume <vm>` starts it again. Discard: `msb rm <vm>`.
- **Size**: `--vm-cpus 6 --vm-memory 12G` by default.
- **Codex**: on my ChatGPT subscription. The access token in the Mac's `~/.codex/auth.json` (10 days; Codex on the
  Mac refreshes it) is a secret for `chatgpt.com`; the VM's Codex config uses a custom provider (`chatgpt-swap`) that
  sends it from the env as a bearer token, with no `auth.json` in the VM, so nothing there refreshes it. Under 12 h
  left → the launcher says to run `codex` on the Mac first; not logged in → Codex agents fail, pass
  `--agent classify=opus:medium --agent review=opus:high --agent verify=opus:medium`.

## Run a phase

A run's repos come from the projects folder, `~/factory/projects/` (`FACTORY_PROJECTS`): each entry a clone, or a
link to a checkout, of one GitHub repo, named by its path from the entries' common ancestor (`websites/server`).
`just -f …/factory/justfile project add <github-url|path>` adds one; `project ls` lists them.

```sh
just -f ~/Documents/Development/claude-skills/factory/justfile phase ~/plans/kanban.md "Phase 2"   # the repos agent picks, you approve
just -f …/factory/justfile phase ~/plans/kanban.md "Phase 3"                     # same repos as phase 2, each on phase 2's branch
just -f …/factory/justfile phase "Add a soft-delete to trucks" "" --repo bisondesk --base develop   # a plain prompt, one repo
```

Without `--repo`, a no-tools agent on the Mac reads the plan and the folder's entries and proposes the repos, each with
its base, for your yes (any other answer: the names to use instead). `--yes`, no terminal, or the same repos as the
plan's last phase take the proposal. A phase that names a repo outside the run stops, naming the `--repo` to add. Each
run is a workspace, `<slug>/` with one worktree per repo, all on `factory/<slug>`; a repo the phase leaves unchanged
gets no commit and no PR.

Or from an agent: `/factory …` (Claude Code), `/skill:factory …` (pi), `$factory …` (Codex).
It opens the run in an Orca terminal and asks you its questions in the agent's session. Install, arguments,
sandbox rules per agent: [`CALLING.md`](CALLING.md). Preparing a repo (gates, conventions,
risk rules): [`SETUP.md`](SETUP.md).

| Arg / flag | Meaning |
|---|---|
| `input` | plan file (any format) or a prompt |
| `phase` | as written in the plan; `""` = the whole input is one phase |
| `--repo <name\|path>` | a projects-folder entry the run changes, repeatable, in merge order (an SDK before its consumers); none → the repos agent picks |
| `--base [name=]branch` | a repo's base, repeatable: `name=branch` for that repo, a plain branch for every repo that has it; default: the branch the plan's previous phase left in the repo, else `main` |
| `--agent <agent>=model:effort` | per-run model override of `agents/<agent>.md`, repeatable; arrays: `review=opus:high,codex:high` |
| `--yes` | nobody at the terminal: blocking questions take the agent's default (`by: auto`); plan updates and gate recipes are proposed, never applied |
| `--no-pr` | everything except push + PR |
| `--budget 3h` | working-time budget (wall clock minus waits on your answers, kept across resumes in `.factory/clock.json`); reached → running agents stopped mid-call, run stops. Continue: `just resume <vm> --budget 4h`. Default: none |
| `--max-rounds N` | cap on review rounds (default 3); every round's findings get a fix, and the next round reviews what that fix changed outside tests |

A run prints each stage (`▶ implement`, `✓ just test`, tool calls, Claude session ids) and
ends with:

```
workspace: /work/soft-delete-trucks-202610270800
branch:    factory/soft-delete-trucks-202610270800
outcome:   pr            # pr | no-pr | replan | failed
pr:        https://github.com/…/bisondesk/pull/812
pr:        https://github.com/…/bisondesk-client/pull/430
FACTORY_RESULT …/.factory/result.json
```

Questions arrive on the terminal as `❓ question / checked / default`; press enter to take
the default. Approvals (gate recipes, acceptance-criteria changes, plan updates) are `[y/N]`.
Either can also be answered on the progress page; the first answer wins.

## Progress page

`http://localhost:4477` (`FACTORY_UI_PORT`): every run on this machine, its stages with their checks and
artifacts, the ledger, decisions and agents. It runs on the Mac, never in a VM: a launcher starts it when it is not up
(the run prints `ui: https://factory.localhost/#<slug>`); `just ui` starts it by hand at `https://factory.localhost`
(portless; the first time asks for sudo). Runs are listed from `~/.factory/runs.jsonl` (`FACTORY_HOME`): each VM
launcher registers its outbox, whose `runs/<slug>/` is the run's `.factory/` (a link in the VM), so the page reads it
live, its answers and steer messages reach the run, and a run is alive while its launcher is. From the page:

- **New run**: same as `just phase` (repo, plan or prompt, phase, base, agent overrides, no PR). It shows under
  Starting while the phase is extracted, then opens; a start that dies first shows its log
  (`~/.factory/launches/<id>.log`). With no terminal, its questions wait on the page.
- **Steer**: a message for the Claude agents working now, or the one an `@` in it names (the picker lists only
  live ones), read once their running tool calls finish. To all with none live → the next Claude agent gets it;
  to an `@` agent that has ended → refused. Each one is kept in the run's `steer.md`, which later agents of the
  phase read; later phases don't, unless an agent records it with `decide`.
  Codex agents take one prompt and never get one.
- Answer open questions; resume a stopped run.

Outcomes:
- `pr`: opened. Draft when an acceptance criterion is unmet or findings are left after the last round.
- `replan`: the agent found the phase no longer holds. Branch kept, `.factory/replan.md` says why, no PR.
- `failed`: a gate stayed red after 3 fix attempts, or a stage crashed. `reason` in `result.json`; branch kept.

The bastion's push and PR use whatever `gh` is logged in as on the Mac. For TheTruckCompany repos:
`GH_TOKEN=$(gh auth token --user joaottc) just -f … phase …`.

## What a run does

Read top-down in `buildPhase` (`src/flow.ts`). Each stage writes an artifact (schema in `src/artifacts.ts`),
and the script checks it before the next stage starts ("agent proposes, code disposes"):

```
extract phase ── not found / ambiguous / names a repo outside the run → exit, no workspace
workspace <slug>/<name> per repo, branch factory/<slug> in each; per-repo stages (commands, review-rules, conventions) write { <name>: … }
stage             artifact                 checked
commands          commands.json            justfile exists, each required recipe (`just --show`); drafted + approved if missing; baseline
review-rules      review-rules.json        `.claude/review-rules.yml` read once, from base if committed there, else the main checkout (unreadable or misshapen → fails); absent → the review-rules agent (the `review-rules` skill) reads the repo, asks you (even on --yes), propose_rules (rules + REVIEW.md) until you approve; both saved git-excluded in the main checkout (a VM run sends them back through its outbox)
conventions       conventions.json         rules frozen in .factory/conventions/ with base's violations; rebuilt when inputs changed (SETUP.md § 2)
preflight         preflight.json           every answered + asked question is recorded, every criterion has a test (screenshot/video ones may go without); asks blocking questions as it reads (ask tool), then a design note (approach, non-goals, criteria with tests + evidence, done) through propose_design until you approve; the note's criteria replace phase.json's
contract          contract.json            every criterion has required evidence, no clause left ambiguous; the verifier's models (Codex) read the approved design note and the code before any is written and list per criterion the evidence verify-done will require; an ambiguous clause → asks you (--yes: its default), then the contract is written once more. Implement, local-stack, evidence, fix and verify all get it
local-stack       local-stack.json         no need left as a gap; the script's own `prove.mjs` run exits 0 (READY) when a harness is needed; the local-stack agent (the `local-stack` skill) finds or builds the repo's harness (`.claude/skills/verify/`) for what the phase needs running, adds recipes, loops on the skill's proof; changes outside the harness stop the run; every built need has a recipe this stage wrote, or a reason none is reusable
implement         implement.json           code changed, test files changed (replan: has a reason); ask / propose_acceptance / replan / decide tools
gates.implement   gates.implement.json     format?, typecheck, lint (+ the factory's rules), build?, test — fix-gate agent until green (exit code decides); the same check still red resumes the last attempt's session
simplify          simplify.json            no test file deleted; simplify-net plans changes + names or writes (`pin` files) the tests pinning each, green on the code as is; simplify edits only planned files, never tests; edits outside the plan undone; net lines added or a pin red → all undone; pins removed
gates.simplify    gates.simplify.json
classify          classify.json            every flag is in the review map; the rules from `review-rules.json`, globs + deps + config + size, then Claude and Codex (union; each model flag keeps the model's `why`)
review × N        review-N.json            findings point at real files; both reviewers on every change (any risk) + conventions on the delta (round 1: the whole phase), prove (a new `prove` test per finding, red on HEAD or dropped), confirm + tiebreak for untestable must-fix, verifier (round 1 only); keeps each reviewer's findings before merging (`raw`) and the commits read (`reviewed`)
fix × N           fix-N.json               HEAD moved or a finding dropped for a decision; decisions / decide / conflict tools; tiebreak on conflicts; proofs restored as written, must pass; still red → removed, finding to the PR
gates.fix × N     gates.fix-N.json         then another review round when the fix or its gate fixes changed a non-test file, up to the cap; the cap round's fix still runs, unreviewed
evidence × 1–2    evidence-N.json          one item per criterion, worktree clean; a held walkthrough left its file. Round 1, first: UI files changed and no screenshot/video criterion → asks you (--yes stops). The agent uses the change as its consumer would (browser, client, CLI, calling code, tests) and writes each criterion's walkthrough as commands, plus a command per named test; the script clears .factory/evidence/ and runs them itself: exit code decides, a step after a red one isn't run. Last, each green named test runs again with the phase's product files restored to start (its test files kept), then put back (`base`). Round 2 gets round 1's not-proven criteria to prove
verify-done × 1–2 verify-done-N.json       each unmet criterion is a fail (something shows it broken) or not-proven (nothing shows it either way). code: a red step or test → fail; no steps, a named test not in the diff, not printed by its run, marked skipped in its file, or green on base → not-proven. look (Claude): each screenshot/video criterion from its screenshots alone (none captured → not-proven; video is for you). verify: code, tests, the script's results (not the evidence agent's account) against its contract, crossed non-goals, gamed checks (weakened or skipped tests, mocks of the code under test, hardcoded answers), the design's Done. Anything left → one fix + gates round (only not-proven → fix may write test files only), a review of what that fix changed (its findings go to the PR unfixed), evidence + verify-done again, still unmet → draft PR
demo              demo.json                a command, worktree clean; files in .factory/demo/
pr                pr.json                  one PR per changed repo, in --repo order, each saved as it opens (a resume skips those); push, gh pr create (or the open one), /visual-pr, attention block; then each body gets its sibling PRs, the merge order and the heads verified against; a consumer of an SDK the phase changed is a draft (needs SDK publish + re-pin)
plan-update       plan-update.json         proposed edits to later phases; applied only on your yes; failure is not fatal
```

Everything the run knows is in `<workspace>/.factory/` (outside every repo): the artifacts above, `result.json`,
`log.jsonl` (stage durations), `events.jsonl` (what the progress page and resume read; one `agent` event per call with its stage, model, time, tokens and cost), `trace/<id>.jsonl` (per agent call: prompt, each tool call with input and output, final answer; fetched when its row opens on the page), `steer.md`,
`phase.json`, `run.json`, `replan.md`, `plan-update.md`.

Decisions (`questions.jsonl`) are the plan's, shared by its phases whatever repos they touch:
`~/.factory/plans/<name>-<hash>/` (`FACTORY_HOME`; a store left in a repo's `.factory/plans/` is copied there on first
use), with `repos.json` (the repos each phase used and the branch it left in each); `run.json` `store` points at it.
A phase sees every earlier phase's, merged or not. Nothing deletes a plan's store yet (TODO.md). A prompt run keeps
its own in `~/.factory/prompts/<slug>/`.

## Recovery

The machine dies, sleeps through a dropped request, or the run is killed: `just resume <vm>` (or Resume
on the progress page) picks it up.

- A stage whose artifact (`.factory/<stage>[-round].json`) exists and parses is skipped. Artifacts are written
  to a temp file and renamed, so a crash never leaves half of one.
- The stage that was cut short: its Claude sessions that never ended resume from their transcript
  (`~/.claude/projects/…/<sessionId>.jsonl`), edits kept. No such session → `git reset --hard` to the commit the
  stage started on, and the stage runs again.
- `events.jsonl` tells which stage and sessions those are. A line cut short by power loss is skipped.
- `pr` finds the branch's open PR instead of creating a second one.

Not handled yet:
- An agent that finished inside a stage that did not runs again: its output was only in memory. Worst case,
  implement ends and the machine dies before the commit; the reset drops its edits. Fix: save each agent's
  output (`.factory/agents/<label>.json`) when its session ends and return it on the rerun.
- Questions and approvals are asked again when their stage reruns, and preflight duplicates its entries in
  `questions.jsonl`. Fix: `ask()` returns the answer `questions.jsonl` already holds for the same question.
- Codex agents restart instead of resuming: `codex exec resume <id>` exists, not wired.
- Nothing resumes by itself after a reboot, and the progress page is down until `just ui` or the next run.

## Configuration

- `agents/<name>.md` — one per agent: frontmatter (purpose, models + effort, access, tools, skills,
  definition) and the prompt as its body, `{{var}}` filled by the stage. See [`agents/README.md`](agents/README.md).
- `src/flow.ts` — the stages, in order; `src/artifacts.ts` — what each one leaves.
- Target repo `justfile` — the gate contract: `setup`, `typecheck`, `lint`, `test`, optional `format`, `build`. See [`SETUP.md`](SETUP.md).
- `~/.factory/repos/<owner>/<repo>/conventions/` — the factory's convention rules for that repo (ast-grep + `semantic.md`); `just conventions [base] [--force]` from the repo builds them. See [`SETUP.md`](SETUP.md) § 2.
- Target repo `.claude/review-rules.yml` — `[{ id, why, globs }]`; flags must cite these ids. `REVIEW.md` — prose for reviewers, imports the rules. Untracked (git-excluded) in the main checkout until committed; committed → read from base. No agent edits either, in its worktree or the main checkout: Write/Edit denied, a Bash write found by a before/after digest stops the run (`src/guard.ts` PROTECTED).

## Evals

```sh
just eval-check            # golden set sanity, no agents
just eval-classify [case]  # classifier vs. labels, cheap
just eval [case]           # full run per case
```

See [`evals/CONTRACT.md`](evals/CONTRACT.md).

## Verify-before-building answers

| Question | Answer | How it was checked |
|---|---|---|
| Does SDK usage count against the subscription? | Yes, when no API key is set. The SDK spawns Claude Code with its login; `system/init` reports `apiKeySource: "none"`. `agents.ts` strips `ANTHROPIC_API_KEY` and aborts any session that reports another source. | Probe, 2026-10-27 |
| Codex headless from TS? | `codex exec --json -s read-only\|workspace-write -C <dir> --output-schema <file> -o <file> -c model_reasoning_effort="<e>" -` with the prompt on stdin. Exits 0; `-o` holds the schema-valid JSON. | Probe |
| Model + effort per agent? | SDK: `query({ options: { model, effort } })`. Codex: `-m <model>` + `-c model_reasoning_effort=…`. On a ChatGPT account `-m gpt-5.3-codex` is rejected, so `codex` = config default (gpt-6.1-sol). | Probe + `sdk.d.ts` |
| Can a running agent ask and wait? | Custom in-process MCP tool (`tool()` + `createSdkMcpServer`). The handler held 130 s and the agent kept waiting (`MCP_TOOL_TIMEOUT` set to 24 h). The built-in question tool can't be answered from a script. | Probe |
| Resume after the script exits? | `options.resume: <sessionId>`; `just resume <vm>` passes it for each Claude session cut short. See [Recovery](#recovery). | Docs (Context7), not exercised |
| consult-llm per-call model / effort? | Model yes (`-m`, repeatable). Effort no: it is config-only (`consult-llm config set <provider>.reasoning_effort`). So reviewers run through the factory's own runner, not consult-llm. | `consult-llm --help`, `consult-llm docs` |
| Does review-panel merge/verify findings? | It merges (same file + hunk + `issue_identity`, highest severity wins, single-reviewer nits dropped). It does not verify: no cross-check. The factory reuses its finding format and grouping and adds the cross-check. | `review-panel/SKILL.md` |
| Invoke my skills through the SDK? | `options.skills: ["visual-pr"]` with `settingSources: ["user", "project"]`; the prompt starts with `/visual-pr`. | Docs (Context7); the smoke run exercised `simplify` |

## Overnight decisions

Built autonomously; each is João's to confirm or reverse.

- **Location**: `claude-skills/factory`, branch `MrToxy/factory`. The directory is also the skill (`SKILL.md`), so one symlink installs it.
- **Reviewers don't go through consult-llm**: effort can't be set per call. Claude reviewers get only Read/Grep/Glob; Codex runs `-s read-only`.
- **Conventions stage**: runs `~/.claude/agents/conventions-reviewer.md` as the session itself (its prompt + its tools, no settings), the way its eval suite does. Running it through the SDK's `agent` option produced generic reviews. Its frontmatter hooks don't load that way, so the script wires them: the Bash guard as an SDK `PreToolUse` callback (SDK callbacks run under `disableAllHooks`), and the Stop hook's cache write (`conventions-cache.sh hook`) after the stage. The map lives in the git common dir, so every factory worktree of a repo shares it.
- **Personal hooks off** in every factory session (`disableAllHooks`): second-brain and Orca hooks would fire once per stage. User + project settings still load, so your CLAUDE.md rules and skills apply.
- **Worktree before preflight**: preflight reads the code at `base`, not your current checkout. The flow is otherwise the handoff's.
- **Baseline gates**: a check already red at `base` is reported (`result.json` `gates.baselineRed`) and not required. A phase can't fail on a pre-existing lint error.
- **Missing recipes**: drafted by an agent; approved → committed to the repo justfile; not approved / `--yes` → used from `.factory/justfile` for this run only.
- **Drafted acceptance criteria** reach you in preflight's design note: enter approves the note, any text sends it back for a revision. `--yes` approves the first note.
- **Triage**: two reviewers within 5 lines with the same identity (or the same line) are merged; a nit only one raised is dropped. Every other finding, agreed ones too, goes to `prove`: a new test file (`prove` in the name) that must fail on the reviewed code, run by the script. Red → fix, the test stays as its spec and must pass after the fix. Green, or no usable test → dropped, not reproduced. A proof that breaks `just typecheck` or `just lint` is dropped too: no later agent may edit it (fix and fix-gate are denied, Bash edits reverted). Untestable (race, load, security needing an attacker): must-fix goes to the other model to confirm, then `tiebreak` (agreed ones go straight to fix); below must-fix, or rejected → dropped, and listed in the PR body under **Known gaps**. Every drop has its why in `review-N.json`. Conventions findings and unmet criteria go straight to fix.
- **Decisions**: `decide` records a choice the code won't explain (question, answer, why, ruled out, files, supersedes), id `p<phase>.d<n>`, in the plan's `questions.jsonl`. Prompts get the active ones, rendered; implement and fix also search them (`decisions`, `decisions_all`). Fix calls `decisions` (the finding's files, else words) before changing code; a finding that would undo one → `conflict`, skipped. Against one of mine → dropped. Against an agent's → `tiebreak`: upheld supersedes it (by tiebreak) and a second fix applies it; rejected → dropped. Agents can't supersede mine.
- **`.factory/` is read-only to agents**: a `PreToolUse` hook denies Write/Edit there (except `demo/` and `evidence/`) on every Claude call; after every call, Claude or Codex, any file there the script didn't write fails the run.
- **Verifier in round 1, then verify-done**: full phase diff, latest `phase.json`, its own contract. Round 1 has no evidence yet, so only its fails go to fix. Its verdicts become fix items or the "not met" block on the PR, not-proven ones marked. They never pass or fail the run.
- **Another review round** whenever the fix (or its gate fixes) changed a non-test file. Round 2+ reviews only that delta.
- **Round cap reached** → the last round's findings are still fixed and gated, but that fix is not reviewed. Proofs still red after it → PR opens as draft with them listed on top.
- **Demo**: files only under `.factory/demo/` (untracked); "starts" = exit 0 or still running after 45 s.
- **PR body**: `/visual-pr` writes the description; the script prepends the attention block (HIGH review map, unmet criteria from verify-done, unresolved findings, evidence per criterion, demo command) and appends the decisions log.
- **Local harness**: the repo's `.claude/skills/verify/`, a project skill on the `local-stack` skill's contract (`FEATURES.md`, `harness.json`), usable by hand too. Untracked (git-excluded) in the main checkout, each worktree links to it; tracked → read from the branch. The `local-stack` stage (after preflight) checks what the phase needs against it, builds the gaps, and the script runs `prove.mjs` once more itself: not READY → `failed` before any code, with the red steps and what they printed. Only that stage's agent may edit the harness (`src/guard.ts` PROTECTED_DIRS). Evidence holds the stack up with `prove.mjs --up` (one slot, its env passed to every step). In a VM, what the stage built goes out through the outbox once READY and lands in the main checkout's verify skill and the skill's `recipes/`, without a prompt.
- **Sandbox**: none inside the run's VM (see [VM](#vm)); the VM is the boundary. The evidence browser session (`factory-<run>`) is still opened by the script before evidence; a Bash call with the sandbox off is still marked `⚠ sandbox off`, which in the VM means nothing.
- **No operator MCP servers**: Claude agents get only the factory's own (`strictMcpConfig`, claude.ai connectors off). The operator's plugins and connectors put ~65k tokens of tool definitions into every turn (measured: 77k → 12k base context); no agent uses them. User settings, CLAUDE.md and skills still load.
- **Context cap**: Claude agents compact at 150k tokens (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CONTEXT_WINDOW` in `src/agents.ts`) instead of near the model's 1M window; every turn resends the context, so a long session paid for its size on each call. review and fix get the design note (approach, files, non-goals) so they start from it instead of exploring.
- **Commits** use `--no-verify`: gates run anyway, and repo hooks would reformat mid-run.
- **Golden set**: 5 shipped PRs from the work repos, picked from 8 mined candidates. Risk labels are `inferred: true` until you confirm them. Cases hold private code and review comments, and this repo is public, so `evals/cases/` is gitignored. Case list and the eval worker's decisions: `evals/cases/README.md`. Move the folder to a private repo to keep it.

## Not verified

- Conventions layer (2026-11-03): `just conventions` built bisondesk's rules (6 lint, 20 semantic) and a fixture
  checked freeze, baseline, new-violation scan and the edit hook's callback. Not yet run inside a phase: the
  `conventions` stage, the gate going red on a rule, the hook in a live session, and approving inferred rules
  (bisondesk's reviewer cache is empty, so none were proposed).

- `pr` stage end to end (push, `gh pr create`, `/visual-pr` editing the body): no throwaway GitHub repo was created overnight. Everything up to and including the demo ran on a fixture repo.

- VM (2026-11-07): toy repo end to end in a VM (Claude-only agents, `--no-pr`), resume of a stopped VM, branches
  fetched back, VM removed. `pr` from the VM through the bastion on a private throwaway repo: PR opened, `/visual-pr`
  edited its body through the shim; from inside the VM, merge, close, `--base`, `api -X PUT …/merge`, GraphQL and
  `-R` refused, `git push origin HEAD:main` landed only in the outbox, a second `factory/*` ref locked every call.
  Codex in the VM on the subscription: classify, review and verify-done ran through `chatgpt-swap` (toy repo).
  Not yet: the progress page's Resume
  button (it resumes inside the VM), a repo's harness in the VM (bisondesk's still reads core's
  `.env.dev`, which never enters the VM), a plan file as input, questions answered through `msb exec --tty`
  (every run used `--yes`; stdin was only proven piped).

- Done verification (2026-11-07): toy web repo in a VM (`--yes --no-pr`): the script replayed 6 walkthroughs (12 steps,
  2 named-test runs), all exit 0; look opened 5 screenshots and judged 4 UI criteria met; verify-done had no unmet.
  Unmet through the fix round (toy, 2026-11-07): verify-done 1 flagged Done → fix → gates → evidence 2 → verify-done 2
  clean. The Done it flagged was "one commit"; the fix agent squashed the factory's commits with `git reset --soft`.
  Done now excludes how work is committed. The UI-without-screenshot question: `src/flow.test.ts` only, since
  preflight picked a screenshot criterion on its own in the live run.

- Local harness (2026-12-06): toy checkout repo with an untracked verify skill whose payments mock lacked the failure
  mode each phase needed (`--yes --no-pr`, VM). Twice the `local-stack` stage built the missing mock mode (402
  decline, then 429 rate limit), proved READY, and the files landed in the Mac's verify skill. Evidence held the stack
  on slot 0 and every walkthrough ran in its env against the new mock. A resume skipped the stage with the harness
  intact. The guard stopped a run whose implement agent edited the harness with `sed`. A rerun with nothing missing:
  every need covered, nothing unmet. Once the stage made each built need name its recipe or a reason, the next
  run wrote `local-stack/recipes/vendor-mock.md` and sent it back. With an environment check planted to fail (an unset key), the
  stage stopped the run in 10 s: outcome `failed`, no `implement.json`, the reason quoting the check and what it
  printed; the agent ran the proof once and edited nothing. Not yet: a repo with containers.

## Eval results (2026-10-27, default `agents.yml`)

`just eval-check`: all 5 cases FAIL at `ref` and PASS at `shipped`.

`just eval-classify`: 4/5. The miss is the LOW case. Both models flag `server-actions` because the
change starts sending visitor PII through an existing server action. The LOW label was inferred,
not yours: confirm it or keep the flag.

`just eval` (full runs, `--yes --no-pr`):

| case | hidden tests | loop | demo | risk | blocking q | time |
|---|---|---|---|---|---|---|
| LOW (form wiring) | pass | all stages, gates green | starts | HIGH vs LOW (above) | asked 1, expected 0 | 15 min |
| HIGH, ambiguous (offer creation) — ran with the Interface section | pass† | all stages, 3 rounds | starts | HIGH ✓ | asked 2, expected ≥1 ✓ | 48 min of work + a 7 h Codex hang |
| HIGH (account deletion), rerun with Interface | pass | all stages, gates green | starts | HIGH ✓ | asked 2, expected 0 | 26 min |
| HIGH (saved searches), rerun with Interface | pass | all stages, gates green | starts | HIGH ✓ | asked 0 ✓ | 23 min |
| HIGH (CRM opportunity), rerun with Interface | pass | all stages, gates green | starts | HIGH ✓ | asked 2, expected 0 | 29 min |

First runs of the last three failed hidden tests on name-guessing: the tests imported shipped
names (`deleteWebsiteUserLink`, `saveDbUserSearch`, …) the inputs never named. Each `input.md`
now has an `## Interface` section listing the symbols the tests depend on, the way a real plan
names its seams; one HTML snapshot left `hidden/`. Rows above are the reruns.

† Its `## Interface` line for `createWebsiteOffer` states the country is derived from the phone, while its `## Open` section still calls that undecided. The answer to the ambiguity leaked into the input, so this pass overstates it.

Codex hang: a `confirm` call in review round 2 produced no output for 7 h with the machine awake.
`runCodex` now kills Codex after 20 min with no output and retries once.

Three of four "expected 0" cases asked real blocking questions: an installed SDK typing `email`
as required against a "no email" criterion; an SQS revalidation message already queued for the
user; `sendAs`/`replyTo` for non-ttc tenants the plan never named. The `blockingQuestion: false`
labels are probably wrong; confirm per case.

bisondesk: `lint` and `test` were red at the base, so only `typecheck` gated those runs
(`result.json` `gates.baselineRed`).
