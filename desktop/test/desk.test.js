'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const crypto = require('crypto');
const P = require('../src/core/desk-protocol');
const { parseDevices, parseMdns, parseWifiIp, isSerial, isHostPort } = require('../src/core/adb');
const { DeskSession, explainAgentFailure, AGENT_VERSION } = require('../src/core/desk-session');
const H264 = require('../src/renderer/desk/h264');
const tls = require('tls');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { parseNotifications, NotificationTracker } = require('../src/core/desk-notify');

test('frames survive arbitrary chunking', () => {
  const frames = [P.jsonFrame({ a: 1 }), P.frame(P.KIND.INPUT, Buffer.from([1, 2, 3])), P.frame(P.KIND.KEY, Buffer.alloc(70000, 7))];
  const all = Buffer.concat(frames);
  for (const step of [1, 3, 7, 4096, all.length]) {
    const got = [];
    const parser = new P.FrameParser((k, p) => got.push([k, Buffer.from(p)]));
    for (let i = 0; i < all.length; i += step) parser.push(all.subarray(i, i + step));
    assert.equal(got.length, 3);
    assert.deepEqual(JSON.parse(got[0][1]), { a: 1 });
    assert.equal(got[1][0], P.KIND.INPUT);
    assert.equal(got[2][1].length, 70000);
  }
});

test('oversized frame is refused', () => {
  const parser = new P.FrameParser(() => {});
  const head = Buffer.alloc(5);
  head[0] = 1;
  head.writeUInt32BE(P.MAX_FRAME + 1, 1);
  assert.throws(() => parser.push(head), /too large/);
});

test('handshake layout', () => {
  const t = crypto.randomBytes(32);
  assert.deepEqual(P.handshake(t, P.LINK.CONTROL), Buffer.concat([t, Buffer.from([0])]));
  assert.deepEqual(P.handshake(t, P.LINK.MEDIA, 0x0102), Buffer.concat([t, Buffer.from([1, 1, 2])]));
  assert.throws(() => P.handshake(Buffer.alloc(5), 0));
});

test('touch message layout matches the agent parser', () => {
  const b = P.touch(7, { action: P.TOUCH.MOVE, pointer: 3, tool: P.TOOL.PEN, x: 1, y: 0.5, pressure: 0.25, buttons: 1, actionButton: 2 });
  assert.equal(b.length, 14);
  assert.equal(b[0], P.INPUT.TOUCH);
  assert.equal(b.readUInt16BE(1), 7);
  assert.deepEqual([b[3], b[4], b[5]], [2, 3, 2]);
  assert.equal(b.readUInt16BE(6), 65535);
  assert.equal(b.readUInt16BE(8), 32768);
  assert.equal(b.readUInt16BE(10), Math.round(0.25 * 65535));
  assert.deepEqual([b[12], b[13]], [1, 2]);
  // out of range positions are clamped
  assert.equal(P.touch(1, { action: 0, x: 3, y: -1 }).readUInt16BE(6), 65535);
});

test('scroll, key and text messages', () => {
  const s = P.scroll(2, 0, 1, -1.5, 2);
  assert.equal(s.length, 11);
  assert.equal(s.readInt16BE(7), -384);
  assert.equal(s.readInt16BE(9), 512);
  const k = P.key(2, true, 66, P.META.CTRL, 1);
  assert.deepEqual([k[0], k[3], k.readUInt16BE(4), k.readUInt32BE(6), k.readUInt16BE(10)], [P.INPUT.KEY, 0, 66, 0x3000, 1]);
  assert.equal(P.key(2, false, 66)[3], 1);
  const t = P.text(2, 'héllo 👋');
  assert.equal(t.readUInt16BE(3), Buffer.byteLength('héllo 👋'));
  assert.equal(t.subarray(5).toString('utf8'), 'héllo 👋');
});

test('keyboard: typing goes as text, shortcuts as keycodes', () => {
  const ev = (o) => ({ type: 'down', repeat: false, shift: false, ctrl: false, alt: false, meta: false, altGraph: false, ...o });
  const [a] = P.keyboard(1, ev({ code: 'KeyA', key: 'A', shift: true }));
  assert.equal(a[0], P.INPUT.TEXT);
  assert.equal(a.subarray(5).toString(), 'A');
  assert.deepEqual(P.keyboard(1, ev({ type: 'up', code: 'KeyA', key: 'a' })), []);
  const [c] = P.keyboard(1, ev({ code: 'KeyC', key: 'c', ctrl: true }));
  assert.equal(c[0], P.INPUT.KEY);
  assert.equal(c.readUInt16BE(4), 31);
  assert.equal(c.readUInt32BE(6), P.META.CTRL);
  const [enter] = P.keyboard(1, ev({ code: 'Enter', key: 'Enter' }));
  assert.equal(enter.readUInt16BE(4), 66);
  // AltGr (Ctrl+Alt on Windows) still types the character
  const [euro] = P.keyboard(1, ev({ code: 'KeyE', key: '€', ctrl: true, alt: true, altGraph: true }));
  assert.equal(euro[0], P.INPUT.TEXT);
  assert.deepEqual(P.keyboard(1, ev({ code: 'ShiftLeft', key: 'Shift' })), []);
  assert.deepEqual(P.keyboard(1, ev({ code: 'Unknown', key: 'Unidentified' })), []);
  assert.equal(P.KEYCODES.KeyZ, 54);
  assert.equal(P.KEYCODES.Digit9, 16);
  assert.equal(P.KEYCODES.F12, 142);
});

test('adb devices parser', () => {
  const out = [
    'List of devices attached',
    'R58M123ABC             device usb:1-1 product:beyond1 model:SM_G973F device:beyond1q transport_id:1',
    '192.168.1.5:5555       device product:panther model:Pixel_7 device:panther transport_id:2',
    'emulator-5554          device product:sdk_gphone64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:5',
    'adb-XYZ-abc._adb-tls-connect._tcp device product:x model:Nord device:n transport_id:6',
    'ZY22 unauthorized usb:1-2 transport_id:3',
    '',
  ].join('\r\n');
  const d = parseDevices(out);
  assert.equal(d.length, 5);
  assert.deepEqual([d[0].usb, d[0].wifi, d[0].model], [true, false, 'SM G973F']);
  assert.deepEqual([d[1].wifi, d[1].usb], [true, false]);
  assert.equal(d[2].emulator, true);
  assert.equal(d[3].wifi, true);
  assert.equal(d[4].state, 'unauthorized');
});

test('adb mdns and wifi ip parsers', () => {
  const m = parseMdns('List of discovered mdns services\nadb-R58-xyz\t_adb-tls-connect._tcp\t192.168.1.5:37811\nadb-R58-xyz\t_adb-tls-pairing._tcp.\t192.168.1.5:41235\nbad line\n');
  assert.deepEqual(m, [{ name: 'adb-R58-xyz', kind: 'connect', address: '192.168.1.5:37811' }, { name: 'adb-R58-xyz', kind: 'pairing', address: '192.168.1.5:41235' }]);
  assert.equal(parseWifiIp('192.168.1.0/24 dev wlan0 proto kernel scope link src 192.168.1.42 \n'), '192.168.1.42');
  assert.equal(parseWifiIp('10.0.0.0/8 dev rmnet0 src 10.1.1.1'), null);
});

test('adb input validation', () => {
  assert.ok(isSerial('emulator-5554'));
  assert.ok(isSerial('192.168.1.5:5555'));
  assert.ok(!isSerial('a b'));
  assert.ok(!isSerial('x;rm -rf'));
  assert.ok(isHostPort('192.168.1.5:37123'));
  assert.ok(!isHostPort('192.168.1.5'));
  assert.ok(!isHostPort('192.168.1.5:99999'));
});

test('codec string comes from the SPS', () => {
  const config = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x29, 0x8d, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80]);
  assert.equal(H264.codecString(config), 'avc1.42c029');
  assert.deepEqual(H264.nalUnits(config).map((u) => u.type), [7, 8]);
  assert.equal(H264.codecString(Buffer.from([0, 0, 1, 0x68, 1, 2])), null);
});

test('agent failures are explained', () => {
  assert.match(explainAgentFailure('java.lang.SecurityException: Injecting input events requires the caller (or the source of the instrumentation, if any) to have the INJECT_EVENTS permission.'), /Xiaomi/);
  assert.match(explainAgentFailure(''), /stopped/);
});

/** A stand-in for the phone agent that speaks ODP/1 on localhost. */
function fakeAgent(token) {
  const seen = { inputs: [], requests: [] };
  const server = net.createServer((s) => {
    let buf = Buffer.alloc(0);
    let state = 'hs';
    let parser = null;
    s.on('data', (c) => {
      if (state === 'hs') {
        buf = Buffer.concat([buf, c]);
        if (buf.length < 33) return;
        if (token && !buf.subarray(0, 32).equals(token)) { s.destroy(); return; }
        if (buf[32] === P.LINK.AUDIO) {
          state = 'media';
          s.write(P.frame(P.KIND.AUDIO_FORMAT, Buffer.from(JSON.stringify({ codec: 'opus', rate: 48000, channels: 2 }))));
          const h = Buffer.alloc(8); h.writeBigUInt64BE(20000n);
          s.write(P.frame(P.KIND.AUDIO_OPUS, Buffer.concat([h, Buffer.from([0xfc, 1, 2])])));
          return;
        }
        if (buf[32] === P.LINK.MEDIA) {
          state = 'media';
          const fmt = Buffer.from(JSON.stringify({ w: 640, h: 360, dpi: 160, display: 5 }));
          s.write(P.frame(P.KIND.FORMAT, fmt));
          const video = (kind, data) => { const h = Buffer.alloc(8); h.writeBigUInt64BE(1234n); return P.frame(kind, Buffer.concat([h, data])); };
          s.write(video(P.KIND.CONFIG, Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x29])));
          s.write(video(P.KIND.KEY, Buffer.from([0, 0, 0, 1, 0x65, 9, 9])));
          return;
        }
        state = 'control';
        parser = new P.FrameParser((kind, payload) => {
          if (kind === P.KIND.INPUT) { seen.inputs.push(Buffer.from(payload)); return; }
          const req = JSON.parse(payload);
          seen.requests.push(req);
          const reply = (o) => s.write(P.jsonFrame({ id: req.id, ...o }));
          if (req.op === 'hello') reply({ ok: true, result: { model: 'Fake', sdk: 34, release: '14', caps: {} } });
          else if (req.op === 'display.create') reply({ ok: true, result: { handle: 1, display: 5, w: req.w, h: req.h, dpi: req.dpi } });
          else if (req.op === 'boom') reply({ ok: false, error: 'nope' });
          else if (req.op === 'direct.listen') {
            const key = crypto.createPrivateKey({ key: Buffer.from(req.key, 'base64'), format: 'der', type: 'pkcs8' });
            const certDer = seen.wrongCert || Buffer.from(req.cert, 'base64');
            const cert = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
            const pem = (k) => k.export({ type: 'pkcs8', format: 'pem' });
            const ds = tls.createServer({ key: pem(seen.wrongKey || key), cert }, (c) => { seen.directLinks = (seen.directLinks || 0) + 1; (seen.directSockets ||= []).push(c); server.emit('connection', c); });
            ds.on('connection', (raw) => (seen.rawSockets ||= []).push(raw));
            ds.unref();
            ds.listen(0, '127.0.0.1', () => { seen.directServer = ds; reply({ ok: true, result: { port: ds.address().port, addresses: ['127.0.0.1'] } }); });
          }
          else if (req.op === 'silent') { /* never answers */ }
          else reply({ ok: true });
          if (req.op === 'hello') s.write(P.jsonFrame({ event: 'clipboard', text: 'from phone' }));
        });
        const rest = buf.subarray(33);
        if (rest.length) parser.push(rest);
        return;
      }
      if (state === 'control') parser.push(c);
    });
    s.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen })));
}

test('session talks to an agent: requests, events, input, media', async () => {
  const token = crypto.randomBytes(32);
  const agent = await fakeAgent(token);
  const s = new DeskSession({ adb: null, serial: 'x' });
  const events = [];
  s.on('event', (e) => events.push(e));
  const hello = await s.attach(agent.port, token);
  assert.equal(hello.model, 'Fake');
  const d = await s.request('display.create', { w: 640, h: 360, dpi: 160 });
  assert.deepEqual(d, { handle: 1, display: 5, w: 640, h: 360, dpi: 160 });
  await assert.rejects(s.request('boom'), /nope/);
  await assert.rejects(s.request('silent', {}, 100), /did not answer/);

  s.input(P.key(1, true, 3));
  const media = await s.openMedia(1);
  const got = await new Promise((resolve) => {
    const items = [];
    media.on('format', (f) => items.push(['format', f]));
    media.on('video', (v) => { items.push(['video', v]); if (items.length === 3) resolve(items); });
  });
  assert.deepEqual(got[0], ['format', { w: 640, h: 360, dpi: 160, display: 5 }]);
  assert.equal(got[1][1].config, true);
  assert.equal(got[2][1].key, true);
  assert.equal(got[2][1].pts, 1234);
  assert.deepEqual([...got[2][1].data], [0, 0, 0, 1, 0x65, 9, 9]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(agent.seen.inputs.length, 1);
  assert.equal(agent.seen.inputs[0].readUInt16BE(4), 3);
  assert.deepEqual(events, [{ event: 'clipboard', text: 'from phone' }]);

  const closed = new Promise((r) => s.once('closed', r));
  s.stop();
  await closed;
  await assert.rejects(s.request('hello'), /Not connected/);
  agent.server.close();
});

test('session refuses a wrong token', async () => {
  const agent = await fakeAgent(crypto.randomBytes(32));
  const s = new DeskSession({ adb: null, serial: 'x' });
  await assert.rejects(s.attach(agent.port, crypto.randomBytes(32)));
  agent.server.close();
});

test('HEVC codec string from an escaped SPS', () => {
  // VPS-less config with just an SPS: header 42 01, then PTL (with emulation-prevention bytes).
  const sps = [0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x00, 0xb0, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x5d, 0xa0, 0x02];
  const buf = Buffer.from([0, 0, 0, 1, ...sps]);
  assert.equal(H264.hevcCodecString(buf), 'hev1.1.6.L93.B0');
  assert.equal(H264.codecFor('h265', buf), 'hev1.1.6.L93.B0');
  assert.equal(H264.codecFor('h264', Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0, 0x28])), 'avc1.640028');
});

const DUMP = [
  'NotificationRecord(0x01: pkg=com.whatsapp user=UserHandle{0} id=1 tag=null importance=4 key=0|com.whatsapp|1|null|10123: Notification(channel=msg flags=0x0))',
  'flags=0', 'when=1700000000000/1700000000000', 'android.title=String (Amma)', 'android.text=String (Dinner is ready (come down))',
  'NotificationRecord(0x02: pkg=com.spotify user=UserHandle{0} id=2 tag=media key=0|com.spotify|2|media|10200: Notification(channel=p))',
  'flags=ONGOING_EVENT|FOREGROUND_SERVICE', 'when=1700000000001/1', 'android.title=String (Now playing)',
  'NotificationRecord(0x03: pkg=com.android.server.wm key=0|android|0|AlertWindowNotification - com.x|1000: Notification(channel=a))',
  'flags=0', 'when=5/5', 'android.title=SpannableString (Long)', 'android.text=String (short)', 'android.bigText=String (much longer text here)',
].join('\n');

test('notification dump parsing', () => {
  const list = parseNotifications(DUMP);
  assert.equal(list.length, 3);
  assert.deepEqual(list[0], { key: '0|com.whatsapp|1|null|10123', pkg: 'com.whatsapp', title: 'Amma', text: 'Dinner is ready (come down)', when: 1700000000000, quiet: false });
  assert.equal(list[1].quiet, true);
  assert.equal(list[2].key, '0|android|0|AlertWindowNotification - com.x|1000');
  assert.equal(list[2].text, 'much longer text here');
  assert.equal(parseNotifications('NotificationRecord(0x9: pkg=a key=k: Notification(x))\nflags=66').at(0).quiet, true); // 0x40 + 0x2
});

test('notification tracker: baseline first, then only new or changed ones', () => {
  const t = new NotificationTracker();
  assert.deepEqual(t.update(DUMP), []);
  assert.deepEqual(t.update(DUMP), []);
  const more = DUMP.replace('Dinner is ready (come down)', 'Where are you?').replace('when=1700000000000/', 'when=1700000000900/');
  const fresh = t.update(more + '\nNotificationRecord(0x4: pkg=com.gm key=0|com.gm|4|null|1: Notification(c))\nflags=0\nwhen=9/9\nandroid.title=String (New mail)');
  assert.deepEqual(fresh.map((n) => n.title), ['Amma', 'New mail']);
});

test('session: phone sound link', async () => {
  const token = crypto.randomBytes(32);
  const agent = await fakeAgent(token);
  const s = new DeskSession({ adb: null, serial: 'x' });
  await s.attach(agent.port, token);
  const audio = await s.openAudio();
  const got = await new Promise((resolve) => {
    const items = [];
    audio.on('format', (f) => items.push(f));
    audio.on('packet', (p) => { items.push(p); resolve(items); });
  });
  assert.deepEqual(got[0], { codec: 'opus', rate: 48000, channels: 2 });
  assert.equal(got[1].type, 'opus');
  assert.equal(got[1].pts, 20000);
  assert.deepEqual([...got[1].data], [0xfc, 1, 2]);
  s.stop();
  agent.server.close();
});

test('session: direct TLS link is pinned to the session certificate', async () => {
  const token = crypto.randomBytes(32);
  const agent = await fakeAgent(token);
  const s = new DeskSession({ adb: null, serial: 'x' });
  await s.attach(agent.port, token);
  assert.equal(await s.enableDirect('127.0.0.1'), true);
  const media = await s.openMedia(1);
  const fmt = await new Promise((resolve) => media.on('format', resolve));
  assert.equal(fmt.display, 5);
  assert.ok(s.direct, 'media stayed on the direct link');
  assert.ok(agent.seen.directLinks >= 1);
  s.stop();
  for (const c of agent.seen.rawSockets || []) c.destroy();
  agent.seen.directServer.close();
  agent.server.close();

  // A phone presenting any other certificate is refused, and media falls back to the adb path.
  const agent2 = await fakeAgent(token);
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  agent2.seen.wrongKey = other.privateKey;
  agent2.seen.wrongCert = require('../src/core/identity').selfSignedCertificate(other.privateKey, other.publicKey);
  const s2 = new DeskSession({ adb: null, serial: 'x' });
  await s2.attach(agent2.port, token);
  assert.equal(await s2.enableDirect('127.0.0.1'), false);
  assert.equal(s2.direct, undefined);
  s2.stop();
  for (const c of agent2.seen.rawSockets || []) c.destroy();
  agent2.seen.directServer.close();
  agent2.server.close();
});

function fakeAdb(agentPort, appVersion) {
  const calls = { pushed: false, classpaths: [] };
  const adb = {
    shell: async (_s, ...args) => (args.join(' ') === 'pm path com.beyondzero.onspot' && appVersion ? 'package:/data/app/~~x/com.beyondzero.onspot-y==/base.apk\n' : ''),
    push: async () => { calls.pushed = true; },
    forward: async () => agentPort,
    removeForward: async () => {},
    spawnShell: (_s, args) => {
      const cp = args[0].replace('CLASSPATH=', '');
      calls.classpaths.push(cp);
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.kill = () => { proc.exitCode = 0; };
      const version = cp.endsWith('base.apk') ? appVersion : AGENT_VERSION;
      setImmediate(() => proc.stdout.write(`ONSPOT-DESK READY ${version}\n`));
      return proc;
    },
  };
  return { adb, calls };
}

test('session start: uses the agent inside the OnSpot app when it is the same version', async () => {
  const agent = await fakeAgent(null);
  const { adb, calls } = fakeAdb(agent.port, AGENT_VERSION);
  const s = new DeskSession({ adb, serial: 'x', agentJar: 'jar' });
  await s.start();
  assert.equal(s.agentSource, 'app');
  assert.equal(calls.pushed, false);
  s.stop();
  agent.server.close();
});

test('session start: falls back to pushing the agent when the app has an older one', async () => {
  const agent = await fakeAgent(null);
  const { adb, calls } = fakeAdb(agent.port, '5');
  const s = new DeskSession({ adb, serial: 'x', agentJar: 'jar' });
  await s.start();
  assert.equal(s.agentSource, 'pushed');
  assert.equal(calls.pushed, true);
  assert.deepEqual(calls.classpaths.map((c) => c.split('/').pop()), ['base.apk', 'onspot-desk-agent.jar']);
  s.stop();
  agent.server.close();
});
