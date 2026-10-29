#!/usr/bin/env bash
# PostToolUse hook on Edit|Write|MultiEdit: lints the file the agent just wrote and hands the
# errors back (exit 2), so the agent fixes them while writing instead of after review.
set -uo pipefail
file=$(jq -r '.tool_input.file_path // empty')
[[ -z "$file" || ! -f "$file" ]] && exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

bin=node_modules/.bin
if compgen -G 'biome.json*' >/dev/null && [[ -x $bin/biome ]]; then
  out=$("$bin/biome" lint --no-errors-on-unmatched "$file" 2>&1)
elif [[ -f .oxlintrc.json && -x $bin/oxlint ]]; then
  out=$("$bin/oxlint" "$file" 2>&1)
elif { compgen -G 'eslint.config.*' || compgen -G '.eslintrc*'; } >/dev/null && [[ -x $bin/eslint ]]; then
  out=$("$bin/eslint" --no-warn-ignored "$file" 2>&1)
else
  exit 0
fi
status=$?
[[ $status -eq 0 ]] && exit 0
echo "Lint errors in $file. Fix them before going on:" >&2
echo "$out" >&2
exit 2
