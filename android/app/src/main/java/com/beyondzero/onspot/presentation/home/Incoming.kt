package com.beyondzero.onspot.presentation.home

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.OpenInNew
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.beyondzero.onspot.domain.model.Device
import com.beyondzero.onspot.domain.model.TransferRecord
import com.beyondzero.onspot.domain.model.TransferState
import com.beyondzero.onspot.domain.model.TransferType
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** What the incoming banner is about: a run of files from one device, or one message. */
private class Arrival(val peer: String, val start: Long = 0L, val textId: String? = null) {
    val ids = mutableSetOf<String>()
    var doneAt = 0L
}

/**
 * A card that drops in from the top while something arrives and you are not already looking at
 * that chat: "Pixel 9 is sending you 3 files" with the sender's picture inside a live ring and a
 * flowing bar, which turns into "Received ✓ · Open" when the files land, then slides away.
 * Messages show the text with a Copy button. Tap to open the chat; swipe up to dismiss.
 */
@Composable
fun IncomingBanner(
    transfers: List<TransferRecord>,
    devices: List<Device>,
    viewingPeer: String?,
    onCopy: (String) -> Unit,
    onOpenFile: (String) -> Unit,
    onOpen: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val since = remember { System.currentTimeMillis() }
    var current by remember { mutableStateOf<Arrival?>(null) }
    var version by remember { mutableIntStateOf(0) }
    val seenTexts = remember { mutableSetOf<String>() }
    val runEnd = remember { mutableMapOf<String, Long>() } // per device: files up to here were already shown

    LaunchedEffect(transfers, viewingPeer) {
        val fresh = transfers.filter { it.isIncoming && it.timestamp >= since }
        val active = fresh.filter { it.type == TransferType.FILE && it.isActive }
        var cur = current
        if (active.isNotEmpty()) {
            val peer = active.last().peerName()
            if (peer == viewingPeer) { current = null; return@LaunchedEffect }
            if (cur == null || cur.peer != peer || cur.textId != null) {
                // A run is every file from that device since its previous run, so small files that
                // started and finished between two updates are still counted.
                val start = maxOf(runEnd[peer] ?: since, active.minOf { it.timestamp } - 15_000L)
                cur = Arrival(peer, start).also { current = it }
            }
            cur.doneAt = 0L
        } else if (cur != null && cur.textId == null && cur.doneAt == 0L) {
            cur.doneAt = System.currentTimeMillis()
        }
        if (cur != null && cur.textId == null) {
            val run = fresh.filter { it.type == TransferType.FILE && it.peerName() == cur.peer && it.timestamp >= cur.start }
            cur.ids += run.map { it.id }
            if (cur.doneAt > 0) runEnd[cur.peer] = (run.maxOfOrNull { it.timestamp } ?: cur.start) + 1
            version++
        }
        val text = fresh.filter { it.type == TransferType.TEXT && it.id !in seenTexts }.maxByOrNull { it.timestamp }
        fresh.filter { it.type == TransferType.TEXT }.forEach { seenTexts += it.id }
        if (text != null && active.isEmpty() && text.peerName() != viewingPeer) current = Arrival(text.peerName(), textId = text.id)
    }
    LaunchedEffect(current, version) {
        val a = current ?: return@LaunchedEffect
        if (a.textId != null) { delay(5000); if (current === a) current = null }
        else if (a.doneAt > 0) { delay(4000); if (current === a) current = null }
    }

    var shown by remember { mutableStateOf<Arrival?>(null) }
    if (current != null) shown = current
    val drag = remember { Animatable(0f) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(current) { drag.snapTo(0f) }

    AnimatedVisibility(
        visible = current != null, modifier = modifier,
        enter = slideInVertically(spring(dampingRatio = 0.68f, stiffness = 360f)) { -it * 2 } + fadeIn(tween(160)),
        exit = slideOutVertically(tween(280)) { -it * 2 } + fadeOut(tween(220))
    ) {
        val a = shown ?: return@AnimatedVisibility
        val device = devices.byPeer(a.peer)
        val text = a.textId?.let { id -> transfers.find { it.id == id } }
        val files = transfers.filter { it.id in a.ids }
        val finished = a.textId == null && a.doneAt > 0
        val failed = files.count { it.state == TransferState.FAILED || it.state == TransferState.CANCELLED }
        val total = files.sumOf { it.sizeInBytes }
        val done = files.sumOf { if (it.state == TransferState.COMPLETED) it.sizeInBytes else it.bytes }
        val progress = if (total > 0) done.toFloat() / total else 0f
        val landed = files.count { it.state == TransferState.COMPLETED }

        Row(
            Modifier
                .fillMaxWidth()
                .graphicsLayer { translationY = drag.value }
                .draggable(
                    rememberDraggableState { d -> scope.launch { drag.snapTo((drag.value + d).coerceAtMost(24f)) } },
                    Orientation.Vertical,
                    onDragStopped = {
                        if (drag.value < -40f) current = null
                        else scope.launch { drag.animateTo(0f, spring(dampingRatio = 0.6f)) }
                    }
                )
                .doneBounce(finished && failed == 0, 0.03f)
                .shadow(18.dp, RoundedCornerShape(24.dp), ambientColor = Color(0x22000000), spotColor = Color(0x40000000))
                .background(cardColor(), RoundedCornerShape(24.dp))
                .bounceClick(scaleDown = 0.98f) { current = null; onOpen(a.peer) }
                .padding(12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(Modifier.size(56.dp), contentAlignment = Alignment.Center) {
                if (text == null) ActivityRing(
                    busy = !finished, progress = progress,
                    outcome = if (!finished) null else if (failed > 0) Outcome.FAILED else Outcome.SENT,
                    modifier = Modifier.fillMaxSize(), track = MaterialTheme.colorScheme.outlineVariant
                )
                Avatar(device?.name ?: a.peer, device?.avatarIndex ?: 1, 46.dp, photo = device?.photo)
                if (text == null) ArrivalBadge(finished, failed > 0, Modifier.align(Alignment.BottomEnd))
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                if (text != null) {
                    Text(a.peer, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(text.textContent.orEmpty(), style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                } else {
                    val title = when {
                        !finished -> "${a.peer} is sending you ${if (files.size == 1) "a file" else plural(files.size, "file")}"
                        failed > 0 -> "$failed of ${files.size} didn't arrive"
                        else -> "Received from ${a.peer}"
                    }
                    Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    val sub = when {
                        files.size == 1 -> files[0].fileName + if (!finished) " · ${(glide(progress) * 100).toInt()}%" else " · ${formatSize(total)}"
                        !finished -> "$landed of ${files.size} · ${formatSize(done)} of ${formatSize(total)}"
                        else -> "${plural(landed, "file")} · ${formatSize(total)}"
                    }
                    Text(sub, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (!finished) FlowBar(progress, Modifier.padding(top = 7.dp), waiting = files.all { it.state == TransferState.PENDING })
                }
            }
            Spacer(Modifier.width(8.dp))
            when {
                text != null -> SmallAction(Icons.Rounded.ContentCopy, "Copy") { onCopy(text.textContent.orEmpty()); current = null }
                finished && files.size == 1 && landed == 1 -> SmallAction(Icons.Rounded.OpenInNew, "Open") { current = null; onOpenFile(files[0].id) }
                else -> {}
            }
        }
    }
}

/** A small round badge on the avatar: an arrow bobbing down while files arrive, a ✓ that pops when they have. */
@Composable
private fun ArrivalBadge(finished: Boolean, failed: Boolean, modifier: Modifier) {
    val ring = cardColor()
    val bob = if (!finished) {
        val inf = rememberInfiniteTransition(label = "bob")
        inf.animateFloat(-2f, 2.5f, infiniteRepeatable(tween(520, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "y").value
    } else 0f
    Box(
        modifier.size(22.dp).background(ring, CircleShape).padding(2.dp)
            .background(if (!finished) Ui.Blue else if (failed) Ui.Red else Ui.Green, CircleShape)
            .doneBounce(finished, 0.3f),
        contentAlignment = Alignment.Center
    ) {
        Icon(
            if (!finished) Icons.Rounded.ArrowDownward else if (failed) Icons.Rounded.Close else Icons.Rounded.Check, null, tint = Color.White,
            modifier = Modifier.size(13.dp).graphicsLayer { translationY = bob.dp.toPx() }
        )
    }
}
