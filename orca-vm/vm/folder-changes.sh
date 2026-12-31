#!/usr/bin/env bash
# Writes a tar with, per worktree and per branch without one, what changed since the folder was copied in.
set -euo pipefail
folder=$1
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
count=100
add() {
  local label=$1 index=$2 dir=$out/$count tree
  count=$((count + 1))
  mkdir -p "$dir/files"
  echo "$label" >"$dir/label"
  tree=$(GIT_INDEX_FILE=$index git write-tree)
  git diff-tree -r -z --no-renames refs/orca-vm/copied "$tree" >"$dir/changes"
  git diff-tree -r -z --no-renames --name-only --diff-filter=AMT refs/orca-vm/copied "$tree" |
    GIT_INDEX_FILE=$index git checkout-index -q -z --stdin --prefix="$dir/files/"
  rm -f "$index"
}
while read -r tree; do
  [[ -d "$tree" ]] || continue
  cd "$tree"
  index=$(mktemp)
  cp -p "$(git rev-parse --path-format=absolute --git-path index)" "$index"
  GIT_INDEX_FILE=$index git add -A
  add "$tree" "$index"
done < <(git -C "$folder" worktree list --porcelain | sed -n 's/^worktree //p')
cd "$folder"
while read -r branch; do
  index=$(mktemp -u)
  GIT_INDEX_FILE=$index git read-tree "$branch"
  add "$branch" "$index"
done < <(git for-each-ref --format='%(if)%(worktreepath)%(then)%(else)%(refname)%(end)' refs/heads | sed '/^$/d')
tar -C "$out" -cf - .
