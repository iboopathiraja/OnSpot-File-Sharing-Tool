'use strict';
const path = require('path');
const {
  app, BrowserWindow, Tray, Menu, Notification, ipcMain, dialog, shell, clipboard, nativeImage, powerMonitor,
  nativeTheme, systemPreferences,
} = require('electron');
const os = require('os');
const { Settings, defaultsFor } = require('./core/settings');
const { Engine, photoId } = require('./core/engine');
const { isAvatarHash, MAX_AVATAR_BYTES } = require('./core/protocol');
const { loadOrCreateIdentity } = require('./core/identity');
const { listNetworks } = require('./core/lan');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { isDangerousFile, expandPaths } = require('./core/files');
const desk = require('./desk/manager');
const backdrop = require('./backdrop');

const ICON = path.join(__dirname, '..', 'build', 'icon.png');
let win = null;
let tray = null;
let engine = null;
let settings = null;
let quitting = false;
let lastPickedDir = null; // the only new receive folder save-settings will accept
const pickedPhotos = new Set(); // photo ids the user picked in the native dialog this session
let avatarStore = null;
const selectionPaths = new Set(); // files/folders the user picked or dropped into the send tray
const liveNotifications = new Set(); // keeps notifications alive so their click handler still fires

// The installer starts OnSpot once with --warmup right after copying the files (see
// build/installer.nsh), so Windows Defender scans the new exe and app.asar while the progress bar
// is still on screen instead of after "Finish". Everything above has already been loaded from
// app.asar; quit before touching the user's profile (the installer may be running elevated).
if (process.argv.includes('--warmup')) {
  app.setPath('userData', path.join(os.tmpdir(), 'OnSpot-warmup'));
  app.exit(0);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  // Any quit (tray, Windows shutdown/log-off, updater) must get past the hide-on-close handler.
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => { if (engine) engine.stop(); desk.stopAll(); });
  app.whenReady().then(boot);
}

async function boot() {
  app.setAppUserModelId('com.beyondzero.onspot.desktop');
  settings = new Settings(app.getPath('userData'), defaultsFor(app.getPath('downloads')));
  avatarStore = diskAvatarStore(path.join(app.getPath('userData'), 'avatars'));
  pruneToastCache();
  engine = new Engine({
    avatars: avatarStore,
    settings,
    clipboard: systemClipboard(),
    historyFile: path.join(app.getPath('userData'), 'history.json'),
    // This PC's encryption key + certificate, created on first run (userData\identity.json).
    identity: loadOrCreateIdentity(app.getPath('userData')),
  });
  engine.on('state', (s) => {
    send('state', s);
    if (s.clipboard && s.clipboard.paused !== trayPaused) buildTrayMenu(); // paused from the window
  });
  engine.on('progress', (p) => send('progress', p));
  engine.on('notify', notify);
  engine.on('batch-status', (text) => tray && tray.setToolTip(text || 'OnSpot'));
  backdrop.start();
  registerIpc();
  desk.register({ settings, icon: ICON, mainWindow: () => win });
  createTray();
  createWindow();
  powerMonitor.on('resume', () => { engine.checkNetwork(); engine.refresh(); });
  // Follow Windows when the theme or accent colour changes while OnSpot is open.
  nativeTheme.on('updated', () => {
    if (win && !win.isDestroyed()) { try { win.setTitleBarOverlay(titleBarOverlay()); } catch { /* ignore */ } }
  });
  systemPreferences.on('accent-color-changed', () => send('accent', accentColor()));
  await startEngine();
  applyLoginItem();
}

/**
 * The Windows clipboard as the engine sees it.
 * - isSensitive: password managers (KeePass, Bitwarden, 1Password, ...) tag secrets with these
 *   standard formats so clipboard history and sync tools skip them.
 * - imageSignature: a cheap fingerprint of the current image (dimensions + sampled pixels), so a
 *   new screenshot is noticed without encoding a PNG every check.
 */
function systemClipboard() {
  const dword = (fmt) => {
    try { const b = clipboard.readBuffer(fmt); return b && b.length >= 4 ? b.readUInt32LE(0) : null; } catch { return null; }
  };
  const hasImage = () => { try { return clipboard.availableFormats().some((f) => f.startsWith('image/')); } catch { return false; } };
  return {
    readText: () => clipboard.readText(),
    writeText: (t) => clipboard.writeText(t),
    isSensitive() {
      try { if (clipboard.readBuffer('ExcludeClipboardContentFromMonitorProcessing').length > 0) return true; } catch { /* not set */ }
      return dword('CanIncludeInClipboardHistory') === 0 || dword('CanUploadToCloudClipboard') === 0;
    },
    imageSignature() {
      if (!hasImage()) return null;
      const img = clipboard.readImage();
      if (img.isEmpty()) return null;
      const { width, height } = img.getSize();
      const bmp = img.toBitmap();
      const h = require('crypto').createHash('sha1').update(`${width}x${height}:${bmp.length}`);
      const step = Math.max(1, Math.floor(bmp.length / 65536));
      const sample = Buffer.allocUnsafe(Math.ceil(bmp.length / step));
      for (let i = 0, j = 0; i < bmp.length; i += step, j++) sample[j] = bmp[i];
      return h.update(sample).digest('hex');
    },
    readImagePng: () => (hasImage() ? clipboard.readImage().toPNG() : null),
  };
}

const PHOTO_SIZE = 256;

/** Square JPEG of at most PHOTO_SIZE px that fits the photo message, or null if not an image. */
function toProfileJpeg(img, crop) {
  if (!img || img.isEmpty()) return null;
  const { width, height } = img.getSize();
  if (!width || !height || width > 12000 || height > 12000) return null;
  if (crop) {
    const s = Math.min(width, height);
    img = img.crop({ x: Math.floor((width - s) / 2), y: Math.floor((height - s) / 2), width: s, height: s });
  }
  const side = Math.min(PHOTO_SIZE, img.getSize().width, img.getSize().height);
  img = img.resize({ width: side, height: side, quality: 'best' });
  for (const q of [88, 75, 60, 45]) {
    const jpeg = img.toJPEG(q);
    if (jpeg.length <= MAX_AVATAR_BYTES) return jpeg;
  }
  return null;
}

/**
 * Profile photos on disk (userData\avatars\<id>.jpg). Photos from other devices are decoded and
 * re-encoded before being kept, so only a plain, small JPEG ever reaches the window.
 */
function diskAvatarStore(dir) {
  const file = (id) => path.join(dir, `${id}.jpg`);
  const cache = new Map();
  const write = (id, jpeg) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file(id), jpeg);
    cache.set(id, jpeg);
  };
  return {
    has: (id) => isAvatarHash(id) && (cache.has(id) || fs.existsSync(file(id))),
    get(id) {
      if (!isAvatarHash(id)) return null;
      if (cache.has(id)) return cache.get(id);
      try { const b = fs.readFileSync(file(id)); cache.set(id, b); return b; } catch { return null; }
    },
    put(id, buf) {
      if (!isAvatarHash(id) || !buf || buf.length > MAX_AVATAR_BYTES) return false;
      const jpeg = toProfileJpeg(nativeImage.createFromBuffer(Buffer.from(buf)), true);
      if (!jpeg) return false;
      try { write(id, jpeg); return true; } catch { return false; }
    },
    /** Our own photo, stored under the id of its exact bytes (what peers verify). */
    putOwn(jpeg) {
      const id = photoId(jpeg);
      write(id, jpeg);
      return id;
    },
  };
}

function photoDataUrl(id) {
  const b = avatarStore && avatarStore.get(String(id));
  return b ? `data:image/jpeg;base64,${b.toString('base64')}` : null;
}

/** Starting can fail (e.g. the firewall or another program holding the network); offer a retry. */
async function startEngine() {
  for (;;) {
    try {
      await engine.start();
      return;
    } catch (e) {
      engine.stop();
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        title: 'OnSpot',
        message: 'OnSpot could not start',
        detail: `${e && e.message}\n\nCheck that your network is connected and that OnSpot is allowed through Windows Firewall.`,
        buttons: ['Try again', 'Quit'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice === 1) { app.quit(); return; }
    }
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const TITLE_BAR_HEIGHT = 48;
const solidWindow = (dark) => (dark ? '#202020' : '#f3f3f3');

function titleBarOverlay() {
  return { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#1a1a1a', height: TITLE_BAR_HEIGHT };
}

function accentColor() {
  try {
    const a = process.platform === 'win32' ? systemPreferences.getAccentColor() : '';
    return /^[0-9a-f]{6}/i.test(a) ? `#${a.slice(0, 6)}` : null;
  } catch { return null; }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120, height: 740, minWidth: 820, minHeight: 560,
    show: !(settings.get('onboarded') && settings.get('startMinimized') && process.argv.includes('--hidden')),
    // Windows 11 look: our own title bar (Windows still draws the min/max/close buttons) over
    // a Mica backdrop, or a solid background when Windows can't show Mica (see backdrop.js).
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlay(),
    ...backdrop.windowOptions(solidWindow),
    title: 'OnSpot',
    icon: nativeImage.createFromPath(ICON),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenu(null);
  backdrop.track(win, solidWindow, (mica) => send('backdrop', mica));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
  // Probe again immediately whenever the window comes back into view — discovery keeps
  // running the whole time regardless, but after being minimized/backgrounded for a while
  // this gets the list fresh right away instead of waiting for the next scheduled scan.
  win.on('focus', () => engine && engine.refresh());
  win.on('show', () => engine && engine.refresh());
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 32, height: 32 }));
  tray.setToolTip('OnSpot');
  tray.on('click', showWindow);
  buildTrayMenu();
}

let trayPaused = null;
function buildTrayMenu() {
  if (!tray) return;
  trayPaused = !!settings.get('clipboardPaused');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open OnSpot', click: showWindow },
    { label: 'Open received files', click: openReceiveDir },
    { type: 'separator' },
    { label: 'Pause clipboard sync', type: 'checkbox', checked: trayPaused, click: (item) => engine && engine.setClipboardOptions({ clipboardPaused: item.checked }) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

// ---- notifications ---------------------------------------------------------------------------
// On Windows they are full toasts: the other device's own picture (round, as the app logo), the
// photo itself for received pictures, the file list for a burst, the message for texts and the
// pairing code in large type. Anything that fails falls back to a plain title + body.

const xmlEsc = (s) => String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const IMAGE_RE = /\.(png|jpe?g|gif|bmp|webp|heic|tiff?)$/i;
function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}
function toastDir() {
  const d = path.join(app.getPath('userData'), 'toast-cache');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
/** Old previews go after a day; device pictures stay (they are tiny and reused). */
function pruneToastCache() {
  try {
    const d = toastDir();
    for (const f of fs.readdirSync(d)) {
      if (!f.startsWith('thumb-')) continue;
      const p = path.join(d, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.unlinkSync(p);
    }
  } catch { /* ignore */ }
}
/** A device's picture as a small PNG on disk: toasts can only show image files. */
function avatarFile(name) {
  try {
    const snap = engine.snapshot();
    const info = name === null ? snap.self : snap.devices.find((d) => d.name === name);
    const idx = (info && info.avatarIndex) || 1;
    const photo = info && info.photo && avatarStore && avatarStore.get(info.photo);
    const file = path.join(toastDir(), photo ? `p-${info.photo}.png` : `a-${idx}.png`);
    if (fs.existsSync(file)) return file;
    const img = photo ? nativeImage.createFromBuffer(photo) : nativeImage.createFromPath(path.join(__dirname, 'renderer', 'avatars', `avatar_${idx}.png`));
    if (img.isEmpty()) return null;
    fs.writeFileSync(file, img.resize({ width: 192, height: 192, quality: 'best' }).toPNG());
    return file;
  } catch { return null; }
}
/** A preview of a received picture (≤ 720 px, JPEG) for the toast, or null. */
async function picturePreview(rec) {
  if (!rec || !rec.path || !IMAGE_RE.test(rec.name || '')) return null;
  try {
    const file = path.join(toastDir(), `thumb-${rec.id}-${process.pid}.jpg`);
    if (fs.existsSync(file)) return file;
    let img = await nativeImage.createThumbnailFromPath(rec.path, { width: 720, height: 720 }).catch(() => null);
    if (!img || img.isEmpty()) img = nativeImage.createFromPath(rec.path);
    if (!img || img.isEmpty()) return null;
    const s = img.getSize();
    if (s.width > 720) img = img.resize({ width: 720, quality: 'good' });
    fs.writeFileSync(file, img.toJPEG(80));
    return file;
  } catch { return null; }
}
function toastXml({ title, lines = [], attribution, logo, picture, sound = 'Default', launch = 'onspot' }) {
  const img = (p, attrs) => (p ? `<image ${attrs} src="${xmlEsc(pathToFileURL(p).href)}"/>` : '');
  return '<toast activationType="foreground" launch="' + xmlEsc(launch) + '"><visual><binding template="ToastGeneric">'
    + `<text hint-maxLines="1">${xmlEsc(title)}</text>`
    + lines.slice(0, 2).map((l) => `<text>${xmlEsc(l)}</text>`).join('')
    + (attribution ? `<text placement="attribution">${xmlEsc(attribution)}</text>` : '')
    + img(logo, 'placement="appLogoOverride" hint-crop="circle"')
    + img(picture, '')
    + `</binding></visual><audio src="ms-winsoundevent:Notification.${sound}"/></toast>`;
}
/** The toast for one engine notification, or null to use the plain one. */
async function richToast(n) {
  if (process.platform !== 'win32') return null;
  const logo = n.device ? avatarFile(n.device) : null;
  const folder = path.basename(settings.get('receiveDir') || '') || 'OnSpot';
  if (n.kind === 'files') {
    const recs = (n.ids || []).map((id) => engine.getTransfer(id)).filter(Boolean);
    if (!recs.length) return null;
    const bytes = recs.reduce((s, r) => s + (r.size || 0), 0);
    const pics = recs.filter((r) => IMAGE_RE.test(r.name || ''));
    const picture = await picturePreview(pics[pics.length - 1]);
    if (recs.length === 1) {
      return toastXml({
        title: `${n.device} sent you ${pics.length ? 'a photo' : 'a file'}`,
        lines: [recs[0].name, `${fmtBytes(bytes)} · saved to ${folder}`], attribution: 'OnSpot · click to show', logo, picture,
      });
    }
    const names = recs.slice(-3).reverse().map((r) => r.name).join(', ') + (recs.length > 3 ? ` +${recs.length - 3} more` : '');
    return toastXml({
      title: `${n.device} sent you ${recs.length} files`,
      lines: [names, `${fmtBytes(bytes)} · saved to ${folder}`], attribution: 'OnSpot · click to show', logo, picture,
    });
  }
  if (n.kind === 'message') {
    return toastXml({ title: n.device, lines: [String(n.text || '').slice(0, 300)], attribution: 'Message · OnSpot', logo, sound: 'IM' });
  }
  if (n.kind === 'pair') {
    const code = n.code ? `${n.code.slice(0, 3)} ${n.code.slice(3)}` : '';
    return toastXml({
      title: `${n.device} wants to pair`,
      lines: [`Code  ${code}`, 'Accept in OnSpot only if both screens show this code.'], attribution: 'Pairing · OnSpot', logo, sound: 'Reminder',
    });
  }
  if (n.device) return toastXml({ title: n.title, lines: [n.body], logo, attribution: 'OnSpot' });
  return null;
}

async function notify(n) {
  if (!Notification.isSupported()) return;
  if (win && win.isVisible() && win.isFocused()) return; // the app shows its own animated card instead
  let xml = null;
  try { xml = await richToast(n); } catch { xml = null; }
  show(xml ? { toastXml: xml } : { title: n.title, body: n.body, icon: nativeImage.createFromPath(ICON) }, !!xml);

  function show(opts, rich) {
    const note = new Notification(opts);
    liveNotifications.add(note);
    const forget = () => liveNotifications.delete(note);
    note.on('click', () => {
      forget();
      const rec = n.transferId && engine.getTransfer(n.transferId);
      if (n.kind === 'files' && rec && rec.path) shell.showItemInFolder(rec.path);
      else {
        showWindow();
        if (n.device && win) win.webContents.send('open-device', n.device);
      }
    });
    note.on('close', forget);
    note.on('failed', () => { forget(); if (rich) show({ title: n.title, body: n.body, icon: nativeImage.createFromPath(ICON) }, false); });
    note.show();
    setTimeout(forget, 10 * 60 * 1000).unref();
  }
}

function applyLoginItem() {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: !!settings.get('startWithWindows'), args: ['--hidden'] });
}

function openReceiveDir() {
  const dir = settings.get('receiveDir');
  fs.promises.mkdir(dir, { recursive: true }).catch(() => {}).then(() => shell.openPath(dir));
}

/** A completed transfer that has a file on disk, looked up by id (the UI never passes paths). */
function transferFile(id) {
  const rec = engine.getTransfer(String(id));
  return rec && rec.kind === 'file' && rec.state === 'done' && rec.path ? rec : null;
}

/** Received programs/scripts ask first, so one stray click can't run something from the network. */
async function openTransfer(id) {
  const rec = transferFile(id);
  if (!rec) return;
  if (rec.incoming && isDangerousFile(rec.path)) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Open this file?',
      message: `"${path.basename(rec.path)}" can run programs on this PC.`,
      detail: `It was received from ${rec.device}. Only open it if you trust where it came from.`,
      buttons: ['Show in folder', 'Open anyway', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response === 0) shell.showItemInFolder(rec.path);
    if (response !== 1) return;
  }
  await shell.openPath(rec.path);
}

function thumbnailOf(p) {
  try {
    if (!/\.(png|jpe?g|gif|bmp|webp)$/i.test(p)) return null;
    const img = nativeImage.createFromPath(p);
    if (img.isEmpty()) return null;
    const { width } = img.getSize();
    return img.resize({ width: Math.min(width, 240) }).toDataURL();
  } catch { return null; }
}

/** Folders that must never receive files: anything under Start Menu (incl. Startup) or Windows. */
function isForbiddenReceiveDir(dir) {
  const norm = path.resolve(dir).toLowerCase() + path.sep;
  const startMenu = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu').toLowerCase() + path.sep;
  const windir = (process.env.WINDIR || 'C:\\Windows').toLowerCase() + path.sep;
  const programData = (process.env.PROGRAMDATA || 'C:\\ProgramData').toLowerCase() + path.sep;
  return norm.startsWith(startMenu) || norm.startsWith(windir) || norm.startsWith(programData);
}

function registerIpc() {
  ipcMain.handle('init', () => ({
    state: engine.snapshot(), settings: settings.all(), version: app.getVersion(),
    mica: backdrop.micaActive(), accent: accentColor(), titleBarHeight: TITLE_BAR_HEIGHT,
  }));
  // 'system' | 'light' | 'dark' — also recolours Mica and the window buttons to match.
  ipcMain.handle('set-theme', (_e, theme) => {
    nativeTheme.themeSource = ['light', 'dark'].includes(theme) ? theme : 'system';
    if (win && !win.isDestroyed()) {
      try { win.setTitleBarOverlay(titleBarOverlay()); } catch { /* not supported */ }
    }
    backdrop.refreshAll();
    return nativeTheme.shouldUseDarkColors;
  });
  // Native right-click menu. Items: {id, label} or {type:'separator'}; resolves to the picked id.
  ipcMain.handle('popup-menu', (_e, items) => new Promise((resolve) => {
    if (!win || !Array.isArray(items)) { resolve(null); return; }
    let picked = null;
    const template = items.slice(0, 20).map((it) => (it && it.type === 'separator'
      ? { type: 'separator' }
      : { label: String((it && it.label) || ''), enabled: !(it && it.enabled === false), click: () => { picked = String(it.id); } }));
    Menu.buildFromTemplate(template).popup({ window: win, callback: () => setImmediate(() => resolve(picked)) });
  }));
  ipcMain.handle('list-networks', () => listNetworks().filter((n) => !n.virtual || n.wifi).map(({ id, name, ip, wifi }) => ({ id, name, ip, wifi })));
  ipcMain.handle('refresh', () => engine.refresh());

  ipcMain.handle('pick-files', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('pick-folder-to-send', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? [] : r.filePaths;
  });
  // Names/sizes for the "what to send" tray. Paths described here (picked or dropped by the
  // user) are also the only non-transfer paths the tray may request thumbnails for.
  ipcMain.handle('describe-paths', async (_e, paths) => {
    if (!Array.isArray(paths)) return [];
    const out = [];
    for (const p of paths.filter((x) => typeof x === 'string').slice(0, 500)) {
      try {
        const st = await fs.promises.stat(p);
        if (st.isDirectory()) {
          const files = await expandPaths([p]);
          out.push({ path: p, name: path.basename(p), isDir: true, files: files.length, size: files.reduce((s, f) => s + f.size, 0) });
        } else if (st.isFile()) {
          out.push({ path: p, name: path.basename(p), isDir: false, files: 1, size: st.size });
        } else continue;
        selectionPaths.add(p);
      } catch { /* vanished or unreadable: leave it out */ }
    }
    return out;
  });
  ipcMain.handle('path-thumbnail', (_e, p) => (typeof p === 'string' && selectionPaths.has(p) ? thumbnailOf(p) : null));
  ipcMain.handle('read-clipboard', () => clipboard.readText());
  // A pasted picture (a screenshot, a copied image) becomes a PNG file that can be sent like any file.
  ipcMain.handle('paste-image', async () => {
    const img = clipboard.readImage();
    if (!img || img.isEmpty()) return null;
    const dir = path.join(app.getPath('temp'), 'OnSpot');
    await fs.promises.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const file = path.join(dir, `Pasted image ${stamp}.png`);
    await fs.promises.writeFile(file, img.toPNG());
    selectionPaths.add(file);
    return file;
  });
  // Answers as soon as the files are queued (not when the last one is delivered), so the UI can
  // say "Sending…" right away; progress and the outcome follow through state updates.
  ipcMain.handle('send-files', async (_e, name, paths) => {
    if (typeof name !== 'string' || !Array.isArray(paths)) return { ok: false };
    try { engine.checkCanSend(name); } catch (e) { return { ok: false, error: e.message }; }
    engine.sendFiles(name, paths.filter((p) => typeof p === 'string')).catch((e) => console.error('send failed', e && e.message));
    return { ok: true };
  });
  ipcMain.handle('retry-batch', (_e, batchId) => { engine.retryBatch(String(batchId)).catch(() => {}); });
  ipcMain.handle('clipboard-options', (_e, patch) => engine.setClipboardOptions(patch && typeof patch === 'object' ? patch : {}));
  ipcMain.handle('clipboard-recopy', (_e, id) => engine.recopyClipboard(String(id)));
  ipcMain.handle('clipboard-clear', () => engine.clearClipboardHistory());
  ipcMain.handle('send-text', async (_e, name, text) => {
    try { await engine.sendText(String(name), String(text)); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('clipboard-sync', (_e, name, on) => engine.setClipboardSync(String(name), !!on));
  ipcMain.handle('pair', (_e, name) => engine.pair(String(name)));
  ipcMain.handle('cancel-pair', (_e, name) => engine.cancelPair(String(name)));
  ipcMain.handle('pair-respond', (_e, fp, approved) => engine.respondPair(String(fp), !!approved));
  ipcMain.handle('unpair', (_e, name) => engine.unpair(String(name)));
  ipcMain.handle('clipboard-respond', (_e, name, approved) => engine.respondClipboardRequest(String(name), !!approved));
  ipcMain.handle('copy-text', (_e, text) => clipboard.writeText(String(text)));
  ipcMain.handle('send-clipboard-now', async (_e, name) => {
    const text = clipboard.readText();
    if (!text) return { ok: false, error: 'The clipboard has no text' };
    try { await engine.sendText(String(name), text); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('open-transfer', (_e, id) => openTransfer(id));
  ipcMain.handle('show-transfer', (_e, id) => { const rec = transferFile(id); if (rec) shell.showItemInFolder(rec.path); });
  ipcMain.handle('open-receive-dir', () => openReceiveDir());
  ipcMain.handle('thumbnail', (_e, id) => {
    const rec = transferFile(id);
    return rec ? thumbnailOf(rec.path) : null;
  });
  ipcMain.handle('open-external', (_e, u) => { try { const x = new URL(String(u)); if (x.protocol === 'http:' || x.protocol === 'https:') return shell.openExternal(x.href); } catch { /* ignore */ } });
  ipcMain.handle('clear-history', () => engine.clearHistory());
  ipcMain.handle('retry-transfer', (_e, id) => { engine.retryTransfer(String(id)).catch(() => {}); });
  ipcMain.handle('cancel-transfer', (_e, id) => engine.cancelTransfer(String(id)));

  // Profile photo: pick, crop to a square, shrink; applied only when the user presses Save.
  ipcMain.handle('pick-photo', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose a profile photo',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const jpeg = toProfileJpeg(nativeImage.createFromPath(r.filePaths[0]), true);
    if (!jpeg) return { error: 'That file isn’t a picture OnSpot can read.' };
    const id = avatarStore.putOwn(jpeg);
    pickedPhotos.add(id);
    return { id, url: photoDataUrl(id) };
  });
  ipcMain.handle('photo', (_e, id) => (isAvatarHash(String(id)) ? photoDataUrl(id) : null));

  ipcMain.handle('pick-dir', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled) return null;
    const dir = r.filePaths[0];
    if (isForbiddenReceiveDir(dir)) {
      dialog.showMessageBox(win, { type: 'warning', message: 'Pick a different folder', detail: 'Received files can’t be saved into system or Start Menu folders.' });
      return null;
    }
    lastPickedDir = dir;
    return dir;
  });
  ipcMain.handle('save-settings', async (_e, patch) => {
    if (!patch || typeof patch !== 'object') return settings.all();
    // Photo: null = back to the preset picture; otherwise only one picked in the dialog (or the current one).
    let photo;
    if ('customAvatar' in patch) {
      const v = patch.customAvatar;
      if (v === null || v === '') photo = null;
      else if (typeof v === 'string' && (pickedPhotos.has(v) || v === settings.get('customAvatar')) && avatarStore.has(v)) photo = v;
    }
    const photoChanged = photo !== undefined && (photo || null) !== (settings.get('customAvatar') || null);
    const allowed = {};
    if (typeof patch.deviceName === 'string' && patch.deviceName.trim()) allowed.deviceName = patch.deviceName.trim().slice(0, 40);
    if (Number.isInteger(patch.avatarIndex) && patch.avatarIndex >= 1 && patch.avatarIndex <= 11) allowed.avatarIndex = patch.avatarIndex;
    // Only a folder the user just picked in the native dialog (never an arbitrary string).
    if (typeof patch.receiveDir === 'string' && patch.receiveDir === lastPickedDir) allowed.receiveDir = patch.receiveDir;
    if (patch.connectionMode === 'wifi' || patch.connectionMode === 'hotspot') allowed.connectionMode = patch.connectionMode;
    if (typeof patch.networkInterface === 'string' && patch.networkInterface.length < 100) allowed.networkInterface = patch.networkInterface;
    for (const k of ['onboarded', 'startWithWindows', 'startMinimized']) if (typeof patch[k] === 'boolean') allowed[k] = patch[k];
    const identityChanged = ('deviceName' in allowed && allowed.deviceName !== settings.get('deviceName'))
      || ('avatarIndex' in allowed && allowed.avatarIndex !== settings.get('avatarIndex'))
      || ('connectionMode' in allowed && allowed.connectionMode !== settings.get('connectionMode'))
      || ('networkInterface' in allowed && allowed.networkInterface !== settings.get('networkInterface'));
    settings.set(allowed);
    if (photoChanged) await engine.setPhoto(photo); // re-announces too
    else if (identityChanged) engine.restartDiscovery();
    applyLoginItem();
    return settings.all();
  });
}
