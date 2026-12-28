package io.github.shuymn.chaldea.pairing

import java.io.IOException
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONException
import org.json.JSONObject

class PairingException(val reason: Reason, cause: Throwable? = null) : IOException(reason.name, cause) {
    enum class Reason {
        REJECTED,
        REDIRECTED,
        UNREACHABLE,
        UNEXPECTED,
    }
}

fun Request.Builder.authorize(token: String, access: AccessToken?): Request.Builder {
    header("Authorization", "Bearer $token")
    if (access != null) {
        header("CF-Access-Client-Id", access.clientId)
        header("CF-Access-Client-Secret", access.clientSecret)
    }
    return this
}

fun OkHttpClient.withoutRedirects(): OkHttpClient =
    newBuilder().followRedirects(false).followSslRedirects(false).build()

class PairingClient(client: OkHttpClient) {
    private val client = client.withoutRedirects()

    fun redeem(offer: PairingOffer): Credentials {
        val request =
            Request.Builder()
                .url("${offer.publicUrl}/api/pair")
                .post(ByteArray(0).toRequestBody())
                .authorize(offer.token, offer.access)
                .build()
        return try {
            client.newCall(request).execute().use { credentialsFrom(it, offer) }
        } catch (error: PairingException) {
            throw error
        } catch (error: IOException) {
            throw PairingException(PairingException.Reason.UNREACHABLE, error)
        }
    }

    private fun credentialsFrom(response: Response, offer: PairingOffer): Credentials {
        when (response.code) {
            200 -> Unit
            in 300..399 -> throw PairingException(PairingException.Reason.REDIRECTED)
            401, 403 -> throw PairingException(PairingException.Reason.REJECTED)
            else -> throw PairingException(PairingException.Reason.UNEXPECTED)
        }
        val source = response.body.source()
        if (source.request(MAX_ANSWER_BYTES + 1)) {
            throw PairingException(PairingException.Reason.UNEXPECTED)
        }
        return try {
            val answer = JSONObject(source.readUtf8())
            val token = answer.getString("deviceToken")
            if (!DEVICE_TOKEN.matches(token)) {
                throw PairingException(PairingException.Reason.UNEXPECTED)
            }
            Credentials(offer.publicUrl, token, answer.getString("hostName"), offer.access)
        } catch (_: JSONException) {
            throw PairingException(PairingException.Reason.UNEXPECTED)
        }
    }

    private companion object {
        const val MAX_ANSWER_BYTES = 64L * 1024
        val DEVICE_TOKEN = Regex("[!-~]+")
    }
}
