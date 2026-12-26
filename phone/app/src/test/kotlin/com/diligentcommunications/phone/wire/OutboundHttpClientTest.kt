package com.diligentcommunications.phone.wire

import com.diligentcommunications.phone.texts.OutboundAnswer
import com.diligentcommunications.phone.texts.OutboundJob
import com.diligentcommunications.phone.texts.PendingJob
import com.diligentcommunications.phone.texts.ReceiptPart
import com.diligentcommunications.phone.texts.OutboundEvidence
import com.diligentcommunications.phone.texts.exampleJob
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

    private val job = exampleJob()
    private val jobJson = JsonCodec.encode(job.encode())

    @Before
    fun setUp() {
        answers["text_send_pending"] = 200 to """{"result":"listed","protocol":2,"jobs":[{"intent":"intent664","attempt":"attempt664"}]}"""
        answers["text_send_read"] = 200 to """{"result":"read","job":$jobJson,"digest":"${job.digest()}"}"""
        answers["text_send_claim"] = 200 to """{"result":"claimed","intent":"intent664","attempt":"attempt664"}"""
        answers["text_send_settle"] = 200 to """{"result":"settled","state":"sent"}"""
        answers["text_send_disposition"] = 200 to """{"result":"kept","state":"claimed"}"""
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

    @Test fun exactJobAndDigestTravelThroughTheV2Door() = runBlocking {
        val transport = OkHttpOutboundTransport()
        val token = "dld_invented_token"
        assertEquals(OutboundAnswer.Ok(listOf(PendingJob(job.intent, job.attempt))), transport.pending(origin, token))
        assertEquals(OutboundAnswer.Ok(job), transport.read(origin, token, job.intent, job.attempt))
        assertEquals(OutboundAnswer.Ok(Unit), transport.claim(origin, token, job, 1))
        assertEquals(OutboundAnswer.Ok("sent"), transport.settle(origin, token,
            OutboundEvidence(job.intent, job.line, job.attempt, job.phone, listOf(ReceiptPart(0, "sent", false)))))
        assertEquals(OutboundAnswer.Ok("claimed"), transport.disposition(origin, token, job.intent, job.attempt))
        val claim = JsonCodec.parseObject(bodies("text_send_claim").single())
        assertEquals(2, claim.intOrNull("protocol"))
        assertEquals(1, claim.intOrNull("part_count"))
        assertEquals(job.digest(), claim.stringOrNull("digest"))
        assertNotNull(claim.stringOrNull("request_id"))
        assertTrue(received.all { it.method == "POST" && it.authorization == "Bearer $token" })
    }

    @Test fun refusesLegacyAndUnverifiedReplies() = runBlocking {
        val transport = OkHttpOutboundTransport()
        answers["text_send_pending"] = 200 to """{"result":"listed","jobs":[]}"""
        assertEquals(OutboundAnswer.Unknown, transport.pending(origin, "token"))
        answers["text_send_read"] = 200 to """{"result":"read","job":$jobJson,"digest":"wrong"}"""
        assertEquals(OutboundAnswer.Unknown, transport.read(origin, "token", job.intent, job.attempt))
        answers["text_send_claim"] = 503 to """{"result":"claimed","intent":"intent664","attempt":"attempt664"}"""
        assertEquals(OutboundAnswer.Unknown, transport.claim(origin, "token", job, 1))
        answers["text_send_claim"] = 200 to """{"result":"already_claimed","description":"Taken."}"""
        assertEquals(OutboundAnswer.Refused("already_claimed", "Taken."), transport.claim(origin, "token", job, 1))
    }
}
