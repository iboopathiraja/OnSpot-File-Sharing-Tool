package com.beyondzero.onspot.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import com.beyondzero.onspot.data.notify.RichNotifications
import com.beyondzero.onspot.domain.model.TransferType
import com.beyondzero.onspot.presentation.home.formatEta
import com.beyondzero.onspot.presentation.home.formatSize
import kotlinx.coroutines.delay
import com.beyondzero.onspot.MainActivity
import com.beyondzero.onspot.R
import com.beyondzero.onspot.data.FlowshareCore
import com.beyondzero.onspot.domain.model.TransferRecord
import com.beyondzero.onspot.domain.model.TransferState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/**
 * Keeps Flowshare discoverable and able to send/receive after the app is closed or swiped away,
 * the way the phone's own Quick Share / Nearby Share does. Shows a low-priority "Flowshare is on"
 * notification while idle, and a live progress notification while a file is sending or receiving.
 *
 * This service does not itself decide *when* discovery starts (that is still triggered from
 * [com.beyondzero.onspot.presentation.home.MainScreen] when the app opens, same as
 * before) — it only keeps [FlowshareCore] alive and reflects its state in a notification.
 */
class FlowshareForegroundService : Service() {
    private lateinit var core: FlowshareCore
    private val serviceJob = Job()
    private val serviceScope = CoroutineScope(Dispatchers.Main.immediate + serviceJob)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        core = FlowshareCore.get(applicationContext)
        createNotificationChannel()
        startForegroundCompat(idleNotification())
        observeTransfers()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            core.shutdown()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    private var lastPost = 0L
    private var lastKey = ""

    private fun observeTransfers() {
        serviceScope.launch {
            core.recentTransfers.collectLatest { list ->
                val run = Run.of(list)
                // Android drops notifications posted faster than ~10/s; 2 updates a second look smooth
                // (the system animates the bar between them) and state changes always go out at once.
                val key = run?.let { "${it.incoming}|${it.files}|${it.doneFiles}|${it.current?.id}" } ?: "idle"
                val wait = 450L - (System.currentTimeMillis() - lastPost)
                if (key == lastKey && wait > 0) delay(wait)
                lastKey = key
                lastPost = System.currentTimeMillis()
                val notification = if (run != null) progressNotification(run) else idleNotification()
                (getSystemService(NotificationManager::class.java))?.notify(NOTIFICATION_ID, notification)
            }
        }
    }

    /** Everything moving right now (all files of the running batches), as one progress figure. */
    private data class Run(
        val incoming: Boolean, val peerId: String, val peer: String, val current: TransferRecord?,
        val files: Int, val doneFiles: Int, val total: Long, val done: Long, val startedAt: Long, val sizes: List<Long>
    ) {
        val fraction: Float get() = if (total > 0) (done.toFloat() / total).coerceIn(0f, 1f) else 0f

        companion object {
            fun of(list: List<TransferRecord>): Run? {
                val active = list.filter { it.isActive && it.type == TransferType.FILE }
                if (active.isEmpty()) return null
                val batches = active.mapNotNull { it.batchId }.toSet()
                val members = list.filter { it.type == TransferType.FILE && (it.isActive || (it.batchId != null && it.batchId in batches)) }
                val current = active.lastOrNull { it.state == TransferState.TRANSFERRING } ?: active.first()
                return Run(
                    incoming = current.isIncoming, peerId = current.deviceId, peer = current.deviceName.ifEmpty { current.deviceId },
                    current = current, files = members.size, doneFiles = members.count { it.state == TransferState.COMPLETED },
                    total = members.sumOf { it.sizeInBytes },
                    done = members.sumOf { if (it.state == TransferState.COMPLETED) it.sizeInBytes else it.bytes },
                    startedAt = members.filter { it.startedAt > 0 }.minOfOrNull { it.startedAt } ?: 0L,
                    sizes = members.map { it.sizeInBytes }
                )
            }
        }
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun openAppIntent(): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        return PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun stopActionIntent(): PendingIntent {
        val intent = Intent(this, FlowshareForegroundService::class.java).setAction(ACTION_STOP)
        return PendingIntent.getService(this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun baseBuilder(): NotificationCompat.Builder =
        NotificationCompat.Builder(this, CHANNEL_ID)
            // A one-colour vector silhouette, not the full-colour launcher mark: Android renders the
            // status-bar icon as a solid white cutout of the alpha channel regardless, so a
            // colourful icon here would just show up as a blank white blob.
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ContextCompat.getColor(this, R.color.notification_accent))
            .setContentIntent(openAppIntent())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .addAction(0, "Turn off", stopActionIntent())

    private fun idleNotification(): Notification =
        baseBuilder()
            .setContentTitle("OnSpot is on")
            .setContentText("Visible to nearby devices · ${core.settingsManager.deviceName}")
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()

    /**
     * A live progress card: the other device's picture, "Receiving from Pixel 9", the file moving
     * now, speed and time left. On Android 16 it is a Live Update: a segmented bar (one segment per
     * file for small batches) with the sender at one end, this phone at the other, the file's tile
     * riding along it, and the percentage as a chip in the status bar.
     */
    private fun progressNotification(run: Run): Notification {
        val percent = (run.fraction * 100).toInt().coerceIn(0, 100)
        val device = core.devices.value.find { it.id == run.peerId }
        val peerPic = RichNotifications.avatar(this, device, run.peer)
        val s = core.settingsManager
        val myPic = RichNotifications.avatarFor(this, s.customAvatar, s.avatarIndex, s.deviceName)
        val secs = (System.currentTimeMillis() - run.startedAt) / 1000.0
        val speed = if (run.startedAt > 0 && secs > 0.7 && run.done > 0) run.done / secs else 0.0
        val left = if (speed > 0) ((run.total - run.done) / speed) else -1.0
        val title = if (run.incoming) "Receiving from ${run.peer}" else "Sending to ${run.peer}"
        val fileLine = run.current?.fileName.orEmpty() + if (run.files > 1) "  ·  ${run.doneFiles + 1} of ${run.files}" else ""
        val detail = listOfNotNull(
            "${formatSize(run.done)} of ${formatSize(run.total)}",
            if (speed > 0) "${formatSize(speed.toLong())}/s" else null,
            if (left >= 0) formatEta(left) else null
        ).joinToString(" · ")
        val b = baseBuilder()
            .setContentTitle(title)
            .setContentText(fileLine)
            .setSubText("$percent%")
            .setLargeIcon(peerPic)
            .setStyle(NotificationCompat.BigTextStyle().bigText("$fileLine\n$detail"))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
        if (Build.VERSION.SDK_INT >= 36) {
            val style = NotificationCompat.ProgressStyle()
                .setStyledByProgress(true)
                .setProgressTrackerIcon(IconCompat.createWithBitmap(RichNotifications.fileTile(run.current?.fileName.orEmpty(), run.incoming)))
                .setProgressStartIcon(IconCompat.createWithBitmap(if (run.incoming) peerPic else myPic))
                .setProgressEndIcon(IconCompat.createWithBitmap(if (run.incoming) myPic else peerPic))
            val accent = ContextCompat.getColor(this, R.color.notification_accent)
            if (run.files in 2..12 && run.total > 0) {
                // One segment per file, sized by bytes (at least 1 unit so tiny files still show).
                var used = 0
                run.sizes.forEachIndexed { i, size ->
                    val units = if (i == run.sizes.lastIndex) maxOf(1, 1000 - used) else maxOf(1, (size * 1000 / run.total).toInt())
                    used += units
                    style.addProgressSegment(NotificationCompat.ProgressStyle.Segment(units).setColor(accent))
                }
                style.setProgress((run.fraction * used).toInt())
            } else {
                style.addProgressSegment(NotificationCompat.ProgressStyle.Segment(1000).setColor(accent))
                style.setProgress((run.fraction * 1000).toInt())
            }
            b.setStyle(style)
                .setContentText(if (detail.isNotEmpty()) "$fileLine\n$detail" else fileLine)
                .setRequestPromotedOngoing(true)
                .setShortCriticalText("$percent%")
        } else {
            b.setProgress(1000, (run.fraction * 1000).toInt(), run.done == 0L)
        }
        return b.build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return // channels (and this class) are API 26+
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(CHANNEL_ID, "OnSpot background sharing", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Keeps OnSpot discoverable and shows transfer progress"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    override fun onDestroy() {
        serviceJob.cancel()
        super.onDestroy()
    }

    companion object {
        const val CHANNEL_ID = "flowshare_background"
        const val NOTIFICATION_ID = 1001
        const val ACTION_STOP = "com.beyondzero.onspot.action.STOP"
    }
}
