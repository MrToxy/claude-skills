#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
{
  apt-get update -q
  apt-get install -y -q --no-install-recommends \
    docker.io docker-cli docker-compose docker-buildx chromium dnsmasq-base e2fsprogs ffmpeg git jq rsync make just ca-certificates curl procps ripgrep zip unzip bc zsh libnss3-tools \
    imagemagick webp libimage-exiftool-perl libheif-examples python3-pil python3-numpy fonts-liberation fonts-noto-color-emoji
  rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb
  npm install -g @openai/codex@0.167.0 @anthropic-ai/claude-code@2.1.358 agent-browser@0.28.0
  npm cache clean --force
  corepack enable pnpm

  cd /out
  base="https://github.com/stablyai/orca/releases/download/v$ORCA_VERSION"
  arch=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
  curl -fsSLO "$base/orca-server-linux-$arch.tar.gz" -O "$base/orca-server-sha256sums.txt"
  sha256sum --check --ignore-missing --strict orca-server-sha256sums.txt
  mkdir /opt/orca
  tar -xzf "orca-server-linux-$arch.tar.gz" -C /opt/orca --strip-components=1
  ln -s /opt/orca/bin/orca-ide /usr/local/bin/orca-ide
  ln -s /opt/orca/bin/orca-ide /usr/local/bin/orca

  consult="consult-llm-linux-$arch"
  base="https://github.com/raine/consult-llm/releases/download/v3.0.44"
  curl -fsSLO "$base/$consult.tar.gz" -O "$base/$consult.sha256"
  sha256sum --check --strict "$consult.sha256"
  tar -xzf "$consult.tar.gz" -C /usr/local/bin --no-same-owner consult-llm

  usermod -aG docker node
  mv /usr/lib/git-core/git-remote-https /usr/lib/git-core/git-remote-https.real
  ln -s /host/bin/git-remote-https /usr/lib/git-core/git-remote-https
  mv /usr/sbin/runc /usr/sbin/runc.real
  ln -s /host/bin/runc /usr/sbin/runc
  ln -s /host/bin/gh /usr/local/bin/gh
  ln -s /host/bin/aws /usr/local/bin/aws
  git config --system core.sshCommand /host/bin/ssh

  mount --bind / /mnt
  tar --xattrs --xattrs-include='*' --numeric-owner -cf layer.tar -C /mnt .
  jq -n --arg layer "sha256:$(sha256sum layer.tar | cut -d' ' -f1)" --arg path "$PATH" --arg arch "$(dpkg --print-architecture)" '{
    architecture: $arch, os: "linux", rootfs: {type: "layers", diff_ids: [$layer]},
    config: {Env: ["PATH=\($path)", "AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium", "COREPACK_ENABLE_DOWNLOAD_PROMPT=0"], Cmd: ["bash"]}
  }' >config.json
  jq -n '[{Config: "config.json", RepoTags: null, Layers: ["layer.tar"]}]' >manifest.json
} >&2
tar -cf - manifest.json config.json layer.tar
