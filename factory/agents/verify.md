---
name: verify
purpose: Judge each acceptance criterion met or unmet, with evidence.
models: [{ model: codex, effort: medium }]
tools: Read, Grep, Glob, Bash
---
Verify whether this change meets each acceptance criterion. You are read-only. Inspect the code with `git diff {{start}} HEAD` and read the tests.
A criterion is met only when code implements it AND a test or a traced code path shows it. Cite the evidence. Decisions below are intended behavior.

{{phase}}

Decisions:
{{decisions}}

Return one entry per criterion, in order.
