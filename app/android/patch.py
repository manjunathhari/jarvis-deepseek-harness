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

# --- Phone step 2 + "keep Dan running with the screen off" ---------------------------------
# - Text size follows Android's font-size setting (the web view ignores it by default).
# - DanService (app/android/kotlin/DanService.kt, rules in DanAwake.kt): a foreground service
#   with an ongoing "Dan is here" notification (Stop speaking / Mute / Disconnect), the
#   media-playback type, plus the microphone type only while voice is on; audio focus (pause
#   for calls, duck for short sounds); a CPU lock only while the screen is off and Dan is not
#   resting (idle time from Settings). The page reports what Dan is doing through
#   window.DanAndroid.report(json) and gets actions back through window.danNative(action).
# - The web view keeps running in the background and keeps its renderer important, so the
#   page (Dan's voice) is not paused or killed with the screen off.
# - Battery: DanAndroid.batteryExempt() / askBatteryExemption() / openAppSettings().
# - Morning Room: window.DanAndroid.openYouTube(videoId) opens a video in the YouTube app.
# - Reminders: window.DanAndroid.notifyReminder(json) raises a notification on the Reminders channel.
# - Notifications: window.DanAndroid.showNotification(json) raises one for a waiting card, Alfred, Jeeves,
#   a helper or a fatal error (DanNotifications.kt, docs/notifications.md); returns true once
#   Android has it. DanAndroid.cancelNotification(tag) clears a closed card's buzz.
import re

here = pathlib.Path(__file__).resolve().parent
xml = manifest.read_text()
extra = [
    "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_MEDIA_PLAYBACK", "FOREGROUND_SERVICE_MICROPHONE",
    "POST_NOTIFICATIONS", "WAKE_LOCK", "ACCESS_NETWORK_STATE", "REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
]
lines = [
    f'    <uses-permission android:name="android.permission.{p}" />'
    for p in extra
    if f"android.permission.{p}\"" not in xml
]
if lines:
    xml = xml.replace("<application", "\n".join(lines) + "\n    <application", 1)
if "DanService" not in xml:
    xml = xml.replace(
        "</application>",
        '        <service android:name=".DanService" android:exported="false"'
        ' android:foregroundServiceType="mediaPlayback|microphone" />\n    </application>',
        1,
    )
manifest.write_text(xml)

activities = list((gen / "app" / "src" / "main").rglob("MainActivity.kt"))
assert len(activities) == 1, f"expected one MainActivity.kt, found {activities}"
activity = activities[0]
src = activity.read_text()
package = re.search(r"^package\s+([\w.]+)", src, re.M).group(1)
for name in ("DanAwake.kt", "DanService.kt", "DanReminders.kt", "DanNotifications.kt", "DanWake.kt",
             "DanHandsRules.kt", "DanHands.kt", "DanEdge.kt"):
    code = (here / "kotlin" / name).read_text()
    code = re.sub(r"^package\s+[\w.]+", f"package {package}", code, count=1, flags=re.M)
    (activity.parent / name).write_text(code)

members = """
    // --- Dan (app/android/patch.py) ---
    private var danWebView: android.webkit.WebView? = null
    @Volatile private var danKeepRunning = true
    private var danAskedNotifications = false

    override fun onWebViewCreate(webView: android.webkit.WebView) {
        super.onWebViewCreate(webView)
        danWebView = webView
        // Text follows the phone's font-size setting.
        webView.settings.textZoom = (resources.configuration.fontScale * 100).toInt().coerceIn(80, 200)
        // Android lowers a hidden web view's renderer, which can then be paused or killed with
        // the screen off: keep it important while it is not visible too.
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            webView.setRendererPriorityPolicy(android.webkit.WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }
        webView.addJavascriptInterface(DanBridge(), "DanAndroid")
        DanService.attach(this, webView)
        danUnmuteFrom(intent)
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

        /** What Dan is doing: {keep, idleMin, voiceOn, speaking, busy, visible}. */
        @android.webkit.JavascriptInterface
        fun report(json: String) {
            danKeepRunning = try { org.json.JSONObject(json).optBoolean("keep", true) } catch (e: Exception) { true }
            if (danKeepRunning && !danAskedNotifications) {
                danAskedNotifications = true
                runOnUiThread {
                    if (android.os.Build.VERSION.SDK_INT >= 33 &&
                        checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 7)
                    }
                }
            }
            DanService.report(json)
        }

        /** A reminder came due: {title, lines}. A real notification with sound (DanReminders.kt). */
        @android.webkit.JavascriptInterface
        fun notifyReminder(json: String) { DanReminders.show(this@MainActivity, json) }

        /** Something needs the user: {id, kind, title, lines}. A real notification (DanNotifications.kt). */
        @android.webkit.JavascriptInterface
        fun showNotification(json: String): Boolean = DanNotifications.show(this@MainActivity, json)

        /** A card answered or expired: its notification (tag "approval:<id>") leaves the shade. */
        @android.webkit.JavascriptInterface
        fun cancelNotification(tag: String) { DanNotifications.cancel(this@MainActivity, tag) }

        /**
         * Sleep and wake (DanWake.kt, docs/voice-sleep.md): listen on the phone for "wake up Dan"
         * while Dan is asleep (on), or stop and give the microphone back to the page (off).
         * Returns whether it is listening.
         */
        @android.webkit.JavascriptInterface
        fun wakeListen(on: Boolean): Boolean = if (on) DanWake.start(this@MainActivity) else { DanWake.stop(); false }

        /** What the wake phrase listener costs on this phone, for Settings (JSON). */
        @android.webkit.JavascriptInterface
        fun wakeStats(): String = DanWake.stats()

        /**
         * Dan's hands, phase 1 (DanHands.kt, docs/phone-hands.md). handsCall runs one relay call
         * off this thread and answers through window.danHandsDone(id, json); the folder changes
         * only through the native picker (handsPick), never from the page.
         */
        @android.webkit.JavascriptInterface
        fun handsCall(id: String, json: String) {
            if (!Regex("^[A-Za-z0-9_-]{1,80}$").matches(id)) return
            DanHands.call(this@MainActivity, json) { out ->
                runOnUiThread {
                    danWebView?.evaluateJavascript(
                        "window.danHandsDone && window.danHandsDone(${org.json.JSONObject.quote(id)}, ${org.json.JSONObject.quote(out)})", null)
                }
            }
        }

        /** {enabled, stopped, apps:[{pkg,name,installed}]} for Settings and phone.control. */
        @android.webkit.JavascriptInterface
        fun handsState(): String = DanHands.state(this@MainActivity)

        /** The native "Dan's apps" picker. */
        @android.webkit.JavascriptInterface
        fun handsPick() { runOnUiThread { DanHands.pick(this@MainActivity) } }

        /** Android's Accessibility settings (switch the helper on or off). */
        @android.webkit.JavascriptInterface
        fun handsOpenSettings() { runOnUiThread { DanHands.openSettings(this@MainActivity) } }

        /** Resume after the stop bar: only through a native "Let Dan look again?" yes. */
        @android.webkit.JavascriptInterface
        fun handsResume() { runOnUiThread { DanHands.confirmResume(this@MainActivity) } }

        /** Something happened that counts as use (a reply arrived, the user spoke). */
        @android.webkit.JavascriptInterface
        fun touch() { DanService.touch() }

        /** Whether Android lets Dan run in the background without battery limits. */
        @android.webkit.JavascriptInterface
        fun batteryExempt(): Boolean {
            if (android.os.Build.VERSION.SDK_INT < 23) return true
            val pm = getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
            return pm.isIgnoringBatteryOptimizations(packageName)
        }

        /** Android's own "let this app run in the background?" prompt. */
        @android.webkit.JavascriptInterface
        fun askBatteryExemption() {
            if (android.os.Build.VERSION.SDK_INT < 23) return
            runOnUiThread {
                try {
                    startActivity(android.content.Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        android.net.Uri.parse("package:" + packageName)))
                } catch (e: Exception) {
                    android.util.Log.w("Dan", "battery prompt: " + e)
                    openAppSettings()
                }
            }
        }

        /** Dan's page in the phone's settings (Oppo/ColorOS keeps "background activity" there). */
        @android.webkit.JavascriptInterface
        fun openAppSettings() {
            runOnUiThread {
                try {
                    startActivity(android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        android.net.Uri.parse("package:" + packageName)))
                } catch (e: Exception) {
                    android.util.Log.w("Dan", "app settings: " + e)
                }
            }
        }
    }

    // The notification's Unmute opens the app (Android 14 lets the microphone start only then).
    private fun danUnmuteFrom(intent: android.content.Intent?) {
        if (intent?.getBooleanExtra(DanService.EXTRA_UNMUTE, false) == true) {
            intent.removeExtra(DanService.EXTRA_UNMUTE)
            DanService.tellPage("unmute")
        }
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        danUnmuteFrom(intent)
    }

    override fun onPause() {
        super.onPause()
        // Android pauses the web view in the background; with "keep Dan running" on, his
        // voice and the link keep going.
        if (danKeepRunning) danWebView?.onResume()
    }

    override fun onStop() {
        super.onStop()
        if (danKeepRunning) danWebView?.onResume()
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

# --- Sleep and wake: the wake phrase detector (DanWake.kt) ------------------------------------
# sherpa-onnx's Kotlin classes, from the jar app/android/wake/fetch.py puts in app/libs (with the
# model in assets/kws and the two native libraries in jniLibs/<abi>).
gradle = gen / "app" / "build.gradle.kts"
g = gradle.read_text()
dep = 'implementation(files("libs/sherpa-onnx-classes.jar"))'
if dep not in g:
    m = re.search(r"^dependencies\s*\{", g, re.M)
    assert m, "no dependencies block in app/build.gradle.kts"
    g = g[: m.end()] + "\n    " + dep + g[m.end():]
    gradle.write_text(g)
print("--- app/build.gradle.kts dependencies ---")
print(g[g.find("dependencies"):][:600])

# --- Dan's hands on the phone, phase 1 (DanHands.kt, docs/phone-hands.md) ---------------------
# An accessibility service that reads the screen of the apps in "Dan's apps" only (no taps yet),
# its config (res/xml/dan_hands.xml), and <queries> so the picker can list launchable apps
# (Android 11+ package visibility).
xml = manifest.read_text()
if "DanHands" not in xml:
    xml = xml.replace(
        "</application>",
        '        <service android:name=".DanHands" android:exported="false"\n'
        '            android:label="@string/dan_hands_label"\n'
        '            android:permission="android.permission.BIND_ACCESSIBILITY_SERVICE">\n'
        '            <intent-filter>\n'
        '                <action android:name="android.accessibilityservice.AccessibilityService" />\n'
        '            </intent-filter>\n'
        '            <meta-data android:name="android.accessibilityservice" android:resource="@xml/dan_hands" />\n'
        '        </service>\n    </application>',
        1,
    )
if "<queries>" not in xml:
    xml = xml.replace(
        "<application",
        '<queries>\n        <intent>\n            <action android:name="android.intent.action.MAIN" />\n'
        '            <category android:name="android.intent.category.LAUNCHER" />\n        </intent>\n'
        '    </queries>\n    <application',
        1,
    )
manifest.write_text(xml)
res = gen / "app" / "src" / "main" / "res"
(res / "xml").mkdir(parents=True, exist_ok=True)
(res / "xml" / "dan_hands.xml").write_text(
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<accessibility-service xmlns:android="http://schemas.android.com/apk/res/android"\n'
    '    android:description="@string/dan_hands_description"\n'
    # Window and content changes from the folder's apps only (DanHands.limitEvents), so a step
    # reads the screen as soon as the app goes quiet instead of after a fixed wait.
    '    android:accessibilityEventTypes="typeWindowStateChanged|typeWindowContentChanged|typeViewScrolled|typeViewTextChanged"\n'
    '    android:accessibilityFeedbackType="feedbackGeneric"\n'
    '    android:accessibilityFlags="flagReportViewIds"\n'
    '    android:canRetrieveWindowContent="true"\n'
    '    android:notificationTimeout="100" />\n'
)
(res / "values").mkdir(parents=True, exist_ok=True)
(res / "values" / "dan_hands_strings.xml").write_text(
    '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
    '    <string name="dan_hands_label">Dan\\\'s apps</string>\n'
    '    <string name="dan_hands_description">Lets Dan read the screen of the apps you put in Dan\\\'s apps '
    '(Settings in the Dan app), and only those, and tap, type and scroll in them when you ask. Dan presses Book, Pay, Order or Cancel only after you tap Yes in the phone\\\'s own box, never Sign in, Send or Delete, and never types passwords or codes. Never banking, UPI, '
    'Settings, the Play Store or messaging. A bar shows when Dan looks or acts; tap it to stop.</string>\n'
    '</resources>\n'
)
print("--- DanHands: manifest service, queries, res/xml/dan_hands.xml ---")
