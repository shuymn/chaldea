package io.github.shuymn.chaldea.shell

import android.content.ContentProvider
import android.content.ContentValues
import android.content.pm.ProviderInfo
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.MediaStore.MediaColumns
import io.github.shuymn.chaldea.pairing.AccessToken
import io.github.shuymn.chaldea.pairing.Credentials
import io.github.shuymn.chaldea.proxy.Upstream
import java.io.File
import java.io.IOException
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.shadows.ShadowContentResolver

private class MediaFiles(val file: File) : ContentProvider() {
    val pending = mutableListOf<Boolean>()
    var type: String? = null
    var deletions = 0

    override fun onCreate() = true

    override fun insert(uri: Uri, values: ContentValues?): Uri {
        pending += values?.getAsInteger(MediaColumns.IS_PENDING) == 1
        type = values?.getAsString(MediaColumns.MIME_TYPE)
        return Uri.withAppendedPath(uri, "1")
    }

    override fun update(uri: Uri, values: ContentValues?, selection: String?, arguments: Array<String>?): Int {
        pending += values?.getAsInteger(MediaColumns.IS_PENDING) == 1
        return 1
    }

    override fun delete(uri: Uri, selection: String?, arguments: Array<String>?) = 1.also { deletions++ }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
        ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode) or ParcelFileDescriptor.MODE_CREATE)

    override fun getType(uri: Uri) = type

    override fun query(uri: Uri, columns: Array<String>?, selection: String?, arguments: Array<String>?, order: String?) = null
}

@RunWith(RobolectricTestRunner::class)
class DownloadsTest {
    private val desktop = MockWebServer().apply { start() }
    private val resolver = RuntimeEnvironment.getApplication().contentResolver
    private val media = MediaFiles(File(RuntimeEnvironment.getApplication().cacheDir, "download"))
    private val upstream =
        Upstream(
            Credentials(desktop.url("/").toString().trimEnd('/'), "device-token", "workstation", AccessToken("id", "secret")),
            OkHttpClient(),
        )

    @Before
    fun register() {
        media.attachInfo(RuntimeEnvironment.getApplication(), ProviderInfo().apply { authority = MediaStore.AUTHORITY })
        ShadowContentResolver.registerProviderInternal(MediaStore.AUTHORITY, media)
    }

    @After fun stop() = desktop.close()

    private fun save(response: MockResponse.Builder): String {
        desktop.enqueue(response.build())
        return Downloads(resolver, upstream.client).save(checkNotNull(upstream.request("/files/s?path=%2Fa&download=1")).build())
    }

    @Test
    fun `a file is stored under its own name with the device's credentials`() {
        val content = "x".repeat(100_000)
        val name = save(MockResponse.Builder()
                    .body(content)
                    .addHeader("Content-Type", "text/plain")
                    .addHeader("Content-Disposition", "attachment; filename=\"a b.txt\""))
        assertEquals("a b.txt", name)
        assertEquals(content, media.file.readText())
        assertEquals(listOf(true, false), media.pending)
        assertEquals("text/plain", media.type)
        val request = desktop.takeRequest()
        assertEquals("Bearer device-token", request.headers["Authorization"])
        assertEquals("secret", request.headers["CF-Access-Client-Secret"])
    }

    @Test
    fun `failed downloads leave nothing behind`() {
        for (response in
            listOf(
                MockResponse.Builder().code(302).addHeader("Location", desktop.url("/elsewhere").toString()),
                MockResponse.Builder().code(404),
                MockResponse.Builder().body("x".repeat(100_000)).onResponseBody(SocketEffect.CloseSocket()),
            )) {
            assertThrows(IOException::class.java) { save(response) }
        }
        assertEquals(listOf(true), media.pending)
        assertEquals(1, media.deletions)
    }

    @Test
    fun `names come from the disposition alone`() {
        for ((disposition, name) in
            mapOf(
                "attachment; filename=a.txt" to "a.txt",
                "attachment; filename=\"a \\\"b\\\".txt\"" to "a \"b\".txt",
                "attachment; filename*=utf-8''%E5%A0%B1%E5%91%8A%20a.md" to "報告 a.md",
                "attachment; filename=\"../../a.txt\"" to "a.txt",
            )) {
            assertEquals(name, attachmentName(disposition))
        }
        for (disposition in listOf(null, "attachment", "attachment; filename=\"..\"", "attachment; filename=\"a/\"")) {
            assertNull(attachmentName(disposition))
        }
    }
}
