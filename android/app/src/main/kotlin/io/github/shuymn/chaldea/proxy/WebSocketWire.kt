package io.github.shuymn.chaldea.proxy

import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException

internal const val CLOSE_NORMAL = 1000
internal const val CLOSE_PROTOCOL_ERROR = 1002
internal const val CLOSE_NO_STATUS = 1005
internal const val CLOSE_INVALID_TEXT = 1007
internal const val CLOSE_TOO_LARGE = 1009

internal const val MAX_MESSAGE_BYTES = 16 * 1024 * 1024
private const val MAX_CONTROL_BYTES = 125
private const val LENGTH_16 = 126
private const val LENGTH_64 = 127

internal class ProtocolException(val code: Int) : IOException("close $code")

internal object Opcode {
    const val CONTINUATION = 0x0
    const val TEXT = 0x1
    const val BINARY = 0x2
    const val CLOSE = 0x8
    const val PING = 0x9
    const val PONG = 0xa
}

internal sealed interface Frame {
    data class Text(val text: String) : Frame

    class Binary(val content: ByteArray) : Frame

    class Ping(val content: ByteArray) : Frame

    data class Close(val code: Int, val reason: String) : Frame
}

internal fun decodeText(content: ByteArray): String =
    try {
        Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(content)).toString()
    } catch (_: CharacterCodingException) {
        throw ProtocolException(CLOSE_INVALID_TEXT)
    }

internal class FrameReader(private val input: InputStream, private val abandoned: () -> Boolean) {
    private val message = ByteArrayOutputStream()
    private var messageOpcode: Int? = null

    fun next(): Frame? {
        while (true) {
            val first = read() ?: return null
            val opcode = first and 0x0f
            val final = first and 0x80 != 0
            if (first and 0x70 != 0) {
                throw ProtocolException(CLOSE_PROTOCOL_ERROR)
            }
            val content = payload(control = opcode >= Opcode.CLOSE, final)
            when (opcode) {
                Opcode.PONG -> continue
                Opcode.PING -> return Frame.Ping(content)
                Opcode.CLOSE -> return closeFrame(content)
                Opcode.TEXT, Opcode.BINARY -> {
                    require(messageOpcode == null)
                    messageOpcode = opcode
                    message.write(content)
                }
                Opcode.CONTINUATION -> {
                    require(messageOpcode != null)
                    message.write(content)
                }
                else -> require(false)
            }
            if (final) {
                val text = messageOpcode == Opcode.TEXT
                val complete = message.toByteArray()
                messageOpcode = null
                message.reset()
                return if (text) Frame.Text(decodeText(complete)) else Frame.Binary(complete)
            }
        }
    }

    private fun payload(control: Boolean, final: Boolean): ByteArray {
        val second = required()
        require(second and 0x80 != 0)
        val length =
            when (val short = second and 0x7f) {
                LENGTH_16 -> integer(2)
                LENGTH_64 -> integer(8)
                else -> short.toLong()
            }
        if (control) {
            require(final && length <= MAX_CONTROL_BYTES)
        } else if (length < 0 || length > MAX_MESSAGE_BYTES - message.size()) {
            throw ProtocolException(CLOSE_TOO_LARGE)
        }
        val mask = bytes(4)
        val content = bytes(length.toInt())
        for (index in content.indices) {
            content[index] = (content[index].toInt() xor mask[index and 3].toInt()).toByte()
        }
        return content
    }

    private fun closeFrame(content: ByteArray): Frame.Close {
        if (content.isEmpty()) {
            return Frame.Close(CLOSE_NO_STATUS, "")
        }
        require(content.size >= 2)
        val code = (content[0].toInt() and 0xff shl 8) or (content[1].toInt() and 0xff)
        return Frame.Close(code, decodeText(content.copyOfRange(2, content.size)))
    }

    private fun integer(size: Int): Long = bytes(size).fold(0L) { value, byte -> value shl 8 or (byte.toLong() and 0xff) }

    private fun bytes(size: Int): ByteArray {
        val content = ByteArray(size)
        var offset = 0
        while (offset < size) {
            val count = retrying { input.read(content, offset, size - offset) } ?: throw EOFException()
            if (count < 0) {
                throw EOFException()
            }
            offset += count
        }
        return content
    }

    private fun required(): Int = read() ?: throw EOFException()

    private fun read(): Int? = retrying(input::read)?.takeIf { it >= 0 }

    private inline fun retrying(read: () -> Int): Int? {
        while (true) {
            try {
                return read()
            } catch (_: SocketTimeoutException) {
                if (abandoned()) {
                    return null
                }
            }
        }
    }

    private fun require(valid: Boolean) {
        if (!valid) {
            throw ProtocolException(CLOSE_PROTOCOL_ERROR)
        }
    }
}

internal class FrameWriter(private val output: OutputStream) {
    private var closed = false

    @Synchronized
    fun write(opcode: Int, content: ByteArray) {
        if (closed) {
            return
        }
        val head = ByteBuffer.allocate(10).put((0x80 or opcode).toByte())
        when {
            content.size <= MAX_CONTROL_BYTES -> head.put(content.size.toByte())
            content.size <= 0xffff -> head.put(LENGTH_16.toByte()).putShort(content.size.toShort())
            else -> head.put(LENGTH_64.toByte()).putLong(content.size.toLong())
        }
        output.write(head.array(), 0, head.position())
        output.write(content)
        output.flush()
        closed = opcode == Opcode.CLOSE
    }

    fun close(code: Int, reason: String) {
        val content =
            if (code == CLOSE_NO_STATUS) {
                ByteArray(0)
            } else {
                byteArrayOf((code shr 8).toByte(), code.toByte()) + reason.toByteArray()
            }
        write(Opcode.CLOSE, content)
    }
}
