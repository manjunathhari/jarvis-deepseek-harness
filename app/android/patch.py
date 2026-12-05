"""Add what the phone app needs to the Android project `tauri android init` generates.

Usage: patch.py <app/src-tauri/gen/android>

- The microphone: the page records it with getUserMedia. Android asks the user the first
  time (the web view's permission request turns into Android's own prompt), but only for a
  permission the manifest declares. MODIFY_AUDIO_SETTINGS lets the web view switch on echo
  cancellation, which keeps Dan's own voice out of the microphone.
"""
import pathlib
import sys

gen = pathlib.Path(sys.argv[1])
manifest = gen / "app" / "src" / "main" / "AndroidManifest.xml"
xml = manifest.read_text()
wanted = ["RECORD_AUDIO", "MODIFY_AUDIO_SETTINGS"]
lines = [
    f'    <uses-permission android:name="android.permission.{p}" />'
    for p in wanted
    if f"android.permission.{p}" not in xml
]
assert xml.count("<application") == 1, "expected one <application> in the manifest"
if lines:
    xml = xml.replace("<application", "\n".join(lines) + "\n    <application", 1)
manifest.write_text(xml)
print("--- AndroidManifest.xml ---")
print(xml)
