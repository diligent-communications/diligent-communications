package com.diligentcommunications.phone.wire

import com.diligentcommunications.phone.texts.OutboundAnswer
import com.diligentcommunications.phone.texts.OutboundJob
import com.diligentcommunications.phone.texts.PendingJob
import com.diligentcommunications.phone.texts.ReceiptPart
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CopyOnWriteArrayList

/** The OkHttp outbound client against an HTTP server shaped like the Host's sms-device operations. */
class OutboundHttpClientTest {
    private data class Received(val method: String, val path: String, val authorization: String?, val body: String)

    private val received = CopyOnWriteArrayList<Received>()
    private val answers = java.util.concurrent.ConcurrentHashMap<String, Pair<Int, String>>()
    private lateinit var socket: ServerSocket
    @Volatile private var running = true

    private val origin get() = InstallOrigin.parse("http://127.0.0.1:${socket.localPort}", allowLoopbackHttp = true).getOrThrow()

    private val jobJson = """{"intent":"intent664","line":"line664","phone":"phone664","sender_binding":"binding664","accepted_at":"2026-12-23T10:00:00.000Z","attempt":"attempt664","retry_of":null,"claimed_at":"2026-12-23T10:01:00.000Z","expires_at":"2026-12-23T10:15:00.000Z","to":"+13605550131","parts":["The plans are attached."]}"""

    @Before
    fun setUp() {
        answers["text_send_pending"] = 200 to """{"result":"listed","description":"The waiting texts were listed.","jobs":[{"intent":"intent664","attempt":"intent664","accepted_at":"2026-12-23T10:00:00.000Z"}]}"""
        answers["text_send_reserve"] = 200 to """{"result":"reserved","description":"The exact payload was reserved.","expires_at":"2026-12-23T10:15:00.000Z"}"""
        answers["text_send_read"] = 200 to """{"result":"read","description":"The exact reserved payload was read.","job":$jobJson}"""
        answers["text_send_ack"] = 200 to """{"result":"adopted","description":"The saved payload was adopted."}"""
        answers["text_send_claim"] = 200 to """{"result":"claimed","description":"The submission journal was claimed."}"""
        answers["text_send_handoff"] = 200 to """{"result":"handed_off","description":"The one carrier handoff was recorded."}"""
        answers["text_send_settle"] = 200 to """{"result":"settled","description":"The evidence was settled.","state":"sent"}"""
        answers["text_send_disposition"] = 200 to """{"result":"kept","description":"The saved copy is still useful."}"""
        socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        Thread {
            while (running) {
                val client = try {
                    socket.accept()
                } catch (_: SocketException) {
                    break
                }
                try {
                    serve(client)
                } catch (_: Exception) {
                } finally {
                    try { client.close() } catch (_: Exception) {}
                }
            }
        }.apply { isDaemon = true; start() }
    }

    @After
    fun tearDown() {
        running = false
        socket.close()
    }

    private fun serve(client: Socket) {
        val input = BufferedInputStream(client.getInputStream())
        val head = ByteArrayOutputStream()
        var tail = 0
        while (tail != 0x0d0a0d0a) {
            val b = input.read()
            if (b == -1) return
            head.write(b)
            tail = (tail shl 8) or b
        }
        val lines = head.toString(Charsets.ISO_8859_1.name()).split("\r\n").filter { it.isNotEmpty() }
        val first = lines[0].split(" ")
        val method = first[0]
        val path = first[1]
        val headers = lines.drop(1).associate {
            it.substringBefore(':').trim().lowercase() to it.substringAfter(':').trim()
        }
        val length = headers["content-length"]?.toIntOrNull() ?: 0
        val body = ByteArray(length)
        var read = 0
        while (read < length) {
            val n = input.read(body, read, length - read)
            if (n <= 0) break
            read += n
        }
        val name = path.removePrefix("/api/")
        received.add(Received(method, path, headers["authorization"], String(body, 0, read, Charsets.UTF_8)))
        val (status, responseBody) = answers[name] ?: (404 to "Not found.")
        val bytes = responseBody.toByteArray(Charsets.UTF_8)
        val reason = when (status) { 200 -> "OK"; 302 -> "Found"; 503 -> "Service Unavailable"; else -> "Not Found" }
        val response = buildString {
            append("HTTP/1.1 $status $reason\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ${bytes.size}\r\n")
            append("Connection: close\r\n")
            append("\r\n")
        }.toByteArray(Charsets.ISO_8859_1)
        val out = client.getOutputStream()
        out.write(response)
        if (bytes.isNotEmpty()) out.write(bytes)
        out.flush()
    }

    private fun bodies(name: String) = received.filter { it.path == "/api/$name" }.map { it.body }

    @Test
    fun pendingListsAndInterpretsOneEligibleJob() = runBlocking {
        val transport = OkHttpOutboundTransport()
        val result = transport.pending(origin, "dld_invented_token")
        assertTrue(result is OutboundAnswer.Ok)
        val jobs = (result as OutboundAnswer.Ok).value
        assertEquals(listOf(PendingJob("intent664", "intent664", "2026-12-23T10:00:00.000Z")), jobs)
        val sent = received.single()
        assertEquals("POST", sent.method)
        assertEquals("/api/text_send_pending", sent.path)
        assertEquals("Bearer dld_invented_token", sent.authorization)
        assertEquals("{}", sent.body)
        assertFalse(sent.body.contains("request_id"))
    }

    @Test
    fun everyMutationCarriesOneStableRequestIdentityAndReadsItsTypedResult() = runBlocking {
        val transport = OkHttpOutboundTransport()
        assertEquals(OutboundAnswer.Ok(Unit), transport.reserve(origin, "dld_t", "intent664", "intent664"))
        assertEquals(OutboundAnswer.Ok(Unit), transport.reserve(origin, "dld_t", "intent664", "intent664"))
        val read = transport.read(origin, "dld_t", "intent664", "intent664")
        assertTrue(read is OutboundAnswer.Ok)
        val job: OutboundJob = (read as OutboundAnswer.Ok).value
        assertEquals("intent664", job.intent)

        val ack = transport.acknowledge(origin, "dld_t", job)
        val claim = transport.claim(origin, "dld_t", job.intent, job.attempt)
        val handoff = transport.handoff(origin, "dld_t", job.intent, job.attempt)
        val settle = transport.settle(origin, "dld_t", job.intent, job.attempt, job.phone, job.line,
            listOf(ReceiptPart(0, "sent", false)))
        assertTrue(ack is OutboundAnswer.Ok)
        assertTrue(claim is OutboundAnswer.Ok)
        assertTrue(handoff is OutboundAnswer.Ok)
        assertTrue(settle is OutboundAnswer.Ok)
        val settleBody = JsonCodec.parseObject(bodies("text_send_settle").last())
        assertTrue(settleBody.fields["evidence"] is JsonValue.Str)
        val evidence = JsonCodec.parseObject((settleBody.fields["evidence"] as JsonValue.Str).value)
        assertEquals("intent664", evidence.stringOrNull("intent"))
        assertEquals("attempt664", evidence.stringOrNull("attempt"))
        assertEquals("line664", evidence.stringOrNull("line"))
        assertEquals("phone664", evidence.stringOrNull("phone"))

        val reserveRequests = bodies("text_send_reserve")
        assertEquals(2, reserveRequests.size)
        val reserveId = JsonCodec.parseObject(reserveRequests[0]).stringOrNull("request_id")
        assertNotNull(reserveId)
        assertEquals(reserveId, JsonCodec.parseObject(reserveRequests[1]).stringOrNull("request_id"))
        assertTrue(reserveId!!.matches(Regex("^[A-Za-z0-9._:-]{8,100}$")))
        val mutationIds = listOf("text_send_reserve", "text_send_ack", "text_send_claim", "text_send_handoff", "text_send_settle")
            .map { JsonCodec.parseObject(bodies(it).last()).stringOrNull("request_id") }
        assertTrue(mutationIds.all { it != null })
        assertEquals(mutationIds.size, mutationIds.toSet().size)
        assertFalse(bodies("text_send_read").single().contains("request_id"))
    }

    @Test
    fun dispositionMapsKeptAndRetired() = runBlocking {
        val transport = OkHttpOutboundTransport()
        assertEquals(OutboundAnswer.Ok("keep"), transport.disposition(origin, "dld_t", "intent664", "intent664"))
        answers["text_send_disposition"] = 200 to """{"result":"retired","description":"The saved copy is no longer useful."}"""
        assertEquals(OutboundAnswer.Ok("retire"), transport.disposition(origin, "dld_t", "intent664", "intent664"))
        assertEquals("""{"intent":"intent664","attempt":"intent664"}""", bodies("text_send_disposition").first())
    }

    @Test
    fun hostUnavailableAndRefusalsAreTypedOutcomes() = runBlocking {
        val transport = OkHttpOutboundTransport()
        answers["text_send_pending"] = 200 to """{"result":"door_off","description":"The texts door is off for this device."}"""
        assertEquals(OutboundAnswer.Refused("door_off", "The texts door is off for this device."), transport.pending(origin, "dld_t"))
        answers["text_send_pending"] = 200 to """{"result":"unavailable","description":"The install is unavailable."}"""
        assertEquals(OutboundAnswer.Refused("unavailable", "The install is unavailable."), transport.pending(origin, "dld_t"))
        answers["text_send_pending"] = 200 to """{"result":"refused","description":"This phone cannot list text work now."}"""
        assertEquals(OutboundAnswer.Refused("refused", "This phone cannot list text work now."), transport.pending(origin, "dld_t"))
        answers["text_send_pending"] = 503 to ""
        assertEquals(OutboundAnswer.Unknown, transport.pending(origin, "dld_t"))
        answers["text_send_pending"] = 302 to ""
        assertEquals(OutboundAnswer.Unknown, transport.pending(origin, "dld_t"))
        answers["text_send_pending"] = 200 to "not json"
        assertEquals(OutboundAnswer.Unknown, transport.pending(origin, "dld_t"))
    }
}
