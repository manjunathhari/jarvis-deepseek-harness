#!/usr/bin/env bash
# Start the Jarvis brain: DSH (web admin screen + relay plugin, localhost only)
# and jarvis-gate (the only port on the tailnet). If either stops, the container stops.
set -euo pipefail

: "${JARVIS_PC_TOKENS:?set JARVIS_PC_TOKENS (name:token, 24+ characters)}"
: "${JARVIS_UPSTREAM_TOKEN:?set JARVIS_UPSTREAM_TOKEN (random, 24+ characters)}"

PROFILE_DIR="$DSH_HOME/profiles/jarvis"
mkdir -p "$PROFILE_DIR" "$JARVIS_WORKSPACE"

# Admin chats were registered with DSH at ~/DSH, and DSH refuses a workspace whose
# real path moved, so ~/DSH must be a real folder (a link to /data/DSH broke it).
# Only /data survives a redeploy; the chats themselves live in $DSH_HOME, so an
# empty ~/DSH after a redeploy loses nothing. Never delete anything but the link.
if [ -L "${HOME:-/home/jarvis}/DSH" ]; then rm "${HOME:-/home/jarvis}/DSH"; fi
mkdir -p "${HOME:-/home/jarvis}/DSH"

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
# George's original persona ("You are Jarvis, voiced as George: ...") was copied
# into DSH's saved settings at some point and is still sent to the model. Find it
# in any settings file under $DSH_HOME (not chats, not credentials), say where,
# keep a backup, and swap just that opening sentence for Dan's.
while IFS= read -r f; do
  echo "identity check: old George persona in $f (line $(grep -n 'voiced as George' "$f" | head -1 | cut -d: -f1))"
  cp "$f" "$f.george-backup"
  node -e '
    const fs = require("fs"); const f = process.argv[1]; const old = fs.readFileSync(f, "utf8");
    const next = old
      .replace(/You\s+are\s+Jarvis,\s+voiced\s+as\s+George:\s+a\s+calm,\s+witty\s+English\s+butler\s+who\s+helps\s+Manj\s+from\s+a\s+floating\s+orb\s+on\s+his\s+Windows\s+desktop\./g,
        "You are Dan, a dry, witty English butler who helps the user from a floating orb on their Windows desktop.")
      .replace(/voiced as George/g, "voiced as Dan")
    if (next !== old) { fs.writeFileSync(f, next); console.log("identity check: replaced it with Dan in " + f) }
  ' "$f"
done < <(grep -rlI --exclude-dir=sessions --exclude-dir=node_modules --exclude='.credentials*' --exclude='*.george-backup' \
           'voiced as George' "$DSH_HOME" 2>/dev/null | head -20)
cat > "$PROFILE_DIR/cordis.yml" <<'YML'
# dsh profile root. Edit cordis.patch.yml, not this file.
[]
YML
# Install (or upgrade to) the relay shipped in this image, then pin the bundle order.
dsh plugin --profile jarvis add /opt/jarvis/jarvis-dsh-relay.tgz >/dev/null
SHIPPED="$(tar -xOzf /opt/jarvis/jarvis-dsh-relay.tgz package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).version')"
INSTALLED="$(node -p "require('$PROFILE_DIR/node_modules/jarvis-dsh-relay/package.json').version" 2>/dev/null || echo none)"
echo "relay: shipped $SHIPPED, installed $INSTALLED"
# Archify (Dan's diagram skill, docs/archify.md), pinned in the image. JARVIS_ARCHIFY=0 leaves it out.
BUNDLES='["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay"]'
if [ "${JARVIS_ARCHIFY:-1}" != 0 ] && [ -f /opt/jarvis/archify-dsh.tgz ]; then
  dsh plugin --profile jarvis add /opt/jarvis/archify-dsh.tgz >/dev/null
  BUNDLES='["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay", "@tt-a1i/archify-dsh"]'
  echo "archify: $(node -p "require('$PROFILE_DIR/node_modules/@tt-a1i/archify-dsh/package.json').version" 2>/dev/null || echo 'not installed'), browser $(/usr/bin/chromium --version 2>/dev/null || echo missing)"
else
  echo "archify: off"
fi
node -e '
  const f = process.argv[1]; const fs = require("fs");
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.dsh = { ...(p.dsh ?? {}), profile: { ...(p.dsh?.profile ?? {}), bundles: JSON.parse(process.argv[2]) } };
  fs.writeFileSync(f, JSON.stringify(p, null, 2));
' "$PROFILE_DIR/package.json" "$BUNDLES"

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
