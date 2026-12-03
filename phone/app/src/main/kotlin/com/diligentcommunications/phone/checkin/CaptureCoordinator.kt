package com.diligentcommunications.phone.checkin

import com.diligentcommunications.phone.health.DeviceHealthReader
import com.diligentcommunications.phone.health.DeviceHealthSnapshot
import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.LoadedPairing
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.storage.RefusalKind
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
        _snapshot.value = _snapshot.value.copy(
            pairingInFlight = false,
            pairingError = null,
            pairingNotice = "Pairing cancelled.",
        )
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
        _snapshot.value = _snapshot.value.copy(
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

        // Ignore late response if another pairing or cancel superseded this request.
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
                try {
                    withContext(ioDispatcher) {
                        store.savePairing(pairedState, result.token)
                    }
                } catch (_: Exception) {
                    _snapshot.value = _snapshot.value.copy(
                        pairingInFlight = false,
                        pairingError = "Could not seal the device token in app-private storage.",
                        pairingNotice = null,
                    )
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
                )
                checkIn(CheckInTrigger.AFTER_PAIRING)
                result
            }
            PairFinishResult.Cancelled -> {
                _snapshot.value = _snapshot.value.copy(
                    pairingInFlight = false,
                    pairingError = null,
                    pairingNotice = "Pairing cancelled.",
                )
                result
            }
            is PairFinishResult.Refused -> {
                _snapshot.value = _snapshot.value.copy(
                    pairingInFlight = false,
                    pairingError = result.description,
                    pairingNotice = null,
                )
                result
            }
            is PairFinishResult.InvalidInput -> {
                _snapshot.value = _snapshot.value.copy(
                    pairingInFlight = false,
                    pairingError = result.description,
                    pairingNotice = null,
                )
                result
            }
            PairFinishResult.RedirectRefused -> {
                _snapshot.value = _snapshot.value.copy(
                    pairingInFlight = false,
                    pairingError = "Diligent redirected the pairing request. Redirects are not followed.",
                    pairingNotice = null,
                )
                result
            }
            is PairFinishResult.Unavailable -> {
                _snapshot.value = _snapshot.value.copy(
                    pairingInFlight = false,
                    pairingError = result.description,
                    pairingNotice = null,
                )
                result
            }
            is PairFinishResult.NetworkError -> {
                _snapshot.value = _snapshot.value.copy(
                    pairingInFlight = false,
                    pairingError = result.message,
                    pairingNotice = null,
                )
                result
            }
        }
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
        val callJob = Job(coroutineContext[Job])
        activeCheckInJob = callJob
        _snapshot.value = _snapshot.value.copy(
            pairing = PairingStatus.Paired(loaded.state),
            health = health,
            nowEpochMs = now,
            checkInInFlight = true,
            checkInNotice = null,
        )

        val payload = CaptureReportPayload(
            appVersion = health.appVersion,
            queue = queueCount,
            oldestUnsentAtUtc = oldestUnsentAtUtc,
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
        val latestLoaded = withContext(ioDispatcher) { store.load() }
        if (latestLoaded !is LoadedPairing.Paired || latestLoaded.state.deviceId != loaded.state.deviceId) {
            return CheckInRunOutcome.CANCELLED
        }

        val completedAt = clock()
        return when (result) {
            is CaptureReportResult.Noted -> {
                val serverEpoch = UtcTime.parseEpochMillis(result.serverNowUtc) ?: completedAt
                val skewMs = completedAt - serverEpoch
                val nextState = latestLoaded.state.copy(
                    lastCheckInAtEpochMs = if (queueCount == 0L) serverEpoch else latestLoaded.state.lastCheckInAtEpochMs,
                    lastCheckInServerNowUtc = if (queueCount == 0L) result.serverNowUtc else latestLoaded.state.lastCheckInServerNowUtc,
                    lastAttemptAtEpochMs = completedAt,
                    lastAttemptResult = "noted",
                    lastAttemptDetail = result.description,
                    keptDays = result.keptDays,
                    doors = result.doors,
                    clockSkewMs = if (abs(skewMs) >= CaptureContractLimits.CLOCK_SKEW_WARNING_MS) skewMs else null,
                    refusalKind = null,
                    refusalNotifiedForKind = null,
                )
                withContext(ioDispatcher) { store.updateState(nextState) }
                alertSink.clearRefusal()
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
            is CaptureReportResult.SwitchedOff -> handleRefusal(
                latestLoaded.state,
                health,
                completedAt,
                RefusalKind.SWITCHED_OFF,
                result.description,
            )
            is CaptureReportResult.NotSignedIn -> handleRefusal(
                latestLoaded.state,
                health,
                completedAt,
                RefusalKind.TOKEN_REFUSED,
                result.description,
            )
            is CaptureReportResult.UnknownDevice -> handleRefusal(
                latestLoaded.state,
                health,
                completedAt,
                RefusalKind.UNKNOWN_DEVICE,
                result.description,
            )
            is CaptureReportResult.NotAllowed -> handleRefusal(
                latestLoaded.state,
                health,
                completedAt,
                RefusalKind.NOT_ALLOWED,
                result.description,
            )
            is CaptureReportResult.InvalidInput -> handleRefusal(
                latestLoaded.state,
                health,
                completedAt,
                RefusalKind.INVALID_INPUT,
                result.description,
            )
            CaptureReportResult.RedirectRefused -> handleTransientFailure(
                latestLoaded.state,
                health,
                completedAt,
                "redirect_refused",
                "Diligent redirected the check-in request. Redirects are not followed.",
            )
            is CaptureReportResult.Unavailable -> handleTransientFailure(
                latestLoaded.state,
                health,
                completedAt,
                "unavailable",
                result.description,
            )
            is CaptureReportResult.NetworkError -> handleTransientFailure(
                latestLoaded.state,
                health,
                completedAt,
                "offline",
                result.message,
            )
            CaptureReportResult.Cancelled -> {
                _snapshot.value = _snapshot.value.copy(
                    pairing = PairingStatus.Paired(latestLoaded.state),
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
        current: PersistedCaptureState,
        health: DeviceHealthSnapshot,
        atEpochMs: Long,
        kind: RefusalKind,
        detail: String,
    ): CheckInRunOutcome {
        val shouldNotify = current.refusalNotifiedForKind != kind
        if (shouldNotify) {
            alertSink.notifyRefusal(kind, detail)
        }
        val nextState = current.copy(
            lastAttemptAtEpochMs = atEpochMs,
            lastAttemptResult = kind.wireName,
            lastAttemptDetail = detail,
            refusalKind = kind,
            refusalNotifiedForKind = kind,
        )
        withContext(ioDispatcher) { store.updateState(nextState) }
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
        current: PersistedCaptureState,
        health: DeviceHealthSnapshot,
        atEpochMs: Long,
        resultCode: String,
        detail: String,
    ): CheckInRunOutcome {
        val nextState = current.copy(
            lastAttemptAtEpochMs = atEpochMs,
            lastAttemptResult = resultCode,
            lastAttemptDetail = detail,
        )
        withContext(ioDispatcher) { store.updateState(nextState) }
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
        _snapshot.value = CaptureSnapshot(
            pairing = PairingStatus.Unpaired,
            health = healthReader.read(),
            nowEpochMs = clock(),
            pairingNotice = "Pairing removed from this phone.",
        )
    }
}
