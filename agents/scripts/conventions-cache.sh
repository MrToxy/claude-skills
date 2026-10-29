#!/usr/bin/env bash
# conventions-reviewer's cache, kept out of the model's hands: hashing, freshness and writes.
#
#   conventions-cache.sh status <repo> <baseSha> <head>
#     Read-only; run by the agent in Phase 0. Prints which cache parts are fresh or stale.
#   conventions-cache.sh hook
#     Stop / PostToolUse(SubagentHandback) hook. Validates the report's map, hashes its sources
#     and writes the cache. An incomplete map exits 2, which sends the agent back to work.
#
# A source is "<rev>:<path>": rev is head (rules, glossaries, ADRs, PRDs), base (code patterns
# are learned from) or global (a file outside the repo, e.g. ~/.claude/CLAUDE.md).
# <head> is a sha, or "worktree" for uncommitted changes.
set -uo pipefail

hash_source() {
  local repo=$1 base=$2 head=$3 source=$4
  local rev=${source%%:*} path=${source#*:}
  case "$rev" in
    global) git hash-object "${path/#\~/$HOME}" 2>/dev/null || echo missing ;;
    base)
      # A directory's patterns come from its own files: hash direct entries, not the subtree.
      if [[ $(git -C "$repo" cat-file -t "$base:$path" 2>/dev/null) == tree ]]; then
        git -C "$repo" ls-tree "$base:$path" | grep -v '^040000 ' | git hash-object --stdin
      else
        git -C "$repo" rev-parse "$base:$path" 2>/dev/null || echo missing
      fi ;;
    head)
      if [[ "$head" != worktree ]]; then
        git -C "$repo" rev-parse "$head:$path" 2>/dev/null || echo missing
      else
        # Committed tree + uncommitted diff + untracked files under the path. A clean path hashes
        # as its commit does, so a cache written with head = sha stays fresh for "worktree".
        local dirty
        dirty=$({ git -C "$repo" diff HEAD -- "$path"; git -C "$repo" ls-files --others --exclude-standard -- "$path"; })
        if [[ -z "$dirty" ]]; then
          git -C "$repo" rev-parse "HEAD:$path" 2>/dev/null || echo missing
        else
          { git -C "$repo" rev-parse "HEAD:$path" 2>/dev/null; printf '%s\n' "$dirty"; } | git hash-object --stdin
        fi
      fi ;;
    *) echo missing ;;
  esac
}

discover() {
  local repo=$1 head=$2
  if [[ "$head" == worktree ]]; then
    git -C "$repo" ls-files --cached --others --exclude-standard
  else
    git -C "$repo" ls-tree -r --name-only "$head"
  fi | grep -E '(^|/)(CLAUDE|AGENTS|CONTEXT[^/]*|GLOSSARY[^/]*|UBIQUITOUS_LANGUAGE)\.md$|^\.claude/conventions\.md$|^(eslint\.config\.[cm]?[jt]s|\.eslintrc[^/]*|biome\.jsonc?|\.oxlintrc\.json)$|^(docs/)?(adr|decisions|prds?|specs)/' | jq -R . | jq -sc .
}

changed_dirs() {
  local repo=$1 base=$2 head=$3
  if [[ "$head" == worktree ]]; then
    git -C "$repo" diff --name-only --diff-filter=d "$base"
    git -C "$repo" ls-files --others --exclude-standard
  else
    git -C "$repo" diff --name-only --diff-filter=d "$base" "$head"
  fi 2>/dev/null | sed -n '/./p' | xargs -I{} dirname {} | sort -u | jq -R . | jq -sc .
}

cache_file() {
  echo "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)/conventions-map.json"
}

# Fresh: every stored hash still matches. Prints { discoveredChanged, fresh[], stale[], missing[] }.
status() {
  local repo=$1 base=$2 head=$3 file cache parts fresh=() stale=()
  file=$(cache_file "$repo")
  cache=$(cat "$file" 2>/dev/null) || cache='{}'
  # A cache from an older version lacks fields (e.g. `enforce`): re-map everything.
  [[ $(printf '%s' "$cache" | jq -r '.version // 0') == 2 ]] || cache='{}'
  parts=$(printf '%s' "$cache" | jq -r '(if .declared then "declared" else empty end), (if .domain then "domain" else empty end), ((.patterns // {}) | keys[] | "patterns." + .)')
  while IFS= read -r part; do
    [[ -z "$part" ]] && continue
    local ok=true
    while IFS=$'\t' read -r source stored; do
      [[ "$(hash_source "$repo" "$base" "$head" "$source")" == "$stored" ]] || { ok=false; break; }
    done < <(printf '%s' "$cache" | jq -r --arg p "$part" '(if ($p | startswith("patterns.")) then .patterns[$p[9:]] else .[$p] end).sources // {} | to_entries[] | "\(.key)\t\(.value)"')
    $ok && fresh+=("$part") || stale+=("$part")
  done < <(printf '%s\n' "$parts")

  jq -n --argjson cache "$cache" --argjson discovered "$(discover "$repo" "$head")" --argjson dirs "$(changed_dirs "$repo" "$base" "$head")" \
    --args '{
      discoveredChanged: (($cache.discovered // []) != $discovered),
      fresh: $ARGS.positional | map(select(startswith("fresh:")) | .[6:]),
      stale: $ARGS.positional | map(select(startswith("stale:")) | .[6:]),
      missing: ([ (if $cache.declared then empty else "declared" end), (if $cache.domain then empty else "domain" end) ]
                + [ $dirs[] as $d | select(($cache.patterns // {}) | has($d) | not) | "patterns." + $d ])
    }' "${fresh[@]/#/fresh:}" "${stale[@]/#/stale:}"
}

hook() {
  local input report repo base head cache effective dirs missing file tmp
  input=$(cat)
  # The last ```json block (prose around it may contain braces), else the outermost braces.
  report=$(printf '%s' "$input" | jq -c '
    (.tool_input.message // .last_assistant_message // "")
    | ([match("```json\\s*(\\{.*?\\})\\s*```"; "gs").captures[0].string] | last)
      // (capture("(?s)(?<json>\\{.*\\})").json)
    | fromjson' 2>/dev/null) || exit 0
  repo=$(printf '%s' "$report" | jq -r '.repo // empty')
  [[ -z "$repo" ]] && exit 0
  file=$(cache_file "$repo") || exit 0
  base=$(printf '%s' "$report" | jq -r '.base // empty')
  head=$(printf '%s' "$report" | jq -r '.head // empty')
  cache=$(printf '%s' "$report" | jq -c '.cache // empty')
  effective=$cache
  [[ "$cache" == '"unchanged"' ]] && effective=$(cat "$file" 2>/dev/null)
  [[ -z "$effective" ]] && effective='{}'
  dirs=$(changed_dirs "$repo" "$base" "$head")

  missing=$(printf '%s' "$effective" | jq -r --argjson dirs "$dirs" --arg base "$base" --arg head "$head" '
    [ (if $base == "" or $head == "" then "top-level report keys base and head (full shas; head may be \"worktree\"), not inside cache" else empty end),
      (if (.declared | type) != "object" then "cache.declared" else empty end),
      (if (.domain | type) != "object" then "cache.domain" else empty end),
      ($dirs[] as $d | select((.patterns // {}) | has($d) | not) | "cache.patterns[\"\($d)\"]") ]
    | join(", ")')
  if [[ -n "$missing" ]]; then
    # One retry: a second incomplete report is let through uncached instead of looping forever.
    [[ $(printf '%s' "$input" | jq -r '.stop_hook_active // false') == true ]] && exit 0
    # A handed-back report has already reached the caller; exit 2 can no longer send it back.
    [[ $(printf '%s' "$input" | jq -r 'has("tool_input")') == true ]] && exit 0
    echo "conventions-reviewer: incomplete map, missing $missing. Map them (Phase 1) and return the full report again." >&2
    exit 2
  fi
  [[ -z "$cache" || "$cache" == '"unchanged"' ]] && exit 0

  # Replace each part's source list with { source: hash }, computed here, never by the model.
  local hashed jpath source
  hashed=$(printf '%s' "$cache" | jq -c 'reduce paths(type == "object" and has("sources")) as $p (.; setpath($p + ["sources"]; {}))')
  while IFS=$'\t' read -r jpath source; do
    hashed=$(printf '%s' "$hashed" | jq -c --argjson p "$jpath" --arg s "$source" --arg h "$(hash_source "$repo" "$base" "$head" "$source")" \
      'setpath($p + [$s]; $h)')
  done < <(printf '%s' "$cache" | jq -r '
    paths(type == "object" and has("sources")) as $p
    | getpath($p).sources | (if type == "array" then .[] else keys[] end)
    | [($p + ["sources"] | tojson), .] | @tsv')
  hashed=$(printf '%s' "$hashed" | jq -c --argjson d "$(discover "$repo" "$head")" '. + { discovered: $d }')

  tmp=$(mktemp "${file%/*}/conventions-map.XXXXXX")
  printf '%s' "$hashed" | jq . >"$tmp" && mv "$tmp" "$file"
}

case "${1:-}" in
  status) shift; status "$@" ;;
  hook) hook ;;
  *) echo "usage: conventions-cache.sh status <repo> <baseSha> <head> | hook" >&2; exit 1 ;;
esac
exit 0
