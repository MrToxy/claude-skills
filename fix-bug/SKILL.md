---
name: fix-bug
description: >-
  Investigates a reported bug end to end before touching code: tracks it down,
  proves it with a failing test plus a causation check (and an agent-browser
  repro for UX/UI bugs), maps how the affected
  code and every external system it talks to actually behave, finds the root
  cause, and proposes the smallest-surface fix with a per-call-site impact
  analysis. Iterates the proposal until it harms no other feature, asking the
  user after 3 failed attempts. An independent agent (Codex via /consult)
  grades the proposal and, after /simplify, the code. Waits for approval before
  fixing. Manual only: invoke as /fix-bug with a ticket, issue link, or bug
  description.
disable-model-invocation: true
metadata:
  author: joaopetinga
  version: "1.1.0"
  tags: [debugging, root-cause, tdd, impact-analysis]
---

# fix-bug

Turn a bug report into a proven root cause and an approved fix. Six phases; the
first five change no production code. Phase 6 runs only after the user approves.

Input: a ticket (pasted text, ID, or link) or a plain bug description.
Output: a red test on a branch (plus before/after browser screenshots for UX/UI bugs), a root-cause explanation, a fix proposal with an
impact table, open questions for the user, and after approval the fix, commits
and any repair or follow-up the user asks for.

Treat the report as a hypothesis. Its diagnosis, proposed fix and claims ("re-sending
is safe", "X is skipped on purpose") are leads to verify, never facts.

## Phase 1 — Track it down

1. Restate the symptom in one line: who sees what, where, since when.
2. Locate the code path from the user-visible symptom inward (route → service →
   lookup/config → external call). Name each hop as `file:line`.
3. Verify every factual claim in the report against primary sources: `git show`
   the suspected commit, read the function, check dates against `git log`.
4. Create the branch the report suggests, or one named after the bug.

If the code path can't be found within ~10 searches, show the user what you
searched and ask where the feature lives.

## Phase 2 — Prove it is real

1. Write a failing test at the behaviour level the user cares about (the
   external call that should happen, the value that should come back). Avoid
   testing the suspected helper alone; that proves the theory, not the bug.
2. Cover every flow the same cause breaks (e.g. both link and unlink), one test each.
3. Run it: confirm red, and that it fails for the expected reason.
4. Causation check: temporarily undo the suspected cause (revert the commit,
   remove the config entry) and rerun. It must go green. Restore afterwards and
   confirm `git status` shows only your test changes.
5. Record the baseline: run the full suite on the default branch and save the
   names of tests that already fail. Regressions are judged against this list.
6. UX/UI bugs: also reproduce the symptom in a real browser with the
   `agent-browser` CLI (load the `agent-browser` skill first; never Playwright or
   other browser tools unless the user names them). Drive the exact user steps
   from the report against the local app (or the deployed site if read-only),
   and save a screenshot of the broken state to the scratchpad as the browser
   red. A unit test alone does not prove a UI bug; the browser repro does not
   replace the test either. Do both.

If the browser repro needs a login, data or an environment you don't have,
say what is missing and ask; don't fake the state.

If the test passes on current code, the bug is not where the report says.
Report that with the evidence and return to Phase 1. If the causation check
stays red, the suspected change is not the (only) cause; keep looking.

## Phase 3 — Understand the system

Read `references/system-map.md` and fill in each section for this bug. Minimum:

1. Every caller of the faulty unit, with what each one does with its result.
2. The concepts the code conflates (e.g. one config map holding both real
   tenants and website-only branches). Name both concepts explicitly.
3. Each external system on the path. Read its code when available (handler,
   validation, DB writes), not only the client SDK: what it does with unknown
   inputs, whether it is idempotent, what errors it returns, and whether the
   caller swallows them.
4. How identifiers flow: which value is raw request input and which is resolved,
   and which consumers use which.

Domain facts the code cannot settle (what a tenant really is, which system owns
which data) belong to the user. Ask, giving the code evidence for each side.
When the user corrects the model, re-check the proposal against the correction
instead of defending it.

## Phase 4 — Root cause

1. State why it broke and why nobody noticed (silent skip, swallowed error).
2. Separate cause from symptom. A fix that only handles the case in the report
   (one tenant, one entry) is a symptom fix unless the cause is that narrow.
3. Ask: what stops this from recurring? Prefer a guard the compiler or a test
   enforces over a convention.

## Phase 5 — Propose, analyse impact, iterate

1. Draft at least 2 candidate fixes at different points on the code path. The
   report's suggested fix is one candidate, not the default. Reuse existing
   concepts first.
2. Pick the candidate with the smallest surface that still removes the cause.
   Surface = units changed plus call sites whose behaviour changes. A smaller
   diff that only patches the symptom loses (Phase 4.2).
3. Run the impact analysis in `references/impact-analysis.md`. Produce the
   per-call-site table: today vs after the fix, for every consumer, tenant or
   variant, plus data already damaged by the bug.
4. If any row is worse after the fix, that is a failed attempt. Revise the fix
   and redo step 3.
5. Stop after 3 failed attempts. Present each attempt and the regression it
   caused, then ask the user to choose: accept a named trade-off, narrow the
   scope, or supply missing domain facts.
6. Grade the proposal with an independent agent per `references/grading.md`.
7. Present the surviving proposal:
   - the red test and causation evidence
   - the root cause in 2–3 lines
   - the candidates considered and why this one has the smallest surface
   - the fix as a diff sketch or file list
   - the impact table
   - the grader's verdict, and any FAIL you rejected with the evidence
   - repair needed for data the bug already damaged
   - anything deliberately out of scope (offer to open an issue)
   - open questions last, each with context, options and a recommendation
8. Wait for explicit approval. Do not edit production code before it.

## Phase 6 — Fix (after approval)

1. Implement the approved fix only. If implementation reveals a new impact,
   stop and report it before continuing.
2. Add a test that pins the fix for every variant (e.g. a table typed over every
   config key, so a new entry can't skip classification).
3. Prove the tests are red without the fix (`git stash` the production change)
   and green with it.
4. Run the full suite and diff the failures against the Phase 2 baseline. Run
   typecheck, lint and formatter on touched files; fix what they report.
5. Run `/simplify` on the fix. Keep only edits to lines the fix already
   changed; discard anything that widens the surface. Then redo steps 3–4.
6. Grade the code with an independent agent per `references/grading.md`.
7. UX/UI bugs: repeat the Phase 2 browser steps with `agent-browser` on the
   fixed build and save the screenshot as the browser green. Also check the
   screens the impact table flagged, not only the reported one.
8. Commit by logical unit, following the repo's commit rules.
9. Repair scripts and other one-offs: ask whether they belong in the repo or
   stay local before committing them.
10. Report what landed, what is outstanding (repair runs, deploys), and links
    to any PR or follow-up issue.

## Rules

- Never fix before Phase 5 approval, even when the fix looks obvious.
- Never repeat a claim about another system without reading its code.
- Preserve existing behaviour for every consumer not named in the bug. Changes
  to anything else go in the impact table and need approval.
- Revert causation experiments immediately; never commit them.
- If an external system, credential or database is unreachable, say which
  evidence is missing instead of inferring it.
