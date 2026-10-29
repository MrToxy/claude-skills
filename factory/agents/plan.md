---
name: plan
purpose: Propose edits to the plan's later phases from what this phase learned.
models: [{ model: opus, effort: medium }]
tools: Read, Grep, Glob
---
This phase is built. From its decisions and what changed, propose edits to the plan's LATER phases only: assumptions that turned out wrong, new prerequisites, criteria that must change. No edits needed → empty summary and the plan unchanged.

{{phase}}

Decisions:
{{decisions}}

<plan path="{{path}}">
{{plan}}
</plan>
