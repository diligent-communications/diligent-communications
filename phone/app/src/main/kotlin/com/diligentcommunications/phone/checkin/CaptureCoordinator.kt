package com.diligentcommunications.phone.checkin

import com.diligentcommunications.phone.health.DeviceHealthReader
import com.diligentcommunications.phone.health.DeviceHealthSnapshot
import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.LoadedPairing
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.storage.RefusalKind
import com.diligentcommunications.phone.texts.TextReportFields
import com.diligentcommunications.phone.wire.CaptureContractLimits
import com.diligentcommunications.phone.wire.CaptureReportPayload
import com.diligentcommunications.phone.wire.CaptureReportResult
import com.diligentcommunications.phone.wire.CaptureTransport
import com.diligentcommunications.phone.wire.InstallOrigin
import com.diligentcommunications.phone.wire.PairFinishResult
import com.diligentcommunications.phone.wire.PairingCodeValidator
import com.diligentcommunications.phone.wire.UtcTime
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.coroutineContext
import kotlin.math.abs

/** Applies a change to the saved record a check-in was sent for; null when that record is gone. */
private typealias StateRecorder = suspend ((PersistedCaptureState) -> PersistedCaptureState) -> PersistedCaptureState?

enum class CheckInTrigger {
    MANUAL,
    AFTER_PAIRING,
    SCHEDULED,
    APP_RESUME,
}

enum class CheckInRunOutcome {
    NOTED,
    REFUSED,
    TRANSIENT_FAILURE,
    CANCELLED,
    NOT_PAIRED,
}

data class CaptureSnapshot(
    val pairing: PairingStatus,
    val health: DeviceHealthSnapshot,
    val nowEpochMs: Long,
    val pairingInFlight: Boolean = false,
    val checkInInFlight: Boolean = false,
    val pairingError: String? = null,
    val pairingNotice: String? = null,
    val checkInNotice: String? = null,
    /**
     * Counts pairing attempts whose one-time code may have been used up at the install
     * (paired, or an outcome the phone cannot know). The Pair screen clears its code field
     * whenever this changes, so the same code is never offered for sending again.
     */
    val pairingCodeSpent: Long = 0L,
) {
    val isPaired: Boolean get() = pairing is PairingStatus.Paired
}

sealed interface PairingStatus {
    data object Unpaired : PairingStatus
    data class Paired(val state: PersistedCaptureState) : PairingStatus
    data class TokenError(val state: PersistedCaptureState, val reason: String) : PairingStatus
}

/**
 * Single state owner for pairing, sealed token storage, periodic/manual check-ins,
 * cancellation, refusal alerts, and restart recovery.
 */
class CaptureCoordinator(
    private val store: AppPrivateStore,
    private val transport: CaptureTransport,
    private val healthReader: DeviceHealthReader,
    private val alertSink: CaptureAlertSink,
    private val scheduler: CheckInScheduleControl,
    private val clock: () -> Long = System::currentTimeMillis,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val allowLoopbackHttp: Boolean = false,
    /** What text capture has to report: its queue, oldest unsent and newest text. */
    private val textReport: (() -> TextReportFields)? = null,
    /** Called when the pairing is removed from this phone, so text capture forgets its state. */
    private val onPairingRemoved: () -> Unit = {},
    /**
     * Called after Diligent notes a check-in, with the saved record holding the doors it
     * reported, so text capture held for want of that evidence can carry on.
     */
    private val onNoted: (PersistedCaptureState) -> Unit = {},
) {
    private val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val pairingGeneration = AtomicLong(0L)
    private val checkInGeneration = AtomicLong(0L)

    @Volatile
    private var activePairingJob: Job? = null

    @Volatile
    private var activeCheckInJob: Job? = null

    private val _snapshot: MutableStateFlow<CaptureSnapshot> = MutableStateFlow(loadInitialSnapshot())
    val snapshot: StateFlow<CaptureSnapshot> = _snapshot.asStateFlow()

    init {
        if (_snapshot.value.pairing is PairingStatus.Paired) {
            scheduler.ensureScheduled()
        }
    }

    private fun loadInitialSnapshot(): CaptureSnapshot {
        val health = healthReader.read()
        val now = clock()
        val pairing = when (val loaded = store.load()) {
            LoadedPairing.Unpaired -> PairingStatus.Unpaired
            is LoadedPairing.Paired -> PairingStatus.Paired(loaded.state)
            is LoadedPairing.CorruptToken -> PairingStatus.TokenError(loaded.state, loaded.reason)
        }
        return CaptureSnapshot(
            pairing = pairing,
            health = health,
            nowEpochMs = now,
        )
    }

    fun refreshHealth() {
        val currentHealth = healthReader.read()
        val now = clock()
        val loaded = store.load()
        val pairingStatus = when (loaded) {
            LoadedPairing.Unpaired -> PairingStatus.Unpaired
            is LoadedPairing.Paired -> PairingStatus.Paired(loaded.state)
            is LoadedPairing.CorruptToken -> PairingStatus.TokenError(loaded.state, loaded.reason)
        }
        _snapshot.value = _snapshot.value.copy(
            pairing = pairingStatus,
            health = currentHealth,
            nowEpochMs = now,
        )
    }

    fun launchPairing(rawOrigin: String, rawCode: String) {
        activePairingJob?.cancel()
        val job = scope.launch {
            pair(rawOrigin, rawCode)
        }
        activePairingJob = job
    }

    fun cancelPairing() {
        pairingGeneration.incrementAndGet()
        activePairingJob?.cancel()
        activePairingJob = null
        val current = _snapshot.value
        _snapshot.value = if (current.pairingInFlight) {
            // The request may already have reached the install: say so rather than promise nothing changed.
            current.copy(
                pairingInFlight = false,
                pairingError = uncertainPairingMessage(hadPairing = current.pairing !is PairingStatus.Unpaired),
                pairingNotice = null,
                pairingCodeSpent = current.pairingCodeSpent + 1,
            )
        } else {
            current.copy(
                pairingInFlight = false,
                pairingError = null,
                pairingNotice = "Pairing cancelled.",
            )
        }
    }

    suspend fun pair(rawOrigin: String, rawCode: String): PairFinishResult {
        val originResult = InstallOrigin.parse(rawOrigin, allowLoopbackHttp = allowLoopbackHttp)
        val origin = originResult.getOrElse { error ->
            _snapshot.value = _snapshot.value.copy(
                pairingInFlight = false,
                pairingError = error.message ?: "Invalid install address.",
                pairingNotice = null,
            )
            return PairFinishResult.InvalidInput(error.message ?: "Invalid install address.")
        }

        val codeResult = PairingCodeValidator.validate(rawCode)
        val code = codeResult.getOrElse { error ->
            _snapshot.value = _snapshot.value.copy(
                pairingInFlight = false,
                pairingError = error.message ?: "Invalid pairing code.",
                pairingNotice = null,
            )
            return PairFinishResult.InvalidInput(error.message ?: "Invalid pairing code.")
        }

        val gen = pairingGeneration.incrementAndGet()
        val callJob = Job(coroutineContext[Job])
        activePairingJob = callJob

        // Before the code leaves the phone, record on the existing pairing (if any) that a
        // re-pair is under way. A re-pair that lands stops the old token in the same landing,
        // so until a definite answer arrives the phone keeps that token but cannot promise it.
        // The mark is saved, so it survives the app being stopped while the request is out.
        val markedAt = clock()
        var priorMark: Long? = null
        val marked = withContext(ioDispatcher) {
            store.modifyState { current ->
                priorMark = current.pairingUncertainSinceEpochMs
                current.copy(pairingUncertainSinceEpochMs = markedAt)
            }
        }
        val hadPairing = marked != null
        _snapshot.value = _snapshot.value.copy(
            pairing = marked?.let { pairingWith(_snapshot.value.pairing, it) } ?: _snapshot.value.pairing,
            pairingInFlight = true,
            pairingError = null,
            pairingNotice = null,
        )

        val result = try {
            withContext(ioDispatcher + callJob) {
                transport.finishPairing(origin, code)
            }
        } catch (_: CancellationException) {
            PairFinishResult.Cancelled
        } finally {
            callJob.complete()
        }

        // Ignore a late answer if a cancel, unpair or newer pairing superseded this request. Its
        // token is never saved and its code is never sent again; whoever superseded it has
        // already set the screen, and the saved mark (if any) still warns.
        if (pairingGeneration.get() != gen) {
            return PairFinishResult.Cancelled
        }

        return when (result) {
            is PairFinishResult.Paired -> {
                val pairedState = PersistedCaptureState(
                    installOrigin = origin.origin,
                    deviceId = result.deviceId,
                    lineId = result.lineId,
                    pairedAtEpochMs = clock(),
                )
                // A check-in still out with the old token belongs to the record being replaced.
                checkInGeneration.incrementAndGet()
                activeCheckInJob?.cancel()
                activeCheckInJob = null
                try {
                    withContext(ioDispatcher) {
                        store.savePairing(pairedState, result.token)
                    }
                } catch (_: Exception) {
                    // The install has landed the pairing, so an old token for this device has stopped.
                    showUncertainPairing(hadPairing)
                    return PairFinishResult.Unavailable("Could not seal device token.")
                }
                alertSink.clearRefusal()
                scheduler.ensureScheduled()
                _snapshot.value = _snapshot.value.copy(
                    pairing = PairingStatus.Paired(pairedState),
                    health = healthReader.read(),
                    nowEpochMs = clock(),
                    pairingInFlight = false,
                    pairingError = null,
                    pairingNotice = "Paired with Diligent. Running first check-in…",
                    checkInNotice = null,
                    pairingCodeSpent = _snapshot.value.pairingCodeSpent + 1,
                )
                checkIn(CheckInTrigger.AFTER_PAIRING)
                result
            }
            // Definite answers: the install did not land this code, so the old token is as it was.
            is PairFinishResult.Refused -> definitePairingFailure(markedAt, priorMark, result.description, result)
            is PairFinishResult.InvalidInput -> definitePairingFailure(markedAt, priorMark, result.description, result)
            PairFinishResult.RedirectRefused -> definitePairingFailure(
                markedAt,
                priorMark,
                "Diligent redirected the pairing request. Redirects are not followed.",
                result,
            )
            // No answer, or an answer that cannot be read: the code may have landed.
            PairFinishResult.Cancelled,
            is PairFinishResult.Unavailable,
            is PairFinishResult.NetworkError,
            -> {
                showUncertainPairing(hadPairing)
                result
            }
        }
    }

    private suspend fun definitePairingFailure(
        markedAt: Long,
        priorMark: Long?,
        message: String,
        result: PairFinishResult,
    ): PairFinishResult {
        // Put back whatever mark an earlier unknown attempt left; only this attempt's mark goes.
        val restored = withContext(ioDispatcher) {
            store.modifyState { current ->
                if (current.pairingUncertainSinceEpochMs == markedAt) {
                    current.copy(pairingUncertainSinceEpochMs = priorMark)
                } else {
                    null
                }
            }
        }
        val current = _snapshot.value
        _snapshot.value = current.copy(
            pairing = restored?.let { pairingWith(current.pairing, it) } ?: current.pairing,
            pairingInFlight = false,
            pairingError = message,
            pairingNotice = null,
        )
        return result
    }

    private suspend fun showUncertainPairing(hadPairing: Boolean) {
        val loaded = withContext(ioDispatcher) { store.load() }
        val current = _snapshot.value
        _snapshot.value = current.copy(
            pairing = when (loaded) {
                LoadedPairing.Unpaired -> PairingStatus.Unpaired
                is LoadedPairing.Paired -> PairingStatus.Paired(loaded.state)
                is LoadedPairing.CorruptToken -> PairingStatus.TokenError(loaded.state, loaded.reason)
            },
            pairingInFlight = false,
            pairingError = uncertainPairingMessage(hadPairing),
            pairingNotice = null,
            pairingCodeSpent = current.pairingCodeSpent + 1,
        )
    }

    private fun pairingWith(pairing: PairingStatus, state: PersistedCaptureState): PairingStatus = when (pairing) {
        PairingStatus.Unpaired -> PairingStatus.Unpaired
        is PairingStatus.Paired -> PairingStatus.Paired(state)
        is PairingStatus.TokenError -> PairingStatus.TokenError(state, pairing.reason)
    }

    private fun uncertainPairingMessage(hadPairing: Boolean): String = if (hadPairing) {
        "Pairing was interrupted after the code may have reached Diligent. This phone keeps its earlier sign-in, " +
            "but if the code was used, that sign-in has stopped. The code is not sent again: in Diligent " +
            "Settings > Capture, choose Pair again for this phone and enter the new code here."
    } else {
        "Pairing was interrupted after the code may have reached Diligent, so the code may already be used. " +
            "The code is not sent again: in Diligent Settings > Capture, choose Pair again for this phone " +
            "and enter the new code here."
    }

    fun launchCheckIn(trigger: CheckInTrigger = CheckInTrigger.MANUAL) {
        activeCheckInJob?.cancel()
        val job = scope.launch {
            checkIn(trigger)
        }
        activeCheckInJob = job
    }

    fun cancelCheckIn() {
        checkInGeneration.incrementAndGet()
        activeCheckInJob?.cancel()
        activeCheckInJob = null
        _snapshot.value = _snapshot.value.copy(
            checkInInFlight = false,
            checkInNotice = "Check-in cancelled.",
        )
    }

    suspend fun checkIn(
        trigger: CheckInTrigger = CheckInTrigger.MANUAL,
        queueCount: Long = 0L,
        oldestUnsentAtUtc: String? = null,
        repairedCount: Long = 0L,
    ): CheckInRunOutcome {
        val loaded = withContext(ioDispatcher) { store.load() }
        val health = healthReader.read()
        val now = clock()
        when (loaded) {
            LoadedPairing.Unpaired -> {
                _snapshot.value = _snapshot.value.copy(
                    pairing = PairingStatus.Unpaired,
                    health = health,
                    nowEpochMs = now,
                    checkInInFlight = false,
                )
                return CheckInRunOutcome.NOT_PAIRED
            }
            is LoadedPairing.CorruptToken -> {
                _snapshot.value = _snapshot.value.copy(
                    pairing = PairingStatus.TokenError(loaded.state, loaded.reason),
                    health = health,
                    nowEpochMs = now,
                    checkInInFlight = false,
                )
                return CheckInRunOutcome.NOT_PAIRED
            }
            is LoadedPairing.Paired -> Unit
        }

        val origin = InstallOrigin.parse(
            loaded.state.installOrigin,
            allowLoopbackHttp = allowLoopbackHttp,
        ).getOrElse {
            _snapshot.value = _snapshot.value.copy(
                pairing = PairingStatus.Paired(loaded.state),
                health = health,
                nowEpochMs = now,
                checkInInFlight = false,
                checkInNotice = "Saved install address is invalid. Pair this phone again.",
            )
            return CheckInRunOutcome.REFUSED
        }

        val gen = checkInGeneration.incrementAndGet()
        val pairingOutAtSend = _snapshot.value.pairingInFlight
        val callJob = Job(coroutineContext[Job])
        activeCheckInJob = callJob
        _snapshot.value = _snapshot.value.copy(
            pairing = PairingStatus.Paired(loaded.state),
            health = health,
            nowEpochMs = now,
            checkInInFlight = true,
            checkInNotice = null,
        )

        // Text capture's own figures, unless the caller gave a queue.
        val texts = if (queueCount == 0L && oldestUnsentAtUtc == null) textReport?.invoke() else null
        val queue = texts?.queue ?: queueCount
        val payload = CaptureReportPayload(
            appVersion = health.appVersion,
            queue = queue,
            oldestUnsentAtUtc = texts?.oldestUnsentMs?.let { UtcTime.format(it) } ?: oldestUnsentAtUtc,
            newestTextAtUtc = texts?.newestTextMs?.let { UtcTime.format(it) },
            smsPermission = health.smsPermission,
            callLogPermission = health.callLogPermission,
            battery = health.battery,
            standby = health.standby,
            repaired = repairedCount,
        )

        val result = try {
            withContext(ioDispatcher + callJob) {
                transport.sendReport(origin, loaded.token, payload)
            }
        } catch (_: CancellationException) {
            CaptureReportResult.Cancelled
        } finally {
            callJob.complete()
        }

        // Ignore late results if cancelled or superseded (including by unpair/re-pair).
        if (checkInGeneration.get() != gen) {
            return CheckInRunOutcome.CANCELLED
        }
        val sentFor = loaded.state
        val completedAt = clock()

        // Every write reads the saved record and changes it under the store's lock, and only
        // while it is still the pairing this check-in was sent for.
        val record: StateRecorder = { change ->
            withContext(ioDispatcher) {
                store.modifyState { current -> if (current.isSamePairingAs(sentFor)) change(current) else null }
            }
        }

        return when (result) {
            is CaptureReportResult.Noted -> {
                val serverEpoch = UtcTime.parseEpochMillis(result.serverNowUtc) ?: completedAt
                val skewMs = completedAt - serverEpoch
                // A noted check-in sent with this token after an interrupted re-pair, with no
                // pairing out, proves that re-pair did not stop this token.
                val provesTokenStillWorks = sentFor.pairingUncertainSinceEpochMs != null &&
                    !pairingOutAtSend && !_snapshot.value.pairingInFlight
                val nextState = record { current ->
                    current.copy(
                        lastCheckInAtEpochMs = if (queue == 0L) serverEpoch else current.lastCheckInAtEpochMs,
                        lastCheckInServerNowUtc = if (queue == 0L) result.serverNowUtc else current.lastCheckInServerNowUtc,
                        lastAttemptAtEpochMs = completedAt,
                        lastAttemptResult = "noted",
                        lastAttemptDetail = result.description,
                        keptDays = result.keptDays,
                        doors = result.doors,
                        clockSkewMs = if (abs(skewMs) >= CaptureContractLimits.CLOCK_SKEW_WARNING_MS) skewMs else null,
                        refusalKind = null,
                        refusalNotifiedForKind = null,
                        pairingUncertainSinceEpochMs = if (
                            provesTokenStillWorks &&
                            current.pairingUncertainSinceEpochMs == sentFor.pairingUncertainSinceEpochMs
                        ) {
                            null
                        } else {
                            current.pairingUncertainSinceEpochMs
                        },
                    )
                } ?: return CheckInRunOutcome.CANCELLED
                alertSink.clearRefusal()
                onNoted(nextState)
                val notice = when (trigger) {
                    CheckInTrigger.AFTER_PAIRING -> "Paired and checked in with Diligent."
                    CheckInTrigger.MANUAL -> "Check-in noted by Diligent."
                    CheckInTrigger.SCHEDULED, CheckInTrigger.APP_RESUME -> null
                }
                _snapshot.value = _snapshot.value.copy(
                    pairing = PairingStatus.Paired(nextState),
                    health = health,
                    nowEpochMs = completedAt,
                    checkInInFlight = false,
                    pairingNotice = if (trigger == CheckInTrigger.AFTER_PAIRING) notice else _snapshot.value.pairingNotice,
                    checkInNotice = notice,
                )
                CheckInRunOutcome.NOTED
            }
            is CaptureReportResult.SwitchedOff ->
                handleRefusal(record, health, completedAt, RefusalKind.SWITCHED_OFF, result.description)
            is CaptureReportResult.NotSignedIn ->
                handleRefusal(record, health, completedAt, RefusalKind.TOKEN_REFUSED, result.description)
            is CaptureReportResult.UnknownDevice ->
                handleRefusal(record, health, completedAt, RefusalKind.UNKNOWN_DEVICE, result.description)
            is CaptureReportResult.NotAllowed ->
                handleRefusal(record, health, completedAt, RefusalKind.NOT_ALLOWED, result.description)
            is CaptureReportResult.InvalidInput ->
                handleRefusal(record, health, completedAt, RefusalKind.INVALID_INPUT, result.description)
            CaptureReportResult.RedirectRefused -> handleTransientFailure(
                record,
                health,
                completedAt,
                "redirect_refused",
                "Diligent redirected the check-in request. Redirects are not followed.",
            )
            is CaptureReportResult.Unavailable ->
                handleTransientFailure(record, health, completedAt, "unavailable", result.description)
            is CaptureReportResult.NetworkError ->
                handleTransientFailure(record, health, completedAt, "offline", result.message)
            CaptureReportResult.Cancelled -> {
                _snapshot.value = _snapshot.value.copy(
                    health = health,
                    nowEpochMs = completedAt,
                    checkInInFlight = false,
                    checkInNotice = "Check-in cancelled.",
                )
                CheckInRunOutcome.CANCELLED
            }
        }
    }

    private suspend fun handleRefusal(
        record: StateRecorder,
        health: DeviceHealthSnapshot,
        atEpochMs: Long,
        kind: RefusalKind,
        detail: String,
    ): CheckInRunOutcome {
        var shouldNotify = false
        val nextState = record { current ->
            shouldNotify = current.refusalNotifiedForKind != kind
            current.copy(
                lastAttemptAtEpochMs = atEpochMs,
                lastAttemptResult = kind.wireName,
                lastAttemptDetail = detail,
                refusalKind = kind,
                refusalNotifiedForKind = kind,
            )
        } ?: return CheckInRunOutcome.CANCELLED
        if (shouldNotify) {
            alertSink.notifyRefusal(kind, detail)
        }
        _snapshot.value = _snapshot.value.copy(
            pairing = PairingStatus.Paired(nextState),
            health = health,
            nowEpochMs = atEpochMs,
            checkInInFlight = false,
            checkInNotice = detail,
        )
        return CheckInRunOutcome.REFUSED
    }

    private suspend fun handleTransientFailure(
        record: StateRecorder,
        health: DeviceHealthSnapshot,
        atEpochMs: Long,
        resultCode: String,
        detail: String,
    ): CheckInRunOutcome {
        val nextState = record { current ->
            current.copy(
                lastAttemptAtEpochMs = atEpochMs,
                lastAttemptResult = resultCode,
                lastAttemptDetail = detail,
            )
        } ?: return CheckInRunOutcome.CANCELLED
        _snapshot.value = _snapshot.value.copy(
            pairing = PairingStatus.Paired(nextState),
            health = health,
            nowEpochMs = atEpochMs,
            checkInInFlight = false,
            checkInNotice = detail,
        )
        return CheckInRunOutcome.TRANSIENT_FAILURE
    }

    fun unpair() {
        pairingGeneration.incrementAndGet()
        checkInGeneration.incrementAndGet()
        activePairingJob?.cancel()
        activePairingJob = null
        activeCheckInJob?.cancel()
        activeCheckInJob = null
        scheduler.cancelScheduled()
        alertSink.clearRefusal()
        store.clear()
        onPairingRemoved()
        _snapshot.value = CaptureSnapshot(
            pairing = PairingStatus.Unpaired,
            health = healthReader.read(),
            nowEpochMs = clock(),
            pairingNotice = "Pairing removed from this phone.",
        )
    }
}
