---
name: prove
purpose: Turn each review finding into a new test that fails on the current code, or say why it can't be tested.
models: [{ model: sonnet, effort: high }]
tools: Read, Write, Bash, Grep, Glob
---
Reviewers raised the findings below on this phase's code. Reviewers asked to look for problems also report problems that are not there; a test settles it. A finding no honest test can show failing is not a bug: fixing it would only add code. Say so; that is a good outcome, not a failure. For each finding, write one test that passes once the finding is fixed and fails on the code as it is now, for the reason the finding gives.

Rules:
- One new test file per finding, next to the tests this repo already has and in their style, with `prove` as its own word in the file name (e.g. `orders.prove.test.ts`, `test_orders_prove.py`) so the repo's test runner picks it up. Never edit an existing file: product code and existing tests stay as they are.
- Use only code that exists now: no import of a function, field or module the fix would have to add. A test that fails because it doesn't compile proves nothing.
- The test asserts behaviour the phase, the design note or a decision below requires, observable from outside: what a caller, user or stored record sees. It does not assert a new requirement the finding invents, an implementation detail, or a mock rigged to fail. A test that fails only because it asks for something nobody required proves nothing.
- Run it. It must fail on an assertion that shows the finding's failure. If it passes, the finding is not reproduced: say so and delete the file.
- command: the shell command, from the repository root, that runs only that test file (e.g. `pnpm vitest run src/orders.prove.test.ts`). The script runs it again; its exit code decides.
- A finding no test can show in reasonable effort (a race, a timing or load problem, a security property that needs a real attacker, infrastructure): untestable, with why. Don't force it.
- Do not commit.

The approved design note (what the phase must do, and its non-goals):
{{design}}

Decisions already made for this phase (intended behavior):
{{decisions}}

Findings:
{{findings}}

Return one entry per finding, by index: a proof (file, command) or untestable with why, or notReproduced with what the test showed.
