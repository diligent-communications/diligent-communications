package com.diligentcommunications.phone.ui

import com.diligentcommunications.phone.texts.OutboundStage
import com.diligentcommunications.phone.texts.OutboundState
import com.diligentcommunications.phone.texts.TextCaptureState
import com.diligentcommunications.phone.texts.TextRunState
import com.diligentcommunications.phone.wire.UtcTime

/** What the screens need to show text capture: its saved state and what Android allows now. */
data class TextsView(
    val state: TextCaptureState = TextCaptureState(),
    /** Whether Android grants READ_SMS to this app now. */
    val canRead: Boolean = false,
    val running: Boolean = false,
    /** Whether Android grants SEND_SMS to this app now. */
    val canSend: Boolean = false,
    /** Whether this build can carry a picture text to the carrier at all. */
    val canSendFiles: Boolean = false,
    val fileSupportReason: String? = null,
    /** The outbound journal's last result, with no words or file bytes. */
    val outbound: OutboundState = OutboundState(),
)

enum class TextsAction {
    NONE,

    /** Ask the person to turn texts capture on (consent), then ask Android for READ_SMS. */
    TURN_ON,

    /** Ask Android for READ_SMS, or open App info when Android will not ask. */
    ALLOW_SMS,

    /** Ask Android for SEND_SMS, or open App info when Android will not ask. */
    ALLOW_SEND,

    /** Send waiting texts now. */
    SEND_NOW,

    /** Pair this phone again. */
    REPAIR,

    /** Check in now, so Diligent's word on the Texts door and this phone's standing is current. */
    CHECK_IN,
}

data class TextsSummary(
    val headline: String,
    val detail: String,
    val badge: String,
    val tone: StatusTone,
    val action: TextsAction = TextsAction.NONE,
    val actionLabel: String? = null,
)

/**
 * Text capture's state for the Status screen and the set-up check-list. It shows counts and
 * times only: never a text's words, number or name.
 */
object TextsPresenter {
    const val SMS_ACCESS_DETAIL =
        "Texts capture is on in this app, but Android has not granted SMS access. Tap Allow SMS access. " +
            "If Android does not ask, open App info and allow SMS under Permissions. Android may limit SMS access " +
            "for an app installed outside an app store."

    private const val DOOR_UNCONFIRMED_DETAIL =
        "Texts are read only after a check-in Diligent notes for this pairing says the Texts door is on. " +
            "Nothing is read or sent until then."

    private const val DOOR_OFF_DETAIL =
        "Diligent says the Texts door is off for this phone, so nothing is read or sent. Texts wait on this phone " +
            "and are sent once a check-in says the door is on again in Settings > Capture."

    fun summarize(texts: TextsView, paired: Boolean, textsDoorOn: Boolean?): TextsSummary {
        val state = texts.state
        if (!paired) {
            return TextsSummary(
                headline = "Texts capture is off",
                detail = "Pair this phone with Diligent before turning on texts capture.",
                badge = "Off",
                tone = StatusTone.NEUTRAL,
            )
        }
        if (!state.consent) {
            val newLine = state.lastRun == TextRunState.NEW_LINE
            return TextsSummary(
                headline = if (newLine) "Texts capture stopped: new line" else "Texts capture is off",
                detail = if (newLine) {
                    "This phone was paired to a different line or install, so texts capture was turned off. Turn it on again for this pairing."
                } else {
                    "Turn on to send new texts this phone receives and sends from now on. Texts already on the phone are not sent."
                },
                badge = "Off",
                tone = if (newLine) StatusTone.ATTENTION else StatusTone.NEUTRAL,
                action = TextsAction.TURN_ON,
                actionLabel = "Turn on texts",
            )
        }
        if (!texts.canRead) {
            return TextsSummary(
                headline = "Needs SMS access",
                detail = SMS_ACCESS_DETAIL + oldestSuffix(state),
                badge = "Blocked",
                tone = StatusTone.DANGER,
                action = TextsAction.ALLOW_SMS,
                actionLabel = "Allow SMS access",
            )
        }
        if (textsDoorOn != true) {
            val off = textsDoorOn == false
            return TextsSummary(
                headline = if (off) "Texts are off in Diligent" else "Waiting for Diligent to confirm Texts",
                detail = (if (off) DOOR_OFF_DETAIL else DOOR_UNCONFIRMED_DETAIL) + oldestSuffix(state),
                badge = if (off) "Door off" else "On hold",
                tone = StatusTone.ATTENTION,
                action = TextsAction.CHECK_IN,
                actionLabel = "Check in now",
            )
        }
        if (texts.running) {
            return TextsSummary(
                headline = "Sending texts",
                detail = "Sending new texts to Diligent now.",
                badge = "Sending",
                tone = StatusTone.NEUTRAL,
            )
        }
        val waiting = state.pending
        return when (state.lastRun) {
            TextRunState.NO_PERMISSION -> TextsSummary(
                headline = "Needs SMS access",
                detail = "Android refused the last read of this phone's texts, so nothing more was read or sent. " +
                    "Check that SMS is allowed under Permissions in App info." + oldestSuffix(state),
                badge = "Blocked",
                tone = StatusTone.DANGER,
                action = TextsAction.ALLOW_SMS,
                actionLabel = "Allow SMS access",
            )
            TextRunState.WAITING -> TextsSummary(
                headline = "Offline — ${count(waiting)} waiting",
                detail = "Diligent did not answer the last text sent. Texts wait on this phone and are sent again, unchanged, " +
                    "when Diligent can be reached." + oldestSuffix(state),
                badge = "Offline",
                tone = StatusTone.ATTENTION,
                action = TextsAction.SEND_NOW,
                actionLabel = "Try again now",
            )
            TextRunState.HELD -> held(state)
            TextRunState.SIGN_IN_REFUSED -> if (state.lastRunResult == "switched_off") {
                TextsSummary(
                    headline = "Texts stopped: phone switched off",
                    detail = "This phone is switched off in Diligent Settings > Capture, so nothing is read or sent." +
                        oldestSuffix(state) + " Switch it back on, then check in.",
                    badge = "Switched off",
                    tone = StatusTone.DANGER,
                    action = TextsAction.CHECK_IN,
                    actionLabel = "Check in now",
                )
            } else {
                TextsSummary(
                    headline = "Texts stopped: sign-in refused",
                    detail = "Diligent refused this phone's sign-in, so texts wait on this phone." + oldestSuffix(state) +
                        " Pair this phone again with a new code from Diligent Settings > Capture.",
                    badge = "Refused",
                    tone = StatusTone.DANGER,
                    action = TextsAction.REPAIR,
                    actionLabel = "Pair again",
                )
            }
            TextRunState.REJECTED -> TextsSummary(
                headline = "Texts stopped at one text",
                detail = "Diligent refused the form of one text (${state.lastRunResult ?: "refused"}). Capture stops there " +
                    "rather than skip it, and tries again on each run. Update this app." + oldestSuffix(state),
                badge = "Stopped",
                tone = StatusTone.DANGER,
                action = TextsAction.SEND_NOW,
                actionLabel = "Try again now",
            )
            TextRunState.NOT_PAIRED -> TextsSummary(
                headline = "Texts waiting for pairing",
                detail = "Texts capture could not use this phone's pairing on its last run." + oldestSuffix(state),
                badge = "Blocked",
                tone = StatusTone.ATTENTION,
                action = TextsAction.SEND_NOW,
                actionLabel = "Try again now",
            )
            else -> when {
                waiting > 0L -> TextsSummary(
                    headline = "${count(waiting)} waiting to send",
                    detail = "New texts are sent on the next run." + oldestSuffix(state),
                    badge = "Waiting",
                    tone = StatusTone.ATTENTION,
                    action = TextsAction.SEND_NOW,
                    actionLabel = "Send now",
                )
                else -> TextsSummary(
                    headline = "Capturing texts",
                    detail = "New texts received and sent on this phone go to Diligent soon after they finish." +
                        (state.lastAcknowledgedAtMs?.let { " Last sent ${UtcTime.format(it)}." } ?: ""),
                    badge = "On",
                    tone = StatusTone.FRESH,
                )
            }
        }
    }

    private fun held(state: TextCaptureState): TextsSummary {
        val (headline, detail, action) = when (state.lastRunResult) {
            "door_off" -> Triple("Texts are off in Diligent", DOOR_OFF_DETAIL, TextsAction.CHECK_IN)
            "door_unconfirmed" -> Triple("Waiting for Diligent to confirm Texts", DOOR_UNCONFIRMED_DETAIL, TextsAction.CHECK_IN)
            "limit_reached" -> Triple(
                "Today's text limit reached",
                "Diligent has taken as many texts as it allows today. Texts wait here and are sent later.",
                TextsAction.SEND_NOW,
            )
            "dated_ahead" -> Triple(
                "A text is dated ahead",
                "A text's time is ahead of Diligent's clock. Check this phone's date and time; the text is sent again later.",
                TextsAction.SEND_NOW,
            )
            "unknown_line" -> Triple(
                "Diligent does not know this line",
                "Diligent does not recognise this phone's line. Pair this phone again from Diligent Settings > Capture.",
                TextsAction.REPAIR,
            )
            else -> Triple(
                "Texts on hold",
                "Diligent asked this phone to wait before sending texts.",
                TextsAction.SEND_NOW,
            )
        }
        return TextsSummary(
            headline = headline,
            detail = detail + oldestSuffix(state),
            badge = "On hold",
            tone = StatusTone.ATTENTION,
            action = action,
            actionLabel = when (action) {
                TextsAction.REPAIR -> "Pair again"
                TextsAction.CHECK_IN -> "Check in now"
                else -> "Try again now"
            },
        )
    }

    /**
     * How sending approved texts stands, in the panel's words. It names no word,
     * number or file of any text.
     */
    fun outboundLabel(texts: TextsView): String {
        val outbound = texts.outbound
        if (!texts.canSend) return "Needs SMS permission to send"
        outbound.job?.let { saved ->
            return when (saved.stage) {
                OutboundStage.SAVED -> "Saved, acknowledging"
                OutboundStage.ADOPTED -> "Adopted, claiming"
                OutboundStage.CLAIMED -> if (saved.handoffSaved) "Handed to Android" else "Ready to hand off"
            }
        }
        if (outbound.receipt != null) return "Waiting for Diligent to confirm"
        if (outbound.freshApprovalNeeded) return "Expired: confirm the text again in Diligent"
        return when (outbound.lastResult) {
            null, "idle" -> "Nothing to send"
            "sent" -> "Sent"
            "not_sent" -> "Not sent"
            "unknown" -> "Outcome unknown"
            "expired" -> "Expired: confirm the text again in Diligent"
            "waiting" -> "Waiting for Diligent"
            "held" -> "On hold until the Texts door is on"
            "not_paired" -> "Not paired"
            else -> "Last result: ${outbound.lastResult}"
        }
    }

    fun waitingLabel(state: TextCaptureState): String {
        val oldest = state.oldestPendingMs
        return if (state.pending > 0L && oldest != null) {
            "${count(state.pending)} · oldest ${UtcTime.format(oldest)}"
        } else {
            "None"
        }
    }

    fun checklistItem(texts: TextsView, paired: Boolean, textsDoorOn: Boolean?): SetupChecklistItem {
        val summary = summarize(texts, paired, textsDoorOn)
        val action = when (summary.action) {
            TextsAction.TURN_ON -> ChecklistAction.TEXTS_TURN_ON
            TextsAction.ALLOW_SMS -> ChecklistAction.TEXTS_ALLOW_SMS
            TextsAction.ALLOW_SEND -> ChecklistAction.NONE
            TextsAction.REPAIR -> ChecklistAction.REPAIR
            TextsAction.CHECK_IN -> ChecklistAction.CHECK_IN
            TextsAction.SEND_NOW, TextsAction.NONE -> ChecklistAction.NONE
        }
        return SetupChecklistItem(
            id = "texts",
            title = "Texts capture (SMS)",
            summary = summary.detail + " Only SMS is read: MMS and RCS are not captured in this version.",
            statusLabel = summary.badge,
            tone = summary.tone,
            actionLabel = if (action == ChecklistAction.NONE) null else summary.actionLabel,
            action = action,
        )
    }

    private fun count(n: Long): String = if (n == 1L) "1 text" else "$n texts"

    private fun oldestSuffix(state: TextCaptureState): String {
        val oldest = state.oldestPendingMs
        return if (state.pending > 0L && oldest != null) {
            " ${count(state.pending)} waiting, the oldest from ${UtcTime.format(oldest)}."
        } else {
            ""
        }
    }
}
