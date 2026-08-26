# Cookbook — surfaces

Load this when a decision has something to look at: a layout, a schema, a state
machine, a threshold, two options that differ in a way prose flattens.

A **surface** is one HTML file, served, that shows the effort's real data and
sends back what the user changed. There is one instrument and it is this.

```
you   write the file  ──→ sight page  ──→ they open it
they  change something ──→ sight.state({...}) ──→ 3s quiet ──→ change block in your chat
```

Optional, always. Never block on one, never ask the user to open one before
answering, never reply with "see the page". Assume they will not look, and say
the thing in the chat as well.

## When to build one

The rule is what you need back, not what the subject is:

| The question is | Build a surface? |
|---|---|
| what it looks like — a card, a screen, what goes where | **yes**, always. Nobody has a preference about a surface they have not seen |
| what the shape is — tables and their keys, states and their transitions | yes, once it is past about six things |
| where a threshold sits | yes — the knob from the decision rule, wired to the real number |
| A vs B | yes — both, live, on the same input, side by side |
| a fact you can quote from the code | no. Quote it |

They will not ask. Offer in one line, then carry on in text whether or not they
take it. An effort ran twenty-nine findings, several of them layouts, and never
opened one; the user eventually asked.

## The contract

Four things, and a page that skips any of them is a picture, not a surface:

1. **The effort's real data.** Real table names, real labels, the actual
   measured numbers. Lorem is how a demo passes review.
2. **Editable in the way the decision turns on.** If the row is about which
   column lives where, columns move. If it is about a threshold, the threshold
   is a slider. A page they can only look at settles nothing.
3. **`sight.state(obj)` on every change** — and **once on load**, before they
   touch anything. That opening push is the baseline the change blocks are
   measured against; without it their first edit arrives as a diff against
   nothing and reads as fifty additions.
4. **A fidelity line, next to the result.** The page is faithful in exactly one
   dimension — the one the decision reads. Everything else is fake on purpose.

   ```
   Fidelity: the column set and the keys. Every number in it is invented.
   ```

`sight.state` and `sight.last` are injected by `sight page`. The page imports
nothing, has no build step, and opens from `file://` with them stubbed.

The test: **can the user discover you are wrong by using it?** If the only
available reaction is "looks fine", it is a demo. Rebuild it.

## Look at it first

```
sight shot .sight/<effort>/probes/07/schema.html
```

Renders the page and writes a PNG beside it. **Read that image before you offer
the page to anyone.** `sight page` also renders once at boot and prints the path.

This is not diligence, it is the failure it is named for: a board once went to
the user as seven empty rectangles because nothing checked that what was written
had rendered. A collapsed layout, a wire drawn through a box, a control that
never painted — all invisible in the source, all obvious in the picture.

## Serving it — always watched

Two-way, so `page` is armed with `Monitor`, `persistent: true`, never plain
background bash:

```
Monitor(command: 'node <this skill>/scripts/page-serve.mjs .sight/<effort>/probes/07/schema.html',
        description: 'schema — <effort>', persistent: true)
```

Spell out the `node` path — `sight` is a shell alias and Monitor runs
non-interactively, where it does not exist.

Their edits save on a 400ms debounce; the change block waits a further 3s of no
edits. That window is the point: renaming a column and repointing its key are
one thought, and arrive as one block.

```
page: 3 changes — schema.html
  + needs.cols[3].fk = "pois.id"
  + pois.cols[3].name = "brand_tier"
  + pois.cols[3].type = "text"
```

`SETTLE=8000` for someone who works in long bursts. No `Monitor` in the
harness: run it with `run_in_background` and read the task output at the top of
each turn — same blocks, later.

**A change block is not an interrupt.** It arrives mid-row, and one row per
context still holds:

| What arrived | You |
|---|---|
| contradicts the row you are on | say so now, in one line — it may end the probe early |
| contradicts a landed finding | reopen that row on the map |
| a value you did not expect them to change | that is the finding. Ask what made them change it |
| anything else | one line of ack |

Never answer a change block by rebuilding the page, and never treat an edit as
an answer to the question you last asked in chat — ask whether it was.

## What survives

The state file is a first-class input: it is the last thing the user said, and
`resume` names it before the map. Read it before MAP.md, and where it disagrees
with the map, it is right.

The page itself dies with its spike, like any probe. Keep one only if it encodes
a **structural** decision — then it lives next to that decision's record and is
committed with it. A kept surface must break loudly when the system moves under
it; prove that before keeping it by changing the real value it encodes and
watching it break. If nothing breaks, it can rot unnoticed and was not worth
keeping.

## What a schema surface looked like

Validated, and the shape most structural surfaces take. One file, three parts:

```
state     a plain object — the thing under discussion, nothing about the DOM
render()  state → DOM, rebuilt whole on every change. No incremental updates:
          the page is small and correctness is worth more than the frames
push()    sight.state(state), called at the end of every handler and once on load
```

Two things it turned out to need, both of which will recur:

- **Connectors are yours.** CSS places the boxes; it has no opinion about the
  line between two of them. Measure with `getBoundingClientRect`, draw into one
  absolutely-positioned `<svg>`, redraw on every change. Two boxes in the same
  column need the line run out to a clear lane and back, or it is drawn straight
  through everything stacked between them.
- **Renaming is a graph edit.** A table renamed has to carry its inbound keys.
  Whatever the surface names, expect the references to it to be the hard part.

## No surface

Produce the same thing inline as text — the forms in `SKILL.md` § how to talk —
and say plainly that it is prose about something visual. A dropped screenshot
still works as input; the round trip does not.
