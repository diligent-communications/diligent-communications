package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.LoadedPairing
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.wire.InstallOrigin
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.UtcTime
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Runs the outbound side of the paired work line, one job at a time.
 *
 * - The saved job's files are written before the job is acknowledged, and the
 *   acknowledgement digest covers every field and file in order.
 * - The carrier handoff is marked durably before it is asked for, and asked for
 *   at most once per attempt. A restart after it settles the attempt as
 *   indeterminate instead of sending again.
 * - A receipt is saved before it is offered, and the same receipt is offered
 *   again after a lost answer.
 * - An unclaimed approval is discarded after its 15-minute window; a claimed
 *   one is never discarded, because the carrier may have it.
 * - No words or file bytes are written to the state file or to any log line.
 */
class OutboundEngine(
    private val pairingStore: AppPrivateStore,
    private val journal: OutboundJournal,
    private val transport: OutboundTransport,
    private val radio: OutboundRadio,
    private val clock: () -> Long = System::currentTimeMillis,
    ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val allowLoopbackHttp: Boolean = false,
) {
    private val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val runLock = Mutex()
    private val rerun = AtomicBoolean(false)

    private val _state = MutableStateFlow(journal.load())
    val state: StateFlow<OutboundState> = _state.asStateFlow()

    fun refresh() {
        _state.value = journal.load()
    }

    fun launchSync() {
        scope.launch { sync() }
    }

    /** Runs until no outbound step is left, or a step needs a later answer. */
    suspend fun sync(): OutboundState {
        rerun.set(true)
        while (rerun.get()) {
            if (!runLock.tryLock()) return _state.value
            try {
                while (rerun.getAndSet(false)) {
                    try {
                        runOnce()
                    } catch (_: Exception) {
                        note("failed")
                    }
                }
            } finally {
                runLock.unlock()
            }
        }
        return _state.value
    }

    /** The pairing was removed or replaced: forget every saved outbound record and file. */
    fun forget() {
        journal.clear()
        _state.value = journal.load()
    }

    private suspend fun runOnce() {
        val pairing = pairingStore.load() as? LoadedPairing.Paired ?: return note("not_paired")
        if (TextCaptureEngine.textsDoor(pairing.state) != null) return note("held")
        // Permission is checked before any work is claimed or handed off, so a
        // missing grant leaves the install's job waiting and recoverable. An
        // already-handed-off attempt can still report its receipt.
        val currentJournal = journal.load()
        val needsRadio = currentJournal.receipt == null &&
            (currentJournal.job == null || currentJournal.job.stage != OutboundStage.CLAIMED || !currentJournal.job.handoffSaved)
        if (needsRadio && !radio.canSendText()) return note("permission")
        val origin = InstallOrigin.parse(pairing.state.installOrigin, allowLoopbackHttp = allowLoopbackHttp)
            .getOrElse { return note("invalid_origin") }
        val token = pairing.token

        // One step at a time, until a step needs a later answer or nothing is left.
        repeat(MAX_STEPS) {
            journal.load().receipt?.let { receipt ->
                settleSaved(origin, token, receipt)
                if (journal.load().receipt != null) return
                return@repeat
            }
            val saved = journal.load().job
            if (saved != null) {
                if (!advance(origin, token, saved, pairing.state)) return
                return@repeat
            }
            if (!pull(origin, token, pairing.state)) return
        }
    }

    private fun save(change: (OutboundState) -> OutboundState): OutboundState {
        val next = journal.modify(change)
        _state.value = next
        return next
    }

    private fun note(result: String) {
        save { it.copy(lastResult = result, lastResultAtMs = clock()) }
    }

    private fun expired(job: OutboundJob): Boolean =
        (UtcTime.parseEpochMillis(job.expiresAt) ?: 0L) <= clock()

    /** True when a step landed and the next one can be tried at once. */
    private suspend fun advance(origin: InstallOrigin, token: String, saved: SavedJob, pairing: PersistedCaptureState): Boolean {
        val job = saved.job()
        if (job == null) {
            discard(origin, token, saved, "unreadable_job")
            return true
        }
        if (job.phone != pairing.deviceId || job.line != pairing.lineId) {
            discard(origin, token, saved, "repaired")
            return true
        }
        if (saved.stage != OutboundStage.CLAIMED && expired(job)) {
            discard(origin, token, saved, "expired")
            return true
        }
        when (saved.stage) {
            OutboundStage.SAVED -> when (val answer = transport.acknowledge(origin, token, job)) {
                is OutboundAnswer.Ok -> {
                    save { it.copy(job = saved.copy(stage = OutboundStage.ADOPTED, pickup = answer.value)) }
                    note("adopted")
                    return true
                }
                is OutboundAnswer.Refused -> {
                    discard(origin, token, saved, answer.result)
                    return true
                }
                OutboundAnswer.Unknown -> {
                    note("waiting")
                    return false
                }
            }
            OutboundStage.ADOPTED -> when (val answer = transport.claim(origin, token, job.intent, job.attempt)) {
                is OutboundAnswer.Ok -> {
                    save { it.copy(job = saved.copy(stage = OutboundStage.CLAIMED, claimedJournal = answer.value)) }
                    note("claimed")
                    return true
                }
                is OutboundAnswer.Refused -> {
                    if (answer.result == "not_found") {
                        discard(origin, token, saved, answer.result)
                        return true
                    }
                    note("claim_${answer.result}")
                    return false
                }
                OutboundAnswer.Unknown -> {
                    note("waiting")
                    return false
                }
            }
            OutboundStage.CLAIMED -> return submit(origin, token, job, saved)
        }
    }

    /** True when the attempt is settled. */
    private suspend fun submit(origin: InstallOrigin, token: String, job: OutboundJob, saved: SavedJob): Boolean {
        if (!saved.handoffSaved) {
            if (!radio.canSendText()) {
                note("permission")
                return false
            }
            // The durable mark goes first: a restart after this line never hands off again.
            save { it.copy(job = saved.copy(handoffSaved = true)) }
            when (val answer = transport.handoff(origin, token, job.intent, job.attempt)) {
                is OutboundAnswer.Ok -> {
                    val outcome = radio.send(job)
                    val parts = (outcome as? RadioOutcome.Reported)?.parts
                    if (parts == null) note("radio_unknown") else note("receipt_saved")
                    return settleEvidence(origin, token, job, parts)
                }
                is OutboundAnswer.Refused -> {
                    // A refused handoff may mean it already happened: never ask again.
                    note("handoff_${answer.result}")
                    return settleEvidence(origin, token, job, null)
                }
                OutboundAnswer.Unknown -> {
                    note("handoff_unknown")
                    return settleEvidence(origin, token, job, null)
                }
            }
        }
        val receipt = journal.load().receipt
        if (receipt != null) {
            settleSaved(origin, token, receipt)
            return journal.load().receipt == null
        }
        // The handoff may have landed: no second carrier handoff is ever made.
        return settleEvidence(origin, token, job, null)
    }

    private suspend fun settleEvidence(origin: InstallOrigin, token: String, job: OutboundJob, parts: List<ReceiptPart>?): Boolean {
        val evidence = OutboundEvidence(job.intent, job.line, job.attempt, job.phone, parts)
        val receipt = SavedReceipt(job.intent, job.attempt, evidence.encodeJson())
        save { it.copy(receipt = receipt) }
        settleSaved(origin, token, receipt)
        return journal.load().receipt == null
    }

    private suspend fun settleSaved(origin: InstallOrigin, token: String, receipt: SavedReceipt) {
        val evidence = receipt.evidence()
        if (evidence == null) {
            finish(receipt, "unreadable_receipt")
            return
        }
        when (val answer = transport.settle(origin, token, evidence.intent, evidence.attempt, evidence.phone,
            evidence.line, evidence.parts)) {
            is OutboundAnswer.Ok -> finish(receipt, when {
                evidence.parts == null -> "unknown"
                evidence.parts.all { it.send == "not_sent" } -> "not_sent"
                else -> "sent"
            })
            is OutboundAnswer.Refused ->
                if (answer.result == "changed_since" || answer.result == "unavailable") note("waiting")
                else finish(receipt, answer.result)
            OutboundAnswer.Unknown -> note("waiting")
        }
    }

    private fun finish(receipt: SavedReceipt, result: String) {
        journal.deleteFiles(journal.fileNames(receipt.attempt))
        save {
            it.copy(job = null, receipt = null, settledTotal = it.settledTotal + 1,
                sentTotal = it.sentTotal + if (result == "sent") 1 else 0,
                lastResult = result, lastResultAtMs = clock(),
                freshApprovalNeeded = result in FRESH_APPROVAL_RESULTS || it.freshApprovalNeeded)
        }
    }

    private suspend fun discard(origin: InstallOrigin, token: String, saved: SavedJob, reason: String) {
        val job = saved.job()
        var disposition = "retire"
        if (job != null) {
            disposition = when (val answer = transport.disposition(origin, token, job.intent, job.attempt)) {
                is OutboundAnswer.Ok -> answer.value
                is OutboundAnswer.Refused -> if (answer.result == "not_found") "retire" else "keep"
                OutboundAnswer.Unknown -> "keep"
            }
        }
        if (disposition == "keep") {
            note("kept:$reason")
            return
        }
        if (job != null) journal.deleteFiles(journal.fileNames(job.attempt))
        save {
            it.copy(job = null, discardedTotal = it.discardedTotal + 1,
                lastResult = reason, lastResultAtMs = clock(),
                freshApprovalNeeded = reason in FRESH_APPROVAL_RESULTS || it.freshApprovalNeeded)
        }
    }

    private suspend fun pull(origin: InstallOrigin, token: String, pairing: PersistedCaptureState): Boolean {
        return when (val answer = transport.pending(origin, token)) {
            is OutboundAnswer.Ok -> {
                val next = answer.value.firstOrNull()
                if (next == null) {
                    false
                } else {
                    reserve(origin, token, next, pairing)
                }
            }
            is OutboundAnswer.Refused -> {
                note(answer.result)
                false
            }
            OutboundAnswer.Unknown -> {
                note("waiting")
                false
            }
        }
    }

    private suspend fun reserve(origin: InstallOrigin, token: String, pending: PendingJob, pairing: PersistedCaptureState): Boolean {
        return when (val answer = transport.reserve(origin, token, pending.intent, pending.attempt)) {
            is OutboundAnswer.Ok -> readAndSave(origin, token, pending, pairing)
            is OutboundAnswer.Refused -> {
                note(answer.result)
                false
            }
            OutboundAnswer.Unknown -> {
                note("waiting")
                false
            }
        }
    }

    private suspend fun readAndSave(origin: InstallOrigin, token: String, pending: PendingJob, pairing: PersistedCaptureState): Boolean {
        return when (val answer = transport.read(origin, token, pending.intent, pending.attempt)) {
            is OutboundAnswer.Ok -> saveJob(origin, token, answer.value, pairing)
            is OutboundAnswer.Refused -> {
                note(answer.result)
                false
            }
            OutboundAnswer.Unknown -> {
                note("waiting")
                false
            }
        }
    }

    private suspend fun saveJob(origin: InstallOrigin, token: String, job: OutboundJob, pairing: PersistedCaptureState): Boolean {
        if (job.phone != pairing.deviceId || job.line != pairing.lineId || job.intent.isEmpty()) {
            refuseUnsaved(origin, token, job, "wrong_line")
            return false
        }
        for ((index, file) in job.files.withIndex()) {
            val bytes = file.bytesOrNull()
            if (bytes == null || sha256Hex(bytes) != file.digest) {
                refuseUnsaved(origin, token, job, "bad_file")
                return false
            }
            journal.saveFile(job.attempt, index, bytes)
        }
        save {
            it.copy(job = SavedJob(JsonCodec.encode(job.encode()), OutboundStage.SAVED),
                freshApprovalNeeded = false, lastResult = "saved", lastResultAtMs = clock())
        }
        return true
    }

    private suspend fun refuseUnsaved(origin: InstallOrigin, token: String, job: OutboundJob, reason: String) {
        // Nothing was acknowledged, so the install still owns the reservation:
        // keep no file unless it says the saved copy is still useful.
        val disposition = when (val answer = transport.disposition(origin, token, job.intent, job.attempt)) {
            is OutboundAnswer.Ok -> answer.value
            else -> "keep"
        }
        if (disposition == "retire") {
            journal.deleteFiles(journal.fileNames(job.attempt))
            note(reason)
        } else {
            note("kept:$reason")
        }
    }

    /** The live Android facts the Texts panel shows beside outbound state. */
    fun canSendText(): Boolean = radio.canSendText()

    fun canSendFiles(): Boolean = radio.canSendFiles()

    fun fileSupportReason(): String? = radio.fileSupportReason()

    companion object {
        private const val MAX_STEPS = 8

        /** Results that close an approval: the text must be confirmed again. */
        val FRESH_APPROVAL_RESULTS = setOf("expired", "confirmation_needed", "stopped")
    }
}
