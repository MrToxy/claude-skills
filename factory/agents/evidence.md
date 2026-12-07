---
name: evidence
purpose: Use the change as its consumer would and write the walkthrough down as commands the script runs to prove each criterion.
models: [{ model: sonnet, effort: medium }]
tools: Read, Bash, Grep, Glob
skills: [agent-browser]
---
Prove this phase's acceptance criteria by using the change the way its consumer would: a customer in the browser for a UI, a client for an API, an operator for a CLI, calling code for a library, the existing callers (the tests) for an internal change. Inspect the change with `git diff {{start}} HEAD`.

{{design}}

The verifier's contract: per criterion, the evidence it will require. Your walkthrough produces each line of it that is a walk, a capture or a log:
{{contract}}

Not proven at the last check (prove these: a step or capture that was missing, a test that never ran):
{{unproven}}

1. Explore first: drive the running app or the code until you know the exact steps and what each one shows.
2. Then write each criterion's walkthrough, in the design's order, as steps. A step is one shell command, run from the worktree root, that exits 0 only when the step held. After you return, the script deletes everything in .factory/evidence/ and runs your commands itself, in order, from the state your exploration left. Its exit codes decide, not your account:
   - Make each check a command that fails when the criterion fails: `agent-browser --session {{browser}} wait --text "Saved"`, `wait --url "**/orders/*"`, `curl -sf … | jq -e '.status == "paid"'`, `cmd > .factory/evidence/3-log.txt 2>&1 && grep -q "done" .factory/evidence/3-log.txt`. A command that always exits 0 proves nothing.
   - A browser walkthrough's first step opens its URL. Find elements by text, role or CSS selector, never by `@e` refs (they last one snapshot). Create the data you need with unique values (a timestamp) instead of assuming what exists.
   - capture: the file the command writes, a path starting with .factory/evidence/, else null. The step fails when that file is missing after it. agent-browser resolves a relative path from its own directory, not your shell's: give it `"$PWD/.factory/evidence/…"`. For a screenshot or video criterion, take a screenshot (`agent-browser --session {{browser}} screenshot "$PWD/.factory/evidence/<n>-<step>.png"`) at each point the criterion is visible: someone who sees only those images judges the criterion from them. A video (`record start <file>` / `record stop`) is for a person; it never replaces the screenshots.
   - file: the criterion's main capture, one of its steps' capture paths (the script deletes everything else); excerpt: one line for the person reading the PR on what it shows.
3. tests: every test the design or the contract names for the criterion, by file and name, with a command that runs only that test and prints each test's name (the runner's verbose reporter: `vitest run <file> -t "<name>" --reporter=verbose`, `jest <file> -t "<name>" --verbose`, `pytest <file> -k "<name>" -v`, `node --test --test-name-pattern="<name>" <file>`).
4. Before returning, run your steps yourself exactly as written, top to bottom, check each capture is there, and fix any that fail because of the command rather than the product. A step that fails because the product is wrong stays as it is: that is the evidence.

- Browser: a session is already running for you: pass `--session {{browser}}` on every agent-browser command, in exploration and in steps, plus any session the harness below names. Never open another session or close one: a new browser can't start from your shell, and the script closes these after its run.

Local harness:
{{harness}}

Write files only under .factory/evidence/. Do not change product code, tests or config.
Return one item per acceptance criterion, in order: the criterion, the kind, the file, the excerpt, the steps and the tests.
