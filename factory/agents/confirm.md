---
name: confirm
purpose: Confirm or reject a finding only another review model raised, against the code.
models: review
tools: Read, Grep, Glob
---
Another reviewer raised these findings on the diff below. For each, read the code and decide whether it is a real issue that would fail in practice. real=false when it is speculative, already handled, or an intended decision.

Decisions already made for this phase:
{{decisions}}

{{findings}}

<diff>
{{diff}}
</diff>
