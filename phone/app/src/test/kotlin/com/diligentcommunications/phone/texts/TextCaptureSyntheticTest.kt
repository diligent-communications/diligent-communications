package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.checkin.CaptureAlertSink
import com.diligentcommunications.phone.checkin.CaptureCoordinator
import com.diligentcommunications.phone.checkin.CheckInScheduleControl
import com.diligentcommunications.phone.checkin.CheckInTrigger
import com.diligentcommunications.phone.health.DeviceHealthReader
import com.diligentcommunications.phone.health.DeviceHealthSnapshot
import com.diligentcommunications.phone.storage.AppPrivateStore
import com.diligentcommunications.phone.storage.PersistedCaptureState
import com.diligentcommunications.phone.storage.RefusalKind
import com.diligentcommunications.phone.storage.SecretKeyTokenCipher
import com.diligentcommunications.phone.wire.CaptureDoors
import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonValue
import com.diligentcommunications.phone.wire.OkHttpCaptureTransport
import com.diligentcommunications.phone.wire.UtcTime
import com.diligentcommunications.phone.wire.boolOrNull
import com.diligentcommunications.phone.wire.longOrNull
import com.diligentcommunications.phone.wire.stringOrNull
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.nio.file.Files
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.KeyGenerator

/**
 * Text capture end to end over loopback HTTP: the real engine, OkHttp transport and sealed
 * pairing store against an in-process install that follows modules/sources/src/text-add.ts
 * (kept answers by request ID; `already_have` or `id_in_use` by provider ID). The SMS store is
 * an in-memory fake. Every row, number and word is invented.
 */
class TextCaptureSyntheticTest {

    /** An in-memory SMS store making the same selections as [AndroidSmsSource]. */
    private class FakeSmsSource : SmsSource {
        private val rows = LinkedHashMap<Long, SmsRow>()

        @Volatile var readable = true

        /** Every query of the store, content or count alike. */
        val queries = AtomicInteger()

        /** Runs inside each query, with the query's count so far: a change landing mid-query. */
        @Volatile var onQuery: ((Int) -> Unit)? = null

        @Synchronized fun put(row: SmsRow) { rows[row.id] = row }
        @Synchronized fun clear() { rows.clear() }
        private fun all(): List<SmsRow> {
            val n = queries.incrementAndGet()
            onQuery?.invoke(n)
            return synchronized(this) { rows.values.toList() }
        }

        override fun canRead(): Boolean = readable

        override fun lateRows(marks: SmsMarks, sinceMs: Long, limit: Int): List<SmsRow> =
            all().filter { it.isFinished && marks.isLate(it) && it.dateMs >= sinceMs }.sortedBy { it.id }.take(limit)

        override fun newRows(marks: SmsMarks, limit: Int): List<SmsRow> =
            all().filter { it.isFinished && marks.isNew(it) }
                .sortedWith(compareBy<SmsRow> { it.dateMs }.thenBy { it.id })
                .take(limit)

        override fun lowestNewId(marks: SmsMarks): Long? =
            all().filter { it.isFinished && marks.isNew(it) }.minOfOrNull { it.id }

        override fun backlog(marks: SmsMarks, sinceMs: Long): SmsBacklog {
            val waiting = all().filter { it.isFinished && (marks.isNew(it) || (marks.isLate(it) && it.dateMs >= sinceMs)) }
            return SmsBacklog(waiting.size.toLong(), waiting.minOfOrNull { it.dateMs }, waiting.maxOfOrNull { it.dateMs })
        }

        override fun lowestUnsettledIdSince(sinceMs: Long): Long? =
            all().filter { it.isUnsettled && it.dateMs >= sinceMs }.minOfOrNull { it.id }

        override fun highestIdAtOrBefore(atMs: Long): Long =
            all().filter { it.dateMs <= atMs }.maxOfOrNull { it.id } ?: 0L
    }

    private data class Request(val path: String, val auth: String?, val body: String)

    /** One `text_add` as the install saw it: the credential it carried and the body. */
    private data class Sent(val auth: String?, val body: String)

    /** The install side of `text_add` and `capture_report`, kept in memory. */
    private class SyntheticInstall : AutoCloseable {
        private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val executor = Executors.newCachedThreadPool()

        @Volatile private var running = true

        val origin: String get() = "http://127.0.0.1:${socket.localPort}"
        /** The credential the install accepts now; pairing again replaces it. */
        @Volatile var token = "dld_invented_texts_token_0001"

        /** What `capture_report` says about the Texts door. */
        @Volatile var textsDoor = true

        /** Texts the install holds, by provider ID: their content without request ID. */
        val held = ConcurrentHashMap<String, String>()

        /** Kept answers by request ID: the body and the answer. */
        private val kept = ConcurrentHashMap<String, Pair<String, String>>()
        val textBodies = CopyOnWriteArrayList<String>()
        val sent = CopyOnWriteArrayList<Sent>()
        val reports = CopyOnWriteArrayList<String>()

        /**
         * normal | http503 | drop (no answer, nothing kept) | land_then_drop | door_off |
         * limit_reached | dated_ahead | not_signed_in | invalid_input
         */
        @Volatile var mode = "normal"

        /** When set, [mode] applies only to texts whose provider ID starts with it. */
        @Volatile var modeFor: String? = null

        /** When set, [mode] goes back to normal after it applies once. */
        @Volatile var modeOnce = false
        @Volatile var arrived: CountDownLatch? = null
        @Volatile var release: CountDownLatch? = null
        @Volatile var delayMs = 0L
        @Volatile var onText: ((String) -> Unit)? = null

        init {
            executor.submit { acceptLoop() }
        }

        fun providerIdsSent(): List<String> =
            textBodies.map { JsonCodec.parseObject(it).stringOrNull("provider_id")!! }

        fun requestIdsFor(providerPrefix: String): Set<String> = textBodies
            .map { JsonCodec.parseObject(it) }
            .filter { it.stringOrNull("provider_id")!!.startsWith(providerPrefix) }
            .map { it.stringOrNull("request_id")!! }
            .toSet()

        private fun acceptLoop() {
            while (running) {
                val client = try {
                    socket.accept()
                } catch (_: SocketException) {
                    break
                }
                executor.submit { handle(client) }
            }
        }

        private fun handle(client: Socket) {
            client.use { conn ->
                conn.soTimeout = 10_000
                val req = read(conn) ?: return
                when (req.path) {
                    "/api/text_add" -> textAdd(conn, req)
                    "/api/capture_report" -> {
                        reports.add(req.body)
                        val now = UtcTime.format(1_764_777_600_000L)
                        respond(
                            conn,
                            200,
                            """{"result":"noted","description":"Noted.","now":"$now","kept_days":365,""" +
                                """"doors":{"texts":$textsDoor,"calls":false,"contacts_in":false,"people_out":false}}""",
                        )
                    }
                    else -> respond(conn, 404, "Not found.")
                }
            }
        }

        private fun textAdd(conn: Socket, req: Request) {
            // The credential is checked as the request arrives: one held mid-request still lands.
            val signedIn = req.auth == "Bearer $token"
            arrived?.countDown()
            release?.await(10, TimeUnit.SECONDS)
            if (delayMs > 0) Thread.sleep(delayMs)
            textBodies.add(req.body)
            sent.add(Sent(req.auth, req.body))
            onText?.invoke(req.body)
            if (!signedIn) {
                respond(conn, 200, answer("not_signed_in"))
                return
            }
            val body = JsonCodec.parseObject(req.body)
            val requestId = body.stringOrNull("request_id")!!
            val providerId = body.stringOrNull("provider_id")!!
            kept[requestId]?.let { (keptBody, keptAnswer) ->
                respond(conn, 200, if (keptBody == req.body) keptAnswer else answer("request_id_reused"))
                return
            }
            val applies = modeFor?.let { providerId.startsWith(it) } ?: true
            val active = if (applies) mode else "normal"
            if (applies && modeOnce && active != "normal") mode = "normal"
            when (active) {
                "http503" -> {
                    respond(conn, 503, "")
                    return
                }
                "drop" -> return // Unreachable install: nothing kept and no answer.
                "door_off", "limit_reached", "dated_ahead", "not_signed_in", "invalid_input" -> {
                    respond(conn, 200, answer(active))
                    return
                }
            }
            if ((body.fields["words"] as JsonValue.Str).value.isEmpty()) {
                respond(conn, 200, answer("invalid_input"))
                return
            }
            val content = JsonCodec.encode(JsonValue.Obj(body.fields - "request_id"))
            val prior = held.putIfAbsent(providerId, content)
            val result = when {
                prior == null -> "added"
                prior == content -> "already_have"
                else -> "id_in_use"
            }
            val reply = answer(result)
            kept[requestId] = req.body to reply
            if (active == "land_then_drop") return // Landed, but the answer is lost.
            respond(conn, 200, reply)
        }

        private fun answer(result: String) = """{"result":"$result","description":"Invented answer."}"""

        private fun read(conn: Socket): Request? {
            val input = BufferedInputStream(conn.getInputStream())
            val head = ByteArrayOutputStream()
            var tail = 0
            while (tail != 0x0d0a0d0a) {
                val b = input.read()
                if (b == -1) return null
                head.write(b)
                tail = (tail shl 8) or b
            }
            val lines = head.toString(Charsets.ISO_8859_1.name()).split("\r\n").filter { it.isNotEmpty() }
            val headers = lines.drop(1).associate {
                it.substringBefore(':').trim().lowercase() to it.substringAfter(':').trim()
            }
            val length = headers["content-length"]?.toIntOrNull() ?: 0
            val bytes = ByteArray(length)
            var at = 0
            while (at < length) {
                val n = input.read(bytes, at, length - at)
                if (n <= 0) break
                at += n
            }
            return Request(lines[0].split(" ")[1], headers["authorization"], String(bytes, 0, at, Charsets.UTF_8))
        }

        private fun respond(conn: Socket, status: Int, body: String) {
            val bytes = body.toByteArray(Charsets.UTF_8)
            val head = "HTTP/1.1 $status X\r\nContent-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
            try {
                conn.getOutputStream().apply {
                    write(head.toByteArray(Charsets.ISO_8859_1))
                    write(bytes)
                    flush()
                }
            } catch (_: Exception) {
                // The phone gave up first.
            }
        }

        override fun close() {
            running = false
            socket.close()
            executor.shutdownNow()
        }
    }

    private val base = 1_764_777_600_000L
    private val line = "1122334455667788"
    private lateinit var dir: File
    private lateinit var install: SyntheticInstall
    private lateinit var pairing: AppPrivateStore
    private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val source = FakeSmsSource()
    private val clock = AtomicLong(base)

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("diligent-texts").toFile()
        install = SyntheticInstall()
        pairing = AppPrivateStore(dir, SecretKeyTokenCipher(key))
        pair(line)
    }

    @After
    fun tearDown() {
        install.close()
        dir.deleteRecursively()
    }

    /**
     * Saves a pairing. [textsDoor] stands for the Texts door the last noted check-in for this
     * pairing reported; null is a pairing no check-in has been noted for yet.
     */
    private fun pair(
        lineId: String,
        token: String = install.token,
        textsDoor: Boolean? = true,
        to: SyntheticInstall = install,
        pairedAt: Long = clock.get(),
    ) {
        pairing.savePairing(
            PersistedCaptureState(
                installOrigin = to.origin,
                deviceId = "a1b2c3d4e5f60708",
                lineId = lineId,
                pairedAtEpochMs = pairedAt,
                doors = textsDoor?.let { CaptureDoors(texts = it, calls = false, contactsIn = false) },
            ),
            token,
        )
    }

    private fun savedTextsDoor(): Boolean? = pairing.loadState()?.doors?.texts

    private fun coordinator(onNoted: (PersistedCaptureState) -> Unit = {}, texts: TextCaptureEngine? = null) =
        CaptureCoordinator(
            store = pairing,
            transport = OkHttpCaptureTransport(),
            healthReader = object : DeviceHealthReader {
                override fun read() = DeviceHealthSnapshot(appVersion = "0.2.0-test", smsPermission = true)
            },
            alertSink = object : CaptureAlertSink {
                override fun notifyRefusal(kind: RefusalKind, detail: String) = Unit
                override fun clearRefusal() = Unit
            },
            scheduler = object : CheckInScheduleControl {
                override fun ensureScheduled() = Unit
                override fun cancelScheduled() = Unit
            },
            clock = { clock.get() },
            ioDispatcher = Dispatchers.IO,
            allowLoopbackHttp = true,
            textReport = texts?.let { t -> { t.reportFields() } },
            onPairingRemoved = { texts?.forget() },
            onNoted = onNoted,
        )

    private fun engine(batchSize: Int = 2) = TextCaptureEngine(
        pairingStore = pairing,
        store = TextCaptureStore(dir),
        source = source,
        transport = OkHttpCaptureTransport(),
        clock = { clock.get() },
        allowLoopbackHttp = true,
        batchSize = batchSize,
    )

    private fun row(id: Long, at: Long, type: Int = SmsRow.TYPE_INBOX, words: String? = "Invented text $id") =
        SmsRow(id = id, threadId = 3, address = "+1555010$id", dateMs = base + at, type = type, body = words)

    private fun sentIds(): List<Long> = install.providerIdsSent().map { it.substringBefore('.').toLong() }

    @Test
    fun nothingIsReadBeforeConsentAndNothingFromBeforeItIsSent() = runBlocking {
        source.put(row(1, -5_000))
        source.put(row(2, -1_000, SmsRow.TYPE_SENT))
        val texts = engine()
        assertEquals(TextRunState.CONSENT_OFF, texts.sync().lastRun)
        assertTrue(install.textBodies.isEmpty())

        clock.set(base)
        assertTrue(texts.turnOn())
        source.put(row(3, 1_000))
        source.put(row(4, 2_000, SmsRow.TYPE_SENT))
        source.put(row(5, 3_000, SmsRow.TYPE_DRAFT))
        source.put(row(6, 4_000, SmsRow.TYPE_OUTBOX))
        source.put(row(7, 5_000, SmsRow.TYPE_FAILED))
        source.put(row(8, 6_000, SmsRow.TYPE_QUEUED))
        clock.set(base + 10_000)

        val state = texts.sync()
        assertEquals(listOf(3L, 4L), sentIds())
        val directions = install.textBodies.map { JsonCodec.parseObject(it).stringOrNull("direction") }
        assertEquals(listOf("in", "out"), directions)
        assertEquals(TextRunState.CAPTURING, state.lastRun)
        assertEquals(0L, state.pending)
        assertEquals(2L, state.acknowledgedTotal)
        assertEquals(TextReportFields(0L, null, base + 2_000), texts.reportFields())

        // The saved state holds no words or numbers.
        val saved = File(dir, TextCaptureStore.FILE_NAME).readText()
        assertFalse(saved.contains("Invented"))
        assertFalse(saved.contains("+1555"))

        // A second run with nothing new sends nothing.
        texts.sync()
        assertEquals(2, install.textBodies.size)
    }

    @Test
    fun noPairingOrNoSmsAccessBlocksVisiblyAndAccessComingBackCatchesUp() = runBlocking {
        pairing.clear()
        val texts = engine()
        assertFalse("capture cannot be turned on without a pairing", texts.turnOn())
        pair(line)
        source.readable = false
        assertTrue(texts.turnOn())
        source.put(row(1, 1_000))
        assertEquals(TextRunState.NO_PERMISSION, texts.sync().lastRun)
        assertTrue(install.textBodies.isEmpty())

        source.readable = true
        assertEquals(TextRunState.CAPTURING, texts.sync().lastRun)
        assertEquals(listOf(1L), sentIds())

        // Revoked later: texts that arrive meanwhile are sent once access is back.
        source.readable = false
        source.put(row(2, 2_000))
        assertEquals(TextRunState.NO_PERMISSION, texts.sync().lastRun)
        source.readable = true
        texts.sync()
        assertEquals(listOf(1L, 2L), sentIds())

        // The pairing is lost: nothing is sent, and the block is visible.
        pairing.clear()
        source.put(row(3, 3_000))
        assertEquals(TextRunState.NOT_PAIRED, texts.sync().lastRun)
        assertEquals(2, install.textBodies.size)
    }

    @Test
    fun aSendThatFinishesKeepingItsOldTimeAndALateRowAreStillSentOnce() = runBlocking {
        val texts = engine()
        texts.turnOn()
        source.put(row(10, 1_000, SmsRow.TYPE_OUTBOX))
        source.put(row(11, 2_000))
        clock.set(base + 5_000)
        texts.sync()
        assertEquals(listOf(11L), sentIds())
        // The row bookmark stays under the send still going out.
        assertTrue(texts.state.value.marks!!.rowMark < 10L)

        source.put(row(10, 1_000, SmsRow.TYPE_SENT))
        source.put(row(12, 1_500)) // Added late with a time already passed.
        texts.sync()
        assertEquals(listOf(11L, 10L, 12L), sentIds())
        texts.sync()
        assertEquals(3, install.textBodies.size)
        assertEquals(12L, texts.state.value.marks!!.rowMark)
    }

    @Test
    fun aRowAddedLateWhileABatchIsSentIsNotPassedOver() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        source.put(row(20, 2_000))
        source.put(row(21, 3_000))
        // While text 20 is out, the store gains a row dated before it, then a newer one.
        install.onText = { body ->
            if (JsonCodec.parseObject(body).stringOrNull("provider_id")!!.startsWith("20.")) {
                source.put(row(22, 1_000))
                source.put(row(23, 4_000))
            }
        }
        texts.sync()
        install.onText = null
        texts.sync()
        assertEquals(setOf(20L, 21L, 22L, 23L), sentIds().toSet())
        assertEquals(4, install.textBodies.size)
    }

    @Test
    fun transientFailuresNeverSkipAndTextsOfTheSameMomentKeepTheirOrder() = runBlocking {
        val texts = engine()
        texts.turnOn()
        source.put(row(30, 1_000))
        source.put(row(31, 1_000))
        source.put(row(32, 1_000))
        install.mode = "http503"
        install.modeFor = "31."
        clock.set(base + 2_000)

        val waiting = texts.sync()
        assertEquals(TextRunState.WAITING, waiting.lastRun)
        assertEquals(2L, waiting.pending)
        assertEquals(base + 1_000, waiting.oldestPendingMs)
        assertEquals(TextReportFields(2L, base + 1_000, base + 1_000), texts.reportFields())

        // No answer at all: still nothing skipped.
        install.mode = "drop"
        install.modeFor = null
        assertEquals(TextRunState.WAITING, texts.sync().lastRun)
        assertEquals(2L, texts.state.value.pending)
        val before = install.requestIdsFor("31.")

        install.mode = "normal"
        texts.sync()
        assertEquals(listOf(30L, 31L, 31L, 31L, 32L), sentIds())
        assertEquals(listOf(30L, 31L, 32L), heldIds())
        assertEquals("one request for text 31 throughout", 1, before.size)
        assertEquals("a retry sends the same request", before, install.requestIdsFor("31."))
        assertEquals(TextRunState.CAPTURING, texts.state.value.lastRun)
        assertEquals(0L, texts.state.value.pending)
    }

    @Test
    fun aLostAnswerIsResentWithTheSameRequestAndTheInstallKeepsOneCopy() = runBlocking {
        val texts = engine()
        texts.turnOn()
        source.put(row(40, 1_000))
        install.mode = "land_then_drop"
        install.modeOnce = true
        texts.sync()
        if (texts.state.value.lastRun == TextRunState.WAITING) texts.sync()

        assertEquals(TextRunState.CAPTURING, texts.state.value.lastRun)
        assertEquals(1, install.held.size)
        assertEquals(1, install.requestIdsFor("40.").size)
        assertEquals(1L, texts.state.value.acknowledgedTotal)
    }

    @Test
    fun aSendInterruptedMidRequestIsFinishedAfterARestart() = runBlocking {
        val first = engine()
        first.turnOn()
        source.put(row(50, 1_000))
        source.put(row(51, 2_000))
        install.arrived = CountDownLatch(1)
        install.release = CountDownLatch(1)
        val run = launch(Dispatchers.IO) { first.sync() }
        assertTrue(install.arrived!!.await(10, TimeUnit.SECONDS))
        run.cancel()
        run.join()
        install.release!!.countDown()
        install.release = null
        install.arrived = null

        // The app restarts with a fresh engine over the same saved state.
        val restarted = engine()
        assertEquals(TextRunState.CAPTURING, restarted.sync().lastRun)
        assertEquals(setOf(50L, 51L), install.held.keys.map { it.substringBefore('.').toLong() }.toSet())
        assertEquals(1, install.requestIdsFor("50.").size)
        assertEquals(0L, restarted.state.value.pending)
    }

    @Test
    fun overlappingTriggersSendEachTextOnceAndCatchTextsArrivingMidRun() = runBlocking {
        val texts = engine()
        texts.turnOn()
        for (id in 60L..65L) source.put(row(id, id * 10))
        install.delayMs = 30
        install.onText = { body ->
            if (JsonCodec.parseObject(body).stringOrNull("provider_id")!!.startsWith("62.")) source.put(row(66, 2_000))
        }
        (1..6).map { async(Dispatchers.IO) { texts.sync() } }.awaitAll()
        assertEquals((60L..66L).toList(), sentIds().sorted())
        assertEquals(7, install.textBodies.size)
        assertEquals(0L, texts.state.value.pending)
        assertFalse(texts.running.value)
    }

    @Test
    fun heldAndRefusedAnswersStopWithoutSkippingAndRecover() = runBlocking {
        val texts = engine()
        texts.turnOn()
        source.put(row(70, 1_000))
        source.put(row(71, 2_000))

        for (held in listOf("limit_reached", "dated_ahead", "door_off")) {
            install.mode = held
            val state = texts.sync()
            assertEquals(held, TextRunState.HELD, state.lastRun)
            assertEquals(held, state.lastRunResult)
            assertEquals(2L, state.pending)
        }
        // `door_off` also shut the door on this phone until a check-in says it is on.
        assertEquals(false, savedTextsDoor())
        pair(line)
        install.mode = "not_signed_in"
        assertEquals(TextRunState.SIGN_IN_REFUSED, texts.sync().lastRun)
        install.mode = "invalid_input"
        val rejected = texts.sync()
        assertEquals(TextRunState.REJECTED, rejected.lastRun)
        assertEquals(2L, rejected.pending)
        assertTrue(install.held.isEmpty())

        install.mode = "normal"
        assertEquals(TextRunState.CAPTURING, texts.sync().lastRun)
        assertEquals(listOf(70L, 71L), install.held.keys.map { it.substringBefore('.').toLong() }.sorted())
    }

    @Test
    fun aDefiniteDeclineAdvancesAndAnEmptySmsIsSkippedWithoutACall() = runBlocking {
        val texts = engine()
        texts.turnOn()
        val taken = row(80, 1_000)
        install.held[TextIdentity.providerId(taken)] = "a different text under the same ID"
        source.put(taken)
        source.put(row(81, 2_000, words = ""))
        source.put(row(82, 3_000, words = null))
        source.put(row(83, 4_000))
        val state = texts.sync()
        assertEquals(TextRunState.CAPTURING, state.lastRun)
        assertEquals(listOf(80L, 83L), sentIds())
        assertEquals(1L, state.declinedTotal)
        assertEquals("id_in_use", state.lastDeclined)
        assertEquals(2L, state.skippedEmptyTotal)
        assertEquals(0L, state.pending)
    }

    @Test
    fun turningOffForgetsTheBookmarksAndANewLineNeedsConsentAgain() = runBlocking {
        val texts = engine()
        texts.turnOn()
        source.put(row(90, 1_000))
        texts.sync()

        texts.turnOff()
        assertFalse(texts.state.value.consent)
        assertNull(texts.state.value.marks)
        source.put(row(91, 2_000)) // Arrives while off: never sent.
        texts.sync()
        clock.set(base + 3_000)
        texts.turnOn()
        source.put(row(92, 4_000))
        texts.sync()
        assertEquals(listOf(90L, 92L), sentIds())

        // Paired again to the same line: capture carries on.
        pair(line)
        source.put(row(93, 5_000))
        texts.sync()
        assertEquals(listOf(90L, 92L, 93L), sentIds())

        // Paired to a different line: capture stops until turned on for it.
        pair("9988776655443322")
        source.put(row(94, 6_000))
        assertEquals(TextRunState.NEW_LINE, texts.sync().lastRun)
        assertFalse(texts.state.value.consent)
        assertEquals(3, install.textBodies.size)
    }

    @Test
    fun checkInReportsTheTextQueueAndUnpairingForgetsTextCapture() = runBlocking {
        val texts = engine()
        val coordinator = coordinator(texts = texts)
        texts.turnOn()
        source.put(row(100, 1_000))
        source.put(row(101, 2_000))
        install.mode = "http503"
        install.modeFor = "101."
        texts.sync()
        coordinator.checkIn(CheckInTrigger.SCHEDULED)

        val report = JsonCodec.parseObject(install.reports.last())
        assertEquals(1L, report.longOrNull("queue"))
        assertEquals(UtcTime.format(base + 2_000), report.stringOrNull("oldest_unsent_at"))
        assertEquals(UtcTime.format(base + 2_000), report.stringOrNull("newest_text_at"))
        assertEquals(true, report.boolOrNull("sms_permission"))

        coordinator.unpair()
        assertFalse(File(dir, TextCaptureStore.FILE_NAME).exists())
        assertFalse(texts.state.value.consent)
        assertEquals(TextReportFields(0L, null, null), texts.reportFields())
    }

    private fun heldIds(at: SyntheticInstall = install): List<Long> =
        at.held.keys.map { it.substringBefore('.').toLong() }.sorted()

    @Test
    fun withoutAnAffirmativeTextsDoorNothingIsReadOrSentAndACheckInResumesWithoutLoss() = runBlocking {
        // A new pairing: no check-in has been noted for it, so there is no reading of the door.
        pair(line, textsDoor = null)
        source.put(row(1, -5_000)) // On the phone before consent: never sent.
        val texts = engine()
        assertTrue(texts.turnOn())
        assertEquals("turning on without a door reading queries nothing", 0, source.queries.get())
        source.put(row(2, 1_000))
        source.put(row(3, 2_000, SmsRow.TYPE_SENT))
        clock.set(base + 3_000)

        val unconfirmed = texts.sync()
        assertEquals(TextRunState.HELD, unconfirmed.lastRun)
        assertEquals("door_unconfirmed", unconfirmed.lastRunResult)
        assertTrue(texts.waitingForCheckIn())

        pair(line, textsDoor = false)
        val off = texts.sync()
        assertEquals(TextRunState.HELD, off.lastRun)
        assertEquals("door_off", off.lastRunResult)

        pair(line, textsDoor = true)
        pairing.modifyState { it.copy(refusalKind = RefusalKind.SWITCHED_OFF) }
        val switchedOff = texts.sync()
        assertEquals(TextRunState.SIGN_IN_REFUSED, switchedOff.lastRun)
        assertEquals("switched_off", switchedOff.lastRunResult)

        assertEquals("no query of the SMS store while blocked", 0, source.queries.get())
        assertTrue(install.textBodies.isEmpty())

        // A check-in saying the door is still off keeps everything held.
        pair(line, textsDoor = null)
        install.textsDoor = false
        var resume = false
        coordinator(texts = texts, onNoted = { resume = texts.resumesAfter(it) }).checkIn(CheckInTrigger.SCHEDULED)
        assertEquals(1, install.reports.size)
        assertEquals(false, savedTextsDoor())
        assertFalse(resume)
        assertEquals("door_off", texts.sync().lastRunResult)
        assertEquals(0, source.queries.get())

        // A noted check-in saying the door is on resumes capture from the same bookmarks.
        install.textsDoor = true
        coordinator(texts = texts, onNoted = { resume = texts.resumesAfter(it) }).checkIn(CheckInTrigger.SCHEDULED)
        assertTrue(resume)
        val resumed = texts.sync()
        assertEquals(TextRunState.CAPTURING, resumed.lastRun)
        assertEquals(listOf(2L, 3L), sentIds())
        assertFalse(texts.resumesAfter(pairing.loadState()!!))
        texts.sync()
        assertEquals(2, install.textBodies.size)
    }

    @Test
    fun aShutoffAfterTheLastCheckInStopsReadsAndSendsAndReEnablingResumesWithoutLoss() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        for (id in 1L..3L) source.put(row(id, id * 1_000))
        clock.set(base + 5_000)

        // Diligent shut the door after this phone's last check-in: the first text sent finds out.
        install.mode = "door_off"
        var queriesAtRefusal = -1
        install.onText = { queriesAtRefusal = source.queries.get() }
        val stopped = texts.sync()
        install.onText = null
        assertEquals(TextRunState.HELD, stopped.lastRun)
        assertEquals("door_off", stopped.lastRunResult)
        assertEquals("one text was read and sent before the refusal", 1, install.textBodies.size)
        assertTrue("the install kept nothing", install.held.isEmpty())
        assertEquals("nothing is read after the refusal", queriesAtRefusal, source.queries.get())
        assertEquals(false, savedTextsDoor())

        // Later runs read and send nothing until a check-in says the door is on again.
        install.mode = "normal"
        source.put(row(4, 4_000))
        val queries = source.queries.get()
        texts.sync()
        texts.sync()
        assertEquals(queries, source.queries.get())
        assertEquals(1, install.textBodies.size)

        var resume = false
        coordinator(texts = texts, onNoted = { resume = texts.resumesAfter(it) }).checkIn(CheckInTrigger.SCHEDULED)
        assertTrue(resume)
        val resumed = texts.sync()
        assertEquals(TextRunState.CAPTURING, resumed.lastRun)
        assertEquals(listOf(1L, 2L, 3L, 4L), heldIds())
        assertEquals("the refused text is sent again with the same request", 1, install.requestIdsFor("1.").size)
        assertEquals(5, install.textBodies.size)
        assertEquals(0L, resumed.pending)
        assertEquals(4L, resumed.acknowledgedTotal)
    }

    @Test
    fun aCheckInThatShutsTheDoorMidRunStopsBeforeTheNextSend() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        for (id in 1L..3L) source.put(row(id, id * 1_000))
        clock.set(base + 5_000)
        install.textsDoor = false
        var queriesAfterCheckIn = -1
        install.onText = { body ->
            if (JsonCodec.parseObject(body).stringOrNull("provider_id")!!.startsWith("1.")) {
                runBlocking { coordinator().checkIn(CheckInTrigger.SCHEDULED) }
                queriesAfterCheckIn = source.queries.get()
            }
        }
        val stopped = texts.sync()
        install.onText = null
        assertEquals(TextRunState.HELD, stopped.lastRun)
        assertEquals("door_off", stopped.lastRunResult)
        assertEquals(listOf(1L), sentIds())
        assertEquals("the answer after the shutoff is not recorded", 0L, stopped.acknowledgedTotal)
        assertEquals("nothing is read after the door shut", queriesAfterCheckIn, source.queries.get())

        install.textsDoor = true
        coordinator().checkIn(CheckInTrigger.SCHEDULED)
        texts.sync()
        assertEquals("text 1 is sent again with the same request", listOf(1L, 1L, 2L, 3L), sentIds())
        assertEquals(1, install.requestIdsFor("1.").size)
        assertEquals(listOf(1L, 2L, 3L), heldIds())
    }

    @Test
    fun repairingTheSameLineMidRequestRecordsNothingForTheOldPairingAndResendsUnderTheNewOne() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        for (id in 1L..3L) source.put(row(id, id * 1_000))
        clock.set(base + 5_000)
        val oldAuth = "Bearer ${install.token}"
        install.arrived = CountDownLatch(1)
        install.release = CountDownLatch(1)
        val run = async(Dispatchers.IO) { texts.sync() }
        assertTrue(install.arrived!!.await(10, TimeUnit.SECONDS))

        // Paired again to the same line while text 1 is out: a new credential replaces the old
        // one, and no check-in has been noted for the new pairing yet.
        install.token = "dld_invented_texts_token_0002"
        val newAuth = "Bearer ${install.token}"
        pair(line, token = install.token, textsDoor = null, pairedAt = base + 6_000)
        install.arrived = null
        install.release!!.countDown()
        val after = run.await()
        install.release = null

        // The request already out landed: it cannot be called back. Its answer is not recorded,
        // and nothing more went out under the old credential.
        assertEquals(listOf(oldAuth), install.sent.map { it.auth })
        assertEquals(listOf(1L), heldIds())
        assertEquals(0L, after.acknowledgedTotal)
        assertEquals(TextRunState.HELD, after.lastRun)
        assertEquals("door_unconfirmed", after.lastRunResult)
        assertTrue(after.consent)

        coordinator(texts = texts).checkIn(CheckInTrigger.SCHEDULED)
        val resumed = texts.sync()
        assertEquals(TextRunState.CAPTURING, resumed.lastRun)
        assertEquals(listOf(1L, 2L, 3L), heldIds())
        assertEquals("text 1 is sent again with the same request", 1, install.requestIdsFor("1.").size)
        assertEquals(listOf(oldAuth, newAuth, newAuth, newAuth), install.sent.map { it.auth })
        assertEquals(3L, resumed.acknowledgedTotal)
        assertEquals(0L, resumed.pending)
    }

    @Test
    fun repairingToAnotherInstallMidRequestSendsNothingMoreUntilTurnedOnForIt() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        for (id in 1L..3L) source.put(row(id, id * 1_000))
        clock.set(base + 5_000)
        val other = SyntheticInstall()
        try {
            install.arrived = CountDownLatch(1)
            install.release = CountDownLatch(1)
            val run = async(Dispatchers.IO) { texts.sync() }
            assertTrue(install.arrived!!.await(10, TimeUnit.SECONDS))
            pair(line, token = other.token, to = other, pairedAt = base + 6_000)
            install.arrived = null
            install.release!!.countDown()
            val after = run.await()
            install.release = null

            assertEquals(1, install.textBodies.size)
            assertTrue(other.textBodies.isEmpty())
            assertEquals(TextRunState.NEW_LINE, after.lastRun)
            assertFalse(after.consent)
            assertEquals(TextRunState.NEW_LINE, texts.sync().lastRun)
            assertTrue(other.textBodies.isEmpty())

            // Turned on for the new install: only texts from then on go to it.
            clock.set(base + 7_000)
            assertTrue(texts.turnOn())
            source.put(row(4, 8_000))
            clock.set(base + 9_000)
            texts.sync()
            assertEquals(listOf(4L), heldIds(other))
            assertEquals(1, install.textBodies.size)
        } finally {
            other.close()
        }
    }

    /**
     * A check-in noting the door off lands while the text with [shutWhileSending] is out, in
     * batches of [batch]. Nothing more is read or sent in that run, the text's late answer is
     * not recorded, and a door-on check-in resumes without loss or duplicates.
     */
    private fun aShutoffWhileSending(batch: Int, shutWhileSending: Long, rows: LongRange = 1L..3L) = runBlocking {
        val texts = engine(batchSize = batch)
        texts.turnOn()
        for (id in rows) source.put(row(id, id * 1_000))
        clock.set(base + 10_000)
        install.textsDoor = false
        var queriesAtShutoff = -1
        install.onText = { body ->
            if (JsonCodec.parseObject(body).stringOrNull("provider_id")!!.startsWith("$shutWhileSending.")) {
                runBlocking { coordinator().checkIn(CheckInTrigger.SCHEDULED) }
                queriesAtShutoff = source.queries.get()
            }
        }
        val stopped = texts.sync()
        install.onText = null
        assertEquals(false, savedTextsDoor())
        assertEquals("no query after the shutoff", queriesAtShutoff, source.queries.get())
        assertEquals((rows.first..shutWhileSending).toList(), sentIds())
        assertEquals(TextRunState.HELD, stopped.lastRun)
        assertEquals("door_off", stopped.lastRunResult)
        assertEquals("the answer that came back after the shutoff is not recorded", shutWhileSending - rows.first, stopped.acknowledgedTotal)
        texts.sync()
        assertEquals(queriesAtShutoff, source.queries.get())

        install.textsDoor = true
        coordinator().checkIn(CheckInTrigger.SCHEDULED)
        val resumed = texts.sync()
        assertEquals(TextRunState.CAPTURING, resumed.lastRun)
        assertEquals(rows.toList(), heldIds())
        assertEquals("sent again with the same request", 1, install.requestIdsFor("$shutWhileSending.").size)
        assertEquals(rows.count().toLong(), resumed.acknowledgedTotal)
        assertEquals(0L, resumed.pending)
    }

    @Test
    fun aShutoffOnTheOnlyTextOfABatchReadsNothingMore() = aShutoffWhileSending(batch = 1, shutWhileSending = 1)

    @Test
    fun aShutoffOnTheLastTextOfABatchReadsNothingAtTheBoundary() = aShutoffWhileSending(batch = 2, shutWhileSending = 2)

    @Test
    fun aShutoffOnTheLastTextOfTheRunReadsNoWaitingCount() = aShutoffWhileSending(batch = 5, shutWhileSending = 3)

    @Test
    fun aShutoffWithTheRestOfTheBatchAlreadyHandledReadsNothingMore() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        // A send still going out keeps the row bookmark below it, so text 11, sent now, is
        // read again (already handled) once text 10 finishes with its old time.
        source.put(row(10, 1_000, SmsRow.TYPE_OUTBOX))
        source.put(row(11, 2_000))
        clock.set(base + 5_000)
        texts.sync()
        assertEquals(listOf(11L), sentIds())

        source.put(row(10, 1_000, SmsRow.TYPE_SENT))
        install.textsDoor = false
        var queriesAtShutoff = -1
        install.onText = { body ->
            if (JsonCodec.parseObject(body).stringOrNull("provider_id")!!.startsWith("10.")) {
                runBlocking { coordinator().checkIn(CheckInTrigger.SCHEDULED) }
                queriesAtShutoff = source.queries.get()
            }
        }
        val stopped = texts.sync()
        install.onText = null
        assertEquals(listOf(11L, 10L), sentIds())
        assertEquals("no query after the shutoff, past the handled row too", queriesAtShutoff, source.queries.get())
        assertEquals("door_off", stopped.lastRunResult)

        install.textsDoor = true
        coordinator().checkIn(CheckInTrigger.SCHEDULED)
        assertEquals(TextRunState.CAPTURING, texts.sync().lastRun)
        assertEquals(listOf(10L, 11L), heldIds())
        assertEquals(1, install.requestIdsFor("10.").size)
    }

    @Test
    fun turningTextsOffBeforeTheNextSubmissionSendsAndReadsNothingMore() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        for (id in 1L..3L) source.put(row(id, id * 1_000))
        clock.set(base + 5_000)
        // Turned off while text 1 is out: its answer, the next send and every later query are refused.
        var queriesAtTurnOff = -1
        install.onText = { body ->
            if (JsonCodec.parseObject(body).stringOrNull("provider_id")!!.startsWith("1.")) {
                texts.turnOff()
                queriesAtTurnOff = source.queries.get()
            }
        }
        val after = texts.sync()
        install.onText = null
        assertEquals(listOf(1L), sentIds())
        assertEquals(queriesAtTurnOff, source.queries.get())
        assertFalse(after.consent)
        assertEquals(TextRunState.CONSENT_OFF, after.lastRun)
        assertNull("the late answer was not saved under the old consent", after.marks)
        assertEquals(0L, after.acknowledgedTotal)
        texts.sync()
        assertEquals(1, install.textBodies.size)
        assertEquals(queriesAtTurnOff, source.queries.get())
    }

    @Test
    fun turningTextsOffDuringABatchQuerySendsNothing() = runBlocking {
        val texts = engine(batchSize = 5)
        texts.turnOn()
        for (id in 1L..3L) source.put(row(id, id * 1_000))
        clock.set(base + 5_000)
        val queriesBefore = source.queries.get()
        var queriesAtTurnOff = -1
        source.onQuery = { n ->
            // The first query of the run (late rows) is answered, but capture is off by then.
            if (queriesAtTurnOff < 0 && n == queriesBefore + 1) {
                texts.turnOff()
                queriesAtTurnOff = n
            }
        }
        val after = texts.sync()
        source.onQuery = null
        assertTrue(install.textBodies.isEmpty())
        assertEquals("nothing is read after the query under way", queriesAtTurnOff, source.queries.get())
        assertEquals(TextRunState.CONSENT_OFF, after.lastRun)
    }

    @Test
    fun aShutoffNotedDuringABoundaryQueryEndsTheRunThere() = runBlocking {
        val texts = engine(batchSize = 2)
        texts.turnOn()
        for (id in 1L..4L) source.put(row(id, id * 1_000))
        clock.set(base + 5_000)
        install.textsDoor = false
        var sentBefore = -1
        var queriesAtShutoff = -1
        source.onQuery = { n ->
            // After the first batch is sent, the next query is the boundary's lowest-new-ID query.
            if (queriesAtShutoff < 0 && install.textBodies.size == 2) {
                sentBefore = install.textBodies.size
                runBlocking { coordinator().checkIn(CheckInTrigger.SCHEDULED) }
                queriesAtShutoff = n
            }
        }
        val stopped = texts.sync()
        source.onQuery = null
        assertEquals(2, sentBefore)
        assertEquals(listOf(1L, 2L), sentIds())
        assertEquals(queriesAtShutoff, source.queries.get())
        assertEquals("door_off", stopped.lastRunResult)

        install.textsDoor = true
        coordinator().checkIn(CheckInTrigger.SCHEDULED)
        texts.sync()
        assertEquals(listOf(1L, 2L, 3L, 4L), heldIds())
        assertEquals(4, install.textBodies.size)
    }

    /**
     * A reboot as the saved files see it: the process and everything in memory are gone, and new
     * objects read the same app-private directory.
     */
    private fun reboot(): TextCaptureEngine {
        pairing = AppPrivateStore(dir, SecretKeyTokenCipher(key))
        return engine()
    }

    /** What the persisted check-in job does with texts, and whether it then watches the store. */
    private suspend fun jobRun(texts: TextCaptureEngine): Boolean = keepsWatching(texts.sync(), texts.canRead())

    @Test
    fun afterARebootCaptureResumesForwardOnlyWithTheSameBookmarksAndRequestIds() = runBlocking {
        source.put(row(1, -5_000)) // On the phone before consent.
        val first = engine()
        first.turnOn()
        source.put(row(2, 1_000))
        source.put(row(3, 2_000))
        install.mode = "drop"
        install.modeFor = "3."
        clock.set(base + 3_000)
        first.sync()
        val saved = first.state.value
        val requestBefore = install.requestIdsFor("3.")

        source.put(row(4, 60_000, SmsRow.TYPE_SENT)) // Finished while no run was going.
        clock.set(base + 120_000)
        install.mode = "normal"
        install.modeFor = null

        val after = reboot()
        assertEquals("starting up changes nothing saved", saved, after.state.value)
        assertTrue(jobRun(after))
        assertEquals(listOf(2L, 3L, 4L), heldIds())
        assertEquals("the retry is the same request", requestBefore, install.requestIdsFor("3."))
        assertEquals("the acknowledged text is not sent again", 1, sentIds().count { it == 2L })
        assertFalse("nothing from before consent", 1L in sentIds())
        assertEquals(saved.consentAtMs, after.state.value.consentAtMs)

        val sends = install.textBodies.size
        assertTrue(jobRun(reboot()))
        assertEquals(sends, install.textBodies.size)
    }

    @Test
    fun aRebootWithTextsTurnedOffReadsSendsAndWatchesNothing() = runBlocking {
        val first = engine()
        first.turnOn()
        first.turnOff()
        source.put(row(1, 1_000))
        val queries = source.queries.get()

        assertFalse(jobRun(reboot()))
        assertEquals(queries, source.queries.get())
        assertTrue(install.textBodies.isEmpty())
    }

    @Test
    fun aRebootWithSmsAccessGoneKeepsTheBookmarksAndReadsNothingUntilItIsBack() = runBlocking {
        val first = engine()
        first.turnOn()
        source.put(row(1, 1_000))
        clock.set(base + 5_000)
        first.sync()
        val marks = first.state.value.marks
        source.put(row(2, 2_000))
        source.readable = false
        val queries = source.queries.get()

        val after = reboot()
        assertFalse(jobRun(after))
        assertEquals(TextRunState.NO_PERMISSION, after.state.value.lastRun)
        assertEquals(marks, after.state.value.marks)
        assertEquals(queries, source.queries.get())

        source.readable = true
        assertTrue(jobRun(after))
        assertEquals(listOf(1L, 2L), sentIds())
    }

    /** Android refuses the read although the grant still reads as held. */
    @Test
    fun aReadRefusedAtAnyQueryOfAResumedRunStopsCleanlyAndLaterSendsEachTextOnce() = runBlocking {
        fun saveBeforeReboot() {
            source.put(row(1, -5_000))
            clock.set(base)
            engine().turnOn()
            source.put(row(2, 1_000))
            source.put(row(3, 2_000))
            source.put(row(4, 3_000))
            clock.set(base + 5_000)
        }
        saveBeforeReboot()
        val start = source.queries.get()
        reboot().sync()
        val queriesInAWholeRun = source.queries.get() - start
        assertTrue(queriesInAWholeRun >= 6)

        for (refused in 1..queriesInAWholeRun) {
            source.onQuery = null
            tearDown()
            source.clear()
            setUp()
            saveBeforeReboot()
            val after = reboot()
            val saved = after.state.value
            val from = source.queries.get()
            source.onQuery = { n -> if (n - from >= refused) throw SecurityException("Invented refusal") }

            assertFalse("query $refused: not watched after a refused read", jobRun(after))
            val stopped = after.state.value
            assertEquals("query $refused", TextRunState.NO_PERMISSION, stopped.lastRun)
            assertTrue("query $refused: consent stays", stopped.consent)
            assertEquals("query $refused", saved.consentAtMs, stopped.consentAtMs)
            assertTrue("query $refused: bookmarks never go back", stopped.marks!!.dateMark >= saved.marks!!.dateMark)
            assertTrue("query $refused", stopped.marks!!.rowMark >= saved.marks!!.rowMark)
            assertEquals("query $refused: nothing is read after the refusal", from + refused, source.queries.get())

            source.onQuery = null
            assertTrue("query $refused", jobRun(after))
            assertEquals("query $refused", listOf(2L, 3L, 4L), heldIds())
            assertEquals("query $refused: each text sent once", 3, install.textBodies.size)
        }
    }

    @Test
    fun aRefusedFirstReadBeforeAnyBookmarkStillStartsAtConsentLater() = runBlocking {
        pair(line, textsDoor = null)
        source.put(row(1, -5_000))
        engine().turnOn() // No door reading yet, so no bookmark is set.
        pair(line, textsDoor = true)
        source.put(row(2, 1_000))
        clock.set(base + 5_000)
        val after = reboot()
        source.onQuery = { throw SecurityException("Invented refusal") }
        assertFalse(jobRun(after))
        assertNull(after.state.value.marks)
        assertEquals(base, after.state.value.consentAtMs)

        source.onQuery = null
        assertTrue(jobRun(after))
        assertEquals(listOf(2L), sentIds())
    }
}
