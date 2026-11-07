# The base image every factory run boots in a microsandbox VM: the factory, its agents, the repo's gates and its
# local harness all run here. Repo toolchains are installed at run time by the repo's own setup.
FROM node:24-trixie

RUN apt-get update && apt-get install -y --no-install-recommends \
      docker.io docker-cli docker-compose chromium e2fsprogs git jq rsync make ca-certificates curl gnupg \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh just \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@12.18.0 @openai/codex@0.167.0 agent-browser@0.28.0 && npm cache clean --force

# The factory runs as node (Claude Code refuses to skip permission prompts as root); dockerd runs as root.
RUN usermod -aG docker node && mkdir -p /work && chown node:node /work

ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
