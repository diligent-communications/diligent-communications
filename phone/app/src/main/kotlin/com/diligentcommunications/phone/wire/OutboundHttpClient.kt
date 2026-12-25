package com.diligentcommunications.phone.wire

import com.diligentcommunications.phone.texts.OutboundAnswer
import com.diligentcommunications.phone.texts.OutboundJob
import com.diligentcommunications.phone.texts.OutboundOperations
import com.diligentcommunications.phone.texts.OutboundTransport
import com.diligentcommunications.phone.texts.PendingJob
import com.diligentcommunications.phone.texts.ReceiptPart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.security.MessageDigest
import kotlin.coroutines.resume

/**
 * OkHttp transport for the paired work line's outbound operations.
 * - Never follows HTTP or HTTPS redirects.
 * - Enforces Diligent's 65,536-byte request body cap before sending.
 * - Supports cooperative coroutine cancellation via OkHttp Call.cancel().
 * - Never embeds device tokens or text words in error strings.
 */
class OkHttpOutboundTransport(
    client: OkHttpClient = OkHttpCaptureTransport.defaultClient(),
) : OutboundTransport {
    private val client: OkHttpClient = client.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    override suspend fun pending(origin: InstallOrigin, token: String): OutboundAnswer<List<PendingJob>> =
        call(origin, token, OutboundOperations.PENDING, JsonCodec.obj()) { answer ->
            val items = (answer.fields["jobs"] as? JsonValue.Arr)?.items ?: return@call OutboundAnswer.Unknown
            val jobs = items.map { item ->
                val job = item as? JsonValue.Obj ?: return@call OutboundAnswer.Unknown
                val intent = job.stringOrNull("intent") ?: return@call OutboundAnswer.Unknown
                val attempt = job.stringOrNull("attempt") ?: return@call OutboundAnswer.Unknown
                val acceptedAt = job.stringOrNull("accepted_at") ?: return@call OutboundAnswer.Unknown
                PendingJob(intent, attempt, acceptedAt)
            }
            OutboundAnswer.Ok(jobs)
        }

    override suspend fun reserve(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<Unit> =
        call(origin, token, OutboundOperations.RESERVE,
            JsonCodec.obj("intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt))) {
            OutboundAnswer.Ok(Unit)
        }

    override suspend fun read(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<OutboundJob> =
        call(origin, token, OutboundOperations.READ,
            JsonCodec.obj("intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt))) { answer ->
            val job = answer.fields["job"] as? JsonValue.Obj ?: return@call OutboundAnswer.Unknown
            OutboundJob.parse(job)?.let { OutboundAnswer.Ok(it) } ?: OutboundAnswer.Unknown
        }

    override suspend fun acknowledge(origin: InstallOrigin, token: String, job: OutboundJob): OutboundAnswer<String> =
        call(origin, token, OutboundOperations.ACK, JsonCodec.obj(
            "intent" to JsonValue.Str(job.intent), "attempt" to JsonValue.Str(job.attempt),
            "digest" to JsonValue.Str(job.acknowledgement()),
        )) { answer -> OutboundAnswer.Ok(JsonCodec.encode(answer)) }

    override suspend fun claim(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String> =
        call(origin, token, OutboundOperations.CLAIM,
            JsonCodec.obj("intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt))) { answer ->
            OutboundAnswer.Ok(JsonCodec.encode(answer))
        }

    override suspend fun handoff(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String> =
        call(origin, token, OutboundOperations.HANDOFF,
            JsonCodec.obj("intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt))) { answer ->
            OutboundAnswer.Ok(JsonCodec.encode(answer))
        }

    override suspend fun settle(origin: InstallOrigin, token: String, intent: String, attempt: String, phone: String,
        line: String, parts: List<ReceiptPart>?): OutboundAnswer<String> {
        val evidence = parts?.let { list ->
            JsonCodec.encode(JsonCodec.obj(
                "intent" to JsonValue.Str(intent), "line" to JsonValue.Str(line),
                "attempt" to JsonValue.Str(attempt), "phone" to JsonValue.Str(phone),
                "parts" to JsonValue.Arr(list.map { part ->
                    JsonCodec.obj("index" to JsonValue.Num(part.index.toString()), "send" to JsonValue.Str(part.send),
                        "delivery" to JsonValue.Bool(part.delivery))
                }),
            ))
        }
        return call(origin, token, OutboundOperations.SETTLE, JsonCodec.obj(
            "intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt),
            "evidence" to evidence?.let { JsonValue.Str(it) },
        )) { answer -> OutboundAnswer.Ok(JsonCodec.encode(answer)) }
    }

    override suspend fun disposition(origin: InstallOrigin, token: String, intent: String, attempt: String): OutboundAnswer<String> =
        call(origin, token, OutboundOperations.DISPOSITION,
            JsonCodec.obj("intent" to JsonValue.Str(intent), "attempt" to JsonValue.Str(attempt))) { answer ->
            when (answer.stringOrNull("result")) {
                "kept" -> OutboundAnswer.Ok("keep")
                "retired" -> OutboundAnswer.Ok("retire")
                else -> OutboundAnswer.Unknown
            }
        }

    private suspend fun <T> call(origin: InstallOrigin, token: String, operation: String, body: JsonValue.Obj,
        read: (JsonValue.Obj) -> OutboundAnswer<T>): OutboundAnswer<T> {
        val fields = LinkedHashMap(body.fields)
        if (operation in REQUEST_ID_OPERATIONS) {
            val intent = (fields["intent"] as? JsonValue.Str)?.value ?: return OutboundAnswer.Unknown
            val attempt = (fields["attempt"] as? JsonValue.Str)?.value ?: return OutboundAnswer.Unknown
            fields["request_id"] = JsonValue.Str(requestIdFor(operation, intent, attempt))
        }
        val bodyBytes = JsonCodec.encode(JsonValue.Obj(fields)).toByteArray(Charsets.UTF_8)
        if (bodyBytes.size > MAX_BODY_BYTES) return OutboundAnswer.Unknown
        val request = Request.Builder()
            .url(origin.operationUrl(operation))
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .post(bodyBytes.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        return when (val http = execute(request)) {
            HttpOutcome.Cancelled, HttpOutcome.RedirectRefused -> OutboundAnswer.Unknown
            is HttpOutcome.NetworkFailure -> OutboundAnswer.Unknown
            is HttpOutcome.Body -> {
                if (http.statusCode >= 500 && http.text.isBlank()) {
                    OutboundAnswer.Unknown
                } else {
                    val answer = try {
                        JsonCodec.parseObject(http.text)
                    } catch (_: JsonFormatException) {
                        return OutboundAnswer.Unknown
                    }
                    val result = answer.stringOrNull("result") ?: return OutboundAnswer.Unknown
                    if (result in acceptedResults(operation)) read(answer)
                    else OutboundAnswer.Refused(result, answer.stringOrNull("description") ?: "")
                }
            }
        }
    }

    private sealed interface HttpOutcome {
        data class Body(val statusCode: Int, val text: String) : HttpOutcome
        data object RedirectRefused : HttpOutcome
        data class NetworkFailure(val message: String) : HttpOutcome
        data object Cancelled : HttpOutcome
    }

    private suspend fun execute(request: Request): HttpOutcome {
        val call = client.newCall(request)
        return try {
            suspendCancellableCoroutine { continuation ->
                continuation.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        if (!continuation.isActive) return
                        continuation.resume(if (call.isCanceled()) HttpOutcome.Cancelled
                        else HttpOutcome.NetworkFailure(sanitizeNetworkError(e)))
                    }

                    override fun onResponse(call: Call, response: Response) {
                        response.use { res ->
                            if (!continuation.isActive) return
                            if (res.code in 300..399) {
                                continuation.resume(HttpOutcome.RedirectRefused)
                                return
                            }
                            continuation.resume(HttpOutcome.Body(res.code, readBoundedBody(res)))
                        }
                    }
                })
            }
        } catch (_: CancellationException) {
            call.cancel()
            HttpOutcome.Cancelled
        }
    }

    private fun readBoundedBody(response: Response): String {
        val body = response.body ?: return ""
        val source = body.source()
        source.request(MAX_RESPONSE_BYTES + 1L)
        val buffer = source.buffer
        val byteCount = minOf(buffer.size, MAX_RESPONSE_BYTES.toLong())
        return buffer.clone().readByteString(byteCount).utf8()
    }

    private fun sanitizeNetworkError(error: IOException): String {
        val name = error.javaClass.simpleName
        return when {
            name.contains("UnknownHost", ignoreCase = true) -> "Could not resolve the Diligent install address."
            name.contains("Timeout", ignoreCase = true) -> "The connection to Diligent timed out."
            name.contains("SSL", ignoreCase = true) || name.contains("Cert", ignoreCase = true) ->
                "Could not establish a secure HTTPS connection to Diligent."
            name.contains("Connect", ignoreCase = true) -> "Could not connect to the Diligent install."
            else -> "Network request to Diligent failed."
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private const val MAX_BODY_BYTES = 65_536
        private const val MAX_RESPONSE_BYTES = 262_144

        // Each mutation of one attempt carries one stable request identity, so a
        // retry after a lost answer is the kept answer of the same request.
        private val REQUEST_ID_OPERATIONS = setOf(
            OutboundOperations.RESERVE,
            OutboundOperations.ACK,
            OutboundOperations.CLAIM,
            OutboundOperations.HANDOFF,
            OutboundOperations.SETTLE,
        )

        private fun acceptedResults(operation: String): Set<String> = when (operation) {
            OutboundOperations.PENDING -> setOf("listed")
            OutboundOperations.RESERVE -> setOf("reserved")
            OutboundOperations.READ -> setOf("read")
            OutboundOperations.ACK -> setOf("adopted")
            OutboundOperations.CLAIM -> setOf("claimed")
            OutboundOperations.HANDOFF -> setOf("handed_off")
            OutboundOperations.SETTLE -> setOf("settled")
            OutboundOperations.DISPOSITION -> setOf("kept", "retired")
            else -> emptySet()
        }

        private fun requestIdFor(operation: String, intent: String, attempt: String): String {
            val bytes = MessageDigest.getInstance("SHA-256").digest(
                "diligent-android-outbound-v1\u0000$operation\u0000$intent\u0000$attempt".toByteArray(Charsets.UTF_8),
            )
            val hex = bytes.joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
            return "android-$hex"
        }
    }
}
