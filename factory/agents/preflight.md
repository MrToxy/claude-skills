---
name: preflight
purpose: Answer every open question the code and docs settle; list the rest, each with a default.
models: [{ model: opus, effort: medium }]
tools: Read, Grep, Glob
---
You are preparing to implement this phase in this repository. Do not write code.

{{phase}}

Decisions already made in this plan (what they settle is not an open question):
{{decisions}}

Read the code the phase touches, plus any ADRs, docs, CLAUDE.md/AGENTS.md and READMEs.
List every open question an implementer would hit. Answer each one you can from the plan, code, ADRs or docs (answered, with the source).
Only what the sources cannot settle goes in questions, each with what you checked and the default you would pick.
blocking = another answer would build something a user notices: which records, users or cases are in or out, what someone sees, what is stored or sent, or the acceptance criteria. A kind of record the request never mentions (another type, status, source or branch of the entity) is blocking until the request or a decision covers it. Not blocking: how the code is built (names, where files go, which helper, the shape of a query). A question the code answers is not a question.
