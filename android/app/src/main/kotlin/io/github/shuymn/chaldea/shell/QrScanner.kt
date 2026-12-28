package io.github.shuymn.chaldea.shell

import android.util.Size
import androidx.activity.ComponentActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors

class QrScanner(private val activity: ComponentActivity, private val preview: PreviewView) {
    private val analysisThread = Executors.newSingleThreadExecutor()
    private val opening = ProcessCameraProvider.getInstance(activity)
    private var stopped = false

    fun start(onFailure: () -> Unit, onText: (String) -> Unit) {
        opening.addListener(
            {
                if (!stopped) {
                    try {
                        bind(opening.get(), onText)
                    } catch (_: ExecutionException) {
                        onFailure()
                    } catch (_: IllegalArgumentException) {
                        onFailure()
                    }
                }
            },
            ContextCompat.getMainExecutor(activity),
        )
    }

    fun stop() {
        stopped = true
        if (opening.isDone && !opening.isCancelled) {
            runCatching { opening.get().unbindAll() }
        }
        analysisThread.shutdown()
    }

    private fun bind(camera: ProcessCameraProvider, onText: (String) -> Unit) {
        val analysis =
            ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .setResolutionSelector(
                    ResolutionSelector.Builder()
                        .setResolutionStrategy(
                            ResolutionStrategy(FRAME_SIZE, ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)
                        )
                        .build()
                )
                .build()
        analysis.setAnalyzer(analysisThread) { frame ->
            val text = frame.use(::textIn)
            if (text != null) {
                activity.runOnUiThread { if (!stopped) onText(text) }
            }
        }
        val viewfinder = Preview.Builder().build()
        viewfinder.surfaceProvider = preview.surfaceProvider
        camera.unbindAll()
        camera.bindToLifecycle(activity, CameraSelector.DEFAULT_BACK_CAMERA, viewfinder, analysis)
    }

    private fun textIn(frame: ImageProxy): String? {
        val plane = frame.planes[0]
        val luminance = ByteArray(plane.buffer.remaining()).also(plane.buffer::get)
        return QrDecoder.decode(luminance, plane.rowStride, frame.width, frame.height)
    }

    private companion object {
        val FRAME_SIZE = Size(1280, 720)
    }
}
