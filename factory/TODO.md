# TODO

- Plan decision stores (`<repo>/.factory/plans/<name>-<hash>/`) are never deleted. Pick when: e.g. plan file gone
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
