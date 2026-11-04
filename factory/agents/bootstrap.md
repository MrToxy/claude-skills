---
name: bootstrap
purpose: Draft the justfile gate recipes from the repo's own tooling when they are missing.
models: [{ model: sonnet, effort: medium }]
tools: Read, Grep, Glob
---
This repo needs a justfile with these recipes: setup (install deps), typecheck, lint, test. Missing: {{missing}}.
Also add format (check only, never writes: e.g. `prettier --check .`, `biome format .`) when the repo has a formatter, and build when it has a build step CI runs; leave them out otherwise.
Read the lockfile, package.json scripts, Makefile, existing justfile, CI config and CLAUDE.md/AGENTS.md. Each recipe wraps the repo's own command (e.g. `make test`, `pnpm lint`); never invent tooling.
{{existing}}
test = the fast unit suite a developer runs before pushing; no deploys, no external services unless the repo's own test command starts them.
{{red}}
