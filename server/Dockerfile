# Jarvis brain: DeepSeek Harness (pinned) + jarvis-dsh-relay plugin + jarvis-gate.
# Runs inside the Tailscale container's network (see compose.yaml).

FROM rust:1.97-bookworm AS gate
WORKDIR /src
COPY gate/Cargo.toml gate/Cargo.lock ./
COPY gate/src ./src
RUN cargo build --release --locked

FROM node:24.22.3-bookworm-slim AS relay
WORKDIR /src
COPY relay/package.json relay/package-lock.json ./
RUN npm ci --ignore-scripts
COPY relay/ ./
RUN mkdir -p /out && npm run typecheck && npm run build && npm pack --pack-destination /out

FROM node:24.22.3-bookworm-slim
ARG DSH_VERSION=0.2.2-rc.5
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --ignore-scripts @deepseek-ai/dsh@${DSH_VERSION} pnpm@10.28.0 \
    && npm cache clean --force
COPY --from=gate /src/target/release/jarvis-gate /usr/local/bin/jarvis-gate
COPY --from=relay /out/jarvis-dsh-relay-*.tgz /opt/jarvis/jarvis-dsh-relay.tgz
COPY profile/ /opt/jarvis/profile/
COPY entrypoint.sh /usr/local/bin/jarvis-entrypoint
RUN chmod +x /usr/local/bin/jarvis-entrypoint \
    && useradd --create-home --uid 10001 jarvis \
    && mkdir -p /data && chown jarvis:jarvis /data
USER jarvis
ENV DSH_HOME=/data/dsh \
    JARVIS_WORKSPACE=/data/workspace \
    NODE_ENV=production
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:8790/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/jarvis-entrypoint"]
