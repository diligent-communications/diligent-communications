package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.storage.writeFileAtomically
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonFormatException
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.boolOrNull
import com.diligentcommunications.phone.wire.intOrNull
import com.diligentcommunications.phone.wire.longOrNull
import com.diligentcommunications.phone.wire.objOrNull
import com.diligentcommunications.phone.wire.stringOrNull
import java.io.File
import java.io.IOException

/** A saved grant is always consumed. Only the fresh response can reach the radio. */
data class SavedJob(val jobJson: String, val consumed: Boolean = false) {
    fun job(): OutboundJob? = try {
        OutboundJob.parse(JsonCodec.parseObject(jobJson))
    } catch (_: JsonFormatException) {
        null
    }

    fun encode(): JsonValue.Obj = JsonCodec.obj(
        "job_json" to JsonValue.Str(jobJson), "consumed" to JsonValue.Bool(consumed),
    )

    companion object {
        fun decode(value: JsonValue.Obj): SavedJob? {
            val jobJson = value.stringOrNull("job_json") ?: return null
            return SavedJob(jobJson, value.boolOrNull("consumed") ?: false)
        }
    }
}

/** One receipt the radio gave, saved until the install acknowledges it. */
data class SavedReceipt(val intent: String, val attempt: String, val evidenceJson: String) {
    fun evidence(): OutboundEvidence? {
        return try {
            val value = JsonCodec.parseObject(evidenceJson)
            val intent = value.stringOrNull("intent")
            val line = value.stringOrNull("line")
            val attempt = value.stringOrNull("attempt")
            val phone = value.stringOrNull("phone")
            val partsValue = value.fields["parts"]
            val parts = when (partsValue) {
                JsonValue.Null -> null
                is JsonValue.Str -> if (partsValue.value == "not_submitted") null else return null
                is JsonValue.Arr -> partsValue.items.map { item ->
                    val part = item as? JsonValue.Obj ?: return null
                    val index = part.intOrNull("index") ?: return null
                    val send = part.stringOrNull("send") ?: return null
                    val delivery = part.boolOrNull("delivery") ?: return null
                    ReceiptPart(index, send, delivery)
                }
                else -> return null
            }
            if (intent == null || line == null || attempt == null || phone == null) return null
            OutboundEvidence(intent, line, attempt, phone, parts, (partsValue as? JsonValue.Str)?.value == "not_submitted")
        } catch (_: JsonFormatException) {
            null
        }
    }

    fun encode(): JsonValue.Obj = JsonCodec.obj(
        "intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt), "evidence" to JsonValue.Str(evidenceJson))
}

/**
 * The outbound journal holds one saved job at a time and the
 * last receipt until the install acknowledges it. Writes are atomic and under
 * one lock, so a process killed at any point reads either the old record or the
 * new one, never half of each.
 */
class OutboundJournal(private val directory: File) {
    private val lock = Any()
    private val stateFile: File get() = File(directory, STATE_FILE_NAME)
    private val filesDirectory: File get() = File(directory, FILES_DIRECTORY_NAME)

    fun load(): OutboundState = synchronized(lock) { read() }

    fun modify(change: (OutboundState) -> OutboundState): OutboundState = synchronized(lock) {
        val current = read()
        val next = change(current)
        if (next != current) write(next) else next
        next
    }

    // Files can only come from v1; they have no valid submission path in v2.
    fun discardLegacyFiles() = synchronized(lock) {
        filesDirectory.listFiles()?.forEach { it.delete() }
    }

    fun clear() = synchronized(lock) {
        stateFile.delete()
        File(directory, "$STATE_FILE_NAME.tmp").delete()
        filesDirectory.listFiles()?.forEach { it.delete() }
    }

    private fun read(): OutboundState {
        if (!stateFile.exists()) return OutboundState()
        val obj = try {
            JsonCodec.parseObject(stateFile.readText(Charsets.UTF_8))
        } catch (_: IOException) {
            return OutboundState()
        } catch (_: JsonFormatException) {
            return OutboundState()
        }
        val state = OutboundState.decode(obj) ?: return OutboundState()
        if (obj.intOrNull("schema_version") == 1) {
            discardLegacyFiles()
            try {
                write(state)
            } catch (_: IOException) {
                // Keep the safe decoded state and retry the migration on the next read.
            }
        }
        return state
    }

    private fun write(state: OutboundState) {
        if (!directory.exists()) directory.mkdirs()
        writeFileAtomically(stateFile, state.encodeJson().toByteArray(Charsets.UTF_8))
    }

    companion object {
        const val STATE_FILE_NAME = "diligent_text_outbound.json"
        const val FILES_DIRECTORY_NAME = "diligent_outbound_files"
    }
}

/** The job and evidence live in app-private storage until reconciled. */
data class OutboundState(
    val job: SavedJob? = null,
    val receipt: SavedReceipt? = null,
    val legacyReceipt: SavedReceipt? = null,
    val lastResult: String? = null,
    val lastResultAtMs: Long? = null,
    val sentTotal: Long = 0L,
    val settledTotal: Long = 0L,
    val discardedTotal: Long = 0L,
    /** Set when the install closed an approval: the person must confirm the text again. */
    val freshApprovalNeeded: Boolean = false,
    val sendStatusUnknown: Boolean = false,
) {
    val hasUncertainSend: Boolean
        get() = sendStatusUnknown || job?.consumed == true || receipt != null || lastResult == "unknown"

    fun encodeJson(): String = JsonCodec.encode(JsonCodec.obj(
        "schema_version" to JsonValue.Num(SCHEMA_VERSION.toString()),
        "job" to job?.encode(),
        "receipt" to receipt?.encode(),
        "legacy_receipt" to legacyReceipt?.encode(),
        "last_result" to lastResult?.let { JsonValue.Str(it) },
        "last_result_at_ms" to lastResultAtMs?.let { JsonValue.Num(it.toString()) },
        "sent_total" to JsonValue.Num(sentTotal.toString()),
        "settled_total" to JsonValue.Num(settledTotal.toString()),
        "discarded_total" to JsonValue.Num(discardedTotal.toString()),
        "fresh_approval_needed" to JsonValue.Bool(freshApprovalNeeded),
        "send_status_unknown" to JsonValue.Bool(sendStatusUnknown),
    ))

    companion object {
        private const val SCHEMA_VERSION = 2

        internal fun decode(obj: JsonValue.Obj): OutboundState? {
            val version = obj.intOrNull("schema_version")
            if (version != 1 && version != SCHEMA_VERSION) return null
            fun receipt(field: String): SavedReceipt? {
                val value = obj.objOrNull(field) ?: return null
                val intent = value.stringOrNull("intent") ?: return null
                val attempt = value.stringOrNull("attempt") ?: return null
                val evidence = value.stringOrNull("evidence") ?: return null
                return SavedReceipt(intent, attempt, evidence)
            }
            val old = version == 1
            val saved = obj.objOrNull("job")
            val job = if (old) null else saved?.let(SavedJob::decode)
            val currentReceipt = if (old) null else receipt("receipt")
            val legacy = receipt(if (old) "receipt" else "legacy_receipt")
            // V1 "sent" is insufficient evidence for either confirmation or an in-flight warning.
            val result = obj.stringOrNull("last_result").takeUnless { old && it == "sent" }
            val handoff = old && saved?.boolOrNull("handoff_saved") == true
            val quarantined = old && saved != null
            val uncertain = handoff || legacy != null ||
                (obj.boolOrNull("send_status_unknown") ?: (result == "unknown" && currentReceipt == null && job?.consumed != true))
            return OutboundState(
                job = job,
                receipt = currentReceipt,
                legacyReceipt = legacy,
                lastResult = when {
                    old && uncertain -> "unknown"
                    quarantined -> "quarantined"
                    else -> result
                },
                lastResultAtMs = obj.longOrNull("last_result_at_ms"),
                sentTotal = if (old) 0L else obj.longOrNull("sent_total") ?: 0L,
                settledTotal = obj.longOrNull("settled_total") ?: 0L,
                discardedTotal = (obj.longOrNull("discarded_total") ?: 0L) + if (quarantined) 1 else 0,
                freshApprovalNeeded = !(old && uncertain) && (quarantined || obj.boolOrNull("fresh_approval_needed") == true),
                sendStatusUnknown = uncertain,
            )
        }
    }
}
