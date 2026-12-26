package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.UtcTime
import com.diligentcommunications.phone.wire.intOrNull
import com.diligentcommunications.phone.wire.stringOrNull
import java.security.MessageDigest

object OutboundLimits {
    const val MAX_PARTS = 32
    const val MAX_TEXT_BYTES = 2_048
}

private val ID = Regex("^[a-z0-9]{1,64}$")
private val NUMBER = Regex("^\\+[1-9][0-9]{1,14}$")
fun isOutboundId(value: String?): Boolean = value != null && ID.matches(value)

fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

data class OutboundJob(
    val intent: String,
    val line: String,
    val phone: String,
    val senderBinding: String,
    val acceptedAt: String,
    val attempt: String,
    val expiresAt: String,
    val to: String,
    val text: String,
) {
    fun encode(): JsonValue.Obj = JsonValue.Obj(linkedMapOf(
        "protocol" to JsonValue.Num("2"),
        "intent" to JsonValue.Str(intent), "line" to JsonValue.Str(line), "phone" to JsonValue.Str(phone),
        "sender_binding" to JsonValue.Str(senderBinding), "accepted_at" to JsonValue.Str(acceptedAt),
        "attempt" to JsonValue.Str(attempt), "expires_at" to JsonValue.Str(expiresAt),
        "to" to JsonValue.Str(to), "text" to JsonValue.Str(text),
    ))

    fun digest(): String = sha256Hex(JsonCodec.encode(JsonValue.Arr(encode().fields.values.toList())).toByteArray(Charsets.UTF_8))

    companion object {
        private val FIELDS = setOf("protocol", "intent", "line", "phone", "sender_binding", "accepted_at",
            "attempt", "expires_at", "to", "text")

        fun parse(value: JsonValue.Obj): OutboundJob? {
            if (value.fields.keys != FIELDS || value.intOrNull("protocol") != 2) return null
            val intent = value.stringOrNull("intent") ?: return null
            val line = value.stringOrNull("line") ?: return null
            val phone = value.stringOrNull("phone") ?: return null
            val senderBinding = value.stringOrNull("sender_binding") ?: return null
            val acceptedAt = value.stringOrNull("accepted_at") ?: return null
            val attempt = value.stringOrNull("attempt") ?: return null
            val expiresAt = value.stringOrNull("expires_at") ?: return null
            val to = value.stringOrNull("to") ?: return null
            val text = value.stringOrNull("text") ?: return null
            if (!listOf(intent, line, phone, senderBinding, attempt).all(::isOutboundId) || !NUMBER.matches(to) ||
                text.isBlank() || text.toByteArray(Charsets.UTF_8).size > OutboundLimits.MAX_TEXT_BYTES ||
                text.any { (it.code < 32 && it != '\n' && it != '\t') || it.code == 127 } ||
                !Charsets.UTF_8.newEncoder().canEncode(text)) return null
            val accepted = UtcTime.parseEpochMillis(acceptedAt) ?: return null
            val expires = UtcTime.parseEpochMillis(expiresAt) ?: return null
            if (UtcTime.format(accepted) != acceptedAt || UtcTime.format(expires) != expiresAt ||
                expires - accepted != 900_000L) return null
            return OutboundJob(intent, line, phone, senderBinding, acceptedAt, attempt, expiresAt, to, text)
        }
    }
}

data class ReceiptPart(val index: Int, val send: String, val delivery: Boolean)

data class OutboundEvidence(
    val intent: String, val line: String, val attempt: String, val phone: String,
    val parts: List<ReceiptPart>?, val notSubmitted: Boolean = false,
) {
    fun encodeJson(): String = JsonCodec.encode(JsonCodec.obj(
        "intent" to JsonValue.Str(intent), "line" to JsonValue.Str(line),
        "attempt" to JsonValue.Str(attempt), "phone" to JsonValue.Str(phone),
        "parts" to when {
            notSubmitted -> JsonValue.Str("not_submitted")
            parts == null -> JsonValue.Null
            else -> JsonValue.Arr(parts.map { part ->
                JsonCodec.obj("index" to JsonValue.Num(part.index.toString()), "send" to JsonValue.Str(part.send),
                    "delivery" to JsonValue.Bool(part.delivery))
            })
        },
    ))
}
