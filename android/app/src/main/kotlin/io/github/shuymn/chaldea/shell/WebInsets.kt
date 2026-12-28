package io.github.shuymn.chaldea.shell

import androidx.core.graphics.Insets
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsCompat.Type
import java.util.Locale

data class WebInsets(val top: Float, val bottom: Float) {
    fun script(): String =
        "(({ style }) => { " +
            "style.setProperty(\"--safe-top\", \"${pixels(top)}\"); " +
            "style.setProperty(\"--bottom-dock-inset\", \"${pixels(bottom)}\"); " +
            "})(document.documentElement)"

    companion object {
        fun of(insets: WindowInsetsCompat, density: Float): WebInsets {
            val bars = insets.getInsets(Type.systemBars())
            val top = insets.getInsets(Type.systemBars() or Type.displayCutout()).top
            val bottom = maxOf(bars.bottom, insets.getInsets(Type.ime()).bottom)
            return WebInsets(top / density, bottom / density)
        }

        private fun pixels(value: Float) = String.format(Locale.ROOT, "%.2fpx", value)
    }
}

fun WindowInsetsCompat.withoutWebInsets(): WindowInsetsCompat =
    WindowInsetsCompat.Builder(this)
        .setInsets(Type.systemBars(), Insets.NONE)
        .setInsets(Type.displayCutout(), Insets.NONE)
        .setInsets(Type.ime(), Insets.NONE)
        .build()
