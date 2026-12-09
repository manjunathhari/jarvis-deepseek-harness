#!/usr/bin/env bash
# End-to-end check of Developer Alfred: mock model -> Dan's DSH (pinned) + relay -> jarvis-gate
# -> a pretend PC; Alfred's own DSH (full-access mode) + worker; alfred-gate with a local
# bare repo as "GitHub" and a fake GitHub API. Needs Node 24.22.3+, Rust, git and npm access.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
DSH_VERSION="${DSH_VERSION:-0.2.2-rc.5}"
cleanup() {
  local code=$?
  kill $(jobs -p) 2>/dev/null || true
  wait 2>/dev/null || true
  [ -z "${KEEP_LOGS:-}" ] || cp "$WORK"/*.log "$KEEP_LOGS"/ 2>/dev/null || true
  rm -rf "$WORK" 2>/dev/null || { sleep 1; rm -rf "$WORK" 2>/dev/null || true; }
  exit $code
}
trap cleanup EXIT
# Inside Alfred's own box (where his worker and DSH already use 8800 and 3081) the image sets
# E2E_WORKER_PORT / E2E_ALFRED_DSH_PORT, E2E_DSH (the installed dsh) and E2E_LOCK (one suite at a time).
W_PORT="${E2E_WORKER_PORT:-8800}"
A_DSH_PORT="${E2E_ALFRED_DSH_PORT:-3081}"
if [ -n "${E2E_LOCK:-}" ]; then exec 9>"$E2E_LOCK"; flock 9; fi
# npm ci, unless node_modules already matches the lockfile (Alfred's warm setup marks it).
npm_ci() {
  if [ -f node_modules/.lock-sha256 ] && [ "$(cat node_modules/.lock-sha256)" = "$(sha256sum package-lock.json | cut -d' ' -f1)" ]; then return 0; fi
  npm ci --ignore-scripts "$@"
}

(cd "$ROOT/server/relay" && npm_ci >/dev/null && npm run typecheck && npm run build >/dev/null && npm pack --pack-destination "$WORK" >/dev/null)
(cd "$ROOT/server/alfred" && npm_ci >/dev/null && npm run typecheck && npm run build >/dev/null && npm pack --pack-destination "$WORK" >/dev/null)
(cd "$ROOT/server/gate" && cargo build --release --locked -q)
(cd "$ROOT/server/alfred-gate" && cargo build --release --locked -q)
if [ -z "${E2E_DSH:-}" ]; then
  (cd "$WORK" && npm init -y >/dev/null && npm install --ignore-scripts "@deepseek-ai/dsh@$DSH_VERSION" pnpm@10.28.0 >/dev/null)
fi
export PATH="$WORK/node_modules/.bin:$PATH"
DSH="${E2E_DSH:-$WORK/node_modules/.bin/dsh}"

# "GitHub": a bare repo with a tiny sketch pad and its tests.
git init -q --bare -b main "$WORK/origin.git"
mkdir "$WORK/seed" && (
  cd "$WORK/seed" && git init -q -b main
  cat > sketch.js <<'JS'
export const palettes = { light: { background: '#ffffff', ink: '#111111' } }
export function palette(mode = 'light') { return palettes[mode] ?? palettes.light }
JS
  mkdir test && cat > test/sketch.test.mjs <<'JS'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { palette } from '../sketch.js'
test('light is the default', () => assert.equal(palette().background, '#ffffff'))
test('unknown modes fall back to light', () => assert.equal(palette('x').background, '#ffffff'))
JS
  printf '{"type":"module"}\n' > package.json
  printf 'SECRET=do-not-read\n' > .env
  git add -A && git -c user.name=t -c user.email=t@t commit -q -m 'Sketch pad' && git push -q "$WORK/origin.git" main
)

# A third-party "DSH plugin" on "GitHub" for Jeeves's plugin rule: Alfred checks it by commit.
mkdir -p "$WORK/plugins/acme" && git init -q --bare -b main "$WORK/plugins/acme/voice-plugin.git"
git --git-dir "$WORK/plugins/acme/voice-plugin.git" config uploadpack.allowAnySHA1InWant true
mkdir "$WORK/plugin-seed" && (
  cd "$WORK/plugin-seed" && git init -q -b main
  printf '{"name":"acme-voice-plugin","version":"1.0.0","scripts":{"postinstall":"node build.js"}}\n' > package.json
  printf 'export const name = "acme voice"\n' > index.js
  git add -A && git -c user.name=t -c user.email=t@t commit -q -m 'Voice plugin' && git push -q "$WORK/plugins/acme/voice-plugin.git" main
)
export MOCK_PLUGIN_SHA="$(git --git-dir "$WORK/plugins/acme/voice-plugin.git" rev-parse main)"
node "$ROOT/server/test/browse-site.mjs" > "$WORK/site.log" 2>&1 &

FAKE_GITHUB_ORIGIN="$WORK/origin.git" node "$ROOT/server/test/fake-github.mjs" > "$WORK/github.log" 2>&1 &
export MOCK_LLM_BROKEN="$WORK/llm-broken"
node "$ROOT/server/test/mock-llm.mjs" > "$WORK/mock.log" 2>&1 &
node "$ROOT/server/test/fake-mempalace.mjs" > "$WORK/mempalace.log" 2>&1 &

export GATE_DATA="$WORK/gate-data"
ALFRED_SECRET=alfred-secret-0123456789abcdef ALFRED_REPO=owner/repo ALFRED_GIT_REMOTE="$WORK/origin.git" \
ALFRED_GITHUB_API=http://127.0.0.1:9950 ALFRED_GITHUB_TOKEN=fake-token \
ALFRED_LLM_UPSTREAM=http://127.0.0.1:9911 ALFRED_LLM_KEY=x ALFRED_LLM_AUTH=bearer \
ALFRED_MEMORY_URL=http://127.0.0.1:9960/mcp ALFRED_MEMORY_TOKEN=alfred-memory-0123456789 \
ALFRED_GATE_DATA="$GATE_DATA" ALFRED_GATE_LISTEN=127.0.0.1:8795 \
  "$ROOT/server/alfred-gate/target/release/alfred-gate" > "$WORK/alfred-gate.log" 2>&1 &

# Alfred's DSH: the production profile, then a test overlay pointing his model at the
# mock model through alfred-gate.
export ALFRED_WORK="$WORK/alfred-work"
mkdir -p "$ALFRED_WORK"
DSH_HOME="$WORK/alfred-home" "$DSH" plugin --profile alfred add "$WORK"/jarvis-alfred-worker-*.tgz >/dev/null
node -e '
  const f = process.argv[1]; const fs = require("fs"); const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.dsh.profile.bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-alfred-worker"];
  fs.writeFileSync(f, JSON.stringify(p, null, 2));' "$WORK/alfred-home/profiles/alfred/package.json"
cp "$ROOT/server/alfred/profile/cordis.patch.yml" "$WORK/alfred-home/profiles/alfred/"
cat > "$WORK/alfred-test.patch.yml" <<'YML'
- id: llm-pi-ai
  config:
    providers:
      gate:
        displayName: Mock Alfred via alfred-gate
        api: openai-completions
        baseURL: http://127.0.0.1:8795/llm/v1
        apiKeyEnv: ALFRED_LLM_PLACEHOLDER
        retryPolicy:
          mode: normal
          maxRetries: 0
        models:
          - id: mock-alfred
            name: Mock Alfred
            contextWindow: 128000
- id: agent-default-model
  config:
    provider: gate
    model: mock-alfred
YML
# Alfred's box has no git config from its host (a CI runner or a proxy may set GIT_CONFIG_*, and
# DSH's shell drops the *_KEY_* half of it, which breaks every git command).
for v in $(env | grep -o '^GIT_CONFIG_[A-Z_0-9]*' || true); do unset "$v"; done
DSH_HOME="$WORK/alfred-home" DSH_PERMISSION_MODE=danger-full-access ALFRED_LLM_PLACEHOLDER=via-gate \
ALFRED_GATE_URL=http://127.0.0.1:8795 ALFRED_WORKER_HOST=127.0.0.1 ALFRED_WORKER_PORT=$W_PORT \
ALFRED_PLUGIN_GIT_BASE="file://$WORK/plugins" \
  "$DSH" --profile alfred --patch "$WORK/alfred-test.patch.yml" --no-open --host 127.0.0.1 --port "$A_DSH_PORT" > "$WORK/alfred.log" 2>&1 &

# Dan: DSH + relay with Alfred switched on, and jarvis-gate in front.
export DSH_HOME_DAN="$WORK/dan-home"
DSH_HOME="$DSH_HOME_DAN" "$DSH" plugin --profile jarvis add "$WORK"/jarvis-dsh-relay-*.tgz >/dev/null
node -e '
  const f = process.argv[1]; const fs = require("fs"); const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.dsh.profile.bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay"];
  fs.writeFileSync(f, JSON.stringify(p, null, 2));' "$DSH_HOME_DAN/profiles/jarvis/package.json"
cp "$ROOT/server/profile/cordis.patch.yml" "$DSH_HOME_DAN/profiles/jarvis/"
# Jeeves's history for the scorecard: J-1 shipped three days ago; fs_list failed before it and works since.
node "$ROOT/server/test/jeeves-seed.mjs" "$DSH_HOME_DAN"
DSH_HOME="$DSH_HOME_DAN" MOCK_LLM_KEY=x JARVIS_RELAY_PORT=8791 JARVIS_DEVICE_TOKENS="gate:upstream-secret-0123456789abcdef" \
JARVIS_MODEL_CHOICES="mock-george,mock-fast" JARVIS_BROWSER_URL= LOOKOUT_SEARXNG_URL=http://127.0.0.1:8932/searx \
JARVIS_JEEVES_TICK_MS=2000 JARVIS_TIMEZONE=Asia/Kolkata \
ALFRED_URL=http://127.0.0.1:$W_PORT ALFRED_GATE_URL=http://127.0.0.1:8795 ALFRED_SECRET=alfred-secret-0123456789abcdef \
ALFRED_REPO=owner/repo ALFRED_SAY_WAIT_MS=30000 ALFRED_CHECK_POLL_MS=1000 ALFRED_NO_CHECKS_MS=5000 \
  "$DSH" --profile jarvis --patch "$ROOT/server/test/mock-llm.patch.yml" --no-open --port 3080 > "$WORK/dsh.log" 2>&1 &
JARVIS_SAYS_PER_MINUTE=60 JARVIS_DEVICE_TOKENS="testpc:test-token-0123456789abcdefghij" JARVIS_UPSTREAM_TOKEN=upstream-secret-0123456789abcdef \
  "$ROOT/server/gate/target/release/jarvis-gate" > "$WORK/gate.log" 2>&1 &

for _ in $(seq 1 90); do
  curl -sf http://127.0.0.1:8791/health >/dev/null && curl -sf http://127.0.0.1:$W_PORT/health >/dev/null && curl -sf http://127.0.0.1:8795/health >/dev/null && break
  sleep 2
done
curl -sf http://127.0.0.1:$W_PORT/health >/dev/null || { echo "Alfred did not start"; tail -40 "$WORK/alfred.log"; exit 1; }
curl -sf http://127.0.0.1:8791/health >/dev/null || { echo "Dan did not start"; tail -40 "$WORK/dsh.log"; exit 1; }

ln -sfn ../relay/node_modules "$ROOT/server/test/node_modules"
# JEEVES_ONLY=1 skips Alfred's own checks (quicker when working on Jeeves).
[ -n "${JEEVES_ONLY:-}" ] || ORIGIN_REPO="$WORK/origin.git" JARVIS_TOKEN=test-token-0123456789abcdefghij ALFRED_WORKER_URL=http://127.0.0.1:$W_PORT node "$ROOT/server/test/alfred-e2e.mjs" || {
  echo "--- alfred.log"; tail -60 "$WORK/alfred.log"; echo "--- alfred-gate.log"; tail -30 "$WORK/alfred-gate.log"
  echo "--- dsh.log"; grep -i alfred "$WORK/dsh.log" | tail -30; exit 1; }
JARVIS_TOKEN=test-token-0123456789abcdefghij ALFRED_WORKER_URL=http://127.0.0.1:$W_PORT node "$ROOT/server/test/jeeves-e2e.mjs" || {
  echo "--- jeeves audit"; tail -60 "$DSH_HOME_DAN/jarvis-jeeves/audit.log" 2>/dev/null
  echo "--- dsh.log"; grep -i -E "jeeves|error" "$WORK/dsh.log" | tail -40; echo "--- alfred.log"; tail -30 "$WORK/alfred.log"; exit 1; }
