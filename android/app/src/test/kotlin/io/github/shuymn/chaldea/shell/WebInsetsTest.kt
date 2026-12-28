package io.github.shuymn.chaldea.shell

import androidx.core.graphics.Insets
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsCompat.Type
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class WebInsetsTest {
    private fun insets(status: Int = 0, navigation: Int = 0, cutout: Int = 0, ime: Int = 0) =
        WindowInsetsCompat.Builder()
            .setInsets(Type.statusBars(), Insets.of(0, status, 0, 0))
            .setInsets(Type.navigationBars(), Insets.of(0, 0, 0, navigation))
            .setInsets(Type.displayCutout(), Insets.of(0, cutout, 0, 0))
            .setInsets(Type.ime(), Insets.of(0, 0, 0, ime))
            .build()

    @Test
    fun `physical pixels become CSS pixels`() {
        assertEquals(WebInsets(24f, 16f), WebInsets.of(insets(status = 63, navigation = 42), 2.625f))
        assertEquals(WebInsets(40f, 0f), WebInsets.of(insets(status = 60, cutout = 120), 3f))
    }

    @Test
    fun `the keyboard replaces the navigation bar`() {
        assertEquals(WebInsets(0f, 300f), WebInsets.of(insets(navigation = 48, ime = 600), 2f))
        assertEquals(WebInsets(0f, 24f), WebInsets.of(insets(navigation = 48, ime = 0), 2f))
    }

    @Test
    fun `the web view receives empty insets that are not consumed`() {
        val stripped = insets(status = 63, navigation = 42, cutout = 80, ime = 600).withoutWebInsets()
        for (type in listOf(Type.systemBars(), Type.displayCutout(), Type.ime())) {
            assertEquals(Insets.NONE, stripped.getInsets(type))
        }
        assertFalse(stripped === WindowInsetsCompat.CONSUMED)
        assertFalse(stripped.isConsumed)
    }

    @Test
    fun `the script sets both properties`() {
        val script = WebInsets(24f, 16.5f).script()
        assertEquals(true, script.contains("""setProperty("--safe-top", "24.00px")"""))
        assertEquals(true, script.contains("""setProperty("--bottom-dock-inset", "16.50px")"""))
    }
}
