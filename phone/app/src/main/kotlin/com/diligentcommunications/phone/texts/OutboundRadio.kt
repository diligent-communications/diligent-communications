package com.diligentcommunications.phone.texts

/**
 * What the radio proved for one job. [Reported] carries one entry per job part,
 * in order: a part is `sent` only on positive evidence, `not_sent` only on a
 * definite refusal, and `unknown` otherwise. [Unknown] means no readable
 * evidence of any part: the attempt is settled as indeterminate and is never
 * handed to the carrier again.
 */
sealed interface RadioOutcome {
    data class Reported(val parts: List<ReceiptPart>, val detail: String? = null) : RadioOutcome

    data class Unknown(val detail: String) : RadioOutcome
}

/**
 * The carrier seam. A real radio sends here; tests give a recorded one. It takes
 * the whole job so its evidence is per job part, and it never sends a job whose
 * files it cannot carry: a picture text is sent whole or not at all.
 */
interface OutboundRadio {
    fun canSendText(): Boolean

    /** Whether this build has a qualified transport for picture texts (MMS). */
    fun canSendFiles(): Boolean

    /** Why picture texts cannot go, when [canSendFiles] is false. */
    fun fileSupportReason(): String?

    fun send(job: OutboundJob): RadioOutcome
}
