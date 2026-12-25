package com.diligentcommunications.phone.texts

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.telephony.SmsManager
import androidx.core.content.ContextCompat
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Sends plain texts through Android's own SMS service. Picture texts are not
 * sent: this build has no qualified MMS transport (a carrier MMS configuration
 * and an on-device check are unreadied), so a job with files reports every part
 * not sent and the install closes it. Nothing is converted to a link or dropped.
 *
 * The carrier answers each part through a sent broadcast. They are collected
 * here under one receiver, bounded by [WAIT_SECONDS]; a part with no answer is
 * left `unknown`, never `sent`.
 */
class AndroidOutboundRadio(private val context: Context) : OutboundRadio {

    override fun canSendText(): Boolean =
        context.checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED

    override fun canSendFiles(): Boolean = false

    override fun fileSupportReason(): String =
        "Picture messages need a qualified MMS transport (carrier MMS configuration and a device check), which this build does not have."

    override fun send(job: OutboundJob): RadioOutcome {
        if (job.files.isNotEmpty()) {
            // The whole picture text or none of it: the words are not sent alone.
            return RadioOutcome.Reported(job.parts.indices.map { ReceiptPart(it, "not_sent", false) }, fileSupportReason())
        }
        if (!canSendText()) {
            return RadioOutcome.Reported(job.parts.indices.map { ReceiptPart(it, "not_sent", false) }, "SMS permission is not granted.")
        }
        val manager = smsManager() ?: return RadioOutcome.Unknown("This phone has no SMS service.")
        val carrierParts = try {
            manager.divideMessage(job.text).filter { it.isNotEmpty() }
        } catch (_: Exception) {
            emptyList()
        }
        if (carrierParts.isEmpty()) {
            return RadioOutcome.Reported(job.parts.indices.map { ReceiptPart(it, "not_sent", false) }, "The text had nothing to send.")
        }
        val results = sendParts(manager, job.to, carrierParts)
        val send = when {
            results.all { it == true } -> "sent"
            results.all { it == false } -> "not_sent"
            else -> "unknown"
        }
        val detail = when {
            results.any { it == null } -> "The carrier did not answer for every part."
            send == "not_sent" -> "The carrier refused the text."
            else -> null
        }
        // The install's evidence unit is a job part. The phone's own split of
        // the words happens inside one send, so each words part shares its outcome.
        return RadioOutcome.Reported(job.parts.indices.map { index ->
            ReceiptPart(index, if (job.parts[index] is OutboundPart.Words) send else "not_sent", false)
        }, detail)
    }

    private fun sendParts(manager: SmsManager, to: String, parts: List<String>): List<Boolean?> {
        val results = MutableList<Boolean?>(parts.size) { null }
        val latch = CountDownLatch(parts.size)
        val action = "${context.packageName}.SMS_SENT.${UUID.randomUUID()}"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(receiverContext: Context, intent: Intent) {
                if (intent.action != action) return
                val index = intent.getIntExtra(EXTRA_PART, -1)
                if (index !in parts.indices) return
                synchronized(results) {
                    if (results[index] != null) return
                    results[index] = resultCode == Activity.RESULT_OK
                    latch.countDown()
                }
            }
        }
        ContextCompat.registerReceiver(context, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
        try {
            val sent = parts.indices.map { index ->
                val intent = Intent(action).setPackage(context.packageName).putExtra(EXTRA_PART, index)
                PendingIntent.getBroadcast(context, index, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            }
            if (parts.size == 1) {
                manager.sendTextMessage(to, null, parts[0], sent[0], null)
            } else {
                manager.sendMultipartTextMessage(to, null, ArrayList(parts), ArrayList(sent), null)
            }
            latch.await(WAIT_SECONDS, TimeUnit.SECONDS)
        } catch (_: SecurityException) {
            // The grant went away between the check and the send.
        } catch (_: IllegalArgumentException) {
        } finally {
            try {
                context.unregisterReceiver(receiver)
            } catch (_: IllegalArgumentException) {
            }
        }
        return synchronized(results) { results.toList() }
    }

    @Suppress("DEPRECATION")
    private fun smsManager(): SmsManager? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        context.getSystemService(SmsManager::class.java)
    } else {
        try {
            SmsManager.getDefault()
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        private const val EXTRA_PART = "part"
        private const val WAIT_SECONDS = 45L
    }
}
