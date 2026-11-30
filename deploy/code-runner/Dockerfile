# RT-1523 (ADR 0163): hub code runner. git + Node 22 (corepack pnpm) + ripgrep + mise.
# RT-1621 (ADR 0165): the toolchains of hub_code_projects are baked in with mise (go, dotnet 10, templ) and pnpm with
# corepack, so a job runs its install and tests without downloading a toolchain. Package caches live under /cache
# (lib.mjs jobEnv), shared by the code jobs of one boot. The server runs as root only to drop each job command to uid node.
# RT-1621 review: every toolchain and deploy tool is root-owned and read-only for uid node, so no job can swap a binary a
# later ship gate runs with a deploy token; a ship gate never uses /cache (its caches live under its own job dir).
FROM node:22-bookworm-slim
ARG GO_VERSION=1.25
ARG DOTNET_VERSION=10
ARG TEMPL_VERSION=latest
ENV MISE_DATA_DIR=/opt/mise MISE_GLOBAL_CONFIG_FILE=/opt/mise/config.toml MISE_CACHE_DIR=/cache/mise MISE_YES=1 \
    COREPACK_HOME=/cache/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl tar gzip xz-utils ripgrep make libicu72 jq openssl \
      python3 python3-venv build-essential pkg-config unzip zip rsync postgresql-client sqlite3 procps file patch diffutils \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g corepack@latest \
 && corepack enable \
 && curl -fsSL https://mise.run | MISE_INSTALL_PATH=/usr/local/bin/mise sh \
 && mise --version
# One layer per toolchain set, so a version bump rebuilds only this layer.
# The version checks run as root first: corepack downloads pnpm into /cache on first use. Then /opt/mise goes to root
# with no group/other write, and only /cache (the code jobs' package caches) to node. The runuser check proves uid node
# runs every tool and can write none of them.
RUN mise use -g go@${GO_VERSION} dotnet@${DOTNET_VERSION} aqua:a-h/templ@${TEMPL_VERSION} \
 && corepack prepare pnpm@latest --activate \
 && mkdir -p /cache /work \
 && export PATH=/opt/mise/shims:$PATH \
 && go version && dotnet --version && templ version && pnpm --version && rg --version | head -1 \
 && chown -R root:root /opt/mise && chmod -R go-w /opt/mise \
 && chown -R node:node /cache \
 && mkdir -p /tmp/node-home && chown node:node /tmp/node-home \
 && runuser -u node -- env HOME=/tmp/node-home PATH=/opt/mise/shims:$PATH sh -c 'go version && dotnet --version && templ version && pnpm --version && test ! -w /opt/mise && test ! -w /opt/mise/shims && test ! -w /opt/mise/installs && test ! -w /opt/mise/config.toml' \
 && rm -rf /tmp/node-home
# RT-1621 (ADR 0168): the deploy tools a ship job's repo gate calls (Workers: wrangler; Fly apps: flyctl --remote-only).
# Installed as root under /usr/local; the check proves uid node can run neither tool nor replace it.
RUN npm install -g wrangler@4 \
 && curl -fsSL https://fly.io/install.sh | FLYCTL_INSTALL=/usr/local sh \
 && wrangler --version && flyctl version \
 && runuser -u node -- sh -c 'test ! -w /usr/local/bin && test ! -w /usr/local/lib/node_modules && test ! -w "$(command -v wrangler)" && test ! -w "$(command -v flyctl)" && test ! -w "$(command -v pnpm)"'
# RT-1621/RT-1622: the shared blue-green deploy (scripts/bluegreen-deploy.mjs with its canary) a Fly project's ship gate
# calls as BLUEGREEN=/opt/rt-deploy/bluegreen-deploy.mjs. deploy.sh copies it into rt-deploy/ before the build; root-owned
# and read-only for uid node like the other deploy tools.
COPY rt-deploy/ /opt/rt-deploy/
RUN chown -R root:root /opt/rt-deploy && chmod -R a-w,a+rX /opt/rt-deploy \
 && jq --version && openssl version && python3 --version && gcc --version | head -1 && psql --version && unzip -v | head -1 \
 && runuser -u node -- sh -c 'test ! -w /opt/rt-deploy && test ! -w /opt/rt-deploy/bluegreen-deploy.mjs && node /opt/rt-deploy/bluegreen-deploy.mjs 2>&1 | grep -q usage'
WORKDIR /app
COPY lib.mjs server.mjs ship.mjs ./
ENV NODE_ENV=production WORK_ROOT=/work PORT=8080
EXPOSE 8080
CMD ["node", "server.mjs"]
