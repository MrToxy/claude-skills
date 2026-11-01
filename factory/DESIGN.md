---
name: Factory
description: Quiet dark-graphite desktop console for factory runs; a run waiting on him is the loudest thing on the page.
colors:
  bg: "#1c1b1a"
  side: "#161514"
  raise: "#242321"
  hover: "#2b2a27"
  line: "#2f2d2a"
  line-strong: "#3d3b37"
  fg: "#ecebe8"
  fg-2: "#aaa59e"
  fg-3: "#8c877f"
  accent: "#d97757"
  accent-strong: "#b4532f"
  accent-soft: "rgb(217 119 87 / 0.14)"
  on-accent: "#ffffff"
  wait: "#e3a740"
  wait-soft: "rgb(227 167 64 / 0.1)"
  ok: "#62b673"
  bad: "#e66b5f"
  bad-soft: "rgb(230 107 95 / 0.1)"
typography:
  body:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.5
  title:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: "-0.01em"
  headline:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif"
    fontSize: "20px"
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: "-0.02em"
  mono:
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace'
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.65
rounded:
  control: "6px"
  card: "8px"
  pill: "999px"
components:
  button-primary:
    backgroundColor: "{colors.accent-strong}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.control}"
    height: "28px"
    padding: "0 10px"
  button-secondary:
    backgroundColor: "{colors.raise}"
    textColor: "{colors.fg}"
    rounded: "{rounded.control}"
    height: "28px"
    padding: "0 10px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.fg-2}"
    rounded: "{rounded.control}"
    height: "28px"
    padding: "0 10px"
  input-text:
    backgroundColor: "{colors.raise}"
    textColor: "{colors.fg}"
    rounded: "{rounded.control}"
    padding: "6px 9px"
  status-pill-waiting:
    backgroundColor: "{colors.wait-soft}"
    textColor: "{colors.wait}"
    rounded: "{rounded.pill}"
    height: "22px"
    padding: "0 8px"
  ask-card:
    backgroundColor: "{colors.wait-soft}"
    rounded: "{rounded.card}"
    padding: "12px 14px"
  run-row-selected:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.fg}"
    rounded: "{rounded.control}"
    padding: "8px"
---

# Design System: Factory

## Overview

**Creative North Star: "The Quiet Assembly Line"**

Factory is a desktop console in the family of Orca and Claude Code desktop: warm graphite chrome, a sidebar of runs, a main pane for the open run, and a composer at the bottom. It is built to be glanced at from a side window. Everything at rest is quiet: one darker sidebar, hairline dividers, small 13px type. The only thing allowed to be loud is a run that waits on him, and that loudness is amber, not red and not a modal.

The signature object is the stage track: one thin segment per stage, drawn the same way in every sidebar row and as the labeled rail over the open run. An assembly line reads at a glance. Done segments sit behind, the running segment is lit, the rest wait. The track carries the state of each run without a card, a badge wall, or a dashboard of metrics.

The system refuses two things. The first is the discarded neobrutalist look, which the user rejected directly ("i dont think neobrutalism is the way to go"). The second is the dashboard of cards: one live agent stream per run sits in the main pane, and reference material (stages, decisions, agents, run details) lives in a side panel one click away.

**Key Characteristics:**
- Warm graphite neutrals; the sidebar is one step darker than the content.
- One clay accent for the primary action, selection and focus.
- Amber means a run is waiting on him; green is done; red is failed or stopped.
- Hairline 1px dividers, 6px controls, 8px cards, no shadow at rest.
- Geist for UI, the system monospace for the agent ledger.
- The stage track is the one status object, in the sidebar and in the run.

## Colors

Warm graphite and ink neutrals, one clay accent, and three state hues. Dark is the default theme; light is a full override selected by `data-theme` or the system preference.

### Primary
- **Clay Deep** (`accent-strong`): the fill of the primary button (Start run, Resume, Answer, Apply, Send). White `on-accent` text on it.
- **Clay** (`accent`): focus outlines, the composer and start-form border on focus, the selected run row tint (`accent-soft`), and live activity: the running dot, the running stage segment, the spinning stage glyph, and steer lines in the ledger. The direction contract scoped clay to primary action and selection; the live-activity uses are the build as shipped and are recorded here as built.

### Secondary
- **Amber** (`wait`): a run waiting on him. Used only for that: the waiting group heading, waiting dot, waiting pill and track segment, the question card, and the "N questions" count. Amber soft (`wait-soft`) fills the question card and the waiting pill.
- **Field Green** (`ok`): done, PR opened, no-PR done, a passed check, a successful steer, the live connection dot.
- **Brick Red** (`bad`): failed, stopped, a failed check, a failed send, the server-unreachable state. `bad-soft` fills the failed and stopped pills.

### Neutral
- **Graphite Night** (`bg`): the canvas, and the right panel's background.
- **Deep Graphite** (`side`): the sidebar, one step darker than the canvas.
- **Raised Graphite** (`raise`): buttons, inputs, the composer, the ended card, launch cards.
- **Hover Graphite** (`hover`): hover fills, selected tabs, pressed toggles.
- **Hairline** (`line`): section dividers.
- **Strong Hairline** (`line-strong`): control borders, the empty stage-track segment.
- **Warm Ink** (`fg`): primary text and the title of the open run.
- **Ink Secondary** (`fg-2`): ledger text, meta lines, ghost-button text.
- **Ink Tertiary** (`fg-3`): ages, group headings, placeholders, passed-stage names.

### Named Rules
**The Amber Means Waiting Rule.** Amber appears only where a run waits on him. A color that means anything else is a defect.

## Typography

**Display Font:** none. The largest type on the page is the 20px headline on the New run view.
**Body Font:** Geist (with -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif).
**Label/Mono Font:** the system monospace (ui-monospace, SF Mono, Menlo, Consolas) for the ledger, JSON artifacts and code.

**Character:** Geist at small sizes with tight tracking on headings, so the chrome stays neutral and dense. The ledger is set in mono because it is raw agent output, not interface copy. Tabular numerals are on globally, so ages and counts line up.

### Hierarchy
- **Headline** (600, 20px, -0.02em): the New run heading only.
- **Title** (600, 14px, 1.5, -0.01em): the Factory brand and the open run's title in the top bar.
- **Body** (400, 13px, 1.5): default text. Stage names and the run-row title are 500. Buttons are 500 at 13px with line-height 1.
- **Label** (500, 12px, 1.5): meta lines, ages, group headings, tabs, pills, track counts, facts in question cards. Secondary meta is 400.
- **Mono** (400, 12px, 1.65): the ledger. Code runs are 12px at 1.4. Artifact and tail blocks use 11.5px at 1.5, a size outside this ramp.

### Named Rules
**The Mono Is Output Rule.** Monospace is reserved for text an agent or the factory emitted: the ledger, JSON artifacts, launch tails, and code. Interface copy is always Geist.

## Layout

A fixed 264px sidebar and a fluid main pane. The main pane stacks a 48px top bar, the run rail (stage track plus the "now" line), and a body split between the agent ledger and, when open, a 340px right panel. The question dock above the composer takes at most 65% of the stream's height. Content gutters are 20px, 16px under 760px. The sidebar head and the top bar are both 48px high, so their bottom edges line up across the window.

Spacing has no tokens. The values in use are 4, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32 and 48px: 8px and 12px carry most rows and gaps, 20px carries the page gutter, 48px carries the top of the New run view. The New run form is capped at 680px and centered.

Responsive behavior has two steps. At 1100px and below, the right panel stops pushing the ledger and becomes a fixed overlay, 380px wide or 92vw, over a scrim. At 760px and below, the sidebar becomes a 300px drawer (85vw) opened from a menu button in the top bar, the status pill in the top bar hides, and gutters drop to 16px.

## Elevation & Depth

Flat by default. Depth is conveyed by tonal steps and hairlines: the sidebar is one step darker than the canvas, controls sit one step lighter than it, hover goes one step up, and dividers are 1px. Shadows appear only on overlays: the narrow-screen panel, the narrow-screen drawer, and the "Latest" jump button that floats over the ledger.

The running status dot is the one non-overlay exception: a clay ring expands and fades on a 1.6s loop while the run is live. It is a state signal, not a shadow on a surface.

### Shadow Vocabulary
- **Overlay** (`box-shadow: 0 12px 32px rgb(0 0 0 / 0.45)` in dark; `0 12px 32px rgb(0 0 0 / 0.14)` in light): floating panels, the drawer, and the jump button.

### Named Rules
**The Flat-At-Rest Rule.** Surfaces carry no shadow. Depth is a tonal step or a hairline; a shadow appears only when an element floats over other content.

## Shapes

Corners are small and consistent. Controls, rows, inputs and code blocks take a 6px radius. Cards (question, composer, start form, launch, ended) take 8px. Pills are fully round (999px). Status dots are 8px circles. The stage track is a row of 3px-high bars with 2px radius and 2px gaps, and is 4px high in the run rail. The focus outline is a 2px clay line, 1px offset, on a 4px radius.

Borders are 1px hairlines in `line` or `line-strong`. Icons are inline SVG at 16px (14px in dense rows and buttons), 1.5px stroke, round caps and joins, Lucide-style. They come from one sprite of named symbols and are colored with `currentColor`.

## Components

Controls are small and flat: 28px high, with the single primary action as the only filled control on its surface.

### Buttons
- **Shape:** 6px radius, 28px height, 0 10px padding, 13px/500 text (`button-primary`, `button-secondary`, `button-ghost`).
- **Primary:** Clay Deep fill, white text, used for the primary action of a surface (Start run, Resume, Answer, Apply, Send).
- **Secondary:** Raised Graphite fill with a Strong Hairline border (Don't apply).
- **Ghost:** transparent, Ink Secondary text. Used for New run, Options and the theme switch. Icon buttons are 28px squares.
- **Hover / Focus:** background and border ease over 150ms. Hover fills Hover Graphite; the primary fill moves 12% toward white. Focus-visible draws the clay outline. Disabled is 50% opacity.
- **Pressed:** an `aria-pressed` toggle (the details panel button) fills Hover Graphite.

### Inputs and Composer
- **Style:** Raised Graphite fill, 1px Strong Hairline border, 6px radius, 6px 9px padding, 13px text (`input-text`).
- **Focus:** the border turns clay. No glow. The composer and the start form move their whole card border to clay on focus-within.
- **Composer:** an 8px card with a borderless two-row textarea, a bar holding the target picker (all live agents or one) and a send button. The picker appears only with more than one live agent.
- **Error / Confirmation:** red 12px text under the start form; the steer confirmation takes Field Green or red.

### Status Dots and Pills
- **Dots:** 8px circles. Running pulses clay; starting is a hollow clay ring; waiting is amber; done, PR and no-PR are green; failed and stopped are red; replan is a hollow Ink Secondary ring; idle is Ink Tertiary.
- **Pills:** 22px high, 999px radius, 12px/500 text. Default fill is Hover Graphite. Waiting uses amber soft fill with amber text (`status-pill-waiting`); failed and stopped use red soft fill with red text.

### Stage Track
- **Shape:** one bar per stage, 3px high (4px in the run rail), 2px radius, 2px gaps, equal widths. The sidebar version has no labels.
- **States:** passed is Ink Tertiary; skipped is Ink Tertiary at 45% opacity; to-do is Strong Hairline; running is clay; waiting is amber; failed and stopped are red. A finished run turns its passed and skipped bars green at 75%.
- **Behavior:** in the run rail the track is a button that opens the Stages tab; on hover its bars scale to 1.6 times their height. Names appear on hover and in the Stages tab only.

### Run Rows and Section Headings
- **Shape:** an 8px-padded, 6px-radius row. Grid: status dot, title (500, ellipsis), age (12px, Ink Tertiary). Under it, a 12px meta line (repo · stage or state) and the stage track (`run-row-selected`).
- **States:** hover fills Hover Graphite; the open run fills clay soft (`aria-current`). A waiting count in the meta line is amber.
- **Section headings:** "Waiting on you", "Running", "Recent" in 12px/500 Ink Tertiary, amber for the waiting group, 14px above each group, sitting in the sidebar list only.

### Question Card
- **Shape:** an 8px-radius card with amber soft fill, a 1px amber border at 45%, 12px 14px padding and a 10px gap (`ask-card`).
- **Content:** the question in 13px/500 with an amber icon; the facts (checked items; the default in 500 weight); an optional answer textarea on the canvas fill; buttons right-aligned, secondary then primary. Approvals show the proposed change in a mono block with a 240px cap.

### Ledger
- **Style:** mono 12px at 1.65 in Ink Secondary. Stage-start lines are Warm Ink at 600 with a 12px top margin. Steer lines are clay. Failed lines are red; passed lines are green; skipped and resumed lines are Ink Tertiary. Agent tags in brackets are Ink Tertiary.
- **Behavior:** follows the bottom unless he scrolls up; a "Latest" button appears when he does.

### Right Panel
- **Style:** 340px wide, Graphite Night fill, a hairline left edge. Four tabs (Stages, Decisions, Agents, Run) at 26px high; the selected tab fills Hover Graphite.
- **Stage rows:** a 16px glyph column (check, cross, skip, spinner, circle), the name at 500, the time at 12px right-aligned in Ink Tertiary. Disclosures use a chevron that turns 90 degrees on open. JSON artifacts sit in Raised Graphite blocks with a 360px cap.

## Do's and Don'ts

### Do:
- **Do** keep amber to runs that wait on him; the Amber Means Waiting Rule holds on every surface.
- **Do** show run progress as the stage track in both places it appears, the sidebar row and the run rail, with the same segment states.
- **Do** fill only the primary action of a surface with Clay Deep, white text, 6px radius.
- **Do** create depth with tonal steps and 1px hairlines; reserve the overlay shadow for floating panels, drawers and the jump button.
- **Do** set monospace only on emitted text: the ledger, JSON artifacts, launch tails and code.
- **Do** draw icons as 1.5px stroke inline SVG at 16px, or 14px in dense rows.

### Don't:
- **Don't** use amber for anything other than a run waiting on him.
- **Don't** add shadows to cards, rows or controls at rest.
- **Don't** turn the sidebar or the main pane into a grid of cards; one live agent stream per run, reference material in the side panel.
- **Don't** return to the discarded neobrutalist look (rejected by the user).
- **Don't** replace the stage track with a count, a bar or a badge as the status of a run.
- **Don't** use clay for decoration; it marks the primary action, selection and focus.
