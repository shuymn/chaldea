package io.github.shuymn.chaldea.proxy

import java.io.Closeable
import java.io.InputStream
import java.net.Socket
import java.net.URI

class RawResponse(val status: Int, val headers: Map<String, String>, val body: String)

class RawClient(address: String) : Closeable {
    private val uri = URI(address)
    private val socket = Socket(uri.host, uri.port).apply { soTimeout = 10_000 }
    private val input = socket.getInputStream().buffered()

    fun send(text: String): RawClient = apply { send(text.toByteArray(Charsets.ISO_8859_1)) }

    fun send(bytes: ByteArray): RawClient = apply { socket.getOutputStream().run { write(bytes); flush() } }

    fun response(): RawResponse {
        val status = line().split(' ')[1].toInt()
        val headers = generateSequence(::line).takeWhile(String::isNotEmpty).associate {
            it.substringBefore(':').lowercase() to it.substringAfter(':').trim()
        }
        val body = if (status == 101) "" else String(input.readBytes(), Charsets.ISO_8859_1)
        return RawResponse(status, headers, body)
    }

    fun stream(): InputStream = input

    override fun close() = socket.close()

    private fun line(): String =
        buildString {
            while (!endsWith("\r\n")) {
                append(input.read().also { check(it >= 0) { "the connection ended" } }.toChar())
            }
        }
            .removeSuffix("\r\n")
}
