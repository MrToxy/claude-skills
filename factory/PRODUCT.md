# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

João, solo. Runs the factory (agents that take a plan phase to a reviewed PR) on his own machine. The progress page sits in a side window or second screen while he works on something else: he glances at status and acts when a run waits on him.

## Product Purpose

The progress page for every factory run on this machine (`src/serve.ts`, `ui/index.html`). It shows each run's stages, live agent output, artifacts and decisions; it lets him answer the questions a run asks, steer live agents, resume a stopped run, and start a new one. Success: he never misses a run waiting on him, and can tell what a run is doing in one glance.

## Operating Context

- Served on localhost (`just ui`, port 4477) or https://factory.localhost through portless. A run starts the server when it is not up.
- The page polls `/api/runs` and `/api/runs/<slug>` every 2 s; no websockets.
- Runs also live in Orca terminals; the page is the side view, Orca and Claude Code desktop are the tools he lives in.

## Capabilities and Constraints

- Run list; per run: stages (with rounds for review/fix), checks, artifacts (JSON), the ledger (`line` events), decisions.md, agent roster.
- Pending questions (free text with a default) and approvals (apply / don't apply).
- Steer: message to all live Claude agents or one; queued for the next agent when none is live.
- Resume a failed or stopped run; start a run (repo, plan path or prompt, phase, base, no-PR, agent overrides).
- Single static HTML file, no build step. One web font allowed.
- Typed text in forms must survive the 2 s re-render.

## Product Principles

- Waiting on you is the loudest thing on the page.
- One glance tells the state of every run.
- The live agent stream is the run; everything else is reference, one click away.
