package com.diligentcommunications.phone.texts

/**
 * One row of Android's SMS store, as the reader needs it. Only finished rows are ever sent:
 * received (`inbox`) and sent. Drafts, rows still sending (`outbox`, `queued`) and failed
 * sends are never sent. See https://developer.android.com/reference/android/provider/Telephony.Sms
 */
data class SmsRow(
    val id: Long,
    val threadId: Long?,
    val address: String?,
    val dateMs: Long,
    val type: Int,
    val body: String?,
) {
    val isFinished: Boolean get() = type == TYPE_INBOX || type == TYPE_SENT

    /**
     * A send that has not settled: still going out, queued, or failed and open to a retry. It
     * may still become a sent row keeping its old time.
     */
    val isUnsettled: Boolean get() = type == TYPE_OUTBOX || type == TYPE_QUEUED || type == TYPE_FAILED

    // Debug output never shows the number or the words.
    override fun toString(): String = "SmsRow(id=$id, type=$type, dateMs=$dateMs)"

    companion object {
        // Values of Telephony.TextBasedSmsColumns.MESSAGE_TYPE_*.
        const val TYPE_INBOX = 1
        const val TYPE_SENT = 2
        const val TYPE_DRAFT = 3
        const val TYPE_OUTBOX = 4
        const val TYPE_FAILED = 5
        const val TYPE_QUEUED = 6
    }
}

/**
 * The reader's two bookmarks. Everything at or below both has been handled.
 * - [rowMark]: by the order rows were added (`_id`). It catches a row added late with an old
 *   time, such as a send that finished keeping the time it was started.
 * - [dateMark] with [dateMarkId]: by time, ties broken by `_id`. It keeps texts of the same
 *   moment in order.
 * A row is still to handle when `_id > rowMark` or `(date, _id) > (dateMark, dateMarkId)`.
 */
data class SmsMarks(
    val rowMark: Long,
    val dateMark: Long,
    val dateMarkId: Long,
) {
    /** After the time bookmark: a new row. */
    fun isNew(row: SmsRow): Boolean = isNew(row.dateMs, row.id)

    fun isNew(dateMs: Long, id: Long): Boolean =
        dateMs > dateMark || (dateMs == dateMark && id > dateMarkId)

    /** After the row bookmark only: a row added late with a time already passed. */
    fun isLate(row: SmsRow): Boolean = row.id > rowMark && !isNew(row)

    fun isAfter(row: SmsRow): Boolean = isNew(row) || row.id > rowMark
}

/** Counts of finished rows still to send, and their times. Never the rows themselves. */
data class SmsBacklog(
    val count: Long,
    val oldestMs: Long?,
    val newestMs: Long?,
) {
    companion object {
        val EMPTY = SmsBacklog(0L, null, null)
    }
}

/**
 * Read access to the SMS store. The Android implementation queries the Telephony provider,
 * selecting only finished rows (`type` 1 and 2).
 */
interface SmsSource {
    /** Whether this app may read the store now (the runtime grant of READ_SMS). */
    fun canRead(): Boolean

    /** Finished late rows ([SmsMarks.isLate]) dated at or after [sinceMs], by `_id`, at most [limit]. */
    fun lateRows(marks: SmsMarks, sinceMs: Long, limit: Int): List<SmsRow>

    /** Finished new rows ([SmsMarks.isNew]), oldest first by `(date, _id)`, at most [limit]. */
    fun newRows(marks: SmsMarks, limit: Int): List<SmsRow>

    /** The lowest `_id` of a finished new row, or null when there is none. */
    fun lowestNewId(marks: SmsMarks): Long?

    /** How many finished rows are late (dated at or after [sinceMs]) or new, and their times. */
    fun backlog(marks: SmsMarks, sinceMs: Long): SmsBacklog

    /** The lowest `_id` of an unsettled row ([SmsRow.isUnsettled]) dated at or after [sinceMs]. */
    fun lowestUnsettledIdSince(sinceMs: Long): Long?

    /** The highest `_id` of any row dated at or before [atMs], or 0 when there is none. */
    fun highestIdAtOrBefore(atMs: Long): Long
}
