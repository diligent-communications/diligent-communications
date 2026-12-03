package com.diligentcommunications.phone.checkin

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.diligentcommunications.phone.MainActivity
import com.diligentcommunications.phone.R
import com.diligentcommunications.phone.storage.RefusalKind

interface CaptureAlertSink {
    fun notifyRefusal(kind: RefusalKind, detail: String)
    fun clearRefusal()
}

/**
 * Posts an immediate local notification when Diligent refuses a check-in sign-in or
 * switches the device off, so capture cannot stop quietly.
 */
class AndroidRefusalNotifier(
    private val context: Context,
) : CaptureAlertSink {

    override fun notifyRefusal(kind: RefusalKind, detail: String) {
        ensureChannel()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }
        val title = when (kind) {
            RefusalKind.SWITCHED_OFF -> "Diligent capture is switched off"
            RefusalKind.TOKEN_REFUSED, RefusalKind.UNKNOWN_DEVICE -> "Diligent sign-in was refused"
            RefusalKind.NOT_ALLOWED, RefusalKind.INVALID_INPUT -> "Diligent refused a check-in"
        }
        val body = when (kind) {
            RefusalKind.SWITCHED_OFF ->
                "Diligent has stopped taking check-ins from this phone: this device is switched off in Settings > Capture."
            RefusalKind.TOKEN_REFUSED, RefusalKind.UNKNOWN_DEVICE ->
                "Diligent has stopped taking check-ins from this phone: its sign-in was refused. Open Diligent Capture to pair again."
            RefusalKind.NOT_ALLOWED, RefusalKind.INVALID_INPUT ->
                detail.ifBlank { "Diligent refused this phone's check-in. Open Diligent Capture for details." }
        }

        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_warning)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setAutoCancel(false)
            .setContentIntent(pendingIntent)
            .build()

        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification)
        } catch (_: SecurityException) {
            // Notifications denied by system settings; surfaced on Status and Set-up screens instead.
        }
    }

    override fun clearRefusal() {
        NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID)
    }

    private fun ensureChannel() {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = context.getString(R.string.notification_channel_description)
        }
        manager.createNotificationChannel(channel)
    }

    companion object {
        const val CHANNEL_ID = "capture_alerts"
        const val NOTIFICATION_ID = 4101
    }
}
