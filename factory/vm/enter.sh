#!/usr/bin/env bash
# Runs as root inside the run's VM (src/vm.ts): starts dockerd, clones each run repo from the host on first entry
# into the VM's projects folder (/work/.clones/<name>), then runs the factory as node with the given arguments; its
# workspace is /work/<slug>/. A run's .factory/ is a link into the outbox (FACTORY_STATE), so its state is on the host
# as it is written; each repo's factory branches go to the outbox's git/<name>.git at the end. The outbox and the plan
# stores are the only host directories the VM can write. Pushes to origin land in the outbox too; `gh` is the shim
# (vm/gh) that asks the host's bastion for that repo, the only path to GitHub.
#   env: GIT_NAME, GIT_EMAIL (commit identity, from the first repo), VM_NAME, RESUME (1 or empty),
#        REPOS (one "name base origin" line per repo: its base branch, and its https origin or empty)
set -euo pipefail
# One block: bash parses it whole before running, so a factory checkout edited mid-run cannot change what runs.
{
# The VM must only ever hold placeholders; a real token here means the secret wiring broke.
[[ "${CLAUDE_CODE_OAUTH_TOKEN:-}" == '$MSB_'* ]] || { echo "CLAUDE_CODE_OAUTH_TOKEN is not a microsandbox placeholder: refusing to run" >&2; exit 1; }
[[ -z "${CODEX_CHATGPT_TOKEN:-}" || "$CODEX_CHATGPT_TOKEN" == '$MSB_'* ]] || { echo "CODEX_CHATGPT_TOKEN is not a microsandbox placeholder: refusing to run" >&2; exit 1; }
clones=/work/.clones
mapfile -t repos <<<"$REPOS"

pgrep -x dockerd >/dev/null || (dockerd >/var/log/dockerd.log 2>&1 &)

as_node() { runuser -u node -- env HOME=/home/node "$@"; }

rsync -a --delete --exclude node_modules --exclude .git /host/factory/ /opt/factory/
# Skills whose SKILL.md is an agent's prompt (vm.ts SKILLS), beside the factory as on the host.
for skill in /host/skills/*/; do [[ -d "$skill" ]] && rsync -a --delete "$skill" "/opt/$(basename "$skill")/"; done
mkdir -p /home/node/.claude /home/node/.codex
rsync -a /host/home/claude/ /home/node/.claude/
[[ -f /host/home/codex/config.toml ]] && cp /host/home/codex/config.toml /home/node/.codex/
chown -R node:node /opt /home/node
install -m 755 /host/factory/vm/gh /usr/local/bin/gh
as_node git config --global user.name "$GIT_NAME"
as_node git config --global user.email "$GIT_EMAIL"

# The plan stores are the host's own (decisions carry across runs and repos): FACTORY_HOME's plans/ and prompts/.
mkdir -p /home/node/.factory
ln -sfn /host/plans /home/node/.factory/plans
ln -sfn /host/prompts /home/node/.factory/prompts
chown -h node:node /home/node/.factory /home/node/.factory/plans /home/node/.factory/prompts

mkdir -p "$clones" && chown node:node /work "$clones"
for line in "${repos[@]}"; do
  read -r name base origin <<<"$line"
  work="$clones/$name" host="/host/repos/$name"
  if [[ ! -d "$work" ]]; then
    as_node mkdir -p "$(dirname "$work")"
    as_node git clone -q --no-hardlinks "$host" "$work"
    as_node git -C "$work" fetch -q "$host" '+refs/remotes/origin/*:refs/remotes/origin/*'
    [[ -n "$origin" ]] && as_node git -C "$work" remote set-url origin "$origin"
    as_node git -C "$work" remote set-url --push origin "/host/out/git/$name.git"
    as_node git -C "$work" remote add out "/host/out/git/$name.git"
    printf '%s\n' /.factory /.claude/review-rules.yml /REVIEW.md /.claude/skills/verify >>"$work/.git/info/exclude"
  fi
  if ! as_node git -C "$work" rev-parse -q --verify "$base^{commit}" >/dev/null; then
    as_node git -C "$work" branch -q "$base" "origin/$base"
  fi
  # The review rules, REVIEW.md and the harness (the verify skill), untracked in the host checkout, are copied once;
  # a tracked one is already in the clone, and on resume the VM's copy (what the run built on) is kept.
  as_node mkdir -p "$work/.claude/skills"
  for f in .claude/review-rules.yml REVIEW.md; do
    if [[ -f "$host/$f" && ! -e "$work/$f" ]]; then as_node cp "$host/$f" "$work/$f"; fi
  done
  if [[ -d "$host/.claude/skills/verify" && ! -e "$work/.claude/skills/verify" ]]; then
    as_node rsync -a --exclude '.*' --exclude node_modules "$host/.claude/skills/verify/" "$work/.claude/skills/verify/"
  fi
done

cd /opt/factory
as_node pnpm install --frozen-lockfile --silent
for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done

args=("$@")
if [[ -n "$RESUME" ]]; then
  # A VM holds one run: its workspace is the one /work/<slug>/ with run state.
  runs=(/work/*/.factory/run.json)
  [[ ${#runs[@]} -eq 1 && -f "${runs[0]}" ]] || { echo "expected one run in this VM, found: ${runs[*]}" >&2; exit 1; }
  args=(--resume "${runs[0]%/.factory/run.json}" "${args[@]}")
fi
code=0
as_node FACTORY_VM="$VM_NAME" FACTORY_STATE=/host/out/runs FACTORY_PROJECTS="$clones" node_modules/.bin/tsx src/factory.ts "${args[@]}" || code=$?

for line in "${repos[@]}"; do
  read -r name base _ <<<"$line"
  # Only branches that differ from base: a repo the run left alone gets no push.
  while read -r branch; do
    as_node git -C "$clones/$name" diff --quiet "$base" "$branch" -- ||
      as_node git -C "$clones/$name" push -q --force out "$branch:$branch" || true
  done < <(as_node git -C "$clones/$name" for-each-ref --format='%(refname)' 'refs/heads/factory/*')
done
exit "$code"
}
