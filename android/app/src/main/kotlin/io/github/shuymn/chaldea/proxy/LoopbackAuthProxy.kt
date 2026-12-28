package io.github.shuymn.chaldea.proxy

import java.io.BufferedInputStream
import java.io.Closeable
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink

internal const val UNAUTHORIZED = 401
internal const val BAD_GATEWAY = 502

class LoopbackAuthProxy(private val upstream: Upstream, private val onUnauthorized: () -> Unit = {}) : Closeable {
    private val capability = CAPABILITY_PREFIX + randomHex()
    private val listener = ServerSocket(0, BACKLOG, InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)))
    private val connections = ConcurrentHashMap.newKeySet<Socket>()
    private val workers: ExecutorService = Executors.newCachedThreadPool { task ->
        Thread(task, "loopback-proxy").apply { isDaemon = true }
    }

    val origin = "http://127.0.0.1:${listener.localPort}"
    val baseUrl = "$origin$capability/"

    init {
        workers.execute(::accept)
    }

    override fun close() {
        listener.close()
        workers.shutdown()
        connections.forEach(Socket::close)
        upstream.client.dispatcher.cancelAll()
    }

    private fun accept() {
        while (!listener.isClosed) {
            val socket =
                try {
                    listener.accept()
                } catch (_: IOException) {
                    continue
                }
            if (connections.size >= MAX_CONNECTIONS) {
                socket.close()
                continue
            }
            connections += socket
            try {
                workers.execute { socket.use(::serve) }
            } catch (_: RejectedExecutionException) {
                socket.close()
            }
        }
    }

    private fun serve(socket: Socket) {
        try {
            if (!socket.inetAddress.isLoopbackAddress) {
                return
            }
            socket.tcpNoDelay = true
            socket.soTimeout = REQUEST_TIMEOUT_MILLIS
            val input = socket.getInputStream().buffered()
            val status =
                try {
                    handle(socket, input, readRequestHead(input) ?: return)
                } catch (error: RequestException) {
                    error.status
                }
            if (status != null) {
                refuse(socket, input, status)
            }
        } catch (_: IOException) {
            return
        } finally {
            connections -= socket
        }
    }

    private fun handle(socket: Socket, input: BufferedInputStream, head: RequestHead): Int? {
        val target = authorizedTarget(head.target) ?: return UNAUTHORIZED
        val upgrading = head.lists("Upgrade", "websocket")
        if ((upgrading || head.method !in SAFE_METHODS) && head.values("Origin").singleOrNull() != origin) {
            return 403
        }
        val request = upstream.request(target) ?: return 400
        for ((name, value) in forwardedHeaders(head)) {
            request.addHeader(name, value)
        }
        return if (upgrading) upgrade(socket, input, head, request) else exchange(socket, input, head, request)
    }

    private fun authorizedTarget(target: String): String? {
        val end = target.indexOf('/', 1)
        if (end < 0) {
            return null
        }
        val presented = target.substring(0, end).toByteArray()
        return target.substring(end).takeIf { MessageDigest.isEqual(presented, capability.toByteArray()) }
    }

    private fun exchange(socket: Socket, input: InputStream, head: RequestHead, request: Request.Builder): Int? {
        val incoming = head.bodyFrom(input)
        if (head.values("Accept-Encoding").isEmpty()) {
            request.header("Accept-Encoding", "identity")
        }
        val bodiless = head.method in BODILESS_METHODS
        request.method(head.method, if (bodiless) null else StreamedBody(incoming))
        val response =
            try {
                upstream.client.newCall(request.build()).execute()
            } catch (_: IOException) {
                return BAD_GATEWAY
            }
        response.use {
            if (it.code in 300..399 && it.code != NOT_MODIFIED) {
                return BAD_GATEWAY
            }
            if (it.code == UNAUTHORIZED) {
                onUnauthorized()
            }
            respond(socket.getOutputStream().buffered(), head.method, it)
        }
        return null
    }

    private fun respond(output: OutputStream, method: String, response: Response) {
        val headers = response.headers.map { (name, value) -> Header(name, value) }
        val dropped = connectionTokens(headers.filter { it.name.equals("Connection", ignoreCase = true) }.map(Header::value))
        val kept = headers.filterNot { it.name.lowercase() in UNRELAYED_RESPONSE_HEADERS || it.name.lowercase() in dropped }
        val bodiless = method == "HEAD" || response.code in BODILESS_STATUSES
        val chunked = !bodiless && response.header("Content-Length") == null
        val framing = if (chunked) listOf(Header("Transfer-Encoding", "chunked")) else emptyList()
        output.writeHead(response.code, response.message, kept + framing + Header("Connection", "close"))
        output.flush()
        if (bodiless) {
            return
        }
        val source = response.body.byteStream()
        val buffer = ByteArray(BUFFER_BYTES)
        while (true) {
            val count = source.read(buffer)
            if (count < 0) {
                break
            }
            if (chunked) output.writeChunk(buffer, count) else output.write(buffer, 0, count)
            output.flush()
        }
        if (chunked) {
            output.write("0\r\n\r\n".toByteArray())
            output.flush()
        }
    }

    private fun upgrade(socket: Socket, input: InputStream, head: RequestHead, request: Request.Builder): Int? {
        val key = head.values("Sec-WebSocket-Key").singleOrNull()
        val valid =
            head.method == "GET" &&
                head.lists("Connection", "upgrade") &&
                head.values("Sec-WebSocket-Version") == listOf("13") &&
                key != null &&
                isKey(key)
        if (key == null || !valid) {
            return 400
        }
        val relay = WebSocketRelay(socket, input, key, onUnauthorized)
        return relay.run(upstream.client.newWebSocket(request.build(), relay))
    }

    private fun refuse(socket: Socket, input: InputStream, status: Int) {
        val headers = listOf(Header("Content-Length", "0"), Header("Connection", "close"))
        socket.getOutputStream().writeHead(status, REASONS[status] ?: "Error", headers)
        socket.shutdownOutput()
        socket.soTimeout = LINGER_MILLIS
        val buffer = ByteArray(BUFFER_BYTES)
        var drained = 0
        while (drained < MAX_DRAINED_BYTES) {
            val count = input.read(buffer)
            if (count < 0) {
                return
            }
            drained += count
        }
    }

    private class StreamedBody(private val incoming: IncomingBody) : RequestBody() {
        override fun contentType() = null

        override fun contentLength() = incoming.length

        override fun isOneShot() = true

        override fun writeTo(sink: BufferedSink) {
            incoming.stream.copyTo(sink.outputStream())
        }
    }

    private companion object {
        const val CAPABILITY_PREFIX = "/_cap_"
        const val CAPABILITY_BYTES = 16
        const val BACKLOG = 50
        const val MAX_CONNECTIONS = 128
        const val REQUEST_TIMEOUT_MILLIS = 30_000
        const val LINGER_MILLIS = 1000
        const val MAX_DRAINED_BYTES = 1024 * 1024
        const val BUFFER_BYTES = 16 * 1024
        const val KEY_BYTES = 16
        const val NOT_MODIFIED = 304
        val SAFE_METHODS = setOf("GET", "HEAD", "OPTIONS")
        val BODILESS_METHODS = setOf("GET", "HEAD")
        val BODILESS_STATUSES = setOf(204, NOT_MODIFIED)
        val REASONS =
            mapOf(
                400 to "Bad Request",
                UNAUTHORIZED to "Unauthorized",
                403 to "Forbidden",
                431 to "Request Header Fields Too Large",
                501 to "Not Implemented",
                BAD_GATEWAY to "Bad Gateway",
            )
        val HOP_BY_HOP_HEADERS =
            setOf(
                "connection",
                "keep-alive",
                "proxy-authenticate",
                "proxy-authorization",
                "proxy-connection",
                "te",
                "trailer",
                "transfer-encoding",
                "upgrade",
            )
        val UNRELAYED_REQUEST_HEADERS =
            HOP_BY_HOP_HEADERS +
                setOf(
                    "authorization",
                    "content-length",
                    "cookie",
                    "expect",
                    "host",
                    "origin",
                    "referer",
                    "sec-websocket-accept",
                    "sec-websocket-extensions",
                    "sec-websocket-key",
                    "sec-websocket-version",
                )
        val UNRELAYED_RESPONSE_HEADERS = HOP_BY_HOP_HEADERS + "set-cookie"

        fun randomHex(): String {
            val bytes = ByteArray(CAPABILITY_BYTES).also(SecureRandom()::nextBytes)
            return bytes.joinToString("") { "%02x".format(it) }
        }

        fun isKey(key: String): Boolean =
            try {
                Base64.getDecoder().decode(key).size == KEY_BYTES
            } catch (_: IllegalArgumentException) {
                false
            }

        fun connectionTokens(values: List<String>): Set<String> =
            values.flatMap { it.split(',') }.map { it.trim().lowercase() }.toSet()

        fun forwardedHeaders(head: RequestHead): List<Header> {
            val dropped = UNRELAYED_REQUEST_HEADERS + connectionTokens(head.values("Connection"))
            return head.headers.filterNot { (name) ->
                name.lowercase() in dropped || name.startsWith("cf-access-", ignoreCase = true)
            }
        }
    }
}
