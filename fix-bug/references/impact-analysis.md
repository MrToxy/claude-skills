# Impact analysis

Run for every fix attempt. A row that is worse after the fix fails the attempt.

## 1. Call-site table

| Call site | Consumer / variant | Today | After fix | Worse? |
|---|---|---|---|---|

List every caller of every changed unit, crossed with every variant (tenant,
locale, user type, feature flag). Include callers that look unreachable and mark
them latent, with the evidence.

## 2. Questions per row

- Does the result change? If so, was that change asked for?
- Does an error that used to be swallowed now surface, or the reverse?
- Does an external system now receive input it never got before (new tenant,
  new id)? What does its handler do with it?
- Do other consumers of the same identifier still resolve it the same way? A
  fix in one path that leaves a sibling path on the old resolution splits the
  system (e.g. writes to tenant A, reads from tenant B).

## 3. Type and contract changes

- Who constructs the changed type? Fixtures, tests, other packages, generated
  or published builds.
- Is the changed module consumed outside this repo?

## 4. Data already damaged

- Which rows, links or events did the bug skip or corrupt, and since when?
- Does repair need both directions (create missing, remove stale)?
- Is the repair idempotent? Verify against the external system's code.

## 5. Verdict

- No row worse: proceed to proposal.
- A row worse: record the attempt and regression, revise, rerun.
- 3 failed attempts: stop and ask the user.
