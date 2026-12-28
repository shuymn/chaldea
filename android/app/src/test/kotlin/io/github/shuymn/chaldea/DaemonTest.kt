package io.github.shuymn.chaldea

import io.github.shuymn.chaldea.pairing.AccessToken
import io.github.shuymn.chaldea.pairing.PairingClient
import io.github.shuymn.chaldea.pairing.PairingException
import io.github.shuymn.chaldea.pairing.PairingOffer
import io.github.shuymn.chaldea.proxy.LoopbackAuthProxy
import io.github.shuymn.chaldea.proxy.Upstream
import java.io.Closeable
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.URI
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.RSAPublicKey
import java.time.Instant
import java.util.Base64
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private const val AUDIENCE = "0123456789abcdef"

private class AccessTeam : Closeable {
    private val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    private val keys = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
    private val server =
        MockWebServer().apply {
            useHttps(HandshakeCertificates.Builder().heldCertificate(certificate).build().sslSocketFactory())
            dispatcher =
                object : Dispatcher() {
                    override fun dispatch(request: RecordedRequest): MockResponse =
                        when (request.target) {
                            "/cdn-cgi/access/certs" -> MockResponse(body = keySet())
                            else -> MockResponse(code = 404)
                        }
                }
            start()
        }

    val issuer = "https://localhost:${server.port}"
    val certificatePem: String = certificate.certificatePem()

    fun assertion(): String {
        val signed =
            encoded("""{"alg":"RS256","kid":"key"}""".toByteArray()) + "." +
                encoded(
                    """{"iss":"$issuer","aud":["$AUDIENCE"],"exp":${Instant.now().epochSecond + 300}}""".toByteArray()
                )
        val signature = Signature.getInstance("SHA256withRSA").apply { initSign(keys.private); update(signed.toByteArray()) }
        return "$signed.${encoded(signature.sign())}"
    }

    override fun close() = server.close()

    private fun keySet(): String {
        val key = keys.public as RSAPublicKey
        val modulus = key.modulus.toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
        return """{"keys":[{"kid":"key","kty":"RSA","n":"${encoded(modulus)}","e":"${encoded(key.publicExponent.toByteArray())}"}]}"""
    }

    private fun encoded(content: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(content)
}

private class AccessEdge(private val team: AccessTeam, private val admitted: AccessToken) : Closeable {
    private val listener = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    @Volatile var daemonPort = 0

    val address = "http://127.0.0.1:${listener.localPort}"

    init {
        thread(isDaemon = true) {
            while (!listener.isClosed) {
                val socket =
                    try {
                        listener.accept()
                    } catch (_: SocketException) {
                        break
                    }
                thread(isDaemon = true) { socket.use(::relay) }
            }
        }
    }

    override fun close() = listener.close()

    private fun relay(page: Socket) {
        val lines = generateSequence { page.getInputStream().line() }.takeWhile(String::isNotEmpty).toList()
        val (credentials, rest) = lines.partition { it.startsWith("CF-Access-Client-", ignoreCase = true) }
        val expected = setOf("CF-Access-Client-Id: ${admitted.clientId}", "CF-Access-Client-Secret: ${admitted.clientSecret}")
        if (credentials.toSet() != expected) {
            page.getOutputStream().write("HTTP/1.1 302 Found\r\nLocation: ${team.issuer}/login\r\nContent-Length: 0\r\n\r\n".toByteArray())
            return
        }
        val upgrading = rest.any { it.equals("Connection: Upgrade", ignoreCase = true) }
        val head =
            rest.filterNot { !upgrading && it.startsWith("Connection:", ignoreCase = true) } +
                listOfNotNull("Cf-Access-Jwt-Assertion: ${team.assertion()}", "Connection: close".takeIf { !upgrading })
        Socket("127.0.0.1", daemonPort).use { daemon ->
            daemon.getOutputStream().write(head.joinToString("\r\n", postfix = "\r\n\r\n").toByteArray())
            thread(isDaemon = true) { page.getInputStream().pipe(daemon.getOutputStream()) }
            daemon.getInputStream().pipe(page.getOutputStream())
        }
    }

    private fun InputStream.line(): String? {
        val line = StringBuilder()
        while (!line.endsWith("\r\n")) {
            line.append(read().also { if (it < 0) return null }.toChar())
        }
        return line.removeSuffix("\r\n").toString()
    }

    private fun InputStream.pipe(output: OutputStream) {
        try {
            copyTo(output)
        } catch (_: SocketException) {
            return
        }
    }
}

@RunWith(RobolectricTestRunner::class)
class DaemonTest {
    @get:Rule val folder = TemporaryFolder()

    private val access = AccessToken("service-token-id.access", "synthetic secret+/=")
    private val team = AccessTeam()
    private val edge = AccessEdge(team, access)
    private val client = OkHttpClient()
    private lateinit var daemon: Process
    private lateinit var desktop: String

    @Before
    fun startDaemon() {
        val config = folder.newFolder("config")
        File(config, "server.json")
            .writeText(
                """{"publicUrl":"${edge.address}","access":{"teamDomain":"${team.issuer}","audience":"$AUDIENCE"}}"""
            )
        val certificates = folder.newFile("team.pem").apply { writeText(team.certificatePem) }
        val process =
            ProcessBuilder(
                    binary(),
                    "--listen",
                    "127.0.0.1:0",
                    "--data-dir",
                    folder.newFolder("data").path,
                    "--config-dir",
                    config.path,
                )
                .redirectError(ProcessBuilder.Redirect.INHERIT)
        process.environment()["HOME"] = folder.newFolder("home").path
        process.environment()["SSL_CERT_FILE"] = certificates.path
        daemon = process.start()
        desktop = checkNotNull(daemon.inputStream.bufferedReader().readLine()) { "the daemon did not start" }
        edge.daemonPort = URI(desktop).port
    }

    @After
    fun stop() {
        daemon.destroy()
        assertTrue(daemon.waitFor(10, TimeUnit.SECONDS))
        edge.close()
        team.close()
    }

    private fun binary(): String =
        System.getenv("CHALDEA_BIN")
            ?: File(folder.root, "chaldea").path.also { output ->
                val repository = generateSequence(File("").absoluteFile, File::getParentFile).first { File(it, "go.mod").exists() }
                val build = ProcessBuilder("go", "build", "-o", output, "./cmd/chaldea").directory(repository).inheritIO()
                build.environment()["CGO_ENABLED"] = "0"
                check(build.start().waitFor() == 0) { "the daemon could not be built" }
            }

    private fun post(base: String, path: String, type: String, payload: JSONObject = JSONObject()): Response {
        val message = JSONObject().put("requestId", UUID.randomUUID().toString()).put("type", type).put("payload", payload)
        val origin = URI(base).let { "http://${it.authority}" }
        val request = Request.Builder().url(base + path).header("Origin", origin).post(message.toString().toRequestBody())
        return client.newCall(request.build()).execute()
    }

    private fun ask(base: String, type: String): JSONObject =
        post(base, "api/queries", type).use {
            assertEquals(type, 200, it.code)
            JSONObject(it.body.string()).getJSONObject("data")
        }

    private fun offer(access: AccessToken?): PairingOffer {
        val issued = checkNotNull(PairingOffer.parse(ask(desktop, "pairing.issue").getString("pairingUrl")))
        assertEquals(edge.address, issued.publicUrl)
        return issued.copy(access = access)
    }

    @Test
    fun `a phone works through access and is cut off when it is unpaired`() {
        val phone = PairingClient(client)
        val refused = assertThrows(PairingException::class.java) { phone.redeem(offer(access = null)) }
        assertEquals(PairingException.Reason.REDIRECTED, refused.reason)
        val offer = offer(access)
        val credentials = phone.redeem(offer)
        val reused = assertThrows(PairingException::class.java) { phone.redeem(offer) }
        assertEquals(PairingException.Reason.REJECTED, reused.reason)

        LoopbackAuthProxy(Upstream(credentials, client)).use { proxy ->
            client.newCall(Request.Builder().url(proxy.baseUrl).build()).execute().use {
                assertEquals(200, it.code)
                assertEquals("text/html; charset=utf-8", it.header("Content-Type"))
                assertEquals("script-src 'self' 'wasm-unsafe-eval'", it.header("Content-Security-Policy"))
            }
            val info = ask(proxy.baseUrl, "pairing.info")
            assertTrue(info.getBoolean("paired") && info.getBoolean("accessEnabled"))
            assertEquals(credentials.hostName, info.getString("hostName"))
            post(proxy.baseUrl, "api/queries", "pairing.issue").use { assertEquals(403, it.code) }

            val frames = LinkedBlockingQueue<String>()
            val stream = Request.Builder().url(proxy.baseUrl + "ws?since=0").header("Origin", proxy.origin).build()
            client.newWebSocket(
                stream,
                object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        frames += text
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        frames += "closed"
                    }

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        frames += "closed"
                    }
                },
            )
            fun next() = checkNotNull(frames.poll(10, TimeUnit.SECONDS)) { "the stream is silent" }
            assertEquals("bootstrap", JSONObject(next()).getString("type"))
            val preference = JSONObject().put("key", "example").put("value", 1)
            post(proxy.baseUrl, "api/commands", "preferences.save", preference).use { assertEquals(202, it.code) }
            assertTrue(next().contains("ui/preferences.updated"))

            post(desktop, "api/commands", "pairing.revoke").use { assertEquals(202, it.code) }
            while (next() != "closed") {
                continue
            }
            post(proxy.baseUrl, "api/queries", "pairing.info").use { assertEquals(401, it.code) }
            client.newCall(Request.Builder().url(proxy.baseUrl).build()).execute().use { assertEquals(401, it.code) }
        }
    }
}
