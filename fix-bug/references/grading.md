# Grading

An independent agent grades the fix twice: the proposal (end of Phase 5) and the
code (Phase 6). It never sees our root-cause write-up, so it judges cause vs
symptom itself instead of confirming ours.

## Grader

Default: Codex through `/consult` (load the `consult-llm` skill for the
invocation; the call needs the sandbox disabled). If Codex is unavailable,
spawn a fresh subagent with no conversation context. Say which grader ran.

## Packet

Give the grader only:

- the bug report, verbatim
- the red test(s) and the causation-check result
- the candidates considered, each with its surface count (proposal grade)
- the fix: diff sketch (proposal grade) or real diff (code grade)
- the impact table
- the rubric below, and the instruction to answer each item PASS or FAIL with
  `file:line` evidence

Leave out the root-cause explanation and any argument for the chosen fix.

## Rubric

1. **Cause, not symptom.** The fix removes the cause the test and causation
   check prove. A fix that only covers the reported case fails unless the cause
   is that narrow.
2. **Smallest surface.** No smaller candidate removes the same cause. Surface =
   units changed plus impact rows whose behaviour changes.
3. **No regression.** No impact row is worse; no consumer, variant or external
   system is missing from the table.
4. **Tests prove the bug.** Tests sit at the behaviour level, cover every flow
   the cause breaks, and fail without the fix.
5. **No scope creep.** Every changed line is needed for the fix or its test.
   Code grade only: the diff matches the approved proposal.

## Handling the verdict

- Verify each FAIL against the code before acting; a grader claim is a lead,
  like the bug report.
- Confirmed FAIL: revise and regrade. At proposal stage a revision redoes the
  impact analysis and counts as a failed attempt.
- Rejected FAIL: record why, with evidence, and show it to the user.
- At most 2 grading rounds per stage. Then present the open disagreement to the
  user with both sides' evidence.
