# Setting up a repo for the factory

What a target repo needs so a run is gated, reviewed against your conventions and classified
correctly. Everything here is optional: the factory runs on a bare repo. Each step you skip
removes one guarantee, and the table says which.

| Step | File in the target repo | Without it |
|---|---|---|
| 1. Gates | `justfile`: `setup`, `typecheck`, `lint`, `test`; optional `format`, `build` | an agent drafts recipes on every run; a check red at `base` is not enforced |
| 2. Conventions | `CLAUDE.md` / `AGENTS.md`, `.claude/conventions.md`, `CONTEXT.md`, `docs/adr/` | conventions are inferred from code only (≥3 examples, ≥75% agreement) plus your global `~/.claude/CLAUDE.md` |
| 3. Risk rules | `.claude/review-rules.yml` + `REVIEW.md` | the first run interviews you for them (`just review-rules` does it ahead of time) |
| 4. Context for questions | ADRs, PRDs, READMEs | preflight asks you what the docs would have answered |
| 5. Access | `gh` login, Codex login, Claude login | the run fails at the first stage that needs it |

Then check it (§ 6).

## 1. Gates: the justfile contract

The script calls only these recipes, from the worktree root, and only their exit codes count.
Checks run in this order (cheapest first) after every agent that writes code; the first red one
goes to a fix agent with its output, up to 3 attempts.

| Recipe | Required | Must be |
|---|---|---|
| `setup` | yes | runs once after the worktree is created; installs deps from the lockfile; non-interactive; idempotent |
| `format` | no: runs if defined | check mode, never writes (`prettier --check .`, `biome format .`, `ruff format --check`). A writing formatter would hide what the agent did |
| `typecheck` | yes | the compiler, no emit |
| `lint` | yes | the repo's linter, non-fixing |
| `lint-file *files` | no: runs if defined | the same linter and config on the given files only (`[positional-arguments]`, body `pnpm exec eslint "$@"`). After every edit by a Claude agent, a hook runs it on the edited file and puts the errors next to the tool result. Only while `lint` is green at `base` |
| `build` | no: runs if defined | the build CI runs (`next build`, `tsc --build`), when typecheck alone misses things like route or bundling errors. Slow: leave it out if typecheck covers it |
| `test` | yes | the fast unit suite a developer runs before pushing; no deploys; no external services unless the recipe starts them |

Anything else you want gated (a second linter, a schema or i18n check, `knip`/`fallow`) goes
inside one of these recipes. Each line of a just recipe must pass, so chaining is enough:

```just
lint:
    pnpm eslint .
    pnpm exec fallow check
```

Rules that keep the loop honest:

- **Green on `main`.** Before any change the script runs every check. A check that is red
  at `base` is reported (`result.json` → `gates.baselineRed`) and **not enforced** for the run.
  A permanently red `lint` means the factory never gates lint.
- **Fast.** Gates run after implement, after simplify and after every fix round: often 6–10
  times a run. Keep `test` to the unit suite; integration suites belong in CI.
- **Deterministic and offline.** A flaky test sends the fix agent after code that isn't broken.
  Snapshot tests must not depend on time or locale.
- **Wrap, don't reinvent.** A recipe calls what the repo already has (`make`, `pnpm`, `npm run`),
  so CI and the factory agree.
- **No prompts, no watch mode.** `vitest` → `vitest run`; `jest` → `--watchAll=false`.

### Recipes by stack

These are the recipes the bootstrap agent drafted for real repos during the evals.

pnpm monorepo with a Makefile (Koa backend):

```just
setup:
    pnpm install --frozen-lockfile
typecheck:
    npx tsc --build tsconfig.build.json
lint:
    make lint
test:
    make unit-tests
```

pnpm workspace (Koa API + packages):

```just
setup:
    pnpm install --frozen-lockfile
typecheck:
    pnpm exec tsc --noEmit
lint:
    pnpm lint
test:
    pnpm test
```

npm Next.js app (format + build added by hand; the drafted version had neither):

```just
setup:
    npm ci
format:
    npx prettier --check .
typecheck:
    npx tsc --noEmit
lint:
    npm run lint
build:
    npm run build
test:
    npm test -- --run
```

Vite + Capacitor app (not run in the evals): gate the web layer only. Native builds (`cap sync`, Xcode, Gradle) are
too slow and need signing; keep them in CI.

```just
setup:
    pnpm install --frozen-lockfile
format:
    pnpm exec biome format .
typecheck:
    pnpm exec tsc --noEmit -p tsconfig.tscheck.json
lint:
    pnpm exec biome lint .
test:
    pnpm exec vitest run
```

Tests that need a database or queue: start them inside the recipe and tear them down at the end,
so the exit code still means "the code works":

```just
test:
    docker compose -f docker-compose.test.yaml up -d --wait
    make unit-tests; code=$?; docker compose -f docker-compose.test.yaml down; exit $code
```

### When the repo has no justfile

The `bootstrap` stage reads the lockfile, `package.json` scripts, Makefile, CI config and
`CLAUDE.md`, and drafts the required recipes, plus `format` and `build` when the repo has a
formatter or a CI build step. In an interactive run you approve them and they're
committed to the repo's `justfile`. With `--yes` they're used from `.factory/justfile` for that
run only. Approving once is the quickest setup: after that every run uses the committed recipes.

## 2. Conventions

The `conventions` stage runs `conventions-reviewer` on the lines each phase adds or changes.
The `implement` and `fix` agents load the same project files, so the code is written to them
before it is reviewed against them. Sources, highest priority first:

1. **`.claude/conventions.md`**: the avoid list. One line per rule:
   ```md
   - avoid `Date.now()`, use `clock.now()` from `src/clock.ts`
   - avoid default exports
   - avoid `any`, use `unknown` and narrow
   ```
2. **`CLAUDE.md` / `AGENTS.md`**: project rules. The file nearest the changed file wins, so a
   package can override the root (`packages/billing/CLAUDE.md`). Write code rules as rules:
   "Functions with 2+ params of the same type take one object param", not "we like clean code".
3. **Domain language**: `CONTEXT.md` with `**Term**:` definitions and `_Avoid_:` aliases, or a
   `CONTEXT-MAP.md` that points to one per module:
   ```md
   **Customer**: a company that leases trucks from us.
   _Avoid_: client, account
   ```
   Accepted ADRs (`docs/adr/`) and PRDs (`docs/prds/`) feed the same term map.
4. **Patterns in the code**: learned per directory from code outside the diff. A pattern counts
   only with ≥3 examples and ≥75% agreement. Inconsistent code = no convention = nothing enforced.
5. **Your global rules**: `~/.claude/CLAUDE.md`, code rules only. Anything the project says
   overrides them.

What not to put there: anything a configured linter or formatter already enforces. The reviewer
skips it, and the `lint` gate catches it anyway.

### The factory's own rules

The factory doesn't rely on the repo's linter knowing your conventions. Its `conventions` stage turns
the sources above (all `CLAUDE.md` / `AGENTS.md` / `CONTEXT.md` and `.claude/conventions.md` at base,
your global `~/.claude/CLAUDE.md`, and the patterns the reviewer inferred, from its cache in `.git`) into:

- **ast-grep rules** (`lint`): the factory runs them, whatever linter the repo has. After every edit by a
  Claude agent, a hook reports the new violations in that file next to the tool result. The `lint` gate runs
  the repo's `just lint`, then these rules; they run even when the repo's lint was red at base.
- **The repo's linter, per edit**: the same hook runs the repo's `just lint-file <file>` (optional recipe, see
  the table above) when `lint` was green at base, so an error lands next to the edit instead of in a fix-gate round.
- **`semantic.md`**: what needs judgment. It goes into the implement and fix prompts and is the
  conventions reviewer's avoid list.

They live in `~/.factory/repos/<owner>/<repo>/conventions/` (`rules.json` holds every proposal and its
status). An agent (`agents/conventions-build.md`) proposes; code keeps a rule only when:

- its source is one of the inputs, cited `<path>:<line>`, or `inferred: <dir>`
- its `valid` / `invalid` examples pass `ast-grep test`
- at base it breaks at most 10% of the files in its scope. More, and either the rule is wrong or the code
  doesn't follow it; a dropped rule from your own files is printed so you can tell which.

Rules from your files apply at once. Inferred rules wait for your approval: one question lists them. Approve all,
refuse all, name the ids to refuse (remembered; not proposed again), or type what to change: the rules are rebuilt
with your note and you are asked again. With `--yes` they stay unused.

A run rebuilds when any input changed since the last build (hashes), then freezes the active rules into
`.factory/conventions/` with a baseline of what base already breaks (rule + file + matched code, so line shifts
don't count). Only violations missing from the baseline are reported. `just conventions` builds them by hand,
`--force` rebuilds; run it from the repo before its first factory run to see what you get.

## 3. Risk rules: `.claude/review-rules.yml` + `REVIEW.md`

Decides HIGH vs LOW. HIGH puts a review map at the top of the PR naming the lines to read first; both
reviewers (Claude + Codex) review every change either way.

Two files at the paths a team would commit them to: `.claude/review-rules.yml` holds the rules below;
`REVIEW.md` is prose for any reviewer (what to watch for per area, what the interview found) and imports
the rules with the line `@.claude/review-rules.yml`. Until the team commits them they stay untracked,
git-excluded, in the main checkout, the same for every worktree. Once committed, a run reads base's copy,
never its own branch's. The first run on a repo without rules interviews you (reads the repo, asks which
flows lose a client, money or data if broken, shows both drafts until you approve), even with `--yes`.
The interview is the `review-rules` skill (`../review-rules/SKILL.md`); `just review-rules` runs it before a
first run, `--force` redoes it, and `/review-rules` runs it by hand in Claude Code. Edit either file any time.
Rules from before the move (`.factory/review-rules.yml`) move to `.claude/` on first load.

```yaml
- id: tenant-isolation
  why: cross-tenant data access
  globs: [src/tenancy/**, "**/*tenant*"]
- id: auth
  why: who is signed in and what they can reach
  globs: [src/auth/**, src/middleware.ts]
- id: migrations
  why: schema changes run once against production data
  globs: ["**/migrations/**"]
- id: money
  why: prices, amounts and invoices
  globs: [src/billing/**, src/leasing/amounts*]
- id: pii
  why: personal data stored, sent or deleted
  globs: [src/users/**, src/contacts/**]
```

- `id` is what flags cite; the classifier drops a flag whose id isn't in this file.
- `why` is what the models read to find changes outside the globs, e.g. a tenant filter removed
  in a file that no glob matches. Write it as the harm, not the folder; findings go to `REVIEW.md`.
- `globs` are the code-first check: any changed file matching them → HIGH, no model needed. A `!glob`
  takes files back out: `[src/auth/**, "!**/*.test.*"]` covers the folder without its tests.
- Built in, no rule needed: `dependencies` (package.json, lockfiles), `env-config` (`.env*`,
  `*.config.*`, Dockerfile, CI, Capacitor config, `netlify.toml`, `vercel.json`, `env.d.ts`), `size`
  (400+ changed lines).
- A run reads the rules once, before implement (`review-rules.json`); nothing the phase does changes them.
- Tune it: when a PR review comment lands on code the run marked LOW, add the rule that would
  have caught it, then run `just eval-classify` so the golden set doesn't regress.

## 4. Context the agents read

Preflight answers what the repo answers, and asks you only the rest, so these save questions:

- `docs/adr/`: accepted decisions ("soft-delete everywhere", ADR-012). Preflight cites them.
- `docs/prds/`: goals, non-goals, acceptance criteria.
- `README.md` per package: how to run it. The demo stage uses this to build its one command.
- `CLAUDE.md`: commands, gotchas, "never touch X".
- `.claude/skills/verify/`: the local harness (mocks, seed data, how to start and walk the app), on the
  `local-stack` skill's contract. None yet → the first phase that needs the app running builds it; or build it
  ahead with `/local-stack build` from the repo. It stays untracked until you commit it.

## 5. Access

- `gh auth status` shows an account that can push to the repo. An org that needs another
  account: prefix runs with `GH_TOKEN=$(gh auth token --user <account>)`.
- `codex login status`: the `classify`, `review` and `verify` stages call Codex.
- Claude Code logged in with your subscription, and `ANTHROPIC_API_KEY` unset (a run aborts if
  a session reports an API-key source).
- The repo's parent directory is writable: worktrees go to `<repo>.worktrees/<slug>`.

## 6. Check the setup

From the target repo, on `main`:

```sh
just --summary                        # setup typecheck lint test (+ format build)
just setup && for r in format typecheck lint build test; do just --show $r >/dev/null 2>&1 && { just $r || echo "RED: $r"; }; done
grep -- "- id:" .claude/review-rules.yml
ls CLAUDE.md AGENTS.md .claude/conventions.md CONTEXT.md docs/adr 2>/dev/null
gh auth status && codex login status
```

Then a dry run on something small, no PR:

```sh
just -f <factory>/justfile phase "Add a unit test for <some pure function>" "" main --no-pr
cat ../<repo>.worktrees/*/.factory/result.json   # outcome no-pr, gates.baselineRed []
```

`gates.baselineRed` not empty → fix those checks on `main` first. Otherwise the factory can't
hold a phase to them.
