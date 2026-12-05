package com.diligentcommunications.phone.wire

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class CaptureContractsTest {

    @Test
    fun installOriginRequiresHttpsByDefaultAndNormalizesOrigin() {
        val ok = InstallOrigin.parse("  HTTPS://Diligent.Example.COM:443/  ").getOrThrow()
        assertEquals("https://diligent.example.com", ok.origin)
        assertEquals("https://diligent.example.com/api/capture_pair_finish", ok.operationUrl("capture_pair_finish"))

        val customPort = InstallOrigin.parse("https://diligent.example.com:8443").getOrThrow()
        assertEquals("https://diligent.example.com:8443", customPort.origin)

        assertTrue(InstallOrigin.parse("http://diligent.example.com").isFailure)
        assertTrue(InstallOrigin.parse("http://127.0.0.1:8787").isFailure)
        assertTrue(InstallOrigin.parse("https://user:pass@diligent.example.com").isFailure)
        assertTrue(InstallOrigin.parse("https://diligent.example.com/api").isFailure)
        assertTrue(InstallOrigin.parse("https://diligent.example.com?foo=bar").isFailure)
        assertTrue(InstallOrigin.parse("https://diligent.example.com#hash").isFailure)
        assertTrue(InstallOrigin.parse("").isFailure)
    }

    @Test
    fun installOriginAllowsLoopbackHttpOnlyWhenExplicitlyEnabledForSyntheticTests() {
        val loopback = InstallOrigin.parse("http://127.0.0.1:9090/", allowLoopbackHttp = true).getOrThrow()
        assertEquals("http://127.0.0.1:9090", loopback.origin)

        val localhost = InstallOrigin.parse("http://localhost:8787", allowLoopbackHttp = true).getOrThrow()
        assertEquals("http://localhost:8787", localhost.origin)

        assertTrue(InstallOrigin.parse("http://example.com", allowLoopbackHttp = true).isFailure)
    }

    @Test
    fun pairingCodeValidationChecksBoundsAndControlChars() {
        assertEquals("dlp_invented_code_123", PairingCodeValidator.validate("  dlp_invented_code_123 \n").getOrThrow())
        assertTrue(PairingCodeValidator.validate("   ").isFailure)
        assertTrue(PairingCodeValidator.validate("dlp_" + "a".repeat(200)).isFailure)
        assertTrue(PairingCodeValidator.validate("dlp_bad\u0000code").isFailure)
    }

    @Test
    fun captureReportPayloadMatchesLandedDeviceContract() {
        val emptyQueue = CaptureReportPayload(
            appVersion = "0.1.0-p1",
            queue = 0L,
            oldestUnsentAtUtc = null,
            smsPermission = false,
            callLogPermission = false,
            battery = BatterySetting.UNRESTRICTED,
            standby = StandbyBucket.ACTIVE,
            repaired = 0L,
        )
        val parsed = JsonCodec.parseObject(emptyQueue.encodeJson())
        assertFalse("Device caller must omit device field", parsed.fields.containsKey("device"))
        assertFalse("Empty queue must omit oldest_unsent_at", parsed.fields.containsKey("oldest_unsent_at"))
        assertFalse(parsed.fields.containsKey("number"))
        assertEquals("0.1.0-p1", parsed.stringOrNull("app_version"))
        assertEquals(0L, parsed.longOrNull("queue"))
        assertEquals(0L, parsed.longOrNull("repaired"))
        assertEquals(false, parsed.boolOrNull("sms_permission"))
        assertEquals(false, parsed.boolOrNull("call_log_permission"))
        assertEquals("unrestricted", parsed.stringOrNull("battery"))
        assertEquals("active", parsed.stringOrNull("standby"))

        val withQueue = CaptureReportPayload(
            appVersion = "0.1.0-p1",
            queue = 3L,
            oldestUnsentAtUtc = "2026-12-03T15:10:00.000Z",
            battery = BatterySetting.OPTIMIZED,
            standby = StandbyBucket.RESTRICTED,
            repaired = 1L,
        )
        val parsedQueue = JsonCodec.parseObject(withQueue.encodeJson())
        assertEquals(3L, parsedQueue.longOrNull("queue"))
        assertEquals("2026-12-03T15:10:00.000Z", parsedQueue.stringOrNull("oldest_unsent_at"))
        assertEquals("optimized", parsedQueue.stringOrNull("battery"))
        assertEquals("restricted", parsedQueue.stringOrNull("standby"))
    }

    @Test
    fun captureReportPayloadRejectsMismatchedQueueAndOldestUnsentAt() {
        try {
            CaptureReportPayload(appVersion = "0.1.0-p1", queue = 2L, oldestUnsentAtUtc = null)
            fail("Expected IllegalArgumentException when queue > 0 without oldestUnsentAtUtc")
        } catch (_: IllegalArgumentException) {
            // expected
        }
        try {
            CaptureReportPayload(
                appVersion = "0.1.0-p1",
                queue = 0L,
                oldestUnsentAtUtc = "2026-12-03T15:10:00.000Z",
            )
            fail("Expected IllegalArgumentException when queue == 0 with oldestUnsentAtUtc")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun wireParserHandlesNotedRefusedAndMalformedPayloads() {
        val paired = CaptureWireParser.parsePairFinishResponse(
            """{"result":"paired","description":"ok","device":"dev1","line":"line1","token":"dld_fake_tok"}""",
        ) as PairFinishResult.Paired
        assertEquals("dev1", paired.deviceId)
        assertEquals("line1", paired.lineId)
        assertEquals("dld_fake_tok", paired.token)

        val missingToken = CaptureWireParser.parsePairFinishResponse(
            """{"result":"paired","description":"ok","device":"dev1","line":"line1"}""",
        )
        assertTrue(missingToken is PairFinishResult.Unavailable)

        val noted = CaptureWireParser.parseCaptureReportResponse(
            """{"result":"noted","description":"The check-in was noted.","now":"2026-12-03T16:00:00.000Z","kept_days":365,"doors":{"texts":true,"calls":true,"contacts_in":true,"people_out":false}}""",
        ) as CaptureReportResult.Noted
        assertEquals("2026-12-03T16:00:00.000Z", noted.serverNowUtc)
        assertEquals(365, noted.keptDays)
        assertEquals(CaptureDoors(texts = true, calls = true, contactsIn = true, peopleOut = false), noted.doors)

        assertTrue(CaptureWireParser.parseCaptureReportResponse("""{"result":"switched_off","description":"off"}""") is CaptureReportResult.SwitchedOff)
        assertTrue(CaptureWireParser.parseCaptureReportResponse("""{"result":"not_signed_in","description":"no"}""") is CaptureReportResult.NotSignedIn)
        assertTrue(CaptureWireParser.parseCaptureReportResponse("not json") is CaptureReportResult.Unavailable)
        assertNull(UtcTime.parseEpochMillis("not-a-time"))
    }
}
