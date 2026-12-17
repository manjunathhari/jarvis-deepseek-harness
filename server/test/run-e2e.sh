#!/usr/bin/env bash
# End-to-end spike check: mock model -> DSH (pinned) + relay plugin -> Rust gate -> fake PC.
# Needs Node 24.22.3+, Rust, and network access to npm. Used locally and in CI.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
# Inside Alfred's own box (where his worker and DSH already use 8800 and 3081) the image sets
# E2E_WORKER_PORT / E2E_ALFRED_DSH_PORT, E2E_DSH (the installed dsh) and E2E_LOCK (one suite at a time).
if [ -n "${E2E_LOCK:-}" ]; then exec 9>"$E2E_LOCK"; flock 9; fi
# npm ci, unless node_modules already matches the lockfile (Alfred's warm setup marks it).
npm_ci() {
  if [ -f node_modules/.lock-sha256 ] && [ "$(cat node_modules/.lock-sha256)" = "$(sha256sum package-lock.json | cut -d' ' -f1)" ]; then return 0; fi
  npm ci --ignore-scripts "$@"
}
DSH_VERSION="${DSH_VERSION:-0.2.2-rc.5}"
cleanup() { kill $(jobs -p) 2>/dev/null || true; [ -n "${KEEP_LOGS:-}" ] && cp "$WORK"/*.log "$KEEP_LOGS"/ 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

(cd "$ROOT/server/relay" && npm_ci && npm run typecheck && npm run build && npm pack --pack-destination "$WORK" >/dev/null)
(cd "$ROOT/server/gate" && cargo build --release --locked)
# The work map program (docs/work-map.md), which the relay runs for the map_* tools.
(cd "$ROOT/server/workmap" && cargo build --release --locked)
# The working rules as the server runs them (compose's default).
export JARVIS_HOWTOWORK=R1,R3,R13
# Files from the message box (docs/uploads.md): the mock brain counts as one that sees pictures.
export JARVIS_VISION_MODELS=mock/mock-george
export JARVIS_WORKMAP_BIN="$ROOT/server/workmap/target/release/jarvis-workmap" JARVIS_WORK_MAP_SCHEDULE=off
# dsh installs plugins with pnpm, which must be on PATH.
if [ -z "${E2E_DSH:-}" ]; then
  (cd "$WORK" && npm init -y >/dev/null && npm install --ignore-scripts "@deepseek-ai/dsh@$DSH_VERSION" pnpm@10.28.0 >/dev/null)
fi
export PATH="$WORK/node_modules/.bin:$PATH"

# Dan's browser: the pinned Playwright MCP server with Chromium, and a pretend site
# served as http://site.test/ (BROWSER_E2E=0 skips it; BROWSER_EXECUTABLE reuses a local Chromium).
if [ "${BROWSER_E2E:-1}" = 1 ]; then
  mkdir -p "$WORK/browser" && cp "$ROOT"/server/browser/package*.json "$WORK/browser/"
  (cd "$WORK/browser" && npm ci --ignore-scripts >/dev/null)
  if [ -z "${BROWSER_EXECUTABLE:-}" ]; then node "$WORK/browser/node_modules/playwright/cli.js" install --with-deps chromium >/dev/null; fi
  node "$ROOT/server/test/browse-site.mjs" &
  # Chromium settings go in the config: the --browser flag would replace its launch options.
  echo '{"browser":{"browserName":"chromium","launchOptions":{"args":["--host-resolver-rules=MAP site.test 127.0.0.1:8932"]}}}' > "$WORK/browser/config.json"
  node "$WORK/browser/node_modules/@playwright/mcp/cli.js" --config "$WORK/browser/config.json" \
    --headless --isolated --no-sandbox --host 127.0.0.1 --port 8931 --viewport-size 1280x800 \
    --block-service-workers --no-webmcp --codegen none --output-dir "$WORK/browser/out" \
    ${BROWSER_EXECUTABLE:+--executable-path "$BROWSER_EXECUTABLE"} > "$WORK/browser.log" 2>&1 &
  export JARVIS_BROWSER_URL=http://127.0.0.1:8931/mcp JARVIS_SEARCH_URL='http://site.test/search?q=%s' EXPECT_BROWSER=1
  export LOOKOUT_SEARXNG_URL=http://127.0.0.1:8932/searx
fi

# Dan's long-term memory: the pinned MemPalace, on loopback with a token as on the server
# (MEMORY_E2E=0 skips it; MEMPALACE reuses an installed `mempalace` command).
if [ "${MEMORY_E2E:-1}" = 1 ]; then
  if [ -z "${MEMPALACE:-}" ]; then
    python3 -m venv "$WORK/mempalace" && "$WORK/mempalace/bin/pip" install -q mempalace==3.12.0 "tokenizers<1"
    MEMPALACE="$WORK/mempalace/bin/mempalace"
  fi
  mkdir -p "$WORK/memhome"
  HOME="$WORK/memhome" MEMPALACE_MCP_HTTP_TOKEN=memory-secret-0123456789 MEMPALACE_EMBEDDING_MODEL=minilm \
    "$MEMPALACE" serve --host 127.0.0.1 --port 8765 --backend sqlite_exact > "$WORK/memory.log" 2>&1 &
  for _ in $(seq 1 30); do curl -sf http://127.0.0.1:8765/healthz >/dev/null && break; sleep 1; done
  export JARVIS_MEMORY_URL=http://127.0.0.1:8765/mcp JARVIS_MEMORY_TOKEN=memory-secret-0123456789 EXPECT_MEMORY=1
fi

# The Morning Room's data service on its fixtures (no network), with a token and a pretend
# YouTube key that must never show up in a frame or a log (MORNING_E2E=0 skips it).
if [ "${MORNING_E2E:-1}" = 1 ]; then
  (cd "$ROOT/server/morning" && cargo build --release --locked -p jarvis-morning)
  export MORNING_TEST_YOUTUBE_KEY="yt-e2e-key-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  mkdir -p "$WORK/morning"
  JARVIS_MORNING_TOKEN=morning-secret-0123456789 YOUTUBE_API_KEY="$MORNING_TEST_YOUTUBE_KEY" MORNING_HOST=127.0.0.1 MORNING_PORT=8796 \
    MORNING_DATA="$WORK/morning" MORNING_FIXTURES="$ROOT/server/morning/fixtures" \
    "$ROOT/server/morning/target/release/jarvis-morning" > "$WORK/morning.log" 2>&1 &
  for _ in $(seq 1 30); do curl -sf http://127.0.0.1:8796/health | grep -q '"top":true' && break; sleep 0.5; done
  curl -sf http://127.0.0.1:8796/health || { cat "$WORK/morning.log"; exit 1; }
  echo
  export JARVIS_MORNING_URL=http://127.0.0.1:8796 JARVIS_MORNING_TOKEN=morning-secret-0123456789 EXPECT_MORNING=1
fi

export DSH_HOME="$WORK/home" MOCK_LLM_KEY=x
DSH="${E2E_DSH:-$WORK/node_modules/.bin/dsh}"
"$DSH" plugin --profile jarvis add "$WORK"/jarvis-dsh-relay-*.tgz >/dev/null
node -e '
  const f = process.argv[1]; const fs = require("fs"); const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.dsh.profile.bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay"];
  fs.writeFileSync(f, JSON.stringify(p, null, 2));' "$DSH_HOME/profiles/jarvis/package.json"
cp "$ROOT/server/profile/cordis.patch.yml" "$DSH_HOME/profiles/jarvis/"
# Scholar helpers' playbooks (docs/scholar.md): the same pinned commit as the image, Markdown/JSON only
# (SCHOLAR_E2E=0 skips it).
if [ "${SCHOLAR_E2E:-1}" = 1 ]; then
  ARS_COMMIT="$(sed -n 's/^ARG ARS_COMMIT=//p' "$ROOT/server/Dockerfile")"
  mkdir -p "$WORK/ars-src" "$WORK/ars"
  (cd "$WORK/ars-src" && git init -q . && git fetch -q --depth 1 https://github.com/TY-Cheng/dsh-academic-research-skills.git "$ARS_COMMIT" \
    && git checkout -q FETCH_HEAD && test "$(git rev-parse HEAD)" = "$ARS_COMMIT" \
    && find skills shared agents -type f \( -name '*.md' -o -name '*.json' -o -name '*.yaml' -o -name '*.yml' -o -name '*.tex' -o -name '*.txt' \) -exec cp --parents {} "$WORK/ars/" \; \
    && echo "$ARS_COMMIT" > "$WORK/ars/COMMIT")
  export JARVIS_ARS_DIR="$WORK/ars" EXPECT_SCHOLAR=1
else
  export JARVIS_SCHOLAR=0
fi

# Archify (docs/archify.md), the same pinned package as the image (ARCHIFY_E2E=0 skips it).
# Needs Chromium: ARCHIFY_CHROME, or BROWSER_EXECUTABLE, or the Playwright one installed above.
if [ "${ARCHIFY_E2E:-1}" = 1 ]; then
  (cd "$WORK" && npm pack --silent @tt-a1i/archify-dsh@1.2.0 >/dev/null \
    && echo "6dbe684f5723d7ea07b1d66a0d3b1d4f810f4c58b889d3f2db1ea41d1f4d342a  tt-a1i-archify-dsh-1.2.0.tgz" | sha256sum -c - >/dev/null)
  "$DSH" plugin --profile jarvis add "$WORK/tt-a1i-archify-dsh-1.2.0.tgz" >/dev/null
  node -e '
    const f = process.argv[1]; const fs = require("fs"); const p = JSON.parse(fs.readFileSync(f, "utf8"));
    p.dsh.profile.bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay", "@tt-a1i/archify-dsh"];
    fs.writeFileSync(f, JSON.stringify(p, null, 2));' "$DSH_HOME/profiles/jarvis/package.json"
  ARCHIFY_CHROME="${ARCHIFY_CHROME:-${BROWSER_EXECUTABLE:-$(find "$HOME/.cache/ms-playwright" /opt/pw-browsers -path '*chrome-linux*/chrome' -type f 2>/dev/null | head -1 || true)}}"
  # Same as the image: CI runners (Ubuntu 24.04) block the Chrome sandbox's user namespaces.
  export ARCHIFY_CHROME ARCHIFY_CHROME_NO_SANDBOX=1 ARCHIFY_UPDATE_CHECK_DISABLED=1 EXPECT_ARCHIFY=1
fi

# Dan's video tools (docs/video-tools.md): the same pinned plugin as the image, probing a clip made
# here with ffmpeg (VIDEO_E2E=0 skips it; skipped without ffmpeg). No network: a local file.
if [ "${VIDEO_E2E:-1}" = 1 ] && command -v ffmpeg >/dev/null; then
  (cd "$WORK" && npm pack --silent dsh-video-storyboard@0.8.5 >/dev/null \
    && echo "a2b9d876dc45f4df7440ee0f60814142e8d863b8915aec8c72d9a3508a64257a  dsh-video-storyboard-0.8.5.tgz" | sha256sum -c - >/dev/null)
  "$DSH" plugin --profile jarvis add "$WORK/dsh-video-storyboard-0.8.5.tgz" >/dev/null
  node -e '
    const f = process.argv[1]; const fs = require("fs"); const p = JSON.parse(fs.readFileSync(f, "utf8"));
    p.dsh.profile.bundles = [...p.dsh.profile.bundles.filter(b => b !== "dsh-video-storyboard"), "dsh-video-storyboard"];
    fs.writeFileSync(f, JSON.stringify(p, null, 2));' "$DSH_HOME/profiles/jarvis/package.json"
  ffmpeg -loglevel error -y -f lavfi -i testsrc2=duration=12:size=640x360:rate=25 \
    -f lavfi -i sine=frequency=440:duration=12 -shortest -c:v libx264 -pix_fmt yuv420p "$WORK/clip.mp4"
  export VIDEO_TEST_CLIP="$WORK/clip.mp4" DSH_VIDEO_MEDIA_DIR="$WORK/video-media" EXPECT_VIDEO=1
elif [ "${VIDEO_E2E:-1}" = 1 ]; then
  echo "SKIP video tools: no ffmpeg on this machine"
fi

# Dan's document library (docs/documents.md): two files to index, and one outside it that must stay out.
mkdir -p "$DSH_HOME/jarvis-documents/library/Bills"
echo "BESCOM electricity bill, March 2026: Rs 1,240" > "$DSH_HOME/jarvis-documents/library/Bills/electricity-march.txt"
echo "Water bill paid" > "$DSH_HOME/jarvis-documents/library/Bills/water.txt"

node "$ROOT/server/test/mock-llm.mjs" &
JARVIS_RELAY_PORT=8791 JARVIS_DEVICE_TOKENS="gate:upstream-secret-0123456789abcdef" JARVIS_MODEL_CHOICES="mock-george,mock-fast" \
  JARVIS_TURN_STALE_MS=4000 JARVIS_TURN_GRACE_MS=3000 JARVIS_STEER_QUIET_MS=2000 JARVIS_APPROVAL_TIMEOUT_MS=8000 \
  "$DSH" --profile jarvis --patch "$ROOT/server/test/mock-llm.patch.yml" --no-open --port 3080 > "$WORK/dsh.log" 2>&1 &
# The browser checks add turns; the real limit (30 a minute) is unit-tested in the gate.
JARVIS_SAYS_PER_MINUTE=120 JARVIS_DEVICE_TOKENS="testpc:test-token-0123456789abcdefghij,phone-test:phone-token-0123456789abcdefgh" JARVIS_UPSTREAM_TOKEN=upstream-secret-0123456789abcdef \
  "$ROOT/server/gate/target/release/jarvis-gate" > "$WORK/gate.log" 2>&1 &

for _ in $(seq 1 60); do
  curl -sf http://127.0.0.1:8791/health >/dev/null && break
  sleep 2
done
curl -sf http://127.0.0.1:8791/health >/dev/null || { cat "$WORK/dsh.log"; exit 1; }

# The fake PC uses `ws` from the relay's dependencies.
ln -sfn ../relay/node_modules "$ROOT/server/test/node_modules"
EXPECT_GATE=1 JARVIS_TOKEN=test-token-0123456789abcdefghij JARVIS_PHONE_TOKEN=phone-token-0123456789abcdefgh node "$ROOT/server/test/fake-pc.mjs"

# Sightglass, the board (docs/sightglass.md): the real admin web server serves the page and takes
# the page's POSTs (a prefix route); open, state, a second device refused, close with a summary.
SG=http://127.0.0.1:3080/jarvis-sightglass
SG_COOKIE="$(curl -sf -D - -o /dev/null "$SG/" | tr -d '\r' | sed -n 's/^set-cookie: \(sg_page=[0-9a-f]*\).*/\1/Ip')"
SG_ID="$(curl -sf -X POST -H 'content-type: application/json' -H "cookie: $SG_COOKIE" -d '{}' "$SG/session" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).session.id')"
SG_OTHER="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H "cookie: sg_page=$(printf 'b%.0s' $(seq 32))" -d '{}' "$SG/session")"
SG_MINE="$(curl -sf -H "cookie: $SG_COOKIE" "$SG/state.json" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).session.mine')"
SG_CLOSE="$(curl -sf -X POST -H 'content-type: application/json' -H "cookie: $SG_COOKIE" -d '{"reason":"user"}' "$SG/session/$SG_ID/close" | node -p 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); r.reason + " " + require("fs").existsSync(r.serverPath)')"
if [[ "$SG_ID" == sg_* ]] && [ "$SG_OTHER" = 409 ] && [ "$SG_MINE" = true ] && [ "$SG_CLOSE" = "user true" ]; then
  echo "PASS sightglass: the board opens from the page, refuses a second device, and closes with a summary"
else
  echo "FAIL sightglass: id=$SG_ID second=$SG_OTHER mine=$SG_MINE close=$SG_CLOSE"; grep -i sightglass "$WORK/dsh.log" | tail -5; exit 1
fi

# The YouTube key stays inside the Morning Room service: never in the brain's, the gate's or its own log.
if [ "${MORNING_E2E:-1}" = 1 ]; then
  if grep -l "$MORNING_TEST_YOUTUBE_KEY" "$WORK"/*.log; then
    echo "FAIL the YouTube key appears in a log"; exit 1
  fi
  grep -q '^fetch {' "$WORK/morning.log" || { echo "FAIL the Morning Room keeps a fetch log"; exit 1; }
  echo "PASS the YouTube key appears in no log; the Morning Room logs its fetches"
fi

# The orb's conversations are filed under their own "Dan" workspace in the admin screen.
if grep -q "orb sessions file under workspace 'Dan'" "$WORK/dsh.log" && node -e '
  const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const ws = Object.values(d.tables.workspaces).find(w => w.title === "Dan");
  if (!ws || !ws.sessionIds.some(id => id.startsWith("jarvis-main"))) process.exit(1);' "$DSH_HOME/storages/workspace.json"; then
  echo "PASS orb conversations are filed under the Dan workspace"
else
  echo "FAIL orb conversations are filed under the Dan workspace"
  cat "$DSH_HOME/storages/workspace.json" 2>/dev/null; grep -i workspace "$WORK/dsh.log" | tail -5; exit 1
fi

# Lookout is the bundle's second row; it says it is ready (naming backends, never keys).
# With the browser row off there is no pretend SearXNG, so only "ready" is checked.
if grep -q "jarvis-lookout: ready (search: $([ "${BROWSER_E2E:-1}" = 1 ] && echo searxng)" "$WORK/dsh.log"; then
  echo "PASS lookout row loaded from the relay bundle"
else
  echo "FAIL lookout row loaded from the relay bundle"; grep -i lookout "$WORK/dsh.log" | tail -5; exit 1
fi

# Dan's summariser is mounted in his own agent and hears his steps (dan-compaction.ts).
if grep -q "jarvis-relay: dan compaction on" "$WORK/dsh.log" \
  && grep -q "jarvis-relay: dan compaction: checking Dan's conversation" "$WORK/dsh.log" \
  && ! grep -q "dan compaction SKIPPED" "$WORK/dsh.log"; then
  echo "PASS dan compaction mounted on Dan's agent and checking his steps"
else
  echo "FAIL dan compaction mounted on Dan's agent and checking his steps"; grep -i "compaction" "$WORK/dsh.log" | tail -5; exit 1
fi
