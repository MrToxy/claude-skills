# local-stack changelog

Newest first. Each version: date, what changed, why.

## 1.5.0 — 4 Dec 2026

Why: the loop must never run forever (João, 4 Dec).
- At most 3 fix attempts in total, each a fix of every red check plus a full rerun; still red after the
  3rd → `NOT READY` with each red check, its output and what each attempt changed. Replaces the per-check
  escalation, which had no total bound across many checks.
- Not `/goal`: it is a session command a forked skill cannot set, a small model judges it from the
  transcript, and it has no hard attempt cap.

## 1.4.0 — 4 Dec 2026

Why: the harness is usable only once it runs green (João, 4 Dec).
- "Goal: green, then ready": on an exclusive copy, start the stack and run every proof command, looping on
  red checks until all pass. Report `READY` or `NOT READY`.
- Attempts per failing check: retry, then change approach, then stop and report. Environment failures stop
  at once with the one action the user needs to take. A check is never weakened, skipped or dropped.
- `check`, `gap`, `build` and `inventory` all end in the loop; a plan's working version starts only on
  `READY`.

## 1.3.0 — 4 Dec 2026

Why: harness work does not need Opus; a faster, cheaper model is enough (João, 4 Dec).
- Runs as a forked `general-purpose` subagent on Sonnet at medium effort (`context: fork`, `model`,
  `effort`), whatever model the caller runs. A fork cannot ask the user, so open questions go back to the
  caller in its report.

## 1.2.0 — 4 Dec 2026

Why: one source for every ecosystem instead of a command per package manager (João, 4 Dec). Syft
(`syft dir:<repo>`) and ast-grep usage queries were considered; neither is installed, so not now.
- Source 1 is the dependency manifests read directly (`package.json`, `pyproject.toml`, `go.mod`,
  `Cargo.toml`, …): direct dependencies, no tool.
- Source 4 (code) also looks for outside hosts called over plain HTTP, which no manifest shows.

## 1.1.0 — 4 Dec 2026

Why: João (4 Dec): to build a harness, read the package tree from the project's package manager, then
README.md, then CLAUDE.md / AGENTS.md, and the code last.
- "Sources, cheapest first": package tree per lockfile (pnpm, npm, yarn, uv, poetry, go, cargo) → README →
  CLAUDE/AGENTS → targeted code reading; stop once a question is settled.
- New `build` mode for a project with no harness: needs list from the sources, contract lines, each need
  built with `gap`.
- `inventory` reads the same sources first, then the harness's own docs and scripts.

## 1.0.0 — 4 Dec 2026

Why: agents learned a project's local harness by reading its full docs on every plan (e-sign's README is
553 lines of setup, guides and past phases). João (4 Dec): a cheap feature list so an agent knows what
exists and whether a plan needs something new; checking and building the harness as its own skill, usable
in any project.
- `FEATURES.md` per harness: a contract header (location, start, isolation, proof, rules) and one line per
  feature.
- `check`: plan needs per phase → covered (FEATURES line) or gap.
- `gap`: extend before adding, mocks from vendor docs, synthetic fixtures, smoke check, FEATURES line and
  docs section, proof on an exclusive copy.
- `inventory`: build or refresh FEATURES.md from the docs and scripts.
- Replaces e-sign's project skill `esign-local-stack` (same day); e-sign's specifics moved into its
  harness's FEATURES.md contract lines.
