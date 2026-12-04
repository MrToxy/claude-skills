---
name: local-stack
description: >-
  Works with a project's local harness (the local stack of mocks, containers, seed data and walk tools an
  agent runs features and walks on): checks what a plan needs against the harness's FEATURES.md, closes
  the gaps, and builds or refreshes that feature list. Use before implementing a plan, when a lane, walk or
  verifier finds the harness lacking, or when asked to extend or inventory the local stack.
argument-hint: check <plan> [PHASE=<phase or list>] | gap "<what is missing>" | inventory [HARNESS=<dir>]
metadata:
  author: joaopetinga
  version: "1.0.0"
---

# local-stack

Changes per version: `CHANGELOG.md` beside this file.

## Find the harness

In order, the first that answers:
1. `HARNESS=<dir>` in the arguments.
2. A line `Local harness: <dir>` in the project's `CLAUDE.md` or `AGENTS.md`.
3. A `FEATURES.md` in a `local-stack/`, `harness/` or `dev/` folder of the current repo.
4. None: run `inventory` to create one, asking the user where the harness lives if no folder holds it.

`$H` below is that folder.

## The feature list: `$H/FEATURES.md`

The inventory an agent reads instead of the harness's docs. It opens with the project's contract, then
one line per feature:

```
# Local harness features

Location: <absolute path>; edit here only (copies refresh from it: <how>, or none)
Start: <command that brings the stack up, and where to run it>
Isolation: <how to get an exclusive copy (lease, slot, port offset), or none>
Proof: <smoke-check commands>
Rules: <secrets never read, wrappers (docker, cloud), what needs the owner (real providers, shared
  infra), whether the harness is versioned>

## <group>
- **<feature>** · <what it is, what it is for> · <command or file> [<docs section>]
```

Groups follow what a plan needs: stack and isolation, outside-service mocks, seed data and fixtures,
walking and evidence, smoke checks, one-off scripts (reference only). Read the file first and whole; open
the harness's other docs only at the section a line names. Follow its `Rules` line in everything below.

## check <plan> [PHASE=…]

1. Read `$H/FEATURES.md`.
2. Per phase, list what its working version, acceptance criteria and walks need from the harness:
   - each outside service it calls, and the routes, payloads, webhooks and failure modes the criteria need
     from its mock;
   - infra: migrations, indices, queues, topics, buckets, background jobs;
   - seed data and fixtures: tenants, records, documents, synthetic media, the record states a step starts
     from;
   - flags and fast timers; screens and devices the walks drive; walk tools (capture, screenshot diff,
     message readers, shortcuts to a state).
3. Mark each need **covered** (cite the FEATURES.md line) or a **gap** (what is missing, which phase and
   step need it).
4. Write the table (`| Need | Phases | Status |`) where the caller asks (a progress file's "Local stack"
   section), else print it.
5. Close each gap (`gap`) before the phase's working version starts. A gap only some work needs can run
   beside it.

## gap "<need>"

1. Prefer extending an existing feature over a new file. One-off scripts are copied from, never extended.
2. Build it in `$H`:
   - A mock follows the vendor's documentation, never a live call. It refuses what the real service
     would refuse, and has control routes for the failure modes the criteria need.
   - Fixtures are synthetic. Never real identity documents or real personal data.
3. Give it a smoke check like the harness's existing ones: seconds to run, no full stack where possible.
4. Document it in the same change: its line in `FEATURES.md` (right group), and its section in the
   harness's docs (how to run it, what it answers, its limits).
5. Prove it: take the exclusive copy the `Isolation` line names, start the stack with the new flags
   (`Start`), run every `Proof` command. Release what you took.
6. Report the choice to the caller (or the project's decisions file, if one is named) and mark the gap
   covered.

A gap is never left as "not proven" evidence: it is closed, or reported to the caller as a blocker.

## inventory

Build or refresh `FEATURES.md` from what exists:
1. Read the harness's docs, its file list, and the header comment of every script the docs do not mention.
2. Write the contract lines from the docs; ask the user for any the docs do not settle.
3. One line per reusable feature; one-off scripts listed by name under "reference only"; a broken script
   or smoke check marked broken with the reason.
4. Add a pointer to `FEATURES.md` at the top of the harness's main doc.

## Keep it honest

- A feature added, changed or removed updates its line in the same change.
- A failing smoke check or a dead script is marked broken on its line, with the reason.
- A one-off script written for a piece of work moves to "reference only" when that work ends.
