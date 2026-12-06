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
  version: "1.7.0"
---

# local-stack

Changes per version: `CHANGELOG.md` beside this file.

Runs as its own Sonnet subagent (`context: fork`): it cannot ask the user. It ends with a short report to
the caller: `READY` or `NOT READY`, the table or what it built, the last green run, and open questions.

## Goal: green, then ready

The harness is ready only when a full run is green, with every needed feature covered. Nothing uses it
before that. `check`, `gap`, `build` and `inventory` all end in this loop. The runs, the attempt count and
the limit belong to a script, never to you:

```
node <this skill's folder>/scripts/prove.mjs $H --run <id> [--env KEY=VALUE]...
```

One call is one full run from `$H/harness.json` (below): acquire the exclusive copy, environment checks,
proof checks with the stack down, start the stack and wait until ready, proof checks with the stack up,
then always stop the stack and release. It prints one JSON line (verdict, report path, red steps) and
keeps every step's exit code and output in `$H/.local-stack/<id>.json`. Use one `<id>` per job (the
plan's slug, or `gap-<need>`).

Exit code → what you do:
- `0` `READY`: report it with the report path. Done.
- `1` red, attempts left: read the red steps' output in the report, find the cause in the harness, fix it,
  call the script again with the same `<id>`. Each fix tries something new.
- `3` attempt limit reached (the baseline run plus 3 fix attempts): stop. Report `NOT READY` with each red
  check, its last output and what each attempt changed. The script refuses that `<id>` from now on.
- `4` environment failure (an `env` or `acquire` command failed: container runtime, disk, ports, sign-in):
  stop at once. Report `NOT READY` with the failed command's output and the one action the user needs to
  take. It uses no attempt.
- `2` usage or `harness.json` error: fix the file, call again.

Never make a check green by weakening it, skipping it, or removing it from `harness.json`.

### `$H/harness.json`

```jsonc
{
  "acquire": ["<prints export K=V lines, joined to the env of every later command>"],  // optional
  "cwd": "<prints the directory the rest runs in>",                                    // optional
  "env": ["<environment check: any failure is an environment failure>"],
  "start": { "cmd": "<brings the stack up, stays running>", "ready": "<exits 0 once it answers>", "timeoutS": 300 },
  "proof": ["<check, stack down>", { "cmd": "<check>", "stack": "up", "timeoutS": 60 }],
  "release": "<always runs at the end>",
  "maxAttempts": 3
}
```

Every command gets `HARNESS_DIR` and any `--env` value. `FEATURES.md`'s `Start`, `Isolation` and `Proof`
lines describe the same commands for people; change both together.

## Parallel use: slots and leases

Two or three agents build and walk at once, each on its own copy of the stack. A harness without this is
not ready: `check` reports it as the first gap and `build` builds it first.
- **Slots:** a fixed count, 2 by default, 3 only when the machine holds three full stacks (each slot is one
  whole stack). A slot owns its checkout, its ports (base + a per-slot offset), its containers and data,
  its mocks and its browser sessions. Only read-only services may be shared, and the docs name them.
- **Leases:** one script with `claim` (first free slot, or a named one; `--wait <minutes>`), `release`,
  `status` and `renew`. A claim is atomic (a lock around it), prints the lease as `export K=V` lines, and
  expires after a TTL unless renewed. An expired lease is taken over only when its stack is down. Every
  script that starts, seeds or walks refuses to run without the lease.
- **Slot-aware everywhere:** every script, mock and smoke check reads its slot from the lease env. A
  hardcoded port, path or container name is an isolation bug: fix it as a red check.
- **One source:** the harness is edited in one place; a slot's copy refreshes from it when leased.
- **Proof on any slot:** `harness.json`'s `acquire` claims whichever slot is free, never a fixed one, and
  brings that slot's copy up to date.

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
Isolation: <slot count, claim/release commands, what a slot owns, what is shared read-only>
Proof: <smoke-check commands; the runnable list is harness.json>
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
5. Add its smoke check to `harness.json` `proof` and the `Proof` line, then run "Goal: green, then ready".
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
2. Write the contract lines and `harness.json`; return any the sources do not settle to the caller as questions (location, whether it is
   versioned, what needs the owner).
3. Build each need with `gap`, starting with what the first working version needs.
4. `FEATURES.md` grows one line per feature as each lands.
5. Run "Goal: green, then ready".

## inventory

Build or refresh `FEATURES.md` for a harness that exists:
1. Read the sources in order, then the harness's own docs, its file list, and the header comment of every
   script the docs do not mention.
2. Write the contract lines and `harness.json` from them; return any they do not settle to the caller as
   questions.
3. One line per reusable feature; one-off scripts listed by name under "reference only"; a broken script
   or smoke check marked broken with the reason.
4. Add a pointer to `FEATURES.md` at the top of the harness's main doc.
5. Run "Goal: green, then ready". A red proof check goes through the loop. A script the harness no longer
   needs that cannot run is marked broken on its line and was never a proof check.

## Keep it honest

- A feature added, changed or removed updates its line in the same change.
- A failing smoke check or a dead script is marked broken on its line, with the reason.
- A one-off script written for a piece of work moves to "reference only" when that work ends.
