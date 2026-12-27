package io.github.shuymn.chaldea.proxy

import io.github.shuymn.chaldea.pairing.Credentials
import io.github.shuymn.chaldea.pairing.authorize
import io.github.shuymn.chaldea.pairing.withoutRedirects
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request

class Upstream(private val credentials: Credentials, client: OkHttpClient) {
    private val base = credentials.publicUrl.toHttpUrl()

    val client: OkHttpClient =
        client
            .withoutRedirects()
            .newBuilder()
            .pingInterval(PING_SECONDS, TimeUnit.SECONDS)
            .readTimeout(READ_SECONDS, TimeUnit.SECONDS)
            .build()

    fun request(target: String): Request.Builder? {
        val url = resolve(target) ?: return null
        return Request.Builder().url(url).authorize(credentials.deviceToken, credentials.access)
    }

    private fun resolve(target: String): HttpUrl? {
        val prefix = base.encodedPath.trimEnd('/')
        val url =
            base
                .newBuilder()
                .encodedPath(prefix + target.substringBefore('?'))
                .encodedQuery(target.substringAfter('?', "").takeIf { '?' in target })
                .build()
        return url.takeIf { it.encodedPath.startsWith("$prefix/") }
    }

    private companion object {
        const val PING_SECONDS = 20L
        const val READ_SECONDS = 120L
    }
}
