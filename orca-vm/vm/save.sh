#!/usr/bin/env bash
set -euo pipefail
cfg=/host/vm.json
out=$(mktemp -d)
while IFS=$'\t' read -r slug path; do
  [[ -d "$path/.git" ]] || continue
  file=$(tr / _ <<<"$slug")
  git -C "$path" worktree list --porcelain | sed -n 's/^worktree //p' | while read -r tree; do
    [[ -d "$tree" && -n "$(git -C "$tree" status --porcelain)" ]] || continue
    index=$(mktemp)
    cp -p "$(git -C "$tree" rev-parse --path-format=absolute --git-path index)" "$index"
    GIT_INDEX_FILE=$index git -C "$tree" add -A
    files=$(GIT_INDEX_FILE=$index git -C "$tree" write-tree)
    commit=$(git -C "$tree" commit-tree -p HEAD -m "Uncommitted in $tree" "$files")
    git -C "$path" update-ref "refs/heads/uncommitted/$(basename "$tree")" "$commit"
  done
  if [[ -n "$(git -C "$path" rev-list -n1 --branches --not --remotes)" ]]; then
    git -C "$path" bundle create -q "$out/$file.bundle" --branches --not --remotes
  fi
  mapfile -t carried < <(jq -r '.carry[]' $cfg | while read -r name; do if [[ -e "$path/$name" ]]; then echo "$name"; fi; done)
  if ((${#carried[@]})); then
    changed=$(mktemp -d)
    (cd "$path" && rsync -rltm --exclude node_modules --filter=':- .gitignore' --compare-dest="/host/carry/$slug/" "${carried[@]}" "$changed/")
    [[ -z "$(ls -A "$changed")" ]] || tar -C "$changed" -czf "$out/$file.carried.tgz" .
  fi
done < <(jq -r '.repos[] | [.slug, .path] | @tsv' $cfg)
tar -C "$out" -cf - .
