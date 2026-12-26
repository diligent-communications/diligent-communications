package com.diligentcommunications.phone.ui

import com.diligentcommunications.phone.texts.OutboundState
import com.diligentcommunications.phone.texts.OutboundJournal
import com.diligentcommunications.phone.texts.SavedJob
import com.diligentcommunications.phone.texts.TextCaptureState
import com.diligentcommunications.phone.texts.TextRunState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.io.path.createTempDirectory

class TextsPresenterTest {
    private val on = TextCaptureState(consent = true, consentAtMs = 1_764_777_600_000L, lineId = "1122334455667788")

    private fun summary(state: TextCaptureState, canRead: Boolean = true, running: Boolean = false, door: Boolean? = true, paired: Boolean = true) =
        TextsPresenter.summarize(TextsView(state, canRead, running), paired, door)

    @Test
    fun consentAndPairingComeFirst() {
        assertEquals(TextsAction.NONE, summary(TextCaptureState(), paired = false).action)
        val off = summary(TextCaptureState())
        assertEquals(TextsAction.TURN_ON, off.action)
        assertEquals(StatusTone.NEUTRAL, off.tone)
        val newLine = summary(TextCaptureState(lastRun = TextRunState.NEW_LINE))
        assertEquals(TextsAction.TURN_ON, newLine.action)
        assertEquals(StatusTone.ATTENTION, newLine.tone)
    }

    @Test
    fun missingSmsAccessIsBlockedAndClaimsNoUndocumentedRoute() {
        val blocked = summary(on, canRead = false)
        assertEquals(TextsAction.ALLOW_SMS, blocked.action)
        assertEquals(StatusTone.DANGER, blocked.tone)
        assertTrue(blocked.detail.contains("allow SMS under Permissions"))
        assertFalse(blocked.detail.contains("restricted settings"))

        // Android refused the last read although the grant reads as held: not "Capturing".
        val refused = summary(on.copy(lastRun = TextRunState.NO_PERMISSION))
        assertEquals("Needs SMS access", refused.headline)
        assertEquals(TextsAction.ALLOW_SMS, refused.action)
        assertEquals(StatusTone.DANGER, refused.tone)
        assertEquals("Sending texts", summary(on.copy(lastRun = TextRunState.NO_PERMISSION), running = true).headline)
    }

    @Test
    fun withoutAnAffirmativeDoorTextsAreVisiblyHeldWithACheckIn() {
        val unconfirmed = summary(on, door = null)
        assertEquals("Waiting for Diligent to confirm Texts", unconfirmed.headline)
        assertEquals(TextsAction.CHECK_IN, unconfirmed.action)
        assertEquals("Check in now", unconfirmed.actionLabel)
        val off = summary(on.copy(pending = 2, oldestPendingMs = 1_764_777_700_000L), door = false)
        assertEquals("Texts are off in Diligent", off.headline)
        assertEquals("Door off", off.badge)
        assertTrue(off.detail.contains("2 texts waiting"))
        assertEquals(TextsAction.CHECK_IN, off.action)
        // The door outranks a run in progress.
        assertEquals(TextsAction.CHECK_IN, summary(on, running = true, door = false).action)
        val item = TextsPresenter.checklistItem(TextsView(on, canRead = true), paired = true, textsDoorOn = null)
        assertEquals(ChecklistAction.CHECK_IN, item.action)
        assertEquals("Check in now", item.actionLabel)

        val switchedOff = summary(on.copy(lastRun = TextRunState.SIGN_IN_REFUSED, lastRunResult = "switched_off"))
        assertEquals("Texts stopped: phone switched off", switchedOff.headline)
        assertEquals(TextsAction.CHECK_IN, switchedOff.action)
    }

    @Test
    fun everyBlockedStateIsVisibleWithItsQueue() {
        val waiting = on.copy(pending = 3, oldestPendingMs = 1_764_777_700_000L)
        val offline = summary(waiting.copy(lastRun = TextRunState.WAITING))
        assertEquals("Offline — 3 texts waiting", offline.headline)
        assertTrue(offline.detail.contains("2025-12-03T16:01:40.000Z"))
        assertEquals(TextsAction.SEND_NOW, offline.action)

        for ((result, headline) in listOf(
            "door_off" to "Texts are off in Diligent",
            "door_unconfirmed" to "Waiting for Diligent to confirm Texts",
            "limit_reached" to "Today's text limit reached",
            "dated_ahead" to "A text is dated ahead",
        )) {
            val held = summary(waiting.copy(lastRun = TextRunState.HELD, lastRunResult = result))
            assertEquals(headline, held.headline)
            assertEquals(StatusTone.ATTENTION, held.tone)
        }
        assertEquals(
            TextsAction.REPAIR,
            summary(waiting.copy(lastRun = TextRunState.HELD, lastRunResult = "unknown_line")).action,
        )
        val refused = summary(waiting.copy(lastRun = TextRunState.SIGN_IN_REFUSED))
        assertEquals(StatusTone.DANGER, refused.tone)
        assertEquals(TextsAction.REPAIR, refused.action)
        assertEquals(StatusTone.DANGER, summary(waiting.copy(lastRun = TextRunState.REJECTED, lastRunResult = "invalid_input")).tone)
        assertEquals("3 texts · oldest 2025-12-03T16:01:40.000Z", TextsPresenter.waitingLabel(waiting))
    }

    @Test
    fun capturingIsFreshOnlyWithNothingWaitingAndTheDoorOn() {
        val capturing = summary(on.copy(lastRun = TextRunState.CAPTURING))
        assertEquals(StatusTone.FRESH, capturing.tone)
        assertEquals("Texts are off in Diligent", summary(on.copy(lastRun = TextRunState.CAPTURING), door = false).headline)
        assertEquals(
            "1 text waiting to send",
            summary(on.copy(lastRun = TextRunState.CAPTURING, pending = 1, oldestPendingMs = 1L)).headline,
        )
        assertEquals("Sending texts", summary(on, running = true).headline)
        assertEquals("None", TextsPresenter.waitingLabel(on))
    }

    @Test
    fun sendingApprovedTextsShowsPermissionAndOutcomeWithoutAnyWords() {
        val paired = TextsView(state = on, canRead = true)
        assertEquals("Needs SMS permission to send", TextsPresenter.outboundLabel(paired))
        val allowed = paired.copy(canSend = true)
        assertEquals("Nothing to send", TextsPresenter.outboundLabel(allowed))
        assertEquals("Sent", TextsPresenter.outboundLabel(allowed.copy(outbound = OutboundState(lastResult = "sent"))))
        assertEquals("Not sent", TextsPresenter.outboundLabel(allowed.copy(outbound = OutboundState(lastResult = "not_sent"))))
        assertEquals("Send status unknown — check your phone before sending again", TextsPresenter.outboundLabel(allowed.copy(outbound = OutboundState(lastResult = "unknown"))))
        assertEquals("Expired: confirm the text again in Diligent",
            TextsPresenter.outboundLabel(allowed.copy(outbound = OutboundState(lastResult = "expired"))))
        assertEquals("Expired: confirm the text again in Diligent",
            TextsPresenter.outboundLabel(allowed.copy(outbound = OutboundState(lastResult = "idle", freshApprovalNeeded = true))))
        val saved = SavedJob("{}")
        assertEquals("Saved, waiting to claim", TextsPresenter.outboundLabel(allowed.copy(outbound = OutboundState(job = saved))))
        assertEquals("Send status unknown — check your phone before sending again", TextsPresenter.outboundLabel(allowed.copy(
            outbound = OutboundState(job = saved.copy(consumed = true)))))
    }

    @Test
    fun settledLegacyJournalDoesNotConfirmSent() {
        val folder = createTempDirectory("settled-sms-v1").toFile()
        try {
            val file = File(folder, OutboundJournal.STATE_FILE_NAME)
            file.writeText("""{"schema_version":1,"last_result":"sent","last_result_at_ms":1735000000000,"sent_total":6}""")
            val journal = OutboundJournal(folder)
            val state = journal.load()
            val label = TextsPresenter.outboundLabel(TextsView(state = on, canRead = true, canSend = true, outbound = state))
            assertFalse("A settled v1 result alone must not persist a send warning", state.sendStatusUnknown)
            assertEquals(Triple(0L, null, "Nothing to send"),
                Triple(state.sentTotal, state.lastResult, label))
            assertTrue(file.readText().contains("\"schema_version\":2"))
            assertEquals(state, OutboundJournal(folder).load())
        } finally {
            folder.deleteRecursively()
        }
    }

    @Test
    fun screensNeverHandleTextContent() {
        val ui = listOf("CaptureScreens.kt", "TextsPresenter.kt", "CaptureUiState.kt").map { name ->
            listOf(
                File("src/main/kotlin/com/diligentcommunications/phone/ui/$name"),
                File("app/src/main/kotlin/com/diligentcommunications/phone/ui/$name"),
                File("phone/app/src/main/kotlin/com/diligentcommunications/phone/ui/$name"),
            ).first { it.exists() }.readText()
        }
        for (source in ui) {
            assertFalse(source.contains("SmsRow"))
            assertFalse(Regex("""\.body\b""").containsMatchIn(source))
            assertFalse(Regex("""\.address\b""").containsMatchIn(source))
            assertFalse(source.contains("handledIds"))
        }
    }
}
