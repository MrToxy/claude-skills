# Eval contract

Shared between the factory (`src/`) and the eval suite (`evals/`). Change it here first.

## Case layout

```
evals/cases/<id>/            # id: <repo-short>-<pr>; gitignored: cases hold private code
  case.yml
  input.md                   # plan or prompt the factory gets, written like a real plan phase
  hidden/<repo-relative path> # acceptance tests from the shipped commit, never shown to the agent
  review-rules.yml           # committed as .review-rules.yml on top of ref; that commit is the factory's --base
  expected.yml
```

`case.yml`:

```yaml
repo: <owner>/<repo>   # gh slug; cloned with the eval gh user token
pr: 684
ref: <sha>        # first parent of the merge commit: the repo before the phase (handoff's repo.ref)
shipped: <sha>    # merge commit: the repo after the phase
phase: "Phase 1"  # passed as the factory's phase arg; "" = whole input
setup: pnpm install --frozen-lockfile
test: pnpm vitest run {hidden}    # {hidden} expands to the hidden paths (minus *.snap), shell-quoted
```

The hidden tests are copied in after `setup` and before `test`, so setup sees the repo as it is.

`expected.yml`:

```yaml
risk: HIGH            # HIGH | LOW
inferred: true        # true = label set by the agent that built the case, not yet confirmed by João
rules: [tenant-isolation]   # rule ids from review-rules.yml the classifier must flag
attention:            # top-level inline review comments on the PR (any reviewer; replies dropped): code that deserved review
  - { file: src/orders/index.ts, line: 80, why: "<comment, one line>" }
blockingQuestion: false   # true = input is ambiguous; the factory should ask a blocking question
```

## Factory CLI the eval drives

```
tsx src/factory.ts <input> [phase] --base <ref> --repo <checkout> --yes --no-pr
```

- `--repo`: target repo (default: cwd). The factory makes its own worktree off `--base`.
- `--yes`: never waits for a human. Blocking questions take their default (`by: auto`); plan
  updates and gate recipes are written as proposals and never applied.
- `--no-pr`: no push, no PR. Everything else runs.
- Last stdout line: `FACTORY_RESULT <absolute path to result.json>`.

Files the factory writes in `<worktree>/.factory/`:

| File | Shape |
|---|---|
| `result.json` | `{ outcome: "pr" \| "no-pr" \| "replan" \| "failed", worktree, branch, start, head, risk, demo?: { command, starts }, gates?: { required, baselineRed }, prUrl?, reason? }` |
| `log.jsonl` | one line per stage run: `{ stage, startedAt, ms, ok, round?, detail? }`. Stages: `commands`, `conventions`, `preflight`, `implement`, `gates.implement`, `simplify`, `gates.simplify`, `classify`, `review`/`fix`/`gates.fix` (with `round`), `evidence`/`verify-done` (with `round`), `demo`, `pr`, `plan-update`. A stage skipped on resume writes no line |
| `<stage>[-<round>].json` | the stage's artifact, schema in `src/artifacts.ts`; present = the stage is done |
| `events.jsonl` | `{ t, type, … }`: `line` (ledger text), `stage` (start with `head` / done / failed / skipped), `check`, `session`, `session-end` |
| `classify.json` | `{ risk, flags: [{ rule, file, lines: [from, to], by }], disagreements, reviewMap }` |
| `run.json` | how the run started; `store` = the plan's decision store, `<repo>/.factory/plans/<name>-<hash>/` |
| `<store>/questions.jsonl` | every question and decision of the plan: `{ id, question, checked, default, blocking, answer, by }` |
| `phase.json` | `{ goal, acceptance: string[], context }` |

## Classifier entry point (for diff-only evals)

```ts
import { classify } from "../src/classify.ts";
const result = await classify({ diff, rules, cwd }); // same shape as classify.json
```

`rules` is the parsed `review-rules.yml`: `{ id, why, globs }[]`.
