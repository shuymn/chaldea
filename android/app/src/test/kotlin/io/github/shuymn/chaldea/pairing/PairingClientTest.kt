package io.github.shuymn.chaldea.pairing

import io.github.shuymn.chaldea.pairing.PairingException.Reason
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class PairingClientTest {
    private val desktop = MockWebServer().apply { start() }

    private val client = PairingClient(OkHttpClient())

    @After fun stop() = desktop.close()

    private fun offer(access: AccessToken? = null) =
        PairingOffer(desktop.url("/").toString().trimEnd('/'), "one-time", access)

    private fun answers(code: Int, body: String = "", vararg headers: Pair<String, String>) =
        desktop.enqueue(MockResponse.Builder().code(code).body(body).apply { headers.forEach { addHeader(it.first, it.second) } }.build())

    private fun failure(offer: PairingOffer = offer()): Reason =
        assertThrows(PairingException::class.java) { client.redeem(offer) }.reason

    @Test
    fun `a one-time token is exchanged for credentials`() {
        val access = AccessToken("id.access", "a b+c")
        repeat(2) { answers(200, """{"deviceToken":"device","hostName":"workstation"}""") }

        assertEquals(Credentials(offer().publicUrl, "device", "workstation", access), client.redeem(offer(access)))
        val request = desktop.takeRequest()
        assertEquals("POST /api/pair HTTP/1.1", request.requestLine)
        assertEquals("Bearer one-time", request.headers["Authorization"])
        assertEquals("id.access", request.headers["CF-Access-Client-Id"])
        assertEquals("a b+c", request.headers["CF-Access-Client-Secret"])

        assertNull(client.redeem(offer()).access)
        assertNull(desktop.takeRequest().headers["CF-Access-Client-Id"])
    }

    @Test
    fun `a used token is rejected`() {
        answers(401)
        assertEquals(Reason.REJECTED, failure())
    }

    @Test
    fun `a redirect is never followed`() {
        for (code in listOf(301, 302, 303, 307, 308)) {
            answers(code, "", "Location" to desktop.url("/elsewhere").toString())
            assertEquals(Reason.REDIRECTED, failure())
        }
        assertEquals(5, desktop.requestCount)
    }

    @Test
    fun `unusable answers are reported`() {
        for (body in listOf("", "{", "{}", """{"deviceToken":"a\nb","hostName":"x"}""", """{"deviceToken":"device"}""", " ".repeat(70_000))) {
            answers(200, body)
            assertEquals(Reason.UNEXPECTED, failure())
        }
        answers(500)
        assertEquals(Reason.UNEXPECTED, failure())
    }

    @Test
    fun `an absent desktop is reported`() {
        val offer = offer()
        desktop.close()
        assertEquals(Reason.UNREACHABLE, failure(offer))
    }
}
