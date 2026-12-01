package com.app.syncshot.sync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationCompat
import com.app.syncshot.R

object Notifications {
    private const val CH_SERVICE = "ssx_service"
    private const val RETIRED_SCREENSHOT_CHANNEL = "ssx_received"

    fun removeScreenshotAlerts(ctx: Context) {
        val manager = ctx.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(RETIRED_SCREENSHOT_CHANNEL) == null) return
        for (notification in manager.activeNotifications) {
            if (notification.notification.channelId == RETIRED_SCREENSHOT_CHANNEL) {
                manager.cancel(notification.tag, notification.id)
            }
        }
        manager.deleteNotificationChannel(RETIRED_SCREENSHOT_CHANNEL)
    }

    fun ensureChannels(ctx: Context) {
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CH_SERVICE, "Sync running", NotificationManager.IMPORTANCE_MIN)
        )
    }

    fun serviceNotification(ctx: Context): Notification =
        NotificationCompat.Builder(ctx, CH_SERVICE)
            .setContentTitle("SyncShot")
            .setContentText("Background sync active")
            .setSmallIcon(R.drawable.ic_stat_frame)
            .setOngoing(true)
            .build()
}
