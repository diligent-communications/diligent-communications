package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.LoadedPairing
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.wire.InstallOrigin
import com.diligentcommunications.phone.wire.JsonCodec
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

/** Reads, claims and submits one exact job at a time, with a durable barrier before radio entry. */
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
        save {
            if (it.receipt != null || it.job?.consumed == true || it.lastResult == "unknown") it
            else it.copy(lastResult = result, lastResultAtMs = clock())
        }
    }

    private suspend fun advance(origin: InstallOrigin, token: String, saved: SavedJob, pairing: PersistedCaptureState): Boolean {
        val job = saved.job()
        if (job == null) {
            journal.discardLegacyFiles()
            retire("quarantined")
            return true
        }
        if (job.phone != pairing.deviceId || job.line != pairing.lineId) {
            retire("repaired")
            return true
        }
        if (saved.consumed) return keepEvidence(origin, token, job, RadioOutcome.Unknown)
        if (!radio.canSendText()) {
            note("permission")
            return false
        }
        val planned = radio.prepare(job)
        if (planned == null || planned.count !in 1..OutboundLimits.MAX_PARTS) {
            note("radio_unavailable")
            return false
        }
        return when (val answer = transport.claim(origin, token, job, planned.count)) {
            is OutboundAnswer.Ok -> {
                val consumed = saved.copy(consumed = true)
                // The journal write must succeed before the fresh grant can be used.
                val next = save { if (it.job != saved) it else it.copy(job = consumed, lastResult = "unknown") }
                val current = pairingStore.load() as? LoadedPairing.Paired
                if (next.job != consumed || current?.token != token ||
                    current.state.deviceId != job.phone || current.state.lineId != job.line ||
                    TextCaptureEngine.textsDoor(current.state) != null) return false
                val evidence = try { planned.send() } catch (_: Exception) { RadioOutcome.Unknown }
                keepEvidence(origin, token, job, evidence)
            }
            is OutboundAnswer.Refused -> when (answer.result) {
                "already_claimed", "unavailable", "changed_since" -> reconcile(origin, token, job)
                "expired", "revoked", "cancelled", "refused", "not_found" -> {
                    retire(answer.result)
                    true
                }
                else -> { note(answer.result); false }
            }
            OutboundAnswer.Unknown -> reconcile(origin, token, job)
        }
    }

    private suspend fun reconcile(origin: InstallOrigin, token: String, job: OutboundJob): Boolean =
        when (val answer = transport.disposition(origin, token, job.intent, job.attempt)) {
            is OutboundAnswer.Ok -> when (answer.value) {
                "claimed" -> keepEvidence(origin, token, job, RadioOutcome.Unknown)
                "queued" -> { note("waiting"); false }
                "sent", "not_sent", "unknown", "expired", "revoked", "cancelled" -> {
                    retire(answer.value)
                    true
                }
                else -> { note("unknown"); false }
            }
            is OutboundAnswer.Refused -> {
                if (answer.result == "not_found") retire("unknown") else note("unknown")
                false
            }
            OutboundAnswer.Unknown -> { note("unknown"); false }
        }

    private suspend fun keepEvidence(origin: InstallOrigin, token: String, job: OutboundJob, outcome: RadioOutcome): Boolean {
        val evidence = OutboundEvidence(job.intent, job.line, job.attempt, job.phone,
            (outcome as? RadioOutcome.Reported)?.parts, outcome == RadioOutcome.NotSubmitted)
        val receipt = SavedReceipt(job.intent, job.attempt, evidence.encodeJson())
        val updated = save {
            val current = it.job?.job()
            if (current?.intent != job.intent || current.attempt != job.attempt) it
            else it.copy(job = null, receipt = receipt, lastResult = "unknown", lastResultAtMs = clock())
        }
        if (updated.receipt != receipt) return false
        settleSaved(origin, token, receipt)
        return journal.load().receipt == null
    }

    private suspend fun settleSaved(origin: InstallOrigin, token: String, receipt: SavedReceipt) {
        val evidence = receipt.evidence() ?: return note("unreadable_receipt")
        when (val answer = transport.settle(origin, token, evidence)) {
            is OutboundAnswer.Ok -> {
                val proved = when {
                    evidence.notSubmitted -> "not_sent"
                    evidence.parts.isNullOrEmpty() -> "unknown"
                    evidence.parts.all { it.send == "sent" } -> "sent"
                    evidence.parts.all { it.send == "not_sent" } -> "not_sent"
                    else -> "unknown"
                }
                finish(receipt, if (proved == answer.value) proved else "unknown")
            }
            is OutboundAnswer.Refused -> if (answer.result == "conflict") finish(receipt, "unknown") else note("waiting")
            OutboundAnswer.Unknown -> note("waiting")
        }
    }

    private fun finish(receipt: SavedReceipt, result: String) {
        save {
            if (it.receipt != receipt) it else it.copy(receipt = null, settledTotal = it.settledTotal + 1,
                sentTotal = it.sentTotal + if (result == "sent") 1 else 0,
                sendStatusUnknown = it.sendStatusUnknown || result == "unknown", lastResult = result, lastResultAtMs = clock())
        }
    }

    private fun retire(result: String) {
        save {
            it.copy(job = null, discardedTotal = it.discardedTotal + 1,
                sendStatusUnknown = it.sendStatusUnknown || result == "unknown",
                lastResult = result, lastResultAtMs = clock(), freshApprovalNeeded = result in FRESH_APPROVAL_RESULTS)
        }
    }

    private suspend fun pull(origin: InstallOrigin, token: String, pairing: PersistedCaptureState): Boolean {
        if (!radio.canSendText()) {
            note("permission")
            return false
        }
        val pending = when (val answer = transport.pending(origin, token)) {
            is OutboundAnswer.Ok -> answer.value.firstOrNull() ?: return false
            is OutboundAnswer.Refused -> { note(answer.result); return false }
            OutboundAnswer.Unknown -> { note("waiting"); return false }
        }
        return when (val answer = transport.read(origin, token, pending.intent, pending.attempt)) {
            is OutboundAnswer.Ok -> {
                val job = answer.value
                if (job.phone != pairing.deviceId || job.line != pairing.lineId ||
                    job.intent != pending.intent || job.attempt != pending.attempt) {
                    note("wrong_line")
                    return false
                }
                save {
                    it.copy(job = SavedJob(JsonCodec.encode(job.encode())),
                        freshApprovalNeeded = false, lastResult = "saved", lastResultAtMs = clock())
                }
                true
            }
            is OutboundAnswer.Refused -> { note(answer.result); false }
            OutboundAnswer.Unknown -> { note("waiting"); false }
        }
    }

    fun canSendText(): Boolean = radio.canSendText()

    companion object {
        private const val MAX_STEPS = 8

        /** Results that close an approval: the text must be confirmed again. */
        val FRESH_APPROVAL_RESULTS = setOf("expired", "revoked", "cancelled", "quarantined")
    }
}
