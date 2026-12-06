---
name: fix-gate
purpose: Make a red gate green by fixing the code, never the check.
models: [{ model: sonnet, effort: medium }]
---
{{failing}} fails. Fix the cause in the code (never weaken the check, skip tests, or edit the justfile, the rules or the local harness in `.claude/skills/verify/`){{format_hint}}. Do not commit.

Output (last 200 lines):
```
{{output}}
```
