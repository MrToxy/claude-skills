#!/usr/bin/env bash
# Runs as root inside the run's VM (src/vm.ts): starts dockerd, clones the host repo on first entry, then runs the
# factory as node with the given arguments. A run's .factory/ is a link into the outbox (FACTORY_STATE), so its state
# is on the host as it is written; the factory branches go there at the end. The outbox is the only host directory
# the VM can write besides the plan's. Pushes to origin land there too; `gh` is the
# shim (vm/gh) that asks the host's bastion, the only path to GitHub.
#   env: GIT_NAME, GIT_EMAIL (commit identity, from the host repo), VM_NAME, REPO_NAME, ORIGIN (push URL), BASE (branch the run starts from; empty on resume), RESUME (1 or empty)
set -euo pipefail
# One block: bash parses it whole before running, so a factory checkout edited mid-run cannot change what runs.
{
# The VM must only ever hold placeholders; a real token here means the secret wiring broke.
[[ "${CLAUDE_CODE_OAUTH_TOKEN:-}" == '$MSB_'* ]] || { echo "CLAUDE_CODE_OAUTH_TOKEN is not a microsandbox placeholder: refusing to run" >&2; exit 1; }
[[ -z "${CODEX_CHATGPT_TOKEN:-}" || "$CODEX_CHATGPT_TOKEN" == '$MSB_'* ]] || { echo "CODEX_CHATGPT_TOKEN is not a microsandbox placeholder: refusing to run" >&2; exit 1; }
work="/work/$REPO_NAME"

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

if [[ ! -d "$work" ]]; then
  as_node git clone -q --no-hardlinks /host/repo "$work"
  as_node git -C "$work" fetch -q /host/repo '+refs/remotes/origin/*:refs/remotes/origin/*'
  [[ -n "$ORIGIN" ]] && as_node git -C "$work" remote set-url origin "$ORIGIN"
  as_node git -C "$work" remote set-url --push origin /host/out/repo.git
  as_node git -C "$work" remote add out /host/out/repo.git
  printf '%s\n' /.factory /.claude/review-rules.yml /REVIEW.md >>"$work/.git/info/exclude"
fi
if [[ -n "$BASE" ]] && ! as_node git -C "$work" rev-parse -q --verify "$BASE^{commit}" >/dev/null; then
  as_node git -C "$work" branch -q "$BASE" "origin/$BASE"
fi
# The plan stores live in the host checkout's git-excluded .factory/ and are the host's own (decisions carry across
# runs). The review rules, REVIEW.md and the harness (the verify skill), untracked in the host checkout, are copied
# once; a tracked one is already in the clone, and on resume the VM's copy (what the run built on) is kept.
mkdir -p "$work/.factory" "$work/.claude/skills"
for f in .claude/review-rules.yml REVIEW.md; do
  [[ -f "/host/repo/$f" && ! -e "$work/$f" ]] && cp "/host/repo/$f" "$work/$f" && chown node:node "$work/$f"
done
if [[ -d /host/repo/.claude/skills/verify && ! -e "$work/.claude/skills/verify" ]]; then
  rsync -a --exclude '.*' --exclude node_modules /host/repo/.claude/skills/verify/ "$work/.claude/skills/verify/"
  grep -qx '/.claude/skills/verify' "$work/.git/info/exclude" || echo '/.claude/skills/verify' >>"$work/.git/info/exclude"
fi
ln -sfn /host/plans "$work/.factory/plans"
chown -R node:node "$work/.factory" "$work/.claude"

cd /opt/factory
as_node pnpm install --frozen-lockfile --silent
for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done

args=("$@")
if [[ -n "$RESUME" ]]; then
  wt=$(ls -d "/work/$REPO_NAME.worktrees"/*/ | head -1)
  args=(--resume "${wt%/}" "${args[@]}")
fi
code=0
as_node FACTORY_VM="$VM_NAME" FACTORY_STATE=/host/out/runs node_modules/.bin/tsx src/factory.ts "${args[@]}" --repo "$work" || code=$?

as_node git -C "$work" push -q --force out 'refs/heads/factory/*:refs/heads/factory/*' || true
for wt in "/work/$REPO_NAME.worktrees"/*/; do
  # A run started before its state moved to the outbox (a symlink to it now) still has it on the VM disk.
  [[ -d "$wt.factory" && ! -L "${wt%/}/.factory" ]] && rsync -a "$wt.factory/" "/host/out/runs/$(basename "$wt")/"
done
exit "$code"
}
