#!/usr/bin/env bash
# Start the Jarvis brain: DSH (web admin screen + relay plugin, localhost only)
# and jarvis-gate (the only port on the tailnet). If either stops, the container stops.
set -euo pipefail

: "${JARVIS_PC_TOKENS:?set JARVIS_PC_TOKENS (name:token, 24+ characters)}"
: "${JARVIS_UPSTREAM_TOKEN:?set JARVIS_UPSTREAM_TOKEN (random, 24+ characters)}"

PROFILE_DIR="$DSH_HOME/profiles/jarvis"
mkdir -p "$PROFILE_DIR" "$JARVIS_WORKSPACE"

# Keep a copy of the container log in a file as well (docker logs still get everything), so
# Sightglass's `logs` and `plugins` questions can read it (docs/sightglass.md). Rotated at 8 MB
# per start; the file exists before the relay starts, which checks it once.
LOG_DIR="$DSH_HOME/logs"
SERVER_LOG="$LOG_DIR/dsh.log"
mkdir -p "$LOG_DIR"
if [ -f "$SERVER_LOG" ] && [ "$(stat -c%s "$SERVER_LOG")" -gt 8388608 ]; then mv -f "$SERVER_LOG" "$SERVER_LOG.1"; fi
touch "$SERVER_LOG"
exec > >(tee -a "$SERVER_LOG") 2>&1
export SIGHTGLASS_SERVER_LOG="${SIGHTGLASS_SERVER_LOG:-$SERVER_LOG}"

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
# Extra brains (docs/brain-models.md): Gemini/OpenRouter/Groq routes when their key is set,
# and the Ollama route from JARVIS_OLLAMA_MODELS. Missing Ollama models download in the background.
node /opt/jarvis/profile/model-routes.mjs merge "$PROFILE_DIR/cordis.patch.yml" || echo "brains: route merge failed"
if [ -n "${JARVIS_OLLAMA_MODELS:-}" ]; then node /opt/jarvis/profile/model-routes.mjs pull & fi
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
# Before any `dsh plugin add`: drop bundles added at runtime (the admin screen, `dsh plugin add`).
# DSH re-checks every listed bundle on each add and refuses to start if one's files are gone,
# so a stale runtime plugin would stop Dan here. A runtime plugin whose package is missing
# also loses its dependency line; one still on disk keeps it (harmless, not loaded).
node -e '
  const fs = require("fs"), path = require("path");
  const dir = process.argv[1], f = path.join(dir, "package.json");
  if (!fs.existsSync(f)) process.exit(0);
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  const pinned = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay", "@tt-a1i/archify-dsh", "dsh-video-storyboard"];
  const bundles = p.dsh?.profile?.bundles ?? [];
  const dropped = bundles.filter(b => !pinned.includes(b));
  if (!dropped.length) process.exit(0);
  const missing = dropped.filter(b => !fs.existsSync(path.join(dir, "node_modules", b, "package.json")));
  for (const b of missing) if (p.dependencies) delete p.dependencies[b];
  p.dsh.profile.bundles = bundles.filter(b => pinned.includes(b));
  fs.writeFileSync(f + ".tmp", JSON.stringify(p, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(f + ".tmp", f);
  console.log("bundles: not loading " + dropped.join(", ") + " (added at runtime, not pinned in the image)" +
    (missing.length ? "; removed missing " + missing.join(", ") : ""));
' "$PROFILE_DIR" || echo "bundles: runtime clean-up failed"
# Install (or upgrade to) the relay shipped in this image, then pin the bundle order.
dsh plugin --profile jarvis add /opt/jarvis/jarvis-dsh-relay.tgz >/dev/null
SHIPPED="$(tar -xOzf /opt/jarvis/jarvis-dsh-relay.tgz package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).version')"
INSTALLED="$(node -p "require('$PROFILE_DIR/node_modules/jarvis-dsh-relay/package.json').version" 2>/dev/null || echo none)"
echo "relay: shipped $SHIPPED, installed $INSTALLED"
# Bundles DSH loads, in order. Anything added at runtime (`dsh plugin add`, the admin screen)
# is dropped here on the next start: a plugin Dan needs must be pinned in the image and listed here.
BUNDLES='"@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-dsh-relay"'
# Archify (Dan's diagram skill, docs/archify.md), pinned in the image. JARVIS_ARCHIFY=0 leaves it out.
if [ "${JARVIS_ARCHIFY:-1}" != 0 ] && [ -f /opt/jarvis/archify-dsh.tgz ]; then
  dsh plugin --profile jarvis add /opt/jarvis/archify-dsh.tgz >/dev/null
  BUNDLES="$BUNDLES, \"@tt-a1i/archify-dsh\""
  echo "archify: $(node -p "require('$PROFILE_DIR/node_modules/@tt-a1i/archify-dsh/package.json').version" 2>/dev/null || echo 'not installed'), browser $(/usr/bin/chromium --version 2>/dev/null || echo missing)"
else
  echo "archify: off"
fi
# Dan's video tools (docs/video-tools.md): dsh-video-storyboard, pinned in the image, with the
# yt-dlp and ffmpeg it runs. JARVIS_VIDEO=0 leaves it out.
if [ "${JARVIS_VIDEO:-1}" != 0 ] && [ -f /opt/jarvis/video-storyboard.tgz ]; then
  dsh plugin --profile jarvis add /opt/jarvis/video-storyboard.tgz >/dev/null
  BUNDLES="$BUNDLES, \"dsh-video-storyboard\""
  echo "video tools: dsh-video-storyboard $(node -p "require('$PROFILE_DIR/node_modules/dsh-video-storyboard/package.json').version" 2>/dev/null || echo 'not installed'), yt-dlp $("${DSH_YTDLP_PATH:-yt-dlp}" --version 2>/dev/null || echo missing), $(ffmpeg -hide_banner -version 2>/dev/null | head -1 | cut -d' ' -f1-3 || echo 'ffmpeg missing')"
else
  echo "video tools: off"
fi
# YouTube refuses the server's IP without a signed-in session: JARVIS_YT_COOKIES holds a
# cookies.txt (Netscape format, base64) from a spare account (docs/video-tools.md). It is
# written once per new value to a 0600 file on /data, so the cookies yt-dlp refreshes are
# kept across restarts, and it is removed from the environment before DSH starts.
# Logs counts only, never a cookie.
if [ -n "${JARVIS_YT_COOKIES:-}" ]; then
  cookies_dir=${JARVIS_SECRETS_DIR:-/data/secrets}
  cookies_file="$cookies_dir/youtube-cookies.txt"
  cookies_sum=$(printf '%s' "$JARVIS_YT_COOKIES" | sha256sum | cut -c1-16)
  mkdir -p "$cookies_dir" && chmod 700 "$cookies_dir"
  if [ "$(cat "$cookies_dir/youtube-cookies.sum" 2>/dev/null)" != "$cookies_sum" ] || [ ! -s "$cookies_file" ]; then
    cookies_tmp=$(mktemp "$cookies_dir/.cookies.XXXXXX")
    if printf '%s' "$JARVIS_YT_COOKIES" | tr -d ' \r\n' | base64 -d > "$cookies_tmp" 2>/dev/null \
      && head -1 "$cookies_tmp" | grep -qE '^# (Netscape )?HTTP Cookie File' \
      && grep -q 'youtube\.com' "$cookies_tmp"; then
      chmod 600 "$cookies_tmp" && mv "$cookies_tmp" "$cookies_file"
      printf '%s' "$cookies_sum" > "$cookies_dir/youtube-cookies.sum"
      echo "video cookies: new cookies.txt saved"
    else
      rm -f "$cookies_tmp"
      echo "video cookies: JARVIS_YT_COOKIES is not a base64 cookies.txt with youtube.com cookies; ignored"
    fi
  fi
  if [ -s "$cookies_file" ]; then
    export DSH_VIDEO_COOKIES="$cookies_file"
    echo "video cookies: $(grep -c 'youtube\.com' "$cookies_file") youtube.com cookies in use"
  fi
fi
unset JARVIS_YT_COOKIES
# Scholar helpers' research playbooks (docs/scholar.md): read by the relay, not a DSH plugin.
if [ "${JARVIS_SCHOLAR:-1}" != 0 ] && [ -f /opt/jarvis/ars/COMMIT ]; then
  echo "scholar playbooks: ARS commit $(cut -c1-7 /opt/jarvis/ars/COMMIT), $(find /opt/jarvis/ars/skills -name SKILL.md | wc -l) playbooks"
else
  echo "scholar playbooks: off"
fi
BUNDLES="[$BUNDLES]"
node -e '
  const f = process.argv[1]; const fs = require("fs");
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  const next = JSON.parse(process.argv[2]);
  const dropped = (p.dsh?.profile?.bundles ?? []).filter(b => !next.includes(b));
  if (dropped.length) console.log("bundles: not loading " + dropped.join(", ") + " (added at runtime, not pinned in the image)");
  p.dsh = { ...(p.dsh ?? {}), profile: { ...(p.dsh?.profile ?? {}), bundles: next } };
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
# Only these two: a bare `wait` would also wait for the log's tee, which waits for this script.
wait $DSH_PID $GATE_PID || true
