package com.manjunathhari.dan

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.webkit.WebView
import java.lang.ref.WeakReference

/**
 * "Dan is here": keeps Dan speaking, listening (when voice is on) and connected with the
 * screen off. The rules live in DanAwake (unit-tested); this class only carries them out:
 * the ongoing notification and its actions, the foreground-service type, the CPU lock,
 * audio focus, and telling the page (window.danNative) what happened.
 *
 * Generated into the Android project by app/android/patch.py.
 */
class DanService : Service() {
    companion object {
        private const val TAG = "dan-awake"
        private const val CHANNEL = "dan-here"
        private const val NOTE_ID = 1
        const val ACTION_STOP = "com.manjunathhari.dan.STOP_SPEAKING"
        const val ACTION_MUTE = "com.manjunathhari.dan.MUTE"
        const val ACTION_DISCONNECT = "com.manjunathhari.dan.DISCONNECT"
        const val EXTRA_UNMUTE = "dan.unmute"

        val awake = DanAwake()
        private val main = Handler(Looper.getMainLooper())
        private var page: WeakReference<WebView>? = null
        private var running: DanService? = null
        private var app: Context? = null
        private var networkWatch: ConnectivityManager.NetworkCallback? = null

        fun now(): Long = SystemClock.elapsedRealtime()

        /** The activity hands over its web view so actions can reach the page. */
        fun attach(context: Context, webView: WebView) {
            app = context.applicationContext
            page = WeakReference(webView)
            watchNetwork(context.applicationContext)
        }

        /** Runs `window.danNative(action)` in the page. */
        fun tellPage(action: String) {
            main.post {
                try {
                    page?.get()?.evaluateJavascript("window.danNative && window.danNative(${org.json.JSONObject.quote(action)})", null)
                } catch (e: Exception) {
                    Log.w(TAG, "tell page: $e")
                }
            }
        }

        /** The page's report (DanAndroid.report): apply the rules. */
        fun report(json: String) {
            val j = try { org.json.JSONObject(json) } catch (e: Exception) { return }
            awake.report(
                now(),
                keepRunning = j.optBoolean("keep", true),
                idleMinutes = j.optInt("idleMin", 30),
                voiceOn = j.optBoolean("voiceOn", false),
                speaking = j.optBoolean("speaking", false),
                busy = j.optBoolean("busy", false),
                visible = j.optBoolean("visible", true),
            )
            main.post { sync() }
        }

        fun touch() { awake.touch(now()); main.post { sync() } }

        /** Start, update or stop the service to match the plan. Main thread. */
        fun sync() {
            val ctx = app ?: return
            val plan = awake.plan(now())
            val service = running
            if (plan.service && service == null) {
                val intent = Intent(ctx, DanService::class.java)
                try {
                    if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(intent) else ctx.startService(intent)
                } catch (e: Exception) {
                    // Android 12+ refuses to start one from the background; it starts the next
                    // time the app is on screen.
                    Log.w(TAG, "start: $e")
                }
            } else if (!plan.service && service != null) {
                service.stopSelf()
            } else {
                service?.follow(plan)
            }
        }

        /** The physical network the phone uses now (its id and kind), as last told to the page. */
        @Volatile private var lastNet: String? = null
        private val physical = HashMap<Network, NetworkCapabilities>()
        private var physicalWatch: ConnectivityManager.NetworkCallback? = null

        private fun kindOf(caps: NetworkCapabilities): String = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "mobile"
            else -> "other"
        }

        /** Which physical network carries the traffic: Wi-Fi before Ethernet before mobile data, working ones first. */
        private fun pickPhysical(): Pair<Network, String>? = synchronized(physical) {
            val rank = mapOf("wifi" to 0, "ethernet" to 1, "mobile" to 2, "other" to 3)
            physical.entries
                .sortedWith(compareBy({ if (it.value.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) 0 else 1 }, { rank[kindOf(it.value)] ?: 3 }))
                .firstOrNull()?.let { it.key to kindOf(it.value) }
        }

        private fun physicalChanged() {
            val now = pickPhysical() ?: return
            val key = "${now.first}:${now.second}"
            if (key == lastNet) return
            lastNet = key
            // A different network (even Wi-Fi to another Wi-Fi) reconnects the link; a change
            // of kind is kept in the error book (net.switch) by the app.
            tellPage("network:${now.second}")
        }

        private fun watchNetwork(ctx: Context) {
            if (networkWatch != null || Build.VERSION.SDK_INT < 24) return
            val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return
            // 1. A new default network reconnects the link at once. With a VPN (Tailscale) up,
            //    the default network is the VPN and stays the same while Wi-Fi and mobile data
            //    swap beneath it, so this alone misses those switches.
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) { tellPage("network") }
            }
            // 2. The physical networks (not VPNs): which one carries the traffic, and when it
            //    changes, whatever the VPN does on top.
            val phys = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val caps = cm.getNetworkCapabilities(network) ?: return
                    synchronized(physical) { physical[network] = caps }
                    physicalChanged()
                }
                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                    synchronized(physical) { physical[network] = caps }
                    physicalChanged()
                }
                override fun onLost(network: Network) {
                    synchronized(physical) { physical.remove(network) }
                    physicalChanged()
                }
            }
            try {
                cm.registerDefaultNetworkCallback(cb)
                networkWatch = cb
            } catch (e: Exception) {
                Log.w(TAG, "network watch: $e")
            }
            try {
                val request = NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                    .build()
                cm.registerNetworkCallback(request, phys)
                physicalWatch = phys
            } catch (e: Exception) {
                Log.w(TAG, "physical network watch: $e")
            }
        }
    }

    private var lock: PowerManager.WakeLock? = null
    private var focusRequest: AudioFocusRequest? = null
    private var micType = false
    private var lastText = ""
    private var resting = false
    private val ticker = object : Runnable {
        override fun run() {
            act(awake.tick(now()))
            follow(awake.plan(now()))
            main.postDelayed(this, 15_000)
        }
    }
    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        val t = now()
        val act = when (change) {
            AudioManager.AUDIOFOCUS_GAIN -> awake.focusGained(t)
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> awake.focusLost(t, transient = true, canDuck = true)
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> awake.focusLost(t, transient = true, canDuck = false)
            AudioManager.AUDIOFOCUS_LOSS -> awake.focusLost(t, transient = false, canDuck = false)
            else -> DanAwake.Act.NONE
        }
        act(act)
        follow(awake.plan(t))
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = this
        app = app ?: applicationContext
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "Dan is here", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Shown while Dan keeps running with the screen off"
                    setShowBadge(false)
                }
            )
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> { awake.stopped(); tellPage("stop") }
            ACTION_MUTE -> { awake.stopped(); tellPage("mute") }
            ACTION_DISCONNECT -> {
                awake.disconnect()
                tellPage("disconnect")
                stopSelf()
                return START_NOT_STICKY
            }
        }
        val plan = awake.plan(now())
        if (!plan.service) {
            // Started from a stale request: Android still needs startForeground before stopping.
            startInForeground(plan.copy(text = "Dan"), mic = false)
            stopSelf()
            return START_NOT_STICKY
        }
        startInForeground(plan, plan.mic)
        follow(plan)
        main.removeCallbacks(ticker)
        main.postDelayed(ticker, 15_000)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        main.removeCallbacks(ticker)
        if (resting) tellPage("wake")
        releaseLock()
        dropFocus()
        if (running === this) running = null
        super.onDestroy()
    }

    /** The app was swiped away from recent apps: Dan goes with it. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    // ── carrying out the plan ────────────────────────────────────────────────

    fun follow(plan: DanAwake.Plan) {
        if (!plan.service) { stopSelf(); return }
        if (plan.resting != resting) {
            resting = plan.resting
            // Resting closes the microphone in the page; waking opens it again.
            tellPage(if (resting) "rest" else "wake")
        }
        if (plan.mic != micType || plan.text != lastText) startInForeground(plan, plan.mic)
        if (plan.wakeLock) holdLock() else releaseLock()
        if (plan.wantFocus) {
            if (focusRequest == null) askFocus()
        } else if (awake.focus != DanAwake.Focus.PAUSED) {
            dropFocus()
        }
    }

    private fun startInForeground(plan: DanAwake.Plan, mic: Boolean) {
        val note = notification(plan)
        // The microphone type needs the permission (and, on Android 14, the app on screen when
        // it is first added); without it Dan keeps speaking under the media-playback type.
        val micOk = mic && checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                if (micOk) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                startForeground(NOTE_ID, note, type)
            } else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTE_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            } else {
                startForeground(NOTE_ID, note)
            }
            micType = micOk
        } catch (e: Exception) {
            Log.w(TAG, "foreground (mic=$micOk): $e")
            if (micOk) {
                try {
                    if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
                    else startForeground(NOTE_ID, note)
                } catch (e2: Exception) { Log.w(TAG, "foreground: $e2") }
            }
            micType = false
        }
        lastText = plan.text
        Log.i(TAG, "plan service=on mic=$micType lock=${plan.wakeLock} resting=${plan.resting} text=${plan.text}")
    }

    private fun notification(plan: DanAwake.Plan): Notification {
        val launch = packageManager.getLaunchIntentForPackage(packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
            ?: Intent()
        val open = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        fun action(name: String, code: Int) = PendingIntent.getService(
            this, code, Intent(this, DanService::class.java).setAction(name),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL)
            else @Suppress("DEPRECATION") Notification.Builder(this)
        builder
            .setContentTitle("Dan is here")
            .setContentText(plan.text)
            .setSmallIcon(applicationInfo.icon)
            .setContentIntent(open)
            .setOngoing(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
        @Suppress("DEPRECATION")
        builder.addAction(0, "Stop speaking", action(ACTION_STOP, 1))
        if (awake.voiceOn) {
            @Suppress("DEPRECATION")
            builder.addAction(0, "Mute", action(ACTION_MUTE, 2))
        } else {
            // Turning the microphone back on needs the app on screen (Android 14), so Unmute opens it.
            val unmute = PendingIntent.getActivity(
                this, 4, Intent(launch).putExtra(EXTRA_UNMUTE, true),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            @Suppress("DEPRECATION")
            builder.addAction(0, "Unmute", unmute)
        }
        @Suppress("DEPRECATION")
        builder.addAction(0, "Disconnect", action(ACTION_DISCONNECT, 3))
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return builder.build()
    }

    private fun holdLock() {
        val fresh = lock?.isHeld != true
        val l = lock ?: (getSystemService(POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dan:awake").apply { setReferenceCounted(false) }
        lock = l
        // A ceiling in case the app stops answering; the ticker renews it every 15 s.
        l.acquire(10 * 60_000L)
        if (fresh) Log.i(TAG, "wake lock held")
    }

    private fun releaseLock() {
        lock?.let { if (it.isHeld) { it.release(); Log.i(TAG, "wake lock released") } }
        lock = null
    }

    private fun askFocus() {
        if (Build.VERSION.SDK_INT < 26) return
        val am = getSystemService(AudioManager::class.java) ?: return
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            .setAcceptsDelayedFocusGain(true)
            // We duck ourselves (the page lowers Dan's voice), so Android tells us instead of
            // ducking on its own.
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener(focusListener, main)
            .build()
        focusRequest = request
        val result = am.requestAudioFocus(request)
        act(awake.focusRequested(now(),
            granted = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED,
            delayed = result == AudioManager.AUDIOFOCUS_REQUEST_DELAYED))
    }

    private fun dropFocus() {
        val request = focusRequest ?: return
        focusRequest = null
        if (Build.VERSION.SDK_INT >= 26) getSystemService(AudioManager::class.java)?.abandonAudioFocusRequest(request)
    }

    private fun act(act: DanAwake.Act) {
        when (act) {
            DanAwake.Act.NONE -> return
            DanAwake.Act.PAUSE -> tellPage("pause")
            DanAwake.Act.RESUME -> tellPage("resume")
            DanAwake.Act.STOP -> { tellPage("stop"); dropFocus() }
            DanAwake.Act.DUCK -> tellPage("duck")
            DanAwake.Act.UNDUCK -> tellPage("unduck")
        }
        Log.i(TAG, "focus: $act")
    }
}
