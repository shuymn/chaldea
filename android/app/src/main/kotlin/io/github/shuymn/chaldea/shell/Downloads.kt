package io.github.shuymn.chaldea.shell

import android.content.ContentResolver
import android.content.ContentValues
import android.net.Uri
import android.provider.MediaStore
import android.provider.MediaStore.MediaColumns
import java.io.IOException
import okhttp3.OkHttpClient
import okhttp3.Request

class Downloads(private val resolver: ContentResolver, private val client: OkHttpClient) {
    fun save(request: Request): String =
        client.newCall(request).execute().use { response ->
            if (response.code != 200) {
                throw IOException("the download was answered with ${response.code}")
            }
            val name = attachmentName(response.header("Content-Disposition")) ?: "download"
            val pending =
                ContentValues().apply {
                    put(MediaColumns.DISPLAY_NAME, name)
                    put(MediaColumns.MIME_TYPE, response.header("Content-Type") ?: "application/octet-stream")
                    put(MediaColumns.IS_PENDING, 1)
                }
            val uri =
                resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, pending)
                    ?: throw IOException("the download could not be created")
            try {
                val output = resolver.openOutputStream(uri) ?: throw IOException("the download could not be opened")
                output.use { response.body.byteStream().copyTo(it) }
                resolver.update(uri, ContentValues().apply { put(MediaColumns.IS_PENDING, 0) }, null, null)
            } catch (error: IOException) {
                resolver.delete(uri, null, null)
                throw error
            }
            name
        }
}

private val EXTENDED_NAME = Regex("""filename\*=utf-8''([^;]+)""", RegexOption.IGNORE_CASE)
private val PLAIN_NAME = Regex("""filename=(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))""", RegexOption.IGNORE_CASE)

fun attachmentName(disposition: String?): String? {
    if (disposition == null) {
        return null
    }
    val extended = EXTENDED_NAME.find(disposition)?.let { Uri.decode(it.groupValues[1]) }
    val plain =
        PLAIN_NAME.find(disposition)?.let { match ->
            match.groupValues[1].replace(Regex("""\\(.)"""), "$1").ifEmpty { match.groupValues[2] }
        }
    return (extended ?: plain)?.substringAfterLast('/')?.filterNot(Char::isISOControl)?.takeIf { it.trim('.', ' ') != "" }
}
