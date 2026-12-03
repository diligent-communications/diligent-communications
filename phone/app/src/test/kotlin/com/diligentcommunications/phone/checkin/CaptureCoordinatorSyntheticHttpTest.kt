package com.diligentcommunications.phone.checkin

import com.diligentcommunications.phone.health.DeviceHealthReader
import com.diligentcommunications.phone.health.DeviceHealthSnapshot
import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.LoadedPairing
import com.diligentcommunications.phone.storage.RefusalKind
import com.diligentcommunications.phone.storage.SecretKeyTokenCipher
import com.diligentcommunications.phone.ui.CapturePresenter
import com.diligentcommunications.phone.ui.StatusTone
import com.diligentcommunications.phone.wire.BatterySetting
import com.diligentcommunications.phone.wire.CaptureContractLimits
import com.diligentcommunications.phone.wire.CaptureDoors
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.OkHttpCaptureTransport
import com.diligentcommunications.phone.wire.PairFinishResult
import com.diligentcommunications.phone.wire.StandbyBucket
import com.diligentcommunications.phone.wire.UtcTime
import com.diligentcommunications.phone.wire.boolOrNull
import com.diligentcommunications.phone.wire.longOrNull
import com.diligentcommunications.phone.wire.stringOrNull
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.KeyGenerator

/**
 * End-to-end synthetic local loopback HTTP verification exercising the real OkHttpCaptureTransport,
 * real AES-256-GCM AppPrivateStore, and CaptureCoordinator against an in-process synthetic Diligent
 * HTTP/1.1 server matching modules/access/src/capture.ts and modules/sources/src/capture-health.ts.
 */
class CaptureCoordinatorSyntheticHttpTest {

    private class RecordingAlertSink : CaptureAlertSink {
        val refusals = CopyOnWriteArrayList<Pair<RefusalKind, String>>()
        val clearCount = AtomicInteger(0)

        override fun notifyRefusal(kind: RefusalKind, detail: String) {
            refusals.add(kind to detail)
        }

        override fun clearRefusal() {
            clearCount.incrementAndGet()
        }
    }

    private class RecordingScheduler : CheckInScheduleControl {
        val scheduleCalls = AtomicInteger(0)
        val cancelCalls = AtomicInteger(0)
        override fun ensureScheduled() { scheduleCalls.incrementAndGet() }
        override fun cancelScheduled() { cancelCalls.incrementAndGet() }
    }

    private data class ParsedHttpRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: String,
    )

    private class SyntheticDiligentServer : AutoCloseable {
        private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val executor = Executors.newCachedThreadPool()

        @Volatile private var running = true

        val origin: String get() = "http://127.0.0.1:${socket.localPort}"
        val redirectTrapHits = AtomicInteger(0)
        val receivedReportBodies = CopyOnWriteArrayList<String>()
        val receivedPairAuthHeaders = CopyOnWriteArrayList<String?>()

        @Volatile var activeCode: String? = "dlp_invented_pair_code_0001"
        @Volatile var activeToken: String? = null
        @Volatile var deviceId: String = "a1b2c3d4e5f60708"
        @Volatile var lineId: String = "1122334455667788"
        @Volatile var deviceOn: Boolean = true
        @Volatile var serverNowEpochMs: Long = 1_764_777_600_000L
        @Volatile var reportMode: String = "normal" // normal | unavailable | http503 | redirect
        @Volatile var pairMode: String = "normal" // normal | redirect | drop
        val pairRequestCount = AtomicInteger(0)
        @Volatile var pairBlockLatch: CountDownLatch? = null
        @Volatile var pairArrivedLatch: CountDownLatch? = null
        @Volatile var reportBlockLatch: CountDownLatch? = null
        @Volatile var reportArrivedLatch: CountDownLatch? = null
        @Volatile var doors: CaptureDoors = CaptureDoors(texts = true, calls = true, contactsIn = true, peopleOut = false)

        init {
            executor.submit { acceptLoop() }
        }

        private fun acceptLoop() {
            while (running) {
                val client = try {
                    socket.accept()
                } catch (_: SocketException) {
                    break
                } catch (_: Exception) {
                    if (!running) break else continue
                }
                executor.submit { handleClient(client) }
            }
        }

        private fun handleClient(client: Socket) {
            client.use { conn ->
                conn.soTimeout = 5_000
                val req = readRequest(conn) ?: return
                when (req.path) {
                    "/api/capture_pair_finish" -> handlePairFinish(conn, req)
                    "/api/capture_report" -> handleCaptureReport(conn, req)
                    "/redirect-trap" -> {
                        redirectTrapHits.incrementAndGet()
                        writeResponse(conn, 200, "OK", emptyMap(), """{"result":"unavailable","description":"trap"}""")
                    }
                    else -> writeResponse(conn, 404, "Not Found", emptyMap(), "Not found.")
                }
            }
        }

        private fun readRequest(conn: Socket): ParsedHttpRequest? {
            val input = BufferedInputStream(conn.getInputStream())
            val headerBytes = ByteArrayOutputStream()
            var state = 0
            while (true) {
                val b = input.read()
                if (b == -1) return null
                headerBytes.write(b)
                state = when {
                    state == 0 && b == '\r'.code -> 1
                    state == 1 && b == '\n'.code -> 2
                    state == 2 && b == '\r'.code -> 3
                    state == 3 && b == '\n'.code -> 4
                    b == '\r'.code -> 1
                    else -> 0
                }
                if (state == 4) break
            }
            val headerText = headerBytes.toString(Charsets.ISO_8859_1.name())
            val lines = headerText.split("\r\n").filter { it.isNotEmpty() }
            if (lines.isEmpty()) return null
            val parts = lines[0].split(" ")
            if (parts.size < 2) return null
            val headers = LinkedHashMap<String, String>()
            for (i in 1 until lines.size) {
                val idx = lines[i].indexOf(':')
                if (idx > 0) {
                    headers[lines[i].substring(0, idx).trim().lowercase()] = lines[i].substring(idx + 1).trim()
                }
            }
            val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
            val bodyBuf = ByteArray(contentLength)
            var read = 0
            while (read < contentLength) {
                val n = input.read(bodyBuf, read, contentLength - read)
                if (n <= 0) break
                read += n
            }
            return ParsedHttpRequest(
                method = parts[0],
                path = parts[1],
                headers = headers,
                body = String(bodyBuf, 0, read, Charsets.UTF_8),
            )
        }

        private fun handlePairFinish(conn: Socket, req: ParsedHttpRequest) {
            pairRequestCount.incrementAndGet()
            pairArrivedLatch?.countDown()
            pairBlockLatch?.await(5, TimeUnit.SECONDS)

            receivedPairAuthHeaders.add(req.headers["authorization"])
            if (pairMode == "redirect") {
                writeResponse(conn, 302, "Found", mapOf("Location" to "$origin/redirect-trap"), "")
                return
            }
            if (pairMode == "drop") {
                // The connection ends with no answer and nothing landed: a lost result.
                return
            }
            val parsed = JsonCodec.parseObject(req.body)
            val code = parsed.stringOrNull("code")
            if (code != null && code == activeCode && deviceOn) {
                activeCode = null
                val issued = "dld_invented_device_token_${System.nanoTime()}"
                activeToken = issued
                writeResponse(
                    conn,
                    200,
                    "OK",
                    emptyMap(),
                    """{"result":"paired","description":"The pairing code was right.","device":"$deviceId","line":"$lineId","token":"$issued"}""",
                )
            } else {
                writeResponse(
                    conn,
                    200,
                    "OK",
                    emptyMap(),
                    """{"result":"refused","description":"That is not a pairing code of this install that can still be used."}""",
                )
            }
        }

        private fun handleCaptureReport(conn: Socket, req: ParsedHttpRequest) {
            reportArrivedLatch?.countDown()
            reportBlockLatch?.await(5, TimeUnit.SECONDS)

            if (reportMode == "redirect") {
                writeResponse(conn, 302, "Found", mapOf("Location" to "$origin/redirect-trap"), "")
                return
            }
            if (reportMode == "http503") {
                writeResponse(conn, 503, "Service Unavailable", emptyMap(), "")
                return
            }
            if (reportMode == "unavailable") {
                writeResponse(conn, 200, "OK", emptyMap(), """{"result":"unavailable","description":"Try again later."}""")
                return
            }

            val auth = req.headers["authorization"]
            receivedReportBodies.add(req.body)

            val expectedAuth = activeToken?.let { "Bearer $it" }
            if (expectedAuth == null || auth != expectedAuth) {
                writeResponse(conn, 200, "OK", emptyMap(), """{"result":"not_signed_in","description":"Sign in first."}""")
                return
            }
            if (!deviceOn) {
                writeResponse(conn, 200, "OK", emptyMap(), """{"result":"switched_off","description":"This capture device is switched off."}""")
                return
            }
            val parsed = JsonCodec.parseObject(req.body)
            if (parsed.fields.containsKey("device")) {
                writeResponse(conn, 200, "OK", emptyMap(), """{"result":"invalid_input","description":"Only the person supplies a device ID."}""")
                return
            }
            val nowIso = UtcTime.format(serverNowEpochMs)
            val doorsJson = JsonCodec.encode(doors.toJson())
            writeResponse(
                conn,
                200,
                "OK",
                emptyMap(),
                """{"result":"noted","description":"The check-in was noted.","now":"$nowIso","kept_days":365,"doors":$doorsJson}""",
            )
        }

        private fun writeResponse(
            conn: Socket,
            status: Int,
            reason: String,
            extraHeaders: Map<String, String>,
            body: String,
        ) {
            val bodyBytes = body.toByteArray(Charsets.UTF_8)
            val header = buildString {
                append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
                append("Content-Type: application/json; charset=utf-8\r\n")
                append("Content-Length: ").append(bodyBytes.size).append("\r\n")
                append("Connection: close\r\n")
                for ((k, v) in extraHeaders) {
                    append(k).append(": ").append(v).append("\r\n")
                }
                append("\r\n")
            }.toByteArray(Charsets.ISO_8859_1)
            try {
                val out = conn.getOutputStream()
                out.write(header)
                if (bodyBytes.isNotEmpty()) out.write(bodyBytes)
                out.flush()
            } catch (_: Exception) {
                // Client cancelled or closed socket.
            }
        }

        override fun close() {
            running = false
            try { socket.close() } catch (_: Exception) {}
            executor.shutdownNow()
        }
    }

    private fun newFixture(
        dir: File,
        key: javax.crypto.SecretKey,
        clockMs: AtomicLong,
        health: () -> DeviceHealthSnapshot = {
            DeviceHealthSnapshot(
                appVersion = "0.1.0-p1",
                smsPermission = false,
                callLogPermission = false,
                notificationsAllowed = true,
                battery = BatterySetting.UNRESTRICTED,
                standby = StandbyBucket.ACTIVE,
            )
        },
        alerts: RecordingAlertSink = RecordingAlertSink(),
        scheduler: RecordingScheduler = RecordingScheduler(),
    ): CaptureCoordinator {
        val store = AppPrivateStore(dir, SecretKeyTokenCipher(key))
        return CaptureCoordinator(
            store = store,
            transport = OkHttpCaptureTransport(),
            healthReader = object : DeviceHealthReader {
                override fun read(): DeviceHealthSnapshot = health()
            },
            alertSink = alerts,
            scheduler = scheduler,
            clock = { clockMs.get() },
            allowLoopbackHttp = true,
        )
    }

    @Test
    fun pairingCheckInRefusalRecoveryStaleAndAppRestartEndToEnd() = runBlocking {
        val dir = Files.createTempDirectory("diligent-phone-e2e").toFile()
        val aesKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val clockMs = AtomicLong(1_764_777_600_000L)
        val alerts = RecordingAlertSink()
        val scheduler = RecordingScheduler()

        SyntheticDiligentServer().use { server ->
            try {
                val coordinator = newFixture(dir, aesKey, clockMs, alerts = alerts, scheduler = scheduler)

                // 1. Refused pairing with wrong invented code leaves state unpaired.
                val wrongPair = coordinator.pair(server.origin, "dlp_wrong_invented_code")
                assertTrue(wrongPair is PairFinishResult.Refused)
                assertEquals(PairingStatus.Unpaired, coordinator.snapshot.value.pairing)
                assertEquals(null, server.receivedPairAuthHeaders.first())

                // 2. Successful pairing seals token, arms scheduler, and runs immediate check-in.
                val pairCode = server.activeCode!!
                val okPair = coordinator.pair(server.origin, pairCode)
                assertTrue(okPair is PairFinishResult.Paired)
                val paired = coordinator.snapshot.value.pairing as PairingStatus.Paired
                assertEquals(server.deviceId, paired.state.deviceId)
                assertEquals(server.lineId, paired.state.lineId)
                assertEquals("noted", paired.state.lastAttemptResult)
                assertEquals(365, paired.state.keptDays)
                assertEquals(server.doors, paired.state.doors)
                assertEquals(1, scheduler.scheduleCalls.get())
                assertEquals(0, alerts.refusals.size)

                // Verify sent capture_report JSON matches landed contract exactly.
                val sentReport = JsonCodec.parseObject(server.receivedReportBodies.last())
                assertFalse(sentReport.fields.containsKey("device"))
                assertEquals("0.1.0-p1", sentReport.stringOrNull("app_version"))
                assertEquals(0L, sentReport.longOrNull("queue"))
                assertEquals(false, sentReport.boolOrNull("sms_permission"))
                assertEquals(false, sentReport.boolOrNull("call_log_permission"))
                assertEquals("unrestricted", sentReport.stringOrNull("battery"))
                assertEquals("active", sentReport.stringOrNull("standby"))
                assertEquals(StatusTone.FRESH, CapturePresenter.summarizeStatus(coordinator.snapshot.value).tone)

                // 3. Switched-off refusal fires immediate notification ONCE (deduped) and retains token.
                server.deviceOn = false
                clockMs.addAndGet(60_000L)
                assertEquals(CheckInRunOutcome.REFUSED, coordinator.checkIn(CheckInTrigger.MANUAL))
                assertEquals(1, alerts.refusals.size)
                assertEquals(RefusalKind.SWITCHED_OFF, alerts.refusals[0].first)
                assertEquals(StatusTone.DANGER, CapturePresenter.summarizeStatus(coordinator.snapshot.value).tone)

                // Repeat check-in while still switched off does not spam duplicate notification.
                assertEquals(CheckInRunOutcome.REFUSED, coordinator.checkIn(CheckInTrigger.SCHEDULED))
                assertEquals(1, alerts.refusals.size)

                // 4. Switching device back on recovers using retained sealed token and clears alert.
                server.deviceOn = true
                server.serverNowEpochMs = clockMs.addAndGet(60_000L)
                assertEquals(CheckInRunOutcome.NOTED, coordinator.checkIn(CheckInTrigger.MANUAL))
                assertEquals(StatusTone.FRESH, CapturePresenter.summarizeStatus(coordinator.snapshot.value).tone)
                assertTrue(alerts.clearCount.get() >= 2)

                // 5. Offline / 503 preserves last successful check-in and recovers cleanly.
                server.reportMode = "http503"
                clockMs.addAndGet(60_000L)
                assertEquals(CheckInRunOutcome.TRANSIENT_FAILURE, coordinator.checkIn(CheckInTrigger.SCHEDULED))
                val offlineSummary = CapturePresenter.summarizeStatus(coordinator.snapshot.value)
                assertEquals("Offline — will retry", offlineSummary.headline)
                assertEquals(StatusTone.ATTENTION, offlineSummary.tone)
                assertNotNull((coordinator.snapshot.value.pairing as PairingStatus.Paired).state.lastCheckInAtEpochMs)
                assertEquals(1, alerts.refusals.size)

                // Recover from offline, then advance clock >= 3 hours -> stale detection.
                server.reportMode = "normal"
                server.serverNowEpochMs = clockMs.addAndGet(60_000L)
                assertEquals(CheckInRunOutcome.NOTED, coordinator.checkIn(CheckInTrigger.MANUAL))
                assertEquals("Phone seen", CapturePresenter.summarizeStatus(coordinator.snapshot.value).headline)

                clockMs.addAndGet(CaptureContractLimits.SILENT_THRESHOLD_MS + 60_000L)
                coordinator.refreshHealth()
                assertEquals("Check-in is stale", CapturePresenter.summarizeStatus(coordinator.snapshot.value).headline)

                // Server recovers fresh check-in after stale period (with clock skew warning).
                server.serverNowEpochMs = clockMs.get() - (10L * 60_000L)
                assertEquals(CheckInRunOutcome.NOTED, coordinator.checkIn(CheckInTrigger.MANUAL))
                val skewedState = (coordinator.snapshot.value.pairing as PairingStatus.Paired).state
                assertNotNull(CapturePresenter.formatClockSkewWarning(skewedState.clockSkewMs))

                // 6. Simulated app restart: fresh CaptureCoordinator restores persisted state + sealed token.
                val restartedAlerts = RecordingAlertSink()
                val restartedScheduler = RecordingScheduler()
                val restarted = newFixture(
                    dir,
                    aesKey,
                    clockMs,
                    alerts = restartedAlerts,
                    scheduler = restartedScheduler,
                )
                assertEquals(1, restartedScheduler.scheduleCalls.get())
                val restoredPaired = restarted.snapshot.value.pairing as PairingStatus.Paired
                assertEquals(server.deviceId, restoredPaired.state.deviceId)
                assertEquals(server.lineId, restoredPaired.state.lineId)
                assertNotNull(restoredPaired.state.lastCheckInAtEpochMs)

                // Restored instance continues checking in seamlessly with unsealed token.
                server.serverNowEpochMs = clockMs.addAndGet(30_000L)
                assertEquals(CheckInRunOutcome.NOTED, restarted.checkIn(CheckInTrigger.MANUAL))

                // 7. Re-pair refusal preserves existing working token; token removal triggers not_signed_in alert.
                val badRepair = restarted.pair(server.origin, "dlp_expired_code")
                assertTrue(badRepair is PairFinishResult.Refused)
                assertEquals(CheckInRunOutcome.NOTED, restarted.checkIn(CheckInTrigger.MANUAL))

                server.activeToken = null
                assertEquals(CheckInRunOutcome.REFUSED, restarted.checkIn(CheckInTrigger.MANUAL))
                assertEquals(1, restartedAlerts.refusals.size)
                assertEquals(RefusalKind.TOKEN_REFUSED, restartedAlerts.refusals[0].first)
                assertEquals("Sign-in refused", CapturePresenter.summarizeStatus(restarted.snapshot.value).headline)

                // 8. Secret redaction proof: invented code & token never appear in persisted state JSON or UI notices.
                val stateJsonText = File(dir, AppPrivateStore.STATE_FILE_NAME).readText(Charsets.UTF_8)
                val issuedToken = (okPair as PairFinishResult.Paired).token
                assertFalse(stateJsonText.contains(pairCode))
                assertFalse(stateJsonText.contains(issuedToken))
                assertFalse(restarted.snapshot.value.checkInNotice.orEmpty().contains(issuedToken))
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun redirectsAreRefusedAndNeverFollowed() = runBlocking {
        val dir = Files.createTempDirectory("diligent-phone-redirect").toFile()
        val aesKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val clockMs = AtomicLong(1_764_777_600_000L)

        SyntheticDiligentServer().use { server ->
            try {
                val coordinator = newFixture(dir, aesKey, clockMs)

                server.pairMode = "redirect"
                val pairRes = coordinator.pair(server.origin, server.activeCode!!)
                assertEquals(PairFinishResult.RedirectRefused, pairRes)
                assertEquals(0, server.redirectTrapHits.get())

                server.pairMode = "normal"
                assertTrue(coordinator.pair(server.origin, server.activeCode!!) is PairFinishResult.Paired)

                server.reportMode = "redirect"
                assertEquals(CheckInRunOutcome.TRANSIENT_FAILURE, coordinator.checkIn(CheckInTrigger.MANUAL))
                assertEquals(0, server.redirectTrapHits.get())
                assertEquals(
                    "Redirect refused",
                    CapturePresenter.summarizeStatus(coordinator.snapshot.value).headline,
                )
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun inFlightPairingAndCheckInCancellationLeavesStoredStateClean() = runBlocking {
        val dir = Files.createTempDirectory("diligent-phone-cancel").toFile()
        val aesKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val clockMs = AtomicLong(1_764_777_600_000L)
        val alerts = RecordingAlertSink()

        SyntheticDiligentServer().use { server ->
            try {
                val coordinator = newFixture(dir, aesKey, clockMs, alerts = alerts)

                // Hold pairing open on the synthetic server, then cancel mid-flight.
                val pairArrived = CountDownLatch(1)
                val pairRelease = CountDownLatch(1)
                server.pairArrivedLatch = pairArrived
                server.pairBlockLatch = pairRelease

                val pairingDeferred = async(Dispatchers.IO) {
                    coordinator.pair(server.origin, server.activeCode!!)
                }
                assertTrue("Pairing request should reach server", pairArrived.await(3, TimeUnit.SECONDS))
                coordinator.cancelPairing()
                pairRelease.countDown()
                val pairOutcome = pairingDeferred.await()

                assertEquals(PairFinishResult.Cancelled, pairOutcome)
                assertFalse(coordinator.snapshot.value.pairingInFlight)
                assertEquals(PairingStatus.Unpaired, coordinator.snapshot.value.pairing)
                assertEquals(LoadedPairing.Unpaired, AppPrivateStore(dir, SecretKeyTokenCipher(aesKey)).load())

                // Reset code and complete pairing cleanly so we can test check-in cancellation.
                server.pairArrivedLatch = null
                server.pairBlockLatch = null
                server.activeCode = "dlp_invented_code_after_cancel"
                assertTrue(coordinator.pair(server.origin, "dlp_invented_code_after_cancel") is PairFinishResult.Paired)
                val beforeCancelLastCheckIn =
                    (coordinator.snapshot.value.pairing as PairingStatus.Paired).state.lastCheckInAtEpochMs
                assertNotNull(beforeCancelLastCheckIn)

                // Hold check-in open, cancel mid-flight, release server, verify late response is ignored.
                val reportArrived = CountDownLatch(1)
                val reportRelease = CountDownLatch(1)
                server.reportArrivedLatch = reportArrived
                server.reportBlockLatch = reportRelease
                server.serverNowEpochMs = clockMs.addAndGet(300_000L)

                val checkInDeferred = async(Dispatchers.IO) {
                    coordinator.checkIn(CheckInTrigger.MANUAL)
                }
                assertTrue("Check-in request should reach server", reportArrived.await(3, TimeUnit.SECONDS))
                coordinator.cancelCheckIn()
                reportRelease.countDown()
                val checkInOutcome = checkInDeferred.await()
                delay(50)

                assertEquals(CheckInRunOutcome.CANCELLED, checkInOutcome)
                assertFalse(coordinator.snapshot.value.checkInInFlight)
                assertEquals(
                    beforeCancelLastCheckIn,
                    (coordinator.snapshot.value.pairing as PairingStatus.Paired).state.lastCheckInAtEpochMs,
                )
                assertEquals(0, alerts.refusals.size)

                // Unpair cleans up state and cancels schedule.
                coordinator.unpair()
                assertEquals(PairingStatus.Unpaired, coordinator.snapshot.value.pairing)
                assertNull(coordinator.snapshot.value.pairingError)
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun interruptedRePairThatLandedKeepsOldCredentialButPromisesNothingAndRecoversWithNewCode() = runBlocking {
        val dir = Files.createTempDirectory("diligent-phone-repair-landed").toFile()
        val aesKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val clockMs = AtomicLong(1_764_777_600_000L)
        val alerts = RecordingAlertSink()

        SyntheticDiligentServer().use { server ->
            try {
                val coordinator = newFixture(dir, aesKey, clockMs, alerts = alerts)
                val firstPair = coordinator.pair(server.origin, server.activeCode!!) as PairFinishResult.Paired
                val before = (coordinator.snapshot.value.pairing as PairingStatus.Paired).state
                assertNull(before.pairingUncertainSinceEpochMs)

                // Re-pair: the request reaches the install, the person cancels, then the install lands it.
                // The synthetic install, like the real one, stops the old token in that landing.
                server.activeCode = "dlp_invented_repair_code_0002"
                val pairArrived = CountDownLatch(1)
                val pairRelease = CountDownLatch(1)
                server.pairArrivedLatch = pairArrived
                server.pairBlockLatch = pairRelease
                clockMs.addAndGet(60_000L)
                val repair = async(Dispatchers.IO) {
                    coordinator.pair(server.origin, "dlp_invented_repair_code_0002")
                }
                assertTrue("Re-pair request should reach server", pairArrived.await(3, TimeUnit.SECONDS))
                coordinator.cancelPairing()
                pairRelease.countDown()
                assertEquals(PairFinishResult.Cancelled, repair.await())
                server.pairArrivedLatch = null
                server.pairBlockLatch = null
                delay(200)

                // The late token is fenced and the one-time code is never sent again.
                assertEquals(2, server.pairRequestCount.get())
                assertNull(server.activeCode)

                // The local credential is preserved, but the phone does not claim it still works.
                val stored = AppPrivateStore(dir, SecretKeyTokenCipher(aesKey)).load() as LoadedPairing.Paired
                assertEquals(firstPair.token, stored.token)
                assertEquals(before.pairedAtEpochMs, stored.state.pairedAtEpochMs)
                assertNotNull(stored.state.pairingUncertainSinceEpochMs)
                val snap = coordinator.snapshot.value
                assertFalse(snap.pairingInFlight)
                assertTrue(snap.pairingCodeSpent > 0)
                val warning = snap.pairingError.orEmpty()
                assertTrue(warning, warning.contains("may have reached Diligent"))
                assertTrue(warning, warning.contains("Pair again"))
                assertFalse(warning.contains("dlp_"))
                val summary = CapturePresenter.summarizeStatus(snap)
                assertEquals("Pairing result unknown", summary.headline)
                assertEquals(StatusTone.ATTENTION, summary.tone)
                val signIn = CapturePresenter.buildChecklist(snap).first { it.id == "sign_in" }
                assertEquals(com.diligentcommunications.phone.ui.ChecklistAction.REPAIR, signIn.action)
                assertEquals("Pair again", signIn.actionLabel)

                // The warning survives an app restart.
                val restarted = newFixture(dir, aesKey, clockMs, alerts = alerts)
                assertEquals("Pairing result unknown", CapturePresenter.summarizeStatus(restarted.snapshot.value).headline)

                // The next check-in finds the old token stopped and raises the refusal.
                assertEquals(CheckInRunOutcome.REFUSED, restarted.checkIn(CheckInTrigger.MANUAL))
                assertEquals(RefusalKind.TOKEN_REFUSED, alerts.refusals.single().first)
                assertEquals("Sign-in refused", CapturePresenter.summarizeStatus(restarted.snapshot.value).headline)

                // Recovery: Pair again with a new code replaces the credential and clears the warning.
                server.activeCode = "dlp_invented_repair_code_0003"
                server.serverNowEpochMs = clockMs.addAndGet(60_000L)
                val recovered = restarted.pair(server.origin, "dlp_invented_repair_code_0003")
                assertTrue(recovered is PairFinishResult.Paired)
                val after = (restarted.snapshot.value.pairing as PairingStatus.Paired).state
                assertNull(after.pairingUncertainSinceEpochMs)
                assertNull(after.refusalKind)
                assertEquals("noted", after.lastAttemptResult)
                assertEquals("Phone seen", CapturePresenter.summarizeStatus(restarted.snapshot.value).headline)
                assertEquals(3, server.pairRequestCount.get())
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun lostRePairResultWhereOldTokenStillWorksIsClearedByANotedCheckIn() = runBlocking {
        val dir = Files.createTempDirectory("diligent-phone-repair-lost").toFile()
        val aesKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val clockMs = AtomicLong(1_764_777_600_000L)

        SyntheticDiligentServer().use { server ->
            try {
                val coordinator = newFixture(dir, aesKey, clockMs)
                assertTrue(coordinator.pair(server.origin, server.activeCode!!) is PairFinishResult.Paired)

                // The connection ends with no answer: the phone cannot know whether the code landed.
                server.activeCode = "dlp_invented_repair_code_0004"
                server.pairMode = "drop"
                val lost = coordinator.pair(server.origin, "dlp_invented_repair_code_0004")
                assertTrue(lost is PairFinishResult.NetworkError)
                assertEquals(2, server.pairRequestCount.get())
                val snap = coordinator.snapshot.value
                assertTrue(snap.pairingError.orEmpty().contains("may have reached Diligent"))
                assertEquals("Pairing result unknown", CapturePresenter.summarizeStatus(snap).headline)

                // A definite refusal of a later attempt does not erase the earlier unknown outcome.
                server.pairMode = "normal"
                assertTrue(coordinator.pair(server.origin, "dlp_wrong_invented_code") is PairFinishResult.Refused)
                assertNotNull((coordinator.snapshot.value.pairing as PairingStatus.Paired).state.pairingUncertainSinceEpochMs)

                // Here nothing landed, so the old token still works: a noted check-in proves it.
                server.serverNowEpochMs = clockMs.addAndGet(60_000L)
                assertEquals(CheckInRunOutcome.NOTED, coordinator.checkIn(CheckInTrigger.MANUAL))
                val state = (coordinator.snapshot.value.pairing as PairingStatus.Paired).state
                assertNull(state.pairingUncertainSinceEpochMs)
                assertEquals("Phone seen", CapturePresenter.summarizeStatus(coordinator.snapshot.value).headline)
                assertEquals(3, server.pairRequestCount.get())
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun checkInStillInFlightWhenARePairLandsIsFenced() = runBlocking {
        val dir = Files.createTempDirectory("diligent-phone-repair-fence").toFile()
        val aesKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val clockMs = AtomicLong(1_764_777_600_000L)
        val alerts = RecordingAlertSink()

        SyntheticDiligentServer().use { server ->
            try {
                val coordinator = newFixture(dir, aesKey, clockMs, alerts = alerts)
                assertTrue(coordinator.pair(server.origin, server.activeCode!!) is PairFinishResult.Paired)

                // An old-token check-in is held at the install while a re-pair of the same device lands.
                val reportArrived = CountDownLatch(1)
                val reportRelease = CountDownLatch(1)
                server.reportArrivedLatch = reportArrived
                server.reportBlockLatch = reportRelease
                val staleCheckIn = async(Dispatchers.IO) { coordinator.checkIn(CheckInTrigger.SCHEDULED) }
                assertTrue(reportArrived.await(3, TimeUnit.SECONDS))
                server.reportArrivedLatch = null
                server.reportBlockLatch = null

                server.activeCode = "dlp_invented_repair_code_0005"
                server.serverNowEpochMs = clockMs.addAndGet(60_000L)
                assertTrue(coordinator.pair(server.origin, "dlp_invented_repair_code_0005") is PairFinishResult.Paired)

                // The held check-in now answers not_signed_in for the stopped token: it must be discarded.
                reportRelease.countDown()
                assertEquals(CheckInRunOutcome.CANCELLED, staleCheckIn.await())
                val state = (coordinator.snapshot.value.pairing as PairingStatus.Paired).state
                assertNull(state.refusalKind)
                assertEquals(0, alerts.refusals.size)
                assertEquals("Phone seen", CapturePresenter.summarizeStatus(coordinator.snapshot.value).headline)
            } finally {
                dir.deleteRecursively()
            }
        }
    }
}
