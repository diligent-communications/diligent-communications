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

/** How far the one saved outbound job has got. Each step is saved before the next call. */
enum class OutboundStage(val wire: String) {
    /** The exact job and its files are saved; the install has not acknowledged it yet. */
    SAVED("saved"),

    /** The install adopted the saved job and returned its pickup. */
    ADOPTED("adopted"),

    /** The phone claimed the journal; the carrier handoff may follow, at most once. */
    CLAIMED("claimed"),
    ;

    companion object {
        fun fromWire(value: String?): OutboundStage? = entries.firstOrNull { it.wire == value }
    }
}

/**
 * The one job this phone has saved. [jobJson] is the exact reserved job as the
 * install wrote it, files included; [handoffSaved] is set durably before the
 * carrier handoff so a restart after it never sends again.
 */
data class SavedJob(
    val jobJson: String,
    val stage: OutboundStage,
    val pickup: String? = null,
    val claimedJournal: String? = null,
    val handoffSaved: Boolean = false,
) {
    fun job(): OutboundJob? = try {
        OutboundJob.parse(JsonCodec.parseObject(jobJson))
    } catch (_: JsonFormatException) {
        null
    }

    fun encode(): JsonValue.Obj = JsonCodec.obj(
        "job_json" to JsonValue.Str(jobJson),
        "stage" to JsonValue.Str(stage.wire),
        "pickup" to pickup?.let { JsonValue.Str(it) },
        "claimed_journal" to claimedJournal?.let { JsonValue.Str(it) },
        "handoff_saved" to JsonValue.Bool(handoffSaved),
    )

    companion object {
        fun decode(value: JsonValue.Obj): SavedJob? {
            val jobJson = value.stringOrNull("job_json") ?: return null
            val stage = OutboundStage.fromWire(value.stringOrNull("stage")) ?: return null
            return SavedJob(jobJson, stage, value.stringOrNull("pickup"), value.stringOrNull("claimed_journal"),
                value.boolOrNull("handoff_saved") ?: false)
        }
    }
}

/** One receipt the radio gave, saved until the install acknowledges it. */
data class SavedReceipt(val intent: String, val attempt: String, val evidenceJson: String) {
    fun evidence(): OutboundEvidence? = try {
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
        OutboundEvidence(intent, line, attempt, phone, parts)
    } catch (_: JsonFormatException) {
        null
    }

    fun encode(): JsonValue.Obj = JsonCodec.obj(
        "intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt), "evidence" to JsonValue.Str(evidenceJson))
}

/**
 * The outbound journal: one saved job at a time, its files beside it, and the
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

    /** Saves exact bytes of one file, atomically, and returns the name it is kept under. */
    fun saveFile(attempt: String, index: Int, bytes: ByteArray): String = synchronized(lock) {
        if (!filesDirectory.exists() && !filesDirectory.mkdirs() && !filesDirectory.isDirectory) {
            throw IOException("Could not create the outbound file directory.")
        }
        val name = fileName(attempt, index)
        writeFileAtomically(File(filesDirectory, name), bytes)
        name
    }

    fun readFile(name: String): ByteArray? = synchronized(lock) {
        val file = fileFor(name) ?: return null
        if (!file.exists()) return null
        try {
            file.readBytes()
        } catch (_: IOException) {
            null
        }
    }

    fun deleteFiles(names: Collection<String>) = synchronized(lock) {
        for (name in names) fileFor(name)?.delete()
    }

    fun fileNames(attempt: String): List<String> = synchronized(lock) {
        (0 until OutboundLimits.MAX_FILES).map { fileName(attempt, it) }.filter { File(filesDirectory, it).exists() }
    }

    fun clear() = synchronized(lock) {
        stateFile.delete()
        File(directory, "$STATE_FILE_NAME.tmp").delete()
        filesDirectory.listFiles()?.forEach { it.delete() }
    }

    private fun fileName(attempt: String, index: Int): String = "$attempt-$index.pdf"

    private fun fileFor(name: String): File? =
        if (FILE_NAME.matches(name)) File(filesDirectory, name) else null

    private fun read(): OutboundState {
        if (!stateFile.exists()) return OutboundState()
        return try {
            OutboundState.decodeJson(stateFile.readText(Charsets.UTF_8)) ?: OutboundState()
        } catch (_: IOException) {
            OutboundState()
        }
    }

    private fun write(state: OutboundState) {
        if (!directory.exists()) directory.mkdirs()
        writeFileAtomically(stateFile, state.encodeJson().toByteArray(Charsets.UTF_8))
    }

    companion object {
        const val STATE_FILE_NAME = "diligent_text_outbound.json"
        const val FILES_DIRECTORY_NAME = "diligent_outbound_files"
        private val FILE_NAME = Regex("^[A-Za-z0-9._:-]{1,120}-[0-9]{1,2}\\.pdf$")
    }
}

/**
 * Outbound's saved state. It holds no words or file bytes: those are in the job
 * record and its files, both app-private, and are deleted once the attempt is
 * settled or discarded.
 */
data class OutboundState(
    val job: SavedJob? = null,
    val receipt: SavedReceipt? = null,
    val lastResult: String? = null,
    val lastResultAtMs: Long? = null,
    val sentTotal: Long = 0L,
    val settledTotal: Long = 0L,
    val discardedTotal: Long = 0L,
    /** Set when the install closed an approval: the person must confirm the text again. */
    val freshApprovalNeeded: Boolean = false,
) {
    fun encodeJson(): String = JsonCodec.encode(JsonCodec.obj(
        "schema_version" to JsonValue.Num(SCHEMA_VERSION.toString()),
        "job" to job?.encode(),
        "receipt" to receipt?.encode(),
        "last_result" to lastResult?.let { JsonValue.Str(it) },
        "last_result_at_ms" to lastResultAtMs?.let { JsonValue.Num(it.toString()) },
        "sent_total" to JsonValue.Num(sentTotal.toString()),
        "settled_total" to JsonValue.Num(settledTotal.toString()),
        "discarded_total" to JsonValue.Num(discardedTotal.toString()),
        "fresh_approval_needed" to JsonValue.Bool(freshApprovalNeeded),
    ))

    companion object {
        private const val SCHEMA_VERSION = 1

        fun decodeJson(text: String): OutboundState? {
            val obj = try {
                JsonCodec.parseObject(text)
            } catch (_: JsonFormatException) {
                return null
            }
            if (obj.intOrNull("schema_version") != SCHEMA_VERSION) return null
            return OutboundState(
                job = obj.objOrNull("job")?.let { SavedJob.decode(it) },
                receipt = obj.objOrNull("receipt")?.let { value ->
                    val intent = value.stringOrNull("intent")
                    val attempt = value.stringOrNull("attempt")
                    val evidence = value.stringOrNull("evidence")
                    if (intent == null || attempt == null || evidence == null) null else SavedReceipt(intent, attempt, evidence)
                },
                lastResult = obj.stringOrNull("last_result"),
                lastResultAtMs = obj.longOrNull("last_result_at_ms"),
                sentTotal = obj.longOrNull("sent_total") ?: 0L,
                settledTotal = obj.longOrNull("settled_total") ?: 0L,
                discardedTotal = obj.longOrNull("discarded_total") ?: 0L,
                freshApprovalNeeded = obj.boolOrNull("fresh_approval_needed") ?: false,
            )
        }
    }
}
