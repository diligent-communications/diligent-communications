package com.diligentcommunications.phone.texts

import android.app.Activity
import android.telephony.SmsManager
import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.storage.TokenCipher
import com.diligentcommunications.phone.ui.TextsPresenter
import com.diligentcommunications.phone.ui.TextsView
import com.diligentcommunications.phone.wire.CaptureDoors
import com.diligentcommunications.phone.wire.InstallOrigin
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files
import java.io.File

class OutboundEngineTest {
    private class PlainCipher : TokenCipher {
        override fun seal(plaintext: ByteArray) = plaintext
        override fun unseal(sealed: ByteArray) = sealed
    }

    private class Server : OutboundTransport {
        var state = "queued"
        var loseClaim = false
        var loseSettlement = false
        var job = exampleJob()
        var nextJob: OutboundJob? = null
        var claims = 0
        val receipts = mutableListOf<OutboundEvidence>()

        override suspend fun pending(origin: InstallOrigin, token: String) =
            OutboundAnswer.Ok(if (state == "queued") listOf(PendingJob(job.intent, job.attempt)) else emptyList())

        override suspend fun read(origin: InstallOrigin, token: String, intent: String, attempt: String) = OutboundAnswer.Ok(job)

        override suspend fun claim(origin: InstallOrigin, token: String, job: OutboundJob, count: Int): OutboundAnswer<Unit> {
            assertEquals(this.job.digest(), job.digest())
            assertEquals(2, count)
            claims++
            if (state != "queued") return OutboundAnswer.Refused("already_claimed", "")
            state = "claimed"
            return if (loseClaim) OutboundAnswer.Unknown else OutboundAnswer.Ok(Unit)
        }

        override suspend fun settle(origin: InstallOrigin, token: String, evidence: OutboundEvidence): OutboundAnswer<String> {
            receipts += evidence
            state = when {
                evidence.notSubmitted -> "not_sent"
                evidence.parts?.all { it.send == "sent" } == true -> "sent"
                evidence.parts?.all { it.send == "not_sent" } == true -> "not_sent"
                else -> "unknown"
            }
            val settled = state
            nextJob?.let {
                job = it
                nextJob = null
                state = "queued"
            }
            return if (loseSettlement) OutboundAnswer.Unknown else OutboundAnswer.Ok(settled)
        }

        override suspend fun disposition(origin: InstallOrigin, token: String, intent: String, attempt: String) = OutboundAnswer.Ok(state)
    }

    private class Fixture : AutoCloseable {
        val directory = Files.createTempDirectory("outbound-test").toFile()
        val store = AppPrivateStore(directory, PlainCipher())
        val journal = OutboundJournal(directory)
        val server = Server()
        var now = Long.MAX_VALUE
        var sends = 0
        var crash = false
        var outcome: RadioOutcome = RadioOutcome.Reported(listOf(ReceiptPart(0, "sent", false), ReceiptPart(1, "sent", false)))
        var nextOutcome: RadioOutcome? = null
        val radio = object : OutboundRadio {
            override fun canSendText() = true
            override fun prepare(job: OutboundJob) = OutboundSubmission(2) {
                assertEquals(true, journal.load().job?.consumed)
                sends++
                if (crash) throw IllegalStateException("Radio boundary")
                outcome.also {
                    nextOutcome?.let { outcome = it }
                    nextOutcome = null
                }
            }
        }

        init {
            store.savePairing(PersistedCaptureState(
                installOrigin = "https://comms.example", deviceId = "phone664", lineId = "line664", pairedAtEpochMs = 1,
                doors = CaptureDoors(texts = true, calls = false, contactsIn = false)), "token664")
        }

        fun engine() = OutboundEngine(store, journal, server, radio, clock = { now }, ioDispatcher = Dispatchers.Unconfined)
        override fun close() { directory.deleteRecursively() }
    }

    @Test fun phoneClockDoesNotVetoTheHostGrant() = runBlocking {
        for (time in listOf(Long.MIN_VALUE, Long.MAX_VALUE)) {
            Fixture().use { f ->
                f.now = time
                val done = f.engine().sync()
                assertEquals(1, f.sends)
                assertEquals(1L, done.sentTotal)
                assertEquals("sent", done.lastResult)
            }
        }
    }

    @Test fun lostGrantUsesDispositionWithoutSending() = runBlocking {
        Fixture().use { f ->
            f.server.loseClaim = true
            assertEquals("unknown", f.engine().sync().lastResult)
            assertEquals(0, f.sends)
            assertNull(f.server.receipts.single().parts)
            assertEquals(1, f.server.claims)
        }
    }

    @Test fun restartWithConsumedGrantNeverSends() = runBlocking {
        Fixture().use { f ->
            f.server.state = "claimed"
            f.journal.modify { it.copy(job = SavedJob(JsonCodec.encode(exampleJob().encode()), consumed = true)) }
            assertEquals("unknown", f.engine().sync().lastResult)
            assertEquals(0, f.sends)
            assertEquals(0, f.server.claims)
        }
    }

    @Test fun modemBoundaryFailureAndMixedPartsAreUnknown() = runBlocking {
        Fixture().use { f ->
            f.crash = true
            assertEquals("unknown", f.engine().sync().lastResult)
            assertEquals(1, f.sends)
        }
        Fixture().use { f ->
            f.outcome = RadioOutcome.Reported(listOf(ReceiptPart(0, "sent", false), ReceiptPart(1, "not_sent", false)))
            val done = f.engine().sync()
            assertEquals("unknown", done.lastResult)
            assertEquals(0L, done.sentTotal)
        }
    }

    @Test fun androidCallbacksDistinguishDefiniteRefusalsFromUncertainty() {
        assertEquals("sent", outboundPartResult(Activity.RESULT_OK))
        for (code in listOf(
            SmsManager.RESULT_ERROR_NO_SERVICE, SmsManager.RESULT_ERROR_NULL_PDU, SmsManager.RESULT_ERROR_RADIO_OFF,
            SmsManager.RESULT_ERROR_SHORT_CODE_NOT_ALLOWED, SmsManager.RESULT_ERROR_SHORT_CODE_NEVER_ALLOWED,
            SmsManager.RESULT_ERROR_LIMIT_EXCEEDED,
        )) {
            assertEquals("Callback code $code", "not_sent", outboundPartResult(code))
        }
        for (code in listOf(Activity.RESULT_CANCELED, SmsManager.RESULT_ERROR_GENERIC_FAILURE, Int.MAX_VALUE)) {
            assertEquals("Callback code $code", "unknown", outboundPartResult(code))
        }
    }

    @Test fun mixedAndroidRefusalAndUncertainCallbackStaysUnknown() = runBlocking {
        Fixture().use { f ->
            val codes = listOf(SmsManager.RESULT_ERROR_NO_SERVICE, SmsManager.RESULT_ERROR_GENERIC_FAILURE)
            f.outcome = RadioOutcome.Reported(codes.mapIndexed { index, code ->
                ReceiptPart(index, outboundPartResult(code), false)
            })
            val state = f.engine().sync()
            assertEquals("unknown", state.lastResult)
            assertEquals(0L, state.sentTotal)
            assertEquals(listOf("not_sent", "unknown"), f.server.receipts.single().parts!!.map { it.send })
            f.engine().sync()
            assertEquals(1, f.sends)
        }
    }

    @Test fun lostSettlementRetriesOnlyTheSameEvidence() = runBlocking {
        Fixture().use { f ->
            f.server.loseSettlement = true
            assertNotNull(f.engine().sync().receipt)
            f.server.loseSettlement = false
            assertEquals("sent", f.engine().sync().lastResult)
            assertEquals(1, f.sends)
            assertEquals(2, f.server.receipts.size)
            assertEquals(f.server.receipts.first(), f.server.receipts.last())
        }
    }

    @Test fun anotherJobDoesNotHideUnknownSendStatus() = runBlocking {
        Fixture().use { f ->
            f.server.nextJob = exampleJob().copy(intent = "secondintent", attempt = "secondattempt")
            f.nextOutcome = f.outcome
            f.outcome = RadioOutcome.Unknown
            val engine = f.engine()
            val state = engine.sync()
            assertEquals("sent", state.lastResult)
            assertEquals(2, f.sends)
            val file = File(f.directory, OutboundJournal.STATE_FILE_NAME)
            assertEquals(JsonValue.Bool(true), JsonCodec.parseObject(file.readText()).fields["send_status_unknown"])
        }
    }

    @Test fun firstConfirmedV2SendAfterSettledV1JournalRemainsSentAfterReload() = runBlocking {
        Fixture().use { f ->
            val file = File(f.directory, OutboundJournal.STATE_FILE_NAME)
            file.writeText("""{"schema_version":1,"last_result":"sent","sent_total":6}""")

            val state = f.engine().sync()
            val reloaded = OutboundJournal(f.directory).load()
            assertEquals(1, f.sends)
            assertEquals(1L, state.sentTotal)
            assertEquals(state, reloaded)
            assertEquals("Sent", TextsPresenter.outboundLabel(TextsView(canSend = true, outbound = reloaded)))
            assertFalse(reloaded.sendStatusUnknown)
        }
    }

    @Test fun upgradePreservesPossibleRadioEntryAndLegacyReceiptWarnings() = runBlocking {
        val handoff = JsonCodec.obj(
            "job_json" to JsonValue.Str("""{"text":"Synthetic legacy words"}"""),
            "stage" to JsonValue.Str("claimed"),
            "handoff_saved" to JsonValue.Bool(true),
        )
        val receipt = SavedReceipt("legacyIntent", "legacyAttempt", "{}")
        for ((legacyJob, legacyReceipt) in listOf(handoff to null, handoff to receipt, null to receipt)) {
            Fixture().use { f ->
                val file = File(f.directory, OutboundJournal.STATE_FILE_NAME)
                file.writeText(JsonCodec.encode(JsonCodec.obj(
                    "schema_version" to JsonValue.Num("1"),
                    "job" to legacyJob,
                    "receipt" to legacyReceipt?.encode(),
                )))
                f.server.state = "sent"
                val state = f.engine().sync()
                assertNull(state.job)
                assertEquals("unknown", state.lastResult)
                assertFalse(state.freshApprovalNeeded)
                val reloaded = OutboundJournal(f.directory).load()
                assertEquals(legacyReceipt, reloaded.legacyReceipt)
                assertTrue(reloaded.sendStatusUnknown)
                assertEquals("Send status unknown — check your phone before sending again",
                    TextsPresenter.outboundLabel(TextsView(canSend = true, outbound = reloaded)))
                assertFalse(file.readText().contains("Synthetic legacy words"))
                assertEquals(0, f.sends)
                assertEquals(0, f.server.claims)
            }
        }
    }
}
