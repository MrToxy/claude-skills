---
name: codify-conventions
description: >-
  Turns a repo's conventions into permanent rules, so the coding agent gets feedback while it
  writes instead of after review. Takes conventions from two places: the conventions-reviewer's
  map (declared rules, glossary, patterns inferred from code) and human PR review comments
  that repeat (≥2 comments on ≥2 open or merged PRs, each one led to a change), or the conventions a
  caller hands it. Lint-able ones become
  linter rules, checked against the default branch; the rest go to `.claude/conventions.md`.
  Installs a hook that lints every file the agent edits. Opens one PR for a human to approve.
  Use when asked to "codify conventions", "turn review comments into lint rules", "make the
  reviewer's patterns permanent", or /codify-conventions.
metadata:
  author: joaopetinga
  version: "1.2.0"
---

# Codify conventions

A convention the linter enforces is fixed while the agent writes. A convention only the
reviewer knows is fixed after. Move every convention that can move.

## Inputs (all optional)

`{ repo?, prs?, conventions? }`. `repo`: path inside the repo, default cwd. `prs`: how many open or
merged PRs to read comments from, default 50. `conventions`: a list the caller already decided on, each
`{ rule, sources }` (sources: comment links or `path:line`). Given `conventions`, skip "Collect
candidates": each one is a candidate as given, with no recurrence threshold; mark it `lint` or `semantic`
as below and go to the candidate table.

## 1. Collect candidates

**From the map.** Read `$(git rev-parse --path-format=absolute --git-common-dir)/conventions-map.json`.
Missing → run the `conventions-reviewer` agent on the current branch first; it writes the map.
Take every declared rule, domain term and pattern with `enforce: "lint"`. Skip `"no convention"`.

**From PR comments.** Run `scripts/human-review-comments.sh <owner/repo> <prs>`, with
`GH_TOKEN=$(gh auth token --user <login>)` when the active gh account can't read the repo. Group the
comments that ask for the same change, whatever the wording. A group with ≥2 comments on ≥2
PRs is a candidate. Drop a group the map or a lint config already covers. Mark each candidate
`lint` or `semantic` with the **Enforcement** test in `~/.claude/agents/conventions-reviewer.md` (Phase 1);
when unsure, `semantic`.

Show the candidates as one table: rule, `lint | semantic`, source (`CLAUDE.md:7`, inferred
example paths, or the PR comment links). The user picks which to codify. Nothing is written
before that.

## 2. Lint candidates → linter rules

Detect the linter from its config: `eslint.config.*` / `.eslintrc*`, `biome.json`,
`.oxlintrc.json`. None → ask which to add; don't pick one.

For each rule, use the first that fits:

1. a built-in or already-installed plugin rule (`@typescript-eslint/no-explicit-any`,
`@typescript-eslint/naming-convention`, `import/no-default-export`)
2. a selector rule: `no-restricted-syntax`, `no-restricted-imports`, `no-restricted-properties`
(Biome: a GritQL plugin; read `references/biome.md` first)
3. a new plugin dependency, or a custom rule. Ask first: both are code the repo maintains.

Scope a rule from a directory pattern to that directory (`files: ['src/orders/**']`). Set it
to `error`: a warning gives the agent nothing to fix.

Check each rule twice before keeping it:

- **No false positives.** Lint the whole repo with only the new rule. Every hit must break the
convention. A hit that doesn't → the rule is wrong; fix the selector or move the candidate
to `semantic`. Real violators (inferred conventions allow up to 25%): run the linter's
`--fix` if the rule has one; otherwise ask whether to fix them in this PR or drop the rule.
- **Catches the convention.** Write a throwaway file that breaks it, inside the rule's scope,
lint it, delete it. No error → the rule is wrong.

## 3. Semantic candidates → `.claude/conventions.md`

Append each as one line in the file's existing form, with its source:
`- avoid <X>, use <Y> (PR #12, #31)`. Create the file if missing. The conventions-reviewer
reads it as tier 2. Make sure the project `CLAUDE.md` points to it, so the coding agent reads
it before writing: add one line if it doesn't.

## 4. Lint on every edit

Skip if `.claude/settings.json` already lints on edit. Otherwise copy
`scripts/lint-on-edit.sh` to `.claude/hooks/lint-on-edit.sh` and add to `.claude/settings.json`:

```json
{ "hooks": { "PostToolUse": [{ "matcher": "Edit|Write|MultiEdit",
  "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/lint-on-edit.sh" }] }] } }
```

Merge into existing settings; never overwrite them.

## 5. Open the PR

Branch from the default branch, commit, and open one PR with `gh pr create`. The body lists
each rule: what it enforces, `lint` (config file + rule name) or `semantic`, its source, and
the violators it fixed. Ask before pushing.

The next conventions-reviewer run sees the new lint config, re-maps `declared`, and stops
reporting what the linter now catches.
