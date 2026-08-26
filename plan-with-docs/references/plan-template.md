# Plan Template (tracer-bullet vertical slices)

Default plan layout for `plan-with-docs` output. Use this structure unless refining an existing plan with its own structure.

## Contents

- Front matter — header, Architectural decisions, PRD constraints, Acceptance gate, metrics, ADRs, glossary, open questions
- Phase blocks, **last in the file** (per-phase acceptance criteria + tasks, each with test cases and a regression guard + completion gate)
- Vertical-slice rules + Task rules

The AC-N referencing, embedding, and gating rules — and the test-case decomposition contract (encode behavioral cases, not test code) — are defined once in `references/prd-format.md`; this template only shows the resulting output shape.

---

```md
# Plan: <Feature Name>

> Source ADR: [docs/adr/<basename>](../adr/<basename>)
> — OR — Source PRD: <path>
> — OR — Refined from: <existing plan path>
> — OR — Origin: raw idea
>
> Constrained by PRD: [<path>](<path>)   <!-- only when a PRD is a constraint but not the driving source -->
> Execution inputs: run with BOTH this plan and the canonical PRD (`<path>`) loaded; the PRD is the source of truth for all AC-N criteria. <!-- omit if no PRD -->

## Architectural decisions

Durable decisions that apply across all phases. Cite any loaded Accepted ADRs that constrain the plan.

Constrained by: ADR-0001 (<title>), ADR-0003 (<title>).

- **Routes**: …
- **Schema**: …
- **Key models**: …
- **Auth**: …
- (add/remove sections as appropriate)

---

## PRD constraints

<!-- Only when a PRD is loaded. Reference criteria by AC-N ID (contract: references/prd-format.md). -->

**Goals** (intent/scope only — non-gating):

- <goal>

**Acceptance-criteria traceability** (every AC-N maps to exactly one phase — total coverage):

| AC-ID | Story | → Phase |
|-------|-------|---------|
| AC-1  | <story> | Phase 1 |
| AC-2  | <story> | Phase 2 |

**Non-goals respected** (slices must not cross these):

- <non-goal> — *because <reason>*

---

## Acceptance gate (whole-PRD)

<!-- Closing section when a PRD is loaded. NOT a `## Phase` heading: every phase must own at
     least one task, and this section has none. Acceptance criteria ONLY — no metrics. -->

Re-verify every PRD acceptance criterion as a whole (UAT / exit criteria):

- [ ] **AC-1** — <how verified: test / manual>
- [ ] **AC-2** — <how verified>
- [ ] … (every AC-N)

> ☐ **Feature complete only when all AC-N are checked.**

---

## Post-launch success metrics

<!-- Only when a PRD is loaded. Non-gating (see references/prd-format.md). -->

| Metric | Tied to goal | Baseline | Target | How measured |
|--------|--------------|----------|--------|--------------|
| <metric> | <goal> | <baseline> | <target> | <method> |

> Measured **after shipping**. Not a completion gate.

---

## Proposed PRD scope changes

Non-goal amendments the user chose during a `[Non-Goal Conflict]` (the user edits the PRD outside this skill). (Empty list if none.)

- <non-goal being relaxed> — <why, and which phase depends on it>

## Proposed ADRs awaiting acceptance

ADRs drafted during the interview that need user review before plan execution begins. (Empty list if none were drafted.)

- [docs/adr/0006-<title>.md](../adr/0006-<title>.md) — <one-line summary> (note `Supersedes ADR-NNNN` if applicable)

## Glossary terms added

New domain terms appended to `CONTEXT.md` during the interview. (Empty list if none.)

- **<Term>** — <one-line definition as written to CONTEXT.md>

## Open questions

Decisions the user deferred or asked to revisit. (Empty list if none.)

- <question>

---

## Phase 1: <Title>

**User stories / Source intent**: <list from PRD, or quote from ADR, or "N/A — refinement">

### What to build

A concise description of this vertical slice. Describe the end-to-end behavior, not layer-by-layer implementation.

### Acceptance criteria

Mapped PRD criteria, verbatim + labelled with source (per `references/prd-format.md`):

- [ ] **AC-1** *(derived from PRD AC-1 — source of truth)* — <verbatim criterion text>
- [ ] **AC-2** *(derived from PRD AC-2 — source of truth)* — <verbatim criterion text>

### Task 1.1: <one shippable slice of this phase>

Satisfies **AC-1**.

Each AC-N decomposes into concrete cases — *input → expected observable outcome*. Behavioral intent only; the implementer writes the assertions test-first (red→green). Cover the happy path **and** boundaries/failures. Contract: `references/prd-format.md`.

**`<test file path>`** — unit | integration | e2e | agent-browser
- <valid input> → <expected observable outcome>
- <boundary / invalid input> → <expected error or outcome>

- **Regression guard**: `<test file path>` — "<the case that fails if this work regresses>"

### Task 1.2: <the next slice>

Satisfies **AC-2**.

**`<test file path>`** — unit | integration | e2e | agent-browser
- <failure mode, e.g. downstream timeout> → <expected behavior, no partial write>

- **Regression guard**: `<test file path>` — "<the case that fails if this work regresses>"

> ☐ **Phase complete only when every AC-N above passes — i.e. its test cases are green.**

<!-- If no PRD constrains this plan, fall back to plain authored criteria; still decompose each into tasks. -->

---

## Phase 2: <Title>

**User stories / Source intent**: …

### What to build

…

### Acceptance criteria

- [ ] **AC-3** *(derived from PRD AC-3 — source of truth)* — <verbatim criterion text>

### Task 2.1: <slice>

Satisfies **AC-3**.

**`<test file path>`** — unit | integration | e2e | agent-browser
- <valid input> → <expected observable outcome>
- <boundary / invalid input> → <expected error or outcome>

- **Regression guard**: `<test file path>` — "<the case that fails if this work regresses>"

> ☐ **Phase complete only when every AC-N above passes — i.e. its test cases are green.**

<!-- Repeat for each phase -->
```

---

## Vertical-slice rules

- Each slice delivers a narrow but COMPLETE path through every layer (schema, API, UI, tests).
- A completed slice is demoable or verifiable on its own.
- Prefer many thin slices over few thick ones.
- Do NOT include specific file names, function names, or implementation details that are likely to change as later phases are built. **Test file paths are the exception** — the regression guard has to name the test that fails when the work regresses.
- DO include durable decisions: route paths, schema shapes, data model names.

## Task rules

- Every phase owns at least one `### Task <phase>.<n>:` heading. A phase with none is a phase nothing dispatches.
- Task ids are dotted digits matching their phase — `1.1`, `1.2`, then `2.1`.
- A task section is self-contained: which `AC-N` it satisfies, its test cases, its regression guard. Nothing above the first task heading reaches an implementer.
- **The phase sequence is last in the file.** A task runs to the next task-or-phase heading, so anything placed after the final task is swallowed into that task's brief — the glossary, the open questions, the whole-PRD checklist, all read as that one task's requirements. Everything that is not a phase is front matter.
