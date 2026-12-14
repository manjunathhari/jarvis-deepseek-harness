#!/usr/bin/env bash
# Smoke test of the phone app in the Android emulator: install it, open it, check it keeps
# running and its page loads, and save a screenshot. The emulator has no Tailscale, so the
# app should open on Settings ("Not set up yet"); talking to Dan is tested on the server side.
set -u
apk=$(find app/src-tauri/gen/android -name '*.apk' | head -1)
pkg=com.manjunathhari.dan
mkdir -p emulator-out
adb logcat -c
adb install -g "$apk" || { echo "RESULT: install failed"; exit 1; }
adb shell monkey -p "$pkg" -c android.intent.category.LAUNCHER 1
alive=no
page=no
for i in $(seq 1 36); do
  sleep 5
  if adb shell pidof "$pkg" >/dev/null 2>&1; then alive=yes; else alive=no; break; fi
  if adb logcat -d -v brief | grep -q "dan: phone page ready"; then page=yes; sleep 3; break; fi
done
echo "after $((i*5))s: running=$alive page=$page"
adb exec-out screencap -p > emulator-out/dan-phone.png || true

# --- Keep Dan running with the screen off (DanService) --------------------------------------
# With the setting on (the default) the "Dan is here" service runs as a foreground service.
# Turn the screen off: the app must stay alive, the page must keep running (its heartbeat
# "dan: awake hidden" every 20 s) and the CPU lock "dan:awake" must be held. Screen back on:
# the lock is let go (the screen keeps the phone awake then).
# The emulator image's Play services sometimes restart com.google.android.gms.persistent
# while the screen is off. The WebView holds a connection to its FontsProvider, so Android
# kills every app using it ("depends on provider ...FontsProvider in dying proc"). That is the
# emulator, not Dan: when that exact line is the reason Dan went, open it again and repeat the
# screen-off check once. Any other death still fails.
gms_kill() { adb logcat -d -v brief | grep -q "Killing [0-9]*:$pkg/.*in dying proc com.google.android.gms"; }
reopen() {
  # Android may already have restarted Dan on its own (the service is sticky), and its
  # "page ready" line would then be gone with the cleared log: stop it for a clean start.
  adb shell am force-stop "$pkg"
  sleep 2
  adb logcat -c
  adb shell monkey -p "$pkg" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
  page=no
  for _ in $(seq 1 36); do
    sleep 5
    adb logcat -d -v brief | grep -q "dan: phone page ready" && { page=yes; break; }
  done
  echo "reopened: page=$page"
}
service=no; offalive=no; heartbeat=no; lock=no; released=no
for attempt in 1 2; do
if [ "$page" = yes ]; then
  sleep 3
  adb shell dumpsys activity services "$pkg" > emulator-out/services.txt 2>&1 || true
  grep -q "DanService" emulator-out/services.txt && grep -q "isForeground=true" emulator-out/services.txt && service=yes
  echo "service: $service"
  adb shell input keyevent KEYCODE_SLEEP
  sleep 50
  adb shell pidof "$pkg" >/dev/null 2>&1 && offalive=yes
  adb logcat -d -v brief | grep -q "dan: awake hidden" && heartbeat=yes
  adb shell dumpsys power > emulator-out/power.txt 2>&1 || true
  grep -q "dan:awake" emulator-out/power.txt && lock=yes
  echo "screen off 50s: running=$offalive heartbeat=$heartbeat wakelock=$lock"
  adb shell input keyevent KEYCODE_WAKEUP
  adb shell wm dismiss-keyguard >/dev/null 2>&1 || true
  sleep 8
  adb logcat -d -v brief | grep -q "wake lock released" && released=yes
  echo "screen on again: lock released=$released"
  adb logcat -d -v brief | grep -E "dan-awake|dan: awake|dan: native" | tail -40 > emulator-out/awake.txt || true
fi
if [ "$attempt" = 1 ] && [ "$offalive" = no ] && [ "$page" = yes ] && gms_kill; then
  echo "::warning::Play services died with the screen off and Android took Dan with it (emulator); repeating the screen-off check once"
  adb logcat -d -v brief > emulator-out/logcat-first-try.txt || true
  service=no; heartbeat=no; lock=no; released=no
  reopen
  continue
fi
break
done
# --- "Wake up Dan" listener (DanWake.kt, docs/voice-sleep.md) ----------------------------------
# Through the debug build's web view (devtools socket): start the listener as the page does,
# let it run on the emulator's microphone, read its stats, stop it. Proves the model loads
# from the app's assets and the native library runs. No devtools socket: a warning, not a fail.
wake=unknown
if adb shell pidof "$pkg" >/dev/null 2>&1; then
  sock=$(adb shell cat /proc/net/unix 2>/dev/null | grep -o 'webview_devtools_remote[_0-9]*' | head -1)
  if [ -n "$sock" ]; then
    adb forward tcp:9222 "localabstract:$sock" >/dev/null
    if node app/android/wake/cdp-check.mjs http://127.0.0.1:9222 | tee emulator-out/wake.txt; then wake=ok; else wake=failed; fi
    adb forward --remove tcp:9222 >/dev/null 2>&1 || true
  fi
fi
echo "wake phrase listener: $wake"
[ "$wake" = unknown ] && echo "::warning::could not reach the web view to check the wake phrase listener"
adb logcat -d -v brief | grep -E "AndroidRuntime|FATAL|panicked|Tauri|Wry|RustStdoutStderr|chromium|Console|dan:|dan-awake|UnsatisfiedLink|dan-wake|ActivityManager.*$pkg" | tail -200 | tee emulator-out/logcat.txt
echo "RESULT: running=$alive page=$page service=$service screen-off: running=$offalive heartbeat=$heartbeat wakelock=$lock released=$released wake=$wake"
[ "$released" = yes ] || echo "::warning::the wake lock was not seen released after the screen came back on (see emulator-out/awake.txt)"
[ "$alive" = yes ] && [ "$page" = yes ] && [ "$service" = yes ] && [ "$offalive" = yes ] && [ "$heartbeat" = yes ] && [ "$lock" = yes ] && [ "$wake" != failed ]
