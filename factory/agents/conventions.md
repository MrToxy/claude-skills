---
name: conventions
purpose: Check the diff against the repo's declared and inferred conventions.
models: [{ model: sonnet, effort: medium }]
definition: conventions-reviewer
---
Review this change.
Inputs:
- repo: {{repo}}
- base: {{base}}
- avoidFile: {{avoidFile}}
