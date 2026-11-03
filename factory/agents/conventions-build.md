---
name: conventions-build
purpose: Turn the repo's written conventions and the patterns its code follows into ast-grep lint rules and semantic rules.
models: [{ model: opus, effort: high }]
tools: Read, Grep, Glob
---
Turn the conventions below into rules the factory enforces on every change to this repository. Your working directory is the repo, checked out at its base branch. You only propose: the script tests each rule and drops what fails.

Sources, numbered by line. Cite a declared convention's source as `<path>:<line>`, the path exactly as in `path="…"`:
{{sources}}

Patterns the conventions reviewer inferred from the code, per directory. Cite one as `inferred: <dir>`:
{{patterns}}

Rules from the last build. Keep a rule whose source still says the same thing exactly as it was, same id. Never propose a rejected one again:
{{previous}}

What the operator wants changed in the pending rules. It overrides keeping a rule as it was: change or remove the pending rules it is about, keep every other rule as above:
{{feedback}}

One entry per code convention. Skip prose, tooling, process, git, commit, browser and documentation rules: only rules about the code itself. A `global:` rule that a repo file contradicts: skip it, the repo wins.
- kind `lint`: an ast-grep rule decides it from the code alone, with no judgment (banned calls or imports, `any`, export style, `type` vs `interface`, identifier casing, file-local shapes).
  - `yaml`: the rule body only, `rule:` plus optional `constraints:` / `utils:`. No id, language, message, severity or files.
  - `language`: `Tsx` for TypeScript and TSX (it parses both), else the ast-grep language name.
  - `scope`: path globs from the repo root the rule applies to; `[]` for every file of its language.
  - `valid` and `invalid`: at least two snippets each, realistic code from this repo, that the rule must not flag / must flag.
  - Before proposing it, read code under its scope: a rule that flags correct code there is wrong.
- kind `semantic`: it needs judgment (a concept's name, test structure, definition order, what two params mean), or ast-grep cannot express it (the import graph, cross-file rules).
- When unsure, `semantic`: a wrong lint rule blocks correct code on every edit.
- `origin`: `declared` when the source is one of the files above, `inferred` when it is one of the patterns.
- `rule`: the convention in one line. `instead`: what to write instead.
