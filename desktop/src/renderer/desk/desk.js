'use strict';
/* global desk, H264 */
// OnSpot Desk window: shows one phone display (decoded with WebCodecs) and turns mouse, touch, pen
// and keyboard into input for it. The desktop window also has the taskbar islands (phone, dock,
// tray), the Start menu and the notification centre.
const $ = (id) => document.getElementById(id);
const canvas = $('screen');
const g = canvas.getContext('2d', { alpha: false, desynchronized: true });
const stage = $('stage');
const ime = $('ime');
const KEY = { HOME: 3, BACK: 4, APP_SWITCH: 187 };
const TOOL = { FINGER: 0, MOUSE: 1, PEN: 2 };

let me = null; // {kind, label, pkg, icon, serial, options, pinned}
let options = {};
let pinned = [];
let apps = null;
let started = false;
let ended = false;

// ---- helpers --------------------------------------------------------------------------------------
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e[k] = v;
  }
  for (const k of kids) if (k != null && k !== false) e.append(k);
  return e;
}
let toastTimer = 0;
function toast(text, onClick) {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('link', !!onClick);
  t.onclick = onClick || null;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), onClick ? 6000 : 3500);
}
function overlay(show, title, text, { spin = false, close = false } = {}) {
  $('overlay').classList.toggle('show', show);
  if (!show) return;
  $('ovTitle').textContent = title;
  $('ovText').textContent = text || '';
  $('ovSpin').classList.toggle('hidden', !spin);
  $('ovClose').classList.toggle('hidden', !close);
}
$('ovClose').onclick = () => window.close();
const sendKey = (code) => { desk.input({ t: 'key', down: true, code }); desk.input({ t: 'key', down: false, code }); };

// ---- video ----------------------------------------------------------------------------------------
let decoder = null;
let config = null;
let needKey = true;
let latest = null;
let drawQueued = false;
let gotFrame = false;
let noHome = false; // the phone draws no home screen on this desktop (Android 10-12): show our own
let streamCodec = 'h264';
let format = null;

function configure() {
  const codec = H264.codecFor(streamCodec, config);
  if (!codec) return;
  try {
    if (!decoder || decoder.state === 'closed') {
      decoder = new VideoDecoder({ output: onFrame, error: onDecodeError });
    }
    decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' });
    needKey = true;
  } catch (e) {
    console.warn('decoder', e);
    overlay(true, 'This PC can’t show the phone picture', String(e.message || e), { close: true });
  }
}

function onDecodeError(e) {
  console.warn('decode error', e);
  decoder = null;
  needKey = true;
  if (config) configure();
  desk.keyframe();
}

desk.onFormat((f) => {
  format = f;
  streamCodec = f.codec === 'h265' ? 'h265' : 'h264';
  if (me && me.kind === 'mirror' && f.w && f.h) desk.fitWindow(f.w / f.h);
});

desk.onVideo((v) => {
  if (v.config) { config = new Uint8Array(v.data); configure(); return; }
  if (!decoder || decoder.state !== 'configured') return;
  if (needKey && !v.key) return;
  let data = v.data;
  if (v.key && config) {
    data = new Uint8Array(config.length + v.data.length);
    data.set(config);
    data.set(v.data, config.length);
  }
  needKey = false;
  try {
    decoder.decode(new EncodedVideoChunk({ type: v.key ? 'key' : 'delta', timestamp: v.pts, data }));
  } catch (e) { onDecodeError(e); }
});

function onFrame(frame) {
  if (latest) latest.close();
  latest = frame;
  if (!drawQueued) { drawQueued = true; requestAnimationFrame(draw); }
}

function draw() {
  drawQueued = false;
  const f = latest;
  latest = null;
  if (!f) return;
  if (canvas.width !== f.displayWidth || canvas.height !== f.displayHeight) {
    canvas.width = f.displayWidth;
    canvas.height = f.displayHeight;
    layoutCanvas();
  }
  g.drawImage(f, 0, 0);
  f.close();
  if (!gotFrame) { gotFrame = true; overlay(false); }
}

/** Fit the picture in the stage without stretching it. */
function layoutCanvas() {
  if (!canvas.width) return;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  const scale = Math.min(sw / canvas.width, sh / canvas.height);
  canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
  canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
}

// ---- display size follows the window ------------------------------------------------------------------
const stageSize = () => {
  const dpr = window.devicePixelRatio || 1;
  return { width: Math.floor(stage.clientWidth * dpr), height: Math.floor(stage.clientHeight * dpr), dpr };
};
let lastAsked = null;
let resizeTimer = 0;
new ResizeObserver(() => {
  layoutCanvas();
  if (!started || (me && me.kind === 'mirror')) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const s = stageSize();
    if (lastAsked && Math.abs(s.width - lastAsked.width) < 8 && Math.abs(s.height - lastAsked.height) < 8) return;
    lastAsked = s;
    desk.resize(s).catch(() => {});
  }, 350);
}).observe(stage);

// ---- pointer input ----------------------------------------------------------------------------------
function pos(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
    y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
  };
}
const fingers = new Map(); // browser pointerId -> small id (1..9; 0 is the mouse finger)
function freeFinger() {
  const used = new Set(fingers.values());
  for (let i = 1; i < 10; i++) if (!used.has(i)) return i;
  return -1;
}
let mouse = null; // {mode: 'touch'|'mouse'|'pinch'|'right'}
const touchMsg = (action, p, extra = {}) => ({ t: 'touch', action, x: p.x, y: p.y, ...extra });
const mirror = (p) => ({ x: 1 - p.x, y: 1 - p.y });

canvas.addEventListener('pointerdown', (e) => {
  focusKeyboard();
  hideStart();
  const p = pos(e);
  if (e.pointerType === 'mouse') {
    e.preventDefault();
    if (e.button === 0) {
      canvas.setPointerCapture(e.pointerId);
      if (e.ctrlKey && options.mouse !== 'mouse') {
        mouse = { mode: 'pinch' };
        desk.input(touchMsg(0, p, { pointer: 0 }));
        desk.input(touchMsg(0, mirror(p), { pointer: 1 }));
      } else if (options.mouse === 'mouse') {
        mouse = { mode: 'mouse' };
        desk.input(touchMsg(0, p, { tool: TOOL.MOUSE, buttons: 1, actionButton: 1 }));
      } else {
        mouse = { mode: 'touch' };
        desk.input(touchMsg(0, p, { pointer: 0 }));
      }
    } else if (e.button === 2) {
      if (options.rightClick === 'menu') {
        canvas.setPointerCapture(e.pointerId);
        mouse = { mode: 'right' };
        desk.input(touchMsg(0, p, { tool: TOOL.MOUSE, buttons: 2, actionButton: 2 }));
      } else navKey(KEY.BACK);
    } else if (e.button === 1) navKey(KEY.HOME);
    else if (e.button === 3) navKey(KEY.BACK);
    else if (e.button === 4) navKey(KEY.APP_SWITCH);
    return;
  }
  const id = freeFinger();
  if (id < 0) return;
  canvas.setPointerCapture(e.pointerId);
  fingers.set(e.pointerId, id);
  desk.input(touchMsg(0, p, { pointer: id, tool: e.pointerType === 'pen' ? TOOL.PEN : TOOL.FINGER, pressure: e.pressure || 1 }));
});

let hoverQueued = null;
canvas.addEventListener('pointermove', (e) => {
  const p = pos(e);
  if (e.pointerType === 'mouse') {
    if (!mouse) {
      if (!hoverQueued) requestAnimationFrame(() => { desk.input({ t: 'hover', ...hoverQueued }); hoverQueued = null; });
      hoverQueued = p;
      return;
    }
    if (mouse.mode === 'touch') desk.input(touchMsg(2, p, { pointer: 0 }));
    else if (mouse.mode === 'mouse') desk.input(touchMsg(2, p, { tool: TOOL.MOUSE, buttons: 1 }));
    else if (mouse.mode === 'right') desk.input(touchMsg(2, p, { tool: TOOL.MOUSE, buttons: 2 }));
    else if (mouse.mode === 'pinch') { desk.input(touchMsg(2, p, { pointer: 0 })); desk.input(touchMsg(2, mirror(p), { pointer: 1 })); }
    return;
  }
  const id = fingers.get(e.pointerId);
  if (id !== undefined) desk.input(touchMsg(2, p, { pointer: id, tool: e.pointerType === 'pen' ? TOOL.PEN : TOOL.FINGER, pressure: e.pressure || 1 }));
});

function pointerEnd(e, cancel) {
  const p = pos(e);
  const action = cancel ? 3 : 1;
  if (e.pointerType === 'mouse') {
    if (!mouse) return;
    if (mouse.mode === 'touch' && e.button <= 0) desk.input(touchMsg(action, p, { pointer: 0 }));
    else if (mouse.mode === 'mouse' && e.button <= 0) desk.input(touchMsg(action, p, { tool: TOOL.MOUSE, buttons: 0, actionButton: 1 }));
    else if (mouse.mode === 'right' && (e.button === 2 || cancel)) desk.input(touchMsg(action, p, { tool: TOOL.MOUSE, buttons: 0, actionButton: 2 }));
    else if (mouse.mode === 'pinch') { desk.input(touchMsg(action, mirror(p), { pointer: 1 })); desk.input(touchMsg(action, p, { pointer: 0 })); }
    else return;
    mouse = null;
    return;
  }
  const id = fingers.get(e.pointerId);
  if (id === undefined) return;
  fingers.delete(e.pointerId);
  desk.input(touchMsg(action, p, { pointer: id, tool: e.pointerType === 'pen' ? TOOL.PEN : TOOL.FINGER }));
}
canvas.addEventListener('pointerup', (e) => pointerEnd(e, false));
canvas.addEventListener('pointercancel', (e) => pointerEnd(e, true));
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('auxclick', (e) => e.preventDefault());
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const k = e.deltaMode === 1 ? 1 / 3 : e.deltaMode === 2 ? 3 : 1 / 100; // lines | pages | pixels -> notches
  const p = pos(e);
  desk.input({ t: 'scroll', x: p.x, y: p.y, h: -e.deltaX * k, v: -e.deltaY * k });
}, { passive: false });

// ---- keyboard ----------------------------------------------------------------------------------------
// Keys are read from a hidden text box so Windows input methods (Tamil, Hindi, Chinese, emoji
// panel Win+.) work: their finished text arrives as one compositionend / input event.
function focusKeyboard() { if (document.activeElement !== $('stSearch')) ime.focus({ preventScroll: true }); }
window.addEventListener('focus', () => setTimeout(focusKeyboard, 0));
canvas.addEventListener('mousedown', () => setTimeout(focusKeyboard, 0));

const kbMsg = (e, type) => ({
  t: 'kb', type, code: e.code, key: e.key, repeat: e.repeat,
  shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey, altGraph: e.getModifierState('AltGraph'),
});

function localShortcut(e) {
  if (e.key === 'F11') { toggleFull(); return true; }
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyS') { screenshot(); return true; }
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyR') { toggleRecording(); return true; }
  if (me && me.kind === 'desktop' && e.ctrlKey && e.shiftKey && e.code === 'KeyA') { toggleStart(); return true; }
  if (me && me.kind === 'desktop' && e.ctrlKey && e.shiftKey && e.code === 'KeyD') { toggleTaskbar(); return true; }
  return false;
}

ime.addEventListener('keydown', (e) => {
  if (e.isComposing || e.key === 'Process' || e.keyCode === 229) return;
  e.preventDefault();
  if (e.key === 'Escape' && (flyout || startOpen())) { closeFlyout(); hideStart(); return; }
  if (localShortcut(e)) return;
  if (e.ctrlKey && !e.altKey && e.code === 'KeyV' && options.clipboard) {
    desk.syncClipboard().finally(() => desk.input(kbMsg(e, 'down')));
    return;
  }
  desk.input(kbMsg(e, 'down'));
});
ime.addEventListener('keyup', (e) => {
  if (e.isComposing || e.key === 'Process') return;
  e.preventDefault();
  desk.input(kbMsg(e, 'up'));
});
ime.addEventListener('compositionend', (e) => {
  if (e.data) desk.input({ t: 'text', text: e.data });
  ime.value = '';
});
ime.addEventListener('input', (e) => {
  if (e.isComposing) return;
  if (ime.value) { desk.input({ t: 'text', text: ime.value }); ime.value = ''; } // emoji panel, dictation
});


// ---- small UI kit: flyouts, menus, tooltips ------------------------------------------------------------
let flyout = null;
function closeFlyout() {
  if (!flyout) return;
  const { el: f, onClose, anchor } = flyout;
  flyout = null;
  f.remove();
  if (anchor) anchor.classList.remove('open');
  if (onClose) onClose();
}
/** A glass panel next to `anchor` (above it when there is room, like taskbar flyouts) or at a point. */
function openFlyout(anchor, content, { at = null, align = 'start', onClose = null, cls = '' } = {}) {
  closeFlyout();
  hideTip();
  const f = el('div', { class: `flyout ${cls}` }, content);
  document.body.append(f);
  const r = at ? { left: at.x, right: at.x, top: at.y, bottom: at.y, width: 0 } : anchor.getBoundingClientRect();
  const fw = f.offsetWidth, fh = f.offsetHeight;
  let x = align === 'end' ? r.right - fw : align === 'center' ? r.left + r.width / 2 - fw / 2 : r.left;
  let y = at ? r.top : r.top - fh - 10;
  if (!at && y < 52) y = r.bottom + 8;
  x = Math.max(8, Math.min(innerWidth - fw - 8, x));
  y = Math.max(8, Math.min(innerHeight - fh - 8, y));
  f.style.left = `${x}px`;
  f.style.top = `${y}px`;
  flyout = { el: f, anchor: at ? null : anchor, onClose };
  if (anchor && !at) anchor.classList.add('open');
  return f;
}
document.addEventListener('pointerdown', (e) => {
  if (flyout && !flyout.el.contains(e.target) && !(flyout.anchor && flyout.anchor.contains(e.target))) closeFlyout();
}, true);
window.addEventListener('blur', () => { closeFlyout(); hideTip(); });

/** Context menu with icons. items: {id, label, icon, checked, danger, disabled} | 'sep'. Resolves to the id. */
function menu(where, items) {
  return new Promise((resolve) => {
    let picked = null;
    const list = el('div', { role: 'menu' });
    for (const it of items.filter(Boolean)) {
      if (it === 'sep') { list.append(el('div', { class: 'msep' })); continue; }
      list.append(el('button', {
        class: `mi${it.danger ? ' danger' : ''}`, role: 'menuitem', disabled: !!it.disabled,
        onclick: () => { picked = it.id; closeFlyout(); },
      }, el('i', { class: 'fi' }, it.icon || ''), el('span', {}, it.label), it.checked ? el('i', { class: 'fi check' }, '\uE73E') : null));
    }
    const at = where instanceof MouseEvent ? { x: where.clientX, y: where.clientY } : null;
    openFlyout(at ? null : where, list, { at, align: 'end', onClose: () => resolve(picked) });
  });
}

let tipTimer = 0;
let tipFor = null;
function hideTip() { clearTimeout(tipTimer); tipFor = null; $('tip').classList.add('hidden'); }
document.addEventListener('pointerover', (e) => {
  const t = e.target.closest && e.target.closest('[data-tip]');
  if (t === tipFor) return;
  hideTip();
  if (!t || !t.dataset.tip || flyout) return;
  tipFor = t;
  tipTimer = setTimeout(() => {
    const tip = $('tip');
    tip.textContent = t.dataset.tip;
    tip.classList.remove('hidden');
    const r = t.getBoundingClientRect();
    const inBar = !!t.closest('#taskbar');
    const x = Math.max(6, Math.min(innerWidth - tip.offsetWidth - 6, r.left + r.width / 2 - tip.offsetWidth / 2));
    tip.style.left = `${x}px`;
    const above = inBar && tbMode === 'show'; // the bar sits at the bottom only when always shown
    tip.style.top = `${above ? r.top - tip.offsetHeight - 8 : r.bottom + 8}px`;
  }, 450);
});
document.addEventListener('pointerdown', hideTip, true);

const ago = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
};

// ---- theme, accent and app colours -----------------------------------------------------------------------
function applyTheme(t) {
  if (!t) return;
  document.documentElement.dataset.theme = t.dark ? 'dark' : 'light';
  document.documentElement.classList.toggle('mica', !!t.mica);
  const root = document.documentElement.style;
  if (t.accent) {
    // The Windows accent is often very dark (or light); keep it readable on this theme.
    const [r, g, b] = hexRgb(t.accent);
    const l = luminance(r, g, b);
    const shift = t.dark ? (l < 0.35 ? 0.45 : 0) : (l > 0.5 ? -0.35 : 0);
    const c = shift > 0 ? mixRgb([r, g, b], [255, 255, 255], shift) : shift < 0 ? mixRgb([r, g, b], [0, 0, 0], -shift) : [r, g, b];
    root.setProperty('--accent', `rgb(${c.join(',')})`);
    root.setProperty('--accent-ink', luminance(...c) > 0.5 ? '#0b1220' : '#ffffff');
  } else {
    root.removeProperty('--accent');
    root.removeProperty('--accent-ink');
  }
  if (me && me.kind === 'app') tintTitle();
}
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const luminance = (r, g, b) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
const mixRgb = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

/** The most characteristic colour of an app icon (its most saturated well-lit pixels). */
const tintCache = new Map();
function iconTint(src) {
  if (!src) return Promise.resolve(null);
  if (tintCache.has(src)) return tintCache.get(src);
  const p = new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = 24;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 24, 24);
      const d = x.getImageData(0, 0, 24, 24).data;
      let best = [], all = [0, 0, 0, 0];
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 200) continue;
        const [r, g, b] = [d[i], d[i + 1], d[i + 2]];
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const sat = mx ? (mx - mn) / mx : 0;
        all = [all[0] + r, all[1] + g, all[2] + b, all[3] + 1];
        if (sat > 0.35 && mx > 70) best.push([r, g, b, sat]);
      }
      if (best.length >= 8) {
        best.sort((a, b) => b[3] - a[3]);
        best = best.slice(0, Math.max(8, best.length >> 1));
        const n = best.length;
        resolve(best.reduce((s, v) => [s[0] + v[0] / n, s[1] + v[1] / n, s[2] + v[2] / n], [0, 0, 0]).map(Math.round));
      } else resolve(all[3] ? [all[0] / all[3], all[1] / all[3], all[2] / all[3]].map(Math.round) : null);
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
  tintCache.set(src, p);
  return p;
}
function tintElement(node, a) {
  if (!a || !a.icon) return;
  iconTint(a.icon).then((c) => { if (c) node.style.setProperty('--tint', `rgb(${c.join(',')})`); });
}

/** App windows wear their app's colour in the title bar. */
async function tintTitle() {
  const c = me && me.icon ? await iconTint(me.icon) : null;
  if (!c) return;
  const dark = document.documentElement.dataset.theme !== 'light';
  const bg = mixRgb(c, dark ? [28, 31, 38] : [255, 255, 255], dark ? 0.62 : 0.84);
  const ink = luminance(...bg) > 0.55 ? '#1b1e24' : '#ffffff';
  document.body.style.setProperty('--title-tint', `rgb(${bg.join(',')})`);
  document.body.style.setProperty('--title-ink', ink);
  document.body.classList.add('tinted');
  desk.titlebar(ink);
}

// ---- title bar tools ---------------------------------------------------------------------------------
$('tBack').onclick = () => sendKey(KEY.BACK);
$('tHome').onclick = () => sendKey(KEY.HOME);
$('tRecents').onclick = () => sendKey(KEY.APP_SWITCH);
$('tFull').onclick = () => toggleFull();
$('tShot').onclick = () => screenshot();
$('tRec').onclick = () => toggleRecording();
$('tRotate').onclick = () => desk.rotate().catch(() => {});
$('tSound').onclick = () => toggleSound();
$('bSound').onclick = () => toggleSound();
$('tMore').onclick = () => moreMenu($('tMore'));

async function toggleSound() {
  options.sound = await desk.sound(!options.sound);
  renderSound();
  toast(options.sound ? 'Phone sound plays on this PC' : 'Phone sound is back on the phone');
}
function renderSound() {
  for (const b of [$('tSound'), $('bSound')]) {
    b.classList.toggle('off', !options.sound);
    b.querySelector('.fi').textContent = options.sound ? '\uE767' : '\uE74F';
    b.dataset.tip = options.sound ? 'Phone sound plays here' : 'Phone sound stays on the phone';
  }
}

let screenOff = false;
function setScreen(off) {
  screenOff = off;
  $('bScreen').classList.toggle('on', off);
  $('bScreen').dataset.tip = off ? 'Turn the phone screen back on' : 'Turn the phone screen off (your apps keep running here)';
  desk.screen(!off).catch(() => {});
  toast(off ? 'Phone screen is off. Your apps keep running here.' : 'Phone screen is on');
}

async function moreMenu(anchor) {
  const myTask = me.kind === 'app' ? await findMyTask() : null;
  const id = await menu(anchor, [
    { id: 'screen', icon: '\uE7E8', label: screenOff ? 'Turn the phone screen on' : 'Turn the phone screen off' },
    me.kind === 'mirror' ? { id: 'rotate', icon: '\uE7AD', label: 'Turn the phone screen' } : null,
    { id: 'sound', icon: '\uE767', label: 'Play phone sound here', checked: !!options.sound },
    { id: 'full', icon: '\uE740', label: 'Full screen' },
    'sep',
    { id: 'notif', icon: '\uEA8F', label: 'Phone notification shade' },
    { id: 'quick', icon: '\uE713', label: 'Phone quick settings' },
    'sep',
    myTask ? { id: 'todesk', icon: '\uE7F4', label: 'Move to the phone desktop' } : null,
    me.kind !== 'desktop' ? { id: 'desktop', icon: '\uE7F4', label: 'Open the phone desktop' } : null,
    me.kind !== 'mirror' ? { id: 'mirror', icon: '\uE772', label: 'Show the phone’s own screen' } : null,
    me.kind === 'desktop' ? { id: 'taskbar', icon: '\uE75B', label: 'Taskbar options' } : null,
    'sep',
    { id: 'rec', icon: '\uE7C8', label: recorder ? 'Stop recording' : 'Record this window' },
    { id: 'shot', icon: '\uE722', label: 'Screenshot' },
  ]);
  if (id === 'screen') setScreen(!screenOff);
  if (id === 'rotate') desk.rotate().catch(() => {});
  if (id === 'sound') toggleSound();
  if (id === 'full') toggleFull();
  if (id === 'notif') desk.panel('notifications');
  if (id === 'quick') desk.panel('settings');
  if (id === 'todesk') desk.task('desktop', myTask.task, myTask.pkg).catch((e) => toast(cleanErr(e)));
  if (id === 'desktop' || id === 'mirror') desk.openWindow(id);
  if (id === 'rec') toggleRecording();
  if (id === 'shot') screenshot();
  if (id === 'taskbar') taskbarMenu(anchor);
}

async function findMyTask() {
  const r = await desk.tasks().catch(() => null);
  return r ? r.tasks.find((t) => t.display === r.display && t.pkg === me.pkg) || r.tasks.find((t) => t.display === r.display) : null;
}
const cleanErr = (e) => String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
// ---- phone sound: Opus (WebCodecs) or PCM, played with a short jitter buffer -------------------------
let actx = null;
let gain = null;
let recDest = null;
let adec = null;
let audioFormat = null;
let nextAt = 0;
function audioContext() {
  if (!actx) {
    actx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    gain = actx.createGain();
    gain.connect(actx.destination);
    recDest = actx.createMediaStreamDestination(); // recordings include the sound
    gain.connect(recDest);
  }
  return actx;
}
function schedule(buf) {
  const now = actx.currentTime;
  if (nextAt < now + 0.02 || nextAt > now + 0.35) nextAt = now + 0.06; // late or drifting: resync
  const src = actx.createBufferSource();
  src.buffer = buf;
  src.connect(gain);
  src.start(nextAt);
  nextAt += buf.duration;
}
desk.onAudioFormat((f) => {
  audioFormat = f;
  audioContext();
  if (adec) { try { adec.close(); } catch { /* closed */ } }
  adec = null;
  nextAt = 0;
  if (f.codec === 'opus' && typeof AudioDecoder !== 'undefined') {
    adec = new AudioDecoder({
      output: (ad) => {
        const n = ad.numberOfFrames, ch = ad.numberOfChannels;
        const buf = actx.createBuffer(ch, n, ad.sampleRate);
        for (let i = 0; i < ch; i++) {
          const plane = new Float32Array(n);
          ad.copyTo(plane, { planeIndex: i, format: 'f32-planar' });
          buf.copyToChannel(plane, i);
        }
        ad.close();
        schedule(buf);
      },
      error: (e) => console.warn('audio', e),
    });
    adec.configure({ codec: 'opus', sampleRate: f.rate || 48000, numberOfChannels: f.channels || 2 });
  }
});
desk.onAudio((p) => {
  if (!audioFormat || p.type === 'config') return;
  if (p.type === 'opus' && adec && adec.state === 'configured') {
    try { adec.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.pts, data: p.data })); } catch (e) { console.warn(e); }
  } else if (p.type === 'pcm') {
    const ch = audioFormat.channels || 2;
    const s16 = new Int16Array(new Uint8Array(p.data).buffer);
    const n = Math.floor(s16.length / ch);
    const buf = actx.createBuffer(ch, n, audioFormat.rate || 48000);
    for (let c = 0; c < ch; c++) {
      const plane = new Float32Array(n);
      for (let i = 0; i < n; i++) plane[i] = s16[i * ch + c] / 32768;
      buf.copyToChannel(plane, c);
    }
    schedule(buf);
  }
});

// ---- screen recording: the window (and the phone's sound) to a WebM file -----------------------------
let recorder = null;
let recQueue = Promise.resolve();
let recStarted = 0;
let recTick = 0;
async function toggleRecording() {
  if (recorder) { recorder.stop(); return; }
  if (!gotFrame) return;
  const file = await desk.recStart();
  if (!file) return;
  const stream = canvas.captureStream(options.fps || 60);
  if (recDest) for (const t of recDest.stream.getAudioTracks()) stream.addTrack(t);
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 10e6 });
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    recQueue = recQueue.then(async () => desk.recChunk(new Uint8Array(await e.data.arrayBuffer())));
  };
  recorder.onstop = async () => {
    await recQueue;
    const saved = await desk.recStop();
    recorder = null;
    clearInterval(recTick);
    for (const b of [$('tRec'), $('bRec')]) b.classList.remove('recording');
    $('recBadge').classList.add('hidden');
    if (saved) toast('Recording saved to Videos\\OnSpot. Click to show it.', () => desk.showFile(saved));
  };
  recorder.start(1000);
  recStarted = Date.now();
  for (const b of [$('tRec'), $('bRec')]) b.classList.add('recording');
  $('recBadge').classList.remove('hidden');
  const tick = () => { const t = Math.floor((Date.now() - recStarted) / 1000); $('recTime').textContent = `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  tick();
  recTick = setInterval(tick, 500);
}
async function toggleFull() {
  const full = await desk.fullscreen();
  document.body.classList.toggle('full', full);
  focusKeyboard();
}
async function screenshot() {
  if (!gotFrame) return;
  const file = await desk.screenshot(canvas.toDataURL('image/png'));
  if (file) toast('Screenshot saved to Pictures\\OnSpot. Click to show it.', () => desk.showFile(file));
}

// ---- files: drop anywhere on the window ------------------------------------------------------------------
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer && e.dataTransfer.types) || []].includes('Files');
document.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('dropHint').classList.remove('hidden'); });
document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropHint').classList.add('hidden'); } });
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('dropHint').classList.add('hidden');
  const paths = [...e.dataTransfer.files].map((f) => desk.pathForFile(f)).filter(Boolean);
  if (!paths.length) return;
  toast(`Sending ${paths.length === 1 ? 'the file' : `${paths.length} files`} to the phone…`);
  reportSent(await desk.dropFiles(paths));
});
function reportSent(res) {
  if (!res || !res.length) return;
  const ok = res.filter((r) => r.ok);
  const bad = res.filter((r) => !r.ok);
  if (bad.length) toast(`${bad[0].name}: ${bad[0].error}`);
  else if (ok.some((r) => r.installed)) { toast(`Installed ${ok.filter((r) => r.installed).map((r) => r.name).join(', ')}`); loadApps(true); }
  else toast(ok.length === 1 ? `${ok[0].name} is in the phone’s Download folder` : `${ok.length} files are in the phone’s Download folder`);
}

// ---- apps, dock and running apps ----------------------------------------------------------------------------
const appByPkg = (pkg) => (apps || []).find((a) => a.pkg === pkg);
const fallbackApp = (pkg) => ({ pkg, label: pkg.split('.').pop() });
function appIcon(a) {
  if (a && a.icon) return el('img', { src: a.icon, alt: '', draggable: false });
  // No icon from the phone: the app's first letter on a colour of its own (the same every time).
  const name = (a && (a.label || a.pkg)) || '?';
  const m = el('span', { class: 'mono' }, name.slice(0, 1).toUpperCase());
  let h = 0;
  for (const ch of (a && a.pkg) || name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  m.style.setProperty('--mono-h', String(h));
  return m;
}

let tasks = []; // apps running on this window's display, newest first
const taskOf = (pkg) => tasks.find((t) => t.pkg === pkg);

// Recently opened apps (per phone), for "Jump back in".
const recentKey = () => `onspot.desk.recent.${me && me.serial}`;
function recentApps() { try { return JSON.parse(localStorage.getItem(recentKey()) || '[]'); } catch { return []; } }
function recordLaunch(pkg) {
  const list = recentApps().filter((r) => r.pkg !== pkg);
  list.unshift({ pkg, at: Date.now() });
  localStorage.setItem(recentKey(), JSON.stringify(list.slice(0, 12)));
}

async function appMenu(e, a) {
  e.preventDefault();
  e.stopPropagation();
  const isPinned = pinned.includes(a.pkg);
  const t = taskOf(a.pkg);
  const id = await menu(e, [
    { id: 'open', icon: '\uE768', label: t ? 'Show' : 'Open' },
    { id: 'window', icon: '\uE8A7', label: t ? 'Move to its own window' : 'Open in its own window' },
    { id: 'pin', icon: isPinned ? '\uE77A' : '\uE718', label: isPinned ? 'Unpin' : 'Pin to Start and taskbar' },
    t ? 'sep' : null,
    t ? { id: 'close', icon: '\uE711', label: 'Close', danger: true } : null,
  ]);
  if (id === 'open') launch(a.pkg);
  if (id === 'window') { hideStart(); recordLaunch(a.pkg); if (t) desk.task('window', t.task, a.pkg); else desk.openAppWindow(a.pkg); }
  if (id === 'close') { await desk.task('close', t.task).catch(() => {}); pollTasks(); }
  if (id === 'pin') { pinned = await desk.pin(me.serial, a.pkg, !isPinned); renderPins(); renderStart(); }
}

async function pollTasks() {
  if (document.visibilityState !== 'visible') return;
  const r = await desk.tasks().catch(() => null);
  if (!r) return;
  const mine = r.tasks.filter((t) => t.display === r.display);
  const key = (l) => l.map((t) => `${t.task}:${t.pkg}`).join(',');
  if (key(mine) === key(tasks)) { updateEmptyDesk(); return; }
  tasks = mine;
  renderPins();
  if (switcherOpen()) renderSwitcher();
  if (startOpen() && startView === 'home' && !$('stSearch').value.trim()) renderHome();
}

// ---- phones without their own home screen (Android 10-12 desktops) ------------------------------------------
// Android draws no home screen, wallpaper or recents on such a desktop, and its Home and Recents keys act on
// the phone's own screen. So the window supplies them: Home shows this desktop (apps keep running, on the
// taskbar), Recents opens a switcher of the apps open here, and Back only goes to an app that is in front.
let homeShown = false;
let deskIconsKey = '';

function updateEmptyDesk() {
  const on = noHome && (homeShown || !tasks.length);
  document.body.classList.toggle('empty-desk', on);
  if (on) renderDeskIcons();
}
$('emptyStart').onclick = () => showStart();

function renderDeskIcons() {
  if (!apps) return;
  let list = pinned.map(appByPkg).filter(Boolean);
  if (!list.length) list = [...new Set([...recentApps().map((r) => appByPkg(r.pkg)).filter(Boolean), ...apps])].slice(0, 12);
  const key = list.map((a) => `${a.pkg}:${a.icon ? 1 : 0}`).join(',');
  if (key === deskIconsKey) return;
  deskIconsKey = key;
  const box = $('deskIcons');
  box.textContent = '';
  for (const a of list) {
    const b = el('button', { class: 'desk-icon', onclick: () => launch(a.pkg), oncontextmenu: (e) => appMenu(e, a) }, appIcon(a), el('span', {}, a.label));
    b.title = a.label;
    box.append(b);
  }
}

function goHome() {
  hideSwitcher();
  hideStart();
  homeShown = true;
  updateEmptyDesk();
}

/** Back, Home and Recents from the bar, the mouse's extra buttons and the right button. */
function navKey(code) {
  if (!noHome) { sendKey(code); return; }
  if (code === KEY.HOME) { goHome(); return; }
  if (code === KEY.APP_SWITCH) { toggleSwitcher(); return; }
  if (switcherOpen()) { hideSwitcher(); return; }
  if (startOpen()) { hideStart(); return; }
  if (homeShown || !tasks.length) return; // nothing in front here: the key would reach the phone's own screen
  sendKey(code);
  setTimeout(pollTasks, 600);
}

const switcherOpen = () => !$('switcher').classList.contains('hidden');
function toggleSwitcher() { if (switcherOpen()) hideSwitcher(); else showSwitcher(); }
async function showSwitcher() {
  hideStart();
  closeFlyout();
  renderSwitcher();
  $('switcher').classList.remove('hidden');
  await pollTasks();
}
function hideSwitcher() {
  if (!switcherOpen()) return;
  $('switcher').classList.add('hidden');
  focusKeyboard();
}
function renderSwitcher() {
  const box = $('swList');
  box.textContent = '';
  $('swCloseAll').classList.toggle('hidden', !tasks.length);
  if (!tasks.length) { box.append(el('div', { class: 'st-empty' }, 'No apps are open on this desktop.')); return; }
  tasks.forEach((t, i) => {
    const a = appByPkg(t.pkg) || fallbackApp(t.pkg);
    const open = el('button', { class: `sw-open${i === 0 && !homeShown ? ' front' : ''}`, onclick: () => { hideSwitcher(); launch(t.pkg); } }, appIcon(a), el('span', {}, a.label));
    const close = el('button', { class: 'sw-x', onclick: async () => { await desk.task('close', t.task).catch(() => {}); await pollTasks(); } }, el('i', { class: 'fi' }, '\uE711'));
    close.title = `Close ${a.label}`;
    box.append(el('div', { class: 'sw-card' }, open, close));
  });
}
$('swCloseAll').onclick = async () => {
  for (const t of tasks) await desk.task('close', t.task).catch(() => {});
  await pollTasks();
};
document.addEventListener('pointerdown', (e) => {
  if (switcherOpen() && !e.target.closest('#switcher, #bRecents')) hideSwitcher();
}, true);

function launch(pkg, fromBar = false) {
  const t = taskOf(pkg);
  // Like Windows: clicking the app that is in front on the taskbar puts it away (shows the desktop).
  if (fromBar && noHome && t && tasks[0] === t && !homeShown) { goHome(); return; }
  hideStart();
  hideSwitcher();
  recordLaunch(pkg);
  if (homeShown) { homeShown = false; updateEmptyDesk(); }
  const btn = document.querySelector(`.dk[data-pkg="${CSS.escape(pkg)}"]`);
  if (btn) { btn.classList.remove('launching'); void btn.offsetWidth; btn.classList.add('launching'); }
  if (t) { desk.task('front', t.task).catch(() => {}); focusKeyboard(); setTimeout(pollTasks, 400); return; }
  setTimeout(pollTasks, 700);
  setTimeout(pollTasks, 1500);
  desk.launch(pkg).catch((err) => toast(cleanErr(err)));
  focusKeyboard();
}

function renderPins() {
  const front = tasks[0] && tasks[0].pkg;
  const button = (a) => {
    const t = taskOf(a.pkg);
    const b = el('button', {
      class: `dk${t ? ' run' : ''}${front === a.pkg ? ' front' : ''}`,
      onclick: () => launch(a.pkg, true), oncontextmenu: (e) => appMenu(e, a),
    }, appIcon(a));
    b.dataset.pkg = a.pkg;
    b.dataset.tip = t ? `${a.label} (open)` : a.label;
    tintElement(b, a); // the front app's halo takes its icon colour
    return b;
  };
  const box = $('pins');
  box.textContent = '';
  for (const pkg of pinned) { const a = appByPkg(pkg); if (a) box.append(button(a)); }
  const run = $('running');
  run.textContent = '';
  const seen = new Set(pinned);
  for (const t of tasks) {
    if (seen.has(t.pkg)) continue;
    seen.add(t.pkg);
    run.append(button(appByPkg(t.pkg) || fallbackApp(t.pkg)));
  }
  updateEmptyDesk(); // pins and app icons show on the desktop too
}

async function loadApps(refresh) {
  try {
    apps = await desk.apps(refresh);
    renderPins();
    if (startOpen()) renderStart();
  } catch {
    toast('Couldn’t read the phone’s apps. Try reopening the window.');
  }
}

// ---- Start ---------------------------------------------------------------------------------------------
let startView = 'home';
const startOpen = () => !$('start').classList.contains('hidden');
function toggleStart() { if (startOpen()) hideStart(); else showStart(); }
function showStart() {
  closeFlyout();
  revealTaskbar();
  startView = 'home';
  $('start').classList.remove('hidden');
  $('bStart').classList.add('open');
  $('stSearch').value = '';
  renderStart();
  $('stSearch').focus();
  if (!apps) loadApps(false);
}
function hideStart() {
  if (!startOpen()) return;
  $('start').classList.add('hidden');
  $('bStart').classList.remove('open');
  $('stLetters').classList.add('hidden');
  focusKeyboard();
}

function tile(a) {
  const t = el('button', { class: `tile${taskOf(a.pkg) ? ' run' : ''}`, onclick: () => launch(a.pkg), oncontextmenu: (e) => appMenu(e, a) }, appIcon(a), el('span', {}, a.label));
  t.dataset.tip = taskOf(a.pkg) ? `${a.label} (open)` : a.label;
  tintElement(t, a);
  return t;
}
function row(a, extra = null) {
  return el('button', { class: 'row', onclick: () => launch(a.pkg), oncontextmenu: (e) => appMenu(e, a) },
    appIcon(a), el('span', { class: 'grow' }, el('b', {}, a.label)), extra);
}

function renderStart() {
  const q = $('stSearch').value.trim();
  $('stHome').classList.toggle('hidden', !!q || startView !== 'home');
  $('stAll').classList.toggle('hidden', !!q || startView !== 'all');
  $('stResults').classList.toggle('hidden', !q);
  if (q) renderResults(q);
  else if (startView === 'all') renderAll();
  else renderHome();
}

function renderHome() {
  const box = $('stPinned');
  box.textContent = '';
  const title = $('stPinTitle');
  title.textContent = 'Pinned';
  if (!apps) { box.append(el('div', { class: 'st-empty' }, 'Reading the phone’s apps…')); }
  else {
    let list = pinned.map(appByPkg).filter(Boolean);
    if (!list.length) {
      // Nothing pinned yet: suggest what was used lately, then the rest alphabetically.
      const recent = recentApps().map((r) => appByPkg(r.pkg)).filter(Boolean);
      list = [...new Set([...recent, ...apps])].slice(0, 12);
      title.textContent = 'Suggested';
      title.append(el('span', { class: 'st-sub' }, 'Right-click an app to pin it here and on the taskbar'));
    }
    for (const a of list.slice(0, 18)) box.append(tile(a));
  }
  const rec = $('stRecent');
  rec.textContent = '';
  const recent = recentApps().filter((r) => appByPkg(r.pkg)).slice(0, 6);
  if (!recent.length) rec.append(el('div', { class: 'st-empty' }, 'Apps you open show up here.'));
  for (const r of recent) {
    const a = appByPkg(r.pkg);
    const running = taskOf(r.pkg);
    const b = el('button', { class: 'rc', onclick: () => launch(a.pkg), oncontextmenu: (e) => appMenu(e, a) },
      appIcon(a), el('span', {}, el('b', {}, a.label), el('small', { class: running ? 'live' : '' }, running ? 'Open now' : ago(r.at))));
    tintElement(b, a);
    rec.append(b);
  }
  // The panel takes on the colour of the app used last.
  const last = recent.length ? appByPkg(recent[0].pkg) : null;
  if (last && last.icon) iconTint(last.icon).then((c) => { if (c) $('start').style.setProperty('--st-tint', `rgb(${c.join(',')})`); });
}

const letterOf = (a) => { const c = (a.label || '#').trim().charAt(0).toUpperCase(); return /[A-Z]/.test(c) ? c : '#'; };
function renderAll() {
  const box = $('stList');
  box.textContent = '';
  if (!apps) { box.append(el('div', { class: 'st-empty' }, 'Reading the phone’s apps…')); return; }
  let cur = null;
  for (const a of apps) {
    const L = letterOf(a);
    if (L !== cur) {
      cur = L;
      const h = el('button', { class: 'letter', onclick: () => showLetters() }, L);
      h.dataset.letter = L;
      h.dataset.tip = 'Jump to a letter';
      box.append(h);
    }
    box.append(row(a, pinned.includes(a.pkg) ? el('i', { class: 'fi' }, '\uE718') : null));
  }
}
function showLetters() {
  const grid = $('stLetters');
  grid.textContent = '';
  const have = new Set((apps || []).map(letterOf));
  for (const L of ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']) {
    grid.append(el('button', {
      disabled: !have.has(L),
      onclick: () => {
        grid.classList.add('hidden');
        const h = $('stList').querySelector(`[data-letter="${L}"]`);
        if (h) $('stAll').scrollTop = h.offsetTop - 6;
      },
    }, L));
  }
  grid.classList.remove('hidden');
}

function score(a, q) {
  const l = a.label.toLowerCase(), p = a.pkg.toLowerCase();
  if (l === q) return 100;
  if (l.startsWith(q)) return 80;
  if (l.split(/[\s\-_.]+/).some((w) => w.startsWith(q))) return 60;
  if (l.includes(q)) return 40;
  if (p.includes(q)) return 20;
  return 0;
}
let bestMatch = null;
function renderResults(raw) {
  const q = raw.toLowerCase();
  const box = $('stResults');
  box.textContent = '';
  const hits = (apps || []).map((a) => [score(a, q), a]).filter(([s]) => s > 0).sort((x, y) => y[0] - x[0]).map(([, a]) => a);
  bestMatch = hits[0] || null;
  if (bestMatch) {
    const a = bestMatch;
    const isPinned = pinned.includes(a.pkg);
    const card = el('div', { class: 'best' }, appIcon(a), el('span', { class: 'grow' },
      el('b', {}, a.label), el('small', {}, taskOf(a.pkg) ? 'Open now' : 'App'),
      el('span', { class: 'acts' },
        el('button', { class: 'primary', onclick: () => launch(a.pkg) }, 'Open'),
        el('button', { onclick: () => { hideStart(); recordLaunch(a.pkg); desk.openAppWindow(a.pkg); } }, 'Open in its own window'),
        el('button', { onclick: async () => { pinned = await desk.pin(me.serial, a.pkg, !isPinned); renderPins(); renderStart(); } }, isPinned ? 'Unpin' : 'Pin'))));
    tintElement(card, a);
    box.append(card);
  }
  if (hits.length > 1) {
    box.append(el('div', { class: 'res-head' }, 'Apps'));
    for (const a of hits.slice(1, 9)) box.append(row(a));
  }
  if (!hits.length && apps) box.append(el('div', { class: 'res-head' }, `No apps on the phone match “${raw}”.`));
  box.append(el('div', { class: 'res-head' }, 'Search on the phone'));
  box.append(el('button', { class: 'row', onclick: () => searchOnPhone(`market://search?q=${encodeURIComponent(raw)}`) },
    el('span', { class: 'mono', style: '' }, el('i', { class: 'fi' }, '\uE719')), el('span', { class: 'grow' }, el('b', {}, `Find “${raw}” in Play Store`))));
  box.append(el('button', { class: 'row', onclick: () => searchOnPhone(`https://www.google.com/search?q=${encodeURIComponent(raw)}`) },
    el('span', { class: 'mono' }, el('i', { class: 'fi' }, '\uE774')), el('span', { class: 'grow' }, el('b', {}, `Search the web for “${raw}”`))));
}
function searchOnPhone(url) {
  hideStart();
  desk.view(url).catch((e) => toast(cleanErr(e)));
}

$('bStart').onclick = (e) => { e.stopPropagation(); toggleStart(); };
$('stAllBtn').onclick = () => { startView = 'all'; renderStart(); $('stAll').scrollTop = 0; };
$('stBack').onclick = () => { startView = 'home'; renderStart(); };
$('stSearch').addEventListener('input', renderStart);
$('stSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if ($('stSearch').value) { $('stSearch').value = ''; renderStart(); } else hideStart(); }
  if (e.key === 'Enter' && bestMatch && $('stSearch').value.trim()) launch(bestMatch.pkg);
});
document.addEventListener('pointerdown', (e) => {
  if (startOpen() && !$('start').contains(e.target) && !$('bStart').contains(e.target) && !(flyout && flyout.el.contains(e.target))) hideStart();
});
$('sfMirror').onclick = () => { hideStart(); desk.openWindow('mirror'); };
$('sfSettings').onclick = () => launch('com.android.settings');
$('sfPower').onclick = () => { hideStart(); setScreen(!screenOff); };

// ---- taskbar islands: phone, nav, tray ----------------------------------------------------------------------
$('bBack').onclick = () => navKey(KEY.BACK);
$('bHome').onclick = () => navKey(KEY.HOME);
$('bRecents').onclick = () => navKey(KEY.APP_SWITCH);

let device = { model: 'Phone', release: '', link: 'USB', battery: null, charging: false };
function linkKind(serial, direct) {
  if (/^emulator-/.test(serial)) return { label: 'Emulator', icon: '\uE7F4' };
  if (/:\d+$/.test(serial) || serial.includes('._adb-tls-connect.')) return { label: direct ? 'Wi-Fi, direct link' : 'Wi-Fi', icon: '\uE701' };
  return { label: 'USB', icon: '\uE88E' };
}
function renderDevice() {
  $('bModel').textContent = device.short || device.model;
  $('bLink').textContent = device.link.label;
  $('bLinkIc').textContent = device.link.icon;
  $('bPhone').dataset.tip = `${device.model}, connected by ${device.link.label}${device.battery != null ? `, battery ${device.battery}%${device.charging ? ' and charging' : ''}` : ''}`;
  $('sfModel').textContent = device.model;
  $('sfMeta').textContent = `Android ${device.release}, ${device.link.label}${device.battery != null ? `, ${device.battery}%${device.charging ? ' charging' : ''}` : ''}`;
  const bat = $('sfBat');
  bat.classList.toggle('hidden', device.battery == null);
  bat.classList.toggle('low', device.battery != null && device.battery <= 15 && !device.charging);
  bat.style.setProperty('--level', String(Math.max(0, Math.min(100, device.battery || 0)) / 100));
  $('stSearch').placeholder = `Search apps on ${device.short || 'your phone'}`;
}

function quickButton(icon, label, sub, on, onClick) {
  return el('button', { class: `qbtn${on ? ' on' : ''}`, onclick: () => { closeFlyout(); onClick(); } },
    el('i', { class: 'fi' }, icon), el('span', {}, el('b', {}, label), el('br'), el('small', {}, sub)));
}
function deviceFlyout(anchor) {
  const content = el('div', { style: 'width: 330px' },
    el('div', { class: 'dev-head' }, el('span', { class: 'sf-av' }, el('i', { class: 'fi' }, '\uE8EA')),
      el('span', {}, el('b', {}, device.model), el('small', {}, `Android ${device.release}, ${device.link.label}${device.battery != null ? `, ${device.battery}%${device.charging ? ' charging' : ''}` : ''}`))),
    el('div', { class: 'quick' },
      quickButton(options.sound ? '\uE767' : '\uE74F', 'Sound', options.sound ? 'On this PC' : 'On the phone', !!options.sound, toggleSound),
      quickButton('\uE7E8', 'Screen', screenOff ? 'Off' : 'On', screenOff, () => setScreen(!screenOff)),
      quickButton('\uE772', 'Mirror', 'Phone screen', false, () => desk.openWindow('mirror')),
      quickButton('\uEA8F', 'Shade', 'Phone alerts', false, () => desk.panel('notifications')),
      quickButton('\uE713', 'Quick', 'Phone settings', false, () => desk.panel('settings')),
      quickButton('\uE740', 'Full screen', 'This window', document.body.classList.contains('full'), toggleFull)));
  openFlyout(anchor, content, { align: anchor === $('bPhone') ? 'start' : 'end' });
}
$('bPhone').onclick = () => deviceFlyout($('bPhone'));

// notification centre
let notes = [];
const seenKey = () => `onspot.desk.notesSeen.${me && me.serial}`;
function renderBell() {
  const seen = Number(localStorage.getItem(seenKey()) || 0);
  const unread = notes.filter((n) => n.when > seen).length;
  $('bellBadge').textContent = unread > 9 ? '9+' : String(unread);
  $('bellBadge').classList.toggle('hidden', !unread);
  $('bBell').dataset.tip = unread ? `${unread} new notification${unread === 1 ? '' : 's'}` : 'Notifications';
}
function notesFlyout() {
  localStorage.setItem(seenKey(), String(Date.now()));
  renderBell();
  const list = el('div', { class: 'notes' });
  if (!notes.length) list.append(el('div', { class: 'notes-empty' }, 'No new phone notifications'));
  for (const n of notes) {
    const a = appByPkg(n.pkg) || fallbackApp(n.pkg);
    list.append(el('button', {
      class: 'note',
      onclick: () => { closeFlyout(); if (appByPkg(n.pkg)) launch(n.pkg); else desk.panel('notifications'); },
    }, appIcon(a), el('span', { class: 'grow' },
      el('span', { class: 'meta' }, el('span', {}, a.label), el('span', {}, ago(n.when))),
      el('b', {}, n.title || a.label), n.text ? el('span', { class: 'txt' }, n.text) : null)));
  }
  const content = el('div', {},
    el('div', { class: 'fly-head' }, el('h2', {}, 'Notifications'),
      notes.length ? el('button', { class: 'pill', onclick: () => { desk.clearNotes(); closeFlyout(); } }, 'Clear all') : null),
    list,
    el('div', { class: 'msep' }),
    el('button', { class: 'mi', onclick: () => { closeFlyout(); desk.panel('notifications'); } }, el('i', { class: 'fi' }, '\uE8A7'), el('span', {}, 'Open the phone’s notification shade')));
  openFlyout($('bBell'), content, { align: 'end' });
}
$('bBell').onclick = () => notesFlyout();
desk.onNotes((list) => {
  notes = list || [];
  renderBell();
  if (flyout && flyout.anchor === $('bBell')) notesFlyout();
});

function tickClock() {
  const now = new Date();
  $('clockTime').textContent = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  $('clockDate').textContent = now.toLocaleDateString([], { day: 'numeric', month: 'short' });
  $('bClock').dataset.tip = now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}
async function tickStatus() {
  const s = await desk.status().catch(() => null);
  if (!s || typeof s.battery !== 'number') return;
  device.battery = s.battery;
  device.charging = !!s.charging;
  const ring = $('batRing');
  ring.style.setProperty('--level', String(s.battery));
  ring.classList.toggle('charging', !!s.charging);
  ring.classList.toggle('low', !s.charging && s.battery <= 15);
  $('bChg').classList.toggle('hidden', !s.charging);
  $('batPct').textContent = `${s.battery}%`;
  renderDevice();
}

// ---- start-up ------------------------------------------------------------------------------------------
desk.onEnded((reason) => {
  ended = true;
  closeFlyout();
  hideStart();
  overlay(true, 'Disconnected from the phone', reason, { close: true });
});
desk.onToast((t) => toast(t));
desk.onPinned((p) => { pinned = p; renderPins(); if (startOpen()) renderStart(); });
desk.onOptions((o) => { options = o; renderSound(); });
desk.onTheme((t) => applyTheme(t));

function setIdentity() {
  $('tbTitle').textContent = me.label;
  document.title = me.label;
  if (me.icon) {
    $('tbIconWrap').textContent = '';
    $('tbIconWrap').append(el('img', { src: me.icon, alt: '' }));
  }
}

(async () => {
  me = await desk.init();
  if (!me) return;
  options = me.options || {};
  pinned = me.pinned || [];
  notes = me.notes || [];
  applyTheme(me.theme);
  document.body.classList.toggle('desktop', me.kind === 'desktop');
  document.body.classList.toggle('mirror', me.kind === 'mirror');
  $('tRotate').classList.toggle('hidden', me.kind !== 'mirror');
  $('taskbar').classList.toggle('hidden', me.kind !== 'desktop');
  setIdentity();
  renderSound();
  renderBell();
  if (me.kind === 'app') tintTitle();
  if (typeof VideoDecoder === 'undefined') {
    overlay(true, 'This PC can’t decode phone video', 'WebCodecs isn’t available in this version of OnSpot.', { close: true });
    return;
  }
  overlay(true, me.kind === 'app' ? `Opening ${me.label}` : me.kind === 'mirror' ? 'Showing your phone screen' : 'Starting your phone desktop', 'Starting OnSpot Desk on the phone', { spin: true });
  // Let the layout settle so the display matches the window exactly.
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  try {
    const size = stageSize();
    lastAsked = size;
    let hevc = false;
    try { hevc = !!(await VideoDecoder.isConfigSupported({ codec: 'hev1.1.6.L120.B0' })).supported; } catch { /* no HEVC */ }
    const d = await desk.start({ ...size, hevc });
    started = true;
    const info = d.info || {};
    device = { model: [info.manufacturer, info.model].filter(Boolean).join(' ') || 'Phone', short: info.model || 'Phone', release: info.release || '', link: linkKind(me.serial, d.direct), battery: null, charging: false };
    $('tbSub').textContent = device.model;
    $('tbSub').title = `Android ${device.release}, ${device.link.label}${d.codec === 'h265' ? ', HEVC video' : ''}`;
    renderDevice();
    $('ovText').textContent = 'Waiting for the first picture';
    if (me.kind === 'desktop') {
      tickClock();
      setInterval(tickClock, 10000);
      tickStatus();
      setInterval(tickStatus, 60000);
      loadApps(false);
      pollTasks();
      setInterval(pollTasks, 2000);
      noHome = d.home === false;
      if (noHome) {
        $('emptyText').textContent = `${device.short} (Android ${device.release || '?'}) has no desktop home screen of its own, so OnSpot gives it one. Open apps here, from Start or the taskbar. Home comes back here; Recent apps switches between open apps.`;
        setBarApps(localStorage.getItem(barAppsKey()) !== '0');
        setTaskbarMode(localStorage.getItem(tbKey()) || 'show');
        updateEmptyDesk();
        overlay(false);
        showStart();
      } else {
        // An empty desktop has nothing to film until something is drawn; open Start to begin.
        setTimeout(() => { if (!gotFrame && !ended) { overlay(false); showStart(); } }, 2500);
      }
    }
    focusKeyboard();
  } catch (e) {
    overlay(true, 'Couldn’t start on the phone', cleanErr(e), { close: true });
  }
})();

// ---- taskbar modes: always show / auto-hide / hidden ------------------------------------------------------
// Auto-hide and hidden float the dock over the picture (the phone's display keeps its size while the
// dock comes and goes). Auto-hide reveals at the bottom edge; hidden reveals from the handle or Ctrl+Shift+D.
const TB_KEY = 'onspot.desk.taskbar';
const tbKey = () => (noHome ? `${TB_KEY}.nohome` : TB_KEY); // no-home phones: this bar is their only taskbar
let tbMode = 'show';
let dockHover = false;
let tbTimer = 0;
const TB_LABEL = { show: 'Always show the bar (below the desktop)', auto: 'Auto-hide (show it at the top edge)', hidden: 'Hide the bar (handle at the top)' };
const BAR_APPS_KEY = 'onspot.desk.barApps';
let barApps = false;
// Phones without their own taskbar (no home screen on the desktop) show apps and Back / Home on this bar
// unless turned off there; that choice is kept apart from the one for phones that have their own.
const barAppsKey = () => (noHome ? `${BAR_APPS_KEY}.nohome` : BAR_APPS_KEY);
function setBarApps(on) {
  barApps = !!on;
  localStorage.setItem(barAppsKey(), barApps ? '1' : '0');
  document.body.classList.toggle('bar-apps', barApps);
}

function setTaskbarMode(mode, announce) {
  if (!TB_LABEL[mode]) mode = 'show';
  tbMode = mode;
  localStorage.setItem(tbKey(), mode);
  for (const m of Object.keys(TB_LABEL)) document.body.classList.toggle(`tb-${m}`, m === mode);
  $('taskbar').classList.remove('reveal');
  $('bHide').dataset.tip = mode === 'show' ? 'Hide the bar (Ctrl+Shift+D)' : 'Tuck the bar away (Ctrl+Shift+D)';
  $('bHide').querySelector('.fi').textContent = mode === 'show' ? '\uE70D' : '\uE70E';
  if (announce) {
    toast(mode === 'show' ? 'The OnSpot bar stays below the desktop'
      : mode === 'auto' ? 'The OnSpot bar hides itself. Point at the top edge of the desktop to bring it back.'
        : 'The OnSpot bar is hidden. Click the handle at the top or press Ctrl+Shift+D to bring it back.');
  }
}
function revealTaskbar() {
  if (tbMode === 'show' || !me || me.kind !== 'desktop') return;
  $('taskbar').classList.add('reveal');
  scheduleTuck(1600);
}
function tuckTaskbar() { $('taskbar').classList.remove('reveal'); }
function scheduleTuck(delay = 1000) {
  clearTimeout(tbTimer);
  tbTimer = setTimeout(() => {
    if (startOpen() || flyout || dockHover) { scheduleTuck(800); return; }
    tuckTaskbar();
  }, delay);
}
function toggleTaskbar() {
  if (tbMode === 'show') setTaskbarMode('hidden', true);
  else if ($('taskbar').classList.contains('reveal')) tuckTaskbar();
  else revealTaskbar();
}
async function taskbarMenu(where) {
  const id = await menu(where, [
    { id: 'show', icon: '\uE75B', label: TB_LABEL.show, checked: tbMode === 'show' },
    { id: 'auto', icon: '\uE96E', label: TB_LABEL.auto, checked: tbMode === 'auto' },
    { id: 'hidden', icon: '\uE70D', label: TB_LABEL.hidden, checked: tbMode === 'hidden' },
    'sep',
    { id: 'apps', icon: '\uE71D', label: 'Show apps and Back / Home on the bar', checked: barApps },
  ]);
  if (id === 'apps') { setBarApps(!barApps); return; }
  if (id) setTaskbarMode(id, true);
}

$('dockbar').addEventListener('pointerenter', () => { dockHover = true; clearTimeout(tbTimer); });
$('dockbar').addEventListener('pointerleave', () => { dockHover = false; if (tbMode !== 'show') scheduleTuck(900); });
$('dockbar').addEventListener('contextmenu', (e) => {
  if (e.target.closest('.dk:not(.start)')) return; // app buttons have their own menu
  e.preventDefault();
  taskbarMenu(e);
});
$('dockHandle').onclick = () => revealTaskbar();
$('bHide').onclick = () => { if (tbMode === 'show') setTaskbarMode('hidden', true); else tuckTaskbar(); };
document.addEventListener('mousemove', (e) => {
  if (tbMode !== 'auto' || $('taskbar').classList.contains('reveal')) return;
  const top = stage.getBoundingClientRect().top;
  if (e.clientY >= top - 2 && e.clientY <= top + 6) revealTaskbar(); // the top edge of the picture
});
// The phone draws its own taskbar on the desktop, so by default this bar stays out of the way.
setTaskbarMode(localStorage.getItem(TB_KEY) || 'auto');
setBarApps(localStorage.getItem(BAR_APPS_KEY) === '1');

// ---- tools on the bar ----------------------------------------------------------------------------------
$('bShot').onclick = () => screenshot();
$('bRec').onclick = () => toggleRecording();
$('bScreen').onclick = () => setScreen(!screenOff);
$('bSend').onclick = async () => reportSent(await desk.sendFiles().catch((e) => { toast(cleanErr(e)); return []; }));
$('bClip').onclick = () => clipFlyout();
$('bQuick').onclick = () => desk.panel('settings');
$('bMirror').onclick = () => desk.openWindow('mirror');
$('bFull').onclick = () => toggleFull();
$('bBarMenu').onclick = () => taskbarMenu($('bBarMenu'));

function clipFlyout() {
  const content = el('div', { style: 'width: 320px' },
    el('div', { class: 'fly-head' }, el('h2', {}, 'Clipboard')),
    el('button', {
      class: 'mi',
      onclick: async () => {
        closeFlyout();
        const ok = await desk.syncClipboard().catch(() => false);
        toast(ok ? 'This PC’s clipboard is on the phone. Paste it there.' : 'This PC’s clipboard has no text to send.');
      },
    }, el('i', { class: 'fi' }, '\uE898'), el('span', {}, 'Send this PC’s clipboard to the phone')),
    el('button', {
      class: 'mi',
      onclick: async () => {
        closeFlyout();
        const n = await desk.phoneClipboard().catch(() => null);
        toast(n ? 'Copied the phone’s clipboard to this PC.' : 'The phone’s clipboard has no text.');
      },
    }, el('i', { class: 'fi' }, '\uE896'), el('span', {}, 'Copy the phone’s clipboard to this PC')),
    el('div', { class: 'msep' }),
    el('div', { class: 'fly-note' }, options.clipboard
      ? 'Automatic sharing is on: whatever you copy on either side is ready to paste on the other.'
      : 'Automatic sharing is off. You can turn it on from the Phone desktop page in OnSpot.'));
  openFlyout($('bClip'), content, { align: 'center' });
}
