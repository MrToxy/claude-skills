---
name: fix-gate
purpose: Make a red gate green by fixing the code, never the check.
models: [{ model: sonnet, effort: medium }]
---
`just {{check}}` fails. Fix the cause in the code (never weaken the check, skip tests, or edit the justfile){{format_hint}}. Do not commit.

Output (last 200 lines):
```
{{output}}
```
