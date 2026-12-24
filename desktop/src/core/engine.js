'use strict';
const path = require('path');
const { EventEmitter } = require('events');
const { TransferService } = require('./transfer');
const { Discovery } = require('./discovery');
const { networkSignature } = require('./lan');
const { pairingCode, isFingerprint } = require('./identity');
const { TransferType, utfByteLength, MAX_UTF_BYTES, isAvatarHash, MAX_AVATAR_BYTES } = require('./protocol');
const { expandPaths, MAX_EXPANDED_FILES } = require('./files');
const { writeFileAtomic, readJson } = require('./settings');

// Windows has no clipboard-change event here. Reading small text costs ~60 µs, so poll fast while
// someone is actually synced, slowly otherwise, and back off when the clipboard holds a lot.
const CLIPBOARD_FAST_MS = 100;
const CLIPBOARD_IDLE_MS = 1000;
const CLIPBOARD_BIG_MS = 1000;
const CLIPBOARD_BIG_CHARS = 256 * 1024;
const CLIPBOARD_IMAGE_MS = 1000;
const CLIPBOARD_WARM_MS = 5000; // how often warm connections to synced devices are topped up
const CLIPBOARD_RETRY_MS = [300, 1000, 2500];
const CLIPBOARD_HISTORY = 50;
const CLIPBOARD_PREVIEW = 400;
const MAX_CLIPBOARD_IMAGE = 25 * 1024 * 1024;
const NETWORK_CHECK_MS = 10000;
const CLIPBOARD_REQUEST_TIMEOUT = 60000;
const PAIR_TIMEOUT = 120000;
const MAX_HISTORY = 500;
const SNAPSHOT_TRANSFERS = 300;
const HISTORY_SAVE_MS = 1500;
// Retries per file, with growing pauses (1+2+4+8 s): rides out a Wi-Fi hiccup or a phone
// waking from sleep instead of failing the rest of a big batch.
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 1000;
// Small files go out several at a time (the handshake, not bandwidth, limits them); big ones
// one at a time so a single file finishes as fast as possible.
const PARALLEL_SMALL = 4;
const SMALL_FILE = 8 * 1024 * 1024;
// Files from one device that arrive this close together are shown as one batch.
const INCOMING_BATCH_GAP = 4000;
const RECEIVE_NOTIFY_MS = 1500;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// Errors that another attempt can't fix (missing file, no permission, ...).
const isPermanent = (e) => ['ENOENT', 'EACCES', 'EPERM', 'EISDIR'].includes(e && e.code) || (e && e.message === 'Not a file');
// Errors meaning the device itself can't be reached (not a problem with one file).
const isUnreachable = (e) => ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EHOSTDOWN', 'ECONNRESET'].includes(e && e.code)
  || /timed out|not nearby/i.test((e && e.message) || '');
// Windows clipboards and phones disagree about line endings; compare without them.
const sameText = (a, b) => a === b || String(a).replace(/\r\n/g, '\n') === String(b).replace(/\r\n/g, '\n');

/**
 * Owns discovery, transfers, pairing, clipboard sync and the UI-facing state.
 * `clipboard` = { readText(): string, writeText(s) } (injected so it is testable).
 * `identity` = this device's TLS key + certificate (identity.js); a temporary one if omitted.
 *
 * Security model: every connection is TLS and each side checks the other's certificate
 * fingerprint. Files, messages and clipboard are only accepted from, and only sent to, devices
 * the user has paired with (both screens showed the same 6-digit code).
 * `historyFile` (optional) persists the transfer history and known devices across restarts.
 * Emits: 'state' (snapshot), 'progress' ({id, progress, bytes}), 'notify' ({title, body, transferId?}),
 *        'batch-status' (text|null).
 */
class Engine extends EventEmitter {
  constructor({
    settings, clipboard, discovery, transfer, historyFile, getNetworkSignature, identity,
    // Tunables (tests shorten them): retries per file, first retry pause, small-file parallelism.
    maxAttempts, retryBaseMs, parallelSmall, maxFiles, receiveNotifyMs,
    // Profile photo store: { has(id), get(id) -> Buffer|null, put(id, buf) -> bool }. The app
    // passes one that checks the image and keeps it on disk; tests get an in-memory one.
    avatars,
  }) {
    super();
    this.avatars = avatars || memoryAvatarStore();
    this.avatarSent = new Map(); // fingerprint -> photo id already delivered this session
    Object.assign(this, { maxAttempts, retryBaseMs, parallelSmall, maxFiles, receiveNotifyMs });
    this.settings = settings;
    this.clipboard = clipboard;
    this.historyFile = historyFile || null;
    this.getNetworkSignature = getNetworkSignature || networkSignature;
    this.discovery = discovery || new Discovery();
    this.transfer = transfer || new TransferService({
      getReceiveDir: () => this.settings.get('receiveDir'),
      accept: (i) => this._acceptIncoming(i),
      identity,
    });
    this.fingerprint = this.transfer.fingerprint;
    this.known = new Map(); // device name -> device (with online flag)
    this.transfers = [];
    this.pendingRequests = new Map(); // device name -> { from } (clipboard requests they sent us)
    this.pendingOut = new Map(); // device name -> timer (clipboard requests we sent, awaiting reply)
    this.pairOut = new Map(); // fingerprint -> { name, timer } (pair requests we sent)
    this.pairIn = new Map(); // fingerprint -> { name, from, code } (pair requests waiting for the user)
    this.queues = new Map(); // device name -> promise of the last queued send
    this.aborters = new Map(); // transfer id -> AbortController
    this.byId = new Map(); // transfer id -> record (fast lookup for big batches)
    this.lastClipboard = '';
    this.clipOut = new Map(); // device name -> { busy, next } (latest-wins sender per device)
    this.clipHistory = []; // recent synced clips, newest last (memory only: never written to disk)
    this.clipStats = { lastAt: 0, lastDir: null, lastDevice: null, lastMs: null };
    this.lastImageSig = null;
    this.clipTimer = null;
    this.stopped = true; // until start()
    this.incomingBatch = new Map(); // device name -> { batchId, firstId, at }
    this.recvNotify = new Map(); // device name -> { files: [names], lastId, timer }
    this.timers = [];
    this.emitTimer = null;
    this.saveTimer = null;
    this.netSig = '';
    this.seq = 1;
    this._loadHistory();
  }

  _discoveryOpts() {
    return {
      deviceName: this.settings.get('deviceName'),
      avatarIndex: this.settings.get('avatarIndex'),
      port: this.transfer.port,
      fingerprint: this.fingerprint,
      avatarHash: this._myPhoto() || '',
      mode: this.settings.get('connectionMode') || 'wifi',
      networkId: this.settings.get('networkInterface') || 'auto',
    };
  }

  async start() {
    this.stopped = false;
    await this.transfer.start(0);
    if (!this._wired) { // start() may be retried after a failure: don't double-subscribe
      this._wired = true;
      this._wireTransfer();
      this._wireDiscovery();
    }
    this.netSig = this.getNetworkSignature();
    await this.discovery.start(this._discoveryOpts());
    this.lastClipboard = this._readClipboard();
    this.lastImageSig = this._imageSignature();
    this._scheduleClipboard(0);
    this.timers.push(setInterval(() => this._warmClipboardPeers(), CLIPBOARD_WARM_MS));
    this.timers.push(setInterval(() => this.checkNetwork(), NETWORK_CHECK_MS));
    this._changed();
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    clearTimeout(this.clipTimer);
    this.clipTimer = null;
    this.stopped = true;
    for (const r of this.recvNotify.values()) clearTimeout(r.timer);
    this.recvNotify.clear();
    for (const t of this.pendingOut.values()) clearTimeout(t);
    for (const p of this.pairOut.values()) clearTimeout(p.timer);
    for (const ac of this.aborters.values()) ac.abort();
    this._saveHistoryNow();
    this.discovery.stop();
    this.transfer.stop();
  }

  /** Re-advertise / re-scan after name, avatar, mode or network changes. */
  async restartDiscovery() {
    for (const d of this.known.values()) d.online = false;
    this._changed();
    try {
      await this.discovery.start(this._discoveryOpts());
    } catch (e) { console.error('discovery restart failed', e && e.message); }
    this._changed();
  }

  /** Restarts discovery when the computer's network changed (new Wi-Fi, new IP, adapter up/down). */
  checkNetwork() {
    let sig;
    try { sig = this.getNetworkSignature(); } catch { return; }
    if (sig === this.netSig) return;
    this.netSig = sig;
    this.restartDiscovery();
  }

  refresh() { this.discovery.refresh(); }

  // ---- history -------------------------------------------------------------
  _loadHistory() {
    const data = this.historyFile && readJson(this.historyFile);
    if (!data) return;
    for (const d of Array.isArray(data.devices) ? data.devices : []) {
      if (!d || typeof d.name !== 'string') continue;
      this.known.set(d.name, {
        name: d.name, avatarIndex: Number.isInteger(d.avatarIndex) ? d.avatarIndex : 1,
        lastActivity: d.lastActivity || 0, online: false, addresses: [],
        fingerprint: isFingerprint(d.fingerprint) ? d.fingerprint : null,
        avatarHash: isAvatarHash(d.avatarHash) ? d.avatarHash : undefined,
      });
    }
    this.transfers = (Array.isArray(data.transfers) ? data.transfers : [])
      .filter((t) => t && typeof t.id === 'string')
      .slice(-MAX_HISTORY)
      .map((t) => (t.state === 'transferring' || t.state === 'queued'
        ? { ...t, state: 'failed', error: 'Interrupted', retrying: undefined }
        : t));
    this._reindex();
    for (const t of this.transfers) {
      for (const id of [t.id, t.batchId]) {
        const m = /^[tb](\d+)$/.exec(id || '');
        if (m) this.seq = Math.max(this.seq, Number(m[1]) + 1);
      }
    }
  }

  _saveHistorySoon() {
    if (!this.historyFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this._saveHistoryNow(); }, HISTORY_SAVE_MS);
  }

  _saveHistoryNow() {
    if (!this.historyFile) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const devices = [...this.known.values()].map((d) => ({
      name: d.name, avatarIndex: d.avatarIndex, lastActivity: d.lastActivity || 0, fingerprint: d.fingerprint || null,
      avatarHash: isAvatarHash(d.avatarHash) ? d.avatarHash : undefined,
    }));
    try {
      writeFileAtomic(this.historyFile, JSON.stringify({ devices, transfers: this.transfers }));
    } catch (e) { console.error('history save failed', e && e.message); }
  }

  // ---- state -------------------------------------------------------------
  snapshot() {
    const devices = [...this.known.values()]
      .map((d) => {
        const clipboardState = this._clipboardState(d);
        const pairing = d.fingerprint && this.pairOut.has(d.fingerprint);
        return {
          name: d.name, avatarIndex: d.avatarIndex, online: !!d.online, host: d.host,
          photo: this._photoOf(d),
          conflict: !!d.conflict, clipboardState, shareClipboard: clipboardState !== 'off',
          lastActivity: d.lastActivity || 0,
          paired: this._isPaired(d),
          pairState: this._isPaired(d) ? 'paired' : pairing ? 'pending' : 'none',
          pairCode: pairing ? pairingCode(this.fingerprint, d.fingerprint) : null,
          // Seen on the network but announcing no security key: the old, unencrypted version.
          outdated: !!d.online && !d.fingerprint,
        };
      })
      .sort((a, b) => (b.online - a.online) || (b.lastActivity - a.lastActivity) || a.name.localeCompare(b.name));
    return {
      self: {
        name: this.settings.get('deviceName'),
        avatarIndex: this.settings.get('avatarIndex'),
        photo: this._myPhoto(),
        port: this.transfer.port,
      },
      network: {
        mode: this.settings.get('connectionMode') || 'wifi',
        name: this.discovery.network ? this.discovery.network.name : null,
        ip: this.discovery.network ? this.discovery.network.ip : null,
      },
      devices,
      transfers: this._snapshotTransfers(),
      batches: this._batchStats(),
      activity: this._activity(),
      clipboard: this._clipboardSnapshot(),
      pendingRequests: [...this.pendingRequests.keys()],
      pairRequests: [...this.pairIn].map(([fp, r]) => ({ fp, name: r.name, code: r.code })),
    };
  }

  /** The newest transfers, plus every one moving bytes right now (even inside a huge batch). */
  _snapshotTransfers() {
    const n = this.transfers.length;
    if (n <= SNAPSHOT_TRANSFERS) return this.transfers.slice();
    const cut = n - SNAPSHOT_TRANSFERS;
    const running = this.transfers.slice(0, cut).filter((t) => t.state === 'transferring');
    return running.concat(this.transfers.slice(cut));
  }

  /** Totals for every batch, from the full list (the UI only gets a window of the records). */
  _batchStats() {
    const out = {};
    for (const t of this.transfers) {
      if (!t.batchId) continue;
      const b = out[t.batchId] || (out[t.batchId] = {
        total: 0, done: 0, failed: 0, cancelled: 0, queued: 0, transferring: 0, bytes: 0, doneBytes: 0,
      });
      b.total++;
      b[t.state] = (b[t.state] || 0) + 1;
      b.bytes += t.size || 0;
      if (t.state === 'done') b.doneBytes += t.size || 0;
    }
    return out;
  }

  /**
   * What is moving right now, for the progress dock. `doneBytes` counts finished files of
   * batches still running; bytes of files in flight are added by the UI from live progress.
   */
  _activity() {
    const activeBatches = new Set();
    for (const t of this.transfers) if (t.batchId && (t.state === 'queued' || t.state === 'transferring')) activeBatches.add(t.batchId);
    const a = { files: 0, ins: 0, outs: 0, peers: [], totalBytes: 0, doneBytes: 0, finished: 0 };
    const peers = new Set();
    for (const t of this.transfers) {
      if (t.kind !== 'file') continue;
      const active = t.state === 'queued' || t.state === 'transferring';
      const inBatch = t.batchId && activeBatches.has(t.batchId);
      if (!active && !inBatch) continue;
      if (!active && t.state !== 'done') continue; // failed/cancelled members don't count toward progress
      a.files++;
      if (t.incoming) a.ins++; else a.outs++;
      peers.add(t.device);
      a.totalBytes += t.size || 0;
      if (t.state === 'done') { a.doneBytes += t.size || 0; a.finished++; }
    }
    a.peers = [...peers];
    return a;
  }

  _changed() {
    this._saveHistorySoon();
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit('state', this.snapshot());
    }, 50);
  }

  _touch(device) {
    if (device) device.lastActivity = Date.now();
  }

  /** The known device holding certificate `fp` (an online one if several share it). */
  _deviceByFp(fp) {
    if (!fp) return null;
    let found = null;
    for (const d of this.known.values()) {
      if (d.fingerprint === fp && (!found || (d.online && !found.online))) found = d;
    }
    return found;
  }

  /** Who sent an incoming message: by security key first, address as a fallback. */
  _deviceFor(from, fp) {
    return this._deviceByFp(fp) || this._deviceByAddress(from);
  }

  _deviceByAddress(addr) {
    const live = this.discovery.findByAddress(addr);
    if (live) return this.known.get(live.name) || null;
    for (const d of this.known.values()) if (d.addresses && d.addresses.includes(addr)) return d;
    return null;
  }

  getTransfer(id) { return this.byId.get(id) || null; }

  _reindex() { this.byId = new Map(this.transfers.map((t) => [t.id, t])); }

  _record(rec) {
    const r = { id: `t${this.seq++}`, ts: Date.now(), progress: 0, state: 'transferring', ...rec };
    this.transfers.push(r);
    this.byId.set(r.id, r);
    // Trimming once after a burst of records (a 10,000-file folder) instead of per record.
    if (!this.trimQueued && this.transfers.length > MAX_HISTORY) {
      this.trimQueued = true;
      queueMicrotask(() => { this.trimQueued = false; this._trimHistory(); });
    }
    return r;
  }

  _trimHistory() {
    let excess = this.transfers.length - MAX_HISTORY;
    if (excess <= 0) return;
    // Never trim while a batch is still running: its finished files are part of its progress.
    const live = new Set(this.transfers.filter((t) => t.batchId && (t.state === 'queued' || t.state === 'transferring')).map((t) => t.batchId));
    this.transfers = this.transfers.filter((t) => {
      if (excess > 0 && t.state !== 'transferring' && t.state !== 'queued' && !(t.batchId && live.has(t.batchId))) {
        excess--;
        this.byId.delete(t.id);
        return false;
      }
      return true;
    });
  }

  /** Structural change (state, error, ...): the full snapshot is re-sent to the UI. */
  _update(id, patch) {
    const t = this.getTransfer(id);
    if (t) Object.assign(t, patch);
    this._changed();
    return t;
  }

  /** Progress-only change: a tiny 'progress' event instead of a whole snapshot. */
  _progress(id, patch) {
    const t = this.getTransfer(id);
    if (!t) return;
    Object.assign(t, patch);
    this.emit('progress', { id, ...patch });
  }

  // ---- wiring ------------------------------------------------------------
  _wireDiscovery() {
    this.discovery.on('up', (d) => {
      const prev = this.known.get(d.name);
      const dev = { ...(prev || {}), ...d, online: true, lastActivity: prev ? prev.lastActivity : 0 };
      // A device whose app announces no photo support keeps the last photo we got from it.
      if (d.avatarHash === undefined && prev) dev.avatarHash = prev.avatarHash;
      this.known.set(d.name, dev);
      this._pushAvatar(dev);
      this._changed();
    });
    this.discovery.on('down', (d) => {
      const k = this.known.get(d.name);
      if (k) k.online = false;
      this._changed();
    });
  }

  _wireTransfer() {
    const t = this.transfer;
    t.on('file-start', (i) => {
      const dev = this._deviceFor(i.from, i.fp);
      this._touch(dev);
      const device = dev ? dev.name : i.from;
      this._record({
        id: i.id, incoming: true, kind: 'file', device, name: i.name,
        size: i.size, path: i.path, startedAt: Date.now(), batchId: this._incomingBatchFor(device, i.id),
      });
      this._changed();
    });
    t.on('file-progress', (i) => {
      this._progress(i.id, { progress: i.size ? i.done / i.size : 0, bytes: i.done });
      const dev = this._deviceFor(i.from, i.fp);
      const b = dev && this.incomingBatch.get(dev.name);
      if (b) b.at = Date.now(); // a long file keeps its batch open
    });
    t.on('file-done', (i) => {
      this._update(i.id, { progress: 1, state: 'done', bytes: i.size, doneAt: Date.now() });
      const dev = this._deviceFor(i.from, i.fp);
      const device = dev ? dev.name : i.from;
      const b = this.incomingBatch.get(device);
      if (b) b.at = Date.now();
      this._notifyReceived(device, i.name, i.id);
    });
    t.on('file-error', (i) => {
      const cancelled = i.error && i.error.code === 'CANCELLED';
      this._update(i.id, cancelled ? { state: 'cancelled' } : { state: 'failed', error: String(i.error && i.error.message) });
    });
    t.on('receive-error', ({ error }) => console.error('receive error:', error && error.message));

    t.on('rejected', ({ from, fp, kind, name, size, reason }) => {
      if (kind !== 'file' && kind !== 'text') return;
      const dev = this._deviceFor(from, fp);
      if (dev && kind === 'file') {
        this._record({ incoming: true, kind: 'file', device: dev.name, name, size, state: 'failed', error: reason });
        this._changed();
      }
      const who = dev ? dev.name : from;
      this.emit('notify', {
        title: kind === 'file' ? 'File not received' : 'Message blocked',
        body: kind === 'file' ? `${name} from ${who}: ${reason}` : `From ${who}: ${reason}`,
      });
    });

    t.on('text', ({ from, fp, text }) => {
      const dev = this._deviceFor(from, fp);
      this._touch(dev);
      const rec = this._record({
        incoming: true, kind: 'text', device: dev ? dev.name : from, name: 'Message',
        size: text.length, text, state: 'done', progress: 1,
      });
      this.emit('notify', { title: `Message from ${dev ? dev.name : from}`, body: text.slice(0, 140), kind: 'message', device: dev ? dev.name : from, text, transferId: rec.id });
      this._changed();
    });

    t.on('clipboard', ({ fp, text }) => {
      const dev = this._deviceByFp(fp);
      // Only the device whose key sync was approved for may write to our clipboard.
      if (!dev || this._clipboardState(dev) !== 'on' || this._peerOf(dev.name).fp !== fp) return;
      this._touch(dev);
      if (this.settings.get('clipboardPaused')) return;
      if (!text || sameText(text, this.lastClipboard)) return;
      this.lastClipboard = text;
      this._writeClipboard(text);
      this._logClip({ dir: 'in', device: dev.name, text });
      // Act as a hub: what the phone copied also reaches the tablet synced with this PC.
      this._broadcastClipboard(text, dev.name);
      this._changed();
    });

    t.on('clipboard-request', ({ from, fp }) => {
      const dev = this._deviceByFp(fp);
      if (!dev) return;
      this.pendingRequests.set(dev.name, { from, fp });
      this.emit('notify', { title: 'Clipboard sync request', body: `${dev.name} wants to sync clipboards` });
      this._changed();
    });

    t.on('clipboard-response', ({ fp, text }) => {
      const dev = this._deviceByFp(fp);
      // Ignore answers to requests we never sent: otherwise anyone could switch sync on.
      if (!dev || !this.pendingOut.has(dev.name)) return;
      clearTimeout(this.pendingOut.get(dev.name));
      this.pendingOut.delete(dev.name);
      const approved = text === 'true';
      if (approved) this._setClipboardPeer(dev.name, { fp });
      else this._changed();
      this.emit('notify', {
        title: 'Clipboard sync',
        body: approved ? `${dev.name} accepted clipboard sync` : `${dev.name} declined clipboard sync`,
      });
    });

    t.on('pair-request', ({ from, fp, text }) => {
      const dev = this._deviceByFp(fp);
      const name = (dev && dev.name) || String(text || '').trim().slice(0, 40) || from;
      if (this._paired()[fp]) { // they lost the pairing but we still trust this key: just confirm
        this._replyPair(fp, from, true);
        return;
      }
      this.pairIn.set(fp, { name, from, code: pairingCode(this.fingerprint, fp) });
      this.emit('notify', { title: 'Pairing request', body: `${name} wants to pair · code ${this.pairIn.get(fp).code}`, kind: 'pair', device: name, code: this.pairIn.get(fp).code });
      this._changed();
    });

    t.on('pair-response', ({ fp, text }) => {
      const out = this.pairOut.get(fp);
      if (!out) return;
      clearTimeout(out.timer);
      this.pairOut.delete(fp);
      const approved = text === 'true';
      if (approved) { this._setPaired(fp, { name: out.name, pairedAt: Date.now() }); this._pushAvatar(this._deviceByFp(fp)); }
      this.emit('notify', { title: 'Pairing', body: approved ? `Paired with ${out.name}` : `${out.name} declined pairing`, device: out.name });
      this._changed();
    });

    t.on('avatar', ({ fp, hash, data }) => {
      const dev = this._deviceByFp(fp);
      if (!dev || !this._isPaired(dev)) return;
      if (photoId(data) !== hash || !this.avatars.put(hash, data)) return; // not what it claims, or not an image
      dev.avatarHash = hash;
      this._changed();
    });

    t.on('unpair', ({ fp }) => {
      const dev = this._deviceByFp(fp);
      this._setPaired(fp, null);
      if (dev) this._setClipboardPeer(dev.name, null);
      this._changed();
    });
  }

  /**
   * Policy for incoming messages. Every connection is TLS with a client certificate; anything
   * but a pairing request must come from a key the user paired with.
   */
  async _acceptIncoming({ fp, kind }) {
    if (!fp) return { ok: false, reason: 'the sender has no security key' };
    if (kind === 'pair-request') return { ok: true };
    if (kind === 'pair-response') return this.pairOut.has(fp) ? { ok: true } : { ok: false, reason: 'unexpected' };
    if (!this._paired()[fp]) return { ok: false, reason: 'not a paired device. Pair with it first' };
    return { ok: true };
  }

  // ---- pairing -------------------------------------------------------------
  /** fingerprint -> { name, pairedAt } */
  _paired() { return this.settings.get('pairedDevices') || {}; }

  _isPaired(d) { return !!(d && d.fingerprint && this._paired()[d.fingerprint]); }

  _setPaired(fp, value) {
    const all = { ...this._paired() };
    if (value) all[fp] = value; else delete all[fp];
    this.settings.set({ pairedDevices: all });
    this._changed();
  }

  /**
   * Asks `name` to pair. Resolves with the 6-digit code to compare with the one the other
   * device shows; pairing completes when they accept.
   */
  async pair(name) {
    const d = this.known.get(name);
    if (!d || !d.online) return { ok: false, error: `${name} is not nearby` };
    if (!d.fingerprint) return { ok: false, error: `${name} needs the latest version of OnSpot` };
    if (d.conflict) return { ok: false, error: `More than one device is called "${name}". Rename one of them first.` };
    const code = pairingCode(this.fingerprint, d.fingerprint);
    if (this._isPaired(d)) return { ok: true, code, paired: true };
    const fp = d.fingerprint;
    const prev = this.pairOut.get(fp);
    if (prev) clearTimeout(prev.timer);
    this.pairOut.set(fp, { name, timer: setTimeout(() => { this.pairOut.delete(fp); this._changed(); }, PAIR_TIMEOUT) });
    this._changed();
    try {
      await this.transfer.sendText(d.host, d.port, String(this.settings.get('deviceName') || ''), TransferType.PAIR_REQUEST, fp);
      return { ok: true, code };
    } catch (e) {
      this.cancelPair(name);
      return { ok: false, error: e.message };
    }
  }

  cancelPair(name) {
    const d = this.known.get(name);
    const out = d && d.fingerprint && this.pairOut.get(d.fingerprint);
    if (!out) return;
    clearTimeout(out.timer);
    this.pairOut.delete(d.fingerprint);
    this._changed();
  }

  /** The user accepted or declined a pairing request (identified by the requester's key). */
  async respondPair(fp, approved) {
    const req = this.pairIn.get(fp);
    this.pairIn.delete(fp);
    this._changed();
    if (!req) return;
    if (approved) this._setPaired(fp, { name: req.name, pairedAt: Date.now() });
    await this._replyPair(fp, req.from, !!approved);
    if (approved) this._pushAvatar(this._deviceByFp(fp));
  }

  async _replyPair(fp, from, approved) {
    const d = this._deviceByFp(fp);
    if (!d || !d.port) return; // can't reach them; they will time out
    await this.transfer.sendText(d.online ? d.host : from, d.port, String(approved), TransferType.PAIR_RESPONSE, fp).catch(() => {});
  }

  /** Forgets a paired device (and tells it, if it is around). */
  async unpair(name) {
    const d = this.known.get(name);
    if (!d || !d.fingerprint) return;
    const fp = d.fingerprint;
    const wasPaired = this._isPaired(d);
    this._setPaired(fp, null);
    this._setClipboardPeer(name, null);
    if (wasPaired && d.online) {
      await this.transfer.sendText(d.host, d.port, 'unpair', TransferType.UNPAIR, fp).catch(() => {});
    }
  }

  // ---- profile photo -------------------------------------------------------
  /** This PC's photo id, or null when it uses a preset picture. */
  _myPhoto() {
    const h = this.settings.get('customAvatar');
    return isAvatarHash(h) && this.avatars.has(h) ? h : null;
  }

  /** The photo id to show for device `d` (only if we actually hold that photo). */
  _photoOf(d) {
    return d && isAvatarHash(d.avatarHash) && this.avatars.has(d.avatarHash) ? d.avatarHash : null;
  }

  /**
   * Uses the photo `id` (already in the store) as this PC's picture, or a preset when null.
   * Nearby devices see the change on their next scan; paired OnSpot PCs get the photo itself.
   */
  async setPhoto(id) {
    if (id && (!isAvatarHash(id) || !this.avatars.has(id))) throw new Error('Unknown photo');
    this.settings.set({ customAvatar: id || null });
    this.avatarSent.clear();
    await this.restartDiscovery();
    for (const d of this.known.values()) this._pushAvatar(d);
  }

  /**
   * Sends our photo to a paired device whose app can show it (it announces "ah"), once per
   * session. Phones on the current app don't announce it and keep seeing the preset picture.
   */
  _pushAvatar(d) {
    const id = this._myPhoto();
    if (!id || !d || !d.online || d.avatarHash === undefined || !this._isPaired(d) || !this.transfer.sendAvatar) return;
    if (this.avatarSent.get(d.fingerprint) === id) return;
    const data = this.avatars.get(id);
    if (!data) return;
    this.avatarSent.set(d.fingerprint, id);
    this.transfer.sendAvatar(d.host, d.port, id, data, d.fingerprint)
      .catch(() => { if (this.avatarSent.get(d.fingerprint) === id) this.avatarSent.delete(d.fingerprint); });
  }

  // ---- clipboard sync ----------------------------------------------------
  _readClipboard() {
    try { return this.clipboard.readText() || ''; } catch { return ''; }
  }

  /** Password managers mark secrets so clipboard tools leave them alone; we respect that. */
  _clipboardIsSensitive() {
    if (this.settings.get('clipboardSkipSensitive') === false) return false;
    try { return !!(this.clipboard.isSensitive && this.clipboard.isSensitive()); } catch { return false; }
  }

  /**
   * Writes to the system clipboard and checks it stuck. On Windows another app can hold the
   * clipboard open for a moment; a silent failed write would later echo our old text back to
   * the phone, so retry a few times.
   */
  _writeClipboard(text) {
    const attempt = (n) => {
      try { this.clipboard.writeText(text); } catch { /* locked: retried below */ }
      if (sameText(this._readClipboard(), text)) return;
      if (n < 4 && sameText(this.lastClipboard, text)) setTimeout(() => attempt(n + 1), 60 * (n + 1));
    };
    attempt(0);
  }

  /** Cheap signature of the clipboard image (null if none), so a new screenshot is noticed. */
  _imageSignature() {
    try { return (this.clipboard.imageSignature && this.clipboard.imageSignature()) || null; } catch { return null; }
  }

  _logClip({ dir, device, text, kind = 'text', name, ms }) {
    const entry = {
      id: `c${this.seq++}`, ts: Date.now(), dir, device, kind,
      text: kind === 'text' ? text : undefined, name, chars: text ? text.length : 0,
    };
    this.clipHistory.push(entry);
    if (this.clipHistory.length > CLIPBOARD_HISTORY) this.clipHistory.shift();
    this.clipStats = { lastAt: entry.ts, lastDir: dir, lastDevice: device, lastMs: ms == null ? null : ms };
    this._changed();
    return entry;
  }

  _clipboardSnapshot() {
    const synced = [...this.known.values()].filter((d) => this._clipboardState(d) === 'on');
    return {
      paused: !!this.settings.get('clipboardPaused'),
      images: !!this.settings.get('clipboardImages'),
      skipSensitive: this.settings.get('clipboardSkipSensitive') !== false,
      synced: synced.map((d) => ({ name: d.name, online: !!d.online })),
      stats: this.clipStats,
      // Previews only: a full 64 KB clip × 50 would make every UI update heavy.
      history: this.clipHistory.map((c) => ({
        ...c, text: c.text && c.text.length > CLIPBOARD_PREVIEW ? `${c.text.slice(0, CLIPBOARD_PREVIEW)}…` : c.text,
      })),
    };
  }

  /** Full text of a clipboard history entry (the snapshot only carries a preview). */
  clipboardEntry(id) { return this.clipHistory.find((c) => c.id === id) || null; }

  /** Puts a history entry back on this PC's clipboard (and so on every synced device). */
  recopyClipboard(id) {
    const c = this.clipboardEntry(id);
    if (!c || c.kind !== 'text' || !c.text) return false;
    try { this.clipboard.writeText(c.text); } catch { return false; }
    return true; // the poll notices the change and syncs it like any other copy
  }

  clearClipboardHistory() { this.clipHistory = []; this._changed(); }

  setClipboardOptions(patch) {
    const allowed = {};
    for (const k of ['clipboardPaused', 'clipboardImages', 'clipboardSkipSensitive']) if (typeof patch[k] === 'boolean') allowed[k] = patch[k];
    if (!Object.keys(allowed).length) return;
    this.settings.set(allowed);
    // Resuming must not push whatever was copied while paused: start from the current content.
    if (allowed.clipboardPaused === false) { this.lastClipboard = this._readClipboard(); this.lastImageSig = this._imageSignature(); }
    this._scheduleClipboard(0);
    this._changed();
  }

  /** Devices clipboard changes go to right now. */
  _clipboardTargets(except) {
    return [...this.known.values()].filter((d) => d.online && d.name !== except && this._clipboardState(d) === 'on');
  }

  /** Polls fast only while someone is synced; slow when idle or the clipboard is huge. */
  _scheduleClipboard(ms) {
    if (this.stopped) return;
    clearTimeout(this.clipTimer);
    this.clipTimer = setTimeout(() => {
      this.clipTimer = null;
      let next = CLIPBOARD_IDLE_MS;
      try { next = this._pollClipboard(); } catch (e) { console.error('clipboard poll failed', e && e.message); }
      this._scheduleClipboard(next);
    }, ms);
    if (this.clipTimer.unref) this.clipTimer.unref();
  }

  /** Keeps a pre-connected socket to every online synced device, so a copy goes out instantly. */
  _warmClipboardPeers() {
    if (!this.transfer.keepWarm || this.settings.get('clipboardPaused')) return;
    for (const d of this._clipboardTargets()) {
      const peer = this._peerOf(d.name);
      if (peer) this.transfer.keepWarm(d.host, d.port, peer.fp).catch(() => {});
    }
  }

  /**
   * Sends `text` to every synced device except `except`. Per device only one send is in flight;
   * a newer copy made meanwhile replaces any waiting one (latest wins), so a burst of copies can
   * never arrive out of order and leave an old value on the phone.
   */
  _broadcastClipboard(text, except) {
    for (const d of this._clipboardTargets(except)) {
      const slot = this.clipOut.get(d.name) || { busy: false, next: null };
      this.clipOut.set(d.name, slot);
      slot.next = text;
      if (!slot.busy) this._drainClipboard(d.name, slot);
    }
  }

  async _drainClipboard(name, slot) {
    slot.busy = true;
    try {
      while (slot.next != null) {
        const text = slot.next;
        slot.next = null;
        for (let i = 0; ; i++) {
          const d = this.known.get(name);
          const peer = d && this._peerOf(name);
          if (!d || !d.online || !peer || this._clipboardState(d) !== 'on') return;
          const t0 = Date.now();
          try {
            await this.transfer.sendText(d.host, d.port, text, TransferType.CLIPBOARD, peer.fp);
            this.clipStats = { ...this.clipStats, lastMs: Date.now() - t0 };
            this._touch(d);
            if (this.transfer.keepWarm) this.transfer.keepWarm(d.host, d.port, peer.fp).catch(() => {});
            break;
          } catch {
            // Give up on this value if a newer one is waiting or the retries are used up.
            if (slot.next != null || i >= CLIPBOARD_RETRY_MS.length) break;
            await delay(CLIPBOARD_RETRY_MS[i]);
          }
        }
      }
    } finally {
      slot.busy = false;
    }
  }

  /** The saved approval for `name`: { fp } (the key sync was approved with), or null. */
  _peerOf(name) {
    const p = (this.settings.get('clipboardPeers') || {})[name];
    // Approvals from the unencrypted version (true / { host }) carry no key: they no longer count.
    return p && isFingerprint(p.fp) ? p : null;
  }

  _setClipboardPeer(name, value) {
    const peers = { ...(this.settings.get('clipboardPeers') || {}) };
    if (!value && peers[name] && peers[name].fp && this.transfer.dropWarm) this.transfer.dropWarm(peers[name].fp);
    if (value) peers[name] = value; else delete peers[name];
    this.settings.set({ clipboardPeers: peers });
    if (value) { this._scheduleClipboard(0); this._warmClipboardPeers(); } // switch to fast polling now
    this._changed();
  }

  /**
   * 'off' | 'pending' (waiting for their approval) | 'on' |
   * 'conflict' (several devices use this name: paused)
   * Sync is tied to the paired key it was approved with: a different key (another device using
   * the name, or a reinstall) or unpairing turns it off.
   */
  _clipboardState(d) {
    if (this.pendingOut.has(d.name)) return 'pending';
    const peer = this._peerOf(d.name);
    if (!peer || !this._paired()[peer.fp]) return 'off';
    if (d.fingerprint && d.fingerprint !== peer.fp) return 'off';
    if (d.online && d.conflict) return 'conflict';
    return 'on';
  }

  /** One clipboard check; returns how long to wait before the next one. */
  _pollClipboard() {
    const targets = this._clipboardTargets();
    const paused = !!this.settings.get('clipboardPaused');
    const text = this._readClipboard();
    const big = text.length > CLIPBOARD_BIG_CHARS;
    if (text && !sameText(text, this.lastClipboard)) {
      this.lastClipboard = text;
      if (!paused && targets.length) this._onLocalCopy(text);
    }
    if (!paused && targets.length && this.settings.get('clipboardImages')) this._pollImage(targets);
    if (paused || !targets.length) return CLIPBOARD_IDLE_MS;
    return big ? CLIPBOARD_BIG_MS : CLIPBOARD_FAST_MS;
  }

  _onLocalCopy(text) {
    if (this._clipboardIsSensitive()) {
      this._logClip({ dir: 'skip', device: null, text: '', kind: 'sensitive' });
      return;
    }
    if (utfByteLength(text) > MAX_UTF_BYTES) {
      // Too big for a clipboard message (64 KB protocol limit): deliver it as a text file.
      const names = this._clipboardTargets().map((d) => d.name);
      this._sendClipboardFile(Buffer.from(text, 'utf8'), 'txt', names);
      this._logClip({ dir: 'out', device: names.join(', '), text: '', kind: 'file', name: `${Math.round(text.length / 1024)} KB of text, sent as a file` });
      return;
    }
    this._logClip({ dir: 'out', device: this._clipboardTargets().map((d) => d.name).join(', '), text });
    this._broadcastClipboard(text);
  }

  /** A new image on the clipboard (e.g. Win+Shift+S) goes to synced devices as a PNG file. */
  _pollImage(targets) {
    const now = Date.now();
    if (now - (this.lastImageCheck || 0) < CLIPBOARD_IMAGE_MS) return;
    this.lastImageCheck = now;
    const sig = this._imageSignature();
    if (!sig || sig === this.lastImageSig) { this.lastImageSig = sig || this.lastImageSig; return; }
    this.lastImageSig = sig;
    if (this._clipboardIsSensitive()) return;
    let png = null;
    try { png = this.clipboard.readImagePng && this.clipboard.readImagePng(); } catch { png = null; }
    if (!png || !png.length || png.length > MAX_CLIPBOARD_IMAGE) return;
    const names = targets.map((d) => d.name);
    this._sendClipboardFile(png, 'png', names);
    this._logClip({ dir: 'out', device: names.join(', '), kind: 'image', name: `Image · ${Math.round(png.length / 1024)} KB` });
  }

  /** Writes clipboard content to a temp file and sends it like a dropped file. */
  _sendClipboardFile(buf, ext, names) {
    const fs = require('fs');
    const os = require('os');
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..*$/, '');
    const dir = path.join(os.tmpdir(), 'OnSpot clipboard');
    const file = path.join(dir, `Clipboard ${stamp}.${ext}`);
    fs.promises.mkdir(dir, { recursive: true })
      .then(() => fs.promises.writeFile(file, buf))
      .then(() => Promise.all(names.map((n) => this.sendFiles(n, [file]).catch(() => {}))))
      .catch((e) => console.error('clipboard file send failed', e && e.message));
  }

  /** Turning sync on only sends a request; it becomes active once they approve. */
  async setClipboardSync(name, on) {
    const d = this.known.get(name);
    if (!d) return { ok: false, error: `${name} is not nearby` };
    clearTimeout(this.pendingOut.get(name));
    this.pendingOut.delete(name);
    if (!on) { this._setClipboardPeer(name, null); return { ok: true }; }
    if (!d.online) return { ok: false, error: `${name} is not nearby` };
    if (!this._isPaired(d)) return { ok: false, error: `Pair with ${name} first` };
    if (d.conflict) return { ok: false, error: `More than one device is called "${name}". Rename one of them first.` };
    this.pendingOut.set(name, setTimeout(() => { this.pendingOut.delete(name); this._changed(); }, CLIPBOARD_REQUEST_TIMEOUT));
    this._changed();
    try {
      await this.transfer.sendText(d.host, d.port, 'request', TransferType.CLIPBOARD_REQUEST, d.fingerprint);
      return { ok: true };
    } catch (e) {
      clearTimeout(this.pendingOut.get(name));
      this.pendingOut.delete(name);
      this._changed();
      return { ok: false, error: e.message };
    }
  }

  async respondClipboardRequest(name, approved) {
    const req = this.pendingRequests.get(name);
    this.pendingRequests.delete(name);
    const d = this.known.get(name);
    this._changed();
    if (!req || !d) return;
    if (approved) this._setClipboardPeer(name, { fp: req.fp });
    await this.transfer.sendText(d.online ? d.host : req.from, d.port, String(!!approved), TransferType.CLIPBOARD_RESPONSE, req.fp)
      .catch(() => {});
  }

  // ---- sending -----------------------------------------------------------
  /** The device, if it is nearby and paired (everything else is refused before connecting). */
  _online(name) {
    const d = this.known.get(name);
    if (!d || !d.online) throw new Error(`${name} is not nearby`);
    if (!d.fingerprint) throw new Error(`${name} needs the latest version of OnSpot`);
    if (!this._isPaired(d)) throw new Error(`Pair with ${name} first`);
    return d;
  }

  /**
   * A paired device we can try to reach. It need not be "online" right now: the connection is
   * pinned to its key, so trying its last known address is safe, and a discovery blip (an mDNS
   * goodbye, a missed scan) must not fail the rest of a batch.
   */
  _target(name) {
    const d = this.known.get(name);
    if (!d) throw new Error(`${name} is not nearby`);
    if (!d.fingerprint) throw new Error(`${name} needs the latest version of OnSpot`);
    if (!this._isPaired(d)) throw new Error(`Pair with ${name} first`);
    if (!d.host || !d.port) throw new Error(`${name} is not nearby`);
    return d;
  }

  /** Throws (with a message for the user) if files can't be sent to `name` right now. */
  checkCanSend(name) { this._online(name); }

  async sendText(name, text) {
    const d = this._online(name);
    if (utfByteLength(text) > MAX_UTF_BYTES) {
      // Too long for a message (64 KB protocol limit): send it as a text file instead.
      const fs = require('fs');
      const os = require('os');
      const dir = path.join(os.tmpdir(), 'OnSpot text');
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, `Message ${new Date().toISOString().replace(/[:T]/g, '-').replace(/\..*$/, '')}.txt`);
      await fs.promises.writeFile(file, text, 'utf8');
      await this.sendFiles(name, [file]);
      return;
    }
    const rec = this._record({
      incoming: false, kind: 'text', device: name, name: 'Message', size: text.length,
      text, state: 'done', progress: 1,
    });
    try {
      await this.transfer.sendText(d.host, d.port, text, TransferType.TEXT, d.fingerprint);
      this._touch(d);
    } catch (e) {
      this._update(rec.id, { state: 'failed', error: e.message });
      throw e;
    }
    this._changed();
  }

  /** Runs sends to one device one after another, so two batches never compete for the link. */
  _enqueue(name, job) {
    const prev = this.queues.get(name) || Promise.resolve();
    const next = prev.catch(() => {}).then(job);
    this.queues.set(name, next);
    const cleanup = () => { if (this.queues.get(name) === next) this.queues.delete(name); };
    next.then(cleanup, cleanup);
    return next;
  }

  /** Attempts that fail (e.g. a contended connection timing out) get retried a couple of
   * times with a short backoff before actually being marked failed — most timeouts under a
   * batch send are transient contention, not a dead peer. Returns 'done' | 'failed' | 'cancelled'. */
  async _sendOneFile(name, rec) {
    const ac = new AbortController();
    this.aborters.set(rec.id, ac);
    const cancelled = () => { this._update(rec.id, { state: 'cancelled', retrying: undefined, error: undefined }); return 'cancelled'; };
    const maxAttempts = this.maxAttempts || MAX_ATTEMPTS;
    const base = this.retryBaseMs == null ? RETRY_BASE_MS : this.retryBaseMs;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (ac.signal.aborted) return cancelled();
        let d;
        try { d = this._target(name); } catch (err) {
          this._update(rec.id, { state: 'failed', error: err.message, retrying: undefined });
          return 'failed';
        }
        this._update(rec.id, { state: 'transferring', progress: 0, bytes: 0, startedAt: Date.now(), error: undefined });
        try {
          const size = await this.transfer.sendFile(d.host, d.port, rec.path, (done) => {
            this._progress(rec.id, { progress: rec.size ? done / rec.size : 0, bytes: done });
          }, ac.signal, d.fingerprint);
          this._update(rec.id, { size, progress: 1, state: 'done', bytes: size, doneAt: Date.now(), retrying: undefined });
          this._touch(d);
          return 'done';
        } catch (e) {
          if (ac.signal.aborted || (e && e.code === 'CANCELLED')) return cancelled();
          if (attempt < maxAttempts && !isPermanent(e) && e.code !== 'KEY_MISMATCH') {
            this._update(rec.id, { progress: 0, bytes: 0, retrying: attempt });
            // Wait longer each time, but cut the wait short if the device reappears / is cancelled.
            await this._waitForRetry(name, base * 2 ** (attempt - 1), ac.signal);
          } else {
            this._update(rec.id, { state: 'failed', error: e.message, retrying: undefined, unreachable: isUnreachable(e) || undefined });
            return isUnreachable(e) ? 'unreachable' : 'failed';
          }
        }
      }
      return 'failed';
    } finally {
      this.aborters.delete(rec.id);
    }
  }

  /** Sleeps `ms`, waking early when the device is (re)announced or the send is cancelled. */
  _waitForRetry(name, ms, signal) {
    return new Promise((resolve) => {
      let t = null;
      const done = () => {
        clearTimeout(t);
        this.discovery.removeListener('up', onUp);
        if (signal) signal.removeEventListener('abort', done);
        resolve();
      };
      const onUp = (d) => { if (d && d.name === name) setTimeout(done, 150); };
      t = setTimeout(done, ms);
      this.discovery.on('up', onUp);
      if (signal) signal.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Sends records in order. Small files go up to PARALLEL_SMALL at a time (per-file handshakes,
   * not bandwidth, limit them); a big file waits for the link to be free and runs alone.
   * If a file fails because the device itself is gone, the rest are failed at once (they can be
   * retried together) instead of each waiting through its own retries.
   */
  async _runSends(name, recs, label) {
    const active = new Set();
    let failed = 0;
    let unreachable = null;
    let started = 0;
    const runOne = (rec) => {
      const p = this._sendOneFile(name, rec).then((r) => {
        if (r === 'failed') failed++;
        if (r === 'unreachable') { failed++; unreachable = unreachable || rec.error || `${name} is unreachable`; }
      }).finally(() => active.delete(p));
      active.add(p);
    };
    for (const rec of recs) {
      if (rec.state === 'cancelled') continue;
      const big = (rec.size || 0) > SMALL_FILE;
      const limit = big ? 1 : (this.parallelSmall || PARALLEL_SMALL);
      while (active.size >= limit) await Promise.race(active);
      if (unreachable) break;
      if (rec.state === 'cancelled') continue;
      started++;
      if (label) this._setBatchStatus(`Sending ${started}/${recs.length} to ${name}`);
      runOne(rec);
      if (big) await Promise.race(active).catch(() => {}); // nothing else starts beside a big file
    }
    await Promise.all(active);
    if (unreachable) {
      for (const rec of recs) {
        if (rec.state === 'queued') { this._update(rec.id, { state: 'failed', error: unreachable, unreachable: true }); failed++; }
      }
    }
    return { failed };
  }

  /** Sends files and/or folders (folders are sent file by file). Resolves when all are done. */
  async sendFiles(name, filePaths) {
    this._online(name);
    // Take our place in the queue now, so batches go out in the order they were dropped
    // even when a big folder takes longer to list than a later single file.
    let recs = [];
    const limit = this.maxFiles || MAX_EXPANDED_FILES;
    const ready = expandPaths(filePaths, limit + 1).then((files) => {
      if (files.length > limit) {
        files = files.slice(0, limit);
        this.emit('notify', { title: 'Too many files', body: `Only the first ${limit.toLocaleString()} files are being sent. Send the rest separately.` });
      }
      const batchId = files.length > 1 ? `b${this.seq++}` : undefined;
      recs = files.map((f) => this._record({
        incoming: false, kind: 'file', device: name, name: path.basename(f.path), size: f.size, path: f.path,
        batchId, state: 'queued',
      }));
      this._changed();
    });

    await this._enqueue(name, async () => {
      await ready;
      const { failed } = await this._runSends(name, recs, true);
      this._setBatchStatus(null);
      if (recs.length > 1) {
        const sent = recs.filter((r) => r.state === 'done').length;
        this.emit('notify', {
          title: sent === recs.length ? `${recs.length} files sent` : `Sent ${sent} of ${recs.length} files`,
          body: failed ? `${failed} failed to send to ${name} — open OnSpot to retry` : `Sent to ${name}`,
          kind: 'sent', device: name, ok: !failed,
        });
      }
    });
  }

  /** Re-sends every failed or cancelled file of a batch, together (from "Retry failed"). */
  async retryBatch(batchId) {
    const recs = this.transfers.filter((t) => t.batchId === batchId && !t.incoming && t.kind === 'file'
      && (t.state === 'failed' || t.state === 'cancelled'));
    if (!recs.length) return;
    const name = recs[0].device;
    for (const r of recs) this._update(r.id, { state: 'queued', progress: 0, bytes: 0, error: undefined, unreachable: undefined });
    await this._enqueue(name, async () => {
      await this._runSends(name, recs, true);
      this._setBatchStatus(null);
    });
  }

  /**
   * Files a device sends back-to-back (each on its own connection) are grouped into one batch,
   * so 200 photos from the phone show as one entry instead of 200.
   */
  _incomingBatchFor(device, id) {
    const now = Date.now();
    const cur = this.incomingBatch.get(device);
    const anyActive = this.transfers.some((t) => t.incoming && t.device === device && t.state === 'transferring');
    if (cur && (now - cur.at < INCOMING_BATCH_GAP || anyActive)) {
      if (!cur.batchId) {
        cur.batchId = `b${this.seq++}`;
        const first = this.getTransfer(cur.firstId);
        if (first) first.batchId = cur.batchId;
      }
      cur.at = now;
      return cur.batchId;
    }
    this.incomingBatch.set(device, { batchId: undefined, firstId: id, at: now });
    return undefined;
  }

  /** One notification per burst of received files, not one per file. */
  _notifyReceived(device, name, id) {
    const r = this.recvNotify.get(device) || { files: [], ids: [], lastId: null, timer: null };
    r.files.push(name);
    r.ids.push(id);
    r.lastId = id;
    clearTimeout(r.timer);
    r.timer = setTimeout(() => {
      this.recvNotify.delete(device);
      const n = r.files.length;
      const extra = { kind: 'files', device, ids: r.ids, transferId: r.lastId };
      this.emit('notify', n === 1
        ? { title: `Received from ${device}`, body: r.files[0], ...extra }
        : { title: `Received ${n} files from ${device}`, body: r.files.slice(-3).join(', ') + (n > 3 ? ` and ${n - 3} more` : ''), ...extra });
    }, this.receiveNotifyMs == null ? RECEIVE_NOTIFY_MS : this.receiveNotifyMs);
    if (r.timer.unref) r.timer.unref();
    this.recvNotify.set(device, r);
  }

  /** Short text for the tray tooltip while a batch is active; null when idle. */
  _setBatchStatus(text) {
    this.emit('batch-status', text);
  }

  /** Re-sends a single failed or cancelled transfer (from the UI's "Retry" button). */
  async retryTransfer(id) {
    const rec = this.getTransfer(id);
    if (!rec || rec.incoming || rec.kind !== 'file' || (rec.state !== 'failed' && rec.state !== 'cancelled')) return;
    this._update(id, { state: 'queued', progress: 0, bytes: 0, error: undefined, unreachable: undefined });
    await this._enqueue(rec.device, () => this._sendOneFile(rec.device, rec));
  }

  /** Stops a queued or running transfer, in either direction. */
  cancelTransfer(id) {
    const rec = this.getTransfer(id);
    if (!rec) return;
    if (rec.state === 'queued') { this._update(id, { state: 'cancelled' }); return; }
    if (rec.state !== 'transferring') return;
    if (rec.incoming) { if (this.transfer.cancel) this.transfer.cancel(id); } else {
      const ac = this.aborters.get(id);
      if (ac) ac.abort();
    }
  }

  clearHistory() {
    this.transfers = this.transfers.filter((t) => t.state === 'transferring' || t.state === 'queued');
    this._reindex();
    this._changed();
  }
}

/** Photo id: first 16 hex chars of the SHA-256 of the image bytes. */
function photoId(buf) {
  return require('crypto').createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

/** Photo store kept in memory (tests, or when no disk store is given). */
function memoryAvatarStore() {
  const m = new Map();
  return {
    has: (id) => m.has(id),
    get: (id) => m.get(id) || null,
    put: (id, buf) => { if (!isAvatarHash(id) || !buf || !buf.length || buf.length > MAX_AVATAR_BYTES) return false; m.set(id, Buffer.from(buf)); return true; },
  };
}

module.exports = { Engine, photoId, memoryAvatarStore };
