'use strict';
// AdbBridge: drives Google's adb tool (Android platform-tools) with argument arrays, never a shell
// string, and validates every serial / address / pairing code before use.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const SERIAL_RE = /^[\w.:@%\-[\]]{1,128}$/; // usb serials, ip:port, mDNS names (adb-XXXX._adb-tls-connect._tcp)
const HOSTPORT_RE = /^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]):(\d{1,5})$/;
const PAIR_CODE_RE = /^\d{6}$/;

const isSerial = (s) => typeof s === 'string' && SERIAL_RE.test(s);
const isHostPort = (s) => typeof s === 'string' && HOSTPORT_RE.test(s) && Number(s.split(':').pop()) <= 65535;

/** Places adb usually lives on Windows (and elsewhere). */
function adbCandidates(extra = []) {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const sdkRoots = [
    process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk'),
    path.join(os.homedir(), 'Android', 'Sdk'),
  ].filter(Boolean);
  const fromPath = String(process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, exe));
  return [
    ...extra.filter(Boolean),
    ...sdkRoots.map((r) => path.join(r, 'platform-tools', exe)),
    ...fromPath,
  ];
}

function findAdb(extra = []) {
  for (const p of adbCandidates(extra)) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

/** `adb devices -l` -> [{serial, state, usb, wifi, model, product, device, transportId}] */
function parseDevices(out) {
  const list = [];
  for (const line of String(out).split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting|no permissions|recovery|sideload|bootloader|host)\b(.*)$/);
    if (!m || line.startsWith('List of devices')) continue;
    const props = {};
    for (const kv of m[3].trim().split(/\s+/)) {
      const i = kv.indexOf(':');
      if (i > 0) props[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const serial = m[1];
    const wifi = HOSTPORT_RE.test(serial) || serial.includes('._adb-tls-connect.');
    list.push({
      serial, state: m[2], wifi, usb: !wifi && !serial.startsWith('emulator-'), emulator: serial.startsWith('emulator-'),
      model: (props.model || '').replace(/_/g, ' '), product: props.product || '', device: props.device || '',
      transportId: props.transport_id || '',
    });
  }
  return list;
}

/** `adb mdns services` -> [{name, kind:'connect'|'pairing', address}] */
function parseMdns(out) {
  const list = [];
  for (const line of String(out).split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+_adb-tls-(connect|pairing)\._tcp\.?\s+(\S+)\s*$/);
    if (m && isHostPort(m[3])) list.push({ name: m[1], kind: m[2], address: m[3] });
  }
  return list;
}

/** The phone's Wi-Fi address from `ip route` / `ip addr` output, or null. */
function parseWifiIp(out) {
  const s = String(out);
  const route = s.match(/dev\s+wlan\d+.*?\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})/);
  if (route) return route[1];
  const addr = s.match(/inet\s+(\d{1,3}(?:\.\d{1,3}){3})\/\d+.*\bwlan\d+/);
  return addr ? addr[1] : null;
}

class Adb {
  constructor(bin) {
    if (!bin) throw new Error('adb not found');
    this.bin = bin;
  }

  run(args, { serial, timeout = 20000, maxBuffer = 8 << 20 } = {}) {
    if (serial !== undefined && !isSerial(serial)) return Promise.reject(new Error('Bad device id'));
    const full = serial ? ['-s', serial, ...args] : args;
    return new Promise((resolve, reject) => {
      execFile(this.bin, full, { timeout, maxBuffer, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || stdout || err.message).trim().split(/\r?\n/).slice(-3).join(' ');
          reject(new Error(msg || 'adb failed'));
        } else resolve(String(stdout));
      });
    });
  }

  async version() { return (await this.run(['version'], { timeout: 8000 })).split(/\r?\n/)[1] || ''; }
  async devices() { return parseDevices(await this.run(['devices', '-l'], { timeout: 8000 })); }
  async mdns() {
    try { return parseMdns(await this.run(['mdns', 'services'], { timeout: 8000 })); } catch { return []; }
  }

  async pair(hostPort, code) {
    if (!isHostPort(hostPort)) throw new Error('Use the IP address and port shown on the phone, like 192.168.1.5:37123');
    if (!PAIR_CODE_RE.test(String(code))) throw new Error('The pairing code is 6 digits');
    const out = await this.run(['pair', hostPort, String(code)], { timeout: 30000 });
    if (!/Successfully paired/i.test(out)) throw new Error(out.trim() || 'Pairing failed');
    return out.trim();
  }

  async connect(hostPort) {
    if (!isHostPort(hostPort)) throw new Error('Use an address like 192.168.1.5:5555');
    const out = await this.run(['connect', hostPort], { timeout: 20000 });
    if (!/connected to/i.test(out) || /failed|cannot|unable/i.test(out)) throw new Error(out.trim() || 'Could not connect');
    return out.trim();
  }

  async disconnect(serial) {
    if (!isSerial(serial)) throw new Error('Bad device id');
    return this.run(['disconnect', serial], { timeout: 8000 });
  }

  /** Switches a USB phone to adb over Wi-Fi and connects to it. Returns the new serial. */
  async goWireless(serial) {
    const ip = parseWifiIp(await this.run(['shell', 'ip', 'route'], { serial })) || parseWifiIp(await this.run(['shell', 'ip', 'addr', 'show', 'wlan0'], { serial }));
    if (!ip) throw new Error('The phone is not on Wi-Fi');
    await this.run(['tcpip', '5555'], { serial });
    const target = `${ip}:5555`;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 700));
      try { await this.connect(target); return target; } catch { /* phone restarting adbd */ }
    }
    throw new Error(`Could not connect to ${target}`);
  }

  push(serial, local, remote) { return this.run(['push', local, remote], { serial, timeout: 10 * 60000 }); }
  install(serial, apk) { return this.run(['install', '-r', apk], { serial, timeout: 10 * 60000 }); }
  shell(serial, ...args) { return this.run(['shell', ...args], { serial }); }

  /** Forwards a free local TCP port to an abstract socket on the phone; returns the port. */
  async forward(serial, abstractName) {
    if (!/^[\w.-]{1,100}$/.test(abstractName)) throw new Error('bad socket name');
    const out = await this.run(['forward', 'tcp:0', `localabstract:${abstractName}`], { serial, timeout: 10000 });
    const port = Number(out.trim().split(/\s+/).pop());
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('adb forward failed');
    return port;
  }

  removeForward(serial, port) {
    return this.run(['forward', '--remove', `tcp:${Number(port)}`], { serial, timeout: 5000 }).catch(() => {});
  }

  /** Long-running `adb shell` process (the agent). */
  spawnShell(serial, args) {
    if (!isSerial(serial)) throw new Error('Bad device id');
    return spawn(this.bin, ['-s', serial, 'shell', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }
}

module.exports = { Adb, findAdb, adbCandidates, parseDevices, parseMdns, parseWifiIp, isSerial, isHostPort };
