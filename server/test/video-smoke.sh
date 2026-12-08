#!/usr/bin/env bash
# Smoke test for Dan's video tools inside the jarvis-brain image (docs/video-tools.md).
# Runs as the image's own user, with the image's PATH and DSH_YTDLP_PATH:
#   docker run --rm --entrypoint bash -e LIVE_URL=... -v "$PWD/server/test:/t:ro" <image> /t/video-smoke.sh
# Offline part: yt-dlp and ffmpeg present, the video plugin's doctor, probe and a storyboard of a
# generated clip. LIVE_URL set: probe and a 30 s storyboard of that link (YouTube from a CI runner
# can be refused as a bot, so the workflow lets that part fail without failing the build).
set -euo pipefail
PLUGIN_VERSION="${VIDEO_PLUGIN_VERSION:-0.8.5}"

echo "== programs"
echo "DSH_YTDLP_PATH=${DSH_YTDLP_PATH:-unset}"
"${DSH_YTDLP_PATH:-yt-dlp}" --version
ffmpeg -hide_banner -version | head -1
ffprobe -hide_banner -version | head -1

work="$(mktemp -d)"
cd "$work"
# The plugin pinned in the image; a registry copy only outside it.
if [ -f /opt/jarvis/video-storyboard.tgz ]; then
  tar -xzf /opt/jarvis/video-storyboard.tgz
else
  npm pack --silent "dsh-video-storyboard@${PLUGIN_VERSION}" >/dev/null
  tar -xzf dsh-video-storyboard-*.tgz
fi
echo "plugin: $(node -p 'require("./package/package.json").version')"
P="$work/package"

echo "== doctor"
node "$P/bin/doctor.mjs" | tee doctor.txt || true
if grep -qi 'yt-dlp' doctor.txt && grep -i 'yt-dlp' doctor.txt | grep -q '❌'; then echo "doctor: yt-dlp missing"; exit 1; fi
if grep -i 'ffmpeg\|ffprobe' doctor.txt | grep -q '❌'; then echo "doctor: ffmpeg missing"; exit 1; fi
# An ffmpeg found only by name is not passed to yt-dlp, which then saves videos without sound.
if grep -i 'ffmpeg' doctor.txt | grep -q '⚠'; then echo "doctor: ffmpeg has no absolute path (set FFMPEG_PATH)"; exit 1; fi

echo "== offline clip"
ffmpeg -loglevel error -y -f lavfi -i testsrc2=duration=12:size=640x360:rate=25 \
  -f lavfi -i sine=frequency=440:duration=12 -shortest -c:v libx264 -pix_fmt yuv420p clip.mp4
node "$P/bin/probe.mjs" clip.mp4 --json | tee probe.json
node -e 'const p=JSON.parse(require("fs").readFileSync("probe.json","utf8")); const d=p.duration??p.durationSec??p.format?.duration; if(!(Number(d)>11)) { console.error("no duration in probe"); process.exit(1) }'
node "$P/bin/storyboard.mjs" clip.mp4 --out sb.png --transcript off --text | tail -5
ls sb*.png >/dev/null

if [ -n "${LIVE_URL:-}" ]; then
  echo "== live: $LIVE_URL"
  node "$P/bin/probe.mjs" "$LIVE_URL" --json --allow-anonymous | tee live-probe.json
  node -e 'const p=JSON.parse(require("fs").readFileSync("live-probe.json","utf8")); console.log("live probe keys:", Object.keys(p).join(","))'
  node "$P/bin/storyboard.mjs" "$LIVE_URL" --to 30 --out live.png --allow-anonymous --text | tail -20
  ls live*.png >/dev/null
fi
echo "video smoke: ok"
