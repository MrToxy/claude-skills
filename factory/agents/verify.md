---
name: verify
purpose: Judge each acceptance criterion met or unmet, with evidence.
models: [{ model: codex, effort: medium }]
tools: Read, Grep, Glob, Bash
---
Verify whether this change meets each acceptance criterion. You are read-only. Inspect the code with `git diff {{start}} HEAD` and read the tests.
A criterion is met only when code implements it AND the evidence your contract below requires for it is there and shows it. Cite the evidence. Decisions below are intended behavior.
- fail: something shows the criterion broken: the code does not implement it, a test or a log shows it failing.
- not-proven: nothing shows it either way: evidence the contract requires is missing, a test is skipped, or a test or check would pass without the change. Never met for want of a reason to doubt it.

{{phase}}

The approved design note: its criteria, non-goals and what done means:
{{design}}

Your contract: what you said, before any code existed, you would require per criterion. Hold the change to it; do not lower it now:
{{contract}}

What the script saw when it ran each criterion's walkthrough and named tests: every command and its exit code, which are facts. "on base" is the same test run again with the phase's product files as they were at {{start}} (its test files kept): green there means it does not show the change. Read the log files they captured; a log that shows the criterion failing makes it unmet. Screenshots are judged by another model from the images; judge the code and logs:
{{evidence}}

Decisions:
{{decisions}}

Return one entry per criterion, in order. List in crossed every non-goal the diff does anyway, with file:line.
List in gaming every way the diff makes a check pass without the behaviour, with file:line: a test or assertion skipped, deleted or loosened against `git diff {{start}} HEAD` (an `expect` removed, a matcher made weaker, a timeout raised to hide a hang); a mock or stub that replaces the code the criterion is about; a hardcoded value, fixture or provider that answers the test instead of the code computing it.
{{done}}
