package com.diligentcommunications.phone.wire

/**
 * Minimal, strict RFC 8259 JSON encoder/decoder with zero third-party dependencies.
 * Keeps error messages free of raw input so secrets are never echoed into exceptions or logs.
 */
sealed interface JsonValue {
    data class Obj(val fields: Map<String, JsonValue>) : JsonValue
    data class Arr(val items: List<JsonValue>) : JsonValue
    data class Str(val value: String) : JsonValue
    data class Num(val raw: String) : JsonValue {
        fun asLongOrNull(): Long? = raw.toLongOrNull()
        fun asIntOrNull(): Int? = raw.toIntOrNull()
    }
    data class Bool(val value: Boolean) : JsonValue
    data object Null : JsonValue
}

class JsonFormatException(message: String) : IllegalArgumentException(message)

object JsonCodec {
    private const val MAX_DEPTH = 32

    fun encode(value: JsonValue): String {
        val sb = StringBuilder(128)
        writeValue(value, sb)
        return sb.toString()
    }

    fun obj(vararg pairs: Pair<String, JsonValue?>): JsonValue.Obj {
        val map = LinkedHashMap<String, JsonValue>()
        for ((k, v) in pairs) {
            if (v != null) {
                map[k] = v
            }
        }
        return JsonValue.Obj(map)
    }

    fun parseObject(text: String): JsonValue.Obj {
        val parser = Parser(text)
        val parsed = parser.parseRoot()
        return parsed as? JsonValue.Obj
            ?: throw JsonFormatException("Expected a JSON object.")
    }

    private fun writeValue(value: JsonValue, sb: StringBuilder) {
        when (value) {
            is JsonValue.Obj -> {
                sb.append('{')
                var first = true
                for ((k, v) in value.fields) {
                    if (!first) sb.append(',')
                    first = false
                    writeString(k, sb)
                    sb.append(':')
                    writeValue(v, sb)
                }
                sb.append('}')
            }
            is JsonValue.Arr -> {
                sb.append('[')
                value.items.forEachIndexed { index, item ->
                    if (index > 0) sb.append(',')
                    writeValue(item, sb)
                }
                sb.append(']')
            }
            is JsonValue.Str -> writeString(value.value, sb)
            is JsonValue.Num -> sb.append(value.raw)
            is JsonValue.Bool -> sb.append(if (value.value) "true" else "false")
            JsonValue.Null -> sb.append("null")
        }
    }

    private fun writeString(text: String, sb: StringBuilder) {
        sb.append('"')
        for (ch in text) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u")
                        sb.append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    private class Parser(private val input: String) {
        private var pos = 0

        fun parseRoot(): JsonValue {
            skipWhitespace()
            if (pos >= input.length) {
                throw JsonFormatException("Empty JSON payload.")
            }
            val value = parseValue(0)
            skipWhitespace()
            if (pos != input.length) {
                throw JsonFormatException("Unexpected trailing JSON content.")
            }
            return value
        }

        private fun parseValue(depth: Int): JsonValue {
            if (depth > MAX_DEPTH) {
                throw JsonFormatException("JSON nesting exceeds limit.")
            }
            skipWhitespace()
            if (pos >= input.length) {
                throw JsonFormatException("Unexpected end of JSON payload.")
            }
            return when (input[pos]) {
                '{' -> parseObject(depth + 1)
                '[' -> parseArray(depth + 1)
                '"' -> JsonValue.Str(parseString())
                't' -> parseLiteral("true", JsonValue.Bool(true))
                'f' -> parseLiteral("false", JsonValue.Bool(false))
                'n' -> parseLiteral("null", JsonValue.Null)
                '-', in '0'..'9' -> JsonValue.Num(parseNumber())
                else -> throw JsonFormatException("Unexpected JSON token.")
            }
        }

        private fun parseObject(depth: Int): JsonValue.Obj {
            pos++ // '{'
            skipWhitespace()
            val fields = LinkedHashMap<String, JsonValue>()
            if (peek('}')) {
                pos++
                return JsonValue.Obj(fields)
            }
            while (true) {
                skipWhitespace()
                if (!peek('"')) {
                    throw JsonFormatException("Expected JSON object key.")
                }
                val key = parseString()
                skipWhitespace()
                expect(':')
                val value = parseValue(depth)
                fields[key] = value
                skipWhitespace()
                when {
                    peek(',') -> pos++
                    peek('}') -> {
                        pos++
                        return JsonValue.Obj(fields)
                    }
                    else -> throw JsonFormatException("Expected ',' or '}' in JSON object.")
                }
            }
        }

        private fun parseArray(depth: Int): JsonValue.Arr {
            pos++ // '['
            skipWhitespace()
            val items = ArrayList<JsonValue>()
            if (peek(']')) {
                pos++
                return JsonValue.Arr(items)
            }
            while (true) {
                items.add(parseValue(depth))
                skipWhitespace()
                when {
                    peek(',') -> pos++
                    peek(']') -> {
                        pos++
                        return JsonValue.Arr(items)
                    }
                    else -> throw JsonFormatException("Expected ',' or ']' in JSON array.")
                }
            }
        }

        private fun parseString(): String {
            expect('"')
            val sb = StringBuilder()
            while (pos < input.length) {
                val ch = input[pos++]
                when {
                    ch == '"' -> return sb.toString()
                    ch == '\\' -> {
                        if (pos >= input.length) {
                            throw JsonFormatException("Incomplete JSON escape sequence.")
                        }
                        when (val esc = input[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > input.length) {
                                    throw JsonFormatException("Incomplete unicode escape.")
                                }
                                val hex = input.substring(pos, pos + 4)
                                val code = hex.toIntOrNull(16)
                                    ?: throw JsonFormatException("Invalid unicode escape.")
                                pos += 4
                                sb.append(code.toChar())
                            }
                            else -> throw JsonFormatException("Unsupported JSON escape.")
                        }
                    }
                    ch.code < 0x20 -> throw JsonFormatException("Unescaped control character in JSON string.")
                    else -> sb.append(ch)
                }
            }
            throw JsonFormatException("Unterminated JSON string.")
        }

        private fun parseNumber(): String {
            val start = pos
            if (peek('-')) pos++
            if (pos >= input.length) throw JsonFormatException("Malformed JSON number.")
            if (input[pos] == '0') {
                pos++
            } else if (input[pos] in '1'..'9') {
                while (pos < input.length && input[pos] in '0'..'9') pos++
            } else {
                throw JsonFormatException("Malformed JSON number.")
            }
            if (peek('.')) {
                pos++
                val fracStart = pos
                while (pos < input.length && input[pos] in '0'..'9') pos++
                if (pos == fracStart) throw JsonFormatException("Malformed JSON fraction.")
            }
            if (peek('e') || peek('E')) {
                pos++
                if (peek('+') || peek('-')) pos++
                val expStart = pos
                while (pos < input.length && input[pos] in '0'..'9') pos++
                if (pos == expStart) throw JsonFormatException("Malformed JSON exponent.")
            }
            return input.substring(start, pos)
        }

        private fun parseLiteral(expected: String, value: JsonValue): JsonValue {
            if (!input.regionMatches(pos, expected, 0, expected.length)) {
                throw JsonFormatException("Malformed JSON literal.")
            }
            pos += expected.length
            return value
        }

        private fun skipWhitespace() {
            while (pos < input.length) {
                when (input[pos]) {
                    ' ', '\t', '\r', '\n' -> pos++
                    else -> return
                }
            }
        }

        private fun peek(expected: Char): Boolean = pos < input.length && input[pos] == expected

        private fun expect(expected: Char) {
            if (!peek(expected)) {
                throw JsonFormatException("Malformed JSON syntax.")
            }
            pos++
        }
    }
}

fun JsonValue.Obj.stringOrNull(key: String): String? =
    (fields[key] as? JsonValue.Str)?.value

fun JsonValue.Obj.boolOrNull(key: String): Boolean? =
    (fields[key] as? JsonValue.Bool)?.value

fun JsonValue.Obj.intOrNull(key: String): Int? =
    (fields[key] as? JsonValue.Num)?.asIntOrNull()

fun JsonValue.Obj.longOrNull(key: String): Long? =
    (fields[key] as? JsonValue.Num)?.asLongOrNull()

fun JsonValue.Obj.objOrNull(key: String): JsonValue.Obj? =
    fields[key] as? JsonValue.Obj
