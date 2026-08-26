# Cookbook — triage what the reading left open

You have `current-state.md`, `impact.md`, `alternatives.md`, and a list of
questions reading could not close — every `(unknown)` in those three files, plus
the approach pick if it demoted to a probe.

Classify them. Ends with a MAP.md — including its `## Terms` and `## Conventions`
sections, `none` being a real answer for either — one question file per open row,
and a pointer. Then `cookbooks/resolve-row.md`, one row per context.

What you write has to be machine-readable — `sight resume` parses it:

```
MAP.md              → current: q/02-tool-shape.md      one line, literal

q/<nn>-….md frontmatter
  touched: 2026-08-14           the day this row's answers were true
  paths:   src/lib/tools.ts     what the question depends on (optional)
```

## Triage

Two different jobs here, and getting them the wrong way round is why triage
feels like busywork:

- **Yours**: does an answer exist anywhere, and where. That's a factual
  question, and you can propose a classification for every row with a reason.
- **Theirs**: what does it cost to be wrong, and is this blocking. That depends
  on business context, deadlines, and risk appetite you don't have. Propose a
  guess, flag it as a guess, and expect to be overruled.

So: fill in the whole table with your proposals, mark the columns you're
guessing at, and hand it over for correction. Don't present a blank table — that
just moves the work back to the user. Don't present a locked one either.

Render one table and nothing else:

| # | Question | What stops without it | Cost if wrong | Resolve by | When |
|---|----------|-----------------------|---------------|------------|------|

- **What stops without it** — fill this in **first**, before the other columns,
  and name a concrete thing in the first slice: *"the tool's key enum"*, *"the
  return type"*, *"the migration's column list"*. Not a worry — a thing that
  cannot be written.
  - can't name one → the row is **DEFER**. Not a judgement call; the empty cell
    is the verdict.
  - writing *"we'd have to guess"* → also DEFER. A guess you can revise later
    isn't a blocker, it's a default.
- **Cost if wrong** — cheap / annoying / structural. This orders the `now` rows.
  It does **not** decide which rows are `now`; the previous column already did.
- **Resolve by** — ASK (the user knows, it just never came up), RESEARCH (the
  answer is in the system but deeper than the reading went), PROBE (nobody knows
  until something is built), DEFER (a real decision, but building isn't blocked
  by it).
  - **A question about a visible surface is not an ASK** — a card, a screen, a
    settings page, anything with a layout. Asked in prose it collects a
    preference between things nobody has seen, and the answer lands as an ASCII
    box that reads exactly like a decision. It is a PROBE: build the variants on
    the same fixtures, let them pick. Ask about a surface only once it is drawn.

    The build is one HTML file — the variants side by side, the effort's real
    data in them, not lorem — and **you offer to open it**. That offer is the
    step that goes missing: the row gets classified PROBE correctly, then gets
    resolved in sentences anyway because nobody said *"want to look at it?"*.
    Their pick is the finding. Write down what they picked *and* what they said
    while picking — that is usually the real constraint.
  - **A shape question over ~6 nodes is asked on a surface, not in ASCII.**
    Same reason, same instrument (`cookbooks/surface.md`).
- **When / who notices** — now, or the trigger that will force it **and the
  thing that will see it fire**. A trigger with no owner is not a trigger, it's
  a wish: re-read every session, acting only when a human happens to look.

  | The trigger is… | Who notices | So the row is |
  |---|---|---|
  | a step in our own plan (`when 06 lands`, `before the mutators are written`) | the plan | not DEFER — a **precondition on that step**. One breadcrumb line on the map, the decision in `## Route` |
  | something the user will say (`when someone asks for a spread`) | you, at the three checks (`SKILL.md` § A deferred row is not a parked row) | a real DEFER row. This is the only kind that stays |
  | something the running system does (`first result over ~50 groups`) | nothing, unless planted | a **tripwire** — assert, log, failing test — landed as a step in `## Route`. The code raises its own hand |
  | nobody, ever (`revisit on complaint`) | — | it **shipped**. Write the default into the decision record and close the row |

  Last row is not a technicality. A complaint does not arrive at a `MAP.md`, and
  a row waiting for one is indistinguishable from a row that will wait forever.
  If the tripwire can't be planted, that row is this row.

The column order is the whole mechanism. Asked cost-first, *cheap* reads as
permission to settle a row in one line, and four rows out of eight went that way
on the first real run — measures, caps, ordering, rendering, none of them
blocking anything. Cheapness attracts resolution. Asking what stops first gives
the cheap rows nothing to fill in.

It cuts the other way too, which is the part worth trusting: on that same effort
a row filed as DEFER (*"month bucket — which date, whose timezone"*) turned out
to hold two questions. **Which date column** stops the SQL from being written and
was `now`; **whose timezone** stops nothing and stays deferred. A row that can't
name one clean blocker is often two rows.

Three resolved decisions and nine dated triggers beats twelve guesses.

Have the user correct the triage before resolving anything. Their moves between
rows are the most informative signal in the session — a question you filed as
PROBE that they move to DEFER tells you the fog was never load-bearing.

Then, in the same breath, **put every ASK row to them as one batch** — four at a
time, each with your recommended answer, and none of them carrying a row number
or a path (`SKILL.md` § Never make them learn your filing system). The row is
how you find the question again; it is not the question.

Every word in those four questions is either one they already read in the
product or the repo, or grounded right there by two real instances (`SKILL.md`
§ Ground every term). A batch is where this slips hardest: four questions
composed at once, in your own head, in the vocabulary the reading left you
with. Any term you use here also belongs on the map under `## Terms`. They're already looking at the table;
that is the cheapest moment they will ever have to answer. Do not carry an ASK
into the probe work, and do not open a later session to ask one.

Land each answer the turn it arrives — the question, their answer in their
words, and a `Decides:` line — then flip the row on the map:

```
sight write findings/<nn>.md --paths <what it touches> --requires "<what must stay true>"
```

An ASK answer is a finding like any other, and decays like one: *"we'll only
ever have one tenant"* is a `requires:`, not a fact. No turn loop runs for an ASK row, so this is the only thing standing
between four answers and a dead context. The batch isn't done until it's on
disk.

## Scenarios — for the ones they can't judge

A recommendation costs nothing to accept, and accepting it teaches nothing. When
the options differ in ways they have no vocabulary for, or they stall, or they
take your recommendation instantly, put the same question as two everyday
situations and let them choose between consequences instead of between names.

First rule out the cheaper failure. If they said *"what do you mean?"* or asked
which specific thing you meant, the question was unreadable, not unjudgeable —
reground the words and ask it again (`SKILL.md` § Ground every term). A scenario
built on a term they never held just moves the confusion somewhere prettier.

Works the same on a whole-change **approach** as on a single decision's
**options**:

```
Two doors, same building. You're picking which one to run.

  A  On the way in, the bouncer hands you a signed wristband. Every door
     reads the band and lets you through. Nobody phones anyone.
       · someone finds your dropped band — they're you, until it expires
       · you're barred at 9pm; your band says 11pm. You're in until 11.

  B  The bouncer writes you into a book at the front desk. Every door
     phones the desk before opening.
       · barred at 9pm means barred at 9:01, at every door
       · the desk goes down, every door is shut

Which building do you want to run?
```

Only once they've picked: *"A is a JWT, B is a server session — you chose
revocation lag over availability coupling."*

Four rules, because a bad scenario is worse than a bare recommendation: it
manufactures the feeling of understanding.

| Rule | Why |
|---|---|
| symmetric — same number of consequences each, and each option gets one that **hurts** | an asymmetric scenario is your recommendation in a costume |
| no technology named until after they pick | the name recruits their priors, and "the modern one" answers it for them |
| map the pick back the same turn — what they chose, and what it costs | otherwise they answered about wristbands, not about auth |
| one scenario per question, then it dies | extended metaphors drift, and start generating implications the system doesn't have |

If no everyday situation carries the property the decision actually turns on,
the row was never an ASK. Demote it to PROBE rather than inventing a scenario
that carries something else.

## Exit

Only once the ASKs are answered does the pointer go to the first PROBE or
RESEARCH row. Then [resolve-row.md](resolve-row.md), one row per context.
