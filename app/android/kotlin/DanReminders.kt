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
 * A reminder that came due (docs/reminders.md): a real Android notification, with sound, on
 * its own "Reminders" channel, so it reaches the user with the screen off. The server sends the
 * lines (already checked by the gate); the page hands them over through DanAndroid.notifyReminder.
 * Tapping it opens Dan, where the note window shows the same lines.
 *
 * Generated into the Android project by app/android/patch.py.
 */
object DanReminders {
    private const val TAG = "dan-reminders"
    private const val CHANNEL = "dan-reminders"
    private var nextId = 100

    /** {title, lines: [...]}: at most 10 short lines. Never throws. */
    fun show(context: Context, json: String) {
        try {
            val j = org.json.JSONObject(json)
            val title = j.optString("title", "Reminder").take(60).ifBlank { "Reminder" }
            val arr = j.optJSONArray("lines") ?: return
            val lines = (0 until minOf(arr.length(), 10)).map { arr.optString(it).take(300) }.filter { it.isNotBlank() }
            if (lines.isEmpty()) return
            if (Build.VERSION.SDK_INT >= 33 &&
                context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                Log.w(TAG, "notifications are not allowed for Dan")
                return
            }
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
                val channel = NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_HIGH)
                channel.description = "Reminders you asked Dan for"
                channel.enableVibration(true)
                nm.createNotificationChannel(channel)
            }
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            val open = launch?.let { PendingIntent.getActivity(context, 1, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT) }
            val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(context, CHANNEL) else @Suppress("DEPRECATION") Notification.Builder(context)
            builder
                .setSmallIcon(context.applicationInfo.icon)
                .setContentTitle(title)
                .setContentText(lines.first())
                .setStyle(Notification.BigTextStyle().bigText(lines.joinToString("\n")))
                .setCategory(Notification.CATEGORY_REMINDER)
                .setAutoCancel(true)
                .setShowWhen(true)
            if (Build.VERSION.SDK_INT < 26) {
                @Suppress("DEPRECATION")
                builder.setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL)
            }
            if (open != null) builder.setContentIntent(open)
            nm.notify(nextId++, builder.build())
            if (nextId > 1000) nextId = 100
        } catch (e: Exception) {
            Log.w(TAG, "reminder notification: $e")
        }
    }
}
