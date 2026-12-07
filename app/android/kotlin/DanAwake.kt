package com.manjunathhari.dan

/**
 * The rules for keeping Dan running with the screen off, with no Android calls in them so
 * they can be unit-tested on a plain JVM (app/android/awake-test). DanService asks [plan]
 * what to hold (the service, the microphone type, the CPU lock, audio focus) and feeds
 * audio-focus changes in; the page reports what Dan is doing through DanAndroid.report().
 *
 * - The service runs while "Keep Dan running with the screen off" is on, until Disconnect.
 *   Opening the app again after a Disconnect brings it back.
 * - The CPU lock is held only while the screen is off and Dan is not resting. Dan rests
 *   after [idleMs] with nothing happening (not speaking, no reply being written, app not on
 *   screen); resting also drops the microphone, so it is never on unseen for long.
 * - The microphone type (and the "listening" line in the notification) only while voice
 *   (hands-free listening) is on and Dan is not resting.
 * - Audio focus: a call or another app taking focus for a while pauses Dan; he carries on
 *   when it ends, or stops if it lasted longer than [pauseLimitMs]. A short sound (a
 *   navigation prompt) ducks him. Another app taking focus for good stops him.
 */
class DanAwake(
    var idleMs: Long = 30 * 60_000L,
    val pauseLimitMs: Long = 2 * 60_000L,
) {
    data class Plan(
        val service: Boolean,
        val mic: Boolean,
        val wakeLock: Boolean,
        val wantFocus: Boolean,
        val resting: Boolean,
        val text: String,
    )

    enum class Focus { NONE, HELD, PAUSED, DUCKED }
    enum class Act { NONE, PAUSE, RESUME, STOP, DUCK, UNDUCK }

    var keepRunning = false
        private set
    var disconnected = false
        private set
    var voiceOn = false
        private set
    var speaking = false
        private set
    var busy = false
        private set
    var visible = true
        private set
    var focus = Focus.NONE
        private set
    private var lastActive = 0L
    private var pausedAt = 0L

    /** What the page says, every time something changes (and every few seconds while hidden). */
    fun report(now: Long, keepRunning: Boolean, idleMinutes: Int, voiceOn: Boolean, speaking: Boolean, busy: Boolean, visible: Boolean) {
        if (visible && !this.visible) disconnected = false   // opened again after a Disconnect
        // In use until now if it was on screen (or speaking, or writing) up to this report.
        if (this.visible || this.speaking || this.busy) lastActive = now
        this.keepRunning = keepRunning
        this.idleMs = idleMinutes.coerceIn(1, 24 * 60) * 60_000L
        this.voiceOn = voiceOn
        this.speaking = speaking
        this.busy = busy
        this.visible = visible
        if (speaking || busy || visible) lastActive = now
        if (!speaking && focus != Focus.PAUSED) focus = Focus.NONE
    }

    /** Something happened that counts as use (a reply arrived, the user spoke). */
    fun touch(now: Long) { lastActive = now }

    /** The notification's Disconnect: everything off until the app is opened again. */
    fun disconnect() {
        disconnected = true
        focus = Focus.NONE
    }

    fun resting(now: Long): Boolean = !speaking && !busy && !visible && now - lastActive >= idleMs

    fun plan(now: Long): Plan {
        if (!keepRunning || disconnected) return Plan(false, false, false, false, false, "")
        val rest = resting(now)
        val mic = voiceOn && !rest
        val text = when {
            focus == Focus.PAUSED -> "Paused for your call"
            speaking -> if (mic) "Speaking · 🎙 listening" else "Speaking"
            busy -> if (mic) "Thinking · 🎙 listening" else "Thinking"
            rest -> "Resting. Open Dan to wake him"
            mic -> "🎙 Listening"
            else -> "Ready"
        }
        return Plan(service = true, mic = mic, wakeLock = !visible && !rest, wantFocus = speaking, resting = rest, text = text)
    }

    // ── audio focus ──────────────────────────────────────────────────────────

    /** The answer to a focus request made when Dan starts speaking. */
    fun focusRequested(now: Long, granted: Boolean, delayed: Boolean): Act = when {
        granted -> { focus = Focus.HELD; Act.NONE }
        delayed -> { focus = Focus.PAUSED; pausedAt = now; Act.PAUSE }   // a call is on: wait for it
        else -> Act.NONE                                                  // refused: speak anyway
    }

    fun focusLost(now: Long, transient: Boolean, canDuck: Boolean): Act {
        if (focus == Focus.NONE) return Act.NONE
        return when {
            canDuck -> { focus = Focus.DUCKED; Act.DUCK }
            transient -> {
                if (focus != Focus.PAUSED) pausedAt = now
                focus = Focus.PAUSED
                Act.PAUSE
            }
            else -> { focus = Focus.NONE; Act.STOP }
        }
    }

    fun focusGained(now: Long): Act {
        val was = focus
        focus = Focus.HELD
        return when (was) {
            Focus.PAUSED -> if (now - pausedAt <= pauseLimitMs) Act.RESUME else { focus = Focus.NONE; Act.STOP }
            Focus.DUCKED -> Act.UNDUCK
            else -> Act.NONE
        }
    }

    /** Called every few seconds by the service: a pause that went on too long ends speech. */
    fun tick(now: Long): Act {
        if (focus == Focus.PAUSED && now - pausedAt > pauseLimitMs) {
            focus = Focus.NONE
            return Act.STOP
        }
        return Act.NONE
    }

    /** Stop speaking (notification, mic tap, Mute): no focus to keep. */
    fun stopped() { focus = Focus.NONE }
}
