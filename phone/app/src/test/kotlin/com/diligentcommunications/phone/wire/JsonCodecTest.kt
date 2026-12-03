package com.diligentcommunications.phone.wire

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class JsonCodecTest {

    @Test
    fun roundTripsNestedObjectWithEscapesAndUnicode() {
        val original = JsonCodec.obj(
            "text" to JsonValue.Str("Line 1\n\"quoted\" \\ tab\t\u0007 café"),
            "count" to JsonValue.Num("42"),
            "ok" to JsonValue.Bool(true),
            "off" to JsonValue.Bool(false),
            "empty" to JsonValue.Null,
            "nested" to JsonCodec.obj("key" to JsonValue.Str("val")),
        )
        val encoded = JsonCodec.encode(original)
        val decoded = JsonCodec.parseObject(encoded)

        assertEquals("Line 1\n\"quoted\" \\ tab\t\u0007 café", decoded.stringOrNull("text"))
        assertEquals(42, decoded.intOrNull("count"))
        assertEquals(true, decoded.boolOrNull("ok"))
        assertEquals(false, decoded.boolOrNull("off"))
        assertEquals(JsonValue.Null, decoded.fields["empty"])
        assertEquals("val", decoded.objOrNull("nested")?.stringOrNull("key"))
    }

    @Test
    fun malformedJsonExceptionNeverEchoesSecretPayload() {
        val fakeSecret = "dld_secret_value_should_not_appear"
        try {
            JsonCodec.parseObject("{\"token\":\"$fakeSecret\"")
            fail("Expected JsonFormatException")
        } catch (e: JsonFormatException) {
            assertFalse(e.message.orEmpty().contains(fakeSecret))
            assertTrue(e.message.orEmpty().isNotBlank())
        }
    }
}
