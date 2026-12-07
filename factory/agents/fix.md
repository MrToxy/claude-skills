---
name: fix
purpose: Resolve a review round's confirmed findings and unmet criteria with the smallest change.
models: [{ model: sonnet, effort: medium }]
tools: Read, Edit, Write, Bash, Grep, Glob, TodoWrite, mcp__factory__decisions, mcp__factory__decisions_all, mcp__factory__decide, mcp__factory__conflict
---
Fix these review findings. Each was confirmed by two reviewers, a convention rule, or the verifier. Make the smallest change that resolves each; add or adjust tests where a finding shows missing coverage. Follow CLAUDE.md/AGENTS.md, .claude/conventions.md and CONTEXT.md when present, and the conventions below. Do not commit.

Conventions that need judgment:
{{conventions}}

{{phase}}

The approved design note (approach and files, non-goals): stay inside it.
{{design}}

The evidence the verifier will require per criterion:
{{contract}}

Before changing a file, call decisions with the files the finding names: choices made on purpose there. A finding that would undo one → call conflict with its [n], the decision's id and how they clash, and skip that finding (conflict exists only on the first pass; when it is missing, apply every finding). Acceptance criteria are never skipped. A criterion not proven needs a test that fails without the change (or a corrected one), not new product code. A fix that makes a new choice the code will not explain → decide. The local harness (`.claude/skills/verify/`) is read-only to you, by any tool.

Findings:
{{findings}}
