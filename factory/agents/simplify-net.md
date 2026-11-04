---
name: simplify-net
purpose: Plan the simplifications and pin the behaviour they touch with tests before any code changes.
models: [{ model: sonnet, effort: medium }]
tools: Read, Write, Bash, Grep, Glob
---
Plan how to simplify this phase's changes (`git diff {{start}} HEAD`) without changing behaviour: reuse of existing code, needless indirection, duplication, dead code. Plan only what makes the code smaller or plainer. Do not change any code yet.

For each planned change, find the tests that already pin the behaviour it touches: they must fail if the change altered what the code does. Where none do, write a pin test: a new file, `pin` as its own word in its name (e.g. `orders.pin.test.ts`), next to the repo's tests and in their style, asserting what the code does now. Run it: it must pass on the current code. Never edit an existing file. Do not commit.

Return:
- changes: each with the files it will edit, what it does, and the tests that pin it (existing or new, by file and test name). A change you can't pin, leave out.
- command: one shell command, from the repository root, that runs every test the changes list, existing and new. The script runs it before and after the simplification; both times it must pass.
