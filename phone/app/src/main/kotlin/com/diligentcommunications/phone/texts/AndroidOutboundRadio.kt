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

internal fun outboundPartResult(resultCode: Int): String = when (resultCode) {
    Activity.RESULT_OK -> "sent"
    SmsManager.RESULT_ERROR_NO_SERVICE,
    SmsManager.RESULT_ERROR_NULL_PDU,
    SmsManager.RESULT_ERROR_RADIO_OFF,
    SmsManager.RESULT_ERROR_SHORT_CODE_NOT_ALLOWED,
    SmsManager.RESULT_ERROR_SHORT_CODE_NEVER_ALLOWED,
    SmsManager.RESULT_ERROR_LIMIT_EXCEEDED -> "not_sent"
    else -> "unknown"
}

/** Plans the SMS parts and observes one Android sent callback for each part. */
class AndroidOutboundRadio(private val context: Context) : OutboundRadio {
    override fun canSendText(): Boolean =
        context.checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED

    override fun prepare(job: OutboundJob): OutboundSubmission? {
        if (!canSendText()) return null
        val manager = smsManager() ?: return null
        val parts = try {
            manager.divideMessage(job.text).filter { it.isNotEmpty() }
        } catch (_: Exception) {
            return null
        }
        if (parts.size !in 1..OutboundLimits.MAX_PARTS) return null
        return OutboundSubmission(parts.size) {
            if (!canSendText()) RadioOutcome.NotSubmitted
            else RadioOutcome.Reported(sendParts(manager, job.to, parts).mapIndexed { index, result ->
                ReceiptPart(index, result ?: "unknown", false)
            })
        }
    }

    private fun sendParts(manager: SmsManager, to: String, parts: List<String>): List<String?> {
        val results = MutableList<String?>(parts.size) { null }
        val latch = CountDownLatch(parts.size)
        val action = "${context.packageName}.SMS_SENT.${UUID.randomUUID()}"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(receiverContext: Context, intent: Intent) {
                if (intent.action != action) return
                val index = intent.getIntExtra(EXTRA_PART, -1)
                if (index !in parts.indices) return
                synchronized(results) {
                    if (results[index] != null) return
                    results[index] = outboundPartResult(resultCode)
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
