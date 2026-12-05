package com.diligentcommunications.phone.storage

import com.diligentcommunications.phone.wire.CaptureDoors
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonFormatException
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.intOrNull
import com.diligentcommunications.phone.wire.longOrNull
import com.diligentcommunications.phone.wire.objOrNull
import com.diligentcommunications.phone.wire.stringOrNull
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

enum class RefusalKind(val wireName: String) {
    SWITCHED_OFF("switched_off"),
    TOKEN_REFUSED("not_signed_in"),
    UNKNOWN_DEVICE("unknown_device"),
    NOT_ALLOWED("not_allowed"),
    INVALID_INPUT("invalid_input"),
    ;

    companion object {
        fun fromWireName(value: String?): RefusalKind? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * Non-secret metadata persisted in app-private noBackup storage.
 * Never contains the device token or any pairing code.
 */
data class PersistedCaptureState(
    val installOrigin: String,
    val deviceId: String,
    val lineId: String,
    val pairedAtEpochMs: Long,
    val lastCheckInAtEpochMs: Long? = null,
    val lastCheckInServerNowUtc: String? = null,
    val lastAttemptAtEpochMs: Long? = null,
    val lastAttemptResult: String? = null,
    val lastAttemptDetail: String? = null,
    val keptDays: Int? = null,
    val doors: CaptureDoors? = null,
    val clockSkewMs: Long? = null,
    val refusalKind: RefusalKind? = null,
    val refusalNotifiedForKind: RefusalKind? = null,
    /**
     * Set before a re-pair request is sent and cleared only by a definite answer: a replacement
     * sealed here, a refusal, or a later noted check-in with this token. While set, the phone
     * keeps this token but cannot promise it still works, because a landed re-pair stops it.
     */
    val pairingUncertainSinceEpochMs: Long? = null,
) {
    /** Same pairing record: a late answer for one pairing must never update another. */
    fun isSamePairingAs(other: PersistedCaptureState): Boolean =
        installOrigin == other.installOrigin &&
            deviceId == other.deviceId &&
            pairedAtEpochMs == other.pairedAtEpochMs

    fun encodeJson(): String {
        val obj = JsonCodec.obj(
            "schema_version" to JsonValue.Num(SCHEMA_VERSION.toString()),
            "install_origin" to JsonValue.Str(installOrigin),
            "device_id" to JsonValue.Str(deviceId),
            "line_id" to JsonValue.Str(lineId),
            "paired_at_epoch_ms" to JsonValue.Num(pairedAtEpochMs.toString()),
            "last_check_in_at_epoch_ms" to lastCheckInAtEpochMs?.let { JsonValue.Num(it.toString()) },
            "last_check_in_server_now_utc" to lastCheckInServerNowUtc?.let { JsonValue.Str(it) },
            "last_attempt_at_epoch_ms" to lastAttemptAtEpochMs?.let { JsonValue.Num(it.toString()) },
            "last_attempt_result" to lastAttemptResult?.let { JsonValue.Str(it) },
            "last_attempt_detail" to lastAttemptDetail?.let { JsonValue.Str(it) },
            "kept_days" to keptDays?.let { JsonValue.Num(it.toString()) },
            "doors" to doors?.toJson(),
            "clock_skew_ms" to clockSkewMs?.let { JsonValue.Num(it.toString()) },
            "refusal_kind" to refusalKind?.let { JsonValue.Str(it.wireName) },
            "refusal_notified_for_kind" to refusalNotifiedForKind?.let { JsonValue.Str(it.wireName) },
            "pairing_uncertain_since_epoch_ms" to pairingUncertainSinceEpochMs?.let { JsonValue.Num(it.toString()) },
        )
        return JsonCodec.encode(obj)
    }

    companion object {
        private const val SCHEMA_VERSION = 1

        fun decodeJson(text: String): PersistedCaptureState? {
            val obj = try {
                JsonCodec.parseObject(text)
            } catch (_: JsonFormatException) {
                return null
            }
            if (obj.intOrNull("schema_version") != SCHEMA_VERSION) return null
            val origin = obj.stringOrNull("install_origin")?.takeIf { it.isNotBlank() } ?: return null
            val deviceId = obj.stringOrNull("device_id")?.takeIf { it.isNotBlank() } ?: return null
            val lineId = obj.stringOrNull("line_id")?.takeIf { it.isNotBlank() } ?: return null
            val pairedAt = obj.longOrNull("paired_at_epoch_ms") ?: return null
            return PersistedCaptureState(
                installOrigin = origin,
                deviceId = deviceId,
                lineId = lineId,
                pairedAtEpochMs = pairedAt,
                lastCheckInAtEpochMs = obj.longOrNull("last_check_in_at_epoch_ms"),
                lastCheckInServerNowUtc = obj.stringOrNull("last_check_in_server_now_utc"),
                lastAttemptAtEpochMs = obj.longOrNull("last_attempt_at_epoch_ms"),
                lastAttemptResult = obj.stringOrNull("last_attempt_result"),
                lastAttemptDetail = obj.stringOrNull("last_attempt_detail"),
                keptDays = obj.intOrNull("kept_days"),
                doors = obj.objOrNull("doors")?.let { CaptureDoors.fromJson(it) },
                clockSkewMs = obj.longOrNull("clock_skew_ms"),
                refusalKind = RefusalKind.fromWireName(obj.stringOrNull("refusal_kind")),
                refusalNotifiedForKind = RefusalKind.fromWireName(obj.stringOrNull("refusal_notified_for_kind")),
                pairingUncertainSinceEpochMs = obj.longOrNull("pairing_uncertain_since_epoch_ms"),
            )
        }
    }
}

/**
 * Writes [bytes] to a temporary file beside [target], syncs it, then moves it over [target],
 * so a reader sees the old file or the new one and never a part of either.
 */
internal fun writeFileAtomically(target: File, bytes: ByteArray) {
    val temp = File(target.parentFile, "${target.name}.tmp")
    FileOutputStream(temp).use { out ->
        out.write(bytes)
        out.flush()
        out.fd.sync()
    }
    try {
        Files.move(
            temp.toPath(),
            target.toPath(),
            StandardCopyOption.REPLACE_EXISTING,
            StandardCopyOption.ATOMIC_MOVE,
        )
    } catch (_: Exception) {
        Files.move(
            temp.toPath(),
            target.toPath(),
            StandardCopyOption.REPLACE_EXISTING,
        )
    }
}

sealed interface LoadedPairing {
    data object Unpaired : LoadedPairing
    data class Paired(val state: PersistedCaptureState, val token: String) : LoadedPairing
    data class CorruptToken(val state: PersistedCaptureState, val reason: String) : LoadedPairing
}

/**
 * App-private persistence in noBackupFilesDir:
 * - Sealed token in `diligent_device_token.bin` (AES-256-GCM via AndroidKeyStore).
 * - Non-secret capture state in `diligent_device_state.json`.
 * Writes are atomic via temp file + fsync + replace.
 */
class AppPrivateStore(
    private val directory: File,
    private val cipher: TokenCipher,
) {
    private val tokenFile: File = File(directory, TOKEN_FILE_NAME)
    private val stateFile: File = File(directory, STATE_FILE_NAME)
    private val lock = Any()

    fun load(): LoadedPairing = synchronized(lock) {
        if (!stateFile.exists()) {
            return LoadedPairing.Unpaired
        }
        val stateText = try {
            stateFile.readText(Charsets.UTF_8)
        } catch (_: IOException) {
            return LoadedPairing.Unpaired
        }
        val state = PersistedCaptureState.decodeJson(stateText) ?: return LoadedPairing.Unpaired
        if (!tokenFile.exists()) {
            return LoadedPairing.CorruptToken(
                state = state,
                reason = "The sealed device token is missing. Pair this phone again.",
            )
        }
        return try {
            val sealed = tokenFile.readBytes()
            val plainBytes = cipher.unseal(sealed)
            val token = try {
                String(plainBytes, Charsets.UTF_8)
            } finally {
                plainBytes.fill(0)
            }
            if (token.isBlank()) {
                LoadedPairing.CorruptToken(
                    state = state,
                    reason = "The sealed device token is empty. Pair this phone again.",
                )
            } else {
                LoadedPairing.Paired(state = state, token = token)
            }
        } catch (_: Exception) {
            LoadedPairing.CorruptToken(
                state = state,
                reason = "The sealed device token could not be unlocked. Pair this phone again.",
            )
        }
    }

    /**
     * The saved pairing record without unsealing the token, or null when there is none. It
     * takes the same lock as [savePairing], so it never sees a new token with an old record.
     */
    fun loadState(): PersistedCaptureState? = synchronized(lock) {
        if (!stateFile.exists()) return null
        return try {
            PersistedCaptureState.decodeJson(stateFile.readText(Charsets.UTF_8))
        } catch (_: IOException) {
            null
        }
    }

    fun savePairing(state: PersistedCaptureState, token: String) = synchronized(lock) {
        ensureDirectory()
        val tokenBytes = token.toByteArray(Charsets.UTF_8)
        val sealed = try {
            cipher.seal(tokenBytes)
        } finally {
            tokenBytes.fill(0)
        }
        val stateBytes = state.encodeJson().toByteArray(Charsets.UTF_8)
        writeAtomically(tokenFile, sealed)
        writeAtomically(stateFile, stateBytes)
    }

    fun updateState(state: PersistedCaptureState) = synchronized(lock) {
        ensureDirectory()
        writeAtomically(stateFile, state.encodeJson().toByteArray(Charsets.UTF_8))
    }

    /**
     * Reads the saved state, applies [change] and writes the result, all under one lock, so a
     * check-in finishing and a pairing starting cannot overwrite each other's fields. [change]
     * returns null to write nothing (for example when the record is no longer the same pairing).
     * Returns the state written, or null when nothing was written.
     */
    fun modifyState(change: (PersistedCaptureState) -> PersistedCaptureState?): PersistedCaptureState? =
        synchronized(lock) {
            if (!stateFile.exists()) return null
            val current = try {
                PersistedCaptureState.decodeJson(stateFile.readText(Charsets.UTF_8))
            } catch (_: IOException) {
                null
            } ?: return null
            val next = change(current) ?: return null
            writeAtomically(stateFile, next.encodeJson().toByteArray(Charsets.UTF_8))
            next
        }

    fun clear() = synchronized(lock) {
        scrubAndDelete(tokenFile)
        scrubAndDelete(File(directory, "$TOKEN_FILE_NAME.tmp"))
        stateFile.delete()
        File(directory, "$STATE_FILE_NAME.tmp").delete()
    }

    private fun ensureDirectory() {
        if (!directory.exists() && !directory.mkdirs() && !directory.isDirectory) {
            throw IOException("Could not create app-private storage directory.")
        }
    }

    private fun writeAtomically(target: File, bytes: ByteArray) = writeFileAtomically(target, bytes)

    private fun scrubAndDelete(file: File) {
        if (!file.exists()) return
        try {
            val length = file.length().coerceAtMost(65_536L).toInt()
            if (length > 0) {
                FileOutputStream(file).use { out ->
                    out.write(ByteArray(length))
                    out.flush()
                    out.fd.sync()
                }
            }
        } catch (_: IOException) {
            // Best-effort overwrite before unlinking.
        }
        file.delete()
    }

    companion object {
        const val TOKEN_FILE_NAME = "diligent_device_token.bin"
        const val STATE_FILE_NAME = "diligent_device_state.json"
    }
}
