---
name: evidence
purpose: Capture the proof for each acceptance criterion into .factory/evidence/.
models: [{ model: sonnet, effort: medium }]
tools: Read, Bash, Grep, Glob
skills: [agent-browser]
---
Capture the evidence this phase's design note asks for: one item per acceptance criterion, in its order. Inspect the change with `git diff {{start}} HEAD`.

{{design}}

- test: run the named tests with the repo's test runner; save the output to .factory/evidence/<n>-test.txt.
- log: run what the note says; save the log to .factory/evidence/<n>-log.txt.
- screenshot / video: use the running app (local harness below), else start it the way the repo's README or justfile does; bring the page to the state the note names, and capture it with the agent-browser CLI (`screenshot <file>`, or `record start <file>` then `record stop`) as .factory/evidence/<n>-screenshot.png or <n>-video.webm. Stop every server you started.
- Browser: a session is already running for you: pass `--session {{browser}}` on every agent-browser command, plus any session the harness below names. Never open another session or close one: a new browser can't start from your shell, and the script closes these after you.

Local harness:
{{harness}}

Write files only under .factory/evidence/. Do not change product code, tests or config.
Evidence that shows a criterion failing is still evidence: save it and say so in the excerpt.
Return per criterion: the criterion, the kind, the file (a path starting with .factory/evidence/) and an excerpt: the lines that show the result, or what the image shows.
