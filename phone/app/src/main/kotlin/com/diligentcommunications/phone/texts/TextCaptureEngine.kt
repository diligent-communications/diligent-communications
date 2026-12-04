package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.LoadedPairing
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.storage.writeFileAtomically
import com.diligentcommunications.phone.wire.CaptureTransport
import com.diligentcommunications.phone.wire.InstallOrigin
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

/** Text capture's saved state, in app-private no-backup storage beside the pairing record. */
class TextCaptureStore(private val directory: File) {
    private val lock = Any()
    private val file: File get() = File(directory, FILE_NAME)

    /** The saved state; a missing or unreadable file reads as capture off. */
    fun load(): TextCaptureState = synchronized(lock) {
        val target = file
        if (!target.exists()) return TextCaptureState()
        return try {
            TextCaptureState.decodeJson(target.readText(Charsets.UTF_8)) ?: TextCaptureState()
        } catch (_: IOException) {
            TextCaptureState()
        }
    }

    /** Applies [change] to the saved state under the store's lock and saves the result. */
    fun modify(change: (TextCaptureState) -> TextCaptureState): TextCaptureState = synchronized(lock) {
        val current = load()
        val next = change(current)
        if (next != current) {
            if (!directory.exists()) directory.mkdirs()
            writeFileAtomically(file, next.encodeJson().toByteArray(Charsets.UTF_8))
        }
        next
    }

    fun clear() = synchronized(lock) {
        file.delete()
        Unit
    }

    companion object {
        const val FILE_NAME = "diligent_text_capture.json"
    }
}

/** What a check-in reports about texts. */
data class TextReportFields(
    val queue: Long,
    val oldestUnsentMs: Long?,
    val newestTextMs: Long?,
)

/**
 * Reads new finished texts and sends each to the install with `text_add`, one text per call.
 *
 * - Nothing is read until the person turns texts capture on here, and nothing dated before
 *   that moment is ever sent (no backfill).
 * - The Texts door: nothing is read and nothing is sent unless the last check-in Diligent noted
 *   for this exact pairing said the door is on ([textsDoor]). A door switched off after that
 *   check-in is learnt from the first text refused `door_off`; the run stops there, and the
 *   saved reading turns off until the next noted check-in.
 * - Every send and every saved checkpoint is bound to the pairing record the run started with.
 *   A re-pair during a run ends it; a text already out cannot be called back, and its answer
 *   is not recorded, so the next run sends it again with the same request ID.
 * - Rows are read by two bookmarks ([SmsMarks]). A bookmark moves past a text only once the
 *   install has acknowledged that exact text (`added` or `already_have`) or definitely
 *   declined it (`id_in_use`, `too_old`). Any other answer, or none, stops the run at that text
 *   and the next run sends it again with the same request ID.
 * - The row bookmark is saved no further than just below the lowest send still unsettled in
 *   the last day, so a send that finishes keeping its old time is still caught.
 * - One run at a time. A trigger that arrives during a run makes that run go round again.
 * - Saved state holds bookmarks, counts and recent text IDs: never words, numbers or names.
 */
class TextCaptureEngine(
    private val pairingStore: AppPrivateStore,
    private val store: TextCaptureStore,
    private val source: SmsSource,
    private val transport: CaptureTransport,
    private val clock: () -> Long = System::currentTimeMillis,
    private val allowLoopbackHttp: Boolean = false,
    private val batchSize: Int = DEFAULT_BATCH_SIZE,
    ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val runLock = Mutex()
    private val rerun = AtomicBoolean(false)

    private val _state = MutableStateFlow(store.load())
    val state: StateFlow<TextCaptureState> = _state.asStateFlow()

    private val _running = MutableStateFlow(false)
    val running: StateFlow<Boolean> = _running.asStateFlow()

    /** Re-reads the saved state, for a screen coming back into view. */
    fun refresh() {
        _state.value = store.load()
    }

    fun canRead(): Boolean = source.canRead()

    /**
     * Turns capture on for the current pairing's line. The bookmarks are set at this moment
     * when the store can be read, or at the first run that can read it.
     * Returns false when there is no working pairing to turn it on for.
     */
    fun turnOn(): Boolean {
        val paired = pairingStore.load() as? LoadedPairing.Paired ?: return false
        val line = paired.state.lineId
        val origin = paired.state.installOrigin
        val now = clock()
        // Even the bookmark query waits for the door: without it the first allowed run sets
        // the bookmarks at this same moment.
        val marks = if (source.canRead() && textsDoor(paired.state) == null) baselineAt(now) else null
        _state.value = store.modify { current ->
            if (current.consent && current.lineId == line && current.installOrigin == origin) {
                current
            } else {
                TextCaptureState(consent = true, consentAtMs = now, lineId = line, installOrigin = origin, marks = marks)
            }
        }
        return true
    }

    /**
     * Whether text capture is waiting only for Diligent's word on the Texts door or on this
     * phone's standing, which a noted check-in can give.
     */
    fun waitingForCheckIn(): Boolean {
        val current = store.load()
        return current.consent && (
            current.lastRun == TextRunState.SIGN_IN_REFUSED ||
                (current.lastRun == TextRunState.HELD && current.lastRunResult in DOOR_RESULTS)
            )
    }

    /**
     * Whether a noted check-in, which saved [pairing], releases capture held for want of it:
     * the door is now on for that pairing and capture was waiting only for that word.
     */
    fun resumesAfter(pairing: PersistedCaptureState): Boolean = textsDoor(pairing) == null && waitingForCheckIn()

    /** Turns capture off and forgets the bookmarks: turning it on again starts from that moment. */
    fun turnOff() {
        val now = clock()
        _state.value = store.modify {
            TextCaptureState(consent = false, lastRun = TextRunState.CONSENT_OFF, lastRunAtMs = now)
        }
    }

    /** The pairing was removed from this phone: forget everything about text capture. */
    fun forget() {
        store.clear()
        _state.value = TextCaptureState()
    }

    fun reportFields(): TextReportFields {
        val current = store.load()
        if (!current.consent) return TextReportFields(0L, null, null)
        val oldest = current.oldestPendingMs
        return if (current.pending > 0L && oldest != null) {
            TextReportFields(current.pending, oldest, current.newestKnownTextMs)
        } else {
            TextReportFields(0L, null, current.newestKnownTextMs)
        }
    }

    /** Runs [sync] in the background, for the screen and the app coming back into view. */
    fun launchSync() {
        scope.launch { sync() }
    }

    /**
     * Sends every new finished text it can. When a run is already going, asks that run to go
     * round again and returns at once with the state so far.
     */
    suspend fun sync(): TextCaptureState {
        rerun.set(true)
        while (rerun.get()) {
            if (!runLock.tryLock()) return _state.value
            try {
                _running.value = true
                while (rerun.getAndSet(false)) {
                    runOnce()
                }
            } finally {
                _running.value = false
                runLock.unlock()
            }
        }
        return _state.value
    }

    private fun baselineAt(atMs: Long): SmsMarks =
        SmsMarks(rowMark = source.highestIdAtOrBefore(atMs), dateMark = atMs, dateMarkId = Long.MAX_VALUE)

    private suspend fun runOnce() {
        val now = clock()
        val start = store.load()
        if (!start.consent) {
            save {
                // A stop for a new line or install stays visible until capture is turned on again.
                val off = if (it.lastRun == TextRunState.NEW_LINE) TextRunState.NEW_LINE else TextRunState.CONSENT_OFF
                it.copy(pending = 0L, oldestPendingMs = null, newestPendingMs = null, lastRun = off)
            }
            return
        }
        val paired = pairingStore.load()
        if (paired !is LoadedPairing.Paired) {
            finishBlocked(start, now, TextRunState.NOT_PAIRED, "not_paired", null)
            return
        }
        val line = paired.state.lineId
        val sameInstall = start.installOrigin == null || start.installOrigin == paired.state.installOrigin
        if ((start.lineId != null && start.lineId != line) || !sameInstall) {
            // Paired to another line or install: what was agreed for the old one does not carry over.
            save {
                TextCaptureState(
                    consent = false,
                    lastRun = TextRunState.NEW_LINE,
                    lastRunAtMs = now,
                    lastRunResult = "new_line",
                )
            }
            return
        }
        textsDoor(paired.state)?.let { (state, result) ->
            // No query of the SMS store, no payload and no call: the saved queue stays as it was.
            finishBlocked(start, now, state, result, null)
            return
        }
        if (!source.canRead()) {
            finishBlocked(start, now, TextRunState.NO_PERMISSION, "no_permission", null, permissionRefused = true)
            return
        }
        val origin = InstallOrigin.parse(paired.state.installOrigin, allowLoopbackHttp = allowLoopbackHttp).getOrElse {
            finishBlocked(start, now, TextRunState.NOT_PAIRED, "invalid_origin", it.message)
            return
        }
        val consentAt = start.consentAtMs ?: now
        val run = RunKey(consentAt, line, paired.state)
        val baseline = start.marks ?: baselineAt(consentAt)
        val bound = saveIfSameRun(run) {
            it.copy(
                lineId = line,
                installOrigin = paired.state.installOrigin,
                consentAtMs = consentAt,
                marks = it.marks ?: baseline,
            )
        }
        if (!bound) return endUnbound()

        var saved = baseline
        var local = baseline
        var stop: Ending? = null
        val handledThisRun = HashSet<Long>()
        val handler = RowHandler(origin, paired.token, line, run)

        // Late rows first, by row order, so the row bookmark moves past each one handled.
        lateRows@ while (true) {
            val rows = source.lateRows(local, consentAt, batchSize)
            if (rows.isEmpty()) break
            val hold = holdBelow(now)
            for (row in rows) {
                val outcome = handler.handle(row, store.load().handledIds)
                if (outcome is Ending) {
                    stop = outcome
                    break@lateRows
                }
                handledThisRun += row.id
                local = local.copy(rowMark = maxOf(local.rowMark, row.id))
                saved = saved.copy(rowMark = maxOf(saved.rowMark, minOf(local.rowMark, hold - 1)))
                if (!recordHandled(run, saved, row, outcome as Handled)) return endUnbound()
            }
        }

        // New rows by time, ties by row order.
        if (stop == null) {
            newRows@ while (true) {
                val rows = source.newRows(local, batchSize)
                if (rows.isEmpty()) break
                val hold = holdBelow(now)
                var highestHandled = Long.MIN_VALUE
                for (row in rows) {
                    val outcome = handler.handle(row, store.load().handledIds)
                    if (outcome is Ending) {
                        stop = outcome
                        break
                    }
                    handledThisRun += row.id
                    local = local.copy(dateMark = row.dateMs, dateMarkId = row.id)
                    saved = saved.copy(dateMark = row.dateMs, dateMarkId = row.id)
                    highestHandled = maxOf(highestHandled, row.id)
                    if (!recordHandled(run, saved, row, outcome as Handled)) return endUnbound()
                }
                // The row bookmark may pass a row ID only when every finished row up to it is
                // handled: below every row still new, and below any row that arrived late with
                // a time already passed while this batch was sent.
                if (highestHandled != Long.MIN_VALUE && !shut(stop)) {
                    var ceiling = highestHandled
                    source.lowestNewId(local)?.let { ceiling = minOf(ceiling, it - 1) }
                    val late = source.lateRows(local, consentAt, batchSize + 1)
                    val unhandledLate = late.firstOrNull { it.id !in handledThisRun }
                    if (unhandledLate != null) {
                        ceiling = minOf(ceiling, unhandledLate.id - 1)
                    } else if (late.size > batchSize) {
                        ceiling = minOf(ceiling, late.last().id)
                    }
                    local = local.copy(rowMark = maxOf(local.rowMark, ceiling))
                    saved = saved.copy(rowMark = maxOf(saved.rowMark, minOf(local.rowMark, hold - 1)))
                    if (!saveIfSameRun(run) { it.copy(marks = saved) }) return endUnbound()
                }
                if (stop != null) break@newRows
            }
        }

        val blocked = stop
        if (blocked == Superseded) {
            // Re-paired during the run: nothing more is recorded for the old pairing. Go round
            // again under the new one, which waits for its own check-in.
            rerun.set(true)
            return
        }
        if (blocked is Stop && blocked.state == TextRunState.HELD && blocked.result == "door_off") {
            // The install is authoritative: hold every later run without reading until a noted
            // check-in says the door is on again.
            pairingStore.modifyState { current ->
                if (current.isSamePairingAs(run.pairing)) current.copy(doors = current.doors?.copy(texts = false)) else null
            }
        }
        val held = blocked as Stop?
        // Once the door is shut or the sign-in refused, not even the waiting count is read from
        // the SMS store: the saved count stays, less the texts this run handled.
        val shut = shut(held)
        val backlog = if (shut) null else source.backlog(local, consentAt)
        saveIfSameRun(run) {
            it.copy(
                pending = backlog?.count ?: maxOf(0L, it.pending - handledThisRun.size),
                oldestPendingMs = if (backlog != null) backlog.oldestMs else it.oldestPendingMs,
                newestPendingMs = if (backlog != null) backlog.newestMs else it.newestPendingMs,
                lastRunAtMs = clock(),
                lastRun = held?.state ?: TextRunState.CAPTURING,
                lastRunResult = held?.result,
                lastRunDetail = held?.detail,
                permissionRefused = false,
            )
        }
    }

    /**
     * The run ended because the pairing changed, the Texts door is shut or the sign-in was
     * refused: the SMS store is not queried again in this run.
     */
    private fun shut(stop: Ending?): Boolean = when (stop) {
        Superseded -> true
        is Stop -> stop.result in DOOR_RESULTS || stop.state == TextRunState.SIGN_IN_REFUSED
        null -> false
    }

    /** One below the lowest send still unsettled in the last day; the row bookmark stays under it. */
    private fun holdBelow(now: Long): Long =
        source.lowestUnsettledIdSince(now - HOLD_WINDOW_MS) ?: Long.MAX_VALUE

    private fun recordHandled(run: RunKey, marks: SmsMarks, row: SmsRow, handled: Handled): Boolean =
        saveIfSameRun(run) { current ->
            val known = handled.providerId in current.handledIds
            current.copy(
                marks = marks,
                handledIds = if (known) current.handledIds else (current.handledIds + handled.providerId).takeLast(TextCaptureState.MAX_HANDLED_IDS),
                acknowledgedTotal = current.acknowledgedTotal + if (handled.kind == HandledKind.ACKNOWLEDGED) 1 else 0,
                addedTotal = current.addedTotal + if (handled.added) 1 else 0,
                declinedTotal = current.declinedTotal + if (handled.kind == HandledKind.DECLINED) 1 else 0,
                lastDeclined = if (handled.kind == HandledKind.DECLINED) handled.result else current.lastDeclined,
                skippedEmptyTotal = current.skippedEmptyTotal + if (handled.kind == HandledKind.EMPTY) 1 else 0,
                lastAcknowledgedAtMs = if (handled.kind == HandledKind.ACKNOWLEDGED) clock() else current.lastAcknowledgedAtMs,
                newestAcknowledgedTextMs = if (handled.kind == HandledKind.ACKNOWLEDGED) {
                    maxOf(current.newestAcknowledgedTextMs ?: Long.MIN_VALUE, row.dateMs)
                } else {
                    current.newestAcknowledgedTextMs
                },
            )
        }

    private fun finishBlocked(
        start: TextCaptureState,
        now: Long,
        state: TextRunState,
        result: String,
        detail: String?,
        permissionRefused: Boolean = start.permissionRefused,
    ) {
        save { current ->
            if (current.consent != start.consent || current.consentAtMs != start.consentAtMs) {
                current
            } else {
                current.copy(
                    lastRunAtMs = now,
                    lastRun = state,
                    lastRunResult = result,
                    lastRunDetail = detail,
                    permissionRefused = permissionRefused,
                )
            }
        }
    }

    private fun save(change: (TextCaptureState) -> TextCaptureState) {
        _state.value = store.modify(change)
    }

    /** Saves only while capture is still on for the same consent and line; false when it is not. */
    private fun saveIfSameRun(run: RunKey, change: (TextCaptureState) -> TextCaptureState): Boolean {
        var same = false
        val next = store.modify { current ->
            same = current.consent && current.consentAtMs == run.consentAtMs &&
                (current.lineId == null || current.lineId == run.lineId) &&
                pairingStillCurrent(run)
            if (same) change(current) else current
        }
        _state.value = next
        return same
    }

    /**
     * Consent or the pairing changed under a run: it records nothing more and goes round again
     * under what is saved now.
     */
    private fun endUnbound() {
        rerun.set(true)
    }

    /** The exact pairing record a run started with is still the saved one. */
    private fun pairingStillCurrent(run: RunKey): Boolean =
        pairingStore.loadState()?.isSamePairingAs(run.pairing) == true

    private data class RunKey(val consentAtMs: Long, val lineId: String, val pairing: PersistedCaptureState)

    private enum class HandledKind { ACKNOWLEDGED, DECLINED, EMPTY, KNOWN }

    private sealed interface Outcome

    private data class Handled(
        val providerId: String,
        val kind: HandledKind,
        val added: Boolean = false,
        val result: String? = null,
    ) : Outcome

    /** An outcome that ends the run at this text, which stays to be sent. */
    private sealed interface Ending : Outcome

    private data class Stop(val state: TextRunState, val result: String, val detail: String?) : Ending

    /** The pairing changed during the run: nothing more is sent or recorded for the old one. */
    private data object Superseded : Ending

    private inner class RowHandler(
        private val origin: InstallOrigin,
        private val token: String,
        private val lineId: String,
        private val run: RunKey,
    ) {
        suspend fun handle(row: SmsRow, handledIds: List<String>): Outcome {
            val providerId = TextIdentity.providerId(row)
            if (providerId in handledIds) return Handled(providerId, HandledKind.KNOWN)
            // Before each send: the same pairing, and still an affirmative Texts door for it.
            val current = pairingStore.loadState()
            if (current?.isSamePairingAs(run.pairing) != true) return Superseded
            textsDoor(current)?.let { (state, result) -> return Stop(state, result, null) }
            // `text_add` needs words or an attachment; an SMS with neither has nothing to show.
            if (row.body.isNullOrEmpty()) return Handled(providerId, HandledKind.EMPTY)
            val request = TextAddRequest.from(row, lineId)
            return when (val result = transport.addText(origin, token, request)) {
                is TextAddResult.Acknowledged -> Handled(providerId, HandledKind.ACKNOWLEDGED, added = result.added)
                is TextAddResult.Declined -> Handled(providerId, HandledKind.DECLINED, result = result.result)
                is TextAddResult.Held -> Stop(TextRunState.HELD, result.result, result.description)
                is TextAddResult.SignInRefused -> Stop(TextRunState.SIGN_IN_REFUSED, result.result, result.description)
                is TextAddResult.Rejected -> Stop(TextRunState.REJECTED, result.result, result.description)
                is TextAddResult.Unknown -> Stop(TextRunState.WAITING, "no_answer", result.description)
            }
        }
    }

    companion object {
        const val DEFAULT_BATCH_SIZE = 100
        val DOOR_RESULTS = setOf("door_off", "door_unconfirmed")

        /**
         * Null when the last check-in Diligent noted for this pairing said the Texts door is on
         * and nothing refused it since; otherwise the blocked state and result. Only a noted
         * check-in writes the doors on a pairing record, and a new pairing starts with none.
         */
        fun textsDoor(pairing: PersistedCaptureState): Pair<TextRunState, String>? = when {
            pairing.refusalKind != null -> TextRunState.SIGN_IN_REFUSED to pairing.refusalKind.wireName
            pairing.doors == null -> TextRunState.HELD to "door_unconfirmed"
            !pairing.doors.texts -> TextRunState.HELD to "door_off"
            else -> null
        }
        const val HOLD_WINDOW_MS = 24L * 60L * 60L * 1000L
    }
}
