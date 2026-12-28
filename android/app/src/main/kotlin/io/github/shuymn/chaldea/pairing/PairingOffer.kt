package io.github.shuymn.chaldea.pairing

import java.io.ByteArrayOutputStream
import java.net.URI
import java.net.URISyntaxException

data class PairingOffer(val publicUrl: String, val token: String, val access: AccessToken?) {
    override fun toString() = "PairingOffer($publicUrl)"

    companion object {
        fun parse(text: String): PairingOffer? {
            val uri =
                try {
                    URI(text.trim())
                } catch (_: URISyntaxException) {
                    return null
                }
            val host = uri.host?.lowercase() ?: return null
            val scheme = uri.scheme?.lowercase() ?: return null
            val trusted = scheme == "https" || (scheme == "http" && host in LOOPBACK_HOSTS)
            if (!trusted || uri.rawUserInfo != null || uri.rawQuery != null || uri.port > MAX_PORT) {
                return null
            }
            val fields = fieldsOf(uri.rawFragment ?: return null) ?: return null
            val token = fields["token"]?.takeIf(TOKEN::matches) ?: return null
            val (id, secret) = fields["cfId"] to fields["cfSecret"]
            if ((id == null) != (secret == null)) {
                return null
            }
            val port = if (uri.port < 0) "" else ":${uri.port}"
            return PairingOffer(
                publicUrl = "$scheme://$host$port${uri.rawPath.trimEnd('/')}",
                token = token,
                access = if (id != null && secret != null) AccessToken(id, secret) else null,
            )
        }

        private fun fieldsOf(fragment: String): Map<String, String>? {
            val fields = mutableMapOf<String, String>()
            for (field in fragment.split('&')) {
                val value = percentDecoded(field.substringAfter('=', "")) ?: return null
                if (value.isEmpty() || !value.all { it in ' '..'~' } || value.trim() != value) {
                    return null
                }
                if (fields.put(field.substringBefore('='), value) != null) {
                    return null
                }
            }
            return fields
        }
    }
}

private const val MAX_PORT = 65535
private const val HEX = 16
private val LOOPBACK_HOSTS = setOf("127.0.0.1", "[::1]", "localhost")
private val ENCODED = Regex("(?:[!-$&-~]|%[0-9A-Fa-f]{2})*")
private val TOKEN = Regex("[A-Za-z0-9._~-]+")

private fun percentDecoded(encoded: String): String? {
    if (!ENCODED.matches(encoded)) {
        return null
    }
    val bytes = ByteArrayOutputStream(encoded.length)
    var index = 0
    while (index < encoded.length) {
        if (encoded[index] == '%') {
            bytes.write(encoded.substring(index + 1, index + 3).toInt(HEX))
            index += 3
        } else {
            bytes.write(encoded[index].code)
            index++
        }
    }
    return bytes.toString(Charsets.UTF_8.name())
}
