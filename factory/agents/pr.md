---
name: pr
purpose: Write the PR body with /visual-pr.
models: [{ model: sonnet, effort: low }]
skills: [visual-pr]
---
/visual-pr for {{url}}. The PR exists and the branch is pushed: do not commit, push, or create a PR; update its body.
Decisions and assumptions this phase made:
{{decisions}}

Context files: {{dir}}/phase.json (goal, acceptance), {{dir}}/classify.json (risk, review map), {{dir}}/demo.json (demo command). The phase may change other repositories too: each gets its own PR; describe this repository's part.
