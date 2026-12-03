package com.diligentcommunications.phone.wire

import java.net.URI
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException

/**
 * Exact wire contracts matching Diligent Communications' landed capture endpoints:
 * - POST /api/capture_pair_finish (modules/access/src/capture.ts)
 * - POST /api/capture_report (modules/sources/src/capture-health.ts)
 */
object CaptureContractLimits {
    const val MAX_BODY_BYTES = 65_536
    const val MAX_PAIRING_CODE_LENGTH = 200
    const val MAX_APP_VERSION_LENGTH = 60
    const val MAX_LINE_NUMBER_LENGTH = 40
    const val SILENT_THRESHOLD_MS = 3L * 60L * 60L * 1000L // Matches SILENT_MS in capture-health.ts
    const val CLOCK_SKEW_WARNING_MS = 5L * 60L * 1000L
    const val PAIRING_CODE_PREFIX = "dlp_"
}

object UtcTime {
    private val FORMATTER: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

    fun format(epochMillis: Long): String = FORMATTER.format(Instant.ofEpochMilli(epochMillis))

    fun parseEpochMillis(text: String): Long? {
        if (!text.endsWith("Z") || text.length < 20 || text.length > 30) return null
        return try {
            Instant.parse(text).toEpochMilli()
        } catch (_: DateTimeParseException) {
            null
        }
    }
}

@JvmInline
value class InstallOrigin private constructor(val origin: String) {
    fun operationUrl(operationName: String): String = "$origin/api/$operationName"

    override fun toString(): String = origin

    companion object {
        private val LOOPBACK_HOSTS = setOf("localhost", "127.0.0.1", "[::1]", "::1")

        fun parse(raw: String, allowLoopbackHttp: Boolean = false): Result<InstallOrigin> {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) {
                return Result.failure(IllegalArgumentException("Enter the Diligent install address."))
            }
            if (trimmed.any { it.code < 0x20 || it.code == 0x7F || it.isWhitespace() }) {
                return Result.failure(IllegalArgumentException("The install address cannot contain spaces or control characters."))
            }
            val uri = try {
                URI(trimmed)
            } catch (_: Exception) {
                return Result.failure(IllegalArgumentException("Enter a valid https:// install address."))
            }
            val scheme = uri.scheme?.lowercase()
            if (scheme == null) {
                return Result.failure(IllegalArgumentException("Start the install address with https://."))
            }
            val host = uri.host?.lowercase()
            if (host.isNullOrEmpty()) {
                return Result.failure(IllegalArgumentException("The install address must include a host name."))
            }
            if (scheme == "http") {
                if (!allowLoopbackHttp || host !in LOOPBACK_HOSTS) {
                    return Result.failure(IllegalArgumentException("The install address must use https://."))
                }
            } else if (scheme != "https") {
                return Result.failure(IllegalArgumentException("The install address must use https://."))
            }
            if (uri.rawUserInfo != null) {
                return Result.failure(IllegalArgumentException("The install address cannot include a username or password."))
            }
            if (uri.rawQuery != null || uri.rawFragment != null) {
                return Result.failure(IllegalArgumentException("Use only the install origin without query or fragment."))
            }
            val path = uri.rawPath ?: ""
            if (path.isNotEmpty() && path != "/") {
                return Result.failure(IllegalArgumentException("Use the install root address without a path."))
            }
            val port = uri.port
            if (port > 65_535 || port == 0) {
                return Result.failure(IllegalArgumentException("The install address has an invalid port."))
            }
            val defaultPort = if (scheme == "https") 443 else 80
            val hostFormatted = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
            val normalized = if (port == -1 || port == defaultPort) {
                "$scheme://$hostFormatted"
            } else {
                "$scheme://$hostFormatted:$port"
            }
            return Result.success(InstallOrigin(normalized))
        }
    }
}

object PairingCodeValidator {
    fun validate(raw: String): Result<String> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            return Result.failure(IllegalArgumentException("Enter the one-time pairing code from Settings > Capture."))
        }
        if (trimmed.length > CaptureContractLimits.MAX_PAIRING_CODE_LENGTH) {
            return Result.failure(IllegalArgumentException("The pairing code is longer than Diligent accepts."))
        }
        if (trimmed.any { it.code < 0x20 || it.code == 0x7F }) {
            return Result.failure(IllegalArgumentException("The pairing code contains invalid characters."))
        }
        return Result.success(trimmed)
    }
}

data class CaptureDoors(
    val texts: Boolean,
    val calls: Boolean,
    val contactsIn: Boolean,
    val peopleOut: Boolean = false,
) {
    fun toJson(): JsonValue.Obj = JsonCodec.obj(
        "texts" to JsonValue.Bool(texts),
        "calls" to JsonValue.Bool(calls),
        "contacts_in" to JsonValue.Bool(contactsIn),
        "people_out" to JsonValue.Bool(peopleOut),
    )

    companion object {
        fun fromJson(obj: JsonValue.Obj): CaptureDoors? {
            val texts = obj.boolOrNull("texts") ?: return null
            val calls = obj.boolOrNull("calls") ?: return null
            val contactsIn = obj.boolOrNull("contacts_in") ?: return null
            val peopleOut = obj.boolOrNull("people_out") ?: false
            return CaptureDoors(
                texts = texts,
                calls = calls,
                contactsIn = contactsIn,
                peopleOut = peopleOut,
            )
        }
    }
}

enum class BatterySetting(val wireValue: String) {
    UNRESTRICTED("unrestricted"),
    OPTIMIZED("optimized"),
    RESTRICTED("restricted"),
    ;

    companion object {
        fun fromWire(value: String?): BatterySetting? = entries.firstOrNull { it.wireValue == value }
    }
}

enum class StandbyBucket(val wireValue: String) {
    ACTIVE("active"),
    WORKING_SET("working_set"),
    FREQUENT("frequent"),
    RARE("rare"),
    RESTRICTED("restricted"),
    EXEMPTED("exempted"),
    NEVER("never"),
    ;

    companion object {
        fun fromWire(value: String?): StandbyBucket? = entries.firstOrNull { it.wireValue == value }
    }
}

/**
 * Request body for POST /api/capture_report from a capture device caller.
 * Omits `device` by contract (capture-health.ts rejects `device` from a device caller).
 * Includes `oldest_unsent_at` strictly if and only if `queue > 0`.
 */
data class CaptureReportPayload(
    val appVersion: String,
    val queue: Long = 0L,
    val oldestUnsentAtUtc: String? = null,
    val newestTextAtUtc: String? = null,
    val newestCallAtUtc: String? = null,
    val smsPermission: Boolean = false,
    val callLogPermission: Boolean = false,
    val battery: BatterySetting? = null,
    val standby: StandbyBucket? = null,
    val repaired: Long = 0L,
    val number: String? = null,
) {
    init {
        require(appVersion.isNotEmpty() && appVersion.length <= CaptureContractLimits.MAX_APP_VERSION_LENGTH) {
            "appVersion must be 1..${CaptureContractLimits.MAX_APP_VERSION_LENGTH} characters."
        }
        require(queue >= 0L) { "queue must be >= 0." }
        require(repaired >= 0L) { "repaired must be >= 0." }
        require((queue == 0L) == (oldestUnsentAtUtc == null)) {
            "oldestUnsentAtUtc must be set if and only if queue > 0."
        }
        if (oldestUnsentAtUtc != null) {
            require(UtcTime.parseEpochMillis(oldestUnsentAtUtc) != null) {
                "oldestUnsentAtUtc must be a valid UTC timestamp."
            }
        }
        if (newestTextAtUtc != null) {
            require(UtcTime.parseEpochMillis(newestTextAtUtc) != null) {
                "newestTextAtUtc must be a valid UTC timestamp."
            }
        }
        if (newestCallAtUtc != null) {
            require(UtcTime.parseEpochMillis(newestCallAtUtc) != null) {
                "newestCallAtUtc must be a valid UTC timestamp."
            }
        }
        if (number != null) {
            require(number.length <= CaptureContractLimits.MAX_LINE_NUMBER_LENGTH) {
                "number exceeds ${CaptureContractLimits.MAX_LINE_NUMBER_LENGTH} characters."
            }
        }
    }

    fun encodeJson(): String {
        val obj = JsonCodec.obj(
            "number" to number?.let { JsonValue.Str(it) },
            "app_version" to JsonValue.Str(appVersion),
            "queue" to JsonValue.Num(queue.toString()),
            "oldest_unsent_at" to oldestUnsentAtUtc?.let { JsonValue.Str(it) },
            "newest_text_at" to newestTextAtUtc?.let { JsonValue.Str(it) },
            "newest_call_at" to newestCallAtUtc?.let { JsonValue.Str(it) },
            "sms_permission" to JsonValue.Bool(smsPermission),
            "call_log_permission" to JsonValue.Bool(callLogPermission),
            "battery" to battery?.let { JsonValue.Str(it.wireValue) },
            "standby" to standby?.let { JsonValue.Str(it.wireValue) },
            "repaired" to JsonValue.Num(repaired.toString()),
        )
        return JsonCodec.encode(obj)
    }
}

sealed interface PairFinishResult {
    data class Paired(
        val deviceId: String,
        val lineId: String,
        val token: String,
        val description: String,
    ) : PairFinishResult

    data class Refused(val description: String) : PairFinishResult
    data class InvalidInput(val description: String) : PairFinishResult
    data class Unavailable(val description: String) : PairFinishResult
    data object RedirectRefused : PairFinishResult
    data class NetworkError(val message: String) : PairFinishResult
    data object Cancelled : PairFinishResult
}

sealed interface CaptureReportResult {
    data class Noted(
        val serverNowUtc: String,
        val keptDays: Int,
        val doors: CaptureDoors,
        val description: String,
    ) : CaptureReportResult

    data class SwitchedOff(val description: String) : CaptureReportResult
    data class NotSignedIn(val description: String) : CaptureReportResult
    data class UnknownDevice(val description: String) : CaptureReportResult
    data class InvalidInput(val description: String) : CaptureReportResult
    data class NotAllowed(val description: String) : CaptureReportResult
    data class Unavailable(val description: String) : CaptureReportResult
    data object RedirectRefused : CaptureReportResult
    data class NetworkError(val message: String) : CaptureReportResult
    data object Cancelled : CaptureReportResult
}

object CaptureWireParser {
    fun encodePairFinishRequest(code: String): String =
        JsonCodec.encode(JsonCodec.obj("code" to JsonValue.Str(code)))

    fun parsePairFinishResponse(jsonText: String): PairFinishResult {
        val obj = try {
            JsonCodec.parseObject(jsonText)
        } catch (_: JsonFormatException) {
            return PairFinishResult.Unavailable("Diligent returned an unreadable pairing response.")
        }
        val result = obj.stringOrNull("result")
            ?: return PairFinishResult.Unavailable("Diligent returned an incomplete pairing response.")
        val description = obj.stringOrNull("description") ?: ""
        return when (result) {
            "paired" -> {
                val device = obj.stringOrNull("device")?.takeIf { it.isNotBlank() }
                val line = obj.stringOrNull("line")?.takeIf { it.isNotBlank() }
                val token = obj.stringOrNull("token")?.takeIf { it.isNotBlank() }
                if (device == null || line == null || token == null) {
                    PairFinishResult.Unavailable("Diligent returned a pairing response without device credentials.")
                } else {
                    PairFinishResult.Paired(
                        deviceId = device,
                        lineId = line,
                        token = token,
                        description = description.ifBlank { "Paired with Diligent." },
                    )
                }
            }
            "refused" -> PairFinishResult.Refused(
                description.ifBlank { "That pairing code was refused or expired." },
            )
            "invalid_input" -> PairFinishResult.InvalidInput(
                description.ifBlank { "Diligent rejected the pairing request input." },
            )
            "not_allowed" -> PairFinishResult.Refused(
                description.ifBlank { "Pairing was not allowed for this request." },
            )
            else -> PairFinishResult.Unavailable(
                description.ifBlank { "Diligent is temporarily unavailable ($result)." },
            )
        }
    }

    fun parseCaptureReportResponse(jsonText: String): CaptureReportResult {
        val obj = try {
            JsonCodec.parseObject(jsonText)
        } catch (_: JsonFormatException) {
            return CaptureReportResult.Unavailable("Diligent returned an unreadable check-in response.")
        }
        val result = obj.stringOrNull("result")
            ?: return CaptureReportResult.Unavailable("Diligent returned an incomplete check-in response.")
        val description = obj.stringOrNull("description") ?: ""
        return when (result) {
            "noted" -> {
                val nowUtc = obj.stringOrNull("now")
                val keptDays = obj.intOrNull("kept_days")
                val doorsObj = obj.objOrNull("doors")
                val doors = doorsObj?.let { CaptureDoors.fromJson(it) }
                if (nowUtc == null || UtcTime.parseEpochMillis(nowUtc) == null || keptDays == null || keptDays < 0 || doors == null) {
                    CaptureReportResult.Unavailable("Diligent returned an incomplete check-in acknowledgement.")
                } else {
                    CaptureReportResult.Noted(
                        serverNowUtc = nowUtc,
                        keptDays = keptDays,
                        doors = doors,
                        description = description.ifBlank { "The check-in was noted." },
                    )
                }
            }
            "switched_off" -> CaptureReportResult.SwitchedOff(
                description.ifBlank { "This capture device is switched off in Diligent." },
            )
            "not_signed_in" -> CaptureReportResult.NotSignedIn(
                description.ifBlank { "This phone's capture sign-in was refused." },
            )
            "unknown_device" -> CaptureReportResult.UnknownDevice(
                description.ifBlank { "Diligent no longer recognizes this capture device." },
            )
            "invalid_input" -> CaptureReportResult.InvalidInput(
                description.ifBlank { "Diligent rejected the check-in fields." },
            )
            "not_allowed" -> CaptureReportResult.NotAllowed(
                description.ifBlank { "This device sign-in is not allowed to call capture_report." },
            )
            else -> CaptureReportResult.Unavailable(
                description.ifBlank { "Diligent is temporarily unavailable ($result)." },
            )
        }
    }
}
