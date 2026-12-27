package io.github.shuymn.chaldea.pairing

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PairingOfferTest {
    @Test
    fun `an offer carries the address and the one-time token`() {
        for ((text, address) in
            mapOf(
                "https://chaldea.example.com/#token=$TOKEN" to "https://chaldea.example.com",
                "  https://chaldea.example.com/#token=$TOKEN\n" to "https://chaldea.example.com",
                "https://chaldea.example.com#token=$TOKEN" to "https://chaldea.example.com",
                "HTTPS://Chaldea.Example.com:8443/base/#token=$TOKEN" to "https://chaldea.example.com:8443/base",
                "http://127.0.0.1:7420/#token=$TOKEN" to "http://127.0.0.1:7420",
                "http://localhost:7420/#token=$TOKEN" to "http://localhost:7420",
                "http://[::1]:7420/#token=$TOKEN" to "http://[::1]:7420",
            )) {
            assertEquals(text, PairingOffer(address, TOKEN, null), PairingOffer.parse(text))
        }
    }

    @Test
    fun `access credentials are percent-decoded without treating plus as a space`() {
        for ((encoded, secret) in
            mapOf("a%20b%2Bc" to "a b+c", "a+b" to "a+b", "%25%26%3d%23" to "%&=#", "AZaz09-_.~%2F" to "AZaz09-_.~/")) {
            assertEquals(
                AccessToken("service-token-id.access", secret),
                PairingOffer.parse("$OFFER&cfId=service-token-id.access&cfSecret=$encoded")?.access,
            )
        }
    }

    @Test
    fun `other links are refused`() {
        for (text in
            listOf(
                "",
                TOKEN,
                "chaldea.example.com/#token=$TOKEN",
                "//chaldea.example.com/#token=$TOKEN",
                "/#token=$TOKEN",
                "#token=$TOKEN",
                "https:chaldea.example.com/#token=$TOKEN",
                "http:/#token=$TOKEN",
                "https://[::1/#token=$TOKEN",
                "http://10.0.2.2:7420/#token=$TOKEN",
                "ftp://chaldea.example.com/#token=$TOKEN",
                "http://chaldea.example.com/#token=$TOKEN",
                "http://192.0.2.10:7420/#token=$TOKEN",
                "http://127.0.0.1.example.com/#token=$TOKEN",
                "http://localhost@chaldea.example.com/#token=$TOKEN",
                "https://user@chaldea.example.com/#token=$TOKEN",
                "https://chaldea.example.com/?a=1#token=$TOKEN",
                "https://chaldea.example.com/?token=$TOKEN",
                "https://chaldea.example.com:70000/#token=$TOKEN",
                "https:///#token=$TOKEN",
                "https://chaldea.example.com/",
                "https://chaldea.example.com/#",
                "https://chaldea.example.com/#token=",
                "https://chaldea.example.com/#token=a%0d%0ab",
                "https://chaldea.example.com/#cfId=id&cfSecret=secret",
                "$OFFER&token=other",
                "$OFFER&cfId=id",
                "$OFFER&cfSecret=secret",
                "$OFFER&cfId=id&cfSecret=",
                "$OFFER&cfId=id&cfSecret=%",
                "$OFFER&cfId=id&cfSecret=%2",
                "$OFFER&cfId=id&cfSecret=%zz",
                "$OFFER&cfId=id&cfSecret=a%0Ab",
                "$OFFER&cfId=id&cfSecret=%C3%A9",
                "$OFFER&cfId=id&cfSecret=%FF",
            )) {
            assertNull(text, PairingOffer.parse(text))
        }
    }

    private companion object {
        const val TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        const val OFFER = "https://chaldea.example.com/#token=$TOKEN"
    }
}
