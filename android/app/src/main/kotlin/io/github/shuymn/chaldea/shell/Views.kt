package io.github.shuymn.chaldea.shell

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.util.TypedValue
import android.view.Gravity
import android.widget.Button
import android.widget.TextView
import androidx.annotation.ColorRes
import androidx.annotation.StringRes
import io.github.shuymn.chaldea.R

internal const val RADIUS_MEDIUM = 8
internal const val BUTTON_HEIGHT = 48

internal fun Context.dp(value: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

internal fun Context.panel(@ColorRes fill: Int, edged: Boolean = true): GradientDrawable =
    GradientDrawable().apply {
        setColor(getColor(fill))
        cornerRadius = dp(RADIUS_MEDIUM).toFloat()
        if (edged) {
            setStroke(dp(1), getColor(R.color.edge))
        }
    }

internal fun Context.pressable(content: Drawable): Drawable =
    RippleDrawable(ColorStateList.valueOf(getColor(R.color.pressed)), content, null)

internal fun Context.label(@StringRes text: Int, @ColorRes color: Int, size: Float = 16f, bold: Boolean = false) =
    TextView(this).apply {
        setText(text)
        setTextColor(getColor(color))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        gravity = Gravity.CENTER
        if (bold) {
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        }
    }

internal fun Context.button(@StringRes text: Int, @ColorRes fill: Int, onClick: () -> Unit) =
    Button(this, null, 0).apply {
        setText(text)
        setTextColor(getColor(R.color.text_primary))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        gravity = Gravity.CENTER
        background = pressable(panel(fill))
        minHeight = dp(BUTTON_HEIGHT)
        isFocusable = true
        isClickable = true
        setPadding(dp(16), 0, dp(16), 0)
        setOnClickListener { onClick() }
    }
