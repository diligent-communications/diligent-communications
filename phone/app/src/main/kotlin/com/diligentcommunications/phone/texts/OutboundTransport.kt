package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.InstallOrigin

/** One intent the install has ready for this phone. */
data class PendingJob(val intent: String, val attempt: String, val acceptedAt: String)

/**
 * What the install answered. [Ok] is a read answer; [Refused] is an answer that
 * did something else, with the install's own result name; [Unknown] is no
 * trustworthy answer at all (offline, timeout, a 5xx or unreadable words), where
 * the call may still have landed.
 */
sealed interface OutboundAnswer<out T> {
    data class Ok<T>(val value: T) : OutboundAnswer<T>
    data class Refused(val result: String, val description: String) : OutboundAnswer<Nothing>
    data object Unknown : OutboundAnswer<Nothing>
}

/**
 * The phone's side of the paired work-line contract. Each call is one operation
 * of the install's door, authenticated by this phone's paired token, and each
 * answer is only what the install said. The names are the ones the companion
 * contract uses; an install that does not offer outbound answers `unavailable`.
 */
interface OutboundTransport {
    suspend fun pending(origin: InstallOrigin, token: String): OutboundAnswer<List<PendingJob>>

    suspend fun reserve(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<Unit>

    suspend fun read(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<OutboundJob>

    /** Saves the acknowledgement; the install answers the pickup it adopted. */
    suspend fun acknowledge(origin: InstallOrigin, token: String, job: OutboundJob): OutboundAnswer<String>

    /** Claims the submission journal for the adopted pickup. */
    suspend fun claim(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String>

    /**
     * The one irreversible carrier handoff. Its answer may be lost; a phone that
     * is not sure never calls it again for the same attempt.
     */
    suspend fun handoff(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String>

    /**
     * Offers evidence of what the carrier did. A null [parts] says the outcome
     * is unknown and asks the install to record that honestly.
     */
    suspend fun settle(origin: InstallOrigin, token: String, intent: String, attempt: String, phone: String, line: String,
        parts: List<ReceiptPart>?): OutboundAnswer<String>

    /** Whether a saved copy is still useful: `keep` or `retire`. */
    suspend fun disposition(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String>
}

object OutboundOperations {
    const val PENDING = "text_send_pending"
    const val RESERVE = "text_send_reserve"
    const val READ = "text_send_read"
    const val ACK = "text_send_ack"
    const val CLAIM = "text_send_claim"
    const val HANDOFF = "text_send_handoff"
    const val SETTLE = "text_send_settle"
    const val DISPOSITION = "text_send_disposition"
}
