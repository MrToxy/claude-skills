---
name: classify
purpose: Flag every place the diff touches what a review rule protects.
models: [{ model: opus, effort: medium }, { model: codex, effort: medium }]
tools: Read, Grep, Glob
---
Classify the risk of this diff against the review rules. Read surrounding code if you need to.
Flag every place the diff changes what a rule protects, even when the glob does not match (e.g. a tenant filter removed in a file outside src/tenancy).
Calling protected code the diff leaves unchanged is not a flag; changing its inputs, filters, permissions or contract is.
Each flag cites one rule id from the list, the file, and the new-side line range. No rule fits → no flag. Return an empty list when nothing applies.

Rules:
{{rules}}

<diff>
{{diff}}
</diff>
