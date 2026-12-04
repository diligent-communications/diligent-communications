package com.diligentcommunications.phone.texts

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.provider.Telephony

/**
 * Reads the SMS store through the Telephony provider, which needs only READ_SMS.
 * https://developer.android.com/reference/android/provider/Telephony.Sms
 * https://developer.android.com/reference/android/Manifest.permission#READ_SMS
 *
 * Every query selects finished rows only (`type` inbox or sent) unless it is looking for an
 * unsettled send. Rows are read from the cursor one at a time and reading stops at the limit.
 */
class AndroidSmsSource(private val context: Context) : SmsSource {
    private val resolver get() = context.contentResolver

    override fun canRead(): Boolean =
        context.checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED

    override fun lateRows(marks: SmsMarks, sinceMs: Long, limit: Int): List<SmsRow> = readRows(
        selection = "$FINISHED AND ${Telephony.Sms._ID} > ? AND NOT $NEW AND ${Telephony.Sms.DATE} >= ?",
        args = arrayOf(marks.rowMark.toString()) + newArgs(marks) + sinceMs.toString(),
        sortOrder = "${Telephony.Sms._ID} ASC",
        limit = limit,
    )

    override fun newRows(marks: SmsMarks, limit: Int): List<SmsRow> = readRows(
        selection = "$FINISHED AND $NEW",
        args = newArgs(marks),
        sortOrder = "${Telephony.Sms.DATE} ASC, ${Telephony.Sms._ID} ASC",
        limit = limit,
    )

    override fun lowestNewId(marks: SmsMarks): Long? = firstLong(
        projection = Telephony.Sms._ID,
        selection = "$FINISHED AND $NEW",
        args = newArgs(marks),
        sortOrder = "${Telephony.Sms._ID} ASC",
    )

    override fun backlog(marks: SmsMarks, sinceMs: Long): SmsBacklog {
        val selection = "$FINISHED AND ($NEW OR (${Telephony.Sms._ID} > ? AND ${Telephony.Sms.DATE} >= ?))"
        val args = newArgs(marks) + marks.rowMark.toString() + sinceMs.toString()
        var count = 0L
        var oldest: Long? = null
        var newest: Long? = null
        query(arrayOf(Telephony.Sms.DATE), selection, args, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                val date = cursor.getLong(0)
                count += 1
                oldest = minOf(oldest ?: date, date)
                newest = maxOf(newest ?: date, date)
            }
        }
        return SmsBacklog(count, oldest, newest)
    }

    override fun lowestUnsettledIdSince(sinceMs: Long): Long? = firstLong(
        projection = Telephony.Sms._ID,
        selection = "${Telephony.Sms.TYPE} IN ($UNSETTLED_TYPES) AND ${Telephony.Sms.DATE} >= ?",
        args = arrayOf(sinceMs.toString()),
        sortOrder = "${Telephony.Sms._ID} ASC",
    )

    override fun highestIdAtOrBefore(atMs: Long): Long = firstLong(
        projection = Telephony.Sms._ID,
        selection = "${Telephony.Sms.DATE} <= ?",
        args = arrayOf(atMs.toString()),
        sortOrder = "${Telephony.Sms._ID} DESC",
    ) ?: 0L

    private fun newArgs(marks: SmsMarks): Array<String> =
        arrayOf(marks.dateMark.toString(), marks.dateMark.toString(), marks.dateMarkId.toString())

    private fun readRows(selection: String, args: Array<String>, sortOrder: String, limit: Int): List<SmsRow> {
        val rows = ArrayList<SmsRow>()
        query(PROJECTION, selection, args, sortOrder)?.use { cursor ->
            while (rows.size < limit && cursor.moveToNext()) {
                rows += SmsRow(
                    id = cursor.getLong(0),
                    threadId = if (cursor.isNull(1)) null else cursor.getLong(1),
                    address = cursor.stringOrNull(2),
                    dateMs = cursor.getLong(3),
                    type = cursor.getInt(4),
                    body = cursor.stringOrNull(5),
                )
            }
        }
        return rows
    }

    private fun firstLong(projection: String, selection: String, args: Array<String>, sortOrder: String): Long? =
        query(arrayOf(projection), selection, args, sortOrder)?.use { cursor ->
            if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null
        }

    private fun query(projection: Array<String>, selection: String, args: Array<String>, sortOrder: String?): Cursor? =
        resolver.query(Telephony.Sms.CONTENT_URI, projection, selection, args, sortOrder)

    private fun Cursor.stringOrNull(index: Int): String? = if (isNull(index)) null else getString(index)

    companion object {
        private val PROJECTION = arrayOf(
            Telephony.Sms._ID,
            Telephony.Sms.THREAD_ID,
            Telephony.Sms.ADDRESS,
            Telephony.Sms.DATE,
            Telephony.Sms.TYPE,
            Telephony.Sms.BODY,
        )
        private val FINISHED = "${Telephony.Sms.TYPE} IN (${SmsRow.TYPE_INBOX}, ${SmsRow.TYPE_SENT})"
        private val NEW = "(${Telephony.Sms.DATE} > ? OR (${Telephony.Sms.DATE} = ? AND ${Telephony.Sms._ID} > ?))"
        private val UNSETTLED_TYPES = "${SmsRow.TYPE_OUTBOX}, ${SmsRow.TYPE_QUEUED}, ${SmsRow.TYPE_FAILED}"
    }
}
