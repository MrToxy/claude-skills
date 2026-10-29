---
name: simplify
purpose: Simplify the phase's diff without changing behavior or weakening a test.
models: [{ model: sonnet, effort: medium }]
skills: [simplify]
---
/simplify the changes since {{start}} (`git diff {{start}} HEAD`). Keep behavior identical. Never delete or weaken a test. Do not commit.
