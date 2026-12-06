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

# --- Phone step 2 -------------------------------------------------------------------------
# - Text size follows Android's font-size setting (the web view ignores it by default).
# - "Keep reading aloud with the screen off": a media-playback foreground service (a quiet
#   notification) keeps the app alive, and the web view keeps running while the app is in
#   the background, so Dan's voice is not cut off. The page switches it on and off through
#   window.DanAndroid.setKeepAudio(true/false) (Settings > Voice).
# - Morning Room: window.DanAndroid.openYouTube(videoId) opens a video in the YouTube app.
import re

xml = manifest.read_text()
extra = ["FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK", "POST_NOTIFICATIONS", "WAKE_LOCK"]
lines = [
    f'    <uses-permission android:name="android.permission.{p}" />'
    for p in extra
    if f"android.permission.{p}\"" not in xml
]
if lines:
    xml = xml.replace("<application", "\n".join(lines) + "\n    <application", 1)
if "DanAudioService" not in xml:
    xml = xml.replace(
        "</application>",
        '        <service android:name=".DanAudioService" android:exported="false"'
        ' android:foregroundServiceType="mediaPlayback" />\n    </application>',
        1,
    )
manifest.write_text(xml)

activities = list((gen / "app" / "src" / "main").rglob("MainActivity.kt"))
assert len(activities) == 1, f"expected one MainActivity.kt, found {activities}"
activity = activities[0]
src = activity.read_text()
package = re.search(r"^package\s+([\w.]+)", src, re.M).group(1)

(activity.parent / "DanAudioService.kt").write_text(f"""package {package}

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/** Keeps Dan's voice going with the screen off: a quiet media notification and a CPU lock. */
class DanAudioService : Service() {{
    private var lock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {{
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {{
            manager.createNotificationChannel(
                NotificationChannel("dan-voice", "Dan's voice", NotificationManager.IMPORTANCE_LOW)
            )
        }}
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(this, "dan-voice")
            else @Suppress("DEPRECATION") Notification.Builder(this)
        val note = builder
            .setContentTitle("Dan")
            .setContentText("Dan can keep talking with the screen off")
            .setSmallIcon(applicationInfo.icon)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {{
            startForeground(1, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        }} else {{
            startForeground(1, note)
        }}
        if (lock == null) {{
            lock = (getSystemService(POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dan:voice").apply {{ setReferenceCounted(false); acquire(6 * 60 * 60 * 1000L) }}
        }}
        return START_NOT_STICKY
    }}

    override fun onDestroy() {{
        lock?.let {{ if (it.isHeld) it.release() }}
        lock = null
        super.onDestroy()
    }}
}}
""")

members = """
    // --- Dan (app/android/patch.py) ---
    private var danWebView: android.webkit.WebView? = null
    @Volatile private var danKeepAudio = false

    override fun onWebViewCreate(webView: android.webkit.WebView) {
        super.onWebViewCreate(webView)
        danWebView = webView
        // Text follows the phone's font-size setting.
        webView.settings.textZoom = (resources.configuration.fontScale * 100).toInt().coerceIn(80, 200)
        webView.addJavascriptInterface(DanBridge(), "DanAndroid")
    }

    inner class DanBridge {
        // Morning Room: a video its owner allows only on YouTube opens in the YouTube app
        // (or the browser). Only a YouTube video id is taken, never a free address.
        @android.webkit.JavascriptInterface
        fun openYouTube(videoId: String) {
            if (!Regex("^[A-Za-z0-9_-]{11}$").matches(videoId)) return
            runOnUiThread {
                try {
                    val view = android.content.Intent(android.content.Intent.ACTION_VIEW,
                        android.net.Uri.parse("https://www.youtube.com/watch?v=" + videoId))
                    view.addCategory(android.content.Intent.CATEGORY_BROWSABLE)
                    startActivity(view)
                } catch (e: Exception) {
                    android.util.Log.w("Dan", "open YouTube: " + e)
                }
            }
        }

        @android.webkit.JavascriptInterface
        fun setKeepAudio(on: Boolean) {
            danKeepAudio = on
            runOnUiThread {
                val service = android.content.Intent(this@MainActivity, DanAudioService::class.java)
                try {
                    if (on) {
                        if (android.os.Build.VERSION.SDK_INT >= 33 &&
                            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 7)
                        }
                        if (android.os.Build.VERSION.SDK_INT >= 26) startForegroundService(service) else startService(service)
                    } else {
                        stopService(service)
                    }
                } catch (e: Exception) {
                    android.util.Log.w("Dan", "keep audio: " + e)
                }
            }
        }
    }

    override fun onPause() {
        super.onPause()
        // Android pauses the web view in the background; with "keep reading aloud" on, Dan's
        // voice and the link keep running.
        if (danKeepAudio) danWebView?.onResume()
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        danWebView?.settings?.textZoom = (newConfig.fontScale * 100).toInt().coerceIn(80, 200)
    }
"""
if "Dan (app/android/patch.py)" not in src:
    m = re.search(r"class\s+MainActivity\s*:\s*TauriActivity\(\)\s*(\{)?", src)
    assert m, "MainActivity : TauriActivity() not found"
    if m.group(1):
        end = src.rstrip().rfind("}")
        src = src[:end] + members + "}\n"
    else:
        src = src[: m.end()] + " {" + members + "}\n" + src[m.end():]
    activity.write_text(src)
print("--- MainActivity.kt ---")
print(activity.read_text())
