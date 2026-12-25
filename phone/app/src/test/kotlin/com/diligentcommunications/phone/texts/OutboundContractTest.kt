package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.JsonCodec
import com.diligentcommunications.phone.wire.JsonValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * The two invented PDFs and the job below are the same ones the Host contract
 * test uses. [expectedAcknowledgement] is the digest the Host's
 * `acknowledgeSmsJob` computes for that job, so this proves the phone's JSON and
 * the install's agree byte for byte. The PDFs carry no real content.
 */
class OutboundContractTest {
    private val north = FilePart(
        name = "north-elevation.pdf",
        mime = "application/pdf",
        size = 617,
        digest = "c9c3f12614ac7800fa142ca74126103b163dc53404afed650e2a1d6c299019d3",
        data = "JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSA1IDAgUiA-PiA-PiAvQ29udGVudHMgNCAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA3MyA-PgpzdHJlYW0KQlQgL0YxIDEyIFRmIDI0IDE1MCBUZCAoTm9ydGggZWxldmF0aW9uKSBUaiAwIC0xOCBUZCAoU2hlZXQgMSBvZiAyKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4-CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCjAwMDAwMDAyNDEgMDAwMDAgbiAKMDAwMDAwMDM2NCAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDYgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjQzNAolJUVPRgo",
    )
    private val south = FilePart(
        name = "south-elevation.pdf",
        mime = "application/pdf",
        size = 617,
        digest = "c718eb0beade760f5256215291940f10e77d2afb98e6dd22a5e641c8fa96bf70",
        data = "JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSA1IDAgUiA-PiA-PiAvQ29udGVudHMgNCAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA3MyA-PgpzdHJlYW0KQlQgL0YxIDEyIFRmIDI0IDE1MCBUZCAoU291dGggZWxldmF0aW9uKSBUaiAwIC0xOCBUZCAoU2hlZXQgMiBvZiAyKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4-CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCjAwMDAwMDAyNDEgMDAwMDAgbiAKMDAwMDAwMDM2NCAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDYgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjQzNAolJUVPRgo",
    )

    private val expectedAcknowledgement = "55313f0075acb49905c82f080c6a46cf77d012cffc11dbdc04c9d6972c9ba689"

    private data class FilePart(val name: String, val mime: String, val size: Int, val digest: String, val data: String) {
        fun json(): String = """{"name":"$name","mime":"$mime","size":$size,"digest":"$digest","data":"$data"}"""
    }

    private fun jobJson(parts: String): String = """{"intent":"intent664","line":"line664","phone":"phone664","sender_binding":"binding664","accepted_at":"2026-12-23T10:00:00.000Z","attempt":"attempt664","retry_of":null,"claimed_at":"2026-12-23T10:01:00.000Z","expires_at":"2026-12-23T10:15:00.000Z","to":"+13605550131","parts":[$parts]}"""

    private fun parse(json: String): OutboundJob? = OutboundJob.parse(JsonCodec.parseObject(json))

    private fun words(text: String = "The plans are attached."): String = JsonCodec.encode(JsonValue.Str(text))

    @Test
    fun `a saved job keeps its exact order and acknowledges what the install reserved`() {
        val job = parse(jobJson("${words()},${north.json()},${south.json()}"))
        assertNotNull(job)
        assertEquals(listOf("The plans are attached."), job!!.words)
        assertEquals(listOf("north-elevation.pdf", "south-elevation.pdf"), job.files.map { it.name })
        assertEquals("The plans are attached.", job.text)
        assertEquals(expectedAcknowledgement, job.acknowledgement())

        // The saved object form reads back to the same digest.
        val saved = parse(JsonCodec.encode(job.encode()))
        assertNotNull(saved)
        assertEquals(expectedAcknowledgement, saved!!.acknowledgement())

        // One changed file, or their order, changes the acknowledgement.
        val reversed = parse(jobJson("${words()},${south.json()},${north.json()}"))
        assertNotEquals(expectedAcknowledgement, reversed!!.acknowledgement())
        val renamed = parse(jobJson("${words()},${north.json().replace("north-elevation.pdf", "changed.pdf")},${south.json()}"))
        assertNotEquals(expectedAcknowledgement, renamed!!.acknowledgement())
    }

    @Test
    fun `a job refuses every file that is not one allowed PDF and every out of order part`() {
        val good = north.json()
        val cases = listOf(
            good.replace("\"application/pdf\"", "\"image/png\""),
            good.replace(north.digest, "nothex"),
            good.replace("\"size\":617", "\"size\":618"),
            good.replace(north.data, north.data + "A"),
            good.replace("\"size\":617", "\"size\":9").replace(north.data,
                Base64.getUrlEncoder().withoutPadding().encodeToString("not a pdf".toByteArray())),
            good.replace("\"name\":\"north-elevation.pdf\"", "\"name\":\"bad\\nname.pdf\""),
            good.replace("\"mime\":\"application/pdf\",", ""),
        )
        for (bad in cases) {
            assertNull(bad.take(48), parse(jobJson("${words()},$bad")))
        }
        // Files follow the words, and no more than two travel.
        assertNull(parse(jobJson("${north.json()},${words()}")))
        assertNull(parse(jobJson("${words()},${north.json()},${south.json()},${north.json()}")))
        // An empty text needs a file; a file needs a whole job identity.
        assertNotNull(parse(jobJson(north.json())))
        assertNull(parse(jobJson("")))
        assertNull(parse(jobJson("${words()},${north.json()}").replace("\"phone\":\"phone664\",", "")))
    }

    @Test
    fun `the exact bytes of a file are checked against its size and digest before sending`() {
        val job = parse(jobJson("${words()},${north.json()}"))!!
        val bytes = job.files.single().bytesOrNull()
        assertNotNull(bytes)
        assertEquals(north.size, bytes!!.size)
        assertEquals(north.digest, sha256Hex(bytes))
        assertTrue(String(bytes, Charsets.US_ASCII).startsWith("%PDF-"))
    }

    @Test
    fun `a receipt names each part in order and an unknown outcome carries no part evidence`() {
        val parts = listOf(ReceiptPart(0, "sent", false), ReceiptPart(1, "unknown", false))
        val evidence = OutboundEvidence("intent664", "line664", "attempt664", "phone664", parts).encodeJson()
        assertEquals("""{"intent":"intent664","line":"line664","attempt":"attempt664","phone":"phone664","parts":[{"index":0,"send":"sent","delivery":false},{"index":1,"send":"unknown","delivery":false}]}""",
            evidence)
        val unknown = OutboundEvidence("intent664", "line664", "attempt664", "phone664", null).encodeJson()
        assertEquals("""{"intent":"intent664","line":"line664","attempt":"attempt664","phone":"phone664","parts":"not_submitted"}""",
            unknown)
    }
}
