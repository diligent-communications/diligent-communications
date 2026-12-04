package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonFormatException
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.boolOrNull
import com.diligentcommunications.phone.wire.intOrNull
import com.diligentcommunications.phone.wire.longOrNull
import com.diligentcommunications.phone.wire.stringOrNull

/** Where text capture stands after its last run, as the Status screen and the report say it. */
enum class TextRunState(val wire: String) {
    /** Every finished text after the bookmarks is acknowledged by the install. */
    CAPTURING("capturing"),

    /** The person has not turned texts capture on in this app. */
    CONSENT_OFF("consent_off"),

    /** This phone holds no working pairing. */
    NOT_PAIRED("not_paired"),

    /** The phone was paired to a different line or install since capture was turned on. */
    NEW_LINE("new_line"),

    /** Android has not granted READ_SMS to this app. */
    NO_PERMISSION("no_permission"),

    /** A text got no trustworthy answer (offline, timeout, 5xx). It is sent again, unchanged. */
    WAITING("waiting"),

    /**
     * Not now. Before any read: the last noted check-in for this pairing did not say the Texts
     * door is on (`door_off`, `door_unconfirmed`). From the install: door off, daily limit,
     * dated ahead, or line unknown.
     */
    HELD("held"),

    /** The install refused this phone's sign-in or standing. */
    SIGN_IN_REFUSED("sign_in_refused"),

    /** The install refused a text's form. Capture stops at it rather than skip it. */
    REJECTED("rejected"),
    ;

    companion object {
        fun fromWire(value: String?): TextRunState? = entries.firstOrNull { it.wire == value }
    }
}

/**
 * Text capture's saved state: consent, the two bookmarks, the IDs of texts handled
 * most recently, and counts. It holds no words, numbers or names of any text.
 */
data class TextCaptureState(
    val consent: Boolean = false,
    val consentAtMs: Long? = null,
    val lineId: String? = null,
    val installOrigin: String? = null,
    val marks: SmsMarks? = null,
    val handledIds: List<String> = emptyList(),
    val acknowledgedTotal: Long = 0L,
    val addedTotal: Long = 0L,
    val declinedTotal: Long = 0L,
    val lastDeclined: String? = null,
    val skippedEmptyTotal: Long = 0L,
    val lastAcknowledgedAtMs: Long? = null,
    val newestAcknowledgedTextMs: Long? = null,
    val pending: Long = 0L,
    val oldestPendingMs: Long? = null,
    val newestPendingMs: Long? = null,
    val lastRunAtMs: Long? = null,
    val lastRun: TextRunState? = null,
    val lastRunResult: String? = null,
    val lastRunDetail: String? = null,
    val permissionRefused: Boolean = false,
) {
    fun encodeJson(): String = JsonCodec.encode(
        JsonCodec.obj(
            "schema_version" to JsonValue.Num(SCHEMA_VERSION.toString()),
            "consent" to JsonValue.Bool(consent),
            "consent_at_ms" to consentAtMs?.num(),
            "line_id" to lineId?.let { JsonValue.Str(it) },
            "install_origin" to installOrigin?.let { JsonValue.Str(it) },
            "row_mark" to marks?.rowMark?.num(),
            "date_mark" to marks?.dateMark?.num(),
            "date_mark_id" to marks?.dateMarkId?.num(),
            "handled_ids" to JsonValue.Arr(handledIds.map { JsonValue.Str(it) }),
            "acknowledged_total" to acknowledgedTotal.num(),
            "added_total" to addedTotal.num(),
            "declined_total" to declinedTotal.num(),
            "last_declined" to lastDeclined?.let { JsonValue.Str(it) },
            "skipped_empty_total" to skippedEmptyTotal.num(),
            "last_acknowledged_at_ms" to lastAcknowledgedAtMs?.num(),
            "newest_acknowledged_text_ms" to newestAcknowledgedTextMs?.num(),
            "pending" to pending.num(),
            "oldest_pending_ms" to oldestPendingMs?.num(),
            "newest_pending_ms" to newestPendingMs?.num(),
            "last_run_at_ms" to lastRunAtMs?.num(),
            "last_run" to lastRun?.let { JsonValue.Str(it.wire) },
            "last_run_result" to lastRunResult?.let { JsonValue.Str(it) },
            "last_run_detail" to lastRunDetail?.let { JsonValue.Str(it) },
            "permission_refused" to JsonValue.Bool(permissionRefused),
        ),
    )

    /** When the newest text this phone knows of happened: sent, or still to send. */
    val newestKnownTextMs: Long?
        get() = listOfNotNull(newestAcknowledgedTextMs, newestPendingMs).maxOrNull()

    // Debug output never shows handled IDs.
    override fun toString(): String =
        "TextCaptureState(consent=$consent, lastRun=$lastRun, pending=$pending, acknowledged=$acknowledgedTotal)"

    companion object {
        private const val SCHEMA_VERSION = 1
        const val MAX_HANDLED_IDS = 500

        private fun Long.num(): JsonValue = JsonValue.Num(toString())

        fun decodeJson(text: String): TextCaptureState? {
            val obj = try {
                JsonCodec.parseObject(text)
            } catch (_: JsonFormatException) {
                return null
            }
            if (obj.intOrNull("schema_version") != SCHEMA_VERSION) return null
            val rowMark = obj.longOrNull("row_mark")
            val dateMark = obj.longOrNull("date_mark")
            val dateMarkId = obj.longOrNull("date_mark_id")
            val ids = (obj.fields["handled_ids"] as? JsonValue.Arr)?.items
                ?.mapNotNull { (it as? JsonValue.Str)?.value }
                .orEmpty()
            return TextCaptureState(
                consent = obj.boolOrNull("consent") ?: false,
                consentAtMs = obj.longOrNull("consent_at_ms"),
                lineId = obj.stringOrNull("line_id"),
                installOrigin = obj.stringOrNull("install_origin"),
                marks = if (rowMark != null && dateMark != null && dateMarkId != null) {
                    SmsMarks(rowMark, dateMark, dateMarkId)
                } else {
                    null
                },
                handledIds = ids.takeLast(MAX_HANDLED_IDS),
                acknowledgedTotal = obj.longOrNull("acknowledged_total") ?: 0L,
                addedTotal = obj.longOrNull("added_total") ?: 0L,
                declinedTotal = obj.longOrNull("declined_total") ?: 0L,
                lastDeclined = obj.stringOrNull("last_declined"),
                skippedEmptyTotal = obj.longOrNull("skipped_empty_total") ?: 0L,
                lastAcknowledgedAtMs = obj.longOrNull("last_acknowledged_at_ms"),
                newestAcknowledgedTextMs = obj.longOrNull("newest_acknowledged_text_ms"),
                pending = obj.longOrNull("pending") ?: 0L,
                oldestPendingMs = obj.longOrNull("oldest_pending_ms"),
                newestPendingMs = obj.longOrNull("newest_pending_ms"),
                lastRunAtMs = obj.longOrNull("last_run_at_ms"),
                lastRun = TextRunState.fromWire(obj.stringOrNull("last_run")),
                lastRunResult = obj.stringOrNull("last_run_result"),
                lastRunDetail = obj.stringOrNull("last_run_detail"),
                permissionRefused = obj.boolOrNull("permission_refused") ?: false,
            )
        }
    }
}
