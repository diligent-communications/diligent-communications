package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.storage.TokenCipher
import com.diligentcommunications.phone.wire.CaptureDoors
import com.diligentcommunications.phone.wire.InstallOrigin
import com.diligentcommunications.phone.wire.JsonCodec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files
import java.time.Instant
import java.util.Base64

/** Invented documents and a fake radio only: nothing here sends or reads a real text. */
class OutboundEngineTest {

    private class PlainCipher : TokenCipher {
        override fun seal(plaintext: ByteArray): ByteArray = plaintext
        override fun unseal(sealed: ByteArray): ByteArray = sealed
    }

    private class FakeTransport : OutboundTransport {
        val calls = mutableListOf<String>()
        val pending = mutableListOf<PendingJob>()
        var pendingAnswer: OutboundAnswer<List<PendingJob>>? = null
        var job: OutboundJob? = null
        var reserveAnswer: OutboundAnswer<Unit> = OutboundAnswer.Ok(Unit)
        var acknowledgeAnswer: OutboundAnswer<String> = OutboundAnswer.Ok("{}")
        var claimAnswer: OutboundAnswer<String> = OutboundAnswer.Ok("{}")
        var handoffAnswer: OutboundAnswer<String> = OutboundAnswer.Ok("{}")
        val settleAnswers = ArrayDeque<OutboundAnswer<String>>()
        var dispositionAnswer: OutboundAnswer<String> = OutboundAnswer.Ok("retire")
        val settled = mutableListOf<List<ReceiptPart>?>()

        override suspend fun pending(origin: InstallOrigin, token: String): OutboundAnswer<List<PendingJob>> {
            calls += "pending"
            return pendingAnswer ?: OutboundAnswer.Ok(pending.toList())
        }

        override suspend fun reserve(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<Unit> {
            calls += "reserve"
            return reserveAnswer
        }

        override suspend fun read(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<OutboundJob> {
            calls += "read"
            return job?.let { OutboundAnswer.Ok(it) } ?: OutboundAnswer.Unknown
        }

        override suspend fun acknowledge(origin: InstallOrigin, token: String, job: OutboundJob): OutboundAnswer<String> {
            calls += "ack"
            if (acknowledgeAnswer is OutboundAnswer.Ok) pending.removeAll { it.intent == job.intent }
            return acknowledgeAnswer
        }

        override suspend fun claim(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String> {
            calls += "claim"
            return claimAnswer
        }

        override suspend fun handoff(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String> {
            calls += "handoff"
            return handoffAnswer
        }

        override suspend fun settle(origin: InstallOrigin, token: String, intent: String, attempt: String, phone: String,
            line: String, parts: List<ReceiptPart>?): OutboundAnswer<String> {
            calls += "settle"
            settled += parts
            return if (settleAnswers.isEmpty()) OutboundAnswer.Ok("{}") else settleAnswers.removeFirst()
        }

        override suspend fun disposition(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String> {
            calls += "disposition"
            return dispositionAnswer
        }
    }

    private class FakeRadio(var outcome: RadioOutcome) : OutboundRadio {
        var sends = 0
        var fail = false
        var canSend = true
        override fun canSendText(): Boolean = canSend
        override fun canSendFiles(): Boolean = true
        override fun fileSupportReason(): String? = null
        override fun send(job: OutboundJob): RadioOutcome {
            sends++
            if (fail) throw IllegalStateException("The process stopped after the handoff.")
            return outcome
        }
    }

    private class Fixture {
        val directory = Files.createTempDirectory("outbound-test").toFile()
        val store = AppPrivateStore(directory, PlainCipher())
        val journal = OutboundJournal(directory)
        val transport = FakeTransport()
        val radio = FakeRadio(RadioOutcome.Reported(listOf(
            ReceiptPart(0, "sent", false), ReceiptPart(1, "sent", false), ReceiptPart(2, "sent", false))))
        var now: Long = Instant.parse("2026-12-23T10:02:00Z").toEpochMilli()

        init {
            store.savePairing(PersistedCaptureState(
                installOrigin = "https://comms.example", deviceId = "phone664", lineId = "line664",
                pairedAtEpochMs = 1, doors = CaptureDoors(texts = true, calls = false, contactsIn = false),
            ), "token664")
        }

        fun engine() = OutboundEngine(store, journal, transport, radio, clock = { now }, ioDispatcher = Dispatchers.Unconfined)

        fun queue() {
            transport.pending += PendingJob("intent664", "attempt664", "2026-12-23T10:00:00.000Z")
            transport.job = job()
        }
    }

    companion object {
        private fun file(name: String, words: String): String {
            val bytes = "%PDF-1.4\n% $words\n1 0 obj\n<<>>\nendobj\n%%EOF\n".toByteArray(Charsets.US_ASCII)
            val data = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
            return """{"name":"$name","mime":"application/pdf","size":${bytes.size},"digest":"${sha256Hex(bytes)}","data":"$data"}"""
        }

        fun job(line: String = "line664", digest: String? = null): OutboundJob {
            val north = file("north.pdf", "north").let { if (digest == null) it else it.replace(Regex("\"digest\":\"[0-9a-f]{64}\""), "\"digest\":\"$digest\"") }
            val json = """{"intent":"intent664","line":"$line","phone":"phone664","sender_binding":"binding664","accepted_at":"2026-12-23T10:00:00.000Z","attempt":"attempt664","retry_of":null,"claimed_at":"2026-12-23T10:01:00.000Z","expires_at":"2026-12-23T10:15:00.000Z","to":"+13605550131","parts":["The plans are attached.",$north]}"""
            return OutboundJob.parse(JsonCodec.parseObject(json))!!
        }
    }

    @Test
    fun `one approved job is saved, acknowledged, claimed, sent once and settled`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        fixture.engine().sync()
        assertEquals(listOf("pending", "reserve", "read", "ack", "claim", "handoff", "settle"),
            fixture.transport.calls.take(7))
        assertEquals(1, fixture.radio.sends)
        val state = fixture.journal.load()
        assertNull(state.job)
        assertNull(state.receipt)
        assertEquals(1L, state.sentTotal)
        assertEquals(0, fixture.journal.fileNames("attempt664").size)
    }

    @Test
    fun `a restart after the handoff never hands off or sends again`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        fixture.radio.fail = true
        fixture.engine().sync()
        assertEquals(1, fixture.transport.calls.count { it == "handoff" })
        assertEquals(0, fixture.transport.calls.count { it == "settle" })
        assertNotNull(fixture.journal.load().job)

        fixture.engine().sync()
        assertEquals(1, fixture.transport.calls.count { it == "handoff" })
        assertEquals(1, fixture.radio.sends)
        assertEquals(1, fixture.transport.calls.count { it == "settle" })
        assertEquals(listOf<List<ReceiptPart>?>(null), fixture.transport.settled)
        assertNull(fixture.journal.load().job)
    }

    @Test
    fun `a lost handoff answer settles the attempt as indeterminate without a second handoff`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        fixture.transport.handoffAnswer = OutboundAnswer.Unknown
        fixture.engine().sync()
        assertEquals(1, fixture.transport.calls.count { it == "handoff" })
        assertEquals(0, fixture.radio.sends)
        assertEquals(listOf<List<ReceiptPart>?>(null), fixture.transport.settled)
        assertNull(fixture.journal.load().job)
    }

    @Test
    fun `a saved receipt is offered again with the same evidence after a lost settle answer`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        fixture.transport.settleAnswers.addLast(OutboundAnswer.Unknown)
        fixture.engine().sync()
        assertNotNull(fixture.journal.load().receipt)
        fixture.engine().sync()
        assertNull(fixture.journal.load().receipt)
        assertEquals(2, fixture.transport.calls.count { it == "settle" })
        assertEquals(fixture.transport.settled[0], fixture.transport.settled[1])
    }

    @Test
    fun `an unclaimed approval is discarded after the window and needs a fresh confirmation`() = runBlocking {
        val fixture = Fixture()
        fixture.journal.modify { it.copy(job = SavedJob(JsonCodec.encode(job().encode()), OutboundStage.SAVED)) }
        fixture.now = Instant.parse("2026-12-23T10:20:00Z").toEpochMilli()
        fixture.engine().sync()
        val state = fixture.journal.load()
        assertNull(state.job)
        assertTrue(state.freshApprovalNeeded)
        assertEquals(1L, state.discardedTotal)
        assertEquals(0, fixture.transport.calls.count { it == "ack" })
    }

    @Test
    fun `a claimed approval is never discarded after the window`() = runBlocking {
        val fixture = Fixture()
        fixture.journal.modify {
            it.copy(job = SavedJob(JsonCodec.encode(job().encode()), OutboundStage.CLAIMED).copy(handoffSaved = true))
        }
        fixture.now = Instant.parse("2026-12-23T10:20:00Z").toEpochMilli()
        fixture.engine().sync()
        assertEquals(1, fixture.transport.calls.count { it == "settle" })
        assertEquals(0, fixture.transport.calls.count { it == "disposition" })
        assertEquals(listOf<List<ReceiptPart>?>(null), fixture.transport.settled)
        assertNull(fixture.journal.load().job)
    }

    @Test
    fun `a job for another line is never acknowledged`() = runBlocking {
        val fixture = Fixture()
        fixture.transport.pending += PendingJob("intent664", "attempt664", "2026-12-23T10:00:00.000Z")
        fixture.transport.job = job(line = "otherline")
        fixture.engine().sync()
        assertEquals(0, fixture.transport.calls.count { it == "ack" })
        assertEquals("wrong_line", fixture.journal.load().lastResult)
    }

    @Test
    fun `a file whose bytes do not match its digest is never acknowledged`() = runBlocking {
        val fixture = Fixture()
        fixture.transport.pending += PendingJob("intent664", "attempt664", "2026-12-23T10:00:00.000Z")
        fixture.transport.job = job(digest = "0".repeat(64))
        fixture.engine().sync()
        assertEquals(0, fixture.transport.calls.count { it == "ack" })
        assertEquals("bad_file", fixture.journal.load().lastResult)
        assertEquals(0, fixture.journal.fileNames("attempt664").size)
    }

    @Test
    fun `pending unavailable and refusal outcomes are typed and claim nothing`() = runBlocking {
        for (result in listOf("unavailable", "refused")) {
            val fixture = Fixture()
            fixture.transport.pendingAnswer = OutboundAnswer.Refused(result, "The install answered $result.")
            fixture.engine().sync()
            assertEquals(listOf("pending"), fixture.transport.calls)
            assertEquals(result, fixture.journal.load().lastResult)
            assertNull(fixture.journal.load().job)
            assertEquals(0, fixture.radio.sends)
        }
    }

    @Test
    fun `a kept handoff replay refused by the install settles unknown without a radio call`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        fixture.transport.handoffAnswer = OutboundAnswer.Refused(
            "refused", "The one carrier handoff was already recorded. This reply is its kept receipt, not a new handoff.",
        )
        fixture.engine().sync()
        assertEquals(1, fixture.transport.calls.count { it == "handoff" })
        assertEquals(0, fixture.radio.sends)
        assertEquals(listOf<List<ReceiptPart>?>(null), fixture.transport.settled)
        assertNull(fixture.journal.load().job)
        assertEquals("unknown", fixture.journal.load().lastResult)
    }

    @Test
    fun `missing radio permission claims nothing and the same job recovers when permission returns`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        fixture.radio.canSend = false
        fixture.engine().sync()
        assertEquals(emptyList<String>(), fixture.transport.calls)
        assertEquals(0, fixture.radio.sends)
        assertEquals("permission", fixture.journal.load().lastResult)
        assertNull(fixture.journal.load().job)

        fixture.radio.canSend = true
        fixture.engine().sync()
        assertEquals(listOf("pending", "reserve", "read", "ack", "claim", "handoff", "settle"),
            fixture.transport.calls.take(7))
        assertEquals(1, fixture.radio.sends)
    }

    @Test
    fun `an adopted but unclaimed job crosses expiry without submitting and asks for fresh approval`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        fixture.transport.claimAnswer = OutboundAnswer.Refused("refused", "Not claimable yet.")
        fixture.engine().sync()
        assertEquals(OutboundStage.ADOPTED, fixture.journal.load().job?.stage)
        assertEquals(0, fixture.radio.sends)

        fixture.now = Instant.parse("2026-12-23T10:16:00Z").toEpochMilli()
        fixture.transport.dispositionAnswer = OutboundAnswer.Ok("retire")
        fixture.engine().sync()
        assertEquals(0, fixture.transport.calls.count { it == "handoff" })
        assertEquals(0, fixture.radio.sends)
        assertNull(fixture.journal.load().job)
        assertEquals("expired", fixture.journal.load().lastResult)
        assertEquals(true, fixture.journal.load().freshApprovalNeeded)
    }

    @Test
    fun `the carrier evidence for each part is what the install is offered`() = runBlocking {
        val fixture = Fixture()
        fixture.queue()
        val parts = listOf(ReceiptPart(0, "sent", false), ReceiptPart(1, "not_sent", false))
        fixture.radio.outcome = RadioOutcome.Reported(parts)
        fixture.engine().sync()
        assertEquals(listOf<List<ReceiptPart>?>(parts), fixture.transport.settled)
    }
}
