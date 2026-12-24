package com.beyondzero.onspot.data.notify

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.net.Uri
import android.os.Build
import android.util.LruCache
import android.util.Size
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import com.beyondzero.onspot.MainActivity
import com.beyondzero.onspot.R
import com.beyondzero.onspot.data.FlowshareCore
import com.beyondzero.onspot.data.profile.ProfilePhotos
import com.beyondzero.onspot.domain.model.Device
import com.beyondzero.onspot.domain.model.TransferRecord
import com.beyondzero.onspot.domain.model.TransferType
import com.beyondzero.onspot.presentation.home.formatSize
import com.beyondzero.onspot.presentation.home.isImageName
import com.beyondzero.onspot.presentation.home.isVisualName
import com.beyondzero.onspot.presentation.home.kindColors
import com.beyondzero.onspot.presentation.home.plural
import kotlin.math.min

/**
 * The look of OnSpot's notifications: the sender's own picture as the large icon, a preview of
 * received photos, files that arrive together collected into one updating notification, messages
 * shown as a conversation (with a Copy button), and a "live" progress notification for transfers
 * (Android 16 Live Update with the sender at one end of the bar, falling back to a plain bar).
 */
object RichNotifications {
    const val RECEIVED_CHANNEL = "onspot_received"
    const val MESSAGES_CHANNEL = "onspot_messages"
    const val PAIRING_CHANNEL = "onspot_pairing"
    const val ACTION_COPY = "com.beyondzero.onspot.action.COPY_TEXT"
    const val EXTRA_TRANSFER = "transfer_id"
    private const val BURST_MS = 30_000L
    private const val GROUP = "onspot_received_group"

    // ---- pictures -----------------------------------------------------------------------------

    private val avatarCache = LruCache<String, Bitmap>(24)

    /** A round picture of [device] (its photo, else its preset), [px] square; a letter if neither exists. */
    fun avatar(context: Context, device: Device?, fallbackName: String = device?.name.orEmpty(), px: Int = 192): Bitmap =
        avatarFor(context, device?.photo, device?.avatarIndex ?: 0, fallbackName, px)

    fun avatarFor(context: Context, photo: String?, avatarIndex: Int, name: String, px: Int = 192): Bitmap {
        val key = "${photo ?: "p$avatarIndex"}@$px@${name.take(1)}"
        avatarCache.get(key)?.let { return it }
        val src: Bitmap? = photo?.let { ProfilePhotos.bitmap(it)?.asAndroidBitmap() }
            ?: run {
                val id = context.resources.getIdentifier("avatar_$avatarIndex", "drawable", context.packageName)
                if (id == 0) null else decodeSampled(context, id, px)
            }
        val out = if (src != null) round(src, px) else letter(name, px)
        avatarCache.put(key, out)
        return out
    }

    private fun decodeSampled(context: Context, resId: Int, px: Int): Bitmap? = try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeResource(context.resources, resId, bounds)
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= px) sample *= 2
        BitmapFactory.decodeResource(context.resources, resId, BitmapFactory.Options().apply { inSampleSize = sample })
    } catch (_: Exception) { null }

    private fun round(src: Bitmap, px: Int): Bitmap {
        val out = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        val side = min(src.width, src.height)
        val scale = px.toFloat() / side
        val shader = BitmapShader(src, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
            setLocalMatrix(android.graphics.Matrix().apply {
                setScale(scale, scale)
                postTranslate(-(src.width - side) / 2f * scale, -(src.height - side) / 2f * scale)
            })
        }
        c.drawCircle(px / 2f, px / 2f, px / 2f, Paint(Paint.ANTI_ALIAS_FLAG).apply { this.shader = shader })
        return out
    }

    private fun letter(name: String, px: Int): Bitmap {
        val out = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        c.drawCircle(px / 2f, px / 2f, px / 2f, Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = LinearGradient(0f, 0f, px.toFloat(), px.toFloat(), 0xFF2563EB.toInt(), 0xFF38BDF8.toInt(), Shader.TileMode.CLAMP)
        })
        val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFFFFFFF.toInt(); textSize = px * 0.45f; textAlign = Paint.Align.CENTER; isFakeBoldText = true }
        c.drawText(name.take(1).uppercase().ifEmpty { "?" }, px / 2f, px / 2f - (p.descent() + p.ascent()) / 2, p)
        return out
    }

    /** The coloured file-type tile (like in the app) with an arrow: the tracker on the live progress bar. */
    fun fileTile(name: String, incoming: Boolean, px: Int = 96): Bitmap {
        val out = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        val colors = kindColors(name)
        val bg = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = LinearGradient(0f, 0f, px.toFloat(), px.toFloat(), colors.first().toArgb(), colors.last().toArgb(), Shader.TileMode.CLAMP)
        }
        c.drawRoundRect(RectF(0f, 0f, px.toFloat(), px.toFloat()), px * 0.3f, px * 0.3f, bg)
        val s = px / 2f
        val w = px * 0.16f
        val arrow = Path().apply {
            if (incoming) {
                moveTo(s, px * 0.74f); lineTo(s - px * 0.2f, px * 0.5f); lineTo(s - w / 2, px * 0.5f); lineTo(s - w / 2, px * 0.24f)
                lineTo(s + w / 2, px * 0.24f); lineTo(s + w / 2, px * 0.5f); lineTo(s + px * 0.2f, px * 0.5f); close()
            } else {
                moveTo(s, px * 0.24f); lineTo(s - px * 0.2f, px * 0.48f); lineTo(s - w / 2, px * 0.48f); lineTo(s - w / 2, px * 0.74f)
                lineTo(s + w / 2, px * 0.74f); lineTo(s + w / 2, px * 0.48f); lineTo(s + px * 0.2f, px * 0.48f); close()
            }
        }
        c.drawPath(arrow, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFFFFFFF.toInt() })
        return out
    }

    private fun thumbnail(context: Context, rec: TransferRecord): Bitmap? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || !isVisualName(rec.fileName)) return null
        val uri = rec.localUri?.let(Uri::parse) ?: return null
        return try { context.contentResolver.loadThumbnail(uri, Size(720, 720), null) } catch (_: Exception) { null }
    }

    // ---- plumbing -----------------------------------------------------------------------------

    private fun allowed(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun channels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(NotificationChannel(RECEIVED_CHANNEL, "Received files", NotificationManager.IMPORTANCE_DEFAULT))
        nm.createNotificationChannel(NotificationChannel(MESSAGES_CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH))
        nm.createNotificationChannel(NotificationChannel(PAIRING_CHANNEL, "Pairing requests", NotificationManager.IMPORTANCE_HIGH))
    }

    private fun base(context: Context, channel: String) = NotificationCompat.Builder(context, channel)
        .setSmallIcon(R.drawable.ic_notification)
        .setColor(ContextCompat.getColor(context, R.color.notification_accent))
        .setAutoCancel(true)

    fun openApp(context: Context, requestCode: Int): PendingIntent = PendingIntent.getActivity(
        context, requestCode,
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    private fun mimeOf(context: Context, uri: Uri): String = try { context.contentResolver.getType(uri) } catch (_: Exception) { null } ?: "*/*"

    private fun viewFile(context: Context, rec: TransferRecord): PendingIntent? {
        val uri = rec.localUri?.let(Uri::parse) ?: return null
        val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mimeOf(context, uri))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        return PendingIntent.getActivity(context, rec.id.hashCode(), view, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun shareFile(context: Context, rec: TransferRecord): PendingIntent? {
        val uri = rec.localUri?.let(Uri::parse) ?: return null
        val send = Intent(Intent.ACTION_SEND).setType(mimeOf(context, uri))
            .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val chooser = Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        return PendingIntent.getActivity(context, rec.id.hashCode() + 1, chooser, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun copyAction(context: Context, rec: TransferRecord): PendingIntent = PendingIntent.getBroadcast(
        context, rec.id.hashCode(),
        Intent(context, NotificationActionReceiver::class.java).setAction(ACTION_COPY).putExtra(EXTRA_TRANSFER, rec.id),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    // ---- received files: one notification per device that grows while a burst arrives -------------

    private class Burst(val files: MutableList<TransferRecord> = mutableListOf(), var at: Long = 0L)
    private val bursts = HashMap<String, Burst>()
    private class Chat(val messages: MutableList<TransferRecord> = mutableListOf(), var at: Long = 0L)
    private val chats = HashMap<String, Chat>()

    fun fileReceived(context: Context, rec: TransferRecord, device: Device?) {
        if (!allowed(context)) return
        try {
            channels(context)
            val key = rec.deviceId
            val now = System.currentTimeMillis()
            val burst = synchronized(bursts) {
                val b = bursts[key]?.takeIf { now - it.at < BURST_MS } ?: Burst().also { bursts[key] = it }
                b.files += rec; b.at = now
                b.files.toList()
            }
            val who = device?.name ?: rec.deviceName.ifEmpty { rec.deviceId }
            val b = base(context, RECEIVED_CHANNEL)
                .setLargeIcon(avatar(context, device, who))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setOnlyAlertOnce(true) // later files of a burst update quietly
                .setWhen(now).setShowWhen(true)
                .setGroup(GROUP)
            if (burst.size == 1) {
                val thumb = thumbnail(context, rec)
                b.setContentTitle("$who sent you ${if (isImageName(rec.fileName)) "a photo" else "a file"}")
                    .setContentText("${rec.fileName} · ${formatSize(rec.sizeInBytes)}")
                    .setContentIntent(viewFile(context, rec) ?: openApp(context, key.hashCode()))
                if (thumb != null) {
                    b.setStyle(NotificationCompat.BigPictureStyle().bigPicture(thumb).bigLargeIcon(null as Bitmap?)
                        .setSummaryText("${rec.fileName} · ${formatSize(rec.sizeInBytes)}"))
                } else {
                    b.setStyle(NotificationCompat.BigTextStyle().bigText("${rec.fileName}\n${formatSize(rec.sizeInBytes)} · saved to Downloads/OnSpot"))
                }
                viewFile(context, rec)?.let { b.addAction(0, "Open", it) }
                shareFile(context, rec)?.let { b.addAction(0, "Share", it) }
            } else {
                val total = burst.sumOf { it.sizeInBytes }
                val inbox = NotificationCompat.InboxStyle()
                    .setBigContentTitle("${burst.size} files from $who")
                    .setSummaryText("${formatSize(total)} · Downloads/OnSpot")
                burst.takeLast(6).reversed().forEach { inbox.addLine("${it.fileName}  ·  ${formatSize(it.sizeInBytes)}") }
                if (burst.size > 6) inbox.addLine("+ ${burst.size - 6} more")
                b.setContentTitle("$who sent you ${plural(burst.size, "file")}")
                    .setContentText(burst.takeLast(3).reversed().joinToString(", ") { it.fileName })
                    .setNumber(burst.size)
                    .setStyle(inbox)
                    .setContentIntent(openApp(context, key.hashCode()))
                shareFile(context, rec)?.let { b.addAction(0, "Share latest", it) }
            }
            NotificationManagerCompat.from(context).notify(("files:$key").hashCode(), b.build())
        } catch (e: SecurityException) { android.util.Log.w("OnSpot", "notification", e) } catch (e: Exception) { android.util.Log.w("OnSpot", "notification", e) }
    }

    /** Messages read like a chat: the sender's picture, the last few messages, and a Copy button. */
    fun messageReceived(context: Context, rec: TransferRecord, device: Device?, meName: String) {
        if (!allowed(context)) return
        try {
            channels(context)
            val key = rec.deviceId
            val now = System.currentTimeMillis()
            val recent = synchronized(chats) {
                val ch = chats[key]?.takeIf { now - it.at < 10 * 60_000L } ?: Chat().also { chats[key] = it }
                ch.messages += rec; ch.at = now
                while (ch.messages.size > 6) ch.messages.removeAt(0)
                ch.messages.toList()
            }
            val who = device?.name ?: rec.deviceName.ifEmpty { rec.deviceId }
            val sender = Person.Builder().setName(who).setKey(key).setIcon(IconCompat.createWithBitmap(avatar(context, device, who))).build()
            val me = Person.Builder().setName(meName.ifEmpty { "You" }).build()
            val style = NotificationCompat.MessagingStyle(me)
            recent.forEach { style.addMessage(it.textContent.orEmpty(), it.timestamp, sender) }
            val b = base(context, MESSAGES_CHANNEL)
                .setStyle(style)
                .setLargeIcon(avatar(context, device, who))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setContentIntent(openApp(context, key.hashCode() + 7))
                .addAction(0, "Copy", copyAction(context, rec))
            NotificationManagerCompat.from(context).notify(("msg:$key").hashCode(), b.build())
        } catch (e: SecurityException) { android.util.Log.w("OnSpot", "notification", e) } catch (e: Exception) { android.util.Log.w("OnSpot", "notification", e) }
    }

    fun clearChat(deviceId: String) { synchronized(chats) { chats.remove(deviceId) } }

    fun pairRequest(context: Context, name: String, code: String, device: Device?, id: Int) {
        if (!allowed(context)) return
        try {
            channels(context)
            val pretty = if (code.length == 6) "${code.take(3)} ${code.drop(3)}" else code
            val b = base(context, PAIRING_CHANNEL)
                .setLargeIcon(avatar(context, device, name))
                .setContentTitle("$name wants to pair")
                .setContentText("Code $pretty · open OnSpot to accept")
                .setStyle(NotificationCompat.BigTextStyle().bigText("Make sure $name shows the same code:\n\n$pretty\n\nThen open OnSpot to accept."))
                .setCategory(NotificationCompat.CATEGORY_SOCIAL)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(openApp(context, id))
                .addAction(0, "Open OnSpot", openApp(context, id + 1))
            NotificationManagerCompat.from(context).notify(id, b.build())
        } catch (e: SecurityException) { android.util.Log.w("OnSpot", "notification", e) } catch (e: Exception) { android.util.Log.w("OnSpot", "notification", e) }
    }
}

/** Handles notification buttons that act without opening the app (Copy). */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != RichNotifications.ACTION_COPY) return
        val id = intent.getStringExtra(RichNotifications.EXTRA_TRANSFER) ?: return
        val core = FlowshareCore.get(context.applicationContext)
        val rec = core.recentTransfers.value.find { it.id == id && it.type == TransferType.TEXT } ?: return
        core.copyText(rec.textContent.orEmpty())
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            android.widget.Toast.makeText(context, "Copied", android.widget.Toast.LENGTH_SHORT).show()
        }
    }
}
