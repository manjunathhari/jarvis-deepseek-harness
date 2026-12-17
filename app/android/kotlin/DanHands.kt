package com.manjunathhari.dan

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.TextView
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Dan's hands on the phone (docs/phone-hands.md): an accessibility service that reads the screen
 * of the apps the user put in "Dan's apps", and nothing else. Phase 2: it also taps, types,
 * scrolls and goes back in them, but never presses a final button (book, pay, order, cancel,
 * send, sign in: DanHandsRules.isFinal) and never types on a login screen or in a password or
 * code box. Each step names an element by its number in Dan's last look of the same app, at
 * most a minute old, and the element must still say what it said then.
 *
 * Walls, all on the phone (the relay checks the folder again on its side):
 * - Android's own switch: the service does nothing until the user turns it on in
 *   Accessibility settings, and Android shows that it is on.
 * - The folder: package names in the "dan_hands" preferences, changed only from the native
 *   picker below (the web page cannot add an app by itself). Blocked apps (DanHandsRules) are
 *   never offered and are dropped if they somehow get in.
 * - Every call checks the app in front against the folder, at that moment, and refuses while
 *   the phone is locked. A password field's text is never sent.
 * - A bar at the top says "Dan is looking at X · Tap to stop" for a few seconds after each look;
 *   a tap stops Dan's hands until the user resumes in Settings.
 */
class DanHands : AccessibilityService() {
    companion object {
        private const val TAG = "dan-hands"
        private const val PREFS = "dan_hands"
        private const val KEY_APPS = "apps"
        private const val KEY_STOPPED = "stopped"
        private const val MAX_DEPTH = 30
        private const val BAR_MS = 6000L
        /** The band stays this long after Dan's last step, and longer at a money button. */
        private const val ACT_MS = 10_000L
        private const val MONEY_MS = 20_000L
        private const val OPEN_POLL_MS = 250L
        private const val OPEN_WAIT_MS = 3000L
        /** How long the numbers from one look may be used. */
        private const val REF_FRESH_MS = 60_000L
        /** How long a press waits for the app to change before reading the screen again. */
        private const val SETTLE_MS = 900L
        /** A step reads the screen once the app has been quiet this long (DanHandsRules.settled), at most [STEP_CAP_MS]. */
        private const val QUIET_MS = 250L
        private const val STEP_CAP_MS = 2500L
        /** A plan step waits at most this long for its expected words. */
        private const val EXPECT_CAP_MS = 4000L
        /** A whole plan stops after this long, whatever is left. */
        private const val RUN_MS = 20_000L
        /** Most steps (single or in plans) the phone takes in a minute, whatever the server sends. */
        private const val STEPS_PER_MINUTE = 60
        private val ACTIONS = setOf("tap", "type", "scroll", "back")

        /** When the folder app in front last told the helper it changed (onAccessibilityEvent). */
        @Volatile private var lastEventAt = 0L
        /** When each recent step was taken, for [STEPS_PER_MINUTE]. Only touched on [work]. */
        private val recentSteps = ArrayDeque<Long>()

        /** Room for [n] more steps this minute (and counts them), or false. */
        private fun budget(n: Int): Boolean {
            val now = System.currentTimeMillis()
            while (recentSteps.isNotEmpty() && now - recentSteps.first() > 60_000) recentSteps.removeFirst()
            if (recentSteps.size + n > STEPS_PER_MINUTE) return false
            repeat(n) { recentSteps.addLast(now) }
            return true
        }

        /** Waits on [work] until the app has settled after a step that started at [start] (or the cap). */
        private fun waitSettled(start: Long, capMs: Long = STEP_CAP_MS) {
            while (true) {
                val now = System.currentTimeMillis()
                if (DanHandsRules.settled(now, start, lastEventAt, quietMs = QUIET_MS, capMs = capMs)) return
                Thread.sleep(60)
            }
        }

        // Dan's last look, so a step can name an element by its number. Only touched on [work].
        private var seenPkg: String? = null
        private var seenAt = 0L
        private var seenNodes: List<AccessibilityNodeInfo> = emptyList()
        private var seenElements: List<DanHandsRules.Element> = emptyList()
        private var seenSecret = false
        /** The last look's whole-screen fingerprint (Phase A), so a step can be bound to it. */
        private var seenBase = ""
        // Where the last tap landed, or the money button it stopped at, for the edge (screen coordinates).
        private var tappedAt: Rect? = null
        private var stoppedAt: Rect? = null
        private var stoppedLabel = ""

        private fun forget() {
            seenPkg = null
            seenNodes = emptyList()
            seenElements = emptyList()
            seenSecret = false
            seenBase = ""
        }

        /**
         * The whole-screen fingerprint of the app in front now, read afresh without disturbing the
         * numbers from the last look (Phase A snapshot binding). Empty when the screen can't be read.
         */
        private fun currentBase(hands: DanHands): String {
            val root = hands.rootInActiveWindow ?: return ""
            val els = mutableListOf<DanHandsRules.Element>()
            hands.walkScreen(root, els)
            return if (els.isEmpty()) "" else DanHandsRules.baseHash(els)
        }

        @Volatile var live: DanHands? = null
        private val work = Executors.newSingleThreadScheduledExecutor()
        private val main = Handler(Looper.getMainLooper())

        private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        /** The app's name as the launcher shows it, or null when it is not installed. */
        fun label(ctx: Context, pkg: String): String? = try {
            val pm = ctx.packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        } catch (e: PackageManager.NameNotFoundException) {
            null
        }

        /** The folder's packages, blocked ones dropped. */
        fun folder(ctx: Context): List<String> {
            val raw = prefs(ctx).getString(KEY_APPS, "") ?: ""
            return raw.split('\n').map { it.trim() }.filter { it.isNotEmpty() }.distinct().filter {
                DanHandsRules.blockReason(it, label(ctx, it) ?: "", ctx.packageName) == null
            }.take(40)
        }

        private fun saveFolder(ctx: Context, pkgs: List<String>) {
            prefs(ctx).edit().putString(KEY_APPS, pkgs.joinToString("\n")).apply()
            live?.limitEvents()
        }

        fun stopped(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_STOPPED, false)

        fun setStopped(ctx: Context, on: Boolean) {
            prefs(ctx).edit().putBoolean(KEY_STOPPED, on).apply()
            DanService.tellPage("hands")
        }

        /** For Settings and phone.control: {enabled, stopped, apps:[{pkg,name,installed}]}. */
        fun state(ctx: Context): String {
            val apps = folder(ctx).joinToString(",") { pkg ->
                val name = label(ctx, pkg)
                "{\"pkg\":${DanHandsRules.quote(pkg)},\"name\":${DanHandsRules.quote(name ?: pkg)},\"installed\":${name != null}}"
            }
            return "{\"enabled\":${live != null},\"stopped\":${stopped(ctx)},\"apps\":[$apps]}"
        }

        /** Launchable apps that may go in the folder, by name. */
        private fun choosable(ctx: Context): List<Pair<String, String>> {
            val pm = ctx.packageManager
            val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            return pm.queryIntentActivities(launcher, 0).map { it.activityInfo.packageName }.distinct()
                .mapNotNull { pkg ->
                    val name = label(ctx, pkg) ?: return@mapNotNull null
                    if (DanHandsRules.blockReason(pkg, name, ctx.packageName) != null) null else pkg to name
                }.sortedBy { it.second.lowercase() }
        }

        /** The native picker: the only way apps get into the folder. Call on the UI thread. */
        fun pick(activity: android.app.Activity) {
            val apps = choosable(activity)
            val now = folder(activity).toSet()
            val chosen = BooleanArray(apps.size) { apps[it].first in now }
            AlertDialog.Builder(activity)
                .setTitle("Dan's apps")
                .setMultiChoiceItems(apps.map { it.second }.toTypedArray(), chosen) { _, i, on -> chosen[i] = on }
                .setPositiveButton("Save") { _, _ ->
                    val keep = apps.indices.filter { chosen[it] }.map { apps[it].first }.take(40)
                    saveFolder(activity, keep)
                    DanService.tellPage("hands")
                }
                .setNegativeButton("Cancel", null)
                .show()
        }

        /** "Let Dan look again?": a native yes, so nothing but the user undoes the stop bar. UI thread. */
        fun confirmResume(activity: android.app.Activity) {
            if (!stopped(activity)) return
            AlertDialog.Builder(activity)
                .setTitle("Let Dan look again?")
                .setMessage("Dan may read the screens of the apps in Dan's apps again when you ask.")
                .setPositiveButton("Let Dan look") { _, _ -> setStopped(activity, false) }
                .setNegativeButton("Not now", null)
                .show()
        }

        /** Android's Accessibility settings, where the user switches the helper on or off. */
        fun openSettings(ctx: Context) {
            try {
                ctx.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (e: Exception) {
                Log.w(TAG, "accessibility settings: $e")
            }
        }

        private fun fail(code: String) = "{\"ok\":false,\"error\":${DanHandsRules.quote(code)}}"
        private fun done(text: String) = "{\"ok\":true,\"text\":${DanHandsRules.quote(text)}}"

        /**
         * One call from the relay: {"tool":"apps"|"look"|"open"|"tap"|"type"|"scroll"|"back"|"press",
         * "app"?,"ref"?,"text"?,"dir"?}. Runs off the page's thread; [answer] gets {"ok",text|error}.
         */
        fun call(ctx: Context, json: String, answer: (String) -> Unit) {
            val app = ctx.applicationContext
            work.execute { guarded(answer) { handle(app, json, answer) } }
        }

        /** Runs [step]; a crash answers BAD_CALL instead of leaving the relay waiting. */
        private inline fun guarded(noinline answer: (String) -> Unit, step: () -> Unit) {
            try { step() } catch (e: Exception) {
                Log.w(TAG, "call: $e")
                answer(fail("BAD_CALL"))
            }
        }

        private fun normal(s: String) = s.trim().lowercase().replace(Regex("\\s+"), " ")

        /** The checks every look and open start with, or the refusal code. */
        private fun refusal(ctx: Context): String? {
            if (live == null) return "OFF"
            if (stopped(ctx)) return "STOPPED"
            val keyguard = ctx.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
            if (keyguard.isKeyguardLocked) return "LOCKED"
            return null
        }

        private fun handle(ctx: Context, json: String, answer: (String) -> Unit) {
            val req = try { org.json.JSONObject(json) } catch (e: Exception) { answer(fail("BAD_CALL")); return }
            val tool = req.optString("tool")
            val app = req.optString("app", "").trim()
            // While the phone's own yes box is up, nothing else moves on the screen under it.
            if (asking.get()) { answer(fail("ASKING")); return }
            if (tool == "apps") {
                refusal(ctx)?.let { answer(fail(it)); return }
                val list = folder(ctx).joinToString(",") { pkg ->
                    val name = label(ctx, pkg)
                    "{\"name\":${DanHandsRules.quote(name ?: pkg)},\"pkg\":${DanHandsRules.quote(pkg)},\"installed\":${name != null}}"
                }
                answer(done("[$list]"))
                return
            }
            if (tool in ACTIONS) { act(ctx, tool, req, answer); return }
            if (tool == "run") { runPlan(ctx, req, answer); return }
            if (tool == "press") { press(ctx, req, answer); return }
            if (tool != "look" && tool != "open") { answer(fail("BAD_CALL")); return }
            refusal(ctx)?.let { answer(fail(it)); return }
            // The app Dan named, matched by its name as the phone shows it.
            val named: String? = if (app.isEmpty()) null else {
                folder(ctx).firstOrNull { normal(label(ctx, it) ?: it) == normal(app) }
                    ?: run { answer(fail("UNKNOWN_APP")); return }
            }
            if (tool == "look") { answer(lookNow(ctx, named)); return }
            val pkg = named ?: run { answer(fail("BAD_CALL")); return }
            val launch = ctx.packageManager.getLaunchIntentForPackage(pkg) ?: run { answer(fail("NOT_INSTALLED")); return }
            try {
                ctx.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (e: Exception) {
                Log.w(TAG, "open: $e")
                answer(fail("NOT_OPENED"))
                return
            }
            waitForFront(ctx, pkg, System.currentTimeMillis() + OPEN_WAIT_MS, answer)
        }

        /** After an open: look once [pkg] is in front, checking every 250 ms without holding the thread. */
        private fun waitForFront(ctx: Context, pkg: String, until: Long, answer: (String) -> Unit) {
            work.schedule(Runnable {
                guarded(answer) {
                    val front = live?.rootInActiveWindow?.packageName?.toString()
                    when {
                        refusal(ctx) != null -> answer(fail(refusal(ctx)!!))
                        front == pkg -> {
                            // Let the first screen draw before reading it.
                            work.schedule(Runnable { guarded(answer) { answer(lookNow(ctx, pkg)) } }, 400, TimeUnit.MILLISECONDS)
                        }
                        System.currentTimeMillis() >= until -> answer(lookNow(ctx, pkg))
                        else -> waitForFront(ctx, pkg, until, answer)
                    }
                }
            }, OPEN_POLL_MS, TimeUnit.MILLISECONDS)
        }

        private fun lookNow(ctx: Context, named: String?, did: String = ""): String {
            refusal(ctx)?.let { return fail(it) }
            val hands = live ?: return fail("OFF")
            return hands.look(ctx, named, did)
        }

        /** One step in the app Dan last looked at; answers with the screen after it. */
        private fun act(ctx: Context, tool: String, req: org.json.JSONObject, answer: (String) -> Unit) {
            refusal(ctx)?.let { answer(fail(it)); return }
            val hands = live ?: run { answer(fail("OFF")); return }
            val pkg = seenPkg
            if (pkg == null || System.currentTimeMillis() - seenAt > REF_FRESH_MS) { answer(fail("LOOK_FIRST")); return }
            // The app in front, checked against the folder as it is now.
            val front = hands.rootInActiveWindow?.packageName?.toString()
            if (front == null || front !in folder(ctx) ||
                DanHandsRules.blockReason(front, label(ctx, front) ?: "", ctx.packageName) != null) {
                answer(fail("NOT_IN_FOLDER")); return
            }
            if (front != pkg) { answer(fail("LOOK_FIRST")); return }
            // Phase A: the step was planned against a screen with this fingerprint; if the screen is
            // not that any more, do nothing and let Dan look again (closes the plan-vs-tap gap).
            val wantBase = req.optString("base", "")
            if (wantBase.isNotEmpty() && currentBase(hands) != wantBase) { answer(fail("SNAPSHOT_CHANGED")); return }
            if (!budget(1)) { answer(fail("TOO_FAST")); return }
            val started = System.currentTimeMillis()
            val refused: String? = when (tool) {
                "back" -> if (hands.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)) null else "NOT_DONE"
                "scroll" -> scroll(req)
                "tap" -> tap(req)
                "type" -> type(req)
                else -> "BAD_CALL"
            }
            if (refused == "FINAL_BUTTON") {
                val at = stoppedAt
                val what = stoppedLabel.ifEmpty { "that button" }
                main.post { hands.showBar("Your turn: tap \u201c$what\u201d · Tap here to stop Dan", DanEdge.Mode.ACT, money = at) }
            }
            if (refused != null) { answer(fail(refused)); return }
            // The numbers from that look are used up: the screen has moved.
            forget()
            val name = label(ctx, pkg) ?: pkg
            val ringAt = if (tool == "tap") tappedAt else null
            main.post { hands.showBar("Dan is using $name · Tap to stop", DanEdge.Mode.ACT, ring = ringAt) }
            // Read the screen once the app has gone quiet, not after a fixed wait.
            waitSettled(started)
            answer(after(ctx, tool))
        }

        /**
         * A short plan (`phone_run`, docs/phone-hands.md "Short plans"): up to five steps in the app
         * Dan last looked at, run here without asking the server between them. Before every step the
         * phone checks everything a single step checks (helper on, not stopped, unlocked, the same
         * folder app in front, not a final button, typing rules) on a fresh read of the whole screen,
         * finds the step's element by its number (first step) or its exact words (exactly one match),
         * and after it waits for the app to go quiet and, when the step names them, for its expected
         * words. The first thing that does not hold stops the run; the answer is the screen as it is
         * then, with a log of each step's outcome. Final buttons stop the run like a single tap:
         * those go through phone_confirm_tap and the user's yes.
         */
        private fun runPlan(ctx: Context, req: org.json.JSONObject, answer: (String) -> Unit) {
            refusal(ctx)?.let { answer(fail(it)); return }
            val hands = live ?: run { answer(fail("OFF")); return }
            val pkg = seenPkg
            if (pkg == null || System.currentTimeMillis() - seenAt > REF_FRESH_MS) { answer(fail("LOOK_FIRST")); return }
            val arr = req.optJSONArray("steps") ?: run { answer(fail("BAD_PLAN")); return }
            val steps = (0 until arr.length()).map { i ->
                val o = arr.optJSONObject(i) ?: run { answer(fail("BAD_PLAN")); return }
                DanHandsRules.PlanStep(
                    action = o.optString("do"), ref = o.optInt("ref", 0), find = o.optString("find", ""),
                    text = o.optString("text", ""), dir = o.optString("dir", ""), expect = o.optString("expect", ""),
                )
            }
            DanHandsRules.planRefusal(steps)?.let { answer(fail(it)); return }
            // Phase A: bind the plan to the screen it was planned against (see act()).
            val wantBase = req.optString("base", "")
            if (wantBase.isNotEmpty() && currentBase(hands) != wantBase) { answer(fail("SNAPSHOT_CHANGED")); return }
            if (!budget(steps.size)) { answer(fail("TOO_FAST")); return }
            val name = label(ctx, pkg) ?: pkg
            val began = System.currentTimeMillis()
            val log = mutableListOf<Triple<Int, String, String?>>()
            for ((i, step) in steps.withIndex()) {
                val stop = stepOfPlan(ctx, hands, pkg, step, i == 0, began)
                log.add(Triple(i + 1, step.action, stop))
                if (stop != null) {
                    if (stop == "FINAL_BUTTON") {
                        val at = stoppedAt
                        val what = stoppedLabel.ifEmpty { "that button" }
                        main.post { hands.showBar("Your turn: tap \u201c$what\u201d · Tap here to stop Dan", DanEdge.Mode.ACT, money = at) }
                    }
                    break
                }
                main.post { hands.showBar("Dan is using $name · Tap to stop", DanEdge.Mode.ACT, ring = if (step.action == "tap") tappedAt else null) }
            }
            answer(afterRun(ctx, DanHandsRules.ranJson(log)))
        }

        /** One step of a plan, every wall checked again on a fresh read; null when it went as planned, else why it stopped. */
        private fun stepOfPlan(ctx: Context, hands: DanHands, pkg: String, step: DanHandsRules.PlanStep, first: Boolean, began: Long): String? {
            if (System.currentTimeMillis() - began > RUN_MS) return "RUN_TIMEOUT"
            refusal(ctx)?.let { return it }
            val front = hands.rootInActiveWindow?.packageName?.toString()
            if (front == null || front !in folder(ctx) ||
                DanHandsRules.blockReason(front, label(ctx, front) ?: "", ctx.packageName) != null) return "NOT_IN_FOLDER"
            if (front != pkg) return "NOT_IN_FRONT"
            // The first step may use a number from Dan's last look; every other step reads the screen afresh.
            val usesSeen = first && step.ref > 0 && seenPkg == pkg && System.currentTimeMillis() - seenAt <= REF_FRESH_MS
            if (!usesSeen) hands.refresh(ctx, pkg)?.let { return it }
            val ref = when {
                step.action == "back" -> 0
                step.ref > 0 -> if (usesSeen) step.ref else return "LOOK_FIRST"
                step.find.isNotEmpty() -> {
                    val hits = DanHandsRules.findMatches(seenElements, step.find, editable = step.action == "type")
                    when (hits.size) {
                        0 -> return "NOT_FOUND"
                        1 -> hits[0] + 1
                        else -> return "AMBIGUOUS"
                    }
                }
                else -> 0
            }
            val args = org.json.JSONObject()
            if (ref > 0) args.put("ref", ref)
            if (step.text.isNotEmpty()) args.put("text", step.text)
            if (step.dir.isNotEmpty()) args.put("dir", step.dir)
            val started = System.currentTimeMillis()
            val refused: String? = when (step.action) {
                "back" -> if (hands.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)) null else "NOT_DONE"
                "scroll" -> scroll(args)
                "tap" -> tap(args)
                "type" -> type(args)
                else -> "BAD_PLAN"
            }
            if (refused != null) return refused
            forget()
            waitSettled(started)
            if (step.expect.isEmpty()) return null
            // The screen this step should lead to: its words must show AND the screen must be stable
            // (two reads in a row with the same fingerprint), read afresh, before the cap. A screen
            // still drawing or animating keeps changing its fingerprint, so it counts as not-settled
            // until it stops, never a tap on a half-drawn screen (Phase A stricter settle).
            var prevBase = ""
            while (true) {
                val now = System.currentTimeMillis()
                if (hands.refresh(ctx, pkg) == null) {
                    val base = seenBase
                    val met = DanHandsRules.expectMet(seenElements, step.expect)
                    forget()
                    if (met && base.isNotEmpty() && base == prevBase) return null
                    prevBase = base
                } else {
                    forget()
                    prevBase = ""
                }
                if (now - started >= EXPECT_CAP_MS || now - began > RUN_MS) return "UNEXPECTED"
                Thread.sleep(200)
            }
        }

        /** The screen after a plan, with its step log; when the screen can't be read, the log and why. */
        private fun afterRun(ctx: Context, ran: String): String {
            refusal(ctx)?.let { return done("{\"did\":\"run\",\"ran\":$ran,\"after\":${DanHandsRules.quote(it)}}") }
            val hands = live ?: return done("{\"did\":\"run\",\"ran\":$ran,\"after\":\"OFF\"}")
            val out = hands.look(ctx, null, "run", ran)
            val code = try {
                val o = org.json.JSONObject(out)
                if (o.optBoolean("ok")) return out
                o.optString("error", "BAD_CALL")
            } catch (e: Exception) { "BAD_CALL" }
            return done("{\"did\":\"run\",\"ran\":$ran,\"after\":${DanHandsRules.quote(code)}}")
        }

        /** How long the phone's own yes box waits before it counts as a no. */
        private const val YES_MS = 60_000L
        /** True while the yes box is on screen (one at a time). */
        private val asking = java.util.concurrent.atomic.AtomicBoolean(false)

        /**
         * Phase 3: a final button (book, order, pay, cancel) in the app Dan last looked at, only on
         * the user's yes in a box the phone itself shows (Dan's server cannot answer it). The box
         * names the app, the button and the prices on screen; after the yes the button must still
         * say the same and the prices must not have changed, or nothing is tapped. Sign-in, codes,
         * deleting, sending and wallet top-ups stay the user's even with a yes (USER_ONLY).
         */
        private fun press(ctx: Context, req: org.json.JSONObject, answer: (String) -> Unit) {
            refusal(ctx)?.let { answer(fail(it)); return }
            val hands = live ?: run { answer(fail("OFF")); return }
            val pkg = seenPkg
            if (pkg == null || System.currentTimeMillis() - seenAt > REF_FRESH_MS) { answer(fail("LOOK_FIRST")); return }
            val front = hands.rootInActiveWindow?.packageName?.toString()
            if (front == null || front !in folder(ctx) ||
                DanHandsRules.blockReason(front, label(ctx, front) ?: "", ctx.packageName) != null) {
                answer(fail("NOT_IN_FOLDER")); return
            }
            if (front != pkg) { answer(fail("LOOK_FIRST")); return }
            // Phase A: the yes box is planned against this screen; refuse if it already moved.
            val wantBase = req.optString("base", "")
            if (wantBase.isNotEmpty() && currentBase(hands) != wantBase) { answer(fail("SNAPSHOT_CHANGED")); return }
            val ref = req.optInt("ref", 0)
            val (node, why) = seen(ref)
            if (node == null) { answer(fail(why ?: "GONE")); return }
            val target = up(node) { it.isClickable } ?: run { answer(fail("NOT_TAPPABLE")); return }
            if (target.packageName?.toString() != pkg) { answer(fail("NOT_IN_FOLDER")); return }
            val words = wordsIn(node) + wordsIn(target)
            if (!DanHandsRules.isFinal(words)) { answer(fail("NOT_FINAL")); return }
            if (DanHandsRules.isUserOnly(words)) { answer(fail("USER_ONLY")); return }
            if (!target.isEnabled) { answer(fail("TURNED_OFF")); return }
            val button = (wordsIn(target).firstOrNull { !it.isNullOrBlank() && !it.contains(":id/") } ?: "that button")
                .replace(Regex("\\s+"), " ").trim().take(60)
            val onButton = DanHandsRules.prices(wordsIn(target))
            val shown = DanHandsRules.prices(seenElements.flatMap { listOf(it.text, it.desc) })
            val name = label(ctx, pkg) ?: pkg
            val note = DanHandsRules.note(req.optString("note", ""))
            val bounds = Rect().also { target.getBoundsInScreen(it) }
            // The button exactly as the user is asked about it: all its words, its view id and kind.
            val asked = DanHandsRules.ButtonId(wordsIn(target).map { it ?: "" }, target.viewIdResourceName ?: "", target.className?.toString() ?: "")
            if (!asking.compareAndSet(false, true)) { answer(fail("ASKING")); return }
            // One decision only: Yes, No or the minute running out, whichever comes first; the
            // answer goes out once, after the tap when it was Yes (DanHandsRules.Decision).
            val decision = DanHandsRules.Decision()
            val once = java.util.concurrent.atomic.AtomicBoolean(false)
            val reply = { out: String -> if (once.compareAndSet(false, true)) { asking.set(false); answer(out) } }
            main.post {
                try {
                    hands.showBar("Dan is asking you · Tap to stop", DanEdge.Mode.ACT, money = bounds)
                    val lines = mutableListOf("Tap \u201c$button\u201d in $name?")
                    if (onButton.isNotEmpty()) lines.add("On the button: ${onButton.joinToString(", ")}")
                    val others = shown.filter { it !in onButton }.distinct().take(6)
                    if (others.isNotEmpty()) lines.add("Other prices on screen: ${others.joinToString(", ")}")
                    if (note.isNotEmpty()) lines.add("Dan says: $note")
                    val dialog = AlertDialog.Builder(hands, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                        .setTitle("Dan wants to tap a final button")
                        .setMessage(lines.joinToString("\n"))
                        .setCancelable(true)
                        .create()
                    val timeout = Runnable {
                        if (decision.take(DanHandsRules.Decision.Kind.TIMEOUT)) {
                            try { dialog.dismiss() } catch (e: Exception) { Log.w(TAG, "yes box: $e") }
                            reply(fail("NO_ANSWER"))
                        }
                    }
                    dialog.setButton(android.content.DialogInterface.BUTTON_POSITIVE, "Yes, tap it") { _, _ ->
                        if (decision.take(DanHandsRules.Decision.Kind.YES)) {
                            main.removeCallbacks(timeout)
                            work.execute { guarded(reply) { reply(pressNow(ctx, pkg, ref, shown, asked)) } }
                        }
                    }
                    dialog.setButton(android.content.DialogInterface.BUTTON_NEGATIVE, "No") { _, _ ->
                        if (decision.take(DanHandsRules.Decision.Kind.NO)) { main.removeCallbacks(timeout); reply(fail("DECLINED")) }
                    }
                    dialog.setOnCancelListener {
                        if (decision.take(DanHandsRules.Decision.Kind.NO)) { main.removeCallbacks(timeout); reply(fail("DECLINED")) }
                    }
                    dialog.window?.setType(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY)
                    dialog.show()
                    main.postDelayed(timeout, YES_MS)
                } catch (e: Exception) {
                    Log.w(TAG, "yes box: $e")
                    reply(fail("NOT_DONE"))
                }
            }
        }

        /** After the yes: the same app, the same button saying the same, the same prices; then tap. */
        private fun pressNow(ctx: Context, pkg: String, ref: Int, shown: List<String>, asked: DanHandsRules.ButtonId): String {
            refusal(ctx)?.let { return fail(it) }
            val hands = live ?: return fail("OFF")
            // The yes box was ours and has just closed: give the app's window a moment to be in front again.
            var root = hands.rootInActiveWindow
            var tries = 0
            while ((root == null || root.packageName?.toString() == ctx.packageName) && tries++ < 6) {
                Thread.sleep(150)
                root = hands.rootInActiveWindow
            }
            if (root == null) return fail("GONE")
            if (root.packageName?.toString() != pkg || pkg !in folder(ctx)) return fail("NOT_IN_FOLDER")
            val (node, why) = seen(ref)
            if (node == null) return fail(why ?: "GONE")
            val target = up(node) { it.isClickable } ?: return fail("NOT_TAPPABLE")
            if (target.packageName?.toString() != pkg) return fail("NOT_IN_FOLDER")
            // The whole button, not only the numbered item, must be the one the box named.
            val now = DanHandsRules.ButtonId(wordsIn(target).map { it ?: "" }, target.viewIdResourceName ?: "", target.className?.toString() ?: "")
            if (now != asked) return fail("CHANGED")
            val words = wordsIn(node) + wordsIn(target)
            if (!DanHandsRules.isFinal(words) || DanHandsRules.isUserOnly(words)) return fail("CHANGED")
            // The fare check: every price on the screen now, against the ones the user saw.
            val els = mutableListOf<DanHandsRules.Element>()
            hands.walkScreen(root, els)
            if (DanHandsRules.prices(els.flatMap { listOf(it.text, it.desc) }) != shown) return fail("PRICE_CHANGED")
            if (!target.isEnabled) return fail("TURNED_OFF")
            tappedAt = Rect().also { target.getBoundsInScreen(it) }
            if (!target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return fail("NOT_DONE")
            forget()
            val name = label(ctx, pkg) ?: pkg
            main.post { hands.showBar("Dan is using $name · Tap to stop", DanEdge.Mode.ACT, ring = tappedAt) }
            Thread.sleep(SETTLE_MS)
            return after(ctx, "press")
        }

        /** The screen after a step; when it can't be read the step still happened, so say that. */
        private fun after(ctx: Context, tool: String): String {
            val out = lookNow(ctx, null, tool)
            val code = try {
                val o = org.json.JSONObject(out)
                if (o.optBoolean("ok")) return out
                o.optString("error", "BAD_CALL")
            } catch (e: Exception) { "BAD_CALL" }
            return done("{\"did\":${DanHandsRules.quote(tool)},\"after\":${DanHandsRules.quote(code)}}")
        }

        /** The element numbered [ref] in the last look, still on screen and saying the same, or why not. */
        private fun seen(ref: Int): Pair<AccessibilityNodeInfo?, String?> {
            val i = ref - 1
            if (i !in seenNodes.indices) return null to "NO_SUCH_ITEM"
            val node = seenNodes[i]
            if (!node.refresh() || !node.isVisibleToUser) return null to "GONE"
            val was = seenElements[i]
            val now = elementOf(node, false)
            if (now == null || now.role != was.role || now.text != was.text || now.desc != was.desc) return null to "CHANGED"
            return node to null
        }

        /** [node] or the nearest of its parents that does [test] (a label inside a button taps the button). */
        private fun up(node: AccessibilityNodeInfo, test: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
            var n: AccessibilityNodeInfo? = node
            repeat(6) {
                val cur = n ?: return null
                if (test(cur)) return cur
                n = cur.parent
            }
            return null
        }

        /** The words of [node] and everything inside it, for the final-button check. */
        private fun wordsIn(node: AccessibilityNodeInfo, out: MutableList<String?> = mutableListOf(), depth: Int = 0): MutableList<String?> {
            if (depth > 8 || out.size > 120) return out
            out.add(node.text?.toString())
            out.add(node.contentDescription?.toString())
            out.add(node.viewIdResourceName)
            for (i in 0 until node.childCount) node.getChild(i)?.let { wordsIn(it, out, depth + 1) }
            return out
        }

        private fun tap(req: org.json.JSONObject): String? {
            val (node, why) = seen(req.optInt("ref", 0))
            if (node == null) return why
            val target = up(node) { it.isClickable } ?: return "NOT_TAPPABLE"
            if (target.packageName?.toString() != seenPkg) return "NOT_IN_FOLDER"
            val bounds = Rect().also { target.getBoundsInScreen(it) }
            if (DanHandsRules.isFinal(wordsIn(node) + wordsIn(target))) {
                stoppedAt = bounds
                stoppedLabel = (wordsIn(target).firstOrNull { !it.isNullOrBlank() && !it.contains(":id/") } ?: "").replace(Regex("\\s+"), " ").trim().take(40)
                return "FINAL_BUTTON"
            }
            if (!target.isEnabled) return "TURNED_OFF"
            tappedAt = bounds
            return if (target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) null else "NOT_DONE"
        }

        private fun type(req: org.json.JSONObject): String? {
            val text = req.optString("text", "")
            DanHandsRules.typeRefusal(text)?.let { return it }
            // Nothing is typed on a screen that asks for a password: that is a sign-in.
            if (seenSecret) return "LOGIN_SCREEN"
            val (node, why) = seen(req.optInt("ref", 0))
            if (node == null) return why
            if (!node.isEditable) return "NOT_A_FIELD"
            val hint = if (android.os.Build.VERSION.SDK_INT >= 26) node.hintText else null
            if (node.isPassword || DanHandsRules.looksLikeCode(node.text, node.contentDescription, hint, node.viewIdResourceName)) return "SECRET_FIELD"
            val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
            node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
            return if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) null else "NOT_DONE"
        }

        private fun scroll(req: org.json.JSONObject): String? {
            val action = when (req.optString("dir", "down")) {
                "down" -> AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                "up" -> AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                else -> return "BAD_CALL"
            }
            val ref = req.optInt("ref", 0)
            val target = if (ref > 0) {
                val (node, why) = seen(ref)
                if (node == null) return why
                up(node) { it.isScrollable } ?: return "NOT_SCROLLABLE"
            } else {
                seenNodes.firstOrNull { it.refresh() && it.isVisibleToUser && it.isScrollable } ?: return "NOT_SCROLLABLE"
            }
            if (target.packageName?.toString() != seenPkg) return "NOT_IN_FOLDER"
            return if (target.performAction(action)) null else "AT_END"
        }

        /**
         * How the phone describes [node] to Dan (DanHandsRules.element). [ancestorClickable] is
         * true when a parent of the node is clickable, so a tap on the node lands on that parent:
         * the node is then marked tappable, matching what a tap actually does (up to a clickable
         * parent). A tappable node with no words of its own borrows a short label from inside it.
         */
        private fun elementOf(node: AccessibilityNodeInfo, ancestorClickable: Boolean): DanHandsRules.Element? {
            val tappable = node.isClickable || ancestorClickable
            val hint = if (android.os.Build.VERSION.SDK_INT >= 26) node.hintText else null
            val bare = tappable && node.text.isNullOrBlank() && node.contentDescription.isNullOrBlank() && hint.isNullOrBlank()
            return DanHandsRules.element(
                node.className?.toString(), node.text, node.contentDescription, hint,
                node.viewIdResourceName, tappable, node.isEditable, node.isCheckable, node.isChecked,
                node.isScrollable, node.isSelected, node.isEnabled, node.isPassword,
                if (bare) innerLabel(node) else "",
            )
        }

        /** A short label for a word-less tap target, from the first words inside it (never a secret). */
        private fun innerLabel(node: AccessibilityNodeInfo, depth: Int = 0): String {
            if (depth > 3) return ""
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: continue
                if (child.isPassword || child.isEditable) continue
                val words = child.text?.toString()?.trim().orEmpty().ifEmpty { child.contentDescription?.toString()?.trim().orEmpty() }
                if (words.isNotEmpty()) return words.take(60)
                val deeper = innerLabel(child, depth + 1)
                if (deeper.isNotEmpty()) return deeper
            }
            return ""
        }
    }

    private var bar: TextView? = null
    private var edge: DanEdge? = null
    private val hideBar = Runnable { removeBar() }

    override fun onServiceConnected() {
        super.onServiceConnected()
        live = this
        limitEvents()
        DanService.tellPage("hands")
    }

    /** Only notes when a folder app last changed, so a step can read the screen as soon as it settles. */
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        lastEventAt = System.currentTimeMillis()
    }

    override fun onInterrupt() {}

    override fun onUnbind(intent: Intent?): Boolean {
        live = null
        main.post { removeBar() }
        DanService.tellPage("hands")
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        live = null
        main.post { removeBar() }
        super.onDestroy()
    }

    /** Events only from the folder's apps (only a filter: the real check is in every call). */
    fun limitEvents() {
        try {
            val info = serviceInfo ?: return
            val pkgs = folder(this)
            info.packageNames = if (pkgs.isEmpty()) arrayOf(packageName) else pkgs.toTypedArray()
            info.flags = info.flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
            serviceInfo = info
        } catch (e: Exception) {
            Log.w(TAG, "limit events: $e")
        }
    }

    /** The screen of the app in front, if it is in the folder (and is [named], when given); remembered for steps. */
    /**
     * Reads the whole screen of [pkg] afresh and remembers it for the next step, with no bar
     * (a plan's safety read); null when it worked, else why not.
     */
    private fun refresh(ctx: Context, pkg: String): String? {
        forget()
        if (pkg !in folder(ctx)) return "NOT_IN_FOLDER"
        val root = rootInActiveWindow ?: return "NOTHING_ON_SCREEN"
        if (root.packageName?.toString() != pkg) return "NOT_IN_FRONT"
        val elements = mutableListOf<DanHandsRules.Element>()
        val nodes = mutableListOf<AccessibilityNodeInfo>()
        walk(root, 0, elements, nodes, false)
        if (elements.isEmpty()) return "NOTHING_ON_SCREEN"
        seenPkg = pkg
        seenAt = System.currentTimeMillis()
        seenNodes = nodes
        seenElements = elements
        seenSecret = elements.any { "password" in it.flags }
        seenBase = DanHandsRules.baseHash(elements)
        return null
    }

    private fun look(ctx: Context, named: String?, did: String = "", ran: String = ""): String {
        forget()
        // The folder as it is now, not as it was when the call came in.
        val inFolder = folder(ctx)
        if (named != null && named !in inFolder) return fail("UNKNOWN_APP")
        val root = rootInActiveWindow ?: return fail("NOTHING_ON_SCREEN")
        val pkg = root.packageName?.toString() ?: return fail("NOTHING_ON_SCREEN")
        if (pkg !in inFolder) return fail(if (named != null) "NOT_IN_FRONT" else "NOT_IN_FOLDER")
        if (named != null && pkg != named) return fail("NOT_IN_FRONT")
        if (DanHandsRules.blockReason(pkg, label(ctx, pkg) ?: "", ctx.packageName) != null) return fail("NOT_IN_FOLDER")
        val elements = mutableListOf<DanHandsRules.Element>()
        val nodes = mutableListOf<AccessibilityNodeInfo>()
        walk(root, 0, elements, nodes, false)
        if (elements.isEmpty()) return fail("NOTHING_ON_SCREEN")
        seenPkg = pkg
        seenAt = System.currentTimeMillis()
        seenNodes = nodes
        seenElements = elements
        seenSecret = elements.any { "password" in it.flags }
        seenBase = DanHandsRules.baseHash(elements)
        val name = label(ctx, pkg) ?: pkg
        if (did.isEmpty()) main.post { showBar("Dan is looking at $name · Tap to stop") }
        return done(DanHandsRules.screenJson(name, elements, pkg = pkg, did = did, ran = ran, base = seenBase))
    }

    /** The screen's elements now, without remembering them (the fare check after a yes). */
    private fun walkScreen(root: AccessibilityNodeInfo, out: MutableList<DanHandsRules.Element>) = walk(root, 0, out, mutableListOf(), false)

    private fun walk(
        node: AccessibilityNodeInfo?, depth: Int, out: MutableList<DanHandsRules.Element>,
        nodes: MutableList<AccessibilityNodeInfo>, ancestorClickable: Boolean,
    ) {
        if (node == null || depth > MAX_DEPTH || out.size >= DanHandsRules.MAX_ELEMENTS) return
        if (node.isVisibleToUser) {
            elementOf(node, ancestorClickable)?.let { out.add(it); nodes.add(node) }
        }
        val under = ancestorClickable || node.isClickable
        for (i in 0 until node.childCount) walk(node.getChild(i), depth + 1, out, nodes, under)
    }

    /**
     * The amber edge (DanEdge) round the screen and the stop pill on top: thin while Dan looks,
     * a thick breathing glass band while he acts, with a ring where he tapped or a dashed outline
     * round a money button he stopped at. Gone a few seconds after the last look or step.
     */
    private fun showBar(words: String, mode: DanEdge.Mode = DanEdge.Mode.LOOK, ring: Rect? = null, money: Rect? = null) {
        try {
            val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val dp = resources.displayMetrics.density
            val glow = edge ?: DanEdge(this).also { v ->
                // Never takes a touch: the app underneath works as usual.
                val lp = WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                    PixelFormat.TRANSLUCENT,
                )
                // The pill must sit above the edge, so it is added again after it.
                bar?.let { old -> bar = null; try { wm.removeView(old) } catch (e: Exception) { Log.w(TAG, "bar: $e") } }
                wm.addView(v, lp)
                edge = v
            }
            glow.show(mode)
            glow.markMoney(money)
            ring?.let { glow.ring(it) }
            val view = bar ?: TextView(this).also { v ->
                v.textSize = 13f
                v.gravity = Gravity.CENTER
                v.setPadding((16 * dp).toInt(), (9 * dp).toInt(), (16 * dp).toInt(), (9 * dp).toInt())
                v.setOnClickListener {
                    setStopped(this, true)
                    removeBar()
                }
                val lp = WindowManager.LayoutParams(
                    WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                    PixelFormat.TRANSLUCENT,
                )
                lp.gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
                lp.y = (34 * dp).toInt()
                wm.addView(v, lp)
                bar = v
            }
            val strong = mode == DanEdge.Mode.ACT
            view.background = DanEdge.pillBackground(this, strong)
            view.setTextColor(if (strong) Color.rgb(0xFF, 0xD2, 0x8A) else Color.rgb(0xFF, 0xE2, 0xB3))
            view.text = words
            main.removeCallbacks(hideBar)
            main.postDelayed(hideBar, if (money != null) MONEY_MS else if (strong) ACT_MS else BAR_MS)
        } catch (e: Exception) {
            Log.w(TAG, "bar: $e")
        }
    }

    private fun removeBar() {
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        for (v in listOfNotNull(bar, edge)) {
            try { wm.removeView(v) } catch (e: Exception) { Log.w(TAG, "remove bar: $e") }
        }
        bar = null
        edge = null
    }
}
