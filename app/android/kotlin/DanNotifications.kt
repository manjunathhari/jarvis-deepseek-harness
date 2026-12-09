package com.manjunathhari.dan

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log

/**
 * One buzz for something that needs the user (docs/notifications.md): an approval card waiting,
 * Alfred needing a decision, Jeeves's brief, a helper with a result, a new fatal error class.
 * The relay sends the lines (already checked by the gate); the page hands them over through
 * DanAndroid.showNotification and acknowledges to the relay only when this returns true.
 * Tapping it opens Dan, where the card, the job or the brief is waiting.
 *
 * Two channels, so the user can silence the quiet ones without silencing a card:
 * "Dan needs you" (an approval or Alfred: sound, vibration, heads-up) and "Dan" (the rest).
 *
 * Each notification is posted under its relay key as the tag, with an id worked out from it,
 * so the same thing sent again replaces itself without a second alert, and a closed card can be
 * taken out of the shade (cancel). The ids already shown are kept on disk, so a resend after the
 * app restarts does not buzz twice. Generated into the Android project by app/android/patch.py.
 */
object DanNotifications {
    private const val TAG = "dan-notifications"
    private const val LOUD_CHANNEL = "dan-needs-you"
    private const val QUIET_CHANNEL = "dan-notifications"
    private const val PREFS = "dan-notifications"
    private const val SHOWN_KEY = "shown"
    private const val KEEP = 100
    /** The last ids shown, oldest first; loaded from disk on first use. */
    private var shown: LinkedHashSet<String>? = null

    /** The kinds that earn a sound; the rest only show in the shade. */
    private fun loud(kind: String) = kind == "approval" || kind == "alfred"

    /**
     * Android's id for a tag: 2000-2999, apart from the service (1) and DanReminders (100-1000).
     * The tag itself tells two tags with the same number apart.
     */
    private fun idFor(tag: String) = 2000 + Math.floorMod(tag.hashCode(), 1000)

    private fun shownSet(context: Context): LinkedHashSet<String> {
        shown?.let { return it }
        val saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(SHOWN_KEY, "") ?: ""
        val set = LinkedHashSet(saved.split('\n').filter { it.isNotBlank() })
        shown = set
        return set
    }

    private fun remember(context: Context, id: String) {
        val set = shownSet(context)
        set.add(id)
        while (set.size > KEEP) set.remove(set.first())
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(SHOWN_KEY, set.joinToString("\n")).apply()
    }

    /**
     * {id, tag, kind, title, lines: [...]}: at most 10 short lines. True when Android has it
     * (or already had it); false when it could not be shown, so the relay sends it again later.
     * Never throws.
     */
    fun show(context: Context, json: String): Boolean {
        try {
            val j = org.json.JSONObject(json)
            val id = j.optString("id", "").take(64)
            if (id.isBlank()) return false
            synchronized(this) {
                if (shownSet(context).contains(id)) return true
            }
            val tag = j.optString("tag", id).take(200).ifBlank { id }
            val kind = j.optString("kind", "helper").take(20)
            val title = j.optString("title", "Dan").take(60).ifBlank { "Dan" }
            val arr = j.optJSONArray("lines") ?: return false
            val lines = (0 until minOf(arr.length(), 10)).map { arr.optString(it).take(300) }.filter { it.isNotBlank() }
            if (lines.isEmpty()) return false
            if (Build.VERSION.SDK_INT >= 33 &&
                context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                Log.w(TAG, "notifications are not allowed for Dan")
                return false
            }
            val nm = context.getSystemService(NotificationManager::class.java) ?: return false
            if (Build.VERSION.SDK_INT >= 26) {
                if (nm.getNotificationChannel(LOUD_CHANNEL) == null) {
                    val channel = NotificationChannel(LOUD_CHANNEL, "Dan needs you", NotificationManager.IMPORTANCE_HIGH)
                    channel.description = "An approval card waiting, or Alfred with a question, a plan or a failure"
                    channel.enableVibration(true)
                    nm.createNotificationChannel(channel)
                }
                if (nm.getNotificationChannel(QUIET_CHANNEL) == null) {
                    val channel = NotificationChannel(QUIET_CHANNEL, "Dan", NotificationManager.IMPORTANCE_DEFAULT)
                    channel.description = "Jeeves's brief, a helper with a result, a new fatal error"
                    nm.createNotificationChannel(channel)
                }
            }
            val channel = if (loud(kind)) LOUD_CHANNEL else QUIET_CHANNEL
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            val open = launch?.let { PendingIntent.getActivity(context, 1, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT) }
            val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(context, channel) else @Suppress("DEPRECATION") Notification.Builder(context)
            builder
                .setSmallIcon(context.applicationInfo.icon)
                .setContentTitle(title)
                .setContentText(lines.first())
                .setStyle(Notification.BigTextStyle().bigText(lines.joinToString("\n")))
                .setCategory(if (loud(kind)) Notification.CATEGORY_REMINDER else Notification.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(true)
            if (Build.VERSION.SDK_INT < 26) {
                @Suppress("DEPRECATION")
                builder.setPriority(if (loud(kind)) Notification.PRIORITY_HIGH else Notification.PRIORITY_DEFAULT)
                    .setDefaults(if (loud(kind)) Notification.DEFAULT_ALL else Notification.DEFAULT_LIGHTS)
            }
            if (open != null) builder.setContentIntent(open)
            nm.notify(tag, idFor(tag), builder.build())
            // Remembered only once Android has it: an id that could not be shown may come again.
            synchronized(this) { remember(context, id) }
            return true
        } catch (e: Exception) {
            Log.w(TAG, "notification: $e")
            return false
        }
    }

    /** A card answered or expired: its notification leaves the shade (nothing happens if absent). */
    fun cancel(context: Context, tag: String) {
        try {
            val t = tag.take(200)
            if (t.isBlank()) return
            context.getSystemService(NotificationManager::class.java)?.cancel(t, idFor(t))
        } catch (e: Exception) {
            Log.w(TAG, "cancel: $e")
        }
    }
}
