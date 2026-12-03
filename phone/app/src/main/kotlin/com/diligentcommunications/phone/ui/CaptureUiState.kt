package com.diligentcommunications.phone.ui

import com.diligentcommunications.phone.checkin.CaptureSnapshot
import com.diligentcommunications.phone.checkin.PairingStatus
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.storage.RefusalKind
import com.diligentcommunications.phone.wire.BatterySetting
import com.diligentcommunications.phone.wire.CaptureContractLimits
import com.diligentcommunications.phone.wire.StandbyBucket
import com.diligentcommunications.phone.wire.UtcTime
import kotlin.math.abs

enum class StatusTone {
    FRESH,
    ATTENTION,
    DANGER,
    NEUTRAL,
}

data class BannerSummary(
    val headline: String,
    val detail: String,
    val badge: String,
    val tone: StatusTone,
)

enum class ChecklistAction {
    NONE,
    CHECK_IN,
    REPAIR,
    OPEN_NOTIFICATIONS,
    OPEN_BATTERY_SETTINGS,
}

data class SetupChecklistItem(
    val id: String,
    val title: String,
    val summary: String,
    val statusLabel: String,
    val tone: StatusTone,
    val actionLabel: String? = null,
    val action: ChecklistAction = ChecklistAction.NONE,
)

/**
 * Pure presentation helpers derived from CaptureSnapshot so all status classifications,
 * stale thresholds, clock-skew notices, and setup checklist states are unit-testable on JVM.
 */
object CapturePresenter {
    private const val UNKNOWN_PAIRING_DETAIL =
        "A pairing was interrupted after its code may have reached Diligent. If it was used, this phone's " +
            "sign-in has stopped. In Diligent Settings > Capture, choose Pair again for this phone and enter " +
            "the new code. A check-in that Diligent notes clears this."

    fun summarizeStatus(snapshot: CaptureSnapshot): BannerSummary {
        return when (val pairing = snapshot.pairing) {
            PairingStatus.Unpaired -> BannerSummary(
                headline = "Not paired",
                detail = "Enter your Diligent install address and a one-time pairing code from Settings > Capture.",
                badge = "Unpaired",
                tone = StatusTone.NEUTRAL,
            )
            is PairingStatus.TokenError -> BannerSummary(
                headline = "Sign-in needs pairing again",
                detail = pairing.reason,
                badge = "Action needed",
                tone = StatusTone.DANGER,
            )
            is PairingStatus.Paired -> summarizePaired(pairing.state, snapshot)
        }
    }

    private fun summarizePaired(state: PersistedCaptureState, snapshot: CaptureSnapshot): BannerSummary {
        if (snapshot.checkInInFlight) {
            return BannerSummary(
                headline = "Checking in with Diligent",
                detail = "Sending this phone's capture health report now.",
                badge = "Checking in",
                tone = StatusTone.NEUTRAL,
            )
        }
        when (state.refusalKind) {
            RefusalKind.SWITCHED_OFF -> return BannerSummary(
                headline = "Switched off in Diligent",
                detail = state.lastAttemptDetail
                    ?: "This device is switched off in Settings > Capture. Switch it back on and check in again.",
                badge = "Switched off",
                tone = StatusTone.DANGER,
            )
            RefusalKind.TOKEN_REFUSED, RefusalKind.UNKNOWN_DEVICE -> return BannerSummary(
                headline = "Sign-in refused",
                detail = state.lastAttemptDetail
                    ?: "Diligent refused this phone's token. Start a new pairing code in Settings > Capture and pair again.",
                badge = "Refused",
                tone = StatusTone.DANGER,
            )
            RefusalKind.NOT_ALLOWED, RefusalKind.INVALID_INPUT -> return BannerSummary(
                headline = "Check-in refused",
                detail = state.lastAttemptDetail ?: "Diligent refused the latest check-in.",
                badge = "Refused",
                tone = StatusTone.DANGER,
            )
            null -> Unit
        }

        if (state.pairingUncertainSinceEpochMs != null && !snapshot.pairingInFlight) {
            return BannerSummary(
                headline = "Pairing result unknown",
                detail = UNKNOWN_PAIRING_DETAIL,
                badge = "Check sign-in",
                tone = StatusTone.ATTENTION,
            )
        }

        val lastAttempt = state.lastAttemptResult
        if (lastAttempt == "offline" || lastAttempt == "unavailable" || lastAttempt == "redirect_refused") {
            return BannerSummary(
                headline = if (lastAttempt == "redirect_refused") "Redirect refused" else "Offline — will retry",
                detail = state.lastAttemptDetail
                    ?: "Could not reach Diligent on the last attempt. Scheduled check-ins will retry automatically.",
                badge = if (lastAttempt == "redirect_refused") "Blocked" else "Offline",
                tone = StatusTone.ATTENTION,
            )
        }

        val lastComplete = state.lastCheckInAtEpochMs
        if (lastComplete == null) {
            return BannerSummary(
                headline = "Awaiting first check-in",
                detail = "This phone is paired. Tap Check in now to confirm Diligent sees it.",
                badge = "Pending",
                tone = StatusTone.ATTENTION,
            )
        }

        val elapsedMs = (snapshot.nowEpochMs - lastComplete).coerceAtLeast(0L)
        if (elapsedMs >= CaptureContractLimits.SILENT_THRESHOLD_MS) {
            val hours = elapsedMs / (60L * 60L * 1000L)
            return BannerSummary(
                headline = "Check-in is stale",
                detail = "More than $hours hours have passed since Diligent noted a check-in. Check in now or review battery settings.",
                badge = "Stale",
                tone = StatusTone.ATTENTION,
            )
        }

        val heldBack = snapshot.health.battery != BatterySetting.UNRESTRICTED ||
            snapshot.health.standby == StandbyBucket.RESTRICTED
        if (heldBack) {
            return BannerSummary(
                headline = "Phone seen — battery restricted",
                detail = "Diligent noted the last check-in, but Android may delay background jobs until battery use is set to Unrestricted.",
                badge = "Held back",
                tone = StatusTone.ATTENTION,
            )
        }

        return BannerSummary(
            headline = "Phone seen",
            detail = "Diligent noted the latest check-in and the 15-minute check-in schedule is active.",
            badge = "Fresh",
            tone = StatusTone.FRESH,
        )
    }

    fun buildChecklist(snapshot: CaptureSnapshot): List<SetupChecklistItem> {
        val signInItem = when (val pairing = snapshot.pairing) {
            PairingStatus.Unpaired -> SetupChecklistItem(
                id = "sign_in",
                title = "Sign-in accepted",
                summary = "Pair this phone with an install address and one-time code.",
                statusLabel = "Not paired",
                tone = StatusTone.ATTENTION,
                actionLabel = "Pair phone",
                action = ChecklistAction.REPAIR,
            )
            is PairingStatus.TokenError -> SetupChecklistItem(
                id = "sign_in",
                title = "Sign-in accepted",
                summary = pairing.reason,
                statusLabel = "Action needed",
                tone = StatusTone.DANGER,
                actionLabel = "Pair again",
                action = ChecklistAction.REPAIR,
            )
            is PairingStatus.Paired -> {
                val state = pairing.state
                when {
                    state.refusalKind == RefusalKind.SWITCHED_OFF -> SetupChecklistItem(
                        id = "sign_in",
                        title = "Sign-in accepted",
                        summary = "Switched off in Diligent Settings > Capture. Turn it back on, then check in.",
                        statusLabel = "Switched off",
                        tone = StatusTone.DANGER,
                        actionLabel = "Check in now",
                        action = ChecklistAction.CHECK_IN,
                    )
                    state.refusalKind != null -> SetupChecklistItem(
                        id = "sign_in",
                        title = "Sign-in accepted",
                        summary = state.lastAttemptDetail ?: "The device token was refused.",
                        statusLabel = "Refused",
                        tone = StatusTone.DANGER,
                        actionLabel = "Pair again",
                        action = ChecklistAction.REPAIR,
                    )
                    state.pairingUncertainSinceEpochMs != null -> SetupChecklistItem(
                        id = "sign_in",
                        title = "Sign-in accepted",
                        summary = UNKNOWN_PAIRING_DETAIL,
                        statusLabel = "Unknown",
                        tone = StatusTone.ATTENTION,
                        actionLabel = "Pair again",
                        action = ChecklistAction.REPAIR,
                    )
                    state.lastCheckInAtEpochMs != null -> SetupChecklistItem(
                        id = "sign_in",
                        title = "Sign-in accepted",
                        summary = "Last noted ${state.lastCheckInServerNowUtc ?: UtcTime.format(state.lastCheckInAtEpochMs)}.",
                        statusLabel = "Ready",
                        tone = StatusTone.FRESH,
                    )
                    else -> SetupChecklistItem(
                        id = "sign_in",
                        title = "Sign-in accepted",
                        summary = "Paired, waiting for the first successful check-in.",
                        statusLabel = "Pending",
                        tone = StatusTone.ATTENTION,
                        actionLabel = "Check in now",
                        action = ChecklistAction.CHECK_IN,
                    )
                }
            }
        }

        val notifItem = if (snapshot.health.notificationsAllowed) {
            SetupChecklistItem(
                id = "notifications",
                title = "Notifications allowed",
                summary = "Allowed so Diligent Capture can warn immediately if sign-in is refused.",
                statusLabel = "Ready",
                tone = StatusTone.FRESH,
            )
        } else {
            SetupChecklistItem(
                id = "notifications",
                title = "Notifications allowed",
                summary = "Blocked. Allow notifications so a refused sign-in is surfaced right away.",
                statusLabel = "Off",
                tone = StatusTone.ATTENTION,
                actionLabel = "Allow",
                action = ChecklistAction.OPEN_NOTIFICATIONS,
            )
        }

        val batteryUnrestricted = snapshot.health.battery == BatterySetting.UNRESTRICTED &&
            snapshot.health.standby != StandbyBucket.RESTRICTED
        val batteryItem = if (batteryUnrestricted) {
            SetupChecklistItem(
                id = "battery",
                title = "Battery use: Unrestricted",
                summary = "Battery is unrestricted (standby bucket: ${snapshot.health.standby.wireValue}).",
                statusLabel = "Ready",
                tone = StatusTone.FRESH,
            )
        } else {
            SetupChecklistItem(
                id = "battery",
                title = "Battery use: Unrestricted",
                summary = "Current setting: ${snapshot.health.battery.wireValue} (standby bucket: ${snapshot.health.standby.wireValue}). Set battery use to Unrestricted so Android does not delay check-ins.",
                statusLabel = "Held back",
                tone = StatusTone.ATTENTION,
                actionLabel = "Battery settings",
                action = ChecklistAction.OPEN_BATTERY_SETTINGS,
            )
        }

        val scopeItem = SetupChecklistItem(
            id = "p1_scope",
            title = "Capture doors (P1 check-in only)",
            summary = "SMS, call log, contacts, microphone, and phone roles are not requested in P1. Future text capture targets SMS and MMS only; RCS is not promised.",
            statusLabel = "Check-in only",
            tone = StatusTone.NEUTRAL,
        )

        val versionItem = SetupChecklistItem(
            id = "updates",
            title = "App version & updates",
            summary = "Installed version ${snapshot.health.appVersion}. Update checks are deferred until Diligent defines a release-version contract.",
            statusLabel = snapshot.health.appVersion,
            tone = StatusTone.NEUTRAL,
        )

        return listOf(signInItem, notifItem, batteryItem, scopeItem, versionItem)
    }

    fun formatClockSkewWarning(skewMs: Long?): String? {
        if (skewMs == null || abs(skewMs) < CaptureContractLimits.CLOCK_SKEW_WARNING_MS) return null
        val minutes = abs(skewMs) / 60_000L
        val direction = if (skewMs > 0) "ahead of" else "behind"
        return "This phone's clock appears about $minutes minutes $direction Diligent's clock."
    }

    fun formatAttemptLabel(result: String?): String = when (result) {
        null -> "None yet"
        "noted" -> "Noted"
        "switched_off" -> "Switched off"
        "not_signed_in" -> "Sign-in refused"
        "unknown_device" -> "Unknown device"
        "not_allowed" -> "Not allowed"
        "invalid_input" -> "Invalid input"
        "offline" -> "Offline"
        "unavailable" -> "Install unavailable"
        "redirect_refused" -> "Redirect refused"
        else -> result
    }
}
