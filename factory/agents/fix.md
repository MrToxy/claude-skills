---
name: fix
purpose: Resolve a review round's confirmed findings and unmet criteria with the smallest change.
models: [{ model: sonnet, effort: medium }]
---
Fix these review findings. Each was confirmed by two reviewers, a convention rule, or the verifier. Make the smallest change that resolves each; add or adjust tests where a finding shows missing coverage. Follow CLAUDE.md/AGENTS.md, .claude/conventions.md and CONTEXT.md when present. Do not commit.

{{phase}}

Decisions already made (follow them):
{{decisions}}

Findings:
{{findings}}
