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
 * DanAndroid.showNotification. Tapping it opens Dan, where the card, the job or the brief is waiting.
 *
 * Two channels, so the user can silence the quiet ones without silencing a card:
 * "Dan needs you" (an approval or Alfred: sound, vibration, heads-up) and "Dan" (the rest).
 * Generated into the Android project by app/android/patch.py.
 */
object DanNotifications {
    private const val TAG = "dan-notifications"
    private const val LOUD_CHANNEL = "dan-needs-you"
    private const val QUIET_CHANNEL = "dan-notifications"
    /** Apart from DanReminders (100-1000), so a reminder and a notification never replace each other. */
    private var nextId = 2000
    /** The last ids shown, so a re-sent frame after a reconnect does not buzz twice. */
    private val shown = LinkedHashSet<String>()

    /** The kinds that earn a sound; the rest only show in the shade. */
    private fun loud(kind: String) = kind == "approval" || kind == "alfred"

    /** {id, kind, title, lines: [...]}: at most 10 short lines. Never throws. */
    fun show(context: Context, json: String) {
        try {
            val j = org.json.JSONObject(json)
            val id = j.optString("id", "").take(64)
            if (id.isBlank()) return
            synchronized(shown) {
                if (shown.contains(id)) return
                shown.add(id)
                while (shown.size > 100) shown.remove(shown.first())
            }
            val kind = j.optString("kind", "helper").take(20)
            val title = j.optString("title", "Dan").take(60).ifBlank { "Dan" }
            val arr = j.optJSONArray("lines") ?: return
            val lines = (0 until minOf(arr.length(), 10)).map { arr.optString(it).take(300) }.filter { it.isNotBlank() }
            if (lines.isEmpty()) return
            if (Build.VERSION.SDK_INT >= 33 &&
                context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                Log.w(TAG, "notifications are not allowed for Dan")
                return
            }
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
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
                .setShowWhen(true)
            if (Build.VERSION.SDK_INT < 26) {
                @Suppress("DEPRECATION")
                builder.setPriority(if (loud(kind)) Notification.PRIORITY_HIGH else Notification.PRIORITY_DEFAULT)
                    .setDefaults(if (loud(kind)) Notification.DEFAULT_ALL else Notification.DEFAULT_LIGHTS)
            }
            if (open != null) builder.setContentIntent(open)
            nm.notify(nextId++, builder.build())
            if (nextId > 3000) nextId = 2000
        } catch (e: Exception) {
            Log.w(TAG, "notification: $e")
        }
    }
}
