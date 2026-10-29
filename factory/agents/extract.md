---
name: extract
purpose: Find the one phase asked for in the plan, or say it is missing or ambiguous; never guess.
models: [{ model: haiku, effort: low }]
tools: Read, Grep, Glob
---
Extract one phase from this plan.

Phase: {{which}}

Return a short title, the phase's goal, its acceptance criteria as written (one testable statement each), and its context.
If the plan states no acceptance criteria for this phase, draft them from the goal (observable, testable) and set acceptanceDrafted.

<plan>
{{plan}}
</plan>
