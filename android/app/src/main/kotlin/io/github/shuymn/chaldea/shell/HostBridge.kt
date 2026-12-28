package io.github.shuymn.chaldea.shell

import android.annotation.SuppressLint
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.github.shuymn.chaldea.R
import org.json.JSONException
import org.json.JSONObject

interface HostActions {
    fun copyText(text: String, html: String?)

    fun readClipboardText(): String

    fun disconnect()

    fun setCanGoBack(canGoBack: Boolean)
}

class HostBridge(
    private val webView: WebView,
    private val origin: String,
    private val key: String,
    hostName: String,
    private val actions: HostActions,
    private val onConnection: (connected: Boolean) -> Unit,
) {
    private val script =
        webView.resources
            .openRawResource(R.raw.host)
            .use { String(it.readBytes()) }
            .replace("__KEY__", quoted(key))
            .replace("__HOST_NAME__", quoted(hostName))
    private var injectedAtStart = false

    @SuppressLint("JavascriptInterface", "RequiresFeature")
    fun attach() {
        if (supports(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, PORT, setOf(origin)) { _, message, _, isMainFrame, _ ->
                message.data?.takeIf { isMainFrame }?.let(::receive)
            }
        } else {
            webView.addJavascriptInterface(Port(), PORT)
        }
        if (supports(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, script, setOf(origin))
            injectedAtStart = true
        }
    }

    fun pageStarted(url: String) {
        if (!injectedAtStart && url.startsWith("$origin/")) {
            webView.evaluateJavascript(script, null)
        }
    }

    fun back(handled: (Boolean) -> Unit) {
        webView.evaluateJavascript("window.host?.receive?.back?.() === true") { handled(it == "true") }
    }

    fun wake() = webView.evaluateJavascript("""window.dispatchEvent(new Event("chaldea:wake"))""", null)

    internal fun receive(message: String) {
        val request =
            try {
                JSONObject(message)
            } catch (_: JSONException) {
                return
            }
        if (request.optString("key") != key) {
            return
        }
        when (request.optString("type")) {
            "copyText" -> settle(request) { actions.copyText(request.getString("text"), request.opt("html") as? String) }
            "readClipboardText" -> settle(request) { actions.readClipboardText() }
            "disconnect" -> actions.disconnect()
            "daemonConnected" -> onConnection(true)
            "daemonDisconnected" -> onConnection(false)
            "setCanGoBack" -> actions.setCanGoBack(request.optBoolean("canGoBack"))
        }
    }

    private fun settle(request: JSONObject, run: () -> Any?) {
        val outcome = runCatching(run)
        val value = outcome.getOrNull() as? String ?: ""
        webView.evaluateJavascript(
            "window.host?.receive?.settle?.(${request.optInt("id")}, ${outcome.isSuccess}, ${quoted(value)})",
            null,
        )
    }

    internal inner class Port {
        @JavascriptInterface
        fun postMessage(message: String) {
            webView.post { receive(message) }
        }
    }

    private companion object {
        const val PORT = "chaldeaPort"

        fun quoted(text: String): String = JSONObject.quote(text).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")

        fun supports(feature: String): Boolean = WebViewFeature.isFeatureSupported(feature)
    }
}
