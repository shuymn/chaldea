package io.github.shuymn.chaldea.pairing

import java.io.File
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

class MemoryKey : KeySource {
    private var current: SecretKey? = null

    override fun key(): SecretKey =
        current ?: KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { current = it }

    override fun delete() {
        current = null
    }
}

@RunWith(RobolectricTestRunner::class)
class SealedCredentialStoreTest {
    @get:Rule val folder = TemporaryFolder()

    private val keys = MemoryKey()
    private val credentials =
        Credentials("https://chaldea.example.com", "synthetic-device-token", "workstation", AccessToken("id.access", "a b+c"))
    private lateinit var file: File
    private lateinit var store: SealedCredentialStore

    @Before
    fun open() {
        file = File(folder.root, "pairing")
        store = SealedCredentialStore(file, keys)
    }

    @Test
    fun `credentials survive a restart`() {
        assertNull(store.load())
        for (saved in listOf(credentials, credentials.copy(access = null))) {
            store.save(saved)
            assertEquals(saved, SealedCredentialStore(file, keys).load())
        }
        assertEquals(listOf("pairing"), folder.root.list()?.toList())
    }

    @Test
    fun `the file reveals nothing and never repeats`() {
        store.save(credentials)
        val first = file.readBytes()
        store.save(credentials)
        val second = file.readBytes()
        val content = String(first, Charsets.ISO_8859_1)
        for (secret in listOf(credentials.deviceToken, credentials.publicUrl, "id.access")) {
            assertFalse(content.contains(secret))
        }
        assertNotEquals(first.slice(1..12), second.slice(1..12))
        assertNotEquals(first.toList(), second.toList())
    }

    @Test
    fun `a changed byte anywhere is rejected`() {
        store.save(credentials)
        val sealed = file.readBytes()
        for (index in sealed.indices) {
            file.writeBytes(sealed.clone().also { it[index] = (it[index].toInt() xor 1).toByte() })
            assertThrows("byte $index", UnreadableCredentialsException::class.java) { store.load() }
        }
        for (length in listOf(0, 1, 12, 28, sealed.size - 1)) {
            file.writeBytes(sealed.copyOf(length))
            assertThrows("length $length", UnreadableCredentialsException::class.java) { store.load() }
        }
    }

    @Test
    fun `another key opens nothing`() {
        store.save(credentials)
        assertThrows(UnreadableCredentialsException::class.java) { SealedCredentialStore(file, MemoryKey()).load() }
    }

    @Test
    fun `wiping removes the file and its key`() {
        store.save(credentials)
        val sealed = file.readBytes()
        val key = keys.key()
        store.wipe()
        assertFalse(file.exists())
        assertNull(store.load())
        assertNotEquals(key, keys.key())
        file.writeBytes(sealed)
        assertThrows(UnreadableCredentialsException::class.java) { store.load() }
    }

    @Test
    fun `credentials keep their secrets out of logs`() {
        assertFalse(credentials.toString().contains(credentials.deviceToken))
        assertFalse(credentials.access.toString().contains("a b+c"))
    }
}
