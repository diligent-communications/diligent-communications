package com.diligentcommunications.phone.texts

import com.diligentcommunications.phone.wire.JsonCodec
import org.junit.Assert.*
import org.junit.Test

internal fun exampleJob() = OutboundJob("intent664", "line664", "phone664", "binding664",
    "2026-12-23T10:00:00.001Z", "attempt664", "2026-12-23T10:15:00.001Z", "+13605550131", "Meet at noon.")

class OutboundContractTest {
    @Test fun exactProtocolAndDigest() {
        val job = exampleJob()
        assertEquals(job, OutboundJob.parse(job.encode()))
        assertEquals("861abd2f16c1af92fb87526420338a780dd8ba72a9d12a67ce1aa4371180b449", job.digest())
        assertNull(OutboundJob.parse(JsonCodec.parseObject(JsonCodec.encode(job.encode()).replace("\"protocol\":2", "\"protocol\":1"))))
        assertNull(OutboundJob.parse(JsonCodec.parseObject(JsonCodec.encode(job.encode()).dropLast(1) + ",\"files\":[]}")))
    }

    @Test fun invalidNumberClockAndTextAreRejected() {
        val job = exampleJob()
        for (invalid in listOf(job.copy(to = "3605550131"), job.copy(expiresAt = "2026-12-23T10:15:00Z"),
            job.copy(text = "  \n"), job.copy(text = "é".repeat(1025)))) {
            assertNull(OutboundJob.parse(invalid.encode()))
        }
        assertNotNull(OutboundJob.parse(job.copy(text = "é".repeat(1024)).encode()))
    }
}
