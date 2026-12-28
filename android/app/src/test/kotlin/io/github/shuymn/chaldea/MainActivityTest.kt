package io.github.shuymn.chaldea

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient.FileChooserParams
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsCompat.Type
import io.github.shuymn.chaldea.pairing.AccessToken
import io.github.shuymn.chaldea.pairing.CredentialStore
import io.github.shuymn.chaldea.pairing.Credentials
import io.github.shuymn.chaldea.pairing.UnreadableCredentialsException
import io.github.shuymn.chaldea.shell.HostBridge
import java.net.ConnectException
import java.net.Socket
import java.net.URI
import java.util.concurrent.Executor
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToast

class MemoryStore(var saved: Credentials? = null, var failure: Exception? = null) : CredentialStore {
    override fun load() = failure?.let { throw it } ?: saved

    override fun save(credentials: Credentials) {
        saved = credentials
    }

    override fun wipe() {
        saved = null
    }
}

class TestApplication : ChaldeaApplication() {
    override val credentials = MemoryStore()
    override val background = Executor(Runnable::run)
}

@RunWith(RobolectricTestRunner::class)
@Config(application = TestApplication::class)
class MainActivityTest {
    private val desktop = MockWebServer().apply { start() }
    private val app = RuntimeEnvironment.getApplication() as TestApplication
    private val paired = Credentials(desktop.url("/").toString().trimEnd('/'), "device-token", "workstation")
    private lateinit var controller: ActivityController<MainActivity>
    private val activity
        get() = controller.get()

    @After
    fun stop() {
        controller.close()
        desktop.close()
    }

    private fun launch(credentials: Credentials? = paired) {
        app.credentials.saved = credentials
        controller = Robolectric.buildActivity(MainActivity::class.java).setup()
        idle()
    }

    private fun idle() = shadowOf(Looper.getMainLooper()).idle()

    private fun <T : View> find(id: Int): T? = activity.findViewById(id)

    private val webView
        get() = checkNotNull(find<WebView>(R.id.workbench))

    private val status
        get() = checkNotNull(find<TextView>(R.id.pairing_status)).text.toString()

    private fun click(id: Int) {
        checkNotNull(find<Button>(id)).performClick()
        idle()
    }

    private fun pair(link: String) {
        checkNotNull(find<EditText>(R.id.pairing_link)).setText(link)
        click(R.id.pair)
    }

    private var injected = ""
    private val lastScript
        get() = shadowOf(webView).lastEvaluatedJavascript.orEmpty()

    private fun post(type: String, vararg fields: Pair<String, Any>, key: String = keyIn(injected)) {
        val message = JSONObject(mapOf("key" to key, "type" to type, *fields)).toString()
        (shadowOf(webView).getJavascriptInterface("chaldeaPort") as HostBridge.Port).postMessage(message)
        idle()
    }

    private fun keyIn(script: String) = checkNotNull(Regex("""key: "([^"]+)"""").find(script)).groupValues[1]

    private fun pageStarts() {
        shadowOf(webView).webViewClient.onPageStarted(webView, webView.url, null)
        injected = lastScript
    }

    private fun request(url: String, mainFrame: Boolean = true, gesture: Boolean = false) =
        object : WebResourceRequest {
            override fun getUrl(): Uri = Uri.parse(url)

            override fun isForMainFrame() = mainFrame

            override fun isRedirect() = false

            override fun hasGesture() = gesture

            override fun getMethod() = "GET"

            override fun getRequestHeaders() = emptyMap<String, String>()
        }

    private fun portOf(address: String) = URI(address).port

    @Test
    fun `an unpaired phone is paired from a link`() {
        launch(credentials = null)
        assertNotNull(find(R.id.onboarding))
        assertNull(find(R.id.workbench))
        val address = paired.publicUrl

        pair("https://chaldea.example.com/")
        assertEquals(activity.getString(R.string.invalid_link), status)
        for ((code, message) in mapOf(401 to R.string.pairing_rejected, 302 to R.string.pairing_redirected, 500 to R.string.pairing_unexpected)) {
            desktop.enqueue(MockResponse.Builder().code(code).build())
            pair("$address/#token=one-time")
            assertEquals(activity.getString(message), status)
            assertTrue(checkNotNull(find<Button>(R.id.pair)).isEnabled)
        }
        assertNull(app.credentials.saved)

        desktop.enqueue(MockResponse.Builder().body("""{"deviceToken":"device-token","hostName":"workstation"}""").build())
        pair("$address/#token=one-time&cfId=id.access&cfSecret=a%20b")
        assertEquals(paired.copy(access = AccessToken("id.access", "a b")), app.credentials.saved)
        assertNull(find(R.id.onboarding))
        assertTrue(Regex("http://127\\.0\\.0\\.1:\\d+/_cap_[0-9a-f]{32}/").matches(checkNotNull(webView.url)))
    }

    @Test
    @Suppress("DEPRECATION")
    fun `scanning asks for the camera and falls back to the link`() {
        launch(credentials = null)
        click(R.id.scan)
        val asked = shadowOf(activity).lastRequestedPermission
        assertEquals(listOf(Manifest.permission.CAMERA), asked.requestedPermissions.toList())
        activity.onRequestPermissionsResult(asked.requestCode, asked.requestedPermissions, intArrayOf(PackageManager.PERMISSION_DENIED))
        idle()
        assertEquals(activity.getString(R.string.camera_denied), status)
    }

    @Test
    fun `an unreadable pairing asks to pair again`() {
        app.credentials.failure = UnreadableCredentialsException()
        launch()
        assertNotNull(find(R.id.onboarding))
        assertEquals(activity.getString(R.string.unreadable_pairing), status)
    }

    @Test
    fun `a paired phone opens the workbench through a private proxy`() {
        launch()
        assertNull(find(R.id.onboarding))
        val address = checkNotNull(webView.url)
        desktop.enqueue(MockResponse.Builder().body("app").build())
        Socket("127.0.0.1", portOf(address)).use { socket ->
            socket.getOutputStream().write("GET ${URI(address).path} HTTP/1.1\r\nHost: x\r\n\r\n".toByteArray())
            assertTrue(socket.getInputStream().readBytes().decodeToString().startsWith("HTTP/1.1 200"))
        }
        assertEquals("Bearer device-token", desktop.takeRequest().headers["Authorization"])
        assertFalse(webView.settings.allowFileAccess)
        assertFalse(webView.settings.allowContentAccess)
        assertEquals(activity.getColor(R.color.shell), shadowOf(webView).backgroundColor)

        shadowOf(webView).webViewClient.onPageStarted(webView, "https://example.com/", null)
        assertFalse(lastScript.contains("androidShell"))
        pageStarts()
        assertTrue(injected.contains("pairedHost: \"workstation\""))
    }

    @Test
    fun `the page decides whether back stays inside it`() {
        launch()
        pageStarts()
        val dispatcher = activity.onBackPressedDispatcher
        assertFalse(dispatcher.hasEnabledCallbacks())
        post("setCanGoBack", "canGoBack" to true, key = "forged")
        assertFalse(dispatcher.hasEnabledCallbacks())
        post("setCanGoBack", "canGoBack" to true)
        assertTrue(dispatcher.hasEnabledCallbacks())

        dispatcher.onBackPressed()
        val shadow = shadowOf(webView)
        assertTrue(lastScript.contains("receive?.back"))
        shadow.lastEvaluatedJavascriptCallback.onReceiveValue("true")
        assertFalse(activity.isFinishing)
        assertTrue(dispatcher.hasEnabledCallbacks())

        dispatcher.onBackPressed()
        shadow.lastEvaluatedJavascriptCallback.onReceiveValue("false")
        assertTrue(activity.isFinishing)
        post("setCanGoBack", "canGoBack" to false)
        assertFalse(dispatcher.hasEnabledCallbacks())
    }

    @Test
    fun `the clipboard answers through the bridge`() {
        launch()
        pageStarts()
        val clipboard = activity.getSystemService(ClipboardManager::class.java)
        post("copyText", "id" to 1, "text" to "copied")
        assertEquals("copied", clipboard.primaryClip?.getItemAt(0)?.text)
        assertNull(clipboard.primaryClip?.getItemAt(0)?.htmlText)
        assertEquals("""window.host?.receive?.settle?.(1, true, "")""", lastScript)
        post("copyText", "id" to 3, "text" to "copied", "html" to "<b>copied</b>")
        assertEquals("copied", clipboard.primaryClip?.getItemAt(0)?.text)
        assertEquals("<b>copied</b>", clipboard.primaryClip?.getItemAt(0)?.htmlText)
        assertTrue(clipboard.primaryClip?.description?.hasMimeType("text/html") == true)
        post("readClipboardText", "id" to 4)
        assertEquals("""window.host?.receive?.settle?.(4, true, "copied")""", lastScript)
        clipboard.setPrimaryClip(ClipData.newPlainText(null, "a\"\n\u2028b"))
        post("readClipboardText", "id" to 2)
        assertEquals("""window.host?.receive?.settle?.(2, true, "a\"\n\u2028b")""", lastScript)
    }

    private fun choosing(mode: Int) =
        object : FileChooserParams() {
            override fun getMode() = mode

            override fun getAcceptTypes() = arrayOf("image/*")

            override fun isCaptureEnabled() = false

            override fun getTitle() = null

            override fun getFilenameHint() = null

            override fun createIntent() = Intent(Intent.ACTION_GET_CONTENT).setType("image/*")
        }

    private val answers = mutableListOf<List<String>?>()

    private fun askForFiles(mode: Int = FileChooserParams.MODE_OPEN_MULTIPLE): Intent? {
        val chrome = checkNotNull(shadowOf(webView).webChromeClient)
        assertTrue(chrome.onShowFileChooser(webView, { uris -> answers += uris?.map(Uri::toString) }, choosing(mode)))
        return shadowOf(activity).nextStartedActivity
    }

    private fun choose(intent: Intent?, resultCode: Int, data: Intent?) {
        shadowOf(activity).receiveResult(checkNotNull(intent), resultCode, data)
        idle()
    }

    private fun picked(vararg uris: String) =
        Intent().apply {
            clipData =
                ClipData.newRawUri(null, Uri.parse(uris.first())).apply {
                    uris.drop(1).forEach { addItem(ClipData.Item(Uri.parse(it))) }
                }
        }

    @Test
    fun `picked files are answered to the page`() {
        launch()
        val several = askForFiles()
        assertEquals("image/*", several?.type)
        assertTrue(several?.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false) == true)
        choose(several, Activity.RESULT_OK, picked("content://photos/1", "content://photos/2"))
        choose(askForFiles(), Activity.RESULT_OK, picked("content://photos/1", "file:///data/data/io.github.shuymn.chaldea/files/a"))
        val one = askForFiles(FileChooserParams.MODE_OPEN)
        assertFalse(one?.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false) == true)
        choose(one, Activity.RESULT_OK, Intent().setData(Uri.parse("content://photos/3")))
        assertEquals(
            listOf(listOf("content://photos/1", "content://photos/2"), listOf("content://photos/1"), listOf("content://photos/3")),
            answers,
        )
    }

    @Test
    fun `a file choice that comes to nothing is still answered`() {
        launch()
        choose(askForFiles(), Activity.RESULT_CANCELED, null)
        assertEquals(listOf(null), answers)
        choose(askForFiles(), Activity.RESULT_OK, null)
        assertEquals(listOf(null, null), answers)

        askForFiles()
        assertEquals(2, answers.size)
        askForFiles()
        assertEquals(listOf(null, null, null), answers)
        pageStarts()
        post("disconnect")
        assertEquals(listOf(null, null, null, null), answers)
    }

    @Test
    fun `a phone without a file picker answers at once`() {
        launch()
        shadowOf(app).checkActivities(true)
        assertNull(askForFiles())
        assertEquals(listOf(null), answers)
        assertEquals(activity.getString(R.string.no_file_picker), ShadowToast.getTextOfLatestToast())
    }

    @Test
    fun `disconnecting erases the pairing and stops the proxy`() {
        launch()
        pageStarts()
        post("setCanGoBack", "canGoBack" to true)
        val (view, port) = webView to portOf(checkNotNull(webView.url))
        post("disconnect")
        assertNull(app.credentials.saved)
        assertNotNull(find(R.id.onboarding))
        assertNull(find(R.id.workbench))
        assertTrue(shadowOf(view).wasDestroyCalled())
        assertTrue(shadowOf(view).wasClearCacheCalled())
        assertFalse(activity.onBackPressedDispatcher.hasEnabledCallbacks())
        assertThrows(ConnectException::class.java) { Socket("127.0.0.1", port) }
    }

    @Test
    fun `folding keeps the activity and its web view`() {
        launch()
        val (kept, view, address) = Triple(activity, webView, webView.url)
        for ((width, height) in listOf(816 to 616, 416 to 657)) {
            val folded =
                Configuration(activity.resources.configuration).apply {
                    screenWidthDp = width
                    screenHeightDp = height
                    smallestScreenWidthDp = minOf(width, height)
                    orientation = if (width > height) Configuration.ORIENTATION_LANDSCAPE else Configuration.ORIENTATION_PORTRAIT
                    densityDpi += 40
                    colorMode = Configuration.COLOR_MODE_WIDE_COLOR_GAMUT_YES
                }
            controller.configurationChange(folded)
            idle()
            assertSame(kept, activity)
            assertSame(view, webView)
        }
        assertEquals(address, webView.url)
        assertFalse(shadowOf(view).wasDestroyCalled())
        val declared = activity.packageManager.getActivityInfo(activity.componentName, 0)
        assertEquals(0, ActivityInfo.CONFIG_COLOR_MODE and declared.configChanges.inv())
        assertEquals(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING, declared.softInputMode)
    }

    @Test
    fun `insets reach the page once`() {
        launch()
        val density = activity.resources.displayMetrics.density
        val insets =
            WindowInsetsCompat.Builder()
                .setInsets(Type.statusBars(), Insets.of(0, (24 * density).toInt(), 0, 0))
                .setInsets(Type.navigationBars(), Insets.of(0, 0, 0, (16 * density).toInt()))
                .setInsets(Type.ime(), Insets.of(0, 0, 0, (280 * density).toInt()))
                .build()
        val left = ViewCompat.dispatchApplyWindowInsets(webView.parent as View, insets)
        val script = lastScript
        assertTrue(script, script.contains("\"--safe-top\", \"24.00px\""))
        assertTrue(script, script.contains("\"--bottom-dock-inset\", \"280.00px\""))
        assertEquals(Insets.NONE, left.getInsets(Type.systemBars() or Type.displayCutout() or Type.ime()))
        assertFalse(left.isConsumed)
        shadowOf(webView).webViewClient.onPageCommitVisible(webView, webView.url)
        assertEquals(script, lastScript)
    }

    @Test
    fun `returning to the app wakes the page`() {
        launch()
        assertFalse(lastScript.contains("chaldea:wake"))
        controller.pause().stop().restart().start().resume()
        assertEquals("""window.dispatchEvent(new Event("chaldea:wake"))""", lastScript)
    }

    @Test
    fun `only the proxy is browsed in the app`() {
        launch()
        val client = shadowOf(webView).webViewClient
        val address = checkNotNull(webView.url)
        fun leaves(request: WebResourceRequest): Intent? {
            assertTrue(client.shouldOverrideUrlLoading(webView, request))
            return shadowOf(activity).nextStartedActivity
        }
        for (entry in listOf("", "#/sessions/a", "index.html", "index.html#/", "?#/")) {
            assertFalse(entry, client.shouldOverrideUrlLoading(webView, request(address + entry)))
        }
        for (path in listOf("widgets/a", "index.html?a=1", "?a=1", "assets/index.js", "api/health", "index.html/../widgets/a")) {
            assertNull(path, leaves(request(address + path, gesture = true)))
        }
        desktop.enqueue(MockResponse.Builder().code(404).build())
        assertNull(leaves(request("${address}files/session?path=%2Fa&download=1", gesture = true)))
        assertEquals("/files/session?path=%2Fa&download=1", desktop.takeRequest().target)
        desktop.enqueue(MockResponse.Builder().code(404).build())
        assertNull(leaves(request("${address}attachments/a?download=1", gesture = true)))
        assertEquals("/attachments/a?download=1", desktop.takeRequest().target)
        assertFalse(client.shouldOverrideUrlLoading(webView, request("${address}files/a?path=x", mainFrame = false)))
        assertFalse(client.shouldOverrideUrlLoading(webView, request("${address}widgets/a", mainFrame = false)))
        for (url in listOf("https://example.com/a", address.replace("_cap_", "_cap_0"))) {
            val opened = checkNotNull(leaves(request(url)))
            assertEquals(Intent.ACTION_VIEW to url, opened.action to opened.dataString)
        }
        assertEquals("https://example.com/", leaves(request("https://example.com/", mainFrame = false, gesture = true))?.dataString)
        assertNull(leaves(request("https://example.com/", mainFrame = false)))
        for (url in listOf("file:///etc/hosts", "intent://x#Intent;end", "javascript:1", "content://x/1")) {
            assertNull(leaves(request(url, gesture = true)))
        }
    }

    @Test
    fun `a page that cannot be loaded offers a way out`() {
        launch()
        val client = shadowOf(webView).webViewClient
        fun answer(code: Int, mainFrame: Boolean = true) {
            val response = WebResourceResponse("text/plain", "utf-8", code, "Error", emptyMap(), null)
            client.onReceivedHttpError(webView, request(checkNotNull(webView.url), mainFrame), response)
            client.onPageFinished(webView, webView.url)
        }
        answer(500, mainFrame = false)
        assertNull(find(R.id.connection_notice))
        answer(502)
        assertNotNull(find(R.id.connection_notice))
        click(R.id.retry)
        pageStarts()
        client.onPageFinished(webView, webView.url)
        assertNotNull(find(R.id.connection_notice))
        post("daemonConnected")
        assertNull(find(R.id.connection_notice))
        answer(401)
        click(R.id.disconnect)
        assertNull(app.credentials.saved)
        assertNotNull(find(R.id.onboarding))
    }

    private fun fetch(path: String): Int {
        val address = URI(checkNotNull(webView.url) + path)
        return Socket(address.host, address.port).use { socket ->
            socket.getOutputStream().write("GET ${address.path} HTTP/1.1\r\nHost: x\r\n\r\n".toByteArray())
            socket.getInputStream().bufferedReader().readText().split(' ')[1].toInt()
        }
    }

    private val noticed
        get() = find<ViewGroup>(R.id.connection_notice)?.let { (it.getChildAt(0) as TextView).text.toString() }

    @Test
    fun `a stream that fails before the page starts offers a way out`() {
        launch()
        pageStarts()
        shadowOf(webView).webViewClient.onPageFinished(webView, webView.url)
        assertNull(noticed)
        post("daemonDisconnected")
        assertEquals(activity.getString(R.string.unreachable), noticed)
        val notice = find<View>(R.id.connection_notice)
        post("daemonDisconnected")
        assertSame(notice, find(R.id.connection_notice))
        post("daemonConnected")
        assertNull(noticed)
        post("daemonDisconnected")
        assertNull(noticed)
    }

    @Test
    fun `a phone unpaired from the desktop offers a way out`() {
        launch()
        pageStarts()
        post("daemonConnected")
        post("setCanGoBack", "canGoBack" to true)
        desktop.enqueue(MockResponse.Builder().code(401).build())
        assertEquals(401, fetch("api/queries"))
        idle()
        assertEquals(activity.getString(R.string.unpaired), noticed)
        assertFalse(activity.onBackPressedDispatcher.hasEnabledCallbacks())
        post("daemonDisconnected")
        assertEquals(activity.getString(R.string.unpaired), noticed)

        post("daemonConnected")
        assertNull(noticed)
        assertTrue(activity.onBackPressedDispatcher.hasEnabledCallbacks())

        desktop.enqueue(MockResponse.Builder().code(401).build())
        fetch("ws")
        idle()
        click(R.id.disconnect)
        assertNull(app.credentials.saved)
        assertNotNull(find(R.id.onboarding))
    }

    @Test
    fun `an unpaired phone is named even after a failed start`() {
        launch()
        pageStarts()
        post("daemonDisconnected")
        assertEquals(activity.getString(R.string.unreachable), noticed)
        desktop.enqueue(MockResponse.Builder().code(401).build())
        fetch("ws")
        idle()
        assertEquals(activity.getString(R.string.unpaired), noticed)
    }

    @Test
    @Suppress("DEPRECATION")
    fun `a lost renderer opens a new web view`() {
        launch()
        val lost = webView
        val crash =
            object : RenderProcessGoneDetail() {
                override fun didCrash() = true

                override fun rendererPriorityAtExit() = 0
            }
        shadowOf(lost).webViewClient.onRenderProcessGone(lost, crash)
        idle()
        assertTrue(lost !== webView)
        assertTrue(shadowOf(lost).wasDestroyCalled())
        assertNotNull(webView.url)
    }

    @Test
    fun `downloads outside the proxy are ignored`() {
        launch()
        val listener = shadowOf(webView).downloadListener
        listener.onDownloadStart("https://example.com/a", null, null, null, 0)
        idle()
        assertNull(ShadowToast.getLatestToast())
        desktop.enqueue(MockResponse.Builder().code(404).build())
        listener.onDownloadStart("${webView.url}files/session?path=%2Fa%20b&download=1", null, null, null, 0)
        idle()
        assertEquals("/files/session?path=%2Fa%20b&download=1", desktop.takeRequest().target)
        assertEquals(activity.getString(R.string.download_failed), ShadowToast.getTextOfLatestToast())
    }
}
