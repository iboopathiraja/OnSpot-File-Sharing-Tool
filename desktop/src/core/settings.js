'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

/** Writes via a temp file + rename so a crash mid-write can't leave a truncated file behind. */
function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/** Reads JSON; a corrupt file is moved aside (not silently replaced) and null is returned. */
function readJson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; } // first run
  try { return JSON.parse(raw); } catch (e) {
    console.error(`${path.basename(file)} is corrupt, starting fresh`, e.message);
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
    return null;
  }
}

class Settings {
  constructor(dir, defaults = {}) {
    this.file = path.join(dir, 'settings.json');
    this.data = { ...defaults, ...(readJson(this.file) || {}) };
  }

  get(k) { return this.data[k]; }

  all() { return { ...this.data }; }

  set(patch) {
    Object.assign(this.data, patch);
    try {
      writeFileAtomic(this.file, JSON.stringify(this.data, null, 2));
    } catch (e) { console.error('settings save failed', e); }
  }
}

const defaultsFor = (downloads) => ({
  deviceName: os.hostname(),
  avatarIndex: 1 + Math.floor(Math.random() * 11),
  customAvatar: null, // id of this PC's own profile photo (userData\avatars), or null for the preset
  receiveDir: path.join(downloads, 'OnSpot'),
  onboarded: false,
  startWithWindows: false,
  startMinimized: true,
  connectionMode: 'wifi', // 'wifi' = whole network, 'hotspot' = direct hotspot link
  networkInterface: 'auto',
  pairedDevices: {}, // certificate fingerprint -> { name, pairedAt }: the only devices that may send to us
  clipboardPeers: {}, // device name -> { fp }: the paired key clipboard sync was approved with
  clipboardPaused: false, // one switch to stop clipboard sync with everyone
  clipboardImages: false, // also send copied images (screenshots) to synced devices, as PNG files
  clipboardSkipSensitive: true, // never sync what password managers mark as secret
});

module.exports = { Settings, defaultsFor, writeFileAtomic, readJson };
