package com.beyondzero.onspot

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import androidx.test.core.app.ApplicationProvider
import com.beyondzero.onspot.data.profile.ProfilePhotos
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayOutputStream

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ProfilePhotosTest {

    @Before
    fun setUp() = ProfilePhotos.init(ApplicationProvider.getApplicationContext<Context>())

    @Test
    fun `photo id matches the laptop app (first 16 hex of SHA-256)`() {
        // Same value the desktop's photoId(Buffer.from('hello')) gives.
        assertEquals("2cf24dba5fb0a30e", ProfilePhotos.idOf("hello".toByteArray()))
    }

    @Test
    fun `ids are 16 lower-case hex characters`() {
        assertTrue(ProfilePhotos.isId("0123456789abcdef"))
        assertFalse(ProfilePhotos.isId("0123456789ABCDEF"))
        assertFalse(ProfilePhotos.isId("0123456789abcde"))
        assertFalse(ProfilePhotos.isId(""))
        assertFalse(ProfilePhotos.isId(null))
    }

    @Test
    fun `a photo whose bytes don't match its id is rejected`() {
        val jpeg = sampleJpeg(300, 200)
        assertFalse(ProfilePhotos.putReceived(ProfilePhotos.idOf("other".toByteArray()), jpeg))
    }

    @Test
    fun `something that isn't an image is rejected`() {
        val junk = "not an image at all".toByteArray()
        assertFalse(ProfilePhotos.putReceived(ProfilePhotos.idOf(junk), junk))
        assertNull(ProfilePhotos.toProfileJpeg(junk))
    }

    @Test
    fun `a received photo is kept as a small square JPEG under its id`() {
        val jpeg = sampleJpeg(800, 600)
        val id = ProfilePhotos.idOf(jpeg)
        assertTrue(ProfilePhotos.putReceived(id, jpeg))
        assertTrue(ProfilePhotos.has(id))
        val stored = ProfilePhotos.bytes(id)
        assertNotNull(stored)
        val b = BitmapFactory.decodeByteArray(stored, 0, stored!!.size)
        assertEquals(b.width, b.height)
        assertTrue(b.width <= ProfilePhotos.SIZE)
        assertTrue(stored.size <= ProfilePhotos.MAX_BYTES)
    }

    private fun sampleJpeg(w: Int, h: Int): ByteArray {
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        bmp.eraseColor(Color.rgb(30, 120, 220))
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.JPEG, 90, out)
        return out.toByteArray()
    }
}
