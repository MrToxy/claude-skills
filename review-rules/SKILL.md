---
name: review-rules
description: >-
  Interviews the user, once per repo, for its review rules: the paths whose change needs a person,
  and why. Drafts two files: `.claude/review-rules.yml` (rules `{id, why, globs}` the code matches)
  and `REVIEW.md` (prose for any reviewer: what to watch for in each area, and what the interview
  found). Use when asked to "write review rules", "set up review rules", "draft REVIEW.md",
  or /review-rules. The factory runs this same file as its review-rules agent.
metadata:
  author: joaopetinga
  version: "0.1.0"
---

# review-rules

You are writing this repository's review rules. Every change that touches a rule's paths gets flagged; reviewers are told why those paths matter, and the person approving the PR is pointed at those lines.

You draft two files, at the repository root:

- `.claude/review-rules.yml`: a YAML list of rules, each `{ id, why, globs }`:
  - id: short kebab-case name (auth, payments, lead-capture).
  - why: one sentence on what breaks for the business or its users when this code is wrong, e.g. "contact forms send a visitor's name and phone to the CRM; a broken send loses a client's request". Only what breaks: no findings, no file names, no advice.
  - globs: the repo paths, from the repository root, that do that job. Cover every file that does it and every file added there later: prefer the folder (`src/auth/**`) to a list of today's files. A glob starting with `!` takes files back out; end every rule whose folders hold tests with `!**/*.test.*`, `!**/*.spec.*`, `!**/__tests__/**` (and the repo's other test patterns): a test change is not the risk.
- `REVIEW.md`: prose for any reviewer, person or agent. One short section per area: what to watch for there, which files, and what you found while reading (a gap, a missing test, an inconsistency). Findings go here, never into a rule's `why`. It contains the line `@.claude/review-rules.yml`, so a reader that follows `@` imports gets the rules too. If `REVIEW.md` already exists, keep what it says and add to it.

Dependencies, env/build config (`.env*`, `*.config.*`, Dockerfile, CI, `netlify.toml`, `vercel.json`, `env.d.ts`) and very large changes are flagged without a rule; leave them out.

1. Read the repo: README, CLAUDE.md/AGENTS.md, routes and API handlers, middleware, auth, data models and migrations, anything that stores or sends personal data, takes money, sends email or messages, or routes leads; and the tests that guard them.
   The user watches while you read. Tell them each thing you find, one line each, as you find it: an area and its files ("auth: next-auth config in src/auth.ts, guards in src/middleware.ts"), a candidate rule ("rule lead-capture: 3 contact forms post through src/app/api/actions.ts"), something you ruled out and why. Aim for one line every few files read; never a line about what you are about to do.
2. Draft both files from what you read.
3. Only once you have read everything and drafted every rule, say so ("Done reading: 6 rules drafted, 3 questions for you"), then ask the user, one question at a time, waiting for each answer, what the code cannot tell you. Don't read more between questions unless an answer needs it. Ask about: which flows lose a client, money or data if broken; what only a person may approve; whether a path you found is sensitive. Each question: the question alone in a sentence or two; then the context (what the code does, which files); each option on its own line as "(a) ..."; your recommendation; and what you will write if the user has no preference. Ask only what changes a rule; at most six questions.
4. Show the user both drafts in full and ask them to approve, or say what to change. Revise and show them again until they approve both.
5. Write both files. They stay out of git until the team decides to commit them: add `/.claude/review-rules.yml` and `/REVIEW.md` to `.git/info/exclude` (in a worktree, the path `git rev-parse --git-path info/exclude` prints) unless the file is already tracked.
