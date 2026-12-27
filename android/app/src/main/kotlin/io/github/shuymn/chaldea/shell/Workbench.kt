package io.github.shuymn.chaldea.shell

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.view.View
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import io.github.shuymn.chaldea.R
import io.github.shuymn.chaldea.pairing.Credentials
import io.github.shuymn.chaldea.proxy.LoopbackAuthProxy
import io.github.shuymn.chaldea.proxy.Upstream
import java.io.Closeable
import java.util.UUID
import okhttp3.OkHttpClient
import okhttp3.Request

interface WorkbenchHost : HostActions {
    val context: Context

    fun open(intent: Intent)

    fun download(request: Request)

    fun loaded()

    fun failed(status: Int?)

    fun rendererGone()
}

class Workbench(credentials: Credentials, client: OkHttpClient, private val host: WorkbenchHost) : Closeable {
    private val upstream = Upstream(credentials, client)
    private val proxy = LoopbackAuthProxy(upstream)
    private var insets = WebInsets(0f, 0f)
    private var failed = false

    val webView = WebView(host.context)
    val address = proxy.baseUrl
    private val entries = setOf(address, address + "index.html")
    val bridge = HostBridge(webView, proxy.origin, UUID.randomUUID().toString(), credentials.hostName, host)

    init {
        configure(webView.settings)
        webView.id = R.id.workbench
        webView.setBackgroundColor(host.context.getColor(R.color.shell))
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.webViewClient = Client()
        webView.setDownloadListener { url, _, _, _, _ -> requestOf(url)?.let(host::download) }
        bridge.attach()
    }

    fun load() {
        failed = false
        webView.loadUrl(address)
    }

    fun apply(next: WebInsets) {
        insets = next
        syncInsets()
    }

    fun forget() {
        webView.clearCache(true)
        webView.clearHistory()
        WebStorage.getInstance().deleteAllData()
        CookieManager.getInstance().removeAllCookies(null)
    }

    override fun close() {
        proxy.close()
        webView.destroy()
    }

    private fun syncInsets() = webView.evaluateJavascript(insets.script(), null)

    private fun requestOf(url: String): Request? =
        if (url.startsWith(address)) upstream.request("/" + url.removePrefix(address))?.build() else null

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure(settings: WebSettings) {
        settings.javaScriptEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.cacheMode = WebSettings.LOAD_NO_CACHE
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.textZoom = 100
    }

    internal inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if (url.toString().startsWith(address)) {
                return request.isForMainFrame && !staysOnPage(url)
            }
            if (url.scheme in WEB_SCHEMES && (request.isForMainFrame || request.hasGesture())) {
                host.open(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) = bridge.pageStarted(url)

        override fun onPageCommitVisible(view: WebView, url: String) = syncInsets()

        override fun onPageFinished(view: WebView, url: String) {
            syncInsets()
            if (!failed) {
                host.loaded()
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) {
                fail(null)
            }
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame) {
                fail(response.statusCode)
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            host.rendererGone()
            return true
        }

        private fun staysOnPage(url: Uri): Boolean {
            if (url.encodedQuery.isNullOrEmpty() && url.buildUpon().clearQuery().fragment(null).build().toString() in entries) {
                return true
            }
            if (url.toString().startsWith(address + "files/")) {
                requestOf(url.toString())?.let(host::download)
            }
            return false
        }

        private fun fail(status: Int?) {
            failed = true
            host.failed(status)
        }
    }

    private companion object {
        val WEB_SCHEMES = setOf("http", "https")
    }
}
