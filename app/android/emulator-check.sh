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
adb logcat -d -v brief | grep -E "AndroidRuntime|FATAL|panicked|Tauri|Wry|RustStdoutStderr|chromium|Console|dan:|UnsatisfiedLink|ActivityManager.*$pkg" | tail -200 | tee emulator-out/logcat.txt
echo "RESULT: running=$alive page=$page"
[ "$alive" = yes ] && [ "$page" = yes ]
