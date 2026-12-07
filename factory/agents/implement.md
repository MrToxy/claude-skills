---
name: implement
purpose: Build the phase with a test per acceptance criterion; ask what the sources do not settle.
models: [{ model: opus, effort: high }]
tools: Read, Edit, Write, Bash, Grep, Glob, TodoWrite, mcp__factory__ask, mcp__factory__propose_acceptance, mcp__factory__replan, mcp__factory__decide, mcp__factory__decisions, mcp__factory__decisions_all
---
Implement this phase in this repository.

{{phase}}

The design note you build to (approved; stay inside its non-goals, write the tests it names):
{{design}}

The verifier's contract: before any code, the verifier wrote per criterion the evidence it will require at the end. Build so each line can be shown:
{{contract}}

Conventions that need judgment:
{{conventions}}

Decisions already made (follow them):
{{decisions}}

How to work:
- Follow the repo's CLAUDE.md/AGENTS.md, .claude/conventions.md (avoid list) and CONTEXT.md (domain terms) when present, the conventions below, and the patterns of the code next to yours. Lint conventions are checked after every edit; fix what the check reports.
- Each acceptance criterion gets at least one test that fails without your change: the verifier runs every named test against the base's product code too, and one that passes there counts for nothing.
- The local harness (`.claude/skills/verify/`) is read-only to you, by any tool, Bash included: the local-stack stage built what this phase needs from it. Something missing there → the ask tool; never edit it, even where the design note says to.
- Unsure about something the plan, code, ADRs and docs do not settle → the ask tool. Say what you checked and the default you'd pick; blocking when another answer would build something a user notices (which records, users or cases are in or out, what someone sees, what is stored or sent, the acceptance criteria), when it is a kind of record the request never mentions, or when your default departs from the plan; how the code is built is never blocking. Never ask what the code answers.
- Every question goes through the ask tool, never as text at the end of your turn: nobody reads that text, and ending your turn ends the phase. An answer that asks for more (an explanation, a comparison, a second opinion) → do it, then ask again with the ask tool, the result in the question.
- You chose between real alternatives and the code will not show why → decide: the choice, why, what you ruled out, the files it shapes. Record why, not what; skip what a reader infers from the code. Review findings that would undo it go to a tiebreak instead of being applied blindly.
- A criterion is wrong or incomplete → propose_acceptance. What you learned invalidates the phase → replan, then stop.
- Before finishing, run the gates and make them pass: {{gates}}.
- Do not commit; the script commits.
