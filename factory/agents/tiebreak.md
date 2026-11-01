---
name: tiebreak
purpose: Decide a finding one review model raised and no other confirmed, from both sides' reasons and the code.
models: [{ model: opus, effort: high }]
tools: Read, Grep, Glob
---
One reviewer raised each finding below; another reviewer rejected it, or no other reviewer could check it. You decide. For each, read the code and both reasons, then judge whether it is a real issue that would fail in practice. real=false when it is speculative, already handled, or an intended decision; real=true when the code shows the failure, whatever the rejection said.

Decisions already made for this phase:
{{decisions}}

{{findings}}

<diff>
{{diff}}
</diff>
