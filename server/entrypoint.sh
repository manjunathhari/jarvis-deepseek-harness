#!/usr/bin/env bash
# Start the Jarvis brain: DSH (web admin screen + relay plugin, localhost only)
# and jarvis-gate (the only port on the tailnet). If either stops, the container stops.
set -euo pipefail

: "${JARVIS_PC_TOKENS:?set JARVIS_PC_TOKENS (name:token, 24+ characters)}"
: "${JARVIS_UPSTREAM_TOKEN:?set JARVIS_UPSTREAM_TOKEN (random, 24+ characters)}"

PROFILE_DIR="$DSH_HOME/profiles/jarvis"
mkdir -p "$PROFILE_DIR" "$JARVIS_WORKSPACE"

# Folders the admin screen's chats work in must survive a redeploy. Only /data is
# kept, so ~/DSH (where admin chats were started) lives on the volume, linked back.
mkdir -p /data/DSH
if [ ! -e "${HOME:-/home/jarvis}/DSH" ] || { [ -d "${HOME:-/home/jarvis}/DSH" ] && [ ! -L "${HOME:-/home/jarvis}/DSH" ] && [ -z "$(ls -A "${HOME:-/home/jarvis}/DSH")" ]; }; then
  rm -rf "${HOME:-/home/jarvis}/DSH" && ln -s /data/DSH "${HOME:-/home/jarvis}/DSH"
fi

# Identity check, printed here because DSH keeps its plugins' output out of the
# container log. Names files only, never their contents: instruction files DSH
# loads into every conversation, memory folders, and workspace notes that still
# mention the old names (Jarvis, George, Manj).
identity_check() {
  local found=0 f d
  for d in "$DSH_HOME" "${HOME:-/home/jarvis}/.agents" "$JARVIS_WORKSPACE" /data/DSH; do
    for f in AGENTS.md CLAUDE.md AGENTS.local.md CLAUDE.local.md; do
      if [ -f "$d/$f" ]; then
        found=1
        echo "identity check: $d/$f ($(wc -c < "$d/$f") bytes, loaded into conversations) mentions: $(grep -oE 'George|Jarvis|Manj' "$d/$f" | sort -u | tr '\n' ' ')"
      fi
    done
  done
  while IFS= read -r d; do
    found=1
    echo "identity check: memory folder $d ($(find "$d" -type f | wc -l) files)"
  done < <(find "$DSH_HOME" /data/DSH "$JARVIS_WORKSPACE" -maxdepth 4 -type d -iname '*memor*' -not -path '*/node_modules/*' 2>/dev/null)
  while IFS= read -r f; do
    found=1
    echo "identity check: note $f mentions: $(grep -oE 'George|Jarvis|Manj' "$f" | sort -u | tr '\n' ' ')"
  done < <(find "$JARVIS_WORKSPACE" /data/DSH "$DSH_HOME/profiles/jarvis" -maxdepth 4 -type f \( -iname '*.md' -o -iname '*.txt' \) \
             -not -path '*/node_modules/*' 2>/dev/null | head -500 | xargs -r grep -lE 'George|Jarvis|Manj' 2>/dev/null | head -50)
  [ "$found" = 1 ] || echo "identity check: no instruction files, memory folders or notes mention the old names"
}
identity_check || true

# First start: create the profile. Later starts keep the user's own layer,
# because the admin screen (Models page etc.) writes to cordis.patch.yml.
if [ ! -f "$PROFILE_DIR/cordis.patch.yml" ]; then
  cp /opt/jarvis/profile/cordis.patch.yml "$PROFILE_DIR/cordis.patch.yml"
fi
# The first profile named the assistant "Jarvis, voiced as George". Swap that
# persona for the shipped one, keeping everything else the admin screen wrote,
# and keep a copy of the old file next to it.
if grep -q 'voiced as George' "$PROFILE_DIR/cordis.patch.yml"; then
  cp "$PROFILE_DIR/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml.george-backup"
  node -e '
    const fs = require("fs"); const [live, shipped] = process.argv.slice(1);
    const block = t => t.match(/    personaPrefix: >-\n(?:      .*\n)+/);
    const old = fs.readFileSync(live, "utf8"); const fresh = block(fs.readFileSync(shipped, "utf8"));
    const cur = block(old);
    if (cur && fresh && cur[0].includes("voiced as George")) {
      fs.writeFileSync(live, old.replace(cur[0], fresh[0]));
      console.log("profile: replaced the old Jarvis/George admin persona (backup kept)");
    }
  ' "$PROFILE_DIR/cordis.patch.yml" /opt/jarvis/profile/cordis.patch.yml
fi
cat > "$PROFILE_DIR/cordis.yml" <<'YML'
# dsh profile root. Edit cordis.patch.yml, not this file.
[]
YML
# Install (or upgrade to) the relay shipped in this image, then pin the bundle order.
dsh plugin --profile jarvis add /opt/jarvis/jarvis-dsh-relay.tgz >/dev/null
node -e '
  const f = process.argv[1]; const fs = require("fs");
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.dsh = { ...(p.dsh ?? {}), profile: { ...(p.dsh?.profile ?? {}),
    bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay"] } };
  fs.writeFileSync(f, JSON.stringify(p, null, 2));
' "$PROFILE_DIR/package.json"

# The relay inside DSH accepts only the gate.
export JARVIS_RELAY_HOST=127.0.0.1 JARVIS_RELAY_PORT=8791
WEB_ARGS=(--no-open --host 127.0.0.1 --port 3080)
if [ -n "${JARVIS_ADMIN_HOST:-}" ]; then
  # Published on the tailnet by `tailscale serve` as https://$JARVIS_ADMIN_HOST/
  WEB_ARGS+=(--public-url "https://${JARVIS_ADMIN_HOST}/" --trusted-host "${JARVIS_ADMIN_HOST}")
fi
# The relay only hears the gate on loopback, so it must not ask Tailscale who the
# caller is: a whois for 127.0.0.1 finds no one and the relay would refuse the gate.
# The gate already did the Tailscale check for the PC.
JARVIS_TAILSCALE_SOCKET= JARVIS_ALLOWED_LOGINS= \
JARVIS_DEVICE_TOKENS="gate:${JARVIS_UPSTREAM_TOKEN}" dsh --profile jarvis "${WEB_ARGS[@]}" &
DSH_PID=$!

JARVIS_DEVICE_TOKENS="$JARVIS_PC_TOKENS" \
JARVIS_GATE_LISTEN="${JARVIS_GATE_LISTEN:-0.0.0.0:8790}" \
JARVIS_UPSTREAM_URL="ws://127.0.0.1:8791/v1" \
  jarvis-gate &
GATE_PID=$!

trap 'kill -TERM $DSH_PID $GATE_PID 2>/dev/null' TERM INT
wait -n $DSH_PID $GATE_PID
kill -TERM $DSH_PID $GATE_PID 2>/dev/null || true
wait || true
