package io.github.shuymn.chaldea.shell

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.view.View
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebChromeClient.FileChooserParams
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
import io.github.shuymn.chaldea.proxy.UNAUTHORIZED
import io.github.shuymn.chaldea.proxy.Upstream
import java.io.Closeable
import java.util.UUID
import okhttp3.OkHttpClient
import okhttp3.Request

enum class Failure {
    UNREACHABLE,
    UNPAIRED,
}

interface WorkbenchHost : HostActions {
    val context: Context

    fun open(intent: Intent)

    fun chooseFiles(intent: Intent): Boolean

    fun download(request: Request)

    fun loaded()

    fun failed(failure: Failure)

    fun rendererGone()
}

class Workbench(credentials: Credentials, client: OkHttpClient, private val host: WorkbenchHost) : Closeable {
    private val upstream = Upstream(credentials, client)
    private val proxy =
        LoopbackAuthProxy(upstream) { host.context.mainExecutor.execute { if (!closed) fail(Failure.UNPAIRED) } }
    private var insets = WebInsets(0f, 0f)
    private var bootstrapped = false
    private var failure: Failure? = null
    private var closed = false
    private var choosing: ValueCallback<Array<Uri>>? = null

    val webView = WebView(host.context)
    val address = proxy.baseUrl
    private val entries = setOf(address, address + "index.html")
    val bridge = HostBridge(webView, proxy.origin, UUID.randomUUID().toString(), credentials.hostName, host, ::connectionChanged)

    init {
        configure(webView.settings)
        webView.id = R.id.workbench
        webView.setBackgroundColor(host.context.getColor(R.color.shell))
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        webView.webViewClient = Client()
        webView.webChromeClient = Chrome()
        webView.setDownloadListener { url, _, _, _, _ -> requestOf(url)?.let(host::download) }
        bridge.attach()
    }

    fun load() {
        bootstrapped = false
        failure = null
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
        closed = true
        settleFiles(null)
        proxy.close()
        webView.destroy()
    }

    fun filesChosen(resultCode: Int, data: Intent?) {
        val chosen = data?.clipData?.let { clip -> List(clip.itemCount) { clip.getItemAt(it).uri } } ?: listOf(data?.data)
        val readable = chosen.filterNotNull().filter { it.scheme == ContentResolver.SCHEME_CONTENT }
        settleFiles(readable.toTypedArray().takeIf { resultCode == Activity.RESULT_OK && it.isNotEmpty() })
    }

    private fun settleFiles(chosen: Array<Uri>?) {
        val waiting = choosing
        choosing = null
        waiting?.onReceiveValue(chosen)
    }

    private fun connectionChanged(connected: Boolean) {
        if (connected) {
            bootstrapped = true
            failure = null
            host.loaded()
        } else if (!bootstrapped) {
            fail(Failure.UNREACHABLE)
        }
    }

    private fun fail(next: Failure) {
        val current = failure
        if (current == null || next > current) {
            failure = next
            host.failed(next)
        }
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
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) {
                fail(Failure.UNREACHABLE)
            }
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame) {
                fail(if (response.statusCode == UNAUTHORIZED) Failure.UNPAIRED else Failure.UNREACHABLE)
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
            if (DOWNLOADED.any { url.toString().startsWith(address + it) }) {
                requestOf(url.toString())?.let(host::download)
            }
            return false
        }
    }

    internal inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, chosen: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            settleFiles(null)
            choosing = chosen
            val several = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
            if (!host.chooseFiles(params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, several))) {
                settleFiles(null)
            }
            return true
        }
    }

    private companion object {
        val WEB_SCHEMES = setOf("http", "https")
        val DOWNLOADED = listOf("files/", "attachments/")
    }
}
