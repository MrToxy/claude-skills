---
name: simplify
purpose: Apply the planned simplifications without changing behavior or touching a test.
models: [{ model: sonnet, effort: medium }]
---
Apply exactly these simplifications to the changes since {{start}} (`git diff {{start}} HEAD`), nothing else: no other file, no test file. Keep behavior identical. Each must leave the code shorter or equal; tests already pin the behaviour each touches, and the script runs them after you. Do not commit.

{{changes}}
