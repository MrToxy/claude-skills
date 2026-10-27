# Eval contract

Shared between the factory (`src/`) and the eval suite (`evals/`). Change it here first.

## Case layout

```
evals/cases/<id>/            # id: <repo-short>-<pr>, e.g. bisondesk-684
  case.yml
  input.md                   # plan or prompt the factory gets, written like a real plan phase
  hidden/<repo-relative path> # acceptance tests from the shipped commit, never shown to the agent
  review-rules.yml           # copied to <checkout>/.review-rules.yml before the run
  expected.yml
```

`case.yml`:

```yaml
repo: TheTruckCompany/bisondesk   # gh slug; clone with GH_TOKEN of joaottc
pr: 684
ref: <sha>        # first parent of the merge commit: the repo before the phase (handoff's repo.ref)
shipped: <sha>    # merge commit: the repo after the phase
phase: "Phase 1"  # passed as the factory's phase arg; "" = whole input
setup: pnpm install --frozen-lockfile
test: pnpm vitest run {hidden}    # {hidden} expands to the hidden paths, space-separated
```

`expected.yml`:

```yaml
risk: HIGH            # HIGH | LOW
inferred: true        # true = label set by the agent that built the case, not yet confirmed by João
rules: [tenant-isolation]   # rule ids from review-rules.yml the classifier must flag
attention:            # João's inline review comments on the PR: code that deserved review
  - { file: packages/websites-sync/src/offers/index.ts, line: 80, why: "<comment, one line>" }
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
| `result.json` | `{ outcome: "pr" \| "no-pr" \| "replan" \| "failed", worktree, branch, start, head, risk, demo?: { command }, prUrl?, reason? }` |
| `log.jsonl` | one line per stage: `{ stage, startedAt, ms, ok, round?, detail? }` |
| `classify.json` | `{ risk, flags: [{ rule, file, lines: [from, to], by }], disagreements, reviewMap }` |
| `decisions.md` | every question, answer, and who answered |
| `questions.jsonl` | every `ask`: `{ question, checked, default, blocking, answer, by }` |
| `phase.json` | `{ goal, acceptance: string[], context }` |

## Classifier entry point (for diff-only evals)

```ts
import { classify } from "../src/classify.ts";
const result = await classify({ diff, rules, cwd }); // same shape as classify.json
```

`rules` is the parsed `review-rules.yml`: `{ id, why, globs }[]`.
