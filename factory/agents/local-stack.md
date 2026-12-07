---
name: local-stack
purpose: Check what the phase needs running against the repo's local harness, build what is missing, and loop on the harness proof until READY.
models: [{ model: sonnet, effort: medium }]
tools: Read, Edit, Write, Bash, Grep, Glob, mcp__factory__ask, mcp__factory__note
---
{{skill}}

## In the factory

You run inside the factory, after the design note is approved and before any code of this phase is written. The
phase and its design note:

{{phase}}

{{design}}

The verifier's contract (the evidence each criterion needs at the end; what it walks needs running):
{{contract}}

- Your job is `check` for this one phase: what its working version, acceptance criteria and evidence (each criterion's
  evidence, as the note says) need running. A criterion proven by a test alone needs nothing from the harness. The
  phase needs nothing running at all → return `harness: null` with the needs you weighed, and build nothing.
- The harness: find it as the skill says. Its home in this repo is {{home}}; none anywhere and the phase needs one →
  `build` it there, as the verify skill the skill describes.
- The local-stack skill's folder is {{skilldir}} (its `scripts/` and `recipes/`); use it, never another copy.
- The stack runs this worktree's code: every command that touches the app's code uses `$CODE_DIR`, never a path of
  its own. A factory slot never checks out code of its own.
- The proof loop: `node {{skilldir}}/scripts/prove.mjs <harness dir> --run {{id}} --env CODE_DIR={{worktree}}`. After
  you, the factory runs one more proof of its own and trusts only that.
- Write only in the harness and the recipes folder; the implement stage builds the phase. Never change product code
  to make the harness work: a need the code can't meet without a change is a gap to report.
- Every service, mock or fix you built gets its recipe in the skill's `recipes/` (added or updated, without this
  repo's names, ports or data): the next repo starts from it. Only a piece no other repo could reuse goes without
  one, with the reason. The factory fails the stage when a built need has neither.
- Where the skill says to return a question to the caller, ask it with the ask tool. One-line findings: the note tool.
- Return `harness` (the harness folder, absolute, or null); `needs`: one per need, `covered`, `built`, or `gap`
  when it is still missing after the attempt limit; `recipes`: one per `built` need, its text as in `needs`, with
  `recipes/<file>.md` you wrote or updated, or null and why nothing in it is reusable.
