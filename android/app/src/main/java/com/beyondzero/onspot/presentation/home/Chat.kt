@file:OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)

package com.beyondzero.onspot.presentation.home

import android.content.Context
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.content.MediaType
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.hasMediaType
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Done
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.LinkOff
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.SyncAlt
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.beyondzero.onspot.domain.model.ClipboardState
import com.beyondzero.onspot.domain.model.Device
import com.beyondzero.onspot.domain.model.TransferRecord
import com.beyondzero.onspot.domain.model.TransferState
import com.beyondzero.onspot.domain.model.TransferType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** One line in a chat thread: a message or a date divider. Newest first, for a bottom-anchored list. */
private sealed interface ChatEntry {
    val key: String
    data class Msg(val t: TransferRecord, val cont: Boolean) : ChatEntry { override val key get() = "m:" + t.id }
    data class Day(val label: String) : ChatEntry { override val key get() = "d:$label" }
}

private fun buildChat(newestFirst: List<TransferRecord>): List<ChatEntry> {
    val out = ArrayList<ChatEntry>()
    for (i in newestFirst.indices) {
        val t = newestFirst[i]
        val older = newestFirst.getOrNull(i + 1)
        val day = dayLabel(t.timestamp)
        // Same side within two minutes: draw it close to the one before, like a chat app.
        val cont = older != null && older.isIncoming == t.isIncoming && t.timestamp - older.timestamp < 120_000 && dayLabel(older.timestamp) == day
        out += ChatEntry.Msg(t, cont)
        if (older == null || dayLabel(older.timestamp) != day) out += ChatEntry.Day(day)
    }
    return out
}

/**
 * A pasted or keyboard-inserted picture, copied into the app's cache. Such links can stop working
 * soon after the paste, and files are read only when they are sent.
 */
private suspend fun cachePasted(context: Context, uri: Uri): Uri? = withContext(Dispatchers.IO) {
    runCatching {
        val type = context.contentResolver.getType(uri) ?: "image/png"
        val ext = android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(type) ?: "png"
        val dir = java.io.File(context.cacheDir, "pasted").apply { mkdirs() }
        val stamp = java.text.SimpleDateFormat("yyyy-MM-dd HH.mm.ss", java.util.Locale.US).format(java.util.Date())
        var file = java.io.File(dir, "Pasted image $stamp.$ext")
        var n = 2
        while (file.exists()) file = java.io.File(dir, "Pasted image $stamp (${n++}).$ext")
        val copied = context.contentResolver.openInputStream(uri)?.use { input -> file.outputStream().use { input.copyTo(it) } }
        if (copied == null) null else Uri.fromFile(file)
    }.getOrNull()
}

/** A device as a conversation: messages, photos and files, and one message field at the bottom. */
@Composable
fun ChatPage(
    viewModel: HomeViewModel,
    key: String,
    devices: List<Device>,
    transfers: List<TransferRecord>,
    onBack: () -> Unit,
    toast: (String) -> Unit
) {
    val haptic = LocalHapticFeedback.current
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val device = devices.byPeer(key)
    val online = device?.isConnected == true
    val canSend = online && device?.isPaired == true
    val items = remember(transfers, key, device?.id) {
        transfers.filter { it.peerName() == key || (device != null && it.deviceId == device.id) }.sortedByDescending { it.timestamp }
    }
    val entries = remember(items) { buildChat(items.take(300)) }
    val draft = rememberSaveable(key, saver = TextFieldState.Saver) { TextFieldState() }
    val attachments = remember(key) { mutableStateListOf<Uri>() }
    var menu by remember { mutableStateOf(false) }
    var plus by remember { mutableStateOf(false) }
    val list = rememberLazyListState()
    fun sent() = haptic.performHapticFeedback(HapticFeedbackType.LongPress)

    LaunchedEffect(key, items.size) { viewModel.markChatSeen(key) }
    // A new message arrived or was sent: jump to it if we were already near the bottom.
    LaunchedEffect(items.firstOrNull()?.id) { if (list.firstVisibleItemIndex <= 2) list.animateScrollToItem(0) }

    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris: List<Uri> -> attachments += uris.filter { it !in attachments } }
    val media = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris: List<Uri> -> attachments += uris.filter { it !in attachments } }

    fun send() {
        val d = device ?: return
        val text = draft.text.toString().trim()
        if (text.isEmpty() && attachments.isEmpty()) return
        sent()
        if (attachments.isNotEmpty()) { viewModel.sendFiles(attachments.toList(), d.id); attachments.clear() }
        if (text.isNotEmpty()) { viewModel.sendText(text, d.id); draft.clearText() }
    }

    Column(Modifier.fillMaxSize().imePadding()) {
        // ---- top bar: who you're talking to ----
        Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 4.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Back") }
            Box(Modifier.size(42.dp)) {
                Avatar(key, device?.avatarIndex ?: 1, 40.dp, Modifier.alpha(if (online) 1f else 0.5f), photo = device?.photo)
                if (online) Box(Modifier.align(Alignment.BottomEnd).size(13.dp).background(MaterialTheme.colorScheme.background, CircleShape).padding(2.dp).background(Ui.Green, CircleShape))
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(key, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    when {
                        device == null || !online -> "Offline"
                        device.isOutdated -> "Needs an update"
                        !device.isPaired -> "Nearby, not paired"
                        device.clipboard == ClipboardState.ON -> "Nearby · clipboard shared"
                        else -> "Nearby · encrypted"
                    },
                    style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1
                )
            }
            Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Rounded.MoreVert, "More") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = cardColor()) {
                    MenuRow(Icons.Rounded.ContentPaste, "Send clipboard", "Sends what you copied on this phone", enabled = canSend) {
                        menu = false
                        if (clipboard.getText()?.text.isNullOrBlank()) toast("Your clipboard is empty")
                        else device?.let { sent(); viewModel.sendClipboardNow(it.id); toast("Clipboard sent") }
                    }
                    if (device != null) {
                        val on = device.clipboard != ClipboardState.OFF
                        MenuRow(
                            Icons.Rounded.SyncAlt, if (on) "Stop sharing the clipboard" else "Share the clipboard",
                            if (on) "Copies go both ways automatically" else "Copy on one device, paste on the other",
                            enabled = canSend || on
                        ) {
                            menu = false
                            viewModel.toggleClipboardShare(device.id)
                            toast(if (on) "Clipboard sharing is off" else "Asked $key to allow clipboard sharing")
                        }
                        HorizontalDivider(Modifier.padding(vertical = 4.dp), color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                        if (device.isPaired) {
                            MenuRow(Icons.Rounded.LinkOff, "Unpair", "$key will need to pair again to share", danger = true) { menu = false; viewModel.unpair(device.id) }
                        } else if (online && device.fingerprint != null) {
                            MenuRow(Icons.Rounded.Shield, "Pair", "Both screens show the same code") { menu = false; viewModel.pair(device.id) }
                        }
                    }
                }
            }
        }

        // ---- the conversation, newest at the bottom ----
        LazyColumn(
            state = list, reverseLayout = true,
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
            items(entries, key = { it.key }) { e ->
                when (e) {
                    is ChatEntry.Day -> Text(
                        e.label, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f), textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 6.dp)
                    )
                    is ChatEntry.Msg -> ChatBubble(e.t, e.cont, viewModel, Modifier.animateItem(), toast)
                }
            }
            item(key = "intro") {
                Column(Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Avatar(key, device?.avatarIndex ?: 1, 72.dp, photo = device?.photo)
                    Spacer(Modifier.height(8.dp))
                    Text(key, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    Text(
                        if (items.isEmpty()) "Say hi, or send photos and files." else "Messages and files are end-to-end encrypted",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center
                    )
                }
            }
        }

        // ---- why you can't send yet ----
        when {
            device == null || !online -> ChatNotice(Icons.Rounded.WifiOff, "$key is offline. Open OnSpot on it to send again.", 1)
            device.isOutdated -> ChatNotice(Icons.Rounded.Shield, "$key is on an older version of OnSpot. Update it to share securely.", 2)
            !device.isPaired -> ChatNotice(
                Icons.Rounded.Shield,
                if (device.pairCode != null) "Accept on $key if it shows ${device.pairCode}" else "Pair once to chat and share. Both screens show the same code.", 0,
                action = if (device.pairCode == null) "Pair" else null
            ) { viewModel.pair(device.id) }
        }

        // ---- message field: attachments, then + / text / send ----
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 10.dp, end = 10.dp, top = 4.dp, bottom = 8.dp)) {
            if (attachments.isNotEmpty()) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(bottom = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    attachments.toList().forEach { uri -> AttachmentChip(uri) { attachments.remove(uri) } }
                }
            }
            val field = lerp(MaterialTheme.colorScheme.surfaceContainerHigh, cardColor(), 0.4f)
            Row(
                Modifier.fillMaxWidth().background(field, RoundedCornerShape(26.dp))
                    .border(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f), RoundedCornerShape(26.dp))
                    .padding(4.dp),
                verticalAlignment = Alignment.Bottom
            ) {
                Box {
                    IconButton(onClick = { plus = true }, enabled = canSend) {
                        Icon(Icons.Rounded.Add, "Attach", tint = if (canSend) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.outlineVariant)
                    }
                    DropdownMenu(expanded = plus, onDismissRequest = { plus = false }, shape = RoundedCornerShape(16.dp), containerColor = cardColor()) {
                        MenuRow(Icons.Rounded.PhotoLibrary, "Photos & videos", null) { plus = false; media.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) }
                        MenuRow(Icons.Rounded.AttachFile, "Files", null) { plus = false; files.launch(arrayOf("*/*")) }
                        MenuRow(Icons.Rounded.ContentPaste, "What you copied", null) {
                            plus = false
                            if (clipboard.getText()?.text.isNullOrBlank()) toast("Your clipboard is empty") else device?.let { sent(); viewModel.sendClipboardNow(it.id); toast("Clipboard sent") }
                        }
                    }
                }
                Box(Modifier.weight(1f).heightIn(min = 40.dp).padding(start = 2.dp, end = 6.dp, top = 10.dp, bottom = 10.dp), contentAlignment = Alignment.CenterStart) {
                    if (draft.text.isEmpty()) Text(
                        if (canSend) "Message" else if (online) "Pair first to send messages" else "$key is offline",
                        style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f)
                    )
                    BasicTextField(
                        state = draft,
                        enabled = canSend,
                        lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = 5),
                        textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                        cursorBrush = SolidColor(Ui.Blue),
                        // Pictures pasted from the clipboard or inserted by the keyboard become attachments.
                        modifier = Modifier.fillMaxWidth().contentReceiver { content ->
                            if (!content.hasMediaType(MediaType.Image)) return@contentReceiver content
                            val picked = mutableListOf<Uri>()
                            val rest = content.consume { item -> item.uri?.let { picked += it; true } ?: false }
                            if (picked.isNotEmpty()) scope.launch {
                                picked.forEach { u -> cachePasted(context, u)?.let { attachments += it } ?: toast("That picture couldn't be pasted") }
                            }
                            rest
                        }
                    )
                }
                val ready = canSend && (draft.text.isNotBlank() || attachments.isNotEmpty())
                Box(
                    Modifier.size(40.dp).clip(CircleShape)
                        .background(if (ready) Ui.Blue else MaterialTheme.colorScheme.surfaceContainerHighest)
                        .clickable(enabled = ready) { send() },
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.AutoMirrored.Rounded.Send, "Send",
                        tint = if (ready) Color.White else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f),
                        modifier = Modifier.size(18.dp)
                    )
                }
            }
        }
    }
}

/** A menu row with an optional explanation underneath. */
@Composable
private fun MenuRow(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, sub: String?, enabled: Boolean = true, danger: Boolean = false, onClick: () -> Unit) {
    val ink = if (danger) Ui.Red else MaterialTheme.colorScheme.onSurface
    DropdownMenuItem(
        enabled = enabled,
        leadingIcon = { Icon(icon, null, tint = if (danger) Ui.Red else MaterialTheme.colorScheme.onSurfaceVariant) },
        text = {
            Column(Modifier.padding(vertical = if (sub != null) 4.dp else 0.dp).widthIn(max = 240.dp)) {
                Text(title, style = MaterialTheme.typography.bodyLarge, color = ink)
                if (sub != null) Text(sub, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
        onClick = onClick
    )
}

/** A picture or file waiting in the message field until Send. */
@Composable
private fun AttachmentChip(uri: Uri, onRemove: () -> Unit) {
    val context = LocalContext.current
    val name = remember(uri) {
        runCatching {
            if (uri.scheme == "content") context.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0) else null } else null
        }.getOrNull() ?: uri.lastPathSegment?.substringAfterLast('/') ?: "file"
    }
    val thumb = rememberThumbnail(uri, true)
    Box {
        if (thumb != null) {
            Image(thumb, name, contentScale = ContentScale.Crop, modifier = Modifier.size(64.dp).clip(RoundedCornerShape(14.dp)))
        } else {
            Row(
                Modifier.height(64.dp).widthIn(max = 220.dp).background(cardColor(), RoundedCornerShape(14.dp))
                    .border(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f), RoundedCornerShape(14.dp))
                    .padding(start = 8.dp, end = 28.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                FileBadge(name, size = 40.dp)
                Spacer(Modifier.width(8.dp))
                Text(name, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        Box(
            Modifier.align(Alignment.TopEnd).padding(4.dp).size(22.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.55f)).clickable(onClick = onRemove),
            contentAlignment = Alignment.Center
        ) { Icon(Icons.Rounded.Close, "Remove", tint = Color.White, modifier = Modifier.size(13.dp)) }
    }
}

@Composable
private fun ChatNotice(icon: androidx.compose.ui.graphics.vector.ImageVector, text: String, tint: Int, action: String? = null, onAction: () -> Unit = {}) {
    val p = pastelAt(tint)
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).background(p.bg, RoundedCornerShape(18.dp)).padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(icon, null, tint = p.ink, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(10.dp))
        Text(text, style = MaterialTheme.typography.bodySmall, color = p.ink, modifier = Modifier.weight(1f).padding(vertical = 6.dp))
        if (action != null) TextButton(onClick = onAction) { Text(action, color = Ui.Blue, fontWeight = FontWeight.SemiBold) }
    }
}

/** Time and delivery status, inside a bubble. */
@Composable
private fun Stamp(t: TransferRecord, color: Color) {
    val mine = !t.isIncoming
    val failed = t.state == TransferState.FAILED || t.state == TransferState.CANCELLED
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        Text(formatTime(t.timestamp), style = MaterialTheme.typography.labelSmall, color = color)
        when {
            failed -> Icon(Icons.Rounded.ErrorOutline, "Not sent", tint = Ui.Red, modifier = Modifier.size(13.dp))
            !mine -> {}
            t.state == TransferState.COMPLETED -> Icon(Icons.Rounded.Done, "Delivered", tint = color, modifier = Modifier.size(13.dp))
            else -> Icon(Icons.Rounded.Schedule, "Sending", tint = color, modifier = Modifier.size(12.dp))
        }
    }
}

/** One message: text in a bubble, a photo as the photo itself, other files as a quiet row. */
@Composable
private fun ChatBubble(t: TransferRecord, cont: Boolean, viewModel: HomeViewModel, modifier: Modifier, toast: (String) -> Unit) {
    val mine = !t.isIncoming
    val isText = t.type == TransferType.TEXT
    val big = 18.dp
    val small = 6.dp
    val shape = if (mine) RoundedCornerShape(big, if (cont) small else big, small, big) else RoundedCornerShape(if (cont) small else big, big, big, small)
    val failed = t.state == TransferState.FAILED || t.state == TransferState.CANCELLED
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        modifier.fillMaxWidth().padding(top = if (cont) 0.dp else 6.dp),
        horizontalAlignment = if (mine) Alignment.End else Alignment.Start
    ) {
      Column(Modifier.arrive(t.id, t.timestamp, fromEnd = mine), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
        if (isText) {
            Column(
                Modifier.widthIn(max = 300.dp).clip(shape)
                    .background(if (mine) Ui.Blue else cardColor())
                    .bounceClick(scaleDown = 0.98f, onLongClick = { viewModel.shareTransfer(t.id) }) { t.textContent?.let { viewModel.copyText(it); toast("Copied") } }
                    .padding(start = 12.dp, end = 10.dp, top = 8.dp, bottom = 6.dp)
            ) {
                Text(t.textContent.orEmpty(), style = MaterialTheme.typography.bodyLarge, color = if (mine) Color.White else MaterialTheme.colorScheme.onSurface)
                Box(Modifier.align(Alignment.End).padding(top = 2.dp)) { Stamp(t, if (mine) Color.White.copy(alpha = 0.75f) else muted) }
            }
        } else {
            val visual = isVisualName(t.fileName) && t.state == TransferState.COMPLETED
            val thumb = rememberThumbnail(t.previewUri(), visual)
            val open = { if (t.state == TransferState.COMPLETED && t.isIncoming) viewModel.openTransfer(t.id) else if (!t.isActive) viewModel.shareTransfer(t.id) }
            if (thumb != null) {
                // A photo or video: the picture is the message.
                val ratio = (thumb.width.toFloat() / thumb.height.coerceAtLeast(1)).coerceIn(0.62f, 1.7f)
                Box(
                    Modifier.width(248.dp).clip(RoundedCornerShape(18.dp))
                        .bounceClick(scaleDown = 0.98f, onLongClick = { if (!t.isActive) viewModel.shareTransfer(t.id) }) { open() }
                ) {
                    Image(thumb, t.fileName, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxWidth().aspectRatio(ratio))
                    if (isVideoName(t.fileName)) Box(
                        Modifier.align(Alignment.Center).size(46.dp).background(Color.Black.copy(alpha = 0.45f), CircleShape),
                        contentAlignment = Alignment.Center
                    ) { Icon(Icons.Rounded.PlayArrow, "Play", tint = Color.White, modifier = Modifier.size(28.dp)) }
                    Box(Modifier.align(Alignment.BottomEnd).padding(8.dp).background(Color.Black.copy(alpha = 0.5f), RoundedCornerShape(10.dp)).padding(horizontal = 7.dp, vertical = 2.dp)) {
                        Stamp(t, Color.White)
                    }
                }
            } else {
                val tint = if (mine) lerp(cardColor(), Ui.Blue, if (isDarkUi()) 0.18f else 0.08f) else cardColor()
                Column(
                    Modifier.width(276.dp).clip(shape).background(tint)
                        .then(if (failed) Modifier.border(1.dp, Ui.Red.copy(alpha = 0.45f), shape) else Modifier)
                        .bounceClick(scaleDown = 0.98f, onLongClick = { if (!t.isActive) viewModel.shareTransfer(t.id) }) { open() }
                        .padding(start = 8.dp, end = 6.dp, top = 8.dp, bottom = 6.dp)
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        FileBadge(t.fileName, size = 44.dp)
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text(t.fileName, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                if (t.isActive) progressLine(t) else "${formatSize(t.sizeInBytes)} · ${extLabel(t.fileName)}",
                                style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis
                            )
                        }
                        RowActions(t, viewModel)
                    }
                    if (t.isActive) Box(Modifier.padding(start = 4.dp, end = 4.dp, top = 6.dp)) { TransferProgress(t.state, t.progress) }
                    Box(Modifier.align(Alignment.End).padding(top = 2.dp, end = 4.dp)) { Stamp(t, muted) }
                }
            }
        }
        if (failed) Text(
            (if (t.state == TransferState.CANCELLED) "Cancelled" else if (mine) "Not sent" else "Not received") + (t.error?.let { ": $it" } ?: ""),
            style = MaterialTheme.typography.labelSmall, color = Ui.Red, modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
        )
      }
    }
}

// ---- chat list (Home) ---------------------------------------------------------------------------------

/** "You: photo.jpg", "See you at 5" … one line for the chat list. */
fun TransferRecord.chatPreview(): String =
    (if (isIncoming) "" else "You: ") + when {
        type == TransferType.TEXT -> textContent.orEmpty().replace(Regex("\\s+"), " ")
        isVisualName(fileName) -> "🖼 $fileName"
        else -> "📎 $fileName"
    }

/** Today: "4:37 PM"; this week: "Mon"; older: "Dec 2". */
fun shortTime(ts: Long): String {
    val age = System.currentTimeMillis() - ts
    return when {
        dayLabel(ts) == "Today" -> formatTime(ts)
        age < 6 * 86_400_000L -> java.text.SimpleDateFormat("EEE", java.util.Locale.getDefault()).format(java.util.Date(ts))
        else -> java.text.SimpleDateFormat("MMM d", java.util.Locale.getDefault()).format(java.util.Date(ts))
    }
}
