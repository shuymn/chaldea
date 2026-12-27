package io.github.shuymn.chaldea.proxy

import java.io.IOException
import java.io.InputStream
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

internal class WebSocketRelay(
    private val socket: Socket,
    private val input: InputStream,
    key: String,
    private val onUnauthorized: () -> Unit,
) : WebSocketListener() {
    private val output = socket.getOutputStream().buffered()
    private val frames = FrameWriter(output)
    private val acceptance = acceptanceOf(key)
    private val refusal = CompletableFuture<Int?>()
    private val ended = CountDownLatch(1)

    fun run(upstream: WebSocket): Int? {
        try {
            val status = refusal.get()
            if (status == null) {
                forward(upstream)
            }
            return status
        } finally {
            if (ended.count > 0) {
                upstream.cancel()
            }
        }
    }

    private fun forward(upstream: WebSocket) {
        socket.soTimeout = POLL_MILLIS
        val reader = FrameReader(input) { ended.count == 0L }
        try {
            while (true) {
                when (val frame = reader.next() ?: break) {
                    is Frame.Text -> upstream.deliver { send(frame.text) }
                    is Frame.Binary -> upstream.deliver { send(frame.content.toByteString()) }
                    is Frame.Ping -> frames.write(Opcode.PONG, frame.content)
                    is Frame.Close -> {
                        finish(upstream, frame.code, frame.reason)
                        break
                    }
                }
            }
        } catch (error: ProtocolException) {
            frames.close(error.code, "")
            finish(upstream, error.code, "")
        }
    }

    private fun finish(upstream: WebSocket, code: Int, reason: String) {
        val sent =
            try {
                upstream.close(if (code == CLOSE_NO_STATUS) CLOSE_NORMAL else code, reason.ifEmpty { null })
            } catch (_: IllegalArgumentException) {
                upstream.close(CLOSE_PROTOCOL_ERROR, null)
            }
        if (sent) {
            ended.await(CLOSE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        }
    }

    private inline fun WebSocket.deliver(send: WebSocket.() -> Boolean) {
        while (queueSize() > MAX_QUEUED_BYTES && ended.count > 0) {
            Thread.sleep(QUEUE_POLL_MILLIS)
        }
        if (!send()) {
            throw IOException("the upstream socket is closed")
        }
    }

    override fun onOpen(webSocket: WebSocket, response: Response) {
        val headers =
            mutableListOf(
                Header("Upgrade", "websocket"),
                Header("Connection", "Upgrade"),
                Header("Sec-WebSocket-Accept", acceptance),
            )
        response.header(PROTOCOL_HEADER)?.let { headers += Header(PROTOCOL_HEADER, it) }
        output.writeHead(101, "Switching Protocols", headers)
        output.flush()
        refusal.complete(null)
    }

    override fun onMessage(webSocket: WebSocket, text: String) = frames.write(Opcode.TEXT, text.toByteArray())

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) = frames.write(Opcode.BINARY, bytes.toByteArray())

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        frames.close(code, reason)
        webSocket.close(CLOSE_NORMAL, null)
        ended.countDown()
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        ended.countDown()
        val status = response?.code ?: BAD_GATEWAY
        if (status == UNAUTHORIZED) {
            onUnauthorized()
        }
        if (!refusal.complete(if (status in 400..599) status else BAD_GATEWAY)) {
            socket.close()
        }
    }

    private companion object {
        const val POLL_MILLIS = 1000
        const val QUEUE_POLL_MILLIS = 5L
        const val MAX_QUEUED_BYTES = 1024L * 1024
        const val CLOSE_TIMEOUT_SECONDS = 5L
        const val PROTOCOL_HEADER = "Sec-WebSocket-Protocol"
        const val ACCEPTANCE_SALT = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

        fun acceptanceOf(key: String): String =
            Base64.getEncoder()
                .encodeToString(MessageDigest.getInstance("SHA-1").digest((key + ACCEPTANCE_SALT).toByteArray()))
    }
}
