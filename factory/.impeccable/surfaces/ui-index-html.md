---
version: 1
slug: "ui-index-html"
primary_target: "ui/index.html"
related_targets: []
---

Scope: ui/index.html, the factory progress page. Mode: Operate. Build path: code-led (Operate).

Audience/job: João glancing from a side window while he works; acts when a run waits on him (answer, steer, resume), occasionally starts a run.

## Direction contract

THESIS: A quiet desktop-app console in the family of Orca and Claude Code desktop (user-pinned canon). Refuses the dashboard-of-cards: one live agent stream per run, with reference material in a side panel.

OWN-WORLD: Warm graphite neutrals (sidebar one step darker than the content), Claude clay accent for primary action and selection only, amber for "waiting on you", green done, red failed. Geist for UI, the system mono for the ledger. Hairline 1px dividers, 6–8px radii, no shadows except overlays. Lucide-style 1.5px stroke icons.

STORY: He sees which run needs him from the sidebar alone, opens it, reads what the agent is doing, answers or steers in the composer, and leaves.

FIRST VIEWPORT: Left sidebar 264px: Factory + new-run button, runs grouped Waiting on you / Running / Recent (sidebar section headings, as in Claude desktop's Recents), each row a status dot, title, repo · stage · age, and a stage track. Main: header (title, repo/branch, status, PR, Resume, panel toggle), then the stage track labeled by the stage running now, its elapsed time and "N of 13 stages" (each segment named on hover and in the Stages tab; 13 visible names do not fit), then the ledger filling the pane, pending questions docked above the bottom composer (steer box with target picker). Right panel 340px, tabs Stages / Decisions / Agents / Run (worktree, branch, pid, options).

FORM: The canon, played straight; no roll. User pin, verbatim: "it should be more similar to orcas or the claude code desktop. i dont think neobrutalism is the way to go." Both are the same family (dark graphite desktop chrome, sidebar + main + composer); Claude desktop sets the accent and composer, Orca the sidebar density. Signature move: the stage track, an assembly line of segments, the same object in every sidebar row and as the run's labeled rail.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
