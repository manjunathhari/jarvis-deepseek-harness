# Alfred: Dan's developer colleague. DeepSeek Harness (pinned) in full-access mode with
# the jarvis-alfred-worker plugin, plus the tools to build and test Dan's repository
# (Node, Rust, Python, git). No keys ever enter this image or container: model calls,
# git and GitHub go through alfred-gate. See docs/alfred.md.

FROM node:24.22.3-bookworm-slim AS worker
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . ./
RUN mkdir -p /out && npm run typecheck && npm run build \
    && v="0.1.0-c$(find src cordis.patch.yml package.json -type f -print0 | sort -z | xargs -0 cat | sha256sum | cut -c1-12)" \
    && npm version --no-git-tag-version --allow-same-version "$v" >/dev/null \
    && npm pack --pack-destination /out

FROM rust:1.97-bookworm
ARG DSH_VERSION=0.2.2-rc.5
# The same Playwright as Dan's browser (server/browser/package-lock.json).
ARG PLAYWRIGHT_VERSION=1.66.0-alpha-2026-11-18
COPY --from=node:24.22.3-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:24.22.3-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && apt-get update && apt-get install -y --no-install-recommends \
       tini iptables ca-certificates git python3 python3-pip python3-venv ripgrep jq pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --ignore-scripts @deepseek-ai/dsh@${DSH_VERSION} pnpm@10.28.0 playwright@${PLAYWRIGHT_VERSION} \
    && PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers playwright install --with-deps chromium \
    && ln -s "$(find /opt/pw-browsers -path '*chrome-linux*/chrome' -type f | head -1)" /usr/local/bin/alfred-chromium \
    && rm -rf /var/lib/apt/lists/* /root/.cache \
    && npm cache clean --force \
    && useradd --create-home --uid 10003 alfred \
    && mkdir -p /work && chown alfred:alfred /work
# His code map (code-review-graph, MIT): every package pinned by hash, wheels only, no embedding
# extras (those would download models or call cloud APIs). The worker builds and updates the
# map; see src/codemap.ts.
COPY codemap-requirements.txt /opt/alfred/codemap-requirements.txt
RUN python3 -m venv /opt/codemap \
    && /opt/codemap/bin/pip install --no-cache-dir --disable-pip-version-check --require-hashes --only-binary=:all: -r /opt/alfred/codemap-requirements.txt \
    && /opt/codemap/bin/code-review-graph --version
# What Alfred runs: the tool behind a wait for the worker's write lock (see the script).
COPY code-review-graph.sh /usr/local/bin/code-review-graph
COPY --from=worker /out/jarvis-alfred-worker-*.tgz /opt/alfred/jarvis-alfred-worker.tgz
COPY profile/ /opt/alfred/profile/
# His playbooks, as DSH skills (the skill tool), and the screenshot helper.
COPY skills/ /opt/alfred/skills/
COPY alfred-screenshot.cjs /usr/local/bin/alfred-screenshot
COPY entrypoint.sh /usr/local/bin/alfred-entrypoint
COPY start.sh /usr/local/bin/alfred-start
RUN chmod +x /usr/local/bin/alfred-entrypoint /usr/local/bin/alfred-start /usr/local/bin/alfred-screenshot /usr/local/bin/code-review-graph
ENV DSH_HOME=/work/dsh \
    ALFRED_WORK=/work \
    DSH_PERMISSION_MODE=danger-full-access \
    ALFRED_LLM_PLACEHOLDER=via-alfred-gate \
    CARGO_HOME=/work/home/.cargo-cache \
    npm_config_cache=/work/cache/npm \
    E2E_WORKER_PORT=8810 \
    E2E_ALFRED_DSH_PORT=3091 \
    E2E_DSH=/usr/local/bin/dsh \
    E2E_LOCK=/work/cache/e2e.lock \
    BROWSER_E2E=0 \
    MEMORY_E2E=0 \
    PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    BROWSER_EXECUTABLE=/usr/local/bin/alfred-chromium \
    DSH_BUNDLED_SKILL_DIR=/opt/alfred/skills \
    NODE_ENV=development
VOLUME ["/work"]
EXPOSE 8800
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s CMD node -e "fetch('http://127.0.0.1:8800/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Starts as root only to set the firewall, then drops to the alfred user with no capabilities.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/alfred-entrypoint"]
