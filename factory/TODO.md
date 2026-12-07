# TODO

The one list of what's next for the factory, and its progress. Work top to bottom. `[x]` = done, with the commit
that did it; each step's commit ticks its own box. Decisions behind it: the second brain
(`~/brain/bin/brain.sh brief` in this repo). `PLAN.md` is the original handoff, not current.

## Now: repo setup that works with or without the factory

Per repo, untracked today (git-excluded), at the paths a team would commit them to. Once committed, the factory
reads them from base, never from the run's branch. They live once in the main checkout; worktrees get symlinks.

- [x] 1. Review rules — 199ddbd
     - `.claude/review-rules.yml` = rules `{id, why, globs}` the code matches; `REVIEW.md` = prose for any reviewer,
       points to it with `@.claude/review-rules.yml`. Both drafted by the interview, approved by me.
     - The interview prompt moves into a `review-rules` skill; the factory loads its SKILL.md by path.
     - Interview: findings go to REVIEW.md, not a rule's `why`; test files stay out of globs.
     - Built-in env-config rule gains `netlify.toml`, `vercel.json`, `**/env.d.ts`.
- [ ] 2. Conventions: `~/.factory/repos/<owner>/<repo>/conventions/` moves to `.claude/conventions/` (sgconfig + rules/
     + tests/ = rules, semantic.md = semantics, rules.json = statuses). CLAUDE.md points to semantic.md. Existing
     stores are moved, not rebuilt. Builder prompt moves into a `conventions` skill.
- [ ] 3. Verify: `.claude/skills/verify/` (SKILL.md + up/down scripts) replaces `.factory/harness/`; the evidence stage
     reads it and keeps its own proof procedure. A skill drafts it for a repo.
- [ ] 4. Setup skill: runs 1–3, git-excludes the files, links them into worktrees; a `link` command for new worktrees.
     Works without Orca; Orca's worktree setup step may call it.
- [ ] 5. Checks a change can't edit: the justfile is copied from base into `.factory/` per run and a hook denies agent
     edits to it; a built-in rule flags lint/type/test config edits in the PR (no asks).

## Then: risk tiers and the PR attention report

- [x] 1. Review loop: a fix is reviewed again before the loop ends — 69e0ad4
- [x] 2. A review records the commit it read; raw findings kept — 55aa171
- [x] 3. Review rules stage + first-run interview — 1751e2f
- [ ] 4. A second classifier alongside the current one, not replacing it; the attention report replaces the HIGH block;
     evals score by label (decisions → attention report, defects → review).
- [ ] 5. The attention report in the PR.
- [ ] 6. Reviewers get REVIEW.md and every rule's `why`, plus checklists.
- [ ] 7. Eval: one reviewer with REVIEW.md vs today's two (Claude + Codex) on the 6 cases. Then Codex-only review for
     trivial changes, after 10 such runs.
- [ ] 8. Origin and convergence: pass earlier rounds' findings and dismissals forward; reassess the approach after 3
     review rounds.

## Investigate

- [ ] Verify / local harness review: it should store what it learns as reusable templates (how a kind of app is
    started, seeded, logged into) as it creates them, so the next repo starts from one.
- [ ] Isolation: runs use microsandbox VMs today, booted from `vm/Dockerfile`. Compare against Docker containers,
    other microVMs, and https://github.com/libracoder/kiri (not read yet): startup time, memory, secrets at the
    network boundary, browser support.

## Loose ends

- [ ] Review-loop changes (re-review after fix, final-check review) not yet seen in a real run.
- [ ] Spinner showed 2303m elapsed during `just review-rules`; cause unknown.
- [ ] Eval case edits (labels, case 308 rules) exist only locally: `evals/cases/` is gitignored.

## Backlog

- Multi-repo runs (history/plan-factory-multi-repo.md), left after Tasks 1–5:
  - Task 3b: an `aws` bastion (shim + allowlist), so a repo whose install fetches SDK tarballs from S3 (bisondesk-client)
    works in the VM.
  - Task 3c: homes (`~/factory/homes/<name>`): a feature folder whose plans, skills, conventions and CLAUDE.md a run
    loads, and whose `history/` gets the run's report.
  - Task 5b: port the progress page to `ui/prototype.html` (Projects and Homes views, chat thread). Today's page only
    reads the new paths; New run takes repo names, or none for the repos agent.
  - Task 6: live proof: a bisondesk + signing-page phase, killed after the first PR and resumed (no duplicate PR); a
    bisondesk + bisondesk-client SDK phase (consumer PR is a draft).
  - A run naming a checkout not in the projects folder stops with `just project add`; the plan's offer to link it is
    not built.

- Plan decision stores (`~/.factory/plans/<name>-<hash>/`) are never deleted. Pick when: e.g. plan file gone
  (each store's `plan.json` has the path), but a resumable phase run would then lose its decisions and its
  `supersedes` ids.

- Walkthrough gate: persona agents use the product like real users, for every change with runtime effect (pages,
  API responses, emails, PDFs); skipped only for an explicit list of non-runtime paths (tests, CI, docs, tooling).
  - Personas from the product: real roles, data states (new/heavy/empty), viewport, locale, keyboard-only. A code
    check rejects one that maps to no role or seed. Count follows the roles the diff touches.
  - A script agent writes one script per persona in preflight, from the design note's criteria, approved with
    the note. Checks: every criterion covered, every step ends in an observable assertion.
  - Parallel only when isolated: own seeded tenant, own agent-browser `--session`, own port; else sequential.
    Needs a bootstrap `just` recipe that seeds and serves the app.
  - Runs where `evidence` runs now; findings deduped by location + symptom ("seen by X, Y" raises severity),
    then one fix round like `verify-done` unmet.
  - Before cutting the review panel: run both blind on the same diffs for 3–4 phases; compare by severity and
    escapes, not raw valid count.
