#!/usr/bin/env bash
# Builds a golden case as a git repo: the fixture committed on main, the case's files committed
# on top on branch `case`. Fixed author and dates keep every sha identical across builds.
#   build.sh <case> <dest>    prints the case commit sha
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
name=$1 dest=$2

export GIT_AUTHOR_NAME=eval GIT_AUTHOR_EMAIL=eval@localhost GIT_COMMITTER_NAME=eval GIT_COMMITTER_EMAIL=eval@localhost
export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
g() { git -C "$dest" -c commit.gpgsign=false "$@"; }

rm -rf "$dest" && mkdir -p "$dest"
cp -R "$here/fixture/." "$dest/"
g init -q -b main
g add -A && g commit -qm fixture
g checkout -qb case
cp -R "$here/cases/$name/files/." "$dest/"
g add -A && g commit -qm "$name"
g rev-parse HEAD
