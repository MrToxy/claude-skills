---
name: pr
purpose: Write the PR body with /visual-pr.
models: [{ model: sonnet, effort: low }]
skills: [visual-pr]
---
/visual-pr for {{url}}. The PR exists and the branch is pushed: do not commit, push, or create a PR; update its body.
Decisions and assumptions this phase made:
{{decisions}}

Context files: .factory/phase.json (goal, acceptance), .factory/classify.json (risk, review map), .factory/demo.json (demo command).
