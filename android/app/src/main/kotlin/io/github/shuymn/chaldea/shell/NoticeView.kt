package io.github.shuymn.chaldea.shell

import android.annotation.SuppressLint
import android.content.Context
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout
import androidx.annotation.StringRes
import io.github.shuymn.chaldea.R

@SuppressLint("ViewConstructor")
class NoticeView(context: Context, @StringRes message: Int, onRetry: () -> Unit, onDisconnect: () -> Unit) :
    LinearLayout(context) {
    init {
        id = R.id.connection_notice
        orientation = VERTICAL
        gravity = Gravity.CENTER
        setBackgroundColor(context.getColor(R.color.shell))
        setPadding(context.dp(24), context.dp(24), context.dp(24), context.dp(24))
        addView(context.label(message, R.color.text_secondary), LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        val actions =
            LinearLayout(context).apply {
                addView(
                    context.button(R.string.disconnect, R.color.card, onDisconnect).apply { id = R.id.disconnect },
                    LayoutParams(WRAP_CONTENT, context.dp(BUTTON_HEIGHT)),
                )
                addView(
                    context.button(R.string.retry, R.color.primary, onRetry).apply { id = R.id.retry },
                    LayoutParams(WRAP_CONTENT, context.dp(BUTTON_HEIGHT)).apply { marginStart = context.dp(8) },
                )
            }
        addView(actions, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = context.dp(24) })
    }
}
