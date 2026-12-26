package com.diligentcommunications.phone.texts

sealed interface RadioOutcome {
    data class Reported(val parts: List<ReceiptPart>) : RadioOutcome
    data object NotSubmitted : RadioOutcome
    data object Unknown : RadioOutcome
}

/** A plan can be prepared before the claim without calling the carrier. */
data class OutboundSubmission(val count: Int, val send: () -> RadioOutcome)

interface OutboundRadio {
    fun canSendText(): Boolean
    fun prepare(job: OutboundJob): OutboundSubmission?
}
