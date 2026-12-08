# Kado's cloud worker: the same `kado worker start`, run with --cloud.
# Built from the repository root (CDK passes it as the build context).
#
# The development environment comes in layers, so nothing is rebuilt per task:
# - This image: what nearly every repository needs. git, Node 24 and npm, Bun
#   (bun and bunx), pnpm through corepack, a C toolchain and make, Python 3,
#   a JDK, jq, ripgrep, curl, unzip, the GitHub CLI, and mise. No JAVA_HOME:
#   Java tools find `java` on PATH, where a repository's pinned JDK (through
#   mise) comes first; the worker passes mise's JAVA_HOME when it sets one.
# - mise installs whatever versions a repository's own files ask for
#   (mise.toml, .tool-versions, .nvmrc, .python-version, .java-version...),
#   into the pool's EFS, so each is downloaded once and every later task and
#   container reuses it. Package caches (npm, bun, pip, uv, Maven, Gradle,
#   Go) live there too.
# - A repository's own setup (.kado/setup.sh, or its devcontainer's
#   postCreateCommand) runs before the agent, against those caches.
# - Agents may `sudo apt-get install` what's still missing, and say so.
# - QA runs drive a headless Chromium through the Playwright MCP server.
#
# The worker runs as `node`; agents and repositories' setup run as `agent`,
# through sudo, with an environment built from an allowlist and the model
# reached through the worker's proxy on localhost. The agent shares a group
# with the worker for the work folder (/work) only. The worker's home
# (config, journal, the pool's state mount) is node's alone, and the
# worker's own environment in /proc is another user's, so the agent can't
# read the task role's credentials URI or Kado's model keys.

ARG BUN_IMAGE=oven/bun:1.4.0
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${BUN_IMAGE} AS bun

FROM ${NODE_IMAGE} AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/agents/package.json packages/agents/
COPY packages/coordinator/package.json packages/coordinator/
COPY packages/worker/package.json packages/worker/
COPY packages/cli/package.json packages/cli/
COPY tests/scenarios/package.json tests/scenarios/
COPY infra/cdk/package.json infra/cdk/
RUN bun install --frozen-lockfile --filter '@kado/cli'
COPY packages packages
# The image is the public build: when building from kado-cloud, strip any
# hosted-only packages/* paths listed in public-paths (absent in public kado).
COPY package.json public-path[s] ./
RUN if [ -f public-paths ]; then grep -v '^#' public-paths | grep '^packages/' | while read -r p; do rm -rf "$p"; done; fi
RUN for p in protocol agents coordinator worker cli; do \
      (cd packages/$p && bun x tsc --build) || exit 1; \
    done

FROM ${NODE_IMAGE}
# Agent CLIs at versions published at least a week before this was written.
# Claude Code is under Anthropic's proprietary terms, so the published image
# doesn't carry it: the worker installs this version onto its own disk
# (/usr/local/lib/kado-claude, root's, the agent only runs it) each time it starts. Kado's own, unpublished image is
# built with AGENTS='claude,codex,opencode' (or 'all') and bundles it.
ARG CLAUDE_CODE_VERSION=2.1.303
# Comma-separated agent CLIs baked into the image: claude, codex, opencode,
# or all. The default carries only the open-source ones.
ARG AGENTS=codex,opencode
ARG CODEX_VERSION=0.163.0
ARG OPENCODE_VERSION=1.19.3
# The Playwright MCP server QA runs use, published 2026-09-28, at least two
# weeks before it was pinned; keep it in step with PLAYWRIGHT_MCP_VERSION in
# packages/agents/src/claude-code.ts. Its own Playwright installs Chromium
# (linux arm64 builds exist for Chromium, not Chrome) and the libraries it
# needs, in one fixed folder every user can read.
ARG PLAYWRIGHT_MCP_VERSION=0.0.83
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# mise at a release published at least a week before this was written,
# checked against its published checksums.
ARG MISE_VERSION=v2026.10.8
# DynamoDB Local, so specs that need it run on Fargate, which has no Docker
# (the JDK above runs it). AWS publishes only a "latest" archive, so it is
# pinned by checksum: the build fails, rather than drifts, when AWS replaces
# it. Adds about 64 MB. The coordinator finds it through KADO_DYNAMODB_LOCAL_JAR.
ARG DYNAMODB_LOCAL_URL=https://d1ni2b6xgvw0s0.cloudfront.net/dynamodb_local_latest.tar.gz
ARG DYNAMODB_LOCAL_SHA256=55b425a9a42cfc728436eaf0e4ae64d688b64d177c99c4f4c4d7e3dbb3ac6c09
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git ca-certificates openssh-client curl gnupg sudo \
      build-essential make pkg-config \
      python3 python3-venv python3-pip python3-dev \
      openjdk-17-jdk-headless \
      jq ripgrep unzip zip xz-utils file less procps \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/* \
 && arch=$([ "$TARGETARCH" = amd64 ] && echo x64 || echo arm64) \
 && cd /tmp \
 && curl -fsSLO "https://github.com/jdx/mise/releases/download/${MISE_VERSION}/mise-${MISE_VERSION}-linux-${arch}" \
 && curl -fsSL "https://github.com/jdx/mise/releases/download/${MISE_VERSION}/SHASUMS256.txt" \
      | grep " ./mise-${MISE_VERSION}-linux-${arch}\$" \
      | sed 's# ./# #' | sha256sum -c - \
 && install -m 0755 "mise-${MISE_VERSION}-linux-${arch}" /usr/local/bin/mise \
 && rm "mise-${MISE_VERSION}-linux-${arch}" \
 && curl -fsSLo dynamodb-local.tar.gz "$DYNAMODB_LOCAL_URL" \
 && echo "${DYNAMODB_LOCAL_SHA256}  dynamodb-local.tar.gz" | sha256sum -c - \
 && install -d -m 0755 /opt/dynamodb-local \
 && tar -xzf dynamodb-local.tar.gz -C /opt/dynamodb-local \
 && rm dynamodb-local.tar.gz \
 # The agent user, apart from the worker. node joins its group, so files
 # in the work folder are both of theirs; agent never joins node's.
 # The browser user is separate from both: QA runs start Playwright MCP as
 # `browser` with a sanitized env so `agent` never reads qa-secrets.env and
 # the browser never sees node's credentials or /work.
 && groupadd --gid 1001 agent \
 && useradd --uid 1001 --gid agent --create-home --home-dir /home/agent --shell /bin/bash agent \
 && usermod -aG agent node \
 && groupadd --gid 1002 browser \
 && useradd --uid 1002 --gid browser --create-home --home-dir /home/browser --shell /bin/bash browser \
 && usermod -aG browser node \
 # The worker starts agents as `agent` and the QA browser as `browser`,
 # keeping the sanitized environment it built for each; the agent installs
 # system packages through Kado's apt-get, which takes package names only,
 # and nothing else as root. `browser` gets no sudo permissions at all.
 # apt keeps the egress proxy settings, the only way out once the proxy
 # enforces; apt still checks every package's signature.
 && printf '%s\n' \
      'node ALL=(agent) NOPASSWD:SETENV: ALL' \
      'node ALL=(browser) NOPASSWD:SETENV: ALL' \
      'node ALL=(root) NOPASSWD: /usr/local/sbin/kado-own, /usr/local/sbin/kado-claude-seal' \
      'Defaults:agent env_keep += "http_proxy https_proxy HTTP_PROXY HTTPS_PROXY no_proxy NO_PROXY"' \
      'agent ALL=(root) NOPASSWD: /usr/local/sbin/apt-get, /usr/local/sbin/apt' \
      > /etc/sudoers.d/kado \
 && chmod 0440 /etc/sudoers.d/kado \
 && visudo -cf /etc/sudoers.d/kado \
 && agent_pkgs="@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
 && agents=$(printf '%s' "$AGENTS" | tr -d ' \t') \
 && if [ -z "$(printf %s "$agents" | tr -d ,)" ]; then echo "AGENTS is empty (use claude, codex, opencode or all)" >&2; exit 1; fi \
 && agents=",$agents," \
 # No globbing, so a value like `*` reaches the unknown-agent error.
 && set -f \
 && for a in $(echo "$agents" | tr ',' ' '); do \
      case "$a" in \
        claude|codex|opencode|all) ;; \
        *) echo "unknown agent '$a' in AGENTS (use claude, codex, opencode or all)" >&2; exit 1;; \
      esac; \
    done \
 && case "$agents" in *,all,*) agents=",claude,codex,opencode,";; esac \
 && for a in $(echo "$agents" | tr ',' ' '); do \
      case "$a" in \
        claude) agent_pkgs="$agent_pkgs @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}";; \
        codex) agent_pkgs="$agent_pkgs @openai/codex@${CODEX_VERSION}";; \
        opencode) agent_pkgs="$agent_pkgs opencode-ai@${OPENCODE_VERSION}";; \
        *) echo "unknown agent '$a' in AGENTS (use claude, codex, opencode or all)" >&2; exit 1;; \
      esac; \
    done \
 && set +f \
 && npm install -g --no-fund --no-audit $agent_pkgs \
 && playwright_cli=$(node -p "require('path').join(require('path').dirname(require.resolve('playwright/package.json', { paths: ['/usr/local/lib/node_modules/@playwright/mcp'] })), 'cli.js')") \
 && node "$playwright_cli" install --with-deps chromium \
 && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
 && rm -rf /var/lib/apt/lists/* \
 && npm cache clean --force
# bunx is bun under another name; repository scripts call it (`bunx projen`).
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx
COPY --from=build --chown=node:node /app /app
# Found first on sudo's secure_path, so `sudo apt-get` is this one.
COPY --chmod=0755 infra/worker/kado-apt /usr/local/sbin/apt-get
COPY --chmod=0755 infra/worker/kado-apt /usr/local/sbin/apt
# The worker hands each checked-out worktree to the agent through this.
COPY --chmod=0755 infra/worker/kado-own /usr/local/sbin/kado-own
# Seals the Claude Code the worker installs at start as root's own.
COPY --chmod=0755 infra/worker/kado-claude-seal /usr/local/sbin/kado-claude-seal
# node's home (worker config, journal, the pool's state mount) is node's
# alone. The work folder and the agent's home are shared with the agent's
# group, setgid so new files stay in it. The pool's tool cache mounts
# under /opt/kado. It used to mount at /mnt/kado-state/tools, and installs
# made then (pip and pipx scripts, venvs, npm global bins) name that path
# in their shebangs and links, so the old path leads to the new one.
RUN chmod 0700 /home/node \
 && install -d -o node -g agent -m 2770 /work \
 && install -d -o agent -g agent -m 2770 /home/agent /home/agent/.claude /home/agent/.codex \
 && install -d -o browser -g browser -m 2770 /home/browser \
 && install -d -o node -g browser -m 2750 /var/tmp/kado-qa-secrets \
 && install -d -o node -g browser -m 2755 /var/tmp/kado-qa \
 && install -d -m 0755 /opt/kado /mnt/kado-state \
 && ln -s /opt/kado/tools /mnt/kado-state/tools
# pnpm through corepack, so each repository gets the version its
# packageManager field pins. The versions the served repositories use today
# are fetched now; any other is fetched on first use.
ARG PNPM_VERSIONS="12.14.0 12.13.0"
RUN corepack enable pnpm

# The pnpm versions are fetched for the agent, who runs them.
USER agent
RUN for v in ${PNPM_VERSIONS}; do HOME=/home/agent COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@$v --version || exit 1; done

# The agent's home as the image leaves it, which the worker copies back
# before every run (resetAgentHome), so nothing a run plants there
# (Claude Code settings, CLAUDE.md, .bashrc, .npmrc, .gitconfig) reaches
# a later one. Root's, readable by all, changed by no one; the group bits
# are kept so the copies stay writable to the worker's group, which puts
# a resumed run's session back.
USER root
RUN cp -a /home/agent /usr/local/share/kado-agent-home \
 && chown -R root:root /usr/local/share/kado-agent-home \
 && chmod -R a+rX,o-w /usr/local/share/kado-agent-home

USER node
# QA runs start the image's Playwright MCP server rather than fetching one.
# Fargate gives Chromium no user namespaces for its sandbox; the container
# and its task role are the boundary.
ENV HOME=/home/node \
    KADO_HOME=/home/node/.kado \
    KADO_WORK_DIR=/work \
    KADO_AGENT_USER=agent \
    KADO_AGENT_HOME=/home/agent \
    KADO_AGENT_SKELETON=/usr/local/share/kado-agent-home \
    KADO_BROWSER_USER=browser \
    KADO_BROWSER_HOME=/home/browser \
    KADO_BROWSER_SECRETS_DIR=/var/tmp/kado-qa-secrets \
    KADO_BROWSER_OUTPUT_DIR=/var/tmp/kado-qa \
    CLAUDE_CONFIG_DIR=/home/agent/.claude \
    CODEX_HOME=/home/agent/.codex \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    MISE_YES=1 \
    KADO_DYNAMODB_LOCAL_JAR=/opt/dynamodb-local/DynamoDBLocal.jar \
    KADO_CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION} \
    KADO_PLAYWRIGHT_MCP=playwright-mcp \
    PLAYWRIGHT_MCP_NO_SANDBOX=true
WORKDIR /home/node
ENTRYPOINT ["bun", "/app/packages/cli/lib/main.js", "worker", "start", "--cloud"]
