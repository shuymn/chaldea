package io.github.shuymn.chaldea.proxy

import io.github.shuymn.chaldea.pairing.AccessToken
import io.github.shuymn.chaldea.pairing.Credentials
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.ByteBuffer
import java.util.Base64
import java.util.concurrent.BlockingQueue
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class LoopbackAuthProxyTest {
    private val desktop = MockWebServer().apply { start() }
    @Volatile private var rejections = 0
    private val client = OkHttpClient()
    private val access = AccessToken("id.access", "a b+c")
    private val proxy = proxyTo(desktop.url("/").toString().trimEnd('/'))
    private val prefix = proxy.baseUrl.removePrefix(proxy.origin).trimEnd('/')
    private val nonce = Base64.getEncoder().encodeToString("the sample nonce".toByteArray())
    private val host = proxy.origin.removePrefix("http://")

    private fun proxyTo(address: String) =
        LoopbackAuthProxy(Upstream(Credentials(address, "device-token", "workstation", access), client)) { rejections++ }

    @After
    fun stop() {
        proxy.close()
        desktop.close()
    }

    private fun exchange(request: String): RawResponse = RawClient(proxy.origin).use { it.send(request).response() }

    private fun head(method: String, target: String, vararg headers: String) =
        (listOf("$method $target HTTP/1.1", "Host: $host") + headers).joinToString("\r\n", postfix = "\r\n\r\n")

    private fun recorded(): RecordedRequest = checkNotNull(desktop.takeRequest(5, TimeUnit.SECONDS))

    private fun answer(configure: MockResponse.Builder.() -> Unit = {}) =
        desktop.enqueue(MockResponse.Builder().apply(configure).build())

    @Test
    fun `the listener is private to the loopback interface and to this launch`() {
        assertTrue(Regex("http://127\\.0\\.0\\.1:\\d+/_cap_[0-9a-f]{32}/").matches(proxy.baseUrl))
        proxyTo("https://chaldea.example.com").use {
            assertNotEquals(proxy.baseUrl.takeLast(33), it.baseUrl.takeLast(33))
        }
        val port = host.substringAfter(':').toInt()
        ServerSocket(port, 1, InetAddress.getByName("::1")).close()
    }

    @Test
    fun `requests without the capability never reach the desktop`() {
        for (target in
            listOf(
                "/",
                "/api/health",
                prefix,
                "$prefix?a=1",
                "${prefix}0/",
                "${prefix.dropLast(1)}/",
                "/_cap_/",
                "/_cap_${"0".repeat(32)}/",
                "/x$prefix/",
                "/${prefix.uppercase()}/",
                "/%5fcap_${prefix.takeLast(32)}/",
            )) {
            for (method in listOf("GET", "POST")) {
                assertEquals("$method $target", 401, exchange(head(method, target, "Origin: ${proxy.origin}")).status)
            }
            assertEquals(401, exchange(upgradeHead(target)).status)
        }
        assertEquals(0, desktop.requestCount)
    }

    @Test
    fun `mutations and upgrades need exactly the loopback origin`() {
        val origins =
            listOf(
                emptyList(),
                listOf("null"),
                listOf("https://example.com"),
                listOf("http://127.0.0.1:1"),
                listOf("${proxy.origin}.example.com"),
                listOf("${proxy.origin}/"),
                listOf("http://localhost:${host.substringAfter(':')}"),
                listOf(proxy.origin, proxy.origin),
                listOf(proxy.origin, "https://example.com"),
            )
        for (values in origins) {
            val headers = values.map { "Origin: $it" }.toTypedArray()
            for (method in listOf("POST", "PUT", "PATCH", "DELETE")) {
                val request = head(method, "$prefix/api/commands", *headers, "Content-Length: 0")
                assertEquals("$method $values", 403, exchange(request).status)
            }
            assertEquals("upgrade $values", 403, exchange(upgradeHead("$prefix/ws", origins = values)).status)
        }
        assertEquals(0, desktop.requestCount)

        answer { body("ok") }
        assertEquals(200, exchange(head("GET", "$prefix/", "Origin: https://example.com")).status)
    }

    @Test
    fun `malformed requests are refused`() {
        for ((request, status) in
            mapOf(
                "GET $prefix/\r\n\r\n" to 400,
                "GET $prefix/ HTTP/1.0\r\n\r\n" to 400,
                "GET http://$host$prefix/ HTTP/1.1\r\n\r\n" to 400,
                "G@T $prefix/ HTTP/1.1\r\n\r\n" to 400,
                "GET $prefix/ HTTP/1.1\nHost: x\n\n" to 400,
                head("GET", "$prefix/", "Name : value") to 400,
                head("GET", "$prefix/", " folded") to 400,
                head("GET", "$prefix/", "X-Name: caf\u00e9") to 400,
                head("GET", "$prefix/", "X-Name: a\u0001b") to 400,
                head("GET", "$prefix/", "X-Long: ${"a".repeat(70_000)}") to 431,
                head("POST", "$prefix/", "Origin: ${proxy.origin}", "Content-Length: 1", "Content-Length: 1") to 400,
                head("POST", "$prefix/", "Origin: ${proxy.origin}", "Content-Length: +1") to 400,
                head("POST", "$prefix/", "Origin: ${proxy.origin}", "Content-Length: 1", "Transfer-Encoding: chunked") to 400,
                head("POST", "$prefix/", "Origin: ${proxy.origin}", "Transfer-Encoding: gzip, chunked") to 501,
            )) {
            assertEquals(request.take(80), status, exchange(request).status)
        }
        assertEquals(0, desktop.requestCount)
    }

    @Test
    fun `credentials are injected and private headers are dropped`() {
        answer {
            body("{}")
            addHeader("Content-Type", "application/json")
            addHeader("Set-Cookie", "CF_Authorization=synthetic")
            addHeader("Connection", "X-Hop")
            addHeader("X-Hop", "1")
        }
        val body = """{"type":"session.list"}"""
        val response =
            exchange(
                head(
                    "POST",
                    "$prefix/api/queries?a=%2F&b",
                    "Origin: ${proxy.origin}",
                    "Referer: ${proxy.baseUrl}",
                    "Authorization: Bearer forged",
                    "Cookie: a=b",
                    "CF-Access-Client-Id: forged",
                    "Cf-Access-Jwt-Assertion: forged",
                    "Connection: keep-alive, X-Private",
                    "X-Private: 1",
                    "X-Kept: 1",
                    "Content-Type: application/json",
                    "Content-Length: ${body.length}",
                ) + body
            )
        assertEquals(200, response.status)
        assertEquals("{}", response.body)
        assertEquals("application/json", response.headers["content-type"])
        assertNull(response.headers["set-cookie"])
        assertNull(response.headers["x-hop"])

        val request = recorded()
        assertEquals("POST /api/queries?a=%2F&b HTTP/1.1", request.requestLine)
        assertEquals(body, request.body?.utf8())
        assertEquals(listOf("Bearer device-token"), request.headers.values("Authorization"))
        assertEquals(listOf("id.access"), request.headers.values("CF-Access-Client-Id"))
        assertEquals(listOf("a b+c"), request.headers.values("CF-Access-Client-Secret"))
        for (name in listOf("Origin", "Referer", "Cookie", "Cf-Access-Jwt-Assertion", "X-Private")) {
            assertNull(name, request.headers[name])
        }
        assertEquals("1", request.headers["X-Kept"])
        assertFalse(request.headers.toString().contains(prefix))
    }

    @Test
    fun `paths keep their encoding below the public address`() {
        proxyTo(desktop.url("/base").toString()).use { nested ->
            for ((target, expected) in
                mapOf("" to "/base/", "widgets/a%2Fb" to "/base/widgets/a%2Fb", "files/x?path=%2Fa%20b%2B&download=1" to "/base/files/x?path=%2Fa%20b%2B&download=1")) {
                answer()
                client.newCall(Request.Builder().url(nested.baseUrl + target).build()).execute().use { assertEquals(200, it.code) }
                assertEquals(expected, recorded().target)
            }
            val escaping = nested.baseUrl.removePrefix(nested.origin) + "%2e%2e/%2e%2e/other"
            RawClient(nested.origin).use {
                assertEquals(400, it.send("GET $escaping HTTP/1.1\r\n\r\n").response().status)
            }
        }
    }

    @Test
    fun `redirects end at the proxy`() {
        for (code in listOf(301, 302, 303, 307, 308)) {
            answer { code(code); addHeader("Location", desktop.url("/elsewhere").toString()) }
            val response = exchange(head("GET", "$prefix/"))
            assertEquals(502, response.status)
            assertNull(response.headers["location"])
        }
        assertEquals(5, desktop.requestCount)
        answer { code(302); addHeader("Location", desktop.url("/elsewhere").toString()) }
        assertEquals(502, exchange(upgradeHead("$prefix/ws")).status)
        assertEquals(6, desktop.requestCount)
        answer { code(304); addHeader("ETag", "\"a\"") }
        assertEquals(304, exchange(head("GET", "$prefix/", "If-None-Match: \"a\"")).status)
    }

    @Test
    fun `statuses and delivery headers are preserved`() {
        val delivered =
            mapOf(
                "content-type" to "application/wasm",
                "content-disposition" to "attachment; filename=\"a b.txt\"",
                "content-security-policy" to "script-src 'self' 'wasm-unsafe-eval'",
                "cache-control" to "no-cache",
                "x-content-type-options" to "nosniff",
            )
        answer { body("\u0000asm"); delivered.forEach { (name, value) -> addHeader(name, value) } }
        val response = exchange(head("GET", "$prefix/assets/module.wasm"))
        assertEquals("\u0000asm", response.body)
        assertEquals("4", response.headers["content-length"])
        assertEquals(delivered, response.headers.filterKeys(delivered::containsKey))

        for (code in listOf(204, 400, 401, 404, 409, 500, 503)) {
            answer { code(code) }
            assertEquals(code, exchange(head("GET", "$prefix/")).status)
        }
        answer { addHeader("Content-Length", "7") }
        val headOnly = exchange(head("HEAD", "$prefix/files/x"))
        assertEquals("7", headOnly.headers["content-length"])
        assertEquals("", headOnly.body)
    }

    @Test
    fun `compressed answers pass through untouched`() {
        answer { addHeader("Content-Encoding", "gzip"); body("compressed") }
        val response = exchange(head("GET", "$prefix/", "Accept-Encoding: gzip"))
        assertEquals("gzip", response.headers["content-encoding"])
        assertEquals("compressed", response.body)
        assertEquals("gzip", recorded().headers["Accept-Encoding"])
        answer()
        exchange(head("GET", "$prefix/"))
        assertEquals("identity", recorded().headers["Accept-Encoding"])
    }

    @Test
    fun `bodies are streamed in both directions`() {
        val content = ByteArray(3 * 1024 * 1024) { (it * 31).toByte() }
        answer { chunkedBody(Buffer().write(content), 100_000) }
        client.newCall(Request.Builder().url(proxy.baseUrl + "files/x?download=1").build()).execute().use {
            assertTrue(content.contentEquals(it.body.bytes()))
        }
        recorded()

        answer { throttleBody(4, 200, TimeUnit.MILLISECONDS); body("slowdata") }
        RawClient(proxy.origin).use { raw ->
            raw.send(head("GET", "$prefix/"))
            val text = StringBuilder()
            while (!text.endsWith("slow")) {
                text.append(raw.stream().read().toChar())
            }
            assertFalse(text.contains("slowdata"))
        }
        recorded()

        answer { code(202) }
        val upload =
            head("POST", "$prefix/api/commands", "Origin: ${proxy.origin}", "Transfer-Encoding: chunked") +
                "5\r\nhello\r\n6;x=1\r\n world\r\n0\r\nTrailer: 1\r\n\r\n"
        assertEquals(202, exchange(upload).status)
        assertEquals("hello world", recorded().body?.utf8())
    }

    @Test
    fun `a truncated answer does not look complete`() {
        answer { chunkedBody("x".repeat(100_000), 1000); onResponseBody(SocketEffect.CloseSocket()) }
        val request = Request.Builder().url(proxy.baseUrl).build()
        assertThrows(java.io.IOException::class.java) { client.newCall(request).execute().use { it.body.bytes() } }
    }

    @Test
    fun `an unreachable desktop is a bad gateway`() {
        desktop.close()
        assertEquals(502, exchange(head("GET", "$prefix/")).status)
        assertEquals(502, exchange(upgradeHead("$prefix/ws")).status)
    }

    private fun upgradeHead(target: String, origins: List<String> = listOf(proxy.origin), vararg extra: String) =
        head(
            "GET",
            target,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: $nonce",
            *origins.map { "Origin: $it" }.toTypedArray(),
            *extra,
        )

    private class Peer : WebSocketListener() {
        val events: BlockingQueue<String> = LinkedBlockingQueue()
        val binary: BlockingQueue<ByteString> = LinkedBlockingQueue()
        val opened: BlockingQueue<WebSocket> = LinkedBlockingQueue()

        fun next(): String = checkNotNull(events.poll(5, TimeUnit.SECONDS)) { "no event" }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            opened += webSocket
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            events += "text $text"
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            binary += bytes
            events += "binary ${bytes.size}"
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            events += "closing $code $reason"
            webSocket.close(code.takeIf { it != 1005 } ?: 1000, reason)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            events += "failure"
        }
    }

    private class Link(val page: Peer, val pageSocket: WebSocket, val daemon: Peer, val daemonSocket: WebSocket)

    private fun link(target: String = "ws?since=3"): Link {
        val (page, daemon) = Peer() to Peer()
        answer { webSocketUpgrade(daemon) }
        val request = Request.Builder().url(proxy.baseUrl + target).header("Origin", proxy.origin).build()
        client.newWebSocket(request, page)
        return Link(
            page,
            checkNotNull(page.opened.poll(5, TimeUnit.SECONDS)),
            daemon,
            checkNotNull(daemon.opened.poll(5, TimeUnit.SECONDS)),
        )
    }

    @Test
    fun `sockets carry text and binary messages in order`() {
        val link = link()
        val request = recorded()
        assertEquals("/ws?since=3", request.target)
        assertEquals("Bearer device-token", request.headers["Authorization"])
        assertEquals("id.access", request.headers["CF-Access-Client-Id"])
        assertNull(request.headers["Origin"])

        val large = ByteArray(200_000) { it.toByte() }.toByteString()
        for ((sender, receiver) in listOf(link.pageSocket to link.daemon, link.daemonSocket to link.page)) {
            sender.send("{\"text\":\"端末\"}")
            sender.send(byteArrayOf(0, 3, -1).toByteString())
            sender.send(large)
            sender.send("")
            repeat(50) { sender.send("$it") }
            assertEquals("text {\"text\":\"端末\"}", receiver.next())
            assertEquals("binary 3", receiver.next())
            assertEquals("binary 200000", receiver.next())
            assertEquals("text ", receiver.next())
            repeat(50) { assertEquals("text $it", receiver.next()) }
            assertEquals(byteArrayOf(0, 3, -1).toByteString(), receiver.binary.take())
            assertEquals(large, receiver.binary.take())
        }
    }

    @Test
    fun `sockets survive traffic in both directions at once`() {
        val link = link()
        val message = "x".repeat(20_000)
        val senders =
            listOf(link.pageSocket, link.daemonSocket).map { socket ->
                Thread {
                    repeat(300) {
                        while (socket.queueSize() > 1_000_000) Thread.sleep(1)
                        socket.send(message)
                    }
                }.apply(Thread::start)
            }
        for (peer in listOf(link.page, link.daemon)) {
            repeat(300) { assertEquals("text $message", peer.next()) }
        }
        senders.forEach(Thread::join)
    }

    @Test
    fun `either side closes with its own code`() {
        link().run {
            pageSocket.send("last")
            pageSocket.close(4001, "leaving")
            assertEquals("text last", daemon.next())
            assertEquals("closing 4001 leaving", daemon.next())
            assertEquals("closing 4001 leaving", page.next())
        }
        link().run {
            daemonSocket.send("last")
            daemonSocket.close(1001, "daemon stopped")
            assertEquals("text last", page.next())
            assertEquals("closing 1001 daemon stopped", page.next())
        }
    }

    @Test
    fun `a lost socket is lost on the other side`() {
        link().run {
            pageSocket.cancel()
            assertEquals("failure", page.next())
            assertEquals("failure", daemon.next())
        }
        link().run {
            desktop.close()
            assertEquals("failure", page.next())
        }
    }

    @Test
    fun `closing the proxy ends its sockets`() {
        link().run {
            proxy.close()
            assertEquals("failure", page.next())
            assertEquals("failure", daemon.next())
        }
        assertThrows(java.net.ConnectException::class.java) { RawClient(proxy.origin) }
    }

    @Test
    fun `a refused upgrade keeps its status`() {
        answer { code(401) }
        assertEquals(401, exchange(upgradeHead("$prefix/ws")).status)
        answer { body("not a socket") }
        assertEquals(502, exchange(upgradeHead("$prefix/ws")).status)
        for (broken in
            listOf(
                head("GET", "$prefix/ws", "Origin: ${proxy.origin}", "Upgrade: websocket", "Connection: Upgrade"),
                upgradeHead("$prefix/ws").replace("Version: 13", "Version: 8"),
                upgradeHead("$prefix/ws").replace(nonce, "short"),
                upgradeHead("$prefix/ws").replace("Connection: Upgrade", "Connection: close"),
            )) {
            assertEquals(400, exchange(broken).status)
        }
    }

    @Test
    fun `a rejected device token is reported`() {
        exchange(head("GET", "/"))
        answer { code(403) }
        exchange(head("GET", "$prefix/"))
        assertEquals(0, rejections)
        answer { code(401) }
        assertEquals(401, exchange(head("GET", "$prefix/")).status)
        assertEquals(1, rejections)
        answer { code(401) }
        assertEquals(401, exchange(upgradeHead("$prefix/ws")).status)
        assertEquals(2, rejections)
    }

    @Test
    fun `a ping between the fragments of the largest message is answered`() {
        fun frame(first: Int, payload: ByteArray): ByteArray {
            val length = ByteBuffer.allocate(10).put(first.toByte()).put(0xff.toByte()).putLong(payload.size.toLong()).array()
            val short = byteArrayOf(first.toByte(), (0x80 or payload.size).toByte())
            return (if (payload.size > 125) length else short) + ByteArray(4) + payload
        }
        val daemon = Peer()
        answer { webSocketUpgrade(daemon) }
        RawClient(proxy.origin).use {
            assertEquals(101, it.send(upgradeHead("$prefix/ws")).response().status)
            it.send(frame(0x02, ByteArray(MAX_MESSAGE_BYTES - 2)))
            it.send(frame(0x89, "still here".toByteArray()))
            assertEquals(0x8a, it.stream().read())
            assertEquals("still here", String(it.stream().readNBytes(it.stream().read())))
            it.send(frame(0x00, ByteArray(1)))
            it.send(frame(0x80, ByteArray(1)))
            assertEquals("binary $MAX_MESSAGE_BYTES", daemon.next())

            it.send(frame(0x02, ByteArray(MAX_MESSAGE_BYTES)))
            it.send(frame(0x80, ByteArray(1)))
            assertEquals(0x88, it.stream().read())
            val close = it.stream().readNBytes(it.stream().read())
            assertEquals(1009, (close[0].toInt() and 0xff shl 8) or (close[1].toInt() and 0xff))
        }
    }

    @Test
    fun `frames follow the protocol`() {
        fun frame(first: Int, payload: ByteArray, masked: Boolean = true): ByteArray {
            val mask = byteArrayOf(1, 2, 3, 4)
            val head = byteArrayOf(first.toByte(), (payload.size or if (masked) 0x80 else 0).toByte())
            return if (!masked) head + payload
            else head + mask + payload.mapIndexed { index, byte -> (byte.toInt() xor mask[index % 4].toInt()).toByte() }
        }
        fun RawClient.frame(): Pair<Int, ByteArray> {
            val first = stream().read()
            return first to stream().readNBytes(stream().read())
        }
        fun upgraded(use: RawClient.(Peer) -> Unit) {
            val daemon = Peer()
            answer { webSocketUpgrade(daemon) }
            RawClient(proxy.origin).use {
                val response = it.send(upgradeHead("$prefix/ws")).response()
                assertEquals(101, response.status)
                assertEquals("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", response.headers["sec-websocket-accept"])
                it.use(daemon)
            }
        }
        upgraded { daemon ->
            send(frame(0x01, "frag".toByteArray()))
            send(frame(0x89, "ping".toByteArray()))
            send(frame(0x80, "mented".toByteArray()))
            val (opcode, payload) = frame()
            assertEquals(0x8a, opcode)
            assertEquals("ping", String(payload))
            assertEquals("text fragmented", daemon.next())
            send(frame(0x88, ByteArray(0)))
            assertEquals("closing 1000 ", daemon.next())
            assertEquals(0x88, frame().first)
            assertEquals(-1, stream().read())
        }
        for ((violation, code) in
            mapOf(
                frame(0x81, "a".toByteArray(), masked = false) to 1002,
                frame(0x80, "a".toByteArray()) to 1002,
                frame(0xc1, "a".toByteArray()) to 1002,
                frame(0x83, "a".toByteArray()) to 1002,
                frame(0x09, "a".toByteArray()) to 1002,
                frame(0x88, byteArrayOf(3)) to 1002,
                frame(0x81, byteArrayOf(-1)) to 1007,
                byteArrayOf(0x82.toByte(), 0xff.toByte(), 0, 0, 0, 0, 2, 0, 0, 0) to 1009,
            )) {
            upgraded {
                send(violation)
                val (opcode, payload) = frame()
                assertEquals(0x88, opcode)
                assertEquals(code, (payload[0].toInt() and 0xff shl 8) or (payload[1].toInt() and 0xff))
            }
        }
    }
}
