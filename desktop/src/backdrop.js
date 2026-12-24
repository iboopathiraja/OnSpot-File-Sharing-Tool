'use strict';
// Mica (the translucent Windows 11 backdrop) for every OnSpot window, with a safe fallback.
//
// Windows can take Mica away while OnSpot is open: energy saver or the "Transparency effects"
// setting turn transparency off, and after sleep or a monitor change the backdrop is sometimes not
// redrawn. A window that relies on Mica then shows black where the backdrop should be. So windows
// use Mica only while Windows allows transparency, switch to a solid colour when it doesn't, and
// ask Windows to rebuild the backdrop after sleep, unlock and display changes.
const os = require('os');
const { nativeTheme, powerMonitor, screen } = require('electron');

const SUPPORTED = process.platform === 'win32' && Number(os.release().split('.')[2] || 0) >= 22621; // Win 11 22H2+
const tracked = new Map(); // BrowserWindow -> { solid: (dark) => colour, onChange: (mica) => void }

/** True when Mica can be shown right now. */
function micaActive() {
  return SUPPORTED && !nativeTheme.prefersReducedTransparency;
}

function apply(win, entry) {
  if (!win || win.isDestroyed()) return;
  const mica = micaActive();
  try {
    win.setBackgroundMaterial(mica ? 'mica' : 'none');
    win.setBackgroundColor(mica ? '#00000000' : entry.solid(nativeTheme.shouldUseDarkColors));
  } catch { /* older Electron / Windows */ }
  if (entry.onChange) entry.onChange(mica);
}

/** Options for new BrowserWindow(...) matching the current state. */
function windowOptions(solid) {
  const mica = micaActive();
  return { backgroundMaterial: mica ? 'mica' : 'none', backgroundColor: mica ? '#00000000' : solid(nativeTheme.shouldUseDarkColors) };
}

/**
 * Keep a window's backdrop right for its whole life.
 * solid(dark) -> the colour to use without Mica; onChange(mica) -> tell the page (it styles itself).
 */
function track(win, solid, onChange) {
  const entry = { solid, onChange };
  tracked.set(win, entry);
  win.on('closed', () => tracked.delete(win));
  apply(win, entry);
}

/** Re-apply to every window (theme or transparency changed). */
function refreshAll() {
  for (const [win, entry] of tracked) apply(win, entry);
}

/** Make Windows rebuild Mica (it can come back black after sleep or a display change). */
function rebuildAll() {
  if (!micaActive()) { refreshAll(); return; }
  for (const win of tracked.keys()) { try { if (!win.isDestroyed()) win.setBackgroundMaterial('none'); } catch { /* ignore */ } }
  setTimeout(refreshAll, 120);
}

let started = false;
function start() {
  if (started) return;
  started = true;
  nativeTheme.on('updated', refreshAll); // also fires when transparency is turned on/off
  let timer = null;
  const later = () => { clearTimeout(timer); timer = setTimeout(rebuildAll, 800); }; // let the desktop settle first
  powerMonitor.on('resume', later);
  powerMonitor.on('unlock-screen', later);
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, later);
}

module.exports = { SUPPORTED, micaActive, windowOptions, track, refreshAll, rebuildAll, start };
