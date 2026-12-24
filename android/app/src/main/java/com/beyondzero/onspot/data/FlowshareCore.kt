package com.beyondzero.onspot.data

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.beyondzero.onspot.R
import com.beyondzero.onspot.data.network.DiscoveryManager
import com.beyondzero.onspot.data.profile.ProfilePhotos
import com.beyondzero.onspot.data.notify.RichNotifications
import com.beyondzero.onspot.data.network.NetworkState
import com.beyondzero.onspot.data.network.NetworkStatusObserver
import com.beyondzero.onspot.data.settings.SettingsManager
import com.beyondzero.onspot.data.transfer.TransferManager
import com.beyondzero.onspot.domain.model.ClipboardState
import com.beyondzero.onspot.domain.model.Device
import com.beyondzero.onspot.domain.model.OutgoingPair
import com.beyondzero.onspot.domain.model.PairRequest
import com.beyondzero.onspot.domain.model.PairState
import com.beyondzero.onspot.data.security.Identity
import com.beyondzero.onspot.data.security.KeyMismatchException
import com.beyondzero.onspot.domain.model.TransferRecord
import com.beyondzero.onspot.domain.model.TransferState
import com.beyondzero.onspot.domain.model.TransferType
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns discovery, the transfer server, the send queue, history and clipboard sync for the whole
 * app process. A process-wide singleton so closing the UI never stops a transfer; the foreground
 * service keeps the process alive.
 */
@OptIn(FlowPreview::class)
class FlowshareCore private constructor(context: Context) {
    private val appContext = context.applicationContext
    private val photosReady = ProfilePhotos.init(appContext)
    private val coreScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mainHandler = Handler(Looper.getMainLooper())

    private val discoveryManager = DiscoveryManager(appContext)
    private val transferManager = TransferManager(appContext)
    private val networkStatusObserver = NetworkStatusObserver(appContext)
    val settingsManager = SettingsManager(appContext)

    private val clipboardManager = appContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    @Volatile private var lastReceivedClipboardText: String? = null

    val networkState: StateFlow<NetworkState> = networkStatusObserver.observeStatus()
        .stateIn(coreScope, SharingStarted.Eagerly, NetworkState(false, false, false, false))

    val isDeviceReady: StateFlow<Boolean> = networkState.map { it.isReady }
        .stateIn(coreScope, SharingStarted.Eagerly, false)

    private val _connectionMode = MutableStateFlow(settingsManager.connectionMode)
    val connectionMode: StateFlow<String> = _connectionMode

    /** This phone's certificate fingerprint (protocol 2). */
    val fingerprint: String get() = transferManager.fingerprint

    /** Paired devices: certificate fingerprint -> name. Only these may send to this phone. */
    private val _paired = MutableStateFlow(settingsManager.pairedDevices)
    val paired: StateFlow<Map<String, String>> = _paired

    /** Pairing requests this phone sent and is waiting on, by fingerprint. */
    private val _pairOut = MutableStateFlow<Map<String, OutgoingPair>>(emptyMap())
    private val pairTimeouts = ConcurrentHashMap<String, Job>()

    /** The outgoing pairing whose code is on screen right now (null = no dialog). */
    private val _pairDialog = MutableStateFlow<OutgoingPair?>(null)
    val pairDialog: StateFlow<OutgoingPair?> = _pairDialog

    /** Someone asked to pair with this phone and the user hasn't answered yet. */
    private val _pairRequest = MutableStateFlow<PairRequest?>(null)
    val pairRequest: StateFlow<PairRequest?> = _pairRequest

    /** This phone's own profile photo id (null = it uses the preset picture). */
    private val _selfPhoto = MutableStateFlow(settingsManager.customAvatar?.takeIf { ProfilePhotos.has(it) })
    val selfPhoto: StateFlow<String?> = _selfPhoto

    /** Photos paired devices sent us: fingerprint -> photo id (kept across restarts). */
    private val _peerPhotos = MutableStateFlow(settingsManager.peerPhotos.filterValues { ProfilePhotos.has(it) })
    /** Which photo id each device already got from us this session (fingerprint -> id). */
    private val avatarSent = ConcurrentHashMap<String, String>()

    private val _identity = MutableStateFlow(settingsManager.deviceName to settingsManager.avatarIndex)
    /** This phone's own (name, avatarIndex). */
    val identity: StateFlow<Pair<String, Int>> = _identity

    private val _isDiscovering = MutableStateFlow(false)
    val isDiscovering: StateFlow<Boolean> = _isDiscovering

    private val _recentTransfers = MutableStateFlow<List<TransferRecord>>(emptyList())
    val recentTransfers: StateFlow<List<TransferRecord>> = _recentTransfers

    /** Every device seen this session (offline ones stay listed, greyed out). id = IP. */
    private val _knownDevices = MutableStateFlow<Map<String, Device>>(emptyMap())
    private val _deviceLastActivity = MutableStateFlow<Map<String, Long>>(emptyMap())
    /**
     * Clipboard handshake state per certificate fingerprint; absent = OFF. Tied to the key it was
     * approved with, so another device using the same name or address can't inherit it.
     */
    private val _clipboard = MutableStateFlow<Map<String, ClipboardState>>(emptyMap())

    private val security = combine(_clipboard, _paired, _pairOut) { c, p, o -> Triple(c, p, o) }

    val devices: StateFlow<List<Device>> = combine(
        _knownDevices, discoveryManager.discoveredDevices, _deviceLastActivity, security, _peerPhotos
    ) { known, active, activity, (clip, paired, pairOut), photos ->
        val map = known.mapValues { it.value.copy(isConnected = false) }.toMutableMap()
        val announced = HashMap<String, DiscoveryManager.DiscoveredDevice>()
        active.forEach {
            val id = it.host.hostAddress ?: return@forEach
            announced[id] = it
            map[id] = Device(id, displayName(it.name), true, it.avatarIndex, fingerprint = it.fingerprint)
        }
        map.values.map { d ->
            val fp = d.fingerprint
            val pair = when {
                fp == null -> PairState.NONE
                paired.containsKey(fp) -> PairState.PAIRED
                pairOut.containsKey(fp) -> PairState.PENDING
                else -> PairState.NONE
            }
            d.copy(
                clipboard = (fp?.let { clip[it] } ?: ClipboardState.OFF).takeIf { pair == PairState.PAIRED } ?: ClipboardState.OFF,
                lastActivity = activity[d.id] ?: 0L,
                pair = pair,
                pairCode = if (pair == PairState.PENDING) pairOut[fp]?.code else null,
                photo = photoFor(fp, announced[d.id], photos)
            )
        }.sortedWith(compareByDescending<Device> { it.isConnected }
            .thenByDescending { it.lastActivity }
            .thenBy { it.name.lowercase() })
    }.stateIn(coreScope, SharingStarted.Eagerly, emptyList())

    private val _pendingClipboardRequest = MutableStateFlow<Device?>(null)
    val pendingClipboardRequest: StateFlow<Device?> = _pendingClipboardRequest

    /** One-shot messages for the UI (snackbar). */
    private val _events = MutableStateFlow<Pair<Long, String>?>(null)
    val events: StateFlow<Pair<Long, String>?> = _events

    private val sendLocks = ConcurrentHashMap<String, Mutex>()
    private val jobs = ConcurrentHashMap<String, Job>()
    private val historyFile = File(appContext.filesDir, "history.json")

    init {
        loadHistory()
        coreScope.launch {
            discoveryManager.discoveredDevices.collect { active ->
                _knownDevices.update { known ->
                    val m = known.toMutableMap()
                    active.forEach {
                        val id = it.host.hostAddress ?: return@forEach
                        m[id] = Device(id, displayName(it.name), true, it.avatarIndex, fingerprint = it.fingerprint)
                    }
                    m
                }
                active.forEach { pushAvatar(it) }
            }
        }
        // History is written a second after it settles, not on every progress tick.
        coreScope.launch {
            _recentTransfers
                .map { list -> list.map { Triple(it.id, it.state, it.localUri) } to list }
                .distinctUntilChanged { a, b -> a.first == b.first }
                .drop(1)
                .debounce(1000)
                .collect { (_, list) -> saveHistory(list) }
        }

        clipboardManager.addPrimaryClipChangedListener {
            try {
                val clip = clipboardManager.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    val text = clip.getItemAt(0).text?.toString()
                    if (!text.isNullOrEmpty() && text != lastReceivedClipboardText) syncClipboard(text)
                }
            } catch (_: Exception) { /* clipboard not readable in the background on Android 10+ */ }
        }
    }

    private fun displayName(serviceName: String) = serviceName.removePrefix("OnSpot_")

    /**
     * The photo to show for a device. While it is online and can do photos, only the photo it is
     * announcing right now counts (so switching back to a preset shows at once); offline, the last
     * photo we got from it.
     */
    private fun photoFor(fp: String?, live: DiscoveryManager.DiscoveredDevice?, photos: Map<String, String>): String? {
        val stored = fp?.let { photos[it] }?.takeIf { ProfilePhotos.has(it) } ?: return null
        if (live != null && live.photoCapable) return stored.takeIf { it == live.avatarHash }
        return stored
    }

    // ---- profile photo ----------------------------------------------------------------------------

    /** Imports a picture from the gallery as a (not yet applied) profile photo; returns its id. */
    suspend fun importPhoto(uri: android.net.Uri): String? = withContext(Dispatchers.IO) {
        ProfilePhotos.importFromUri(appContext, uri)
    }

    /** Uses photo [id] (from [importPhoto]) as this phone's picture, or the preset when null. */
    fun setPhoto(id: String?) {
        val next = id?.takeIf { ProfilePhotos.has(it) }
        if (next == _selfPhoto.value) return
        settingsManager.customAvatar = next
        _selfPhoto.value = next
        avatarSent.clear()
        restartDiscovery() // re-announces "ah"; paired PCs get the photo when they show up again
    }

    /** Sends our photo to a paired device whose app can show it, once per session per photo. */
    private fun pushAvatar(d: DiscoveryManager.DiscoveredDevice?) {
        val id = _selfPhoto.value ?: return
        val fp = d?.fingerprint ?: return
        if (!d.photoCapable || !_paired.value.containsKey(fp) || avatarSent[fp] == id) return
        val data = ProfilePhotos.bytes(id) ?: return
        avatarSent[fp] = id
        coreScope.launch {
            try {
                transferManager.sendAvatar(id, data, d.host, d.port, fp)
            } catch (e: CancellationException) { throw e } catch (_: Exception) {
                avatarSent.remove(fp, id) // try again next time it is seen
            }
        }
    }

    private fun onAvatarReceived(fp: String, id: String, data: ByteArray) {
        if (!_paired.value.containsKey(fp) || !ProfilePhotos.putReceived(id, data)) return
        _peerPhotos.update { it + (fp to id) }
        settingsManager.peerPhotos = _peerPhotos.value
    }

    private fun nameFor(deviceId: String, fp: String? = null): String =
        devices.value.find { it.id == deviceId }?.name
            ?: _knownDevices.value[deviceId]?.name
            ?: fp?.let { _paired.value[it] }
            ?: deviceId

    private fun toast(msg: String) = mainHandler.post { Toast.makeText(appContext, msg, Toast.LENGTH_SHORT).show() }
    private fun event(msg: String) { _events.value = System.nanoTime() to msg }

    // ---- receiving ----------------------------------------------------------------------

    private val listener = object : TransferManager.Listener {
        /**
         * Every connection is TLS with a client certificate. Anything but a pairing request must
         * come from a key the user paired with.
         */
        override fun refuseReason(fp: String, type: TransferType): String? = when {
            type == TransferType.PAIR_REQUEST -> null
            type == TransferType.PAIR_RESPONSE -> if (_pairOut.value.containsKey(fp)) null else "Unexpected"
            !_paired.value.containsKey(fp) -> "Not a paired device. Pair with it first"
            else -> null
        }

        override fun onIncomingStarted(id: String, host: String, fp: String, fileName: String, size: Long) {
            val deviceId = deviceIdFor(host, fp)
            touch(deviceId)
            _recentTransfers.update {
                it + TransferRecord(
                    id = id, deviceId = deviceId, deviceName = nameFor(deviceId, fp), fileName = fileName,
                    sizeInBytes = size, state = TransferState.TRANSFERRING, isIncoming = true,
                    startedAt = System.currentTimeMillis()
                )
            }
        }

        override fun onIncomingProgress(id: String, bytes: Long, size: Long) {
            updateRecord(id) { it.copy(bytes = bytes, progress = if (size > 0) bytes.toFloat() / size else 0f) }
        }

        override fun onIncomingCompleted(id: String, localUri: String?) {
            var rec: TransferRecord? = null
            updateRecord(id) {
                it.copy(state = TransferState.COMPLETED, progress = 1f, bytes = it.sizeInBytes, localUri = localUri)
                    .also { r -> rec = r }
            }
            rec?.let { notifyReceived(it) }
        }

        override fun onIncomingFailed(id: String, reason: String, cancelled: Boolean) {
            updateRecord(id) {
                it.copy(state = if (cancelled) TransferState.CANCELLED else TransferState.FAILED, error = reason)
            }
        }

        override fun onIncomingRejected(host: String, fp: String, fileName: String, reason: String) {
            val deviceId = deviceIdFor(host, fp)
            _recentTransfers.update {
                it + TransferRecord(
                    id = UUID.randomUUID().toString(), deviceId = deviceId, deviceName = nameFor(deviceId, fp),
                    fileName = fileName, sizeInBytes = 0, state = TransferState.FAILED, isIncoming = true,
                    error = "Blocked: $reason"
                )
            }
        }

        override fun onText(host: String, fp: String, type: TransferType, text: String) {
            mainHandler.post { handleText(host, fp, type, text) }
        }

        override fun onAvatar(host: String, fp: String, id: String, data: ByteArray) {
            onAvatarReceived(fp, id, data) // decoding runs here, on the receiving thread
        }
    }

    /** The device holding certificate [fp] (an online one first), else whatever is at [host]. */
    private fun deviceIdFor(host: String, fp: String): String =
        discoveryManager.discoveredDevices.value.find { it.fingerprint == fp }?.host?.hostAddress
            ?: _knownDevices.value.values.find { it.fingerprint == fp }?.id
            ?: host

    private fun handleText(host: String, fp: String, type: TransferType, text: String) {
        val deviceId = deviceIdFor(host, fp)
        touch(deviceId)
        when (type) {
            TransferType.PAIR_REQUEST -> onPairRequest(host, fp, text)
            TransferType.PAIR_RESPONSE -> onPairResponse(fp, text == "true")
            TransferType.UNPAIR -> {
                setPaired(fp, null)
                setClip(fp, ClipboardState.OFF)
            }
            TransferType.CLIPBOARD -> {
                if (_clipboard.value[fp] == ClipboardState.ON && text != lastReceivedClipboardText) {
                    lastReceivedClipboardText = text
                    try {
                        clipboardManager.setPrimaryClip(ClipData.newPlainText("OnSpot", text))
                        toast("Copied from ${nameFor(deviceId)}")
                    } catch (_: Exception) {}
                }
            }
            TransferType.CLIPBOARD_REQUEST -> {
                val device = devices.value.find { it.id == deviceId }?.copy(fingerprint = fp)
                    ?: Device(deviceId, nameFor(deviceId, fp), true, fingerprint = fp)
                _pendingClipboardRequest.value = device
            }
            TransferType.CLIPBOARD_RESPONSE -> {
                // Only a reply to a request *we* sent counts; an unsolicited "true" is ignored.
                if (_clipboard.value[fp] != ClipboardState.PENDING) return
                if (text == "true") {
                    setClip(fp, ClipboardState.ON)
                    event("Clipboard sync is on with ${nameFor(deviceId)}")
                } else {
                    setClip(fp, ClipboardState.OFF)
                    event("${nameFor(deviceId)} declined clipboard sync")
                }
            }
            TransferType.TEXT -> {
                val rec = TransferRecord(
                    id = UUID.randomUUID().toString(), deviceId = deviceId, deviceName = nameFor(deviceId),
                    fileName = "Message", sizeInBytes = text.length.toLong(), state = TransferState.COMPLETED,
                    isIncoming = true, progress = 1f, type = TransferType.TEXT, textContent = text
                )
                _recentTransfers.update { it + rec }
                notifyReceived(rec)
            }
            TransferType.FILE, TransferType.AVATAR -> {} // handled by their own receive paths
        }
    }

    private fun touch(deviceId: String) {
        _deviceLastActivity.update { it + (deviceId to System.currentTimeMillis()) }
    }

    private fun setClip(fp: String, state: ClipboardState) {
        _clipboard.update { if (state == ClipboardState.OFF) it - fp else it + (fp to state) }
    }

    // ---- pairing ------------------------------------------------------------------------------

    private fun setPaired(fp: String, name: String?) {
        val next = if (name != null) _paired.value + (fp to name) else _paired.value - fp
        settingsManager.pairedDevices = next
        _paired.value = next
    }

    private fun onPairRequest(host: String, fp: String, theirName: String) {
        val known = findDeviceByFp(fp)
        val name = known?.let { displayName(it.name) } ?: theirName.trim().take(40).ifEmpty { host }
        if (_paired.value.containsKey(fp)) {
            // They lost the pairing but we still trust this key: just confirm.
            replyPair(fp, host, true)
            return
        }
        val req = PairRequest(fp, name, host, Identity.pairingCode(fingerprint, fp))
        _pairRequest.value = req
        notifyPairRequest(req)
    }

    private fun onPairResponse(fp: String, approved: Boolean) {
        val out = _pairOut.value[fp] ?: return
        clearPairOut(fp)
        if (approved) {
            setPaired(fp, out.name)
            event("Paired with ${out.name}")
            pushAvatar(findDeviceByFp(fp))
        } else {
            event("${out.name} declined pairing")
        }
    }

    private fun clearPairOut(fp: String) {
        pairTimeouts.remove(fp)?.cancel()
        _pairOut.update { it - fp }
        if (_pairDialog.value?.fingerprint == fp) _pairDialog.value = null
    }

    /**
     * Asks a nearby device to pair. Both screens then show the same 6-digit code; pairing completes
     * when the user on the other device checks it and accepts.
     */
    fun pair(deviceId: String) {
        val d = findDevice(deviceId) ?: run { event("${nameFor(deviceId)} is offline"); return }
        val fp = d.fingerprint ?: run { event("${displayName(d.name)} needs the latest version of OnSpot"); return }
        val name = displayName(d.name)
        if (_paired.value.containsKey(fp)) { event("Already paired with $name"); return }
        val req = OutgoingPair(fp, name, Identity.pairingCode(fingerprint, fp))
        pairTimeouts.remove(fp)?.cancel()
        _pairOut.update { it + (fp to req) }
        _pairDialog.value = req
        pairTimeouts[fp] = coreScope.launch {
            delay(PAIR_TIMEOUT_MS)
            if (_pairOut.value.containsKey(fp)) {
                clearPairOut(fp)
                event("$name didn't answer the pairing request")
            }
        }
        coreScope.launch {
            try {
                transferManager.sendText(settingsManager.deviceName, d.host, d.port, fp, TransferType.PAIR_REQUEST)
            } catch (e: CancellationException) { throw e } catch (e: Exception) {
                clearPairOut(fp)
                event(failureText(e, name))
            }
        }
    }

    /** Stops waiting for an answer to our pairing request. */
    fun cancelPair(fp: String) = clearPairOut(fp)

    /** Hides the "compare this code" dialog; the request keeps waiting in the background. */
    fun dismissPairDialog() { _pairDialog.value = null }

    /** The user accepted or declined someone's pairing request. */
    fun respondToPairRequest(approved: Boolean) {
        val req = _pairRequest.value ?: return
        _pairRequest.value = null
        try { NotificationManagerCompat.from(appContext).cancel(req.fingerprint.hashCode()) } catch (_: Exception) {}
        if (approved) {
            setPaired(req.fingerprint, req.name)
            event("Paired with ${req.name}")
        }
        replyPair(req.fingerprint, req.host, approved)
        if (approved) pushAvatar(findDeviceByFp(req.fingerprint))
    }

    private fun replyPair(fp: String, host: String, approved: Boolean) {
        val d = findDeviceByFp(fp) ?: return // can't reach them: they will time out
        coreScope.launch {
            try {
                transferManager.sendText(approved.toString(), d.host, d.port, fp, TransferType.PAIR_RESPONSE)
            } catch (e: CancellationException) { throw e } catch (_: Exception) {}
        }
    }

    /** Forgets a paired device, and tells it if it is around. */
    fun unpair(deviceId: String) {
        val fp = devices.value.find { it.id == deviceId }?.fingerprint ?: return
        val wasPaired = _paired.value.containsKey(fp)
        setPaired(fp, null)
        setClip(fp, ClipboardState.OFF)
        val d = findDeviceByFp(fp) ?: return
        if (!wasPaired) return
        event("Unpaired ${displayName(d.name)}")
        coreScope.launch {
            try {
                transferManager.sendText("unpair", d.host, d.port, fp, TransferType.UNPAIR)
            } catch (e: CancellationException) { throw e } catch (_: Exception) {}
        }
    }

    private fun failureText(e: Exception, name: String): String = when (e) {
        is KeyMismatchException -> "$name's security key has changed. Pair with it again."
        else -> "Couldn't reach $name"
    }

    private fun notifyPairRequest(req: PairRequest) {
        val device = devices.value.find { it.id == req.host || it.fingerprint == req.fingerprint }
        RichNotifications.pairRequest(appContext, req.name, req.code, device, req.fingerprint.hashCode())
    }

    // ---- clipboard sync ---------------------------------------------------------------------

    private fun syncClipboard(text: String) {
        val targets = devices.value.filter { it.isConnected && it.shareClipboard }
        if (targets.isEmpty()) return
        coreScope.launch {
            for (device in targets) {
                val d = findDevice(device.id) ?: continue
                val fp = d.fingerprint ?: continue
                if (_clipboard.value[fp] != ClipboardState.ON) continue
                try {
                    transferManager.sendText(text, d.host, d.port, fp, TransferType.CLIPBOARD)
                } catch (e: CancellationException) { throw e } catch (_: Exception) { /* peer gone; next copy retries */ }
            }
        }
    }

    /** Turns clipboard sync on (asks the other device first) or off. */
    fun toggleClipboardShare(deviceId: String) {
        val fp = devices.value.find { it.id == deviceId }?.fingerprint
        when (fp?.let { _clipboard.value[it] } ?: ClipboardState.OFF) {
            ClipboardState.ON, ClipboardState.PENDING -> fp?.let { setClip(it, ClipboardState.OFF) }
            ClipboardState.OFF -> requestClipboardShare(deviceId)
        }
    }

    fun requestClipboardShare(deviceId: String) {
        val device = sendable(deviceId) ?: return
        val fp = device.fingerprint!!
        setClip(fp, ClipboardState.PENDING)
        coreScope.launch {
            try {
                transferManager.sendText("request", device.host, device.port, fp, TransferType.CLIPBOARD_REQUEST)
                event("Asked ${nameFor(deviceId)} to allow clipboard sync…")
            } catch (e: CancellationException) { throw e } catch (e: Exception) {
                setClip(fp, ClipboardState.OFF)
                event(failureText(e, nameFor(deviceId)))
            }
        }
    }

    fun respondToClipboardRequest(deviceId: String, approved: Boolean) {
        val req = _pendingClipboardRequest.value
        _pendingClipboardRequest.value = null
        val fp = req?.fingerprint ?: return
        if (!_paired.value.containsKey(fp)) return
        setClip(fp, if (approved) ClipboardState.ON else ClipboardState.OFF)
        val device = findDeviceByFp(fp) ?: return
        coreScope.launch {
            try {
                transferManager.sendText(approved.toString(), device.host, device.port, fp, TransferType.CLIPBOARD_RESPONSE)
            } catch (e: CancellationException) { throw e } catch (e: Exception) {
                if (approved) setClip(fp, ClipboardState.OFF)
                event(failureText(e, nameFor(deviceId)))
            }
        }
    }

    // ---- settings ---------------------------------------------------------------------------

    /** Switch between "wifi" (whole network) and "hotspot" (direct link) discovery. */
    fun setConnectionMode(mode: String) {
        if (mode == _connectionMode.value) return
        settingsManager.connectionMode = mode
        _connectionMode.value = settingsManager.connectionMode
        restartDiscovery()
    }

    /** Saves name/avatar and re-announces so other devices see the change. */
    fun setIdentity(name: String, avatarIndex: Int) {
        val clean = name.trim().take(40).ifEmpty { Build.MODEL }
        // Compared with what is being announced (not the prefs): onboarding writes the prefs
        // directly, and this is how the new name reaches the network.
        if (_identity.value == (clean to avatarIndex)) return
        settingsManager.deviceName = clean
        settingsManager.avatarIndex = avatarIndex
        _identity.value = clean to avatarIndex
        restartDiscovery()
    }

    private fun restartDiscovery() {
        val wasOn = _isDiscovering.value
        stopDiscovery()
        discoveryManager.clearDevices()
        if (!wasOn) return
        // Unregistering the old mDNS record is asynchronous. Registering the same name again
        // straight away makes Android rename it ("Name (2)"), which other devices would show as
        // a second device, so give the goodbye a moment to go out first.
        coreScope.launch {
            delay(800)
            if (!_isDiscovering.value) startDiscovery()
        }
    }

    fun rescan() = discoveryManager.rescan()

    fun startDiscovery() {
        transferManager.startListening(listener)
        if (_isDiscovering.value) return
        discoveryManager.stop()
        _isDiscovering.value = true
        discoveryManager.startDiscovery()
        coreScope.launch {
            var waited = 0
            while (transferManager.listeningPort == -1 && waited < 100) { delay(100); waited++ }
            if (transferManager.listeningPort > 0 && _isDiscovering.value) {
                discoveryManager.registerService(transferManager.listeningPort, fingerprint)
            }
        }
    }

    fun stopDiscovery() {
        _isDiscovering.value = false
        discoveryManager.stop()
    }

    /** Full stop: no longer discoverable, and the receiving socket is closed too. */
    fun shutdown() {
        stopDiscovery()
        transferManager.stop()
    }

    // ---- sending -----------------------------------------------------------------------------

    private fun findDevice(deviceId: String) = discoveryManager.discoveredDevices.value.find { it.host.hostAddress == deviceId }

    private fun findDeviceByFp(fp: String) = discoveryManager.discoveredDevices.value.find { it.fingerprint == fp }

    /**
     * The device, if it is nearby, on the current version and paired; everything else is refused
     * before connecting. An unpaired device gets a pairing request instead, so the user can
     * compare codes and send again.
     */
    private fun sendable(deviceId: String): DiscoveryManager.DiscoveredDevice? {
        val d = findDevice(deviceId) ?: run { event("${nameFor(deviceId)} is offline"); return null }
        val name = displayName(d.name)
        val fp = d.fingerprint ?: run { event("$name needs the latest version of OnSpot"); return null }
        if (!_paired.value.containsKey(fp)) {
            if (!_pairOut.value.containsKey(fp)) pair(deviceId) else _pairDialog.value = _pairOut.value[fp]
            event("Pair with $name first, then send again")
            return null
        }
        return d
    }

    private fun updateRecord(id: String, transform: (TransferRecord) -> TransferRecord) {
        _recentTransfers.update { current -> current.map { if (it.id == id) transform(it) else it } }
    }

    /**
     * Sends files one at a time per device (a fair Mutex keeps calls in order across separate
     * "send" taps too), with automatic retry for transient failures.
     */
    fun sendFiles(uris: List<Uri>, deviceId: String) {
        if (uris.isEmpty()) return
        sendable(deviceId) ?: return
        val batchId = if (uris.size > 1) UUID.randomUUID().toString() else null
        val name = nameFor(deviceId)
        coreScope.launch {
            // Metadata queries hit content providers: keep them off the main thread.
            val recs = withContext(Dispatchers.IO) {
                uris.map { uri ->
                    val (fileName, size) = try { transferManager.getFileMetadata(uri) } catch (_: Exception) { null to -1L }
                    TransferRecord(
                        id = UUID.randomUUID().toString(), deviceId = deviceId, deviceName = name,
                        fileName = fileName ?: "file", sizeInBytes = maxOf(size, 0L),
                        state = TransferState.PENDING, isIncoming = false, type = TransferType.FILE,
                        batchId = batchId, sourceUri = uri.toString()
                    )
                }
            }
            _recentTransfers.update { it + recs }
            recs.forEach { enqueue(it.id, Uri.parse(it.sourceUri), deviceId) }
        }
    }

    fun sendFile(uri: Uri, deviceId: String) = sendFiles(listOf(uri), deviceId)

    private fun enqueue(transferId: String, uri: Uri, deviceId: String) {
        val lock = sendLocks.getOrPut(deviceId) { Mutex() }
        val job = coreScope.launch {
            try {
                lock.withLock { sendOneFileWithRetry(uri, deviceId, transferId) }
            } catch (e: CancellationException) {
                updateRecord(transferId) { it.copy(state = TransferState.CANCELLED, retryAttempt = null, error = null) }
            } finally {
                jobs.remove(transferId)
            }
        }
        jobs[transferId] = job
    }

    private suspend fun sendOneFileWithRetry(uri: Uri, deviceId: String, transferId: String) {
        val maxAttempts = 3
        for (attempt in 1..maxAttempts) {
            val device = findDevice(deviceId)
            if (device == null) {
                updateRecord(transferId) { it.copy(state = TransferState.FAILED, retryAttempt = null, error = "Device went offline") }
                return
            }
            val fp = device.fingerprint
            if (fp == null || !_paired.value.containsKey(fp)) {
                updateRecord(transferId) { it.copy(state = TransferState.FAILED, retryAttempt = null, error = "Not paired with this device") }
                return
            }
            updateRecord(transferId) {
                it.copy(state = TransferState.TRANSFERRING, startedAt = System.currentTimeMillis(), bytes = 0, progress = 0f, error = null)
            }
            try {
                transferManager.sendFile(uri, device.host, device.port, fp, transferId) { bytes, size ->
                    updateRecord(transferId) {
                        it.copy(bytes = bytes, sizeInBytes = size, progress = if (size > 0) bytes.toFloat() / size else 1f)
                    }
                }
                updateRecord(transferId) { it.copy(progress = 1f, state = TransferState.COMPLETED, retryAttempt = null) }
                touch(deviceId)
                return
            } catch (e: CancellationException) {
                throw e
            } catch (e: SecurityException) {
                updateRecord(transferId) { it.copy(state = TransferState.FAILED, retryAttempt = null, error = "No longer allowed to read this file") }
                return
            } catch (e: KeyMismatchException) {
                // Another attempt can't fix a different key: stop here.
                updateRecord(transferId) { it.copy(state = TransferState.FAILED, retryAttempt = null, error = e.message) }
                return
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive() // closed by Cancel: report it as cancelled
                if (attempt < maxAttempts) {
                    updateRecord(transferId) { it.copy(progress = 0f, bytes = 0, retryAttempt = attempt) }
                    delay(800L * attempt)
                } else {
                    updateRecord(transferId) { it.copy(state = TransferState.FAILED, retryAttempt = null, error = e.message ?: "Connection lost") }
                }
            }
        }
    }

    /** Re-sends a failed or cancelled file. */
    fun retryTransfer(transferId: String) {
        val rec = _recentTransfers.value.find { it.id == transferId } ?: return
        if (rec.isIncoming || rec.type != TransferType.FILE || rec.sourceUri == null) return
        if (rec.state != TransferState.FAILED && rec.state != TransferState.CANCELLED) return
        sendable(rec.deviceId) ?: return
        updateRecord(transferId) { it.copy(state = TransferState.PENDING, progress = 0f, bytes = 0, retryAttempt = null, error = null) }
        enqueue(transferId, Uri.parse(rec.sourceUri), rec.deviceId)
    }

    fun cancelTransfer(transferId: String) {
        val rec = _recentTransfers.value.find { it.id == transferId } ?: return
        if (rec.isIncoming) transferManager.cancelIncoming(transferId)
        else {
            jobs[transferId]?.cancel()
            transferManager.cancelOutgoing(transferId)
        }
    }

    fun sendText(text: String, deviceId: String) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        val device = sendable(deviceId) ?: return
        val fp = device.fingerprint!!
        if (clean.toByteArray(Charsets.UTF_8).size > 65_000) { event("Message is too long (max ~64 KB)"); return }
        val transferId = UUID.randomUUID().toString()
        _recentTransfers.update {
            it + TransferRecord(
                id = transferId, deviceId = deviceId, deviceName = nameFor(deviceId), fileName = "Message",
                sizeInBytes = clean.length.toLong(), state = TransferState.TRANSFERRING, isIncoming = false,
                type = TransferType.TEXT, textContent = clean
            )
        }
        coreScope.launch {
            try {
                transferManager.sendText(clean, device.host, device.port, fp, TransferType.TEXT)
                updateRecord(transferId) { it.copy(state = TransferState.COMPLETED, progress = 1f) }
                touch(deviceId)
            } catch (e: CancellationException) { throw e } catch (e: Exception) {
                updateRecord(transferId) { it.copy(state = TransferState.FAILED, error = failureText(e, nameFor(deviceId))) }
            }
        }
    }

    /** Sends whatever text is on this phone's clipboard right now. */
    fun sendClipboardNow(deviceId: String) {
        val text = try { clipboardManager.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(appContext)?.toString() } catch (_: Exception) { null }
        if (text.isNullOrBlank()) { event("The clipboard is empty"); return }
        sendText(text, deviceId)
    }

    // ---- history --------------------------------------------------------------------------------

    fun clearHistory() {
        _recentTransfers.update { list -> list.filter { it.isActive } }
    }

    fun removeRecord(transferId: String) {
        _recentTransfers.update { list -> list.filterNot { it.id == transferId && !it.isActive } }
    }

    private fun loadHistory() {
        try {
            if (!historyFile.exists()) return
            val arr = JSONArray(historyFile.readText())
            val out = ArrayList<TransferRecord>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                var state = runCatching { TransferState.valueOf(o.getString("state")) }.getOrDefault(TransferState.FAILED)
                var error = o.optString("error").ifEmpty { null }
                if (state == TransferState.PENDING || state == TransferState.TRANSFERRING) {
                    state = TransferState.FAILED; error = "Interrupted"
                }
                out += TransferRecord(
                    id = o.getString("id"), deviceId = o.optString("deviceId"), deviceName = o.optString("deviceName"),
                    fileName = o.optString("fileName", "file"), sizeInBytes = o.optLong("size"), state = state,
                    isIncoming = o.optBoolean("incoming"), progress = if (state == TransferState.COMPLETED) 1f else 0f,
                    timestamp = o.optLong("ts", System.currentTimeMillis()),
                    type = runCatching { TransferType.valueOf(o.getString("type")) }.getOrDefault(TransferType.FILE),
                    textContent = o.optString("text").ifEmpty { null }, batchId = o.optString("batchId").ifEmpty { null },
                    sourceUri = o.optString("sourceUri").ifEmpty { null }, localUri = o.optString("localUri").ifEmpty { null },
                    error = error
                )
            }
            _recentTransfers.value = out
        } catch (e: Exception) {
            // A corrupt file shouldn't stop the app: keep a copy aside and start fresh.
            try { historyFile.renameTo(File(historyFile.parentFile, "history.corrupt-${System.currentTimeMillis()}.json")) } catch (_: Exception) {}
        }
    }

    private suspend fun saveHistory(list: List<TransferRecord>) = withContext(Dispatchers.IO) {
        try {
            val arr = JSONArray()
            list.takeLast(MAX_HISTORY).forEach { t ->
                arr.put(JSONObject().apply {
                    put("id", t.id); put("deviceId", t.deviceId); put("deviceName", t.deviceName)
                    put("fileName", t.fileName); put("size", t.sizeInBytes); put("state", t.state.name)
                    put("incoming", t.isIncoming); put("ts", t.timestamp); put("type", t.type.name)
                    t.textContent?.let { put("text", it) }; t.batchId?.let { put("batchId", it) }
                    t.sourceUri?.let { put("sourceUri", it) }; t.localUri?.let { put("localUri", it) }
                    t.error?.let { put("error", it) }
                })
            }
            val tmp = File(historyFile.parentFile, "history.json.tmp")
            tmp.writeText(arr.toString())
            if (!tmp.renameTo(historyFile)) { historyFile.delete(); tmp.renameTo(historyFile) }
        } catch (_: Exception) {}
    }

    // ---- opening received items ------------------------------------------------------------------

    fun openTransfer(transferId: String): Boolean {
        val rec = _recentTransfers.value.find { it.id == transferId } ?: return false
        val uri = rec.localUri?.let(Uri::parse) ?: return false.also { event("This file isn't available any more") }
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, appContext.contentResolver.getType(uri) ?: "*/*")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            appContext.startActivity(intent); true
        } catch (_: ActivityNotFoundException) {
            event("No app on this phone can open ${rec.fileName}"); false
        } catch (_: Exception) {
            event("Couldn't open ${rec.fileName}"); false
        }
    }

    fun shareTransfer(transferId: String) {
        val rec = _recentTransfers.value.find { it.id == transferId } ?: return
        val send = if (rec.type == TransferType.TEXT) {
            Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, rec.textContent)
        } else {
            val uri = rec.localUri?.let(Uri::parse) ?: return
            Intent(Intent.ACTION_SEND).setType(appContext.contentResolver.getType(uri) ?: "*/*")
                .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            appContext.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {}
    }

    fun copyText(text: String) {
        lastReceivedClipboardText = text // don't bounce it straight back to synced devices
        try { clipboardManager.setPrimaryClip(ClipData.newPlainText("OnSpot", text)) } catch (_: Exception) {}
    }

    private fun notifyReceived(rec: TransferRecord) {
        val device = devices.value.find { it.id == rec.deviceId }
        if (rec.type == TransferType.TEXT) RichNotifications.messageReceived(appContext, rec, device, settingsManager.deviceName)
        else RichNotifications.fileReceived(appContext, rec, device)
    }

    companion object {
        private const val MAX_HISTORY = 500
        private const val RECEIVED_CHANNEL = "onspot_received"
        private const val PAIRING_CHANNEL = "onspot_pairing"
        private const val PAIR_TIMEOUT_MS = 120_000L

        @Volatile
        private var instance: FlowshareCore? = null

        fun get(context: Context): FlowshareCore =
            instance ?: synchronized(this) {
                instance ?: FlowshareCore(context).also { instance = it }
            }
    }
}
