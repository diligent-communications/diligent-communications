package com.diligentcommunications.phone.wire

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
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

interface CaptureTransport {
    suspend fun finishPairing(origin: InstallOrigin, code: String): PairFinishResult
    suspend fun sendReport(origin: InstallOrigin, token: String, payload: CaptureReportPayload): CaptureReportResult
}

/**
 * OkHttp transport for Diligent capture operations.
 * - Never follows HTTP or HTTPS redirects.
 * - Enforces Diligent's 65,536-byte request body cap before sending.
 * - Supports cooperative coroutine cancellation via OkHttp Call.cancel().
 * - Never embeds pairing codes or device tokens in error strings.
 * - Never resends a pairing request by itself.
 */
class OkHttpCaptureTransport(
    client: OkHttpClient = defaultClient(),
) : CaptureTransport {

    private val client: OkHttpClient = client.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    // A one-time pairing code is sent once. OkHttp otherwise resends a request on its own after
    // some connection failures (such as a stale pooled connection), which could replay the code.
    private val pairingClient: OkHttpClient = this.client.newBuilder()
        .retryOnConnectionFailure(false)
        .build()

    override suspend fun finishPairing(origin: InstallOrigin, code: String): PairFinishResult {
        val bodyBytes = CaptureWireParser.encodePairFinishRequest(code).toByteArray(Charsets.UTF_8)
        if (bodyBytes.size > CaptureContractLimits.MAX_BODY_BYTES) {
            return PairFinishResult.InvalidInput("Pairing request exceeds Diligent's body size limit.")
        }
        val request = Request.Builder()
            .url(origin.operationUrl("capture_pair_finish"))
            .header("Accept", "application/json")
            .post(bodyBytes.toRequestBody(JSON_MEDIA_TYPE))
            .build()

        return when (val http = execute(request, pairingClient)) {
            HttpOutcome.Cancelled -> PairFinishResult.Cancelled
            HttpOutcome.RedirectRefused -> PairFinishResult.RedirectRefused
            is HttpOutcome.NetworkFailure -> PairFinishResult.NetworkError(http.message)
            is HttpOutcome.Body -> {
                if (http.statusCode >= 500 && http.text.isBlank()) {
                    PairFinishResult.Unavailable("Diligent returned HTTP ${http.statusCode}.")
                } else {
                    CaptureWireParser.parsePairFinishResponse(http.text)
                }
            }
        }
    }

    override suspend fun sendReport(
        origin: InstallOrigin,
        token: String,
        payload: CaptureReportPayload,
    ): CaptureReportResult {
        val bodyBytes = payload.encodeJson().toByteArray(Charsets.UTF_8)
        if (bodyBytes.size > CaptureContractLimits.MAX_BODY_BYTES) {
            return CaptureReportResult.InvalidInput("Check-in payload exceeds Diligent's body size limit.")
        }
        val request = Request.Builder()
            .url(origin.operationUrl("capture_report"))
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .post(bodyBytes.toRequestBody(JSON_MEDIA_TYPE))
            .build()

        return when (val http = execute(request)) {
            HttpOutcome.Cancelled -> CaptureReportResult.Cancelled
            HttpOutcome.RedirectRefused -> CaptureReportResult.RedirectRefused
            is HttpOutcome.NetworkFailure -> CaptureReportResult.NetworkError(http.message)
            is HttpOutcome.Body -> {
                if (http.statusCode >= 500 && http.text.isBlank()) {
                    CaptureReportResult.Unavailable("Diligent returned HTTP ${http.statusCode}.")
                } else {
                    CaptureWireParser.parseCaptureReportResponse(http.text)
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

    private suspend fun execute(request: Request, via: OkHttpClient = client): HttpOutcome {
        val call = via.newCall(request)
        return try {
            suspendCancellableCoroutine { cont ->
                cont.invokeOnCancellation {
                    call.cancel()
                }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        if (!cont.isActive) return
                        if (call.isCanceled()) {
                            cont.resume(HttpOutcome.Cancelled)
                        } else {
                            cont.resume(HttpOutcome.NetworkFailure(sanitizeNetworkError(e)))
                        }
                    }

                    override fun onResponse(call: Call, response: Response) {
                        response.use { res ->
                            if (!cont.isActive) return
                            if (res.code in 300..399) {
                                cont.resume(HttpOutcome.RedirectRefused)
                                return
                            }
                            val text = readBoundedBody(res)
                            cont.resume(HttpOutcome.Body(res.code, text))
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
            name.contains("UnknownHost", ignoreCase = true) ->
                "Could not resolve the Diligent install address."
            name.contains("Timeout", ignoreCase = true) ->
                "The connection to Diligent timed out."
            name.contains("SSL", ignoreCase = true) || name.contains("Cert", ignoreCase = true) ->
                "Could not establish a secure HTTPS connection to Diligent."
            name.contains("Connect", ignoreCase = true) ->
                "Could not connect to the Diligent install."
            else -> "Network request to Diligent failed."
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private const val MAX_RESPONSE_BYTES = 262_144

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .build()
    }
}
