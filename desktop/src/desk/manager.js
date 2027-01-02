'use strict';
// OnSpot Desk in Electron: the phone hub (main window) and the desk windows (desktop, app and
// mirror windows). Phone links live in src/core/desk-session.js; this file owns windows, IPC,
// sound routing, clipboard, notifications, files and recordings.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { BrowserWindow, ipcMain, dialog, clipboard, nativeImage, Menu, Notification, screen, shell, app, nativeTheme, systemPreferences } = require('electron');
const { Adb, findAdb, isSerial } = require('../core/adb');
const { DeskSession } = require('../core/desk-session');
const { NotificationTracker } = require('../core/desk-notify');
const P = require('../core/desk-protocol');

const AGENT_JAR_SRC = path.join(__dirname, 'agent', 'onspot-desk-agent.jar');
const PKG_RE = /^[A-Za-z0-9_.]{1,200}$/;
const ACTIVITY_RE = /^[A-Za-z0-9_.$]{1,200}$/;

const DEFAULTS = Object.freeze({
  scale: 1, // display density multiplier (Compact .85, Default 1, Large 1.25, Larger 1.5)
  quality: 'balanced', // saver | balanced | high | ultra
  fps: 60, // 30 | 60 | 90 | 120
  codec: 'h264', // h264 | h265 (used when both the phone and this PC support it)
  mouse: 'touch', // touch | mouse
  rightClick: 'back', // back | menu
  clipboard: true,
  sound: true, // play the phone's sound on this PC
  notify: true, // phone notifications as Windows notifications
  keepAwake: true, // keep the phone working while connected
  screenOff: false, // turn the phone's own screen off when a desktop opens
  direct: true, // encrypted direct Wi-Fi link for video and sound (Wi-Fi phones)
  freeform: false, // Android desktop mode (freeform windows)
  pinned: {}, // serial -> [pkg]
  adbPath: null,
});
const BITRATE = { saver: 4e6, balanced: 8e6, high: 16e6, ultra: 24e6 };
const MIRROR_BOX = { saver: 1280, balanced: 1600, high: 1920, ultra: 2400 };
const backdrop = require('../backdrop');
const solidDesk = (dark) => (dark ? '#1c1f26' : '#eef1f6');
const TITLE_H = 44;

function accentColor() {
  try {
    const a = process.platform === 'win32' ? systemPreferences.getAccentColor() : '';
    return /^[0-9a-f]{6}/i.test(a) ? `#${a.slice(0, 6)}` : null;
  } catch { return null; }
}
const theme = () => ({ dark: nativeTheme.shouldUseDarkColors, accent: accentColor(), mica: backdrop.micaActive() });

let ctx = null; // { settings, icon, mainWindow() }
let adb = null;
const sessions = new Map(); // serial -> { session, starting, apps, closeTimer, audio, notifyTimer, notes }
const windows = new Map(); // webContents.id -> { win, serial, kind, pkg, label, handle, display, media, rec }
const liveToasts = new Set();
let clipTimer = null;
let lastClip = null;

const opts = () => ({ ...DEFAULTS, ...(ctx.settings.get('desk') || {}) });
function saveOpts(patch) { ctx.settings.set({ desk: { ...opts(), ...patch } }); }
const errText = (e) => String((e && e.message) || e);
const live = (s) => s && s.session && !s.session.closed;
const windowsOf = (serial) => [...windows.values()].filter((w) => w.serial === serial);

function getAdb() {
  const custom = opts().adbPath;
  const bin = findAdb(custom ? [custom] : []);
  if (!bin) { adb = null; return null; }
  if (!adb || adb.bin !== bin) adb = new Adb(bin);
  return adb;
}

/** The agent jar must be a real file for adb (not inside app.asar). */
function agentJarPath() {
  const dest = path.join(app.getPath('userData'), 'desk', 'onspot-desk-agent.jar');
  const src = fs.readFileSync(AGENT_JAR_SRC);
  let same = false;
  try { same = fs.readFileSync(dest).equals(src); } catch { /* first time */ }
  if (!same) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, src); }
  return dest;
}

// ---- sessions ------------------------------------------------------------------------------------
async function sessionFor(serial) {
  if (!isSerial(serial)) throw new Error('Bad device id');
  let s = sessions.get(serial);
  if (live(s)) { clearTimeout(s.closeTimer); return s.session; }
  if (s && s.starting) return s.starting;
  const a = getAdb();
  if (!a) throw new Error('adb was not found on this PC');
  const session = new DeskSession({ adb: a, serial, agentJar: agentJarPath() });
  s = { session: null, starting: null, apps: null, closeTimer: null, audio: null, notifyTimer: null };
  sessions.set(serial, s);
  setTimeout(notifyHub, 0); // show "Connecting…" right away
  s.starting = (async () => {
    try {
      await session.start();
    } catch (e) {
      sessions.delete(serial);
      session.stop();
      throw e;
    }
    const o = opts();
    session.on('event', (e) => onPhoneEvent(serial, e));
    session.on('closed', (reason) => {
      clearInterval(s.notifyTimer);
      if (sessions.get(serial) === s) sessions.delete(serial);
      for (const w of windowsOf(serial)) sendTo(w, 'desk:ended', reason);
      updateClipboardWatch();
      notifyHub();
    });
    if (o.freeform && session.info && session.info.caps && !session.info.caps.freeform) session.request('freeform.set', { on: true }).catch(() => {});
    if (o.keepAwake) session.request('awake', { on: true }).catch(() => {});
    // Wi-Fi phone: video and sound over an encrypted direct link instead of the adb tunnel.
    const ip = (serial.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/) || [])[1];
    if (o.direct && ip) await session.enableDirect(ip).catch(() => false);
    s.session = session;
    s.startedAt = Date.now();
    s.starting = null;
    if (o.notify) startNotifications(serial);
    updateClipboardWatch();
    notifyHub();
    return session;
  })();
  return s.starting;
}

/** No window uses this phone any more: stop the agent after a short grace period. */
function releaseSessionLater(serial) {
  const s = sessions.get(serial);
  if (!live(s) || windowsOf(serial).length) return;
  clearTimeout(s.closeTimer);
  s.closeTimer = setTimeout(() => { if (!windowsOf(serial).length) s.session.stop(); }, 45000);
}

function onPhoneEvent(serial, e) {
  if (e.event === 'clipboard' && typeof e.text === 'string' && opts().clipboard) {
    lastClip = e.text;
    clipboard.writeText(e.text);
  } else if (e.event === 'audio' && e.error) {
    const s = sessions.get(serial);
    if (s) s.audioFailed = true;
    for (const w of windowsOf(serial)) sendTo(w, 'desk:toast', `Phone sound isn’t available: ${e.error}`);
  }
}

/** Copies on the PC go to every connected phone (Electron has no clipboard event, so we poll). */
function updateClipboardWatch() {
  const any = [...sessions.values()].some(live);
  if (any && opts().clipboard && !clipTimer) {
    lastClip = clipboard.readText();
    clipTimer = setInterval(() => {
      const t = clipboard.readText();
      if (!t || t === lastClip) return;
      lastClip = t;
      if (Buffer.byteLength(t) > 256 * 1024) return;
      for (const s of sessions.values()) if (live(s)) s.session.request('clipboard.set', { text: t }).catch(() => {});
    }, 800);
  } else if ((!any || !opts().clipboard) && clipTimer) {
    clearInterval(clipTimer);
    clipTimer = null;
  }
}

// ---- sound -------------------------------------------------------------------------------------------
// One audio link per phone, played by one of its windows (the "owner"). Closing the link hands the
// sound back to the phone's speaker.
function audioOwner(serial) {
  const s = sessions.get(serial);
  const ws = windowsOf(serial).filter((w) => w.handle);
  if (!ws.length) return null;
  if (s.audio && s.audio.owner && ws.includes(s.audio.owner)) return s.audio.owner;
  const owner = ws.find((w) => w.win.isFocused()) || ws[0];
  if (s.audio) {
    s.audio.owner = owner;
    if (s.audio.format) sendTo(owner, 'desk:audio-format', s.audio.format);
    if (s.audio.config) sendTo(owner, 'desk:audio', s.audio.config);
  }
  return owner;
}

async function updateAudio(serial) {
  const s = sessions.get(serial);
  if (!live(s)) return;
  const want = opts().sound && !s.audioFailed && windowsOf(serial).some((w) => w.handle);
  if (want && !s.audio) {
    s.audio = { link: null, owner: null, format: null, config: null };
    try {
      const link = await s.session.openAudio();
      if (!s.audio) { link.close(); return; }
      s.audio.link = link;
      link.on('format', (f) => { s.audio.format = f; const o = audioOwner(serial); if (o) sendTo(o, 'desk:audio-format', f); });
      link.on('packet', (p) => {
        if (p.type === 'config') s.audio.config = p;
        const o = audioOwner(serial);
        if (o) sendTo(o, 'desk:audio', p);
      });
      link.on('close', () => { if (s.audio && s.audio.link === link) s.audio = null; notifyHub(); });
      notifyHub();
    } catch {
      s.audio = null;
    }
  } else if (!want && s.audio) {
    if (s.audio.link) s.audio.link.close();
    s.audio = null;
  }
}

// ---- notifications -------------------------------------------------------------------------------------
function startNotifications(serial) {
  const s = sessions.get(serial);
  if (!s || s.notifyTimer) return;
  const tracker = new NotificationTracker();
  const poll = async () => {
    if (!live(s) || !opts().notify) return;
    const dump = await s.session.request('notifications.dump', {}, 15000).catch(() => null);
    if (dump == null) return;
    const fresh = tracker.update(dump);
    if (fresh.length && !s.apps) await appsFor(serial).catch(() => {});
    for (const n of fresh.slice(-3)) showPhoneNotification(serial, n);
    if (fresh.length) {
      s.notes = [...fresh.reverse().map((n) => ({ key: n.key, pkg: n.pkg, title: n.title, text: n.text, when: n.when || Date.now() })),
        ...(s.notes || []).filter((x) => !fresh.some((n) => n.key === x.key))].slice(0, 30);
      for (const w of windowsOf(serial)) sendTo(w, 'desk:notes', s.notes);
    }
  };
  poll();
  s.notifyTimer = setInterval(poll, 4000);
}

function showPhoneNotification(serial, n) {
  if (!Notification.isSupported()) return;
  const a = findApp(serial, n.pkg);
  const label = a ? a.label : n.pkg;
  const icon = a && a.icon ? nativeImage.createFromDataURL(a.icon) : nativeImage.createFromPath(ctx.icon);
  const note = new Notification({
    title: n.title ? `${n.title}` : label,
    subtitle: label,
    body: `${n.text || ''}${n.title ? `\n${label} · phone` : ''}`.trim(),
    icon,
    silent: false,
  });
  liveToasts.add(note);
  const forget = () => liveToasts.delete(note);
  note.on('click', () => {
    forget();
    if (a) openWindow(serial, { kind: 'app', pkg: a.pkg });
  });
  note.on('close', forget);
  note.show();
  setTimeout(forget, 10 * 60 * 1000).unref();
}

// ---- apps ------------------------------------------------------------------------------------------
function iconDir() { return path.join(app.getPath('userData'), 'desk', 'icons'); }
const iconFile = (a) => path.join(iconDir(), `${a.pkg}-${a.version || 0}.png`);

/** Launchable apps with icons (data URLs), icons cached on disk per app version. */
async function appsFor(serial, refresh = false) {
  const session = await sessionFor(serial);
  const s = sessions.get(serial);
  if (s.apps && !refresh) return s.apps;
  const list = (await session.request('apps.list', {}, 60000)).filter((a) => PKG_RE.test(a.pkg));
  const missing = [];
  for (const a of list) {
    try { a.icon = `data:image/png;base64,${fs.readFileSync(iconFile(a)).toString('base64')}`; } catch { missing.push(a); }
  }
  for (let i = 0; i < missing.length; i += 40) {
    const batch = missing.slice(i, i + 40);
    const icons = await session.request('apps.icons', { packages: batch.map((a) => a.pkg), size: 96 }, 60000).catch(() => ({}));
    fs.mkdirSync(iconDir(), { recursive: true });
    for (const a of batch) {
      const b64 = icons[a.pkg];
      if (typeof b64 !== 'string') continue;
      a.icon = `data:image/png;base64,${b64}`;
      try { fs.writeFileSync(iconFile(a), Buffer.from(b64, 'base64')); } catch { /* cache only */ }
    }
  }
  list.sort((x, y) => String(x.label).localeCompare(String(y.label)));
  s.apps = list;
  return list;
}

function findApp(serial, pkg) {
  const s = sessions.get(serial);
  return s && s.apps ? s.apps.find((a) => a.pkg === pkg) : null;
}

const pinnedFor = (serial) => (opts().pinned[serial] || []).filter((p) => PKG_RE.test(p));
function setPinned(serial, pkg, on) {
  const pinned = { ...opts().pinned };
  const list = (pinned[serial] || []).filter((p) => p !== pkg);
  if (on) list.push(pkg);
  pinned[serial] = list.slice(0, 30);
  saveOpts({ pinned });
}

// ---- desk windows --------------------------------------------------------------------------------
/** Window sizes the user chose, per kind (desktop / mirror) and per app. */
function savedBounds(key) {
  const b = (opts().bounds || {})[key];
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return null;
  const onScreen = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 80;
  });
  return onScreen ? b : null;
}
function saveBounds(key, b) {
  const all = { ...(opts().bounds || {}) };
  all[key] = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: !!b.maximized };
  const keys = Object.keys(all);
  if (keys.length > 60) delete all[keys[0]];
  saveOpts({ bounds: all });
}
/**
 * First-time sizes: the desktop as a 16:10 screen filling most of the monitor; app and mirror
 * windows shaped like a phone (about 9:19.5), as tall as the monitor comfortably allows.
 */
function defaultBounds(kind, work) {
  let width, height;
  if (kind === 'desktop') {
    width = Math.min(Math.round(work.width * 0.86), Math.round(((work.height * 0.86) - TITLE_H - 64) * 1.6));
    height = Math.round(width / 1.6) + TITLE_H + 64;
  } else {
    height = Math.round(Math.min(work.height * 0.88, 960));
    width = Math.max(380, Math.round((height - TITLE_H) * 0.47));
  }
  return { width, height, x: Math.round(work.x + (work.width - width) / 2), y: Math.round(work.y + (work.height - height) / 2) };
}

function sendTo(w, ch, payload) { if (w && w.win && !w.win.isDestroyed()) w.win.webContents.send(ch, payload); }

/**
 * kind: 'desktop' (a full Android desktop; one per PC monitor), 'app' (one app in its own window)
 * or 'mirror' (the phone's own screen). moveTask: an app already running elsewhere to move in.
 */
function openWindow(serial, { kind, pkg, activity, moveTask, monitor } = {}) {
  if (!isSerial(serial)) throw new Error('Bad device id');
  if (!['desktop', 'app', 'mirror'].includes(kind)) kind = 'desktop';
  if (kind === 'app' && !PKG_RE.test(pkg || '')) throw new Error('Bad app');
  const displays = screen.getAllDisplays();
  const target = kind === 'desktop' && monitor != null ? displays.find((d) => d.id === Number(monitor)) : null;
  // One window per app / mirror / monitor desktop: focus it if it is already open.
  for (const w of windows.values()) {
    if (w.serial === serial && w.kind === kind && (kind !== 'app' || w.pkg === pkg) && (kind !== 'desktop' || (w.monitor || null) === (target ? target.id : null))) {
      w.win.show(); w.win.focus(); return w;
    }
  }
  const appInfo = kind === 'app' ? findApp(serial, pkg) : null;
  const label = kind === 'app' ? (appInfo && appInfo.label) || pkg : kind === 'mirror' ? 'Phone screen' : 'Phone desktop';
  const boundsKey = kind === 'app' ? `app:${pkg}` : kind;
  const bounds = target ? { ...defaultBounds(kind, target.workArea), x: target.workArea.x + 40, y: target.workArea.y + 40 } : savedBounds(boundsKey) || defaultBounds(kind, screen.getPrimaryDisplay().workArea);
  const icon = appInfo && appInfo.icon ? nativeImage.createFromDataURL(appInfo.icon) : nativeImage.createFromPath(ctx.icon);
  const t = theme();
  const win = new BrowserWindow({
    x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
    minWidth: kind === 'desktop' ? 640 : 340, minHeight: 420,
    show: false,
    title: label,
    icon,
    ...backdrop.windowOptions(solidDesk),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: t.dark ? '#ffffff' : '#1b1e24', height: TITLE_H },
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  win.setMenu(null);
  backdrop.track(win, solidDesk, () => sendTo(windows.get(win.webContents.id), 'desk:theme', theme()));
  if (bounds.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  if (target) win.setFullScreen(true);
  win.on('close', () => { if (!target && !win.isFullScreen()) saveBounds(boundsKey, { ...win.getNormalBounds(), maximized: win.isMaximized() }); });
  // Each app gets its own taskbar button and icon instead of grouping under OnSpot.
  if (process.platform === 'win32' && kind === 'app') {
    try { win.setAppDetails({ appId: `com.beyondzero.onspot.desk.${pkg}`, relaunchDisplayName: label }); } catch { /* older Windows */ }
  }
  const w = {
    win, serial, kind, pkg: kind === 'app' ? pkg : null, label, handle: 0, display: -1, media: null, rec: null,
    activity: ACTIVITY_RE.test(activity || '') ? activity : (appInfo && appInfo.activity) || null,
    moveTask: Number.isInteger(moveTask) ? moveTask : null, monitor: target ? target.id : null,
    id: win.webContents.id, openedAt: Date.now(),
  };
  const id = win.webContents.id;
  windows.set(id, w);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('focus', () => {
    const s = sessions.get(serial);
    if (s && s.audio && s.audio.owner !== w && w.handle) { s.audio.owner = null; audioOwner(serial); }
  });
  win.on('closed', () => {
    windows.delete(id);
    if (w.media) w.media.close();
    if (w.rec) { try { fs.closeSync(w.rec.fd); } catch { /* ignore */ } }
    const s = sessions.get(serial);
    if (live(s) && w.handle) s.session.request('display.release', { handle: w.handle }).catch(() => {});
    if (s && s.audio && s.audio.owner === w) s.audio.owner = null;
    updateAudio(serial);
    releaseSessionLater(serial);
    notifyHub();
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'desk', 'desk.html'));
  notifyHub();
  return w;
}

/** Window asks for its display (size in device pixels) once its layout is known. */
/**
 * Samsung's desktop launcher (One UI "DeX" mode on extra displays) crashes when its app drawer opens
 * on a display less than about 900 px tall. A small desktop window is therefore filmed at a larger
 * size (same shape, density raised to match, so things keep their size) and scaled down to fit.
 * Taps are sent as positions within the picture, so they still land correctly.
 */
const SAMSUNG_DESKTOP_MIN_HEIGHT = 900;
function desktopSize(w, info, width, height, dpi) {
  const samsung = /samsung/i.test((info && info.manufacturer) || '');
  const s = w.kind === 'desktop' && samsung && height > 0 ? Math.max(1, SAMSUNG_DESKTOP_MIN_HEIGHT / height) : 1;
  return { w: Math.round(width * s), h: Math.round(height * s), dpi: Math.round(dpi * s) };
}

async function startDisplay(w, { width, height, dpr, hevc }) {
  const session = await sessionFor(w.serial);
  const o = opts();
  const caps = (session.info && session.info.caps) || {};
  const codec = o.codec === 'h265' && hevc && caps.hevc ? 'h265' : 'h264';
  const dpi = Math.round(160 * Math.max(0.5, Math.min(4, Number(dpr) || 1)) * o.scale);
  const mirror = w.kind === 'mirror';
  const box = MIRROR_BOX[o.quality] || 1600;
  const size = mirror ? { w: box, h: box, dpi } : desktopSize(w, session.info, width, height, dpi);
  const d = await session.request('display.create', {
    w: size.w, h: size.h, dpi: size.dpi, mirror, codec,
    decorations: w.kind === 'desktop', bitrate: BITRATE[o.quality] || BITRATE.balanced, fps: [30, 60, 90, 120].includes(o.fps) ? o.fps : 60,
  });
  w.handle = d.handle;
  w.display = d.display;
  w.dpi = dpi;
  w.stream = { codec, bitrate: BITRATE[o.quality] || BITRATE.balanced, fps: [30, 60, 90, 120].includes(o.fps) ? o.fps : 60 };
  w.size = { w: d.w, h: d.h };
  await attachMedia(w, session, d.handle);
  if (w.kind === 'app') {
    const start = () => session.request('app.start', { handle: d.handle, pkg: w.pkg, ...(w.activity ? { activity: w.activity } : {}) });
    const p = w.moveTask != null ? session.request('task.move', { task: w.moveTask, handle: d.handle }).catch(start) : start();
    p.catch((e) => sendTo(w, 'desk:toast', errText(e)));
  }
  if (w.kind === 'desktop' && o.screenOff) session.request('screen', { on: false }).catch(() => {});
  // Android 10-12 (and some phones later) give no home screen on the desktop: the window draws its own.
  const home = w.kind === 'desktop' ? await session.hasHome(d.display) : true;
  updateAudio(w.serial);
  notifyHub();
  return { ...d, home, info: session.info, agentSource: session.agentSource, direct: !!session.direct };
}

/** Send a display's picture to its window. */
async function attachMedia(w, session, handle) {
  const media = await session.openMedia(handle);
  w.media = media;
  media.on('format', (f) => { if (w.media === media) sendTo(w, 'desk:format', f); });
  media.on('video', (v) => { if (w.media === media) sendTo(w, 'desk:video', v); });
}

const isSamsung = (info) => /samsung/i.test((info && info.manufacturer) || '');

/**
 * Samsung's desktop launcher (One UI "DeX" mode) never redraws on a display that changes size: after
 * a resize only the wallpaper is left. So on Samsung a desktop window that changes size gets a fresh
 * display at the new size instead: open apps are moved onto it, the picture switches over (the last
 * frame stays on screen meanwhile), then the old display is released. Sizes that arrive while this
 * runs are folded into one more rebuild at the end.
 */
function rebuildDesktop(w, session, fit) {
  w.pendingSize = fit;
  if (w.rebuilding) return w.rebuilding;
  w.rebuilding = (async () => {
    while (w.pendingSize && !w.win.isDestroyed()) {
      const t = w.pendingSize;
      w.pendingSize = null;
      if (w.size && Math.abs(t.w - w.size.w) < 16 && Math.abs(t.h - w.size.h) < 16) continue;
      const old = { handle: w.handle, display: w.display, media: w.media };
      const d = await session.request('display.create', { w: t.w, h: t.h, dpi: t.dpi, decorations: true, ...w.stream });
      const tasks = await session.request('tasks.list').catch(() => []);
      for (const task of tasks.filter((x) => x.display === old.display)) {
        await session.request('task.move', { task: task.task, handle: d.handle }).catch(() => {});
      }
      if (old.media) old.media.close(); // the window keeps showing the last frame until the new one arrives
      w.handle = d.handle;
      w.display = d.display;
      w.size = { w: d.w, h: d.h };
      await attachMedia(w, session, d.handle);
      session.request('display.release', { handle: old.handle }).catch(() => {});
    }
  })().catch((e) => sendTo(w, 'desk:toast', `Couldn’t resize the phone desktop: ${errText(e)}`)).finally(() => { w.rebuilding = null; });
  return w.rebuilding;
}

function encodeInput(handle, m) {
  if (!m || typeof m !== 'object') return null;
  const num = (v, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo);
  switch (m.t) {
    case 'touch': return P.touch(handle, {
      action: num(m.action, 0, 3) | 0, pointer: num(m.pointer, 0, 255) | 0, tool: num(m.tool, 0, 2) | 0,
      x: num(m.x, 0, 1), y: num(m.y, 0, 1), pressure: num(m.pressure, 0, 1), buttons: num(m.buttons, 0, 255) | 0, actionButton: num(m.actionButton, 0, 255) | 0,
    });
    case 'hover': return P.hover(handle, num(m.x, 0, 1), num(m.y, 0, 1));
    case 'scroll': return P.scroll(handle, num(m.x, 0, 1), num(m.y, 0, 1), num(m.h, -60, 60), num(m.v, -60, 60));
    case 'key': return P.key(handle, !!m.down, num(m.code, 0, 400) | 0, num(m.meta, 0, 0x7fffffff) | 0);
    case 'text': return typeof m.text === 'string' ? P.text(handle, m.text) : null;
    default: return null;
  }
}

function deskWindow(e) { return windows.get(e.sender.id) || null; }

// ---- hub -------------------------------------------------------------------------------------------
let hubTimer = null;
function notifyHub() {
  clearTimeout(hubTimer);
  hubTimer = setTimeout(async () => {
    const mw = ctx.mainWindow();
    if (mw && !mw.isDestroyed()) mw.webContents.send('desk:hub-changed', await hubStatus().catch(() => null));
  }, 150);
}

const OPTION_KEYS = ['scale', 'quality', 'fps', 'codec', 'mouse', 'rightClick', 'clipboard', 'sound', 'notify', 'keepAwake', 'screenOff', 'direct', 'freeform'];

async function hubStatus() {
  const a = getAdb();
  const o = opts();
  const options = Object.fromEntries(OPTION_KEYS.map((k) => [k, o[k]]));
  const monitors = screen.getAllDisplays().map((d, i) => ({ id: d.id, label: d.label || `Monitor ${i + 1}`, primary: d.id === screen.getPrimaryDisplay().id, size: `${d.size.width}×${d.size.height}` }));
  const base = { adb: a ? a.bin : null, options, monitors };
  if (!a) return { ...base, devices: [], mdns: [] };
  const [devices, mdns] = await Promise.all([a.devices().catch(() => []), a.mdns()]);
  await Promise.all(devices.map(async (d) => {
    const s = sessions.get(d.serial);
    d.connected = live(s);
    d.starting = !!(s && s.starting);
    d.info = d.connected ? s.session.info : null;
    d.direct = d.connected && !!s.session.direct;
    d.windows = windowsOf(d.serial).map((w) => {
      const a = w.pkg ? findApp(w.serial, w.pkg) : null;
      return { id: w.id, kind: w.kind, label: w.label, pkg: w.pkg, icon: a ? a.icon : null, openedAt: w.openedAt, fullscreen: w.win.isFullScreen() };
    });
    if (!d.connected) return;
    d.since = s.startedAt || null;
    d.sound = !!(s.audio && s.audio.link);
    d.agentSource = s.session.agentSource || null;
    d.closing = !d.windows.length; // held briefly so reopening is instant
    // Battery: refreshed at most every 30 s while the page is open.
    if (!s.status || Date.now() - s.status.at > 30000) {
      const st = await Promise.race([s.session.request('device.status').catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))]);
      if (st) s.status = { ...st, at: Date.now() };
    }
    if (s.status) { d.battery = s.status.battery; d.charging = !!s.status.charging; }
  }));
  return { ...base, devices, mdns };
}

function setOptions(patch) {
  if (!patch || typeof patch !== 'object') return;
  const ok = {};
  if ([0.85, 1, 1.25, 1.5].includes(patch.scale)) ok.scale = patch.scale;
  if (patch.quality in BITRATE) ok.quality = patch.quality;
  if ([30, 60, 90, 120].includes(patch.fps)) ok.fps = patch.fps;
  if (['h264', 'h265'].includes(patch.codec)) ok.codec = patch.codec;
  if (['touch', 'mouse'].includes(patch.mouse)) ok.mouse = patch.mouse;
  if (['back', 'menu'].includes(patch.rightClick)) ok.rightClick = patch.rightClick;
  for (const k of ['clipboard', 'sound', 'notify', 'keepAwake', 'screenOff', 'direct', 'freeform']) if (typeof patch[k] === 'boolean') ok[k] = patch[k];
  saveOpts(ok);
  for (const [serial, s] of sessions) {
    if (!live(s)) continue;
    if ('freeform' in ok) s.session.request('freeform.set', { on: ok.freeform }).catch(() => {});
    if ('keepAwake' in ok) s.session.request('awake', { on: ok.keepAwake }).catch(() => {});
    if ('notify' in ok && ok.notify) startNotifications(serial);
    if ('notify' in ok && !ok.notify) { clearInterval(s.notifyTimer); s.notifyTimer = null; }
    if ('sound' in ok) { s.audioFailed = false; updateAudio(serial); }
  }
  updateClipboardWatch();
  for (const w of windows.values()) sendTo(w, 'desk:options', winOptions());
}

function winOptions() {
  const o = opts();
  return { mouse: o.mouse, rightClick: o.rightClick, clipboard: o.clipboard, freeform: o.freeform, sound: o.sound, fps: o.fps };
}

function mediaDir(kind) {
  return path.join(app.getPath(kind === 'video' ? 'videos' : 'pictures'), 'OnSpot');
}
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]/g, '').slice(0, 60) || 'OnSpot';

/** Files from the PC to the phone: APKs are installed, everything else goes to Download. */
async function pushFiles(w, paths) {
  const a = getAdb();
  const results = [];
  for (const p of paths.filter((x) => typeof x === 'string').slice(0, 50)) {
    const name = path.basename(p);
    try {
      if (!fs.statSync(p).isFile()) throw new Error('Folders are not supported yet');
      if (/\.apk$/i.test(p)) {
        await a.install(w.serial, p);
        results.push({ name, ok: true, installed: true });
        const s = sessions.get(w.serial);
        if (s) s.apps = null;
      } else {
        const remote = `/sdcard/Download/${name}`;
        await a.push(w.serial, p, remote);
        const quoted = `'file://${remote.replace(/'/g, "'\\''")}'`;
        a.shell(w.serial, 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', quoted).catch(() => {});
        results.push({ name, ok: true });
      }
    } catch (err) {
      results.push({ name, ok: false, error: err.message });
    }
  }
  return results;
}

function register(context) {
  ctx = context;
  const onTheme = () => {
    const t = theme();
    for (const w of windows.values()) {
      try { w.win.setTitleBarOverlay({ color: '#00000000', symbolColor: t.dark ? '#ffffff' : '#1b1e24', height: TITLE_H }); } catch { /* ignore */ }
      sendTo(w, 'desk:theme', t);
    }
  };
  nativeTheme.on('updated', onTheme);
  if (process.platform === 'win32') systemPreferences.on('accent-color-changed', onTheme);

  // main window (hub)
  ipcMain.handle('desk:hub', () => hubStatus());
  ipcMain.handle('desk:pick-adb', async () => {
    const r = await dialog.showOpenDialog(ctx.mainWindow(), { title: 'Find adb.exe', properties: ['openFile'], filters: [{ name: 'adb', extensions: ['exe'] }] });
    if (r.canceled || !r.filePaths[0] || !/^adb(\.exe)?$/i.test(path.basename(r.filePaths[0]))) return hubStatus();
    saveOpts({ adbPath: r.filePaths[0] });
    return hubStatus();
  });
  ipcMain.handle('desk:pair', async (_e, hostPort, code) => { await getAdb().pair(String(hostPort).trim(), String(code).trim()); return hubStatus(); });
  ipcMain.handle('desk:connect', async (_e, hostPort) => { await getAdb().connect(String(hostPort).trim()); return hubStatus(); });
  // Active sessions on the Phone desktop page: bring a window forward, close it, or end everything.
  ipcMain.handle('desk:window-focus', (_e, id) => {
    const w = windows.get(Number(id));
    if (!w) return false;
    if (w.win.isMinimized()) w.win.restore();
    w.win.show();
    w.win.focus();
    return true;
  });
  ipcMain.handle('desk:window-close', (_e, id) => {
    const w = windows.get(Number(id));
    if (w) w.win.close();
    return hubStatus();
  });
  ipcMain.handle('desk:end', async (_e, serial) => {
    serial = String(serial);
    for (const w of windowsOf(serial)) w.win.close();
    const s = sessions.get(serial);
    if (s) { clearTimeout(s.closeTimer); if (s.session) s.session.stop(); }
    await new Promise((r) => setTimeout(r, 300));
    return hubStatus();
  });
  ipcMain.handle('desk:disconnect', async (_e, serial) => {
    const s = sessions.get(String(serial));
    if (live(s)) s.session.stop();
    await getAdb().disconnect(String(serial));
    return hubStatus();
  });
  ipcMain.handle('desk:wireless', async (_e, serial) => ({ serial: await getAdb().goWireless(String(serial)), status: await hubStatus() }));
  ipcMain.handle('desk:open', async (_e, serial, what) => {
    const kind = what && ['app', 'mirror'].includes(what.kind) ? what.kind : 'desktop';
    if (kind === 'app') await appsFor(String(serial));
    openWindow(String(serial), { kind, pkg: what && what.pkg, activity: what && what.activity, monitor: what && what.monitor });
    return true;
  });
  ipcMain.handle('desk:hub-apps', (_e, serial, refresh) => appsFor(String(serial), !!refresh));
  ipcMain.handle('desk:pin', (_e, serial, pkg, on) => {
    if (!isSerial(String(serial)) || !PKG_RE.test(String(pkg))) return [];
    setPinned(String(serial), String(pkg), !!on);
    for (const w of windowsOf(String(serial))) sendTo(w, 'desk:pinned', pinnedFor(String(serial)));
    return pinnedFor(String(serial));
  });
  ipcMain.handle('desk:pinned', (_e, serial) => (isSerial(String(serial)) ? pinnedFor(String(serial)) : []));
  ipcMain.handle('desk:set-options', (_e, patch) => { setOptions(patch); return hubStatus(); });

  // desk windows
  ipcMain.handle('desk:init', (e) => {
    const w = deskWindow(e);
    if (!w) return null;
    const a = w.pkg ? findApp(w.serial, w.pkg) : null;
    const s = sessions.get(w.serial);
    return { kind: w.kind, label: w.label, pkg: w.pkg, icon: a ? a.icon : null, serial: w.serial, options: winOptions(), pinned: pinnedFor(w.serial), theme: theme(), notes: (s && s.notes) || [] };
  });
  ipcMain.handle('desk:start', async (e, size) => {
    const w = deskWindow(e);
    if (!w || !size) return null;
    return startDisplay(w, size);
  });
  ipcMain.handle('desk:resize', async (e, size) => {
    const w = deskWindow(e);
    const s = w && sessions.get(w.serial);
    if (!w || !w.handle || !size || !live(s) || w.kind === 'mirror') return null;
    const fit = desktopSize(w, s.session.info, size.width, size.height, w.dpi);
    if (w.kind === 'desktop' && isSamsung(s.session.info)) return rebuildDesktop(w, s.session, fit);
    return s.session.request('display.resize', { handle: w.handle, w: fit.w, h: fit.h, dpi: fit.dpi });
  });
  ipcMain.handle('desk:fit-window', (e, aspect) => {
    // Mirror window: keep the window the shape of the phone screen when the phone turns.
    const w = deskWindow(e);
    if (!w || w.kind !== 'mirror' || !(aspect > 0.2 && aspect < 5) || w.win.isFullScreen() || w.win.isMaximized()) return;
    const [, ch] = w.win.getContentSize();
    const stageH = Math.max(200, ch - 40);
    const work = screen.getDisplayMatching(w.win.getBounds()).workArea;
    let cw = Math.max(380, Math.round(stageH * aspect));
    let nh = ch;
    if (cw > work.width - 40) { cw = work.width - 40; nh = Math.round(cw / aspect) + 40; }
    w.win.setContentSize(cw, nh, true);
  });
  ipcMain.on('desk:input', (e, m) => {
    const w = deskWindow(e);
    const s = w && w.handle && sessions.get(w.serial);
    if (!live(s)) return;
    if (m && m.t === 'kb') { for (const b of P.keyboard(w.handle, m)) s.session.input(b); return; }
    const buf = encodeInput(w.handle, m);
    if (buf) s.session.input(buf);
  });
  const sessionOf = async (e) => { const w = deskWindow(e); if (!w) throw new Error('No window'); return { w, session: await sessionFor(w.serial) }; };
  ipcMain.handle('desk:keyframe', async (e) => { const { w, session } = await sessionOf(e); return w.handle ? session.request('display.keyframe', { handle: w.handle }).catch(() => null) : null; });
  ipcMain.handle('desk:apps', (e, refresh) => { const w = deskWindow(e); return w ? appsFor(w.serial, !!refresh) : []; });
  ipcMain.handle('desk:launch', async (e, pkg) => {
    const { w, session } = await sessionOf(e);
    if (!w.handle || !PKG_RE.test(String(pkg))) return null;
    const a = findApp(w.serial, pkg);
    return session.request('app.start', { handle: w.handle, pkg, ...(a ? { activity: a.activity } : {}), freeform: w.kind === 'desktop' && opts().freeform });
  });
  ipcMain.handle('desk:open-app-window', async (e, pkg) => {
    const w = deskWindow(e);
    if (!w || !PKG_RE.test(String(pkg))) return false;
    await appsFor(w.serial);
    openWindow(w.serial, { kind: 'app', pkg });
    return true;
  });
  ipcMain.handle('desk:open-window', (e, kind) => {
    const w = deskWindow(e);
    if (w && ['desktop', 'mirror'].includes(kind)) openWindow(w.serial, { kind });
  });
  ipcMain.handle('desk:view', async (e, url) => {
    const { w, session } = await sessionOf(e);
    if (!w.handle || typeof url !== 'string') return null;
    return session.request('view', { handle: w.handle, url });
  });
  ipcMain.handle('desk:notes-clear', (e) => {
    const w = deskWindow(e);
    const s = w && sessions.get(w.serial);
    if (s) { s.notes = []; for (const x of windowsOf(w.serial)) sendTo(x, 'desk:notes', []); }
  });
  // App windows tint their title bar with the app's colour; the window buttons must stay readable.
  ipcMain.handle('desk:titlebar', (e, symbolColor) => {
    const w = deskWindow(e);
    if (!w || !/^#[0-9a-f]{6}$/i.test(String(symbolColor))) return;
    try { w.win.setTitleBarOverlay({ color: '#00000000', symbolColor, height: TITLE_H }); } catch { /* older Windows */ }
  });
  ipcMain.handle('desk:tasks', async (e) => {
    const { w, session } = await sessionOf(e);
    const tasks = await session.request('tasks.list').catch(() => []);
    return { display: w.display, tasks: tasks.filter((t) => PKG_RE.test(t.pkg)) };
  });
  ipcMain.handle('desk:task', async (e, op, task, pkg) => {
    const { w, session } = await sessionOf(e);
    task = Number(task);
    if (!Number.isInteger(task)) return null;
    if (op === 'front') return session.request('task.front', { task });
    if (op === 'close') return session.request('task.close', { task });
    if (op === 'window' && PKG_RE.test(String(pkg))) { await appsFor(w.serial); openWindow(w.serial, { kind: 'app', pkg, moveTask: task }); return true; }
    if (op === 'desktop') {
      const desk = windowsOf(w.serial).find((x) => x.kind === 'desktop' && x.handle);
      if (!desk) throw new Error('Open the phone desktop first');
      await session.request('task.move', { task, handle: desk.handle });
      desk.win.focus();
      if (w.kind === 'app') w.win.close();
      return true;
    }
    return null;
  });
  ipcMain.handle('desk:panel', async (e, which) => {
    const { session } = await sessionOf(e);
    return session.request('panel', { which: ['notifications', 'settings', 'collapse'].includes(which) ? which : 'notifications' });
  });
  ipcMain.handle('desk:screen', async (e, on) => (await sessionOf(e)).session.request('screen', { on: !!on }));
  ipcMain.handle('desk:rotate', async (e) => (await sessionOf(e)).session.request('rotate'));
  ipcMain.handle('desk:sound', (_e, on) => { setOptions({ sound: !!on }); notifyHub(); return opts().sound; });
  ipcMain.handle('desk:status', async (e) => (await sessionOf(e)).session.request('device.status').catch(() => null));
  ipcMain.handle('desk:sync-clipboard', async (e) => {
    const t = clipboard.readText();
    if (!t) return false;
    lastClip = t;
    await (await sessionOf(e)).session.request('clipboard.set', { text: t }).catch(() => {});
    return true;
  });
  ipcMain.handle('desk:menu', (e, items) => new Promise((resolve) => {
    const w = deskWindow(e);
    if (!w || !Array.isArray(items)) { resolve(null); return; }
    let picked = null;
    const template = items.filter(Boolean).slice(0, 24).map((it) => (it.type === 'separator' ? { type: 'separator' }
      : { label: String(it.label || ''), type: it.checked != null ? 'checkbox' : 'normal', checked: !!it.checked, enabled: it.enabled !== false, click: () => { picked = String(it.id); } }));
    Menu.buildFromTemplate(template).popup({ window: w.win, callback: () => setImmediate(() => resolve(picked)) });
  }));
  ipcMain.handle('desk:fullscreen', (e) => {
    const w = deskWindow(e);
    if (!w) return false;
    w.win.setFullScreen(!w.win.isFullScreen());
    return w.win.isFullScreen();
  });
  ipcMain.handle('desk:drop-files', async (e, paths) => {
    const w = deskWindow(e);
    if (!w || !Array.isArray(paths)) return [];
    return pushFiles(w, paths);
  });
  // "Send files" on the tools strip: pick files here, send them like dropped files.
  ipcMain.handle('desk:send-files', async (e) => {
    const w = deskWindow(e);
    if (!w) return [];
    const r = await dialog.showOpenDialog(w.win, { title: 'Send to the phone', buttonLabel: 'Send', properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : pushFiles(w, r.filePaths);
  });
  // Copy what is on the phone's clipboard to this PC.
  ipcMain.handle('desk:phone-clipboard', async (e) => {
    const w = deskWindow(e);
    if (!w) return null;
    const text = await (await sessionFor(w.serial)).request('clipboard.get').catch(() => null);
    if (typeof text !== 'string' || !text) return null;
    lastClip = text;
    clipboard.writeText(text);
    return text.length;
  });
  ipcMain.handle('desk:screenshot', async (e, dataUrl) => {
    const w = deskWindow(e);
    if (!w || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 60e6) return null;
    const dir = mediaDir('picture');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeName(w.label)} ${stamp()}.png`);
    fs.writeFileSync(file, Buffer.from(dataUrl.slice(22), 'base64'));
    return file;
  });
  // Screen recording: the window streams WebM chunks; they go straight to Videos\OnSpot.
  ipcMain.handle('desk:rec-start', (e) => {
    const w = deskWindow(e);
    if (!w || w.rec) return null;
    const dir = mediaDir('video');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeName(w.label)} ${stamp()}.webm`);
    w.rec = { fd: fs.openSync(file, 'w'), file, bytes: 0 };
    return file;
  });
  ipcMain.on('desk:rec-chunk', (e, chunk) => {
    const w = deskWindow(e);
    if (!w || !w.rec || !(chunk instanceof Uint8Array)) return;
    if (w.rec.bytes > 20e9) return; // 20 GB safety stop
    try { fs.writeSync(w.rec.fd, chunk); w.rec.bytes += chunk.length; } catch { /* disk full */ }
  });
  ipcMain.handle('desk:rec-stop', (e) => {
    const w = deskWindow(e);
    if (!w || !w.rec) return null;
    const { fd, file } = w.rec;
    w.rec = null;
    try { fs.closeSync(fd); } catch { /* ignore */ }
    return file;
  });
  ipcMain.handle('desk:show-file', (e, file) => {
    if (!deskWindow(e) || typeof file !== 'string') return;
    const p = path.resolve(file);
    if ([mediaDir('picture'), mediaDir('video')].some((d) => p.startsWith(d + path.sep))) shell.showItemInFolder(p);
  });
}

function stopAll() {
  for (const s of sessions.values()) if (s.session) s.session.stop();
  sessions.clear();
  if (clipTimer) clearInterval(clipTimer);
}

module.exports = { register, stopAll, DEFAULTS, openWindow, appsFor, windows, sessions };
