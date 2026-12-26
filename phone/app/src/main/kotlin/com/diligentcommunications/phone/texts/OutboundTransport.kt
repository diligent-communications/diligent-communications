package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.InstallOrigin

data class PendingJob(val intent: String, val attempt: String)

sealed interface OutboundAnswer<out T> {
    data class Ok<T>(val value: T) : OutboundAnswer<T>
    data class Refused(val result: String, val description: String) : OutboundAnswer<Nothing>
    data object Unknown : OutboundAnswer<Nothing>
}

interface OutboundTransport {
    suspend fun pending(origin: InstallOrigin, token: String): OutboundAnswer<List<PendingJob>>
    suspend fun read(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<OutboundJob>
    suspend fun claim(origin: InstallOrigin, token: String, job: OutboundJob, count: Int): OutboundAnswer<Unit>
    suspend fun settle(origin: InstallOrigin, token: String, evidence: OutboundEvidence): OutboundAnswer<String>
    suspend fun disposition(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String>
}

object OutboundOperations {
    const val PENDING = "text_send_pending"
    const val READ = "text_send_read"
    const val CLAIM = "text_send_claim"
    const val SETTLE = "text_send_settle"
    const val DISPOSITION = "text_send_disposition"
}
