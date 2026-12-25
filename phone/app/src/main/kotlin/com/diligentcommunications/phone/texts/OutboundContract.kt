package com.diligentcommunications.phone.texts
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.intOrNull
import com.diligentcommunications.phone.wire.stringOrNull
import java.security.MessageDigest
import java.util.Base64

/**
 * The exact payload the install reserved for this phone, in the same shape as
 * `contracts/sms-send.ts`: the words, split as the phone will hand them to the
 * carrier, then the approved files in their exact order. Nothing here is taken
 * on trust: every field is bounded and every file is checked against its own
 * bytes, size and digest before it is saved.
 */
object OutboundLimits {
    const val MAX_PARTS = 32
    const val MAX_TEXT_BYTES = 2_048
    const val MAX_FILES = 2
    const val MAX_FILE_BYTES = 16_384
    const val MAX_FILES_BYTES = 32_768
    const val PDF_MIME = "application/pdf"
    const val MAX_NAME_LENGTH = 120
}

sealed interface OutboundPart {
    data class Words(val text: String) : OutboundPart

    data class File(
        val name: String,
        val mime: String,
        val size: Int,
        val digest: String,
        val data: String,
    ) : OutboundPart {
        /** The exact bytes, once [OutboundJob.parse] has proved them. */
        fun bytesOrNull(): ByteArray? = decodeChecked(this)
    }
}

private val HEX = Regex("^[0-9a-f]{64}$")
private val BASE64URL = Regex("^[A-Za-z0-9_-]*$")
private val ID = Regex("^[A-Za-z0-9._:-]{1,100}$")

fun isOutboundId(value: String?): Boolean = value != null && ID.matches(value)

private fun decodeChecked(file: OutboundPart.File): ByteArray? {
    if (file.mime != OutboundLimits.PDF_MIME || file.size <= 0 || file.size > OutboundLimits.MAX_FILE_BYTES ||
        !HEX.matches(file.digest) || !BASE64URL.matches(file.data) ||
        file.data.length.toLong() != (file.size.toLong() * 4 + 2) / 3
    ) return null
    val bytes = try {
        Base64.getUrlDecoder().decode(file.data)
    } catch (_: IllegalArgumentException) {
        return null
    }
    if (bytes.size != file.size || bytes.size < 10) return null
    val head = String(bytes, 0, 5, Charsets.US_ASCII)
    val tail = String(bytes, maxOf(0, bytes.size - 64), minOf(bytes.size, 64), Charsets.US_ASCII)
    return if (head == "%PDF-" && tail.contains("%%EOF")) bytes else null
}

fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

private fun partJson(part: OutboundPart): JsonValue = when (part) {
    is OutboundPart.Words -> JsonValue.Str(part.text)
    is OutboundPart.File -> JsonValue.Obj(linkedMapOf(
        "name" to JsonValue.Str(part.name), "mime" to JsonValue.Str(part.mime),
        "size" to JsonValue.Num(part.size.toString()), "digest" to JsonValue.Str(part.digest),
        "data" to JsonValue.Str(part.data),
    ))
}

data class OutboundJob(
    val intent: String,
    val line: String,
    val phone: String,
    val senderBinding: String,
    val acceptedAt: String,
    val attempt: String,
    val retryOf: String?,
    val claimedAt: String,
    val expiresAt: String,
    val to: String,
    val parts: List<OutboundPart>,
) {
    val words: List<String> get() = parts.filterIsInstance<OutboundPart.Words>().map { it.text }
    val files: List<OutboundPart.File> get() = parts.filterIsInstance<OutboundPart.File>()
    val text: String get() = words.joinToString("")

    /** The saved object form. Its fields are written in one fixed order. */
    fun encode(): JsonValue.Obj = JsonValue.Obj(linkedMapOf(
        "intent" to JsonValue.Str(intent), "line" to JsonValue.Str(line), "phone" to JsonValue.Str(phone),
        "sender_binding" to JsonValue.Str(senderBinding), "accepted_at" to JsonValue.Str(acceptedAt),
        "attempt" to JsonValue.Str(attempt), "retry_of" to (retryOf?.let { JsonValue.Str(it) } ?: JsonValue.Null),
        "claimed_at" to JsonValue.Str(claimedAt), "expires_at" to JsonValue.Str(expiresAt),
        "to" to JsonValue.Str(to), "parts" to JsonValue.Arr(parts.map(::partJson)),
    ))

    /**
     * The acknowledgement the install can check: SHA-256 over the JSON array of
     * these fields in this order, exactly as `acknowledgeSmsJob` in
     * `contracts/sms-send.ts` writes it. A saved payload differing in any field,
     * file order included, produces a different digest.
     */
    fun acknowledgement(): String {
        val fields = JsonValue.Arr(listOf(
            JsonValue.Str(intent), JsonValue.Str(line), JsonValue.Str(phone), JsonValue.Str(senderBinding),
            JsonValue.Str(acceptedAt), JsonValue.Str(attempt), retryOf?.let { JsonValue.Str(it) } ?: JsonValue.Null,
            JsonValue.Str(claimedAt), JsonValue.Str(expiresAt), JsonValue.Str(to),
            JsonValue.Arr(parts.map(::partJson)),
        ))
        return sha256Hex(JsonCodec.encode(fields).toByteArray(Charsets.UTF_8))
    }

    /** One checked job from the install's JSON, or null when any field or file is not allowed. */
    companion object {
        val FIELDS = setOf("intent", "line", "phone", "sender_binding", "accepted_at", "attempt", "retry_of",
            "claimed_at", "expires_at", "to", "parts")

        fun parse(value: JsonValue.Obj): OutboundJob? {
            if (value.fields.keys != FIELDS) return null
            val intent = value.stringOrNull("intent") ?: return null
            val line = value.stringOrNull("line") ?: return null
            val phone = value.stringOrNull("phone") ?: return null
            val senderBinding = value.stringOrNull("sender_binding") ?: return null
            val acceptedAt = value.stringOrNull("accepted_at") ?: return null
            val attempt = value.stringOrNull("attempt") ?: return null
            val claimedAt = value.stringOrNull("claimed_at") ?: return null
            val expiresAt = value.stringOrNull("expires_at") ?: return null
            val to = value.stringOrNull("to") ?: return null
            val retry = value.fields["retry_of"]
            val retryOf = when (retry) {
                JsonValue.Null -> null
                is JsonValue.Str -> retry.value
                else -> return null
            }
            if (!isOutboundId(intent) || !isOutboundId(line) || !isOutboundId(phone) || !isOutboundId(senderBinding) ||
                !isOutboundId(attempt) || !to.startsWith("+") || to.length > 16 ||
                (retryOf != null && !isOutboundId(retryOf))
            ) return null
            val items = (value.fields["parts"] as? JsonValue.Arr)?.items ?: return null
            if (items.isEmpty() || items.size > OutboundLimits.MAX_PARTS) return null
            val parts = ArrayList<OutboundPart>(items.size)
            var textBytes = 0
            var fileBytes = 0
            var fileCount = 0
            for (item in items) {
                when (item) {
                    is JsonValue.Str -> {
                        if (fileCount > 0 || item.value.isEmpty()) return null
                        textBytes += item.value.toByteArray(Charsets.UTF_8).size
                        if (textBytes > OutboundLimits.MAX_TEXT_BYTES) return null
                        parts += OutboundPart.Words(item.value)
                    }
                    is JsonValue.Obj -> {
                        val file = parseFile(item) ?: return null
                        if (fileCount == OutboundLimits.MAX_FILES) return null
                        fileCount++
                        fileBytes += file.size
                        parts += file
                    }
                    else -> return null
                }
            }
            if (fileBytes > OutboundLimits.MAX_FILES_BYTES) return null
            return OutboundJob(intent, line, phone, senderBinding, acceptedAt, attempt, retryOf, claimedAt,
                expiresAt, to, parts)
        }

        private fun parseFile(value: JsonValue.Obj): OutboundPart.File? {
            if (value.fields.keys != setOf("name", "mime", "size", "digest", "data")) return null
            val name = value.stringOrNull("name") ?: return null
            val mime = value.stringOrNull("mime") ?: return null
            val size = value.intOrNull("size") ?: return null
            val digest = value.stringOrNull("digest") ?: return null
            val data = value.stringOrNull("data") ?: return null
            if (name.isEmpty() || name.length > OutboundLimits.MAX_NAME_LENGTH ||
                name.any { it.code < 0x20 || it.code == 0x7f }
            ) return null
            val file = OutboundPart.File(name, mime, size, digest, data)
            return if (decodeChecked(file) == null) null else file
        }
    }
}

/** One receipt part: what the radio proved for the part at this index. */
data class ReceiptPart(val index: Int, val send: String, val delivery: Boolean)

/**
 * The receipt evidence for one attempt, in the install's shape. A null [parts]
 * means the outcome is unknown and carries no evidence.
 */
data class OutboundEvidence(val intent: String, val line: String, val attempt: String, val phone: String,
    val parts: List<ReceiptPart>?) {
    fun encodeJson(): String {
        val fields = linkedMapOf<String, JsonValue>(
            "intent" to JsonValue.Str(intent), "line" to JsonValue.Str(line),
            "attempt" to JsonValue.Str(attempt), "phone" to JsonValue.Str(phone),
        )
        val parts = parts
        fields["parts"] = if (parts == null) JsonValue.Str("not_submitted") else JsonValue.Arr(parts.map { part ->
            JsonValue.Obj(linkedMapOf(
                "index" to JsonValue.Num(part.index.toString()),
                "send" to JsonValue.Str(part.send),
                "delivery" to JsonValue.Bool(part.delivery),
            ))
        })
        return JsonCodec.encode(JsonValue.Obj(fields))
    }
}
