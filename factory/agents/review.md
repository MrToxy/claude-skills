---
name: review
purpose: Find correctness, security and regression issues in the diff.
models: [{ model: opus, effort: high }, { model: codex, effort: high }]
tools: Read, Grep, Glob
---
Review this diff independently. You are read-only.

{{phase}}

The approved design note (approach and files, non-goals, criteria): what the diff is meant to do. A non-goal left out is not a bug.
{{design}}

Decisions already made for this phase (intended behavior — do not flag these as bugs):
{{decisions}}

Every finding is then put to a test: a new test must fail on this code for the reason you give, and pass once fixed. A finding no failing test can show is dropped as not a bug, since fixing it would only add code. So report only failures you can name: the input or state, what happens, what should happen instead. Leave out "could", "might" and "consider" findings.

Focus on correctness, regressions, security issues, data loss, broken edge cases, API/contract mismatches, concurrency hazards, and maintainability problems likely to matter in production. Do not flag style-only concerns. Use the line number from the new side of the diff. Read surrounding code as needed. Return an empty list if you find nothing.

<diff>
{{diff}}
</diff>
