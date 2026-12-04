package com.diligentcommunications.phone.ui

import com.diligentcommunications.phone.texts.TextCaptureState
import com.diligentcommunications.phone.texts.TextRunState
import com.diligentcommunications.phone.wire.UtcTime

/** What the screens need to show text capture: its saved state and what Android allows now. */
data class TextsView(
    val state: TextCaptureState = TextCaptureState(),
    /** Whether Android grants READ_SMS to this app now. */
    val canRead: Boolean = false,
    val running: Boolean = false,
)

enum class TextsAction {
    NONE,

    /** Ask the person to turn texts capture on (consent), then ask Android for READ_SMS. */
    TURN_ON,

    /** Ask Android for READ_SMS, or open App info when Android will not ask. */
    ALLOW_SMS,

    /** Send waiting texts now. */
    SEND_NOW,

    /** Pair this phone again. */
    REPAIR,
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
        "Texts capture is on in this app, but Android has not allowed it to read SMS. Tap Allow SMS access. " +
            "If Android does not ask, it has restricted SMS access for an app installed outside an app store: " +
            "open App info, tap the three-dot menu, choose Allow restricted settings, then allow SMS under Permissions."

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
                    "This phone was paired to a different line, so texts capture was turned off. Turn it on again for this line."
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
            TextRunState.SIGN_IN_REFUSED -> TextsSummary(
                headline = "Texts stopped: sign-in refused",
                detail = "Diligent refused this phone's sign-in, so texts wait on this phone." + oldestSuffix(state) +
                    " Pair this phone again with a new code from Diligent Settings > Capture.",
                badge = "Refused",
                tone = StatusTone.DANGER,
                action = TextsAction.REPAIR,
                actionLabel = "Pair again",
            )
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
                textsDoorOn == false -> TextsSummary(
                    headline = "Texts are off in Diligent",
                    detail = "Diligent reports the Texts door is off for this phone. Texts wait on this phone until it is " +
                        "switched on in Settings > Capture.",
                    badge = "Door off",
                    tone = StatusTone.ATTENTION,
                )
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
            "door_off" -> Triple(
                "Texts are off in Diligent",
                "Diligent has the Texts door off for this phone. Texts wait here until it is switched on in Settings > Capture.",
                TextsAction.SEND_NOW,
            )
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
            actionLabel = if (action == TextsAction.REPAIR) "Pair again" else "Try again now",
        )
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
            TextsAction.REPAIR -> ChecklistAction.REPAIR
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
