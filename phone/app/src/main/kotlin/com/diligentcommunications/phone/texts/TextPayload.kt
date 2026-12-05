package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.CaptureContractLimits
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonFormatException
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.UtcTime
import com.diligentcommunications.phone.wire.stringOrNull
import java.security.MessageDigest

/**
 * The ID a text is known by on the install, and its digest.
 *
 * The ID is the store's row number joined with a short digest of the row's number, time,
 * address and words. The store can give a deleted message's row number to a new message, and
 * a restored phone can change every row number, so the row number alone cannot be trusted.
 */
object TextIdentity {
    private const val DIGEST_HEX_CHARS = 16

    fun digest(row: SmsRow): String {
        // Each part is length-prefixed so no two different rows encode alike.
        val canonical = buildString {
            append("sms-v1")
            part(row.id.toString())
            part(row.dateMs.toString())
            part(row.address.orEmpty())
            part(row.body.orEmpty())
        }
        return sha256Hex(canonical).take(DIGEST_HEX_CHARS)
    }

    /** The phone's ID for the text, as `text_add`'s `provider_id` takes it. */
    fun providerId(row: SmsRow): String = "${row.id}.${digest(row)}"

    private fun StringBuilder.part(value: String) {
        append('|').append(value.length).append(':').append(value)
    }

    internal fun sha256Hex(text: String): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }
    }
}

/**
 * One `text_add` call built from one finished row. Contract: modules/sources/src/text-add.ts.
 *
 * The request ID is derived from the line and the whole body, so the same text is always sent
 * with the same request ID (a retry gets the install's kept answer) and a changed body is never
 * sent under an old request ID.
 */
class TextAddRequest private constructor(
    val providerId: String,
    val requestId: String,
    val happenedAtMs: Long,
    val bodyJson: String,
) {
    // Debug output never shows the number or the words.
    override fun toString(): String = "TextAddRequest(providerId=$providerId)"

    companion object {
        const val MAX_WORDS = 20_000
        const val MAX_PARTY = 500
        private const val REQUEST_PREFIX = "txt."
        private const val REQUEST_HEX_CHARS = 40

        fun from(row: SmsRow, lineId: String): TextAddRequest {
            require(row.isFinished) { "Only finished rows are sent." }
            val providerId = TextIdentity.providerId(row)
            val party = TextCleaner.cut(singleLine(row.address), MAX_PARTY).trimEnd().ifEmpty { "unknown" }
            val incoming = row.type == SmsRow.TYPE_INBOX
            var words = TextCleaner.words(row.body.orEmpty(), MAX_WORDS)
            var json = encode(row, lineId, providerId, party, incoming, words)
            // A body over the transport's cap is shortened rather than never sent.
            while (json.toByteArray(Charsets.UTF_8).size > CaptureContractLimits.MAX_BODY_BYTES - 256 && words.isNotEmpty()) {
                words = TextCleaner.words(words, words.length * 3 / 4)
                json = encode(row, lineId, providerId, party, incoming, words)
            }
            val requestId = REQUEST_PREFIX + TextIdentity.sha256Hex("$lineId\n$json").take(REQUEST_HEX_CHARS)
            val withId = encode(row, lineId, providerId, party, incoming, words, requestId)
            return TextAddRequest(providerId, requestId, row.dateMs, withId)
        }

        private fun encode(
            row: SmsRow,
            lineId: String,
            providerId: String,
            party: String,
            incoming: Boolean,
            words: String,
            requestId: String? = null,
        ): String = JsonCodec.encode(
            JsonCodec.obj(
                "request_id" to requestId?.let { JsonValue.Str(it) },
                "line" to JsonValue.Str(lineId),
                "via" to JsonValue.Str("sms"),
                "provider_id" to JsonValue.Str(providerId),
                "thread" to row.threadId?.takeIf { it > 0 }?.let { JsonValue.Str(it.toString()) },
                "direction" to JsonValue.Str(if (incoming) "in" else "out"),
                "with" to JsonValue.Str(party),
                "sender" to if (incoming) JsonValue.Str(party) else null,
                "happened_at" to JsonValue.Str(UtcTime.format(row.dateMs)),
                "words" to JsonValue.Str(words),
                "attachments" to JsonValue.Num("0"),
            ),
        )

        private fun singleLine(value: String?): String =
            TextCleaner.wellFormed(value.orEmpty())
                .map { if (it.code < 0x20 || it.code == 0x7F) ' ' else it }
                .joinToString("")
                .trim()
    }
}

/** Makes a text's words acceptable to `text_add` without changing what can be read. */
object TextCleaner {
    /**
     * Line breaks become `\n`, any other control character but a tab becomes a space, a
     * broken character becomes U+FFFD, and the words are cut at [max] UTF-16 units without
     * splitting a character.
     */
    fun words(raw: String, max: Int): String {
        val normalized = wellFormed(raw).replace("\r\n", "\n").replace('\r', '\n')
        val cleaned = buildString(normalized.length) {
            for (ch in normalized) {
                append(if ((ch.code < 0x20 && ch != '\n' && ch != '\t') || ch.code == 0x7F) ' ' else ch)
            }
        }
        return cut(cleaned, max)
    }

    /** The first [max] UTF-16 units of [value], never ending inside a character. */
    fun cut(value: String, max: Int): String {
        if (value.length <= max) return value
        var end = max
        if (end > 0 && Character.isHighSurrogate(value[end - 1])) end -= 1
        return value.substring(0, end)
    }

    fun wellFormed(raw: String): String {
        val out = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            when {
                Character.isHighSurrogate(ch) && i + 1 < raw.length && Character.isLowSurrogate(raw[i + 1]) -> {
                    out.append(ch).append(raw[i + 1])
                    i += 2
                    continue
                }
                Character.isSurrogate(ch) -> out.append('�')
                else -> out.append(ch)
            }
            i += 1
        }
        return out.toString()
    }
}

/** What the install answered to one `text_add`. */
sealed interface TextAddResult {
    /** The install holds this exact text: `added`, or `already_have` for the same text. */
    data class Acknowledged(val added: Boolean) : TextAddResult

    /** A definite answer that the install will not take this text: `id_in_use` or `too_old`. */
    data class Declined(val result: String, val description: String) : TextAddResult

    /** The install will take it later, and nothing was stored: retry the same request. */
    data class Held(val result: String, val description: String) : TextAddResult

    /** The device's sign-in or standing was refused. */
    data class SignInRefused(val result: String, val description: String) : TextAddResult

    /** The install refused the request's form. Capture stops at this text rather than skip it. */
    data class Rejected(val result: String, val description: String) : TextAddResult

    /** No answer, or one that cannot be trusted: the text may or may not have landed. */
    data class Unknown(val description: String) : TextAddResult

    companion object {
        fun parse(jsonText: String): TextAddResult {
            val obj = try {
                JsonCodec.parseObject(jsonText)
            } catch (_: JsonFormatException) {
                return Unknown("Diligent returned an unreadable answer.")
            }
            val result = obj.stringOrNull("result") ?: return Unknown("Diligent returned an incomplete answer.")
            val description = obj.stringOrNull("description").orEmpty()
            return when (result) {
                "added" -> Acknowledged(added = true)
                "already_have" -> Acknowledged(added = false)
                "id_in_use", "too_old" -> Declined(result, description)
                "door_off", "limit_reached", "dated_ahead", "unknown_line" -> Held(result, description)
                "not_signed_in", "switched_off", "not_allowed" -> SignInRefused(result, description)
                "invalid_input", "request_id_reused" -> Rejected(result, description)
                else -> Unknown(description.ifBlank { "Diligent is unavailable ($result)." })
            }
        }
    }
}
