package com.beyondzero.onspot.data.profile

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest

/**
 * Profile photos ("device DP"), shared with the laptop app.
 *
 * A photo is a square JPEG of at most [SIZE] px and [MAX_BYTES] bytes. Its id is the first 16
 * lower-case hex characters of the SHA-256 of its bytes, so a receiver can check it got exactly
 * what the sender announced. Devices announce their id as `ah` in discovery ("" = preset picture);
 * a device that announces no `ah` at all (older app) is never sent a photo.
 *
 * Photos from other devices are decoded and re-encoded before being kept, so only a plain small
 * JPEG made on this phone is ever shown.
 */
object ProfilePhotos {
    const val SIZE = 256
    const val MAX_BYTES = 256 * 1024

    private var dir: File? = null
    private val cache = LruCache<String, ImageBitmap>(48)

    fun init(context: Context) {
        if (dir == null) dir = File(context.applicationContext.filesDir, "avatars").apply { mkdirs() }
    }

    fun isId(s: String?): Boolean = s != null && s.length == 16 && s.all { it in '0'..'9' || it in 'a'..'f' }

    fun idOf(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }.take(16)

    private fun file(id: String): File? = dir?.let { File(it, "$id.jpg") }

    fun has(id: String?): Boolean = isId(id) && file(id!!)?.exists() == true

    fun bytes(id: String): ByteArray? = if (has(id)) try { file(id)!!.readBytes() } catch (_: Exception) { null } else null

    /** The photo as a Compose bitmap (cached), or null if we don't have it. */
    fun bitmap(id: String?): ImageBitmap? {
        if (!has(id)) return null
        cache.get(id!!)?.let { return it }
        val b = BitmapFactory.decodeFile(file(id)!!.path)?.asImageBitmap() ?: return null
        cache.put(id, b)
        return b
    }

    /** Picks up a photo from the gallery: square-crops, shrinks and saves it. Returns its id. */
    fun importFromUri(context: Context, uri: Uri): String? {
        val raw = try {
            context.contentResolver.openInputStream(uri)?.use { it.readBytes(limit = 40 * 1024 * 1024) }
        } catch (_: Exception) { null } ?: return null
        val jpeg = toProfileJpeg(raw) ?: return null
        val id = idOf(jpeg)
        return if (write(id, jpeg)) id else null
    }

    /** A photo another paired device sent: kept only if it is what it claims and really an image. */
    fun putReceived(id: String, data: ByteArray): Boolean {
        if (!isId(id) || data.isEmpty() || data.size > MAX_BYTES || idOf(data) != id) return false
        if (has(id)) return true
        val jpeg = toProfileJpeg(data) ?: return false
        return write(id, jpeg) // stored under the sender's id: that is what it announces
    }

    private fun write(id: String, jpeg: ByteArray): Boolean = try {
        val f = file(id) ?: return false
        val tmp = File(f.parentFile, "$id.tmp")
        tmp.writeBytes(jpeg)
        tmp.renameTo(f)
        cache.remove(id)
        true
    } catch (_: Exception) { false }

    /** Center-crops to a square, scales to at most [SIZE] px and encodes a JPEG under [MAX_BYTES]. */
    fun toProfileJpeg(raw: ByteArray): ByteArray? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
        val w = bounds.outWidth
        val h = bounds.outHeight
        if (w <= 0 || h <= 0 || w > 20000 || h > 20000) return null
        var sample = 1
        while (minOf(w, h) / (sample * 2) >= SIZE) sample *= 2
        val src = BitmapFactory.decodeByteArray(raw, 0, raw.size, BitmapFactory.Options().apply { inSampleSize = sample })
            ?: return null
        val side = minOf(src.width, src.height)
        val square = Bitmap.createBitmap(src, (src.width - side) / 2, (src.height - side) / 2, side, side)
        val target = minOf(SIZE, side)
        val scaled = if (side == target) square else Bitmap.createScaledBitmap(square, target, target, true)
        try {
            for (q in intArrayOf(88, 75, 60, 45)) {
                val out = ByteArrayOutputStream()
                scaled.compress(Bitmap.CompressFormat.JPEG, q, out)
                if (out.size() <= MAX_BYTES) return out.toByteArray()
            }
            return null
        } finally {
            if (scaled !== square) scaled.recycle()
            if (square !== src) square.recycle()
            src.recycle()
        }
    }

    private fun java.io.InputStream.readBytes(limit: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            if (out.size() > limit) return null
        }
        return out.toByteArray()
    }
}
