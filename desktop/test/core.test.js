'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const P = require('../src/core/protocol');
const { sanitizeFileName } = require('../src/core/files');
const { TransferService } = require('../src/core/transfer');
const { Engine } = require('../src/core/engine');
const { createIdentity, loadOrCreateIdentity, pairingCode, fingerprintOf } = require('../src/core/identity');
const tls = require('tls');

/** A raw TLS connection with its own (unpaired) key, for poking at the server directly. */
function rawTls(port, identity = createIdentity()) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: '127.0.0.1', port, key: identity.key, cert: identity.cert, rejectUnauthorized: false, checkServerIdentity: () => undefined });
    s.once('secureConnect', () => resolve(s));
    s.once('error', reject);
  });
}

test('writeUTF matches java.io.DataOutputStream.writeUTF', () => {
  // Java: writeUTF("Hi") -> 00 02 48 69 ; writeUTF("é") -> 00 02 C3 A9 ; NUL -> C0 80
  assert.deepStrictEqual([...P.writeUTF('Hi')], [0, 2, 0x48, 0x69]);
  assert.deepStrictEqual([...P.writeUTF('é')], [0, 2, 0xc3, 0xa9]);
  assert.deepStrictEqual([...P.writeUTF('\u0000')], [0, 2, 0xc0, 0x80]);
  // emoji = surrogate pair, each encoded as 3 bytes
  assert.strictEqual(P.writeUTF('😀').length, 2 + 6);
});

test('modified utf8 round-trips', () => {
  for (const s of ['', 'hello', 'நன்றி', '日本語', 'a😀b', 'x\u0000y']) {
    assert.strictEqual(P.decodeModifiedUtf8(P.encodeModifiedUtf8(s)), s);
  }
});

test('too-long text is rejected', () => {
  assert.throws(() => P.writeUTF('a'.repeat(70000)), RangeError);
});

test('sanitizeFileName blocks traversal and reserved names', () => {
  assert.strictEqual(sanitizeFileName('../../evil.txt'), 'evil.txt');
  assert.strictEqual(sanitizeFileName('C:\\Windows\\a.txt'), 'a.txt');
  assert.strictEqual(sanitizeFileName('a:b?.txt'), 'a_b_.txt');
  assert.strictEqual(sanitizeFileName('CON.txt'), '_CON.txt');
  assert.strictEqual(sanitizeFileName('..'), 'file');
});

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'fs-')); }

test('file + text transfer over loopback', async () => {
  const dir = tmp();
  const rx = new TransferService({ getReceiveDir: () => dir });
  const tx = new TransferService({ getReceiveDir: () => dir });
  const port = await rx.start(0);

  const src = path.join(tmp(), 'big.bin');
  const data = crypto.randomBytes(5 * 1024 * 1024 + 123);
  fs.writeFileSync(src, data);

  const done = new Promise((r) => rx.once('file-done', r));
  await tx.sendFile('127.0.0.1', port, src, undefined, undefined, rx.fingerprint);
  const info = await done;
  assert.ok(fs.readFileSync(info.path).equals(data));
  assert.strictEqual(info.fp, tx.fingerprint, 'receiver sees the sender\'s key');

  // second send with the same name must not overwrite
  const done2 = new Promise((r) => rx.once('file-done', r));
  await tx.sendFile('127.0.0.1', port, src, undefined, undefined, rx.fingerprint);
  const info2 = await done2;
  assert.notStrictEqual(info2.path, info.path);

  const gotText = new Promise((r) => rx.once('text', r));
  await tx.sendText('127.0.0.1', port, 'வணக்கம் 😀', P.TransferType.TEXT, rx.fingerprint);
  assert.strictEqual((await gotText).text, 'வணக்கம் 😀');
  rx.stop();
});

test('malicious file name cannot escape receive dir', async () => {
  const dir = tmp();
  const rx = new TransferService({ getReceiveDir: () => dir });
  const port = await rx.start(0);
  const done = new Promise((r) => rx.once('file-done', r));
  const s = await rawTls(port);
  s.write(Buffer.concat([P.writeInt(0), P.writeUTF('..\\..\\pwn.txt'), P.writeLong(3), Buffer.from('abc')]));
  s.end();
  const info = await done;
  assert.strictEqual(path.dirname(info.path), dir);
  rx.stop();
});

test('truncated file is discarded', async () => {
  const dir = tmp();
  const rx = new TransferService({ getReceiveDir: () => dir });
  const port = await rx.start(0);
  const err = new Promise((r) => rx.once('file-error', r));
  const s = await rawTls(port);
  s.write(Buffer.concat([P.writeInt(0), P.writeUTF('x.bin'), P.writeLong(100), Buffer.from('short')]));
  s.end();
  await err;
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  rx.stop();
});

test('engine: clipboard handshake and sync between two peers', async () => {
  const mkPeer = (name) => {
    const clip = { v: '', readText() { return this.v; }, writeText(t) { this.v = t; } };
    const settings = { d: { deviceName: name, avatarIndex: 1, receiveDir: tmp(), clipboardPeers: {} },
      get(k) { return this.d[k]; }, set(p) { Object.assign(this.d, p); } };
    // stub discovery: we inject peers manually
    const discovery = new (require('events'))();
    discovery.start = () => {}; discovery.stop = () => {}; discovery.refresh = () => {};
    discovery.devices = new Map();
    discovery.findByAddress = (a) => [...discovery.devices.values()].find((d) => d.addresses.includes(a)) || null;
    const engine = new Engine({ settings, clipboard: clip, discovery });
    return { clip, settings, discovery, engine, name };
  };
  const A = mkPeer('A');
  const B = mkPeer('B');
  await A.engine.start();
  await B.engine.start();
  const link = (from, to) => {
    const d = { name: to.name, serviceName: 'OnSpot_' + to.name, id: '127.0.0.1', host: '127.0.0.1',
      addresses: ['127.0.0.1'], port: to.engine.transfer.port, avatarIndex: 1, fingerprint: to.engine.fingerprint };
    from.discovery.devices.set(d.name, d);
    from.discovery.emit('up', d);
  };
  link(A, B); link(B, A);
  await pairEngines(A, B);

  const pending = new Promise((r) => B.engine.once('notify', r));
  await A.engine.setClipboardSync('B', true);
  await pending;
  assert.ok(B.engine.pendingRequests.has('A'));
  // nothing is shared until B approves
  assert.strictEqual(A.settings.get('clipboardPeers').B, undefined);
  assert.strictEqual(A.engine.snapshot().devices[0].clipboardState, 'pending');
  await B.engine.respondClipboardRequest('A', true);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepStrictEqual(A.settings.get('clipboardPeers').B, { fp: B.engine.fingerprint });
  assert.deepStrictEqual(B.settings.get('clipboardPeers').A, { fp: A.engine.fingerprint });
  assert.strictEqual(A.engine.snapshot().devices[0].clipboardState, 'on');

  A.clip.v = 'copied on A';
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual(B.clip.v, 'copied on A');
  B.clip.v = 'copied on B';
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual(A.clip.v, 'copied on B');

  A.engine.stop(); B.engine.stop();
});

/** A asks B to pair and B accepts; both must show the same code. */
async function pairEngines(A, B) {
  const asked = new Promise((r) => B.engine.once('notify', r));
  const res = await A.engine.pair(B.name);
  assert.ok(res.ok, res.error);
  await asked;
  const req = B.engine.snapshot().pairRequests[0];
  assert.strictEqual(req.code, res.code, 'both screens show the same code');
  assert.strictEqual(req.fp, A.engine.fingerprint);
  const done = new Promise((r) => A.engine.once('notify', r));
  await B.engine.respondPair(req.fp, true);
  await done;
  assert.ok(A.engine.snapshot().devices.find((d) => d.name === B.name).paired);
  assert.ok(B.engine.snapshot().devices.find((d) => d.name === A.name).paired);
}

function mkPeerEngine(name) {
  const clip = { v: '', readText() { return this.v; }, writeText(x) { this.v = x; } };
  const settings = { d: { deviceName: name, avatarIndex: 1, receiveDir: tmp(), clipboardPeers: {} },
    get(k) { return this.d[k]; }, set(p) { Object.assign(this.d, p); } };
  const discovery = new (require('events'))();
  discovery.start = () => {}; discovery.stop = () => {}; discovery.refresh = () => {};
  discovery.devices = new Map();
  discovery.findByAddress = (a) => [...discovery.devices.values()].find((d) => d.addresses.includes(a)) || null;
  const engine = new Engine({ settings, clipboard: clip, discovery, getNetworkSignature: () => 'x' });
  return { clip, settings, discovery, engine, name };
}

async function twoPeers() {
  const A = mkPeerEngine('A');
  const B = mkPeerEngine('B');
  await A.engine.start(); await B.engine.start();
  for (const [from, to] of [[A, B], [B, A]]) {
    const d = { name: to.name, host: '127.0.0.1', addresses: ['127.0.0.1'], port: to.engine.transfer.port, avatarIndex: 1, fingerprint: to.engine.fingerprint };
    from.discovery.devices.set(d.name, d);
    from.discovery.emit('up', d);
  }
  return { A, B };
}

test('pairing: nothing can be sent before pairing; afterwards files and messages arrive', async () => {
  const { A, B } = await twoPeers();
  const f = path.join(tmp(), 'hello.txt'); fs.writeFileSync(f, 'hi');
  await assert.rejects(A.engine.sendFiles('B', [f]), /Pair with B first/);
  await assert.rejects(A.engine.sendText('B', 'yo'), /Pair with B first/);
  await pairEngines(A, B);
  const got = new Promise((r) => B.engine.transfer.once('file-done', r));
  await A.engine.sendFiles('B', [f]);
  assert.strictEqual(fs.readFileSync((await got).path, 'utf8'), 'hi');
  const msg = new Promise((r) => B.engine.transfer.once('text', r));
  await A.engine.sendText('B', 'secret message');
  assert.strictEqual((await msg).text, 'secret message');
  A.engine.stop(); B.engine.stop();
});

test('pairing: a declined request leaves both sides unpaired', async () => {
  const { A, B } = await twoPeers();
  const asked = new Promise((r) => B.engine.once('notify', r));
  await A.engine.pair('B');
  await asked;
  assert.strictEqual(A.engine.snapshot().devices[0].pairState, 'pending');
  const answered = new Promise((r) => A.engine.once('notify', r));
  await B.engine.respondPair(A.engine.fingerprint, false);
  assert.match((await answered).body, /declined/);
  assert.strictEqual(A.engine.snapshot().devices[0].pairState, 'none');
  assert.strictEqual(B.engine.snapshot().devices[0].paired, false);
  A.engine.stop(); B.engine.stop();
});

test('pairing: unpairing is sent to the other device and stops transfers both ways', async () => {
  const { A, B } = await twoPeers();
  await pairEngines(A, B);
  await A.engine.unpair('B');
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(A.engine.snapshot().devices[0].paired, false);
  assert.strictEqual(B.engine.snapshot().devices[0].paired, false, 'B forgot A too');
  await assert.rejects(B.engine.sendText('A', 'still there?'), /Pair with A first/);
  A.engine.stop(); B.engine.stop();
});

test('pairing: the code is the same on both sides and depends on both keys', () => {
  const a = createIdentity().fingerprint; const b = createIdentity().fingerprint; const c = createIdentity().fingerprint;
  assert.match(pairingCode(a, b), /^\d{6}$/);
  assert.strictEqual(pairingCode(a, b), pairingCode(b, a));
  assert.notStrictEqual(pairingCode(a, b), pairingCode(a, c));
});

test('security: a device impersonating a paired one (same name, other key) is refused', async () => {
  const { A, B } = await twoPeers();
  await pairEngines(A, B);
  // an impostor takes B's name and address but has its own key
  const impostor = new TransferService({ getReceiveDir: tmp });
  await impostor.start(0);
  const fake = { name: 'B', host: '127.0.0.1', addresses: ['127.0.0.1'], port: impostor.port, avatarIndex: 1, fingerprint: impostor.fingerprint };
  A.discovery.emit('up', fake);
  await assert.rejects(A.engine.sendText('B', 'for B only'), /Pair with B first/);
  // even if discovery still listed B's real key, the impostor's server can't present it
  await assert.rejects(A.engine.transfer.sendText('127.0.0.1', impostor.port, 'x', P.TransferType.TEXT, B.engine.fingerprint),
    (e) => e.code === 'KEY_MISMATCH');
  // and messages the impostor sends to A are dropped
  const blocked = new Promise((r) => A.engine.transfer.once('rejected', r));
  await impostor.sendText('127.0.0.1', A.engine.transfer.port, 'hi', P.TransferType.TEXT, A.engine.fingerprint);
  assert.match((await blocked).reason, /not a paired device/);
  impostor.stop(); A.engine.stop(); B.engine.stop();
});

test('security: old unencrypted clients get nothing through', async () => {
  const dir = tmp();
  const rx = new TransferService({ getReceiveDir: () => dir });
  const port = await rx.start(0);
  let events = 0;
  for (const ev of ['text', 'file-start', 'clipboard']) rx.on(ev, () => events++);
  const net = require('net');
  const s = net.connect(port, '127.0.0.1');
  s.on('error', () => {});
  s.write(Buffer.concat([P.writeInt(1), P.writeUTF('plain text')]));
  await new Promise((r) => setTimeout(r, 300));
  s.destroy(); rx.stop();
  assert.strictEqual(events, 0);
});

test('security: traffic on the wire is encrypted', async () => {
  // A relay in the middle sees only ciphertext, never the message.
  const dir = tmp();
  const rx = new TransferService({ getReceiveDir: () => dir });
  const port = await rx.start(0);
  const net = require('net');
  const seen = [];
  const relay = net.createServer((c) => {
    const up = net.connect(port, '127.0.0.1');
    c.on('data', (d) => { seen.push(d); up.write(d); });
    up.on('data', (d) => c.write(d));
    c.on('end', () => up.end()); up.on('end', () => c.end());
    c.on('error', () => {}); up.on('error', () => {});
  });
  await new Promise((r) => relay.listen(0, r));
  const tx = new TransferService({ getReceiveDir: tmp });
  const got = new Promise((r) => rx.once('text', r));
  await tx.sendText('127.0.0.1', relay.address().port, 'TOP-SECRET-PASSWORD', P.TransferType.TEXT, rx.fingerprint);
  assert.strictEqual((await got).text, 'TOP-SECRET-PASSWORD');
  assert.ok(!Buffer.concat(seen).includes('TOP-SECRET'), 'plaintext must not appear on the wire');
  relay.close(); rx.stop();
});

test('identity: created once and reused after a restart', () => {
  const dir = tmp();
  const a = loadOrCreateIdentity(dir);
  const b = loadOrCreateIdentity(dir);
  assert.strictEqual(a.fingerprint, b.fingerprint);
  assert.strictEqual(fingerprintOf(new crypto.X509Certificate(a.cert).raw), a.fingerprint);
  assert.ok(new crypto.X509Certificate(a.cert).verify(new crypto.X509Certificate(a.cert).publicKey), 'validly self-signed');
});

function mkEngineWithFakeTransfer(name, sendFileImpl, opts = {}) {
  const settings = { d: { deviceName: name, avatarIndex: 1, receiveDir: tmp(), clipboardPeers: {} },
    get(k) { return this.d[k]; }, set(p) { Object.assign(this.d, p); } };
  const clip = opts.clip || { readText: () => '', writeText: () => {} };
  const discovery = new (require('events'))();
  discovery.start = () => {}; discovery.stop = () => {}; discovery.refresh = () => {};
  discovery.devices = new Map();
  discovery.findByAddress = () => null;
  const transfer = new (require('events'))();
  transfer.port = 1234;
  transfer.fingerprint = 'a'.repeat(64);
  transfer.start = async () => 1234;
  transfer.stop = () => {};
  transfer.sendFile = sendFileImpl;
  transfer.sendText = opts.sendText || (async () => {});
  const engine = new Engine({ settings, clipboard: clip, discovery, transfer, maxAttempts: 3, retryBaseMs: 10, receiveNotifyMs: 50, ...opts.engine });
  return { engine, discovery, settings, transfer };
}

/** Shows a device that is already paired (key 'b'*64). */
function linkOnlineDevice(discovery, name, settings) {
  const fp = 'b'.repeat(64);
  if (settings) settings.set({ pairedDevices: { [fp]: { name } } });
  const d = { name, host: '127.0.0.1', port: 1, addresses: ['127.0.0.1'], avatarIndex: 1, fingerprint: fp };
  discovery.devices.set(name, d);
  discovery.emit('up', d);
}

test('engine: sendFiles tags a multi-file batch with a shared batchId; a single file gets none', async () => {
  const sent = [];
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => {
    sent.push(fp); onProgress(1); return 1;
  });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);

  const f1 = path.join(tmp(), 'a.txt'); fs.writeFileSync(f1, 'x');
  const f2 = path.join(tmp(), 'b.txt'); fs.writeFileSync(f2, 'y');
  await engine.sendFiles('B', [f1, f2]);
  const [r1, r2] = engine.transfers.filter((t) => t.kind === 'file');
  assert.ok(r1.batchId, 'multi-file send should get a batchId');
  assert.strictEqual(r1.batchId, r2.batchId);
  assert.strictEqual(r1.state, 'done');
  assert.strictEqual(r2.state, 'done');

  const single = path.join(tmp(), 'c.txt'); fs.writeFileSync(single, 'z');
  await engine.sendFiles('B', [single]);
  const singleRec = engine.transfers.find((t) => t.path === single);
  assert.strictEqual(singleRec.batchId, undefined, 'a lone file should not be wrapped in a batch');
  assert.deepStrictEqual(sent, [f1, f2, single]);
  engine.stop();
});

test('engine: a transient send failure is retried automatically before succeeding', async () => {
  let calls = 0;
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => {
    calls++;
    if (calls < 3) throw new Error('Connection timed out');
    onProgress(5);
    return 5;
  });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const f = path.join(tmp(), 'retry.txt'); fs.writeFileSync(f, 'zzzzz');
  await engine.sendFiles('B', [f]);
  const rec = engine.transfers.find((t) => t.path === f);
  assert.strictEqual(rec.state, 'done');
  assert.strictEqual(calls, 3);
  engine.stop();
});

test('engine: a transfer that exhausts retries is marked failed, and can be retried manually', async () => {
  let calls = 0;
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => {
    calls++;
    if (calls <= 3) throw new Error('Connection timed out');
    onProgress(5);
    return 5;
  });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const f = path.join(tmp(), 'exhausted.txt'); fs.writeFileSync(f, 'zzzzz');
  await engine.sendFiles('B', [f]);
  let rec = engine.transfers.find((t) => t.path === f);
  assert.strictEqual(rec.state, 'failed');
  assert.strictEqual(calls, 3);

  await engine.retryTransfer(rec.id);
  rec = engine.transfers.find((t) => t.path === f);
  assert.strictEqual(rec.state, 'done');
  assert.strictEqual(calls, 4);
  engine.stop();
});

const { LanScanner, subnetTargets } = require('../src/core/lan');

test('subnetTargets enumerates hosts and broadcast', () => {
  const t = subnetTargets('192.168.1.20', '255.255.255.0');
  assert.strictEqual(t.hosts.length, 253); // 254 hosts minus self
  assert.ok(!t.hosts.includes('192.168.1.20'));
  assert.strictEqual(t.broadcast, '192.168.1.255');
  assert.strictEqual(subnetTargets('10.0.0.5', '255.0.0.0').hosts.length, 253); // huge nets capped to /24
});

test('LAN scanner: two peers find each other and expire on bye', async () => {
  const a = new LanScanner({ bindPort: 45601, targetPort: 45602 });
  const b = new LanScanner({ bindPort: 45602, targetPort: 45601 });
  const seenByA = new Promise((r) => a.once('up', r));
  await b.start({ name: 'Pixel', avatarIndex: 4, port: 5555, fingerprint: '9'.repeat(64), hosts: ['127.0.0.1'] });
  await a.start({ name: 'Laptop', avatarIndex: 2, port: 6666, hosts: ['127.0.0.1'] });
  const peer = await Promise.race([seenByA, new Promise((_, j) => setTimeout(() => j(new Error('no peer')), 3000))]);
  assert.strictEqual(peer.name, 'Pixel');
  assert.strictEqual(peer.port, 5555);
  assert.strictEqual(peer.avatarIndex, 4);
  assert.strictEqual(peer.host, '127.0.0.1');
  assert.strictEqual(peer.fingerprint, '9'.repeat(64), 'the security key travels with the announcement');
  const gone = new Promise((r) => a.once('down', r));
  b.stop();
  assert.strictEqual((await gone).name, 'Pixel');
  a.stop();
});

test('LAN scanner: rescan() probes immediately instead of waiting for the scheduled interval', async () => {
  // A listens for a device but never starts its own scanner, so the only way it can see B is
  // if B's rescan() actually sends a fresh probe right away rather than waiting ~3s.
  const probes = [];
  const dgram = require('dgram');
  const listener = dgram.createSocket('udp4');
  await new Promise((resolve) => listener.bind(45610, resolve));
  listener.on('message', (msg) => { try { probes.push(JSON.parse(msg.toString('utf8'))); } catch { /* ignore */ } });

  const b = new LanScanner({ bindPort: 45611, targetPort: 45610 });
  await b.start({ name: 'Laptop', avatarIndex: 1, port: 1234, hosts: ['127.0.0.1'] });
  // consume the automatic first probe from start()
  await new Promise((r) => setTimeout(r, 150));
  probes.length = 0;

  b.rescan();
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(probes.length, 1, 'rescan() should send exactly one fresh probe immediately');
  assert.strictEqual(probes[0].t, 'probe');
  assert.strictEqual(probes[0].name, 'Laptop');

  b.stop();
  listener.close();
});

test('LAN scanner ignores junk packets', async () => {
  const a = new LanScanner({ bindPort: 45603, targetPort: 45603 });
  await a.start({ name: 'X', avatarIndex: 1, port: 1, hosts: [] });
  let ups = 0;
  a.on('up', () => ups++);
  const dgram = require('dgram');
  const c = dgram.createSocket('udp4');
  for (const m of ['garbage', '{"app":"other"}', '{"app":"onspot","t":"probe","id":"z","name":"","port":1}',
    '{"app":"onspot","t":"probe","id":"z","name":"ok","port":99999}']) c.send(Buffer.from(m), 45603, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 300));
  c.close(); a.stop();
  assert.strictEqual(ups, 0);
});

// ---- security & robustness fixes -------------------------------------------------

function mkStubEngine(name, extra = {}) {
  const clip = { v: '', readText() { return this.v; }, writeText(t) { this.v = t; } };
  const settings = { d: { deviceName: name, avatarIndex: 1, receiveDir: tmp(), clipboardPeers: {}, ...extra },
    get(k) { return this.d[k]; }, set(p) { Object.assign(this.d, p); } };
  const discovery = new (require('events'))();
  discovery.start = () => {}; discovery.stop = () => {}; discovery.refresh = () => {};
  discovery.devices = new Map();
  discovery.findByAddress = (a) => [...discovery.devices.values()].find((d) => d.addresses.includes(a)) || null;
  const engine = new Engine({ settings, clipboard: clip, discovery, getNetworkSignature: () => 'x' });
  const show = (d) => { discovery.devices.set(d.name, d); discovery.emit('up', d); };
  return { clip, settings, discovery, engine, show };
}

test('engine: an unsolicited clipboard "true" response does not enable sync', async () => {
  const { A, B } = await twoPeers();
  await pairEngines(A, B);
  await B.engine.transfer.sendText('127.0.0.1', A.engine.transfer.port, 'true', P.TransferType.CLIPBOARD_RESPONSE, A.engine.fingerprint);
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(A.settings.get('clipboardPeers').B, undefined);
  A.engine.stop(); B.engine.stop();
});

test('engine: clipboard sync follows the paired key, not the address', async () => {
  const { A, B } = await twoPeers();
  await pairEngines(A, B);
  A.settings.set({ clipboardPeers: { B: { fp: B.engine.fingerprint } } });
  // B shows up at a new address: still the same key, so sync stays on
  A.discovery.emit('up', { name: 'B', host: '10.9.9.9', addresses: ['10.9.9.9'], port: B.engine.transfer.port, avatarIndex: 1, fingerprint: B.engine.fingerprint });
  assert.strictEqual(A.engine.snapshot().devices[0].clipboardState, 'on');
  await B.engine.transfer.sendText('127.0.0.1', A.engine.transfer.port, 'from B', P.TransferType.CLIPBOARD, A.engine.fingerprint);
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(A.clip.v, 'from B');
  // another device takes the name with a different key: sync is off for it
  A.discovery.emit('up', { name: 'B', host: '127.0.0.1', addresses: ['127.0.0.1'], port: 1, avatarIndex: 1, fingerprint: 'c'.repeat(64) });
  assert.strictEqual(A.engine.snapshot().devices[0].clipboardState, 'off');
  A.engine.stop(); B.engine.stop();
});

test('engine: clipboard approvals from the unencrypted version no longer count', async () => {
  const A = mkPeerEngine('A');
  A.settings.set({ clipboardPeers: { Phone: true, Tab: { host: '127.0.0.1' } } });
  await A.engine.start();
  A.discovery.emit('up', { name: 'Phone', host: '127.0.0.1', addresses: ['127.0.0.1'], port: 1, avatarIndex: 1, fingerprint: 'd'.repeat(64) });
  A.discovery.emit('up', { name: 'Tab', host: '127.0.0.2', addresses: ['127.0.0.2'], port: 1, avatarIndex: 1 });
  for (const d of A.engine.snapshot().devices) assert.strictEqual(d.clipboardState, 'off', d.name);
  assert.strictEqual(A.engine.snapshot().devices.find((d) => d.name === 'Tab').outdated, true);
  A.engine.stop();
});

test('engine: files from unpaired senders are refused', async () => {
  const A = mkPeerEngine('A');
  await A.engine.start();
  const tx = new TransferService({ getReceiveDir: tmp });
  const src = path.join(tmp(), 'x.txt'); fs.writeFileSync(src, 'hello');
  const notified = new Promise((r) => A.engine.once('notify', r));
  await tx.sendFile('127.0.0.1', A.engine.transfer.port, src, undefined, undefined, A.engine.fingerprint).catch(() => {});
  const n = await notified;
  assert.match(n.title, /not received/i);
  assert.deepStrictEqual(fs.readdirSync(A.settings.get('receiveDir')), []);
  A.engine.stop();
});

test('a sender that stalls mid-file is dropped after the idle timeout and the partial file removed', async () => {
  const dir = tmp();
  const rx = new TransferService({ getReceiveDir: () => dir, idleTimeout: 300 });
  const port = await rx.start(0);
  const err = new Promise((r) => rx.once('file-error', r));
  const s = await rawTls(port);
  s.write(Buffer.concat([P.writeInt(0), P.writeUTF('slow.bin'), P.writeLong(1000), Buffer.from('partial')]));
  // never send the rest, never close
  const e = await err;
  assert.match(e.error.message, /stalled|closed/i);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  s.destroy(); rx.stop();
});

test('engine: sends to the same device are queued, and a queued file can be cancelled', async () => {
  let active = 0, maxActive = 0;
  const sent = [];
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 40));
    active--; sent.push(path.basename(fp)); onProgress(1); return 1;
  });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const d = tmp();
  const f = (n) => { const p = path.join(d, n); fs.writeFileSync(p, 'x'); return p; };
  const first = engine.sendFiles('B', [f('1.txt'), f('2.txt')]);
  const second = engine.sendFiles('B', [f('3.txt')]);
  await new Promise((r) => setTimeout(r, 10));
  const rec3 = engine.transfers.find((t) => t.name === '3.txt');
  assert.strictEqual(rec3.state, 'queued');
  engine.cancelTransfer(rec3.id);
  await Promise.all([first, second]);
  assert.ok(maxActive <= 4, 'small files of one batch go out a few at a time');
  assert.deepStrictEqual(sent.sort(), ['1.txt', '2.txt']);
  assert.strictEqual(rec3.state, 'cancelled');
  engine.stop();
});

test('engine: a running send can be cancelled and is not retried', async () => {
  let calls = 0;
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', (host, port, fp, onProgress, signal) => new Promise((resolve, reject) => {
    calls++;
    signal.addEventListener('abort', () => { const e = new Error('Cancelled'); e.code = 'CANCELLED'; reject(e); });
  }));
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const f = path.join(tmp(), 'big.iso'); fs.writeFileSync(f, 'x');
  const p = engine.sendFiles('B', [f]);
  await new Promise((r) => setTimeout(r, 20));
  const rec = engine.transfers.find((t) => t.path === f);
  engine.cancelTransfer(rec.id);
  await p;
  assert.strictEqual(rec.state, 'cancelled');
  assert.strictEqual(calls, 1);
  engine.stop();
});

test('engine: sending a folder sends every file inside it', async () => {
  const sent = [];
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => { sent.push(fp); onProgress(1); return 1; });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const root = tmp();
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'b');
  fs.writeFileSync(path.join(root, '.hidden'), 'h');
  await engine.sendFiles('B', [root]);
  assert.deepStrictEqual(sent.map((p) => path.basename(p)).sort(), ['a.txt', 'b.txt']);
  engine.stop();
});

function stubDiscovery(onStart = () => {}) {
  const discovery = new (require('events'))();
  discovery.start = onStart; discovery.stop = () => {}; discovery.refresh = () => {}; discovery.findByAddress = () => null;
  return discovery;
}
const stubSettings = () => ({ d: { deviceName: 'A', avatarIndex: 1, receiveDir: tmp(), clipboardPeers: {} },
  get(k) { return this.d[k]; }, set(p) { Object.assign(this.d, p); } });

test('engine: history survives a restart; unfinished transfers come back as interrupted', () => {
  const historyFile = path.join(tmp(), 'history.json');
  const settings = stubSettings();
  const mk = () => new Engine({ settings, clipboard: { readText: () => '', writeText() {} }, discovery: stubDiscovery(), historyFile, getNetworkSignature: () => 'x' });
  const e1 = mk();
  e1.known.set('Phone', { name: 'Phone', avatarIndex: 3, online: false });
  e1._record({ incoming: true, kind: 'text', device: 'Phone', name: 'Message', text: 'hi', state: 'done' });
  e1._record({ incoming: false, kind: 'file', device: 'Phone', name: 'a.bin', path: 'C:\\a.bin', state: 'transferring' });
  e1._saveHistoryNow();
  const e2 = mk();
  assert.strictEqual(e2.transfers.length, 2);
  assert.strictEqual(e2.transfers[1].state, 'failed');
  assert.strictEqual(e2.transfers[1].error, 'Interrupted');
  assert.strictEqual(e2.known.get('Phone').avatarIndex, 3);
  assert.ok(e2.seq > 2, 'new ids must not collide with loaded ones');
});

test('engine: a network change restarts discovery', async () => {
  let sig = 'wifi-1', starts = 0;
  const engine = new Engine({ settings: stubSettings(), clipboard: { readText: () => '', writeText() {} },
    discovery: stubDiscovery(() => { starts++; }), getNetworkSignature: () => sig });
  await engine.start();
  engine.checkNetwork();
  assert.strictEqual(starts, 1);
  sig = 'wifi-2';
  engine.checkNetwork();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(starts, 2);
  engine.stop();
});

test('discovery: two machines announcing the same name are flagged as a conflict', () => {
  const { Discovery } = require('../src/core/discovery');
  const lan = new (require('events'))();
  lan.stop = () => {};
  const d = new Discovery({ lan });
  d._add('lan:1', { name: 'Pixel', host: '192.168.1.10', addresses: ['192.168.1.10'], port: 1 });
  assert.strictEqual(d.devices.get('Pixel').conflict, false);
  d._add('mdns', { name: 'Pixel', host: '192.168.1.10', addresses: ['192.168.1.10'], port: 1 });
  assert.strictEqual(d.devices.get('Pixel').conflict, false, 'same machine via two sources is fine');
  d._add('lan:2', { name: 'Pixel', host: '192.168.1.66', addresses: ['192.168.1.66'], port: 1 });
  assert.strictEqual(d.devices.get('Pixel').conflict, true);
  d._remove('lan:2', 'Pixel');
  assert.strictEqual(d.devices.get('Pixel').conflict, false);
  // same address, but a second security key under the same name: also a conflict
  d._add('lan:3', { name: 'Pixel', host: '192.168.1.10', addresses: ['192.168.1.10'], port: 1, fingerprint: 'e'.repeat(64) });
  d._add('lan:4', { name: 'Pixel', host: '192.168.1.10', addresses: ['192.168.1.10'], port: 1, fingerprint: 'f'.repeat(64) });
  assert.strictEqual(d.devices.get('Pixel').conflict, true);
});

test('settings: saved atomically, and a corrupt file is set aside instead of crashing', () => {
  const { Settings } = require('../src/core/settings');
  const dir = tmp();
  const s = new Settings(dir, { a: 1 });
  s.set({ a: 2 });
  assert.strictEqual(new Settings(dir, { a: 1 }).get('a'), 2);
  assert.deepStrictEqual(fs.readdirSync(dir), ['settings.json'], 'no temp files left behind');
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"a": 3, trunc');
  const s2 = new Settings(dir, { a: 1 });
  assert.strictEqual(s2.get('a'), 1);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('settings.json.corrupt-')));
});

test('isDangerousFile flags programs and scripts', () => {
  const { isDangerousFile } = require('../src/core/files');
  for (const n of ['setup.exe', 'a.BAT', 'x.ps1', 'link.lnk', 'm.msi']) assert.ok(isDangerousFile(n), n);
  for (const n of ['photo.jpg', 'doc.pdf', 'song.mp3', 'exe.txt']) assert.ok(!isDangerousFile(n), n);
});

test('discovery: the newest picture wins when a device is seen two ways', () => {
  const { Discovery } = require('../src/core/discovery');
  const d = new Discovery();
  d.ownName = 'OnSpot_Me';
  const seen = [];
  d.on('up', (x) => seen.push(x.avatarIndex));
  const base = { name: 'Phone', serviceName: 'OnSpot_Phone', id: '10.0.0.5', host: '10.0.0.5', addresses: ['10.0.0.5'], port: 5000 };
  d._add('mdns', { ...base, avatarIndex: 2 });
  d._add('lan:x', { ...base, avatarIndex: 2 });
  d._add('lan:x', { ...base, avatarIndex: 7 }); // the phone picked a new picture
  assert.strictEqual(d.devices.get('Phone').avatarIndex, 7);
  d._add('mdns', { ...base, avatarIndex: 2 }); // a stale repeat must not undo it
  assert.strictEqual(d.devices.get('Phone').avatarIndex, 7);
  assert.deepStrictEqual(seen, [2, 2, 7, 7]);
});

// ---- big / continuous / many-file sharing -------------------------------------------------------

test('engine: small files of a batch go out in parallel, a big file goes alone', async () => {
  let active = 0, maxSmall = 0, bigAlongside = false;
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => {
    active++;
    const big = path.basename(fp) === 'big.bin';
    if (!big) maxSmall = Math.max(maxSmall, active);
    if (big && active > 1) bigAlongside = true;
    await new Promise((r) => setTimeout(r, 30));
    if (!big && engine.transfers.some((t) => t.name === 'big.bin' && t.state === 'transferring')) bigAlongside = true;
    active--; onProgress(1); return 1;
  });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const d = tmp();
  const files = [];
  for (let i = 0; i < 8; i++) { const p = path.join(d, `s${i}.txt`); fs.writeFileSync(p, 'x'); files.push(p); }
  const big = path.join(d, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(9 * 1024 * 1024));
  files.splice(4, 0, big);
  await engine.sendFiles('B', files);
  assert.ok(maxSmall > 1, 'small files overlapped');
  assert.ok(maxSmall <= 4, 'but at most four at a time');
  assert.ok(!bigAlongside, 'nothing ran beside the big file');
  assert.ok(engine.transfers.every((t) => t.state === 'done'));
  engine.stop();
});

test('engine: a discovery blip mid-batch does not fail the remaining files', async () => {
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => {
    // the device "disappears" from discovery while the batch is running
    discovery.emit('down', { name: 'B' });
    onProgress(1); return 1;
  }, { engine: { parallelSmall: 1 } });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const d = tmp();
  const files = [1, 2, 3].map((i) => { const p = path.join(d, `${i}.txt`); fs.writeFileSync(p, 'x'); return p; });
  await engine.sendFiles('B', files);
  assert.deepStrictEqual(engine.transfers.map((t) => t.state), ['done', 'done', 'done']);
  engine.stop();
});

test('engine: when the device is unreachable the rest of the batch fails at once and can be retried together', async () => {
  let calls = 0;
  let up = false;
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (host, port, fp, onProgress) => {
    calls++;
    if (!up) { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; }
    onProgress(1); return 1;
  }, { engine: { parallelSmall: 1 } });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const d = tmp();
  const files = [];
  for (let i = 0; i < 20; i++) { const p = path.join(d, `${i}.txt`); fs.writeFileSync(p, 'x'); files.push(p); }
  await engine.sendFiles('B', files);
  assert.strictEqual(calls, 3, 'only the first file used up its retries');
  assert.ok(engine.transfers.every((t) => t.state === 'failed'));
  up = true;
  await engine.retryBatch(engine.transfers[0].batchId);
  assert.ok(engine.transfers.every((t) => t.state === 'done'));
  engine.stop();
});

test('engine: folders above the file limit are cut with a warning instead of silently', async () => {
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (h, p, fp, onProgress) => { onProgress(1); return 1; }, { engine: { maxFiles: 5 } });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const d = tmp();
  for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(d, `${i}.txt`), 'x');
  const notes = [];
  engine.on('notify', (n) => notes.push(n));
  await engine.sendFiles('B', [d]);
  assert.strictEqual(engine.transfers.length, 5);
  assert.ok(notes.some((n) => /Too many files/.test(n.title)));
  engine.stop();
});

test('engine: a big batch keeps correct totals even though the UI gets only a window of records', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { engine, discovery, settings } = mkEngineWithFakeTransfer('A', async (h, p, fp, onProgress) => {
    if (path.basename(fp) === '0.txt') await gate;
    onProgress(1); return 1;
  }, { engine: { parallelSmall: 1 } });
  await engine.start();
  linkOnlineDevice(discovery, 'B', settings);
  const d = tmp();
  const files = [];
  for (let i = 0; i < 400; i++) { const p = path.join(d, `${i}.txt`); fs.writeFileSync(p, 'x'); files.push(p); }
  const run = engine.sendFiles('B', files);
  while (!engine.transfers.some((t) => t.state === 'transferring')) await new Promise((r) => setTimeout(r, 10));
  const s = engine.snapshot();
  assert.ok(s.transfers.some((t) => t.name === '0.txt' && t.state === 'transferring'), 'the running file is in the snapshot');
  const b = s.batches[engine.transfers[0].batchId];
  assert.strictEqual(b.total, 400);
  assert.strictEqual(b.queued, 399);
  assert.strictEqual(s.activity.files, 400);
  release();
  await run;
  engine.stop();
});

test('engine: files a device sends back to back are grouped, with one notification', async () => {
  const A = mkPeerEngine('A');
  A.engine.receiveNotifyMs = 100;
  const B = mkPeerEngine('B');
  await A.engine.start(); await B.engine.start();
  for (const [from, to] of [[A, B], [B, A]]) {
    const dv = { name: to.name, host: '127.0.0.1', addresses: ['127.0.0.1'], port: to.engine.transfer.port, avatarIndex: 1, fingerprint: to.engine.fingerprint };
    from.discovery.devices.set(dv.name, dv);
    from.discovery.emit('up', dv);
  }
  await pairEngines(A, B);
  const notes = [];
  A.engine.on('notify', (n) => notes.push(n));
  const d = tmp();
  for (let i = 0; i < 6; i++) {
    const p = path.join(d, `photo${i}.jpg`); fs.writeFileSync(p, 'img');
    await B.engine.sendFiles('A', [p]); // separate sends, like the phone does
  }
  await new Promise((r) => setTimeout(r, 400));
  const got = A.engine.transfers.filter((t) => t.incoming);
  assert.strictEqual(got.length, 6);
  assert.ok(got[0].batchId && got.every((t) => t.batchId === got[0].batchId), 'one batch');
  const recv = notes.filter((n) => /Received/.test(n.title));
  assert.strictEqual(recv.length, 1);
  assert.match(recv[0].title, /6 files/);
  A.engine.stop(); B.engine.stop();
});

// ---- realtime clipboard -------------------------------------------------------------------------

function clipEngine(sendText, clipOpts = {}) {
  const clip = { v: '', sensitive: false, readText() { return this.v; }, writeText(x) { this.v = x; }, isSensitive() { return this.sensitive; }, ...clipOpts };
  const r = mkEngineWithFakeTransfer('A', async () => 1, { clip, sendText });
  const fp = 'b'.repeat(64);
  r.settings.set({ pairedDevices: { [fp]: { name: 'B' } }, clipboardPeers: { B: { fp } } });
  // discovery is wired by start(): announce B right after it
  const start = r.engine.start.bind(r.engine);
  r.engine.start = async () => { await start(); linkOnlineDevice(r.discovery, 'B'); for (const d of r.extra || []) { r.discovery.devices.set(d.name, d); r.discovery.emit('up', d); } };
  return { ...r, clip };
}

test('clipboard: a burst of copies never leaves an older value on the other device', async () => {
  const delivered = [];
  let n = 0;
  const { engine, clip } = clipEngine(async (host, port, text) => {
    // the first send is slow (e.g. the phone's radio waking up)
    await new Promise((r) => setTimeout(r, n++ === 0 ? 300 : 5));
    delivered.push(text);
  });
  await engine.start();
  for (let i = 0; i < 10; i++) { clip.v = `copy ${i}`; await new Promise((r) => setTimeout(r, 120)); }
  await new Promise((r) => setTimeout(r, 600));
  assert.strictEqual(delivered[delivered.length - 1], 'copy 9', 'latest copy wins');
  for (let i = 1; i < delivered.length; i++) {
    assert.ok(Number(delivered[i].split(' ')[1]) > Number(delivered[i - 1].split(' ')[1]), 'always in order');
  }
  engine.stop();
});

test('clipboard: a failed send is retried while it is still the latest copy', async () => {
  let calls = 0;
  const delivered = [];
  const { engine, clip } = clipEngine(async (host, port, text) => {
    if (++calls < 3) throw new Error('Connection timed out');
    delivered.push(text);
  });
  await engine.start();
  clip.v = 'important';
  await new Promise((r) => setTimeout(r, 2000));
  assert.deepStrictEqual(delivered, ['important']);
  engine.stop();
});

test('clipboard: copies a password manager marks as sensitive are not synced', async () => {
  const delivered = [];
  const { engine, clip } = clipEngine(async (h, p, text) => { delivered.push(text); });
  await engine.start();
  clip.sensitive = true; clip.v = 'hunter2';
  await new Promise((r) => setTimeout(r, 300));
  clip.sensitive = false; clip.v = 'hello';
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(delivered, ['hello']);
  assert.ok(engine.snapshot().clipboard.history.some((c) => c.kind === 'sensitive'));
  engine.stop();
});

test('clipboard: pausing stops sync both ways, and resuming does not push what was copied meanwhile', async () => {
  const delivered = [];
  const { engine, clip } = clipEngine(async (h, p, text) => { delivered.push(text); });
  await engine.start();
  engine.setClipboardOptions({ clipboardPaused: true });
  clip.v = 'while paused';
  await new Promise((r) => setTimeout(r, 1300));
  engine.setClipboardOptions({ clipboardPaused: false });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(delivered, []);
  clip.v = 'after resume';
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(delivered, ['after resume']);
  engine.stop();
});

test('clipboard: text from one synced device is relayed to the others (hub)', async () => {
  const delivered = [];
  const { engine, discovery, settings, transfer } = clipEngine(async (host, port, text, type, fp) => { delivered.push([fp, text]); });
  const fpC = 'c'.repeat(64);
  const fpB = 'b'.repeat(64);
  settings.set({ pairedDevices: { [fpB]: { name: 'B' }, [fpC]: { name: 'C' } }, clipboardPeers: { B: { fp: fpB }, C: { fp: fpC } } });
  const c = { name: 'C', host: '127.0.0.2', port: 2, addresses: ['127.0.0.2'], avatarIndex: 1, fingerprint: fpC };
  await engine.start();
  discovery.devices.set('C', c); discovery.emit('up', c);
  transfer.emit('clipboard', { from: '127.0.0.1', fp: fpB, text: 'from the phone' });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepStrictEqual(delivered, [[fpC, 'from the phone']], 'relayed to C only, not echoed to B');
  assert.strictEqual(engine.clipboard.v, 'from the phone');
  // the poll must not bounce it back out
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(delivered.length, 1);
  engine.stop();
});

test('clipboard: an incoming clip that differs only in line endings is not echoed back', async () => {
  const delivered = [];
  const clipOpts = { readText() { return this.v.replace(/\r?\n/g, '\r\n'); } }; // Windows-style clipboard
  const { engine, transfer } = clipEngine(async (h, p, text) => { delivered.push(text); }, clipOpts);
  await engine.start();
  transfer.emit('clipboard', { from: '127.0.0.1', fp: 'b'.repeat(64), text: 'line1\nline2' });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepStrictEqual(delivered, []);
  engine.stop();
});

test('transfer: a warm connection makes the next message skip the handshake and is still key-checked', async () => {
  const rx = new TransferService({ getReceiveDir: tmp });
  const port = await rx.start(0);
  const tx = new TransferService({ getReceiveDir: tmp });
  const got = [];
  rx.on('text', ({ text }) => got.push(text));
  assert.strictEqual(await tx.keepWarm('127.0.0.1', port, rx.fingerprint), true);
  assert.strictEqual(tx.warmPool.size, 1);
  await tx.sendText('127.0.0.1', port, 'instant', P.TransferType.TEXT, rx.fingerprint);
  assert.strictEqual(tx.warmPool.size, 0, 'the warm socket was used');
  // a warm socket for a different key is never handed out
  assert.strictEqual(await tx.keepWarm('127.0.0.1', port, 'f'.repeat(64)), false);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepStrictEqual(got, ['instant']);
  tx.stop(); rx.stop();
});

// ---- profile photos -----------------------------------------------------------------------------

const { photoId } = require('../src/core/engine');

/** Two real engines on loopback whose discovery announces photo support ('ah'), paired. */
async function photoPeers({ bSupportsPhotos = true } = {}) {
  const A = mkPeerEngine('A');
  const B = mkPeerEngine('B');
  await A.engine.start(); await B.engine.start();
  const announce = (from, to, ah) => {
    const dv = { name: to.name, host: '127.0.0.1', addresses: ['127.0.0.1'], port: to.engine.transfer.port, avatarIndex: 1, fingerprint: to.engine.fingerprint, avatarHash: ah };
    from.discovery.devices.set(dv.name, dv);
    from.discovery.emit('up', dv);
  };
  announce(A, B, bSupportsPhotos ? '' : undefined);
  announce(B, A, '');
  await pairEngines(A, B);
  return { A, B, announce };
}

test('photos: a paired PC receives our profile photo and shows it', async () => {
  const { A, B, announce } = await photoPeers();
  const jpeg = Buffer.from('not-really-a-jpeg-but-bytes-are-bytes');
  const id = photoId(jpeg);
  assert.ok(A.engine.avatars.put(id, jpeg));
  await A.engine.setPhoto(id);
  assert.strictEqual(A.engine.snapshot().self.photo, id);
  // discovery restarts after the change and finds B again
  announce(A, B, '');
  for (let i = 0; i < 50 && !B.engine.avatars.has(id); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(B.engine.avatars.has(id), 'B stored the photo');
  assert.strictEqual(B.engine.snapshot().devices.find((d) => d.name === 'A').photo, id);
  // going back to a preset clears it from our announcement
  await A.engine.setPhoto(null);
  assert.strictEqual(A.engine.snapshot().self.photo, null);
  assert.strictEqual(A.engine._discoveryOpts().avatarHash, '');
  A.engine.stop(); B.engine.stop();
});

test('photos: never sent to a device whose app does not announce photo support (the phone app)', async () => {
  const { A, B, announce } = await photoPeers({ bSupportsPhotos: false });
  let sent = 0;
  const orig = A.engine.transfer.sendAvatar.bind(A.engine.transfer);
  A.engine.transfer.sendAvatar = (...a) => { sent++; return orig(...a); };
  const jpeg = Buffer.from('photo');
  const id = photoId(jpeg);
  A.engine.avatars.put(id, jpeg);
  await A.engine.setPhoto(id);
  announce(A, B, undefined);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(sent, 0);
  assert.ok(!B.engine.avatars.has(id));
  A.engine.stop(); B.engine.stop();
});

test('photos: a photo whose bytes do not match its id, or from an unpaired device, is ignored', async () => {
  const { A, B } = await photoPeers();
  const real = Buffer.from('real photo');
  const B_dev = A.engine.known.get('B');
  // wrong id for these bytes
  await A.engine.transfer.sendAvatar(B_dev.host, B_dev.port, photoId(Buffer.from('something else')), real, B_dev.fingerprint);
  // a stranger with its own key
  const stranger = new TransferService({ getReceiveDir: tmp });
  await stranger.sendAvatar('127.0.0.1', B.engine.transfer.port, photoId(real), real, B.engine.fingerprint).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(B.engine.snapshot().devices.find((d) => d.name === 'A').photo, null);
  assert.ok(!B.engine.avatars.has(photoId(real)));
  stranger.stop(); A.engine.stop(); B.engine.stop();
});

test('LAN scanner: announces the photo id, and tells photo-capable apps from older ones', async () => {
  const a = new LanScanner({ bindPort: 0, targetPort: 0 });
  const b = new LanScanner({ bindPort: 0, targetPort: 0 });
  const seen = new Promise((r) => b.once('up', r));
  await b.start({ name: 'B', avatarIndex: 1, port: 1, hosts: [] });
  b.targetPort = b.socket.address().port;
  await a.start({ name: 'A', avatarIndex: 2, port: 2, avatarHash: '0123456789abcdef', hosts: [] });
  a.targetPort = b.socket.address().port;
  a._send(a._packet('announce'), '127.0.0.1');
  const p = await seen;
  assert.strictEqual(p.avatarHash, '0123456789abcdef');
  // an older app's packet (no "ah") means: can't receive photos
  b._onMessage(Buffer.from(JSON.stringify({ app: 'onspot', v: 2, t: 'announce', id: 'old', name: 'Phone', port: 5, avatar: 3 })), { address: '127.0.0.2', port: 1 });
  assert.strictEqual(b.peers.get('old').info.avatarHash, undefined);
  a.stop(); b.stop();
});
