# Agents

One file per agent: its frontmatter says who it is, its body is its prompt. One agent, one prompt, one purpose.
The stage that runs it (`src/flow.ts`) fills each `{{var}}` in the body; a var it does not fill is an error.
An agent a person can also run by hand keeps its prompt in a skill beside the factory (`review-rules.md`: `{{skill}}` is
`../review-rules/SKILL.md`), plus how the skill's steps map to factory tools.

| Field | Meaning |
|---|---|
| `name` | the file name, without `.md` |
| `purpose` | what the agent is for; shown on the progress page |
| `models` | one or more `{ model, effort }`, or the name of another agent to share its models. `codex` = the Codex CLI's default model, `codex:<model>` picks one; anything else is a Claude alias or id. Several = run side by side. `effort` (thinking): `low` \| `medium` \| `high` \| `xhigh` \| `max` |
| `tools` | as in a Claude Code agent: `Read, Grep, Glob, Bash`. Omitted = every built-in tool. Factory tools by full name: `mcp__factory__ask`, `mcp__factory__propose_acceptance`, `mcp__factory__replan`. Codex: `Edit`/`Write` or omitted → workspace-write sandbox, else read-only. Permissions are bypassed and `tools` is a capability list, not a boundary (Bash can write); `git commit`/`push` and `gh pr` are always denied |
| `skills` | skills loaded into the session |
| `definition` | a `~/.claude/agents/<name>.md` run as the session (its own system prompt and tools) |

Override models per run: `--agent implement=opus:high --agent review=opus:high,codex:high`.
