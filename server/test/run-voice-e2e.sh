#!/usr/bin/env bash
# End-to-end voice check: a recorded request through a fake microphone in the real orb page
# (Chromium) -> jarvis-gate /v1/voice -> jarvis-voice (real Kokoro + real hearing) and back.
# The brain is pretend (voice-orb.mjs). Needs Python 3.12 with server/voice/requirements.txt,
# Rust, Node with Playwright, and the model files:
#   JARVIS_VOICE_MODELS=/path/filled/by/fetch_models server/test/run-voice-e2e.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${JARVIS_VOICE_MODELS:?set JARVIS_VOICE_MODELS to the folder fetch_models filled}"
PYTHON="${PYTHON:-python3}"
WORK="$(mktemp -d)"
cleanup() { kill $(jobs -p) 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT
UPSTREAM=upstream-secret-0123456789abcdef
PC=test-token-0123456789abcdefghij

(cd "$ROOT/server/gate" && cargo build --release --locked)
# The request, in a British voice that is not George's, with quiet before and after.
(cd "$ROOT/server/voice" && "$PYTHON" - "$WORK/request.wav" > "$WORK/speech_end" <<'PY'
import sys, wave
import numpy as np
from jarvis_voice.speech import KokoroEngine, trim_silence
import os
m = os.environ["JARVIS_VOICE_MODELS"]
pcm = trim_silence(KokoroEngine(f"{m}/kokoro-v1.0.onnx", f"{m}/voices-v1.0.bin").synth("What's the weather like in Bangalore today?", "bf_emma", 1.0))
lead, tail = np.zeros(48000, "<i2"), np.zeros(24000 * 8, "<i2")
with wave.open(sys.argv[1], "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)
    w.writeframes(np.concatenate([lead, pcm, tail]).tobytes())
print((lead.size + pcm.size) / 24000 - 0.18)   # trim_silence keeps a 0.18 s tail
PY
)
(cd "$ROOT/server/voice" && JARVIS_UPSTREAM_TOKEN=$UPSTREAM "$PYTHON" -m jarvis_voice.server > "$WORK/voice.log" 2>&1) &
JARVIS_DEVICE_TOKENS="testpc:$PC" JARVIS_UPSTREAM_TOKEN=$UPSTREAM "$ROOT/server/gate/target/release/jarvis-gate" > "$WORK/gate.log" 2>&1 &
for _ in $(seq 1 60); do curl -sf http://127.0.0.1:8792/health >/dev/null && break; sleep 1; done
curl -sf http://127.0.0.1:8792/health >/dev/null || { cat "$WORK/voice.log"; exit 1; }

ln -sfn ../relay/node_modules "$ROOT/server/test/node_modules"
[ -d "$ROOT/server/relay/node_modules/ws" ] || (cd "$ROOT/server/relay" && npm ci --ignore-scripts)
GATE_URL=ws://127.0.0.1:8790/v1/voice JARVIS_TOKEN=$PC MIC_WAV="$WORK/request.wav" \
  SPEECH_END_S="$(cat "$WORK/speech_end")" node "$ROOT/server/test/voice-orb.mjs" || { tail -20 "$WORK/voice.log"; exit 1; }
