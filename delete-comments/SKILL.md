---
name: delete-comments
description: >-
  Audits every code comment in a codebase or a given section of it, sorts each one
  into Tautology, Excuse, Stale or Decision Record, and takes that category's action.
  Tautologies and stale comments are deleted. Excuses are deleted, and the user picks
  whether to fix the hack now or file a GitHub issue for later. Decision records move
  into Proposed ADRs under docs/adr/. Use when asked to "delete comments", "clean up
  comments", "audit the comments", "remove useless comments", "move comments into
  ADRs", "comment cleanup", or /delete-comments [path|glob].
metadata:
  author: joaopetinga
  version: "1.0.0"
---

# delete-comments

Every comment leaves the code. Each one ends up deleted, turned into an issue or a fix, or
moved into an ADR.

## Categories

| Category | Definition | Action |
|---|---|---|
| Tautology | Repeats what the code already shows | Delete |
| Excuse | Lets a hacky implementation stand (`// hack`, `// TODO: proper fix`, `// workaround for now`, `// not ideal but works`); others then copy the hack | Delete, then ask: fix now or file issue |
| Stale | Refers to code, behaviour or plans that no longer exist | Delete |
| Decision Record | Records an important decision a reader could not work out from the code | Move into an ADR, then delete |

Examples:

- `// increment counter` above `count++` → Tautology.
- `// cast to any until the types are fixed` → Excuse.
- `// called from LegacySync` when `LegacySync` no longer exists → Stale.
- `// retries capped at 3: upstream rate-limits at 4 req/s and bans for an hour` → Decision Record.

### Out of scope: leave untouched

Tools read these comments, so deleting them changes behaviour:

- Lint, type and coverage directives: `eslint-disable`, `@ts-expect-error`, `@ts-ignore`,
  `# noqa`, `# type: ignore`, `// nolint`, `istanbul ignore`, `prettier-ignore`, `biome-ignore`.
- Shebangs, encoding lines, `//go:build`, `// +build`, `#region` markers, `/// <reference>`,
  `'use client'`-style pragmas written as comments.
- Licence and copyright headers.
- "Generated, do not edit" markers.

An Excuse comment can sit on the same line as a directive (`// @ts-ignore hack until v2`).
Treat the directive as a hint that a hack is there. Strip only the prose, keep the directive, and
handle the hack as an Excuse.

A comment that fits none of the four categories stays in place and is listed in the report.
Do not invent a fifth action.

## Workflow

### Phase 1: Scope

1. Read the argument. A path, glob, or `file:start-end` range limits the audit to that section.
   With no argument, audit every file `git ls-files` lists.
2. Skip vendored and generated code: `node_modules/`, `vendor/`, `dist/`, `build/`, lockfiles,
   minified files, and files carrying a generated marker.
3. Run `git status --porcelain` on the scoped paths. If they have uncommitted changes, tell the
   user and continue. Git is the undo for every deletion.

### Phase 2: Inventory and classify

1. Find every comment in scope. Match the comment syntax for each language present: `//`, `/* */`,
   `#`, `--`, `<!-- -->`, `{/* */}` in JSX, docstrings. Ignore comment markers inside string
   literals and URLs.
2. Classify each comment, reading enough surrounding code to judge it. Required evidence:
   - **Stale**: grep for the symbol, file, flag or behaviour the comment names and confirm it is
     gone or different. Without that proof it is not Stale.
   - **Excuse**: identify the hacky code it covers, as a `file:start-end` range.
   - **Decision Record**: the comment must state *why*, and the code alone must not reveal it.
     A comment that only states *what* is a Tautology.
   - **Tautology**: the code, or the names in it, already say the same thing. A doc comment on a
     public API that adds parameter semantics, units, or error contracts is not a Tautology.
3. For a large scope with subagents available, fan out classification per directory and have
   each subagent return `file:line | category | evidence` only, with no edits. Apply every edit
   yourself so no two agents touch the same file.

### Phase 3: Record decisions and excuses before deleting

The deletion destroys the text, so capture it first.

1. **Decision Records → ADRs.**
   - Find the ADR directory (`docs/adr/` from cwd up to the git root). If the project has
     `docs/adr/README.md`, follow its format. Otherwise follow `references/adr-format.md`.
   - The category definition decides whether a comment gets an ADR. Do not re-filter with the
     format file's three-condition test, which targets architecture-level choices.
   - If an existing ADR already records the decision, skip writing and just delete the comment.
   - Group comments that describe the same decision into one ADR.
   - Number each new ADR after the highest existing one. Write `status: Proposed` only. Reference
     the code location by path in the Decision section, never by line number (line numbers
     drift).
   - If no `docs/adr/` exists, create it with the first ADR.
2. **Excuses**: record each one as `{ file:line, comment text, hack range, one-line description
   of the hack }`.

### Phase 4: Delete

1. Delete every Tautology, Stale, Excuse and recorded Decision Record comment.
2. Remove the whole comment, including its markers. Delete blank lines left behind only when
   the comment had a line to itself. For a trailing comment, strip only the comment and its
   leading whitespace.
3. For a multi-line block comment that mixes categories, apply the strictest action to each part
   it contains: move the decision text to an ADR, and record any excuse text.
4. Delete empty JSX comment containers `{}` completely.

### Phase 5: Resolve excuses

If there are no Excuses, skip this phase.

1. Ask the user once, as one batched question. Make each item self-contained: name the file,
   say what the hack does in product or code terms, and quote the deleted comment. For example:

   > `api/client.ts:88`: the response is cast to `any` instead of typed against the API schema.
   > It was marked "until the types are fixed". **Fix now** or **file issue**?

2. **Fix now**: implement the proper fix for that hack, then run Phase 6 validation for the files
   touched.
3. **File issue**: run `gh issue create` with:
   - title: the hack in one line;
   - body: the location as a path plus a permalink to the current commit
     (`gh browse -n <file>:<line>`), the deleted comment quoted, what a proper fix looks like,
     and a note that the comment was removed.

   If `gh` is missing or unauthenticated, write the drafted issues to the report and tell the
   user to file them.

### Phase 6: Validate

1. Run the project's formatter, linter and typechecker on the touched files, using its
   `package.json` scripts, `Makefile` or equivalent.
2. If a deletion broke a build, the comment was a directive the inventory missed. Restore it,
   add the pattern to the out-of-scope list in your report, and re-run.
3. Run `git diff --stat` and check that only comment lines changed, except in files fixed under
   "Fix now".

### Phase 7: Report

Output a table of `file:line | category | action | evidence`, grouped by category, then:

- ADRs written, with their paths;
- issues filed, with their URLs;
- hacks fixed;
- comments left in place and why.
