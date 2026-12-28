package io.github.shuymn.chaldea.shell

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QrDecoderTest {
    @Test
    fun `a pairing code is read from a padded camera frame`() {
        for (length in listOf(100, 250, 400)) {
            val text = "https://chaldea.example.com/#token=" + "0123456789abcdef".repeat(25).take(length)
            val code = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, SIZE, SIZE)
            val frame = ByteArray(STRIDE * (SIZE - 1) + SIZE) { index ->
                val x = index % STRIDE
                if (x < SIZE && code[x, index / STRIDE]) 20 else 230.toByte()
            }
            assertEquals(text, QrDecoder.decode(frame, STRIDE, SIZE, SIZE))
        }
    }

    @Test
    fun `an empty frame holds no code`() {
        assertNull(QrDecoder.decode(ByteArray(STRIDE * SIZE), STRIDE, SIZE, SIZE))
    }

    private companion object {
        const val SIZE = 480
        const val STRIDE = 512
    }
}
