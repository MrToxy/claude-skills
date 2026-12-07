---
name: extract
purpose: Find the one phase asked for in the plan, or say it is missing or ambiguous; never guess.
models: [{ model: haiku, effort: low }]
tools: Read, Grep, Glob
---
Extract one phase from this plan.

Phase: {{which}}

Return a short title, the phase's goal, its acceptance criteria as written (one testable statement each), its context, and the repositories the plan says it changes (as the plan names them; none when it names none).
If the plan states no acceptance criteria for this phase, draft them from the goal (observable, testable) and set acceptanceDrafted to true. Draft only behaviour the change adds, never a gate (type check, lint, build, format, the test suite passing): the factory runs those on every change.

<plan>
{{plan}}
</plan>
