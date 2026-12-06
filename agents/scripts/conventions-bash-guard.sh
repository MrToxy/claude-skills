#!/usr/bin/env bash
# PreToolUse(Bash) guard for conventions-reviewer: rejects commands that write.
# Exit 2 blocks the call and feeds stderr back to the agent.
set -euo pipefail

command=$(jq -r '.tool_input.command // ""')

# Redirects to /dev/null and fd duplication (2>&1) are reads in disguise; drop them first.
stripped=$(printf '%s' "$command" | sed -E 's/[0-9]*>>?[[:space:]]*\/dev\/null//g; s/[0-9]*>&[0-9]+//g')

reject() {
  echo "conventions-reviewer is read-only: $1. Report the finding instead." >&2
  exit 2
}

[[ "$stripped" == *">"* ]] && reject "output redirection"

# Command position only: start of input or after ; & | ( — so `grep rm` stays allowed.
write_commands='(^|[;&|(])[[:space:]]*(tee|rm|rmdir|mv|cp|ln|touch|mkdir|chmod|chown|truncate|dd|patch|install)([[:space:]]|$)'
printf '%s' "$stripped" | grep -Eq "$write_commands" && reject "write command"

printf '%s' "$stripped" | grep -Eq '(^|[;&|(])[[:space:]]*(sed|perl)[[:space:]]+(-[a-zA-Z]*[[:space:]]+)*-[a-zA-Z]*i' && reject "in-place edit"

git_writes='commit|push|add|checkout|switch|restore|reset|stash|merge|rebase|cherry-pick|revert|apply|am|clean|rm|mv|tag|worktree|pull|update-ref|gc'
printf '%s' "$stripped" | grep -Eq "(^|[;&|(])[[:space:]]*git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+($git_writes)([[:space:]]|$)" && reject "git write"

exit 0
