'use strict';
// DeskSession: one phone. Starts the agent over adb, then holds the control link and one media link
// per virtual display. UI-independent (the Electron part is src/desk/manager.js).
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const { EventEmitter } = require('events');
const P = require('./desk-protocol');
const { selfSignedCertificate } = require('./identity');

const REMOTE_JAR = '/data/local/tmp/onspot-desk-agent.jar';
const AGENT_CLASS = 'com.beyondzero.onspot.desk.Agent';
const AGENT_VERSION = '8'; // must match Agent.VERSION
const ONSPOT_PACKAGE = 'com.beyondzero.onspot'; // the phone app can carry the agent
// VIRTUAL_DISPLAY_FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS | VIRTUAL_DISPLAY_FLAG_TRUSTED
const DISPLAY_HOME_FLAGS = (1 << 9) | (1 << 10);

/** Turns agent log lines into a helpful error (Xiaomi input lock, old Android, ...). */
function explainAgentFailure(output) {
  const s = String(output || '');
  if (/INJECT_EVENTS/.test(s)) return 'The phone blocked input from the PC. On Xiaomi/Redmi/POCO phones, turn on "USB debugging (Security settings)" in Developer options.';
  if (/ClassNotFoundException|app_process: not found/i.test(s)) return 'The phone could not start the OnSpot Desk agent.';
  if (/Permission denial|SecurityException/i.test(s)) return `The phone refused: ${s.split(/\r?\n/).find((l) => /Permission|Security/.test(l)) || ''}`.trim();
  const last = s.trim().split(/\r?\n/).filter((l) => !/^\s+at /.test(l)).slice(-2).join(' ');
  return last ? `The OnSpot Desk agent stopped: ${last}` : 'The OnSpot Desk agent stopped.';
}

class MediaLink extends EventEmitter {
  constructor(socket, handle) {
    super();
    this.socket = socket;
    this.handle = handle;
    this.parser = new P.FrameParser((kind, payload) => {
      if (kind === P.KIND.FORMAT) {
        try { this.emit('format', JSON.parse(payload.toString('utf8'))); } catch { /* ignore */ }
      } else if (kind === P.KIND.CONFIG || kind === P.KIND.KEY || kind === P.KIND.DELTA) {
        const { pts, data } = P.videoPayload(payload);
        this.emit('video', { config: kind === P.KIND.CONFIG, key: kind === P.KIND.KEY, pts, data });
      }
    });
    socket.on('data', (c) => { try { this.parser.push(c); } catch (e) { socket.destroy(e); } });
    socket.on('close', () => this.emit('close'));
    socket.on('error', () => {});
  }
  close() { this.socket.destroy(); }
}

/** The phone's sound: 'format' {codec, rate, channels}, then 'packet' {type:'config'|'opus'|'pcm', pts, data}. */
class AudioLink extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    const types = { [P.KIND.AUDIO_CONFIG]: 'config', [P.KIND.AUDIO_OPUS]: 'opus', [P.KIND.AUDIO_PCM]: 'pcm' };
    this.parser = new P.FrameParser((kind, payload) => {
      if (kind === P.KIND.AUDIO_FORMAT) {
        try { this.emit('format', JSON.parse(payload.toString('utf8'))); } catch { /* ignore */ }
      } else if (types[kind]) {
        const { pts, data } = P.videoPayload(payload);
        this.emit('packet', { type: types[kind], pts, data });
      }
    });
    socket.on('data', (c) => { try { this.parser.push(c); } catch (e) { socket.destroy(e); } });
    socket.on('close', () => this.emit('close'));
    socket.on('error', () => {});
  }
  close() { this.socket.destroy(); }
}

class DeskSession extends EventEmitter {
  constructor({ adb, serial, agentJar }) {
    super();
    this.adb = adb;
    this.serial = serial;
    this.agentJar = agentJar;
    this.port = 0;
    this.token = null;
    this.control = null;
    this.proc = null;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.info = null;
    this.media = new Set();
    this.log = [];
    this.displayFlags = new Map(); // display id -> virtual display flags the phone accepted
  }

  /**
   * Start the agent, forward its socket and connect. Resolves with the hello info.
   * If the OnSpot app on the phone carries the same agent version it is used as is; otherwise the
   * agent is pushed to /data/local/tmp first.
   */
  async start() {
    const newName = () => `onspot-desk-${crypto.randomBytes(4).toString('hex')}`;
    let name = newName();
    const token = crypto.randomBytes(32);
    let launched = false;
    const apk = await this._onspotApk();
    if (apk) {
      try {
        const version = await this._launch(apk, name, token);
        if (version === AGENT_VERSION) { launched = true; this.agentSource = 'app'; } else this._killAgent();
      } catch { this._killAgent(); }
    }
    if (!launched) {
      await this.adb.push(this.serial, this.agentJar, REMOTE_JAR);
      name = newName(); // a stopped app-carried agent may still hold the old socket name for a moment
      await this._launch(REMOTE_JAR, name, token);
      this.agentSource = 'pushed';
    }
    const port = await this.adb.forward(this.serial, name);
    this.forwarded = port;
    return this.attach(port, token);
  }

  /** Path of the installed OnSpot app (which may carry the agent), or null. */
  async _onspotApk() {
    try {
      const out = await this.adb.shell(this.serial, 'pm', 'path', ONSPOT_PACKAGE);
      const m = out.match(/^package:(\/\S+\.apk)\s*$/m);
      return m ? m[1] : null;
    } catch { return null; }
  }

  _launch(classpath, name, token) {
    this.log = [];
    this.proc = this.adb.spawnShell(this.serial, [`CLASSPATH=${classpath}`, 'app_process', '/', AGENT_CLASS, name, token.toString('hex')]);
    return this._waitReady();
  }

  _killAgent() {
    if (this.proc && this.proc.exitCode === null) { this.proc.removeAllListeners('exit'); try { this.proc.kill(); } catch { /* gone */ } }
    this.proc = null;
  }

  /** Resolves with the agent's version once it says READY. */
  _waitReady() {
    return new Promise((resolve, reject) => {
      let buf = '';
      let done = false;
      let version = '';
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(version);
      };
      const timer = setTimeout(() => finish(new Error(explainAgentFailure(this.log.join('\n')) || 'The phone did not answer')), 20000);
      const onLine = (line) => {
        this.log.push(line);
        if (this.log.length > 200) this.log.shift();
        if (line.startsWith('ONSPOT-DESK READY')) { version = line.split(/\s+/)[2] || ''; finish(); }
        const shown = line.match(/^I display (\d+) flags=([0-9a-f]+)\b/);
        if (shown) { this.displayFlags.set(Number(shown[1]), parseInt(shown[2], 16)); this.emit('display-flags', Number(shown[1])); }
        this.emit('log', line);
      };
      const onData = (c) => {
        buf += c.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
      };
      this.proc.stdout.on('data', onData);
      this.proc.stderr.on('data', onData);
      this.proc.on('error', (e) => finish(e));
      const proc = this.proc;
      proc.on('exit', () => {
        if (proc !== this.proc) return;
        finish(new Error(explainAgentFailure(this.log.join('\n'))));
        if (this.control) this._closed(explainAgentFailure(this.log.join('\n')));
      });
    });
  }

  /** Connect the control link to an agent already listening on 127.0.0.1:port. */
  async attach(port, token) {
    this.port = port;
    this.token = token;
    const socket = await this._link(P.LINK.CONTROL);
    this.control = socket;
    const parser = new P.FrameParser((kind, payload) => {
      if (kind !== P.KIND.JSON) return;
      let msg;
      try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
      if (msg.event) { this.emit('event', msg); return; }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result); else p.reject(new Error(msg.error || 'Request failed'));
    });
    socket.on('data', (c) => { try { parser.push(c); } catch (e) { socket.destroy(e); } });
    // If the agent itself stopped, say why (its last log lines arrive a moment after the socket closes).
    socket.on('close', () => setTimeout(() => {
      const tail = this.log.slice(-6).join('\n');
      this._closed(/Abort|Assertion|Exception|Fatal|SIG/i.test(tail) ? explainAgentFailure(tail) : 'The connection to the phone was lost.');
    }, 400));
    socket.on('error', () => {});
    this.info = await this.request('hello');
    return this.info;
  }

  /**
   * Encrypted direct Wi-Fi links for video and sound (skipping the adb tunnel). The phone gets a
   * throw-away certificate made here, and connections only accept exactly that certificate.
   */
  async enableDirect(host) {
    if (!net.isIPv4(host)) return false;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const cert = selfSignedCertificate(privateKey, publicKey, 'OnSpot Desk');
    const r = await this.request('direct.listen', {
      cert: cert.toString('base64'), key: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    });
    const probe = { host, port: r.port, cert };
    const s = await this._directSocket(probe, P.LINK.CONTROL).catch(() => null); // reachability check only
    if (!s) return false;
    s.destroy();
    this.direct = probe;
    return true;
  }

  _directSocket(direct, type, handle = 0) {
    return new Promise((resolve, reject) => {
      const s = tls.connect({ host: direct.host, port: direct.port, rejectUnauthorized: false, timeout: 4000 }, () => {
        const peer = s.getPeerCertificate(true);
        if (!peer || !peer.raw || !peer.raw.equals(direct.cert)) { s.destroy(); reject(new Error('The phone presented a different certificate')); return; }
        s.setNoDelay(true);
        if (type !== P.LINK.CONTROL) s.write(P.handshake(this.token, type, handle));
        s.setTimeout(0);
        s.removeListener('error', reject);
        resolve(s);
      });
      s.once('timeout', () => { s.destroy(); reject(new Error('timeout')); });
      s.once('error', reject);
    });
  }

  /** Media links go direct when that works, otherwise through adb. */
  async _mediaLink(type, handle = 0) {
    if (this.direct) {
      try { return await this._directSocket(this.direct, type, handle); } catch { this.direct = null; }
    }
    return this._link(type, handle);
  }

  _link(type, handle = 0) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port: this.port }, () => {
        s.setNoDelay(true);
        s.write(P.handshake(this.token, type, handle));
        s.removeListener('error', reject);
        resolve(s);
      });
      s.once('error', reject);
    });
  }

  request(op, params = {}, timeout = 30000) {
    if (!this.control || this.closed) return Promise.reject(new Error('Not connected to the phone'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`The phone did not answer (${op})`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.control.write(P.jsonFrame({ ...params, id, op }));
    });
  }

  /**
   * Whether Android draws its own desktop (home screen, wallpaper) on a virtual display. That needs a
   * trusted display with system decorations, which the shell user may only create on Android 13+ (and
   * some phones refuse it later too). Without it the display stays black until an app is started on
   * it, so the PC shows its own desktop instead. The agent logs the flags it got; that line can arrive
   * just after the reply, so this waits briefly for it.
   */
  async hasHome(displayId, wait = 1500) {
    if (!this.displayFlags.has(displayId)) {
      await new Promise((resolve) => {
        const on = (id) => { if (id === displayId) done(); };
        const done = () => { clearTimeout(timer); this.removeListener('display-flags', on); resolve(); };
        const timer = setTimeout(done, wait);
        this.on('display-flags', on);
      });
    }
    const flags = this.displayFlags.get(displayId);
    if (flags === undefined) return !(this.info && this.info.sdk < 33);
    return (flags & DISPLAY_HOME_FLAGS) === DISPLAY_HOME_FLAGS;
  }

  input(buf) {
    if (this.control && !this.closed && buf) this.control.write(P.frame(P.KIND.INPUT, buf));
  }

  async openMedia(handle) {
    const s = await this._mediaLink(P.LINK.MEDIA, handle);
    const link = new MediaLink(s, handle);
    this.media.add(link);
    link.on('close', () => this.media.delete(link));
    return link;
  }

  /** The phone's sound. While it is open the phone's own speaker is quiet. */
  async openAudio() {
    const s = await this._mediaLink(P.LINK.AUDIO);
    const link = new AudioLink(s);
    this.media.add(link);
    link.on('close', () => this.media.delete(link));
    return link;
  }

  _closed(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    this.pending.clear();
    for (const m of this.media) m.close();
    if (this.forwarded && this.adb) this.adb.removeForward(this.serial, this.forwarded);
    if (this.proc && this.proc.exitCode === null) { try { this.proc.kill(); } catch { /* gone */ } }
    this.emit('closed', reason);
  }

  stop() {
    if (this.control) this.control.destroy();
    this._closed('Stopped');
  }
}

module.exports = { DeskSession, MediaLink, AudioLink, explainAgentFailure, REMOTE_JAR, AGENT_CLASS, AGENT_VERSION, ONSPOT_PACKAGE };
