package io.github.shuymn.chaldea.proxy

import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

internal data class Header(val name: String, val value: String)

internal class RequestException(val status: Int) : IOException("status $status")

internal class RequestHead(val method: String, val target: String, val headers: List<Header>) {
    fun values(name: String): List<String> =
        headers.filter { it.name.equals(name, ignoreCase = true) }.map(Header::value)

    fun lists(name: String, token: String): Boolean =
        values(name).any { value -> value.split(',').any { it.trim().equals(token, ignoreCase = true) } }
}

private const val MAX_HEAD_BYTES = 64 * 1024
private const val HEX = 16
private val CHUNK_SIZE = Regex("[0-9A-Fa-f]{1,8}")
private val TOKEN = Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]+")
private val TARGET = Regex("/[!-~]*")
private val VALUE = Regex("[\\t -~\\u0080-\\u00ff]*")

private class LineReader(private val input: InputStream) {
    private var remaining = MAX_HEAD_BYTES

    fun next(): String? {
        val line = StringBuilder()
        while (true) {
            val byte = input.read()
            if (byte < 0) {
                return if (line.isEmpty()) null else throw EOFException()
            }
            if (--remaining < 0) {
                throw RequestException(431)
            }
            if (byte == '\n'.code) {
                if (!line.endsWith('\r')) {
                    throw RequestException(400)
                }
                return line.dropLast(1).toString()
            }
            line.append(byte.toChar())
        }
    }
}

internal fun readRequestHead(input: InputStream): RequestHead? {
    val lines = LineReader(input)
    val (method, target, version) =
        (lines.next() ?: return null).split(' ').takeIf { it.size == 3 } ?: throw RequestException(400)
    if (!TOKEN.matches(method) || !TARGET.matches(target) || version != "HTTP/1.1") {
        throw RequestException(400)
    }
    val headers = mutableListOf<Header>()
    while (true) {
        val line = lines.next() ?: throw EOFException()
        if (line.isEmpty()) {
            return RequestHead(method, target, headers)
        }
        val name = line.substringBefore(':', "")
        val value = line.substringAfter(':').trim(' ', '\t')
        if (!TOKEN.matches(name) || !VALUE.matches(value)) {
            throw RequestException(400)
        }
        headers += Header(name, value)
    }
}

internal class IncomingBody(val length: Long, val stream: InputStream)

internal fun RequestHead.bodyFrom(input: InputStream): IncomingBody {
    val encodings = values("Transfer-Encoding")
    val lengths = values("Content-Length")
    return when {
        encodings.isEmpty() && lengths.isEmpty() -> IncomingBody(0, BoundedInput(input, 0))
        encodings.isEmpty() -> {
            val length =
                lengths.singleOrNull()?.takeIf { value -> value.isNotEmpty() && value.all { it in '0'..'9' } }?.toLongOrNull()
                    ?: throw RequestException(400)
            IncomingBody(length, BoundedInput(input, length))
        }
        lengths.isNotEmpty() -> throw RequestException(400)
        encodings.singleOrNull()?.equals("chunked", ignoreCase = true) == true -> IncomingBody(-1, ChunkedInput(input))
        else -> throw RequestException(501)
    }
}

private class BoundedInput(private val input: InputStream, private var remaining: Long) : InputStream() {
    override fun read(): Int {
        val single = ByteArray(1)
        return if (read(single, 0, 1) < 0) -1 else single[0].toInt() and 0xff
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (remaining == 0L) {
            return -1
        }
        val count = input.read(buffer, offset, minOf(remaining, length.toLong()).toInt())
        if (count < 0) {
            throw EOFException()
        }
        remaining -= count
        return count
    }
}

private class ChunkedInput(private val input: InputStream) : InputStream() {
    private var chunk = BoundedInput(input, 0)
    private var started = false
    private var ended = false

    override fun read(): Int {
        val single = ByteArray(1)
        return if (read(single, 0, 1) < 0) -1 else single[0].toInt() and 0xff
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        while (!ended) {
            val count = chunk.read(buffer, offset, length)
            if (count >= 0) {
                return count
            }
            advance()
        }
        return -1
    }

    private fun advance() {
        val lines = LineReader(input)
        if (started && lines.next() != "") {
            throw RequestException(400)
        }
        started = true
        val digits = (lines.next() ?: throw EOFException()).substringBefore(';').trim()
        if (!CHUNK_SIZE.matches(digits)) {
            throw RequestException(400)
        }
        val size = digits.toLong(HEX)
        chunk = BoundedInput(input, size)
        if (size == 0L) {
            ended = true
            while (!(lines.next() ?: throw EOFException()).isEmpty()) {
                continue
            }
        }
    }
}

internal fun OutputStream.writeHead(status: Int, reason: String, headers: List<Header>) {
    val head = buildString {
        append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        for ((name, value) in headers) {
            append(name).append(": ").append(value).append("\r\n")
        }
        append("\r\n")
    }
    write(head.toByteArray(Charsets.ISO_8859_1))
}

internal fun OutputStream.writeChunk(buffer: ByteArray, count: Int) {
    write("${count.toString(HEX)}\r\n".toByteArray())
    write(buffer, 0, count)
    write("\r\n".toByteArray())
}
