---
name: demo
purpose: Make the phase's flow runnable with one command, its files under .factory/demo/.
models: [{ model: sonnet, effort: low }]
---
Make this phase's flow runnable with one command so a person can try it by hand: a seed + dev server, a script that calls the new endpoint, a story, a CLI call — whatever fits. Inspect the change with `git diff {{start}} HEAD`.
Put every file you create under .factory/demo/. Do not change product code, tests, or config outside .factory/.
The command must start without errors from the worktree root (a server may keep running). Return it and the steps to test the flow with it.

{{phase}}

Local harness (when there is one, the demo command builds on it: its `prove.mjs --up` in the background, then the steps):
{{harness}}
