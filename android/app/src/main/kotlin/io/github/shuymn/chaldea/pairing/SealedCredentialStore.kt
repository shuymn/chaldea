package io.github.shuymn.chaldea.pairing

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONException
import org.json.JSONObject

interface KeySource {
    fun key(): SecretKey

    fun delete()
}

class UnreadableCredentialsException(cause: Throwable? = null) :
    IOException("the saved pairing cannot be read", cause)

class SealedCredentialStore(private val file: File, private val keys: KeySource) : CredentialStore {
    override fun load(): Credentials? {
        if (!file.exists()) {
            return null
        }
        return try {
            decode(open(file.readBytes()))
        } catch (error: GeneralSecurityException) {
            throw UnreadableCredentialsException(error)
        } catch (_: JSONException) {
            throw UnreadableCredentialsException()
        }
    }

    override fun save(credentials: Credentials) {
        val sealed = seal(encode(credentials))
        val pending = File(file.path + ".tmp")
        FileOutputStream(pending).use {
            it.write(sealed)
            it.fd.sync()
        }
        Files.move(pending.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    override fun wipe() {
        Files.deleteIfExists(file.toPath())
        keys.delete()
    }

    private fun seal(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, keys.key())
        cipher.updateAAD(HEADER)
        check(cipher.iv.size == IV_BYTES)
        return HEADER + cipher.iv + cipher.doFinal(plain)
    }

    private fun open(sealed: ByteArray): ByteArray {
        val body = HEADER.size + IV_BYTES
        if (sealed.size < body || !sealed.copyOf(HEADER.size).contentEquals(HEADER)) {
            throw UnreadableCredentialsException()
        }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, keys.key(), GCMParameterSpec(TAG_BITS, sealed, HEADER.size, IV_BYTES))
        cipher.updateAAD(HEADER)
        return cipher.doFinal(sealed, body, sealed.size - body)
    }

    private fun encode(credentials: Credentials): ByteArray =
        JSONObject()
            .put("publicUrl", credentials.publicUrl)
            .put("deviceToken", credentials.deviceToken)
            .put("hostName", credentials.hostName)
            .putOpt("cfClientId", credentials.access?.clientId)
            .putOpt("cfClientSecret", credentials.access?.clientSecret)
            .toString()
            .toByteArray()

    private fun decode(plain: ByteArray): Credentials {
        val saved = JSONObject(String(plain))
        val access =
            if (saved.has("cfClientId")) {
                AccessToken(saved.getString("cfClientId"), saved.getString("cfClientSecret"))
            } else {
                null
            }
        return Credentials(
            publicUrl = saved.getString("publicUrl"),
            deviceToken = saved.getString("deviceToken"),
            hostName = saved.getString("hostName"),
            access = access,
        )
    }

    private companion object {
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
        val HEADER = byteArrayOf(1)
    }
}
