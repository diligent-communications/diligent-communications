package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.CaptureContractLimits
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.intOrNull
import com.diligentcommunications.phone.wire.stringOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Invented rows only: no real numbers or messages. */
class TextPayloadTest {
    private val line = "1122334455667788"
    private val inbox = SmsRow(41, 7, "+15550100", 1_764_777_700_000L, SmsRow.TYPE_INBOX, "Invented words")
    private val sent = SmsRow(42, 7, "+15550100", 1_764_777_701_000L, SmsRow.TYPE_SENT, "Invented reply")

    @Test
    fun providerIdIsStableAndChangesWithAnyPartOfTheText() {
        val id = TextIdentity.providerId(inbox)
        assertEquals(id, TextIdentity.providerId(inbox.copy()))
        assertTrue(Regex("""^41\.[0-9a-f]{16}$""").matches(id))
        assertTrue(Regex("""^[A-Za-z0-9_.:@+=-]{1,196}$""").matches(id))
        // A reused row number with a different text, time or party is a different text.
        assertNotEquals(id, TextIdentity.providerId(inbox.copy(body = "Other invented words")))
        assertNotEquals(id, TextIdentity.providerId(inbox.copy(dateMs = inbox.dateMs + 1)))
        assertNotEquals(id, TextIdentity.providerId(inbox.copy(address = "+15550101")))
        // Length prefixes keep parts from running together.
        val a = inbox.copy(address = "ab", body = "c")
        val b = inbox.copy(address = "a", body = "bc")
        assertNotEquals(TextIdentity.digest(a), TextIdentity.digest(b))
    }

    @Test
    fun requestMatchesTheTextAddContractAndIsTheSameEveryTime() {
        val first = TextAddRequest.from(inbox, line)
        val again = TextAddRequest.from(inbox.copy(), line)
        assertEquals(first.requestId, again.requestId)
        assertEquals(first.bodyJson, again.bodyJson)
        assertTrue(Regex("""^[A-Za-z0-9.:_-]{8,100}$""").matches(first.requestId))
        assertNotEquals(first.requestId, TextAddRequest.from(inbox, "99887766").requestId)

        val body = JsonCodec.parseObject(first.bodyJson)
        assertEquals(first.requestId, body.stringOrNull("request_id"))
        assertEquals(line, body.stringOrNull("line"))
        assertEquals("sms", body.stringOrNull("via"))
        assertEquals(TextIdentity.providerId(inbox), body.stringOrNull("provider_id"))
        assertEquals("7", body.stringOrNull("thread"))
        assertEquals("in", body.stringOrNull("direction"))
        assertEquals("+15550100", body.stringOrNull("with"))
        assertEquals("+15550100", body.stringOrNull("sender"))
        assertEquals("2025-12-03T16:01:40.000Z", body.stringOrNull("happened_at"))
        assertEquals("Invented words", body.stringOrNull("words"))
        assertEquals(0, body.intOrNull("attachments"))

        val out = JsonCodec.parseObject(TextAddRequest.from(sent, line).bodyJson)
        assertEquals("out", out.stringOrNull("direction"))
        assertNull(out.fields["sender"])
    }

    @Test
    fun draftsAndUnsettledRowsAreNeverBuilt() {
        for (type in listOf(SmsRow.TYPE_DRAFT, SmsRow.TYPE_OUTBOX, SmsRow.TYPE_FAILED, SmsRow.TYPE_QUEUED)) {
            val row = inbox.copy(type = type)
            assertFalse(row.isFinished)
            val failed = runCatching { TextAddRequest.from(row, line) }.isFailure
            assertTrue("type $type must not be sent", failed)
        }
    }

    @Test
    fun wordsAndPartyAreCleanedToWhatTheContractAccepts() {
        assertEquals("a\nb\nc\td e", TextCleaner.words("a\r\nb\rc\td\u0007e", 100))
        assertEquals("x�y", TextCleaner.words("x\uD800y", 100))
        // Cutting never leaves half a character.
        assertEquals("ab", TextCleaner.cut("ab😀", 3))
        val row = inbox.copy(address = "  +1555\n0100\u0000  ", threadId = 0, body = "w")
        val body = JsonCodec.parseObject(TextAddRequest.from(row, line).bodyJson)
        assertEquals("+1555 0100", body.stringOrNull("with"))
        assertNull(body.fields["thread"])
        val nobody = JsonCodec.parseObject(TextAddRequest.from(inbox.copy(address = null), line).bodyJson)
        assertEquals("unknown", nobody.stringOrNull("with"))
    }

    @Test
    fun longWordsAreCutToTheLimitAndTheBodyFitsTheTransportCap() {
        val long = inbox.copy(body = "é".repeat(30_000))
        val request = TextAddRequest.from(long, line)
        val words = (JsonCodec.parseObject(request.bodyJson).fields["words"] as JsonValue.Str).value
        assertEquals(TextAddRequest.MAX_WORDS, words.length)
        assertTrue(request.bodyJson.toByteArray(Charsets.UTF_8).size <= CaptureContractLimits.MAX_BODY_BYTES)

        val wide = inbox.copy(body = "😀".repeat(15_000))
        val wideRequest = TextAddRequest.from(wide, line)
        assertTrue(wideRequest.bodyJson.toByteArray(Charsets.UTF_8).size <= CaptureContractLimits.MAX_BODY_BYTES)
    }

    @Test
    fun debugOutputNeverShowsWordsOrNumbers() {
        val request = TextAddRequest.from(inbox, line)
        for (shown in listOf(inbox.toString(), request.toString(), TextCaptureState(handledIds = listOf("41.x")).toString())) {
            assertFalse(shown.contains("Invented"))
            assertFalse(shown.contains("5550100"))
            assertFalse(shown.contains("41.x"))
        }
    }

    @Test
    fun answersAreSortedIntoAdvanceStopOrRetry() {
        fun parse(result: String) = TextAddResult.parse("""{"result":"$result","description":"d"}""")
        assertEquals(TextAddResult.Acknowledged(true), parse("added"))
        assertEquals(TextAddResult.Acknowledged(false), parse("already_have"))
        assertTrue(parse("id_in_use") is TextAddResult.Declined)
        assertTrue(parse("too_old") is TextAddResult.Declined)
        for (held in listOf("door_off", "limit_reached", "dated_ahead", "unknown_line")) {
            assertTrue(held, parse(held) is TextAddResult.Held)
        }
        for (refused in listOf("not_signed_in", "switched_off", "not_allowed")) {
            assertTrue(refused, parse(refused) is TextAddResult.SignInRefused)
        }
        assertTrue(parse("invalid_input") is TextAddResult.Rejected)
        assertTrue(parse("request_id_reused") is TextAddResult.Rejected)
        assertTrue(parse("unavailable") is TextAddResult.Unknown)
        assertTrue(TextAddResult.parse("not json") is TextAddResult.Unknown)
        assertTrue(TextAddResult.parse("{}") is TextAddResult.Unknown)
    }

    @Test
    fun savedStateRoundTripsAndHoldsNoTextContent() {
        val state = TextCaptureState(
            consent = true,
            consentAtMs = 1L,
            lineId = line,
            marks = SmsMarks(5, 6, Long.MAX_VALUE),
            handledIds = listOf(TextIdentity.providerId(inbox)),
            acknowledgedTotal = 3,
            pending = 2,
            oldestPendingMs = 9,
            newestPendingMs = 10,
            lastRun = TextRunState.WAITING,
            lastRunResult = "no_answer",
        )
        val json = state.encodeJson()
        assertEquals(state, TextCaptureState.decodeJson(json))
        assertFalse(json.contains("Invented"))
        assertFalse(json.contains("5550100"))
        assertNull(TextCaptureState.decodeJson("{"))
        assertEquals(10L, state.newestKnownTextMs)
    }
}
