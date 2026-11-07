# The base image every factory run boots in a microsandbox VM: the factory, its agents, the repo's gates and its
# local harness all run here. Repo toolchains are installed at run time by the repo's own setup. No real gh: the
# factory's shim (vm/gh) is the VM's gh.
FROM node:24-trixie

RUN apt-get update && apt-get install -y --no-install-recommends \
      docker.io docker-cli docker-compose chromium e2fsprogs git jq rsync make just ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@12.18.0 @openai/codex@0.167.0 agent-browser@0.28.0 && npm cache clean --force

# The factory runs as node (Claude Code refuses to skip permission prompts as root); dockerd runs as root.
RUN usermod -aG docker node && mkdir -p /work && chown node:node /work

ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
