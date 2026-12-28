package io.github.shuymn.chaldea

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsCompat.Type
import io.github.shuymn.chaldea.pairing.Credentials
import io.github.shuymn.chaldea.pairing.PairingClient
import io.github.shuymn.chaldea.pairing.PairingException
import io.github.shuymn.chaldea.pairing.PairingOffer
import io.github.shuymn.chaldea.pairing.withoutRedirects
import io.github.shuymn.chaldea.shell.Downloads
import io.github.shuymn.chaldea.shell.Failure
import io.github.shuymn.chaldea.shell.NoticeView
import io.github.shuymn.chaldea.shell.OnboardingView
import io.github.shuymn.chaldea.shell.QrScanner
import io.github.shuymn.chaldea.shell.WebInsets
import io.github.shuymn.chaldea.shell.Workbench
import io.github.shuymn.chaldea.shell.WorkbenchHost
import io.github.shuymn.chaldea.shell.withoutWebInsets
import okhttp3.Request

class MainActivity : ComponentActivity(), WorkbenchHost {
    private val app
        get() = application as ChaldeaApplication

    private lateinit var root: FrameLayout
    private var workbench: Workbench? = null
    private var onboarding: OnboardingView? = null
    private var notice: View? = null
    private var scanner: QrScanner? = null
    private var insets: WindowInsetsCompat? = null
    private var canGoBack = false
    private var paused = false

    private val goBack =
        object : OnBackPressedCallback(false) {
            override fun handleOnBackPressed() {
                workbench?.bridge?.back { handled -> if (!handled) leave() }
            }
        }

    private val camera =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) startScanning() else onboarding?.say(R.string.camera_denied)
        }

    private val files =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            workbench?.filesChosen(it.resultCode, it.data)
        }

    override val context: Context
        get() = this

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        root = FrameLayout(this).apply { setBackgroundColor(getColor(R.color.shell)) }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, next ->
            insets = next
            applyInsets()
            next.withoutWebInsets()
        }
        onBackPressedDispatcher.addCallback(this, goBack)
        inBackground(app.credentials::load) { saved ->
            saved
                .onSuccess { if (it == null) showOnboarding() else showWorkbench(it) }
                .onFailure {
                    showOnboarding()
                    onboarding?.say(R.string.unreadable_pairing)
                }
        }
    }

    override fun onResume() {
        super.onResume()
        if (paused) {
            workbench?.bridge?.wake()
        }
        paused = false
    }

    override fun onPause() {
        paused = true
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applyInsets()
    }

    override fun onDestroy() {
        stopScanning()
        workbench?.close()
        workbench = null
        super.onDestroy()
    }

    private fun showOnboarding() {
        root.removeAllViews()
        onboarding =
            OnboardingView(this, ::scan, ::pair).also { root.addView(it, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT)) }
        applyInsets()
    }

    private fun showWorkbench(credentials: Credentials) {
        stopScanning()
        root.removeAllViews()
        onboarding = null
        notice = null
        workbench =
            Workbench(credentials, app.client, this).also {
                root.addView(it.webView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
                it.load()
            }
        applyInsets()
    }

    private fun closeWorkbench(forget: Boolean) {
        root.removeAllViews()
        workbench?.run {
            if (forget) {
                forget()
            }
            close()
        }
        workbench = null
        notice = null
        setCanGoBack(false)
    }

    private fun applyInsets() {
        val current = insets ?: return
        val edges = current.getInsets(Type.systemBars() or Type.displayCutout())
        val bottom = maxOf(edges.bottom, current.getInsets(Type.ime()).bottom)
        root.setPadding(edges.left, 0, edges.right, 0)
        onboarding?.setPadding(0, edges.top, 0, bottom)
        workbench?.apply(WebInsets.of(current, resources.displayMetrics.density))
    }

    private fun scan() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startScanning()
        } else {
            camera.launch(Manifest.permission.CAMERA)
        }
    }

    private fun startScanning() {
        val view = onboarding ?: return
        stopScanning()
        view.say(R.string.empty)
        scanner =
            QrScanner(this, view.showCamera()).also {
                it.start(
                    onFailure = {
                        stopScanning()
                        view.say(R.string.camera_unavailable)
                    },
                    onText = ::pair,
                )
            }
    }

    private fun stopScanning() {
        scanner?.stop()
        scanner = null
        onboarding?.hideCamera()
    }

    private fun pair(text: String) {
        val view = onboarding ?: return
        val offer = PairingOffer.parse(text)
        if (offer == null) {
            view.say(R.string.invalid_link)
            return
        }
        stopScanning()
        view.setBusy(true)
        view.say(R.string.pairing, failed = false)
        val redeem = { PairingClient(app.client).redeem(offer).also(app.credentials::save) }
        inBackground(redeem) { paired ->
            paired.onSuccess(::showWorkbench).onFailure {
                view.setBusy(false)
                view.say(explanationOf(it))
            }
        }
    }

    private fun explanationOf(error: Throwable): Int =
        when ((error as? PairingException)?.reason) {
            PairingException.Reason.REJECTED -> R.string.pairing_rejected
            PairingException.Reason.REDIRECTED -> R.string.pairing_redirected
            PairingException.Reason.UNREACHABLE -> R.string.pairing_unreachable
            PairingException.Reason.UNEXPECTED -> R.string.pairing_unexpected
            null -> R.string.pairing_unsaved
        }

    private fun <T> inBackground(run: () -> T, finish: (Result<T>) -> Unit) {
        app.background.execute {
            val outcome = runCatching(run).onFailure { Log.w(TAG, "a background task failed", it) }
            runOnUiThread {
                if (!isDestroyed) {
                    finish(outcome)
                }
            }
        }
    }

    private fun leave() {
        goBack.isEnabled = false
        onBackPressedDispatcher.onBackPressed()
        updateBack()
    }

    private fun updateBack() {
        goBack.isEnabled = canGoBack && notice == null
    }

    override fun setCanGoBack(canGoBack: Boolean) {
        this.canGoBack = canGoBack
        updateBack()
    }

    override fun copyText(text: String, html: String?) =
        getSystemService(ClipboardManager::class.java)
            .setPrimaryClip(if (html == null) ClipData.newPlainText(null, text) else ClipData.newHtmlText(null, text, html))

    override fun readClipboardText(): String =
        getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty()

    override fun disconnect() {
        closeWorkbench(forget = true)
        showOnboarding()
        inBackground(app.credentials::wipe) { wiped ->
            wiped.onFailure { onboarding?.say(R.string.unwiped_pairing) }
        }
    }

    override fun open(intent: Intent) =
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            toast(getString(R.string.no_browser))
        }

    override fun chooseFiles(intent: Intent): Boolean =
        try {
            files.launch(intent)
            true
        } catch (_: ActivityNotFoundException) {
            toast(getString(R.string.no_file_picker))
            false
        }

    override fun download(request: Request) {
        val downloads = Downloads(contentResolver, app.client.withoutRedirects())
        inBackground({ downloads.save(request) }) { saved ->
            toast(saved.fold({ getString(R.string.downloaded, it) }, { getString(R.string.download_failed) }))
        }
    }

    override fun loaded() {
        notice?.let(root::removeView)
        notice = null
        updateBack()
    }

    override fun failed(failure: Failure) {
        val current = workbench ?: return
        notice?.let(root::removeView)
        val message =
            when (failure) {
                Failure.UNREACHABLE -> R.string.unreachable
                Failure.UNPAIRED -> R.string.unpaired
            }
        notice =
            NoticeView(this, message, onRetry = current::load, onDisconnect = ::disconnect).also {
                root.addView(it, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            }
        updateBack()
    }

    override fun rendererGone() {
        closeWorkbench(forget = false)
        inBackground(app.credentials::load) { saved ->
            saved.getOrNull()?.let(::showWorkbench) ?: showOnboarding()
        }
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    private companion object {
        const val TAG = "Chaldea"
    }
}
