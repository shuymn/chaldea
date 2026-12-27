package io.github.shuymn.chaldea.shell

import android.annotation.SuppressLint
import android.content.Context
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import androidx.annotation.StringRes
import androidx.camera.view.PreviewView
import io.github.shuymn.chaldea.R

@SuppressLint("ViewConstructor")
class OnboardingView(context: Context, onScan: () -> Unit, private val onPair: (String) -> Unit) : ScrollView(context) {
    private val status =
        context.label(R.string.empty, R.color.negative).apply {
            id = R.id.pairing_status
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
    private val scan = context.button(R.string.scan_code, R.color.primary, onScan).apply { id = R.id.scan }
    private val pair =
        context.button(R.string.pair, R.color.card) { onPair(link.text.toString()) }.apply { id = R.id.pair }
    private val link: EditText = linkField()
    private val viewfinder =
        FrameLayout(context).apply {
            background = context.panel(R.color.canvas)
            clipToOutline = true
            addView(scan, FrameLayout.LayoutParams(WRAP_CONTENT, context.dp(BUTTON_HEIGHT), Gravity.CENTER))
        }

    init {
        id = R.id.onboarding
        isFillViewport = true
        clipToPadding = false
        val column =
            LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPadding(context.dp(24), context.dp(24), context.dp(24), context.dp(24))
            }
        val width = minOf(context.dp(MAX_WIDTH), resources.displayMetrics.widthPixels - 2 * context.dp(24))
        fun add(view: View, height: Int, above: Int) =
            column.addView(view, LinearLayout.LayoutParams(width, height).apply { topMargin = context.dp(above) })
        add(context.label(R.string.app_name, R.color.text_primary, 18f, bold = true), WRAP_CONTENT, 0)
        add(context.label(R.string.pairing_guide, R.color.text_secondary), WRAP_CONTENT, 8)
        add(viewfinder, minOf(width, context.dp(MAX_VIEWFINDER)), 24)
        add(context.label(R.string.pairing_link_guide, R.color.text_secondary, 12f), WRAP_CONTENT, 24)
        add(
            LinearLayout(context).apply {
                addView(link, LinearLayout.LayoutParams(0, context.dp(BUTTON_HEIGHT), 1f))
                addView(
                    pair,
                    LinearLayout.LayoutParams(WRAP_CONTENT, context.dp(BUTTON_HEIGHT)).apply { marginStart = context.dp(8) },
                )
            },
            WRAP_CONTENT,
            8,
        )
        add(status, WRAP_CONTENT, 16)
        addView(column, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    fun say(@StringRes message: Int, failed: Boolean = true) {
        status.setText(message)
        status.setTextColor(context.getColor(if (failed) R.color.negative else R.color.text_secondary))
    }

    fun setBusy(busy: Boolean) {
        for (control in listOf(scan, pair, link)) {
            control.isEnabled = !busy
            control.alpha = if (busy) BUSY_ALPHA else 1f
        }
    }

    fun showCamera(): PreviewView {
        val preview = PreviewView(context)
        viewfinder.addView(preview, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        scan.visibility = GONE
        return preview
    }

    fun hideCamera() {
        viewfinder.removeAllViews()
        viewfinder.addView(scan, FrameLayout.LayoutParams(WRAP_CONTENT, context.dp(BUTTON_HEIGHT), Gravity.CENTER))
        scan.visibility = VISIBLE
    }

    private fun linkField() =
        EditText(context).apply {
            id = R.id.pairing_link
            setHint(R.string.pairing_link_hint)
            setHintTextColor(context.getColor(R.color.text_secondary))
            setTextColor(context.getColor(R.color.text_primary))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            background = context.panel(R.color.input)
            setPadding(context.dp(12), 0, context.dp(12), 0)
            isSingleLine = true
            isSaveEnabled = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            inputType =
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions =
                EditorInfo.IME_ACTION_GO or
                    EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or
                    EditorInfo.IME_FLAG_NO_EXTRACT_UI
            setOnEditorActionListener { _, _, _ ->
                onPair(text.toString())
                true
            }
        }

    private companion object {
        const val MAX_WIDTH = 400
        const val MAX_VIEWFINDER = 320
        const val BUSY_ALPHA = 0.6f
    }
}
