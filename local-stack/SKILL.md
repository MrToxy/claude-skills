---
name: local-stack
description: >-
  Works with a project's local harness (the local stack of mocks, containers, seed data and walk tools an
  agent runs features and walks on): checks what a plan needs against the harness's FEATURES.md, closes
  the gaps, and builds or refreshes that feature list. Use before implementing a plan, when a lane, walk or
  verifier finds the harness lacking, or when asked to extend or inventory the local stack.
argument-hint: check <plan> [PHASE=<phase or list>] | gap "<what is missing>" | build | inventory [HARNESS=<dir>]
context: fork
agent: general-purpose
model: sonnet
effort: medium
metadata:
  author: joaopetinga
  version: "1.5.0"
---

# local-stack

Changes per version: `CHANGELOG.md` beside this file.

Runs as its own Sonnet subagent (`context: fork`): it cannot ask the user. It ends with a short report to
the caller: `READY` or `NOT READY`, the table or what it built, the last green run, and open questions.

## Goal: green, then ready

The harness is ready only when a full run is green: on an exclusive copy (`Isolation`), the stack starts
(`Start`) and every `Proof` command passes, with every needed feature covered. Nothing uses it before that.
`check`, `gap`, `build` and `inventory` all end in this loop:

1. Run it: take the copy, start the stack, run every proof command; keep each command's exit code and
   output.
2. All green → `READY`, with the commands and their results. Release the copy.
3. Red → a fix attempt: find the cause of every red check in the harness, fix it, then repeat the full
   run (step 1). **At most 3 fix attempts.** If the full run after the 3rd is still red, stop: report
   `NOT READY` with each red check, its last output and what each attempt changed. Count the attempts in
   the report ("attempt 2 of 3") so the limit is visible. An attempt that repeats an earlier fix is wasted:
   each one tries something new.
4. An environment failure (container runtime down, disk full, port taken by something outside the
   harness, sign-in, network) is not looped on: stop at once and report it `NOT READY` with the command,
   its output and the one action the user needs to take.

Never make a check green by weakening it, skipping it, or removing it from `Proof`.

## Find the harness

In order, the first that answers:
1. `HARNESS=<dir>` in the arguments.
2. A line `Local harness: <dir>` in the project's `CLAUDE.md` or `AGENTS.md`.
3. A `FEATURES.md` in a `local-stack/`, `harness/` or `dev/` folder of the current repo.
4. None: a harness exists without a list → `inventory`; no harness at all → `build`. Return to the caller asking where it
   lives (or should live) if no folder settles it.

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
6. Run "Goal: green, then ready". The working version starts only on `READY`.

## gap "<need>"

1. Prefer extending an existing feature over a new file. One-off scripts are copied from, never extended.
2. Build it in `$H`:
   - A mock follows the vendor's documentation, never a live call. It refuses what the real service
     would refuse, and has control routes for the failure modes the criteria need.
   - Fixtures are synthetic. Never real identity documents or real personal data.
3. Give it a smoke check like the harness's existing ones: seconds to run, no full stack where possible.
4. Document it in the same change: its line in `FEATURES.md` (right group), and its section in the
   harness's docs (how to run it, what it answers, its limits).
5. Add its smoke check to `Proof`, then run "Goal: green, then ready" with the new flags.
6. Only on `READY`: report the choice to the caller (or the project's decisions file, if one is named) and
   mark the gap covered.

A gap is never left as "not proven" evidence: it is closed, or reported to the caller as a blocker.

## Sources, cheapest first

`build` and `inventory` read in this order, and stop at a source once the question is settled:
1. **Dependency manifests**, read directly (no tool, direct dependencies only), in every workspace
   package: `package.json`, `pyproject.toml` / `requirements*.txt`, `go.mod`, `Cargo.toml`, `Gemfile`,
   `composer.json`, `pom.xml` / `build.gradle*`. From them: the outside services (vendor SDKs), data stores
   and queues (drivers, clients), and the test tooling already present (container runners, request
   mocking, emulators). A vendor called over plain HTTP has no SDK to show here; step 4 finds it.
2. **`README.md`**: how the project runs locally today, its services, env vars, scripts.
3. **`CLAUDE.md` / `AGENTS.md`**: project rules, dev commands, what agents must not touch.
4. **The code**, last and targeted, only for what 1–3 leave open: where each vendor client is built (the
   seam a mock routes through), outside hosts called with plain HTTP, the env var names it reads (never
   values), which webhooks come in, which jobs and queues run.

## build

For a project with no harness, or a plan that needs a new part of one:
1. Read the sources in order. Write the needs list: each outside service → a mock (or the vendor's
   official emulator) and the seam it routes through; each data store and queue → a container or an
   emulator; seed data; the flows the walks drive → walk tools.
2. Write the contract lines; return any the sources do not settle to the caller as questions (location, whether it is
   versioned, what needs the owner).
3. Build each need with `gap`, starting with what the first working version needs.
4. `FEATURES.md` grows one line per feature as each lands.
5. Run "Goal: green, then ready".

## inventory

Build or refresh `FEATURES.md` for a harness that exists:
1. Read the sources in order, then the harness's own docs, its file list, and the header comment of every
   script the docs do not mention.
2. Write the contract lines from them; return any they do not settle to the caller as questions.
3. One line per reusable feature; one-off scripts listed by name under "reference only"; a broken script
   or smoke check marked broken with the reason.
4. Add a pointer to `FEATURES.md` at the top of the harness's main doc.
5. Run "Goal: green, then ready". A red proof check goes through the loop. A script the harness no longer
   needs that cannot run is marked broken on its line and was never a proof check.

## Keep it honest

- A feature added, changed or removed updates its line in the same change.
- A failing smoke check or a dead script is marked broken on its line, with the reason.
- A one-off script written for a piece of work moves to "reference only" when that work ends.
