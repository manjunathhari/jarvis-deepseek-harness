# Jarvis brain: DeepSeek Harness (pinned) + jarvis-dsh-relay plugin + jarvis-gate.
# Runs inside the Tailscale container's network (see compose.yaml).

FROM rust:1.97-bookworm AS gate
WORKDIR /src
COPY gate/Cargo.toml gate/Cargo.lock ./
COPY gate/src ./src
RUN cargo build --release --locked

# Dan's work map program (docs/work-map.md): pure Rust, JSON in and out, run by the relay.
FROM rust:1.97-bookworm AS workmap
WORKDIR /src
COPY workmap/Cargo.toml workmap/Cargo.lock ./
COPY workmap/src ./src
RUN cargo build --release --locked \
    && echo '{"cmd":"show","files":{}}' | ./target/release/jarvis-workmap json | grep -q '"ok":true'

FROM node:24.22.3-bookworm-slim AS relay
WORKDIR /src
COPY relay/package.json relay/package-lock.json ./
RUN npm ci --ignore-scripts
COPY relay/ ./
# Stamp the version with a hash of the relay's contents: DSH installs plugins with
# pnpm, which keeps an already-installed name@version as it is, so a relay rebuilt
# under the same version number never reached the server.
RUN mkdir -p /out && npm run typecheck && npm run build \
    && v="0.1.0-c$(find src cordis.patch.yml package.json -type f -print0 | sort -z | xargs -0 cat | sha256sum | cut -c1-12)" \
    && npm version --no-git-tag-version --allow-same-version "$v" >/dev/null \
    && npm pack --pack-destination /out

# Archify (diagram skill for Dan, docs/archify.md): the exact npm package, checked against
# the checksum the author publishes for 1.2.0 (built for DSH 0.2.2-rc.5). A new version
# means a new review, a new checksum here, and a new version in entrypoint.sh.
FROM node:24.22.3-bookworm-slim AS archify
ARG ARCHIFY_DSH_VERSION=1.2.0
ARG ARCHIFY_DSH_SHA256=6dbe684f5723d7ea07b1d66a0d3b1d4f810f4c58b889d3f2db1ea41d1f4d342a
WORKDIR /out
RUN npm pack --silent "@tt-a1i/archify-dsh@${ARCHIFY_DSH_VERSION}" \
    && mv "tt-a1i-archify-dsh-${ARCHIFY_DSH_VERSION}.tgz" archify-dsh.tgz \
    && echo "${ARCHIFY_DSH_SHA256}  archify-dsh.tgz" | sha256sum -c -

# Dan's video tools (video_probe, video_storyboard, ...; docs/video-tools.md): the third-party
# dsh-video-storyboard plugin, the exact npm package checked against its published checksum.
# A new version means a new review, a new checksum here, and a new version in entrypoint.sh.
FROM node:24.22.3-bookworm-slim AS video
ARG VIDEO_PLUGIN_VERSION=0.8.5
ARG VIDEO_PLUGIN_SHA256=a2b9d876dc45f4df7440ee0f60814142e8d863b8915aec8c72d9a3508a64257a
WORKDIR /out
RUN npm pack --silent "dsh-video-storyboard@${VIDEO_PLUGIN_VERSION}" \
    && mv "dsh-video-storyboard-${VIDEO_PLUGIN_VERSION}.tgz" video-storyboard.tgz \
    && echo "${VIDEO_PLUGIN_SHA256}  video-storyboard.tgz" | sha256sum -c -

# Academic research playbooks for Dan's scholar helpers (docs/scholar.md): TY-Cheng's DSH port
# of Academic Research Skills (CC BY-NC 4.0: personal, non-commercial use), fetched at one exact
# commit (git checks the content against the commit id). Only the Markdown/JSON playbooks are
# kept, none of its scripts; the relay reads them, DSH never loads the package. A new commit
# means a new review and a new ARS_COMMIT here.
FROM node:24.22.3-bookworm-slim AS ars
ARG ARS_REPO=https://github.com/TY-Cheng/dsh-academic-research-skills.git
ARG ARS_COMMIT=5f5e5b71f43e995237b3d751960148f66407eb42
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q . && git fetch -q --depth 1 "$ARS_REPO" "$ARS_COMMIT" && git checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$ARS_COMMIT" \
    && mkdir -p /out/ars \
    && find skills shared agents -type f \( -name '*.md' -o -name '*.json' -o -name '*.yaml' -o -name '*.yml' -o -name '*.tex' -o -name '*.txt' \) \
         -exec cp --parents {} /out/ars/ \; \
    && cp MODE_REGISTRY.md LICENSE NOTICE.md THIRD_PARTY.md manifest.json /out/ars/ \
    && echo "$ARS_COMMIT" > /out/ars/COMMIT \
    && test -f /out/ars/skills/deep-research/SKILL.md \
    && ! find /out/ars -type f \( -name '*.py' -o -name '*.js' -o -name '*.sh' -o -name '*.mjs' \) | grep -q .

FROM node:24.22.3-bookworm-slim
# The DSH patch below: DSH sets its admin cookie SameSite=Strict, so opening the
# admin link from another site (chat, the orb) arrives without the cookie and shows
# "authentication required". Lax still blocks cross-site POSTs. Fails if not found.
ARG DSH_VERSION=0.2.2-rc.5
# chromium + fonts: Archify's last check opens each diagram in a real browser before Dan shows it.
# ffmpeg + python3: Dan's video tools (video_probe, video_storyboard) cut frames with ffmpeg and
# fetch online videos with yt-dlp, installed below from pinned hashes (docs/video-tools.md).
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates git chromium fonts-dejavu-core \
        ffmpeg python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --ignore-scripts @deepseek-ai/dsh@${DSH_VERSION} pnpm@10.28.0 \
    && npm cache clean --force \
    && files="$(grep -rl --include=index.js 'HttpOnly; SameSite=Strict' /usr/local/lib/node_modules/@deepseek-ai/dsh)" \
    && test -n "$files" \
    && sed -i 's/HttpOnly; SameSite=Strict/HttpOnly; SameSite=Lax/' $files \
    && ! grep -rq --include=index.js 'HttpOnly; SameSite=Strict' /usr/local/lib/node_modules/@deepseek-ai/dsh
# yt-dlp in its own venv, every package checked against its hash; a new version means a new
# requirements.txt (the command is at its top). The wrapper adds Node as YouTube's JS runtime.
COPY yt-dlp/requirements.txt /opt/yt-dlp/requirements.txt
RUN python3 -m venv /opt/yt-dlp/venv \
    && /opt/yt-dlp/venv/bin/pip install --no-cache-dir --disable-pip-version-check --require-hashes --only-binary :all: \
        -r /opt/yt-dlp/requirements.txt
COPY yt-dlp/yt-dlp.sh /usr/local/bin/yt-dlp
RUN /usr/local/bin/yt-dlp --version && ffmpeg -hide_banner -version | head -1 && ffprobe -hide_banner -version | head -1
COPY --from=gate /src/target/release/jarvis-gate /usr/local/bin/jarvis-gate
COPY --from=workmap /src/target/release/jarvis-workmap /usr/local/bin/jarvis-workmap
COPY --from=relay /out/jarvis-dsh-relay-*.tgz /opt/jarvis/jarvis-dsh-relay.tgz
COPY --from=archify /out/archify-dsh.tgz /opt/jarvis/archify-dsh.tgz
COPY --from=video /out/video-storyboard.tgz /opt/jarvis/video-storyboard.tgz
COPY --from=ars /out/ars/ /opt/jarvis/ars/
COPY profile/ /opt/jarvis/profile/
COPY entrypoint.sh /usr/local/bin/jarvis-entrypoint
RUN chmod +x /usr/local/bin/jarvis-entrypoint \
    && useradd --create-home --uid 10001 jarvis \
    && mkdir -p /data && chown jarvis:jarvis /data
USER jarvis
ENV DSH_HOME=/data/dsh \
    JARVIS_WORKSPACE=/data/workspace \
    NODE_ENV=production \
    ARCHIFY_UPDATE_CHECK_DISABLED=1 \
    ARCHIFY_CHROME=/usr/bin/chromium \
    ARCHIFY_CHROME_NO_SANDBOX=1 \
    DSH_YTDLP_PATH=/usr/local/bin/yt-dlp \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    DSH_VIDEO_MEDIA_DIR=/tmp/dsh-video-storyboard/media \
    DSH_VIDEO_MEDIA_MAX_MB=1024 \
    OLLAMA_API_KEY=ollama
# No Chromium sandbox: Docker and Ubuntu 24.04 block the user namespaces it needs. It
# only ever opens the page Archify just wrote from Dan's diagram, offline.
# The deployment file as built, for Sightglass's "resources" (the limits each service declares),
# and the commit the image came from (set by CI) for "changes". Last, so they bust no cache.
COPY compose.yaml /opt/jarvis/compose.yaml
ARG JARVIS_COMMIT=
ENV JARVIS_COMMIT=${JARVIS_COMMIT}
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:8790/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/jarvis-entrypoint"]
