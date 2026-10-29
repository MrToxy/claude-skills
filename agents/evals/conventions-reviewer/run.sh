#!/usr/bin/env bash
# Runs conventions-reviewer headless on each golden case, then scores the reports.
#   run.sh [case-glob]    env: CONCURRENCY (default 4), OUT (results dir)
# Each run is a full `claude -p` session (~50k tokens cold). User settings are skipped
# (--setting-sources project,local) so personal hooks do not fire in eval sessions.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=${OUT:-$here/results/$(date +%Y%m%d-%H%M%S)}
repos="${TMPDIR:-/tmp}/conventions-reviewer-evals/${out##*/}"
mkdir -p "$out" "$repos"

# The agent .md as an --agents definition, so evals always run the current file. omitClaudeMd keeps
# the operator's own CLAUDE.md out of the session; the agent reads rule files itself.
ruby -ryaml -rjson -e '
  _, front, body = File.read(ARGV[0]).split(/^---\s*$/, 3)
  definition = YAML.safe_load(front).merge("prompt" => body.strip, "omitClaudeMd" => true)
  definition["tools"] = definition["tools"].split(/,\s*/)
  puts JSON.pretty_generate({ definition.delete("name") => definition })
' "$here/../../conventions-reviewer.md" >"$out/agents.json"

run_case() {
  local name=$1 here=$2 out=$3 repos=$4
  local repo="$repos/$name" spec="$here/cases/$name/case.json" avoid prompt
  "$here/build.sh" "$name" "$repo" >/dev/null
  prompt="Review this change.
Inputs:
- repo: $repo
- base: main
- globalRules: $here/global-rules.md"
  avoid=$(jq -r '.inputs.avoid // empty' "$spec")
  [[ -n "$avoid" ]] && prompt+=$'\n'"- avoid: $avoid"

  invoke() {
    (cd "$repo" && claude -p --setting-sources project,local --agents "$out/agents.json" --agent conventions-reviewer --output-format json \
      --allowedTools "Read,Grep,Glob,Bash" -- "$prompt") >"$1" 2>"$1.stderr" || true
  }
  invoke "$out/$name.json"
  if jq -e '.rerun' "$spec" >/dev/null; then invoke "$out/$name.rerun.json"; fi
  echo "done: $name" >&2
}
export -f run_case

for dir in "$here"/cases/${1:-*}/; do basename "$dir"; done \
  | xargs -P "${CONCURRENCY:-4}" -I{} bash -c 'run_case "$@"' _ {} "$here" "$out" "$repos"
python3 "$here/score.py" "$out"
