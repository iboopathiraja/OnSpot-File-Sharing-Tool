'use strict';
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const P = require('./protocol');
const { sanitizeFileName, reserveUniquePath, ensureFreeSpace } = require('./files');
const { createIdentity, fingerprintOf } = require('./identity');

// 15s rather than 8s: sending several files back-to-back to the same peer can leave a
// later connection attempt queued behind earlier ones for a few seconds under real
// Wi-Fi conditions, and 8s was tripping "connection timed out" failures that were really
// just contention, not a dead peer.
const CONNECT_TIMEOUT = 15000;
// A connection with no traffic in either direction for this long is considered dead, so a
// sender that vanishes mid-file can't hold a socket and a half-written file open forever.
const IDLE_TIMEOUT = 30000;
const PROGRESS_INTERVAL = 100;
const HANDSHAKE_TIMEOUT = 15000;
// A "warm" connection is opened (and its key checked) ahead of time so the next message to that
// device skips the TCP + TLS handshake. Receivers drop a silent connection after 30 s, so a warm
// one is only used while it is clearly younger than that, and replaced before it gets there.
const WARM_MAX_AGE = 20000;

/** Fingerprint of the certificate the other end presented, or null. */
function peerFingerprint(socket) {
  try {
    const c = socket.getPeerCertificate(true);
    return c && c.raw ? fingerprintOf(c.raw) : null;
  } catch { return null; }
}

function keyChangedError() {
  const e = new Error('This device’s security key has changed. Pair with it again.');
  e.code = 'KEY_MISMATCH';
  return e;
}

function cleanAddress(addr) {
  return String(addr || '').replace(/^::ffff:/i, '').replace(/%.*$/, '');
}

function cancelledError() {
  const e = new Error('Cancelled');
  e.code = 'CANCELLED';
  return e;
}

/**
 * Receives and sends OnSpot messages over TLS (both sides present a certificate).
 * `accept({from, fp, kind, name?, size?})` decides whether an incoming message is allowed;
 * `fp` is the sender's certificate fingerprint. It returns {ok: true} or {ok: false, reason}.
 * Events (all carry `from` and `fp`): file-start, file-progress, file-done, file-error, text,
 *   clipboard, clipboard-request, clipboard-response, pair-request, pair-response, unpair,
 *   rejected, receive-error
 */
class TransferService extends EventEmitter {
  constructor({ getReceiveDir, accept, idleTimeout = IDLE_TIMEOUT, identity }) {
    super();
    this.identity = identity || createIdentity();
    this.fingerprint = this.identity.fingerprint;
    this.idleTimeout = idleTimeout;
    this.getReceiveDir = getReceiveDir;
    this.accept = accept || (async () => ({ ok: true }));
    this.server = null;
    this.port = -1;
    this.nextId = 1;
    this.runId = Date.now().toString(36); // keeps ids unique across app restarts (history)
    this.sockets = new Set();
    this.incoming = new Map(); // transfer id -> socket
    this.warmPool = new Map(); // fingerprint -> { socket, host, port, at }
    this.warming = new Map(); // fingerprint -> promise of a warm socket being opened
  }

  start(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = tls.createServer({
        key: this.identity.key, cert: this.identity.cert,
        requestCert: true, rejectUnauthorized: false, // self-signed: checked by fingerprint instead
        minVersion: 'TLSv1.2', handshakeTimeout: HANDSHAKE_TIMEOUT,
      }, (s) => this._handle(s));
      // Old unencrypted versions and port scanners fail the handshake: nothing to do.
      this.server.on('tlsClientError', () => {});
      this.server.once('error', reject);
      this.server.listen(port, () => {
        this.port = this.server.address().port;
        this.server.removeListener('error', reject);
        this.server.on('error', (e) => this.emit('server-error', e));
        resolve(this.port);
      });
    });
  }

  stop() {
    try { if (this.server) this.server.close(); } catch { /* ignore */ }
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.warmPool.clear();
  }

  /**
   * Keeps one pre-connected, key-checked socket ready for `fp` so the next send skips the
   * handshake. Cheap to call often (e.g. on a timer): it only connects when no fresh warm socket
   * exists. Resolves true when one is ready.
   */
  async keepWarm(host, port, fp) {
    if (!fp || !host || !port) return false;
    const w = this.warmPool.get(fp);
    if (w && this._fresh(w, host, port, WARM_MAX_AGE - 5000)) return true;
    if (this.warming.has(fp)) return this.warming.get(fp);
    const job = this._connect(host, port, fp, { fresh: true }).then((socket) => {
      const old = this.warmPool.get(fp);
      if (old && old.socket !== socket) old.socket.destroy();
      const entry = { socket, host: cleanAddress(host), port, at: Date.now() };
      this.warmPool.set(fp, entry);
      socket.once('close', () => { if (this.warmPool.get(fp) === entry) this.warmPool.delete(fp); });
      // Retire it ourselves before the receiver's idle timeout can race a send.
      setTimeout(() => { if (this.warmPool.get(fp) === entry) { this.warmPool.delete(fp); socket.destroy(); } }, WARM_MAX_AGE).unref();
      return true;
    }, () => false).finally(() => this.warming.delete(fp));
    this.warming.set(fp, job);
    return job;
  }

  /** Drops the warm socket for `fp` (sync turned off, device unpaired, ...). */
  dropWarm(fp) {
    const w = this.warmPool.get(fp);
    if (w) { this.warmPool.delete(fp); w.socket.destroy(); }
  }

  _fresh(w, host, port, maxAge = WARM_MAX_AGE) {
    return !!w && !w.socket.destroyed && w.socket.writable && w.host === cleanAddress(host) && w.port === port
      && Date.now() - w.at < maxAge;
  }

  /** Takes the warm socket for `fp` if it is usable for host:port, else null. */
  _takeWarm(host, port, fp) {
    const w = this.warmPool.get(fp);
    if (!w) return null;
    this.warmPool.delete(fp);
    if (this._fresh(w, host, port)) return w.socket;
    w.socket.destroy();
    return null;
  }

  /** Aborts an incoming file transfer. */
  cancel(id) {
    const s = this.incoming.get(id);
    if (s) s.destroy(cancelledError());
  }

  _track(socket) {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => {}); // callers handle errors; this just prevents an uncaught throw
    socket.setTimeout(this.idleTimeout);
    socket.on('timeout', () => socket.destroy(new Error('Connection stalled')));
  }

  async _handle(socket) {
    socket.setNoDelay(true);
    this._track(socket);
    const from = cleanAddress(socket.remoteAddress);
    const fp = peerFingerprint(socket);
    const reader = new P.ByteReader(socket);
    let gotType = false;
    try {
      const type = await reader.readInt();
      gotType = true;
      if (type === P.TransferType.FILE) {
        await this._receiveFile(reader, socket, from, fp);
      } else if (type === P.TransferType.AVATAR) {
        await this._receiveAvatar(reader, from, fp);
      } else if (type >= 1 && type < P.KINDS.length) {
        const text = await reader.readUTF();
        const kind = P.KINDS[type];
        const verdict = await this.accept({ from, fp, kind });
        if (verdict.ok) this.emit(kind, { from, fp, text });
        else this.emit('rejected', { from, fp, kind, reason: verdict.reason });
      }
    } catch (e) {
      // A peer's pre-opened ("warm") connection that was retired unused carries no message:
      // that is normal, not an error worth reporting.
      if (gotType || reader.buffered > 0) this.emit('receive-error', { from, fp, error: e });
    } finally {
      socket.destroy();
    }
  }

  async _receiveAvatar(reader, from, fp) {
    const hash = await reader.readUTF();
    const size = await reader.readLong();
    if (!P.isAvatarHash(hash) || size <= 0 || size > P.MAX_AVATAR_BYTES) throw new Error('Invalid profile photo');
    const verdict = await this.accept({ from, fp, kind: 'avatar' });
    if (!verdict.ok) return; // a photo from an unpaired device is simply not wanted
    const data = await reader.read(size);
    this.emit('avatar', { from, fp, hash, data });
  }

  /** Sends this device's profile photo (JPEG bytes with id `hash`) to the peer holding key `fp`. */
  async sendAvatar(host, port, hash, data, fp) {
    if (!P.isAvatarHash(hash) || !data || data.length > P.MAX_AVATAR_BYTES) throw new Error('Invalid profile photo');
    const s = await this._connect(host, port, fp);
    s.write(Buffer.concat([P.writeInt(P.TransferType.AVATAR), P.writeUTF(hash), P.writeLong(data.length), data]));
    await this._end(s);
  }

  async _receiveFile(reader, socket, from, fp) {
    const rawName = await reader.readUTF();
    const size = await reader.readLong();
    if (size < 0) throw new Error('Invalid file size');
    const name = sanitizeFileName(rawName);
    const verdict = await this.accept({ from, fp, kind: 'file', name, size });
    if (!verdict.ok) { this.emit('rejected', { from, fp, kind: 'file', name, size, reason: verdict.reason }); return; }
    const dir = this.getReceiveDir();
    try {
      await ensureFreeSpace(dir, size);
    } catch (e) {
      this.emit('rejected', { from, fp, kind: 'file', name, size, reason: e.message });
      return;
    }
    const id = `in-${this.runId}-${this.nextId++}`;
    const { fh, filePath } = await reserveUniquePath(dir, name);
    const info = { id, from, fp, name: path.basename(filePath), size, path: filePath };
    this.incoming.set(id, socket);
    this.emit('file-start', info);
    let done = 0;
    let last = 0;
    try {
      while (done < size) {
        const chunk = await reader.readSome(Math.min(1 << 20, size - done));
        await fh.write(chunk);
        done += chunk.length;
        const now = Date.now();
        if (now - last > PROGRESS_INTERVAL) {
          last = now;
          this.emit('file-progress', { ...info, done });
        }
      }
      await fh.close();
      this.emit('file-done', { ...info, done });
    } catch (e) {
      await fh.close().catch(() => {});
      await fs.promises.unlink(filePath).catch(() => {});
      this.emit('file-error', { ...info, error: e });
    } finally {
      this.incoming.delete(id);
    }
  }

  /**
   * Opens a TLS connection and checks that the other end holds the certificate `expectFp`
   * (the fingerprint it announced / we paired with). Nothing is sent before that check.
   */
  _connect(host, port, expectFp, { fresh = false } = {}) {
    if (!fresh && expectFp) {
      const warm = this._takeWarm(host, port, expectFp);
      if (warm) return Promise.resolve(warm);
    }
    return new Promise((resolve, reject) => {
      if (!expectFp) { reject(new Error('This device needs the latest version of OnSpot')); return; }
      const s = tls.connect({
        host: cleanAddress(host), port, key: this.identity.key, cert: this.identity.cert,
        rejectUnauthorized: false, checkServerIdentity: () => undefined, minVersion: 'TLSv1.2',
      });
      const t = setTimeout(() => { s.destroy(); reject(new Error('Connection timed out')); }, CONNECT_TIMEOUT);
      s.once('secureConnect', () => {
        clearTimeout(t);
        if (peerFingerprint(s) !== expectFp) { s.destroy(); reject(keyChangedError()); return; }
        s.setNoDelay(true);
        s.setKeepAlive(true, 10000);
        this._track(s);
        resolve(s);
      });
      s.once('error', (e) => { clearTimeout(t); reject(e); });
    });
  }

  _end(socket) {
    return new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.end(() => resolve());
    });
  }

  /** `fp`: the fingerprint the receiver must present. */
  async sendText(host, port, text, type = P.TransferType.TEXT, fp) {
    const payload = Buffer.concat([P.writeInt(type), P.writeUTF(text)]); // throws if too long
    const warm = fp && this._takeWarm(host, port, fp);
    if (warm) {
      try {
        warm.write(payload);
        await this._end(warm);
        return;
      } catch { warm.destroy(); /* went stale under us: fall through to a fresh connection */ }
    }
    const s = await this._connect(host, port, fp, { fresh: true });
    s.write(payload);
    await this._end(s);
  }

  /** Streams a local file to a peer. onProgress(doneBytes). `signal` (AbortSignal) cancels. */
  async sendFile(host, port, filePath, onProgress = () => {}, signal, fp) {
    if (signal && signal.aborted) throw cancelledError();
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error('Not a file');
    const s = await this._connect(host, port, fp);
    const header = Buffer.concat([
      P.writeInt(P.TransferType.FILE),
      P.writeUTF(path.basename(filePath)),
      P.writeLong(stat.size),
    ]);
    const total = header.length + stat.size;
    const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    const onAbort = () => s.destroy(cancelledError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let streamed = false;
    try {
      s.write(header);
      let sent = 0;
      let last = 0;
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.once('close', () => reject(signal && signal.aborted ? cancelledError() : new Error('Connection closed')));
        rs.once('error', reject);
        rs.on('data', (c) => {
          sent += c.length;
          if (!s.write(c)) { rs.pause(); s.once('drain', () => rs.resume()); }
          const now = Date.now();
          if (now - last > PROGRESS_INTERVAL) { last = now; onProgress(sent); }
        });
        rs.once('end', resolve);
      });
      streamed = true;
      await this._end(s);
      onProgress(stat.size);
      return stat.size;
    } catch (e) {
      rs.destroy();
      s.destroy();
      // Every byte was handed to the network and only the close failed (the phone usually
      // hangs up as soon as it has the whole file). Retrying here would just create a
      // duplicate "name (1).ext" on the other side, so treat it as delivered.
      if (streamed && s.bytesWritten >= total && !(signal && signal.aborted)) {
        onProgress(stat.size);
        return stat.size;
      }
      throw e;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = { TransferService, cleanAddress };
