'use strict';
const $ = (id) => document.getElementById(id);
const api = window.onspot;

let state = { self: {}, devices: [], transfers: [], pendingRequests: [], network: {} };
let settings = {};
let page = 'home'; // home | device | received | activity
let currentDevice = null;
let tray = []; // {key, type:'file'|'folder'|'text', path?, name, size, files, text?, label?}
let historyFilter = 'all'; // all | sent | received | text | failed | dev:<name>
let historySearch = '';
let recvFilter = null; // device name or null
let receiveSeenAt = Date.now();
let editAvatar = 1;
let editPhoto = null; // photo id chosen in the settings dialog (null = use the preset)
let editMode = 'wifi';
let pickedDir = null;
let dragDepth = 0;
let textSeq = 0;

// An avatar "key" is a preset number (1-11) or 'p:<id>' for a profile photo already loaded.
const avatarSrc = (i) => (typeof i === 'string' && i.startsWith('p:') ? photoCache.get(i.slice(2)) : `avatars/avatar_${i || 1}.png`);
const photoCache = new Map(); // photo id -> data URL
const photoPending = new Set();
/** Loads a photo once; until it is here the preset picture shows, then everything re-renders. */
function wantPhoto(id) {
  if (!id || photoCache.has(id) || photoPending.has(id)) return;
  photoPending.add(id);
  api.photo(id).then((url) => {
    photoPending.delete(id);
    if (url) { photoCache.set(id, url); render(); }
  }, () => photoPending.delete(id));
}
function keyFor(photo, idx) {
  if (photo) { wantPhoto(photo); if (photoCache.has(photo)) return `p:${photo}`; }
  return idx || 1;
}
const devKey = (d) => (d ? keyFor(d.photo, d.avatarIndex) : 1);
const selfKey = () => keyFor(state.self.photo, state.self.avatarIndex);
const isImage = (n) => /\.(png|jpe?g|gif|bmp|webp)$/i.test(n || '');
const deviceByName = (name) => state.devices.find((d) => d.name === name);
const isActive = (t) => t.state === 'transferring' || t.state === 'queued';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const TINTS = ['blue', 'yellow', 'pink', 'lav', 'mint', 'peach'];
function tintOf(name) {
  let h = 7;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) | 0;
  return TINTS[Math.abs(h) % TINTS.length];
}
function avatarOf(name) {
  return devKey(deviceByName(name));
}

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
function insertAfter(parent, node, ref) {
  const want = ref ? ref.nextSibling : parent.firstChild;
  if (want !== node) parent.insertBefore(node, want);
}
/** Keyed list update: existing nodes are reused and reordered, so entrance animations don't replay. */
function reconcile(container, cache, entries) {
  const seen = new Set();
  let prev = null;
  for (const en of entries) {
    seen.add(en.key);
    let v = cache.get(en.key);
    if (!v) { v = en.make(en.data); cache.set(en.key, v); }
    if (v.update) v.update(en.data);
    insertAfter(container, v.el, prev);
    prev = v.el;
  }
  for (const [k, v] of cache) if (!seen.has(k)) { v.el.remove(); cache.delete(k); }
}

// ---- icons (Segoe Fluent Icons, with Segoe MDL2 Assets as the Windows 10 fallback) --------
const ICONS = {
  x: '\uE711', retry: '\uE72C', open: '\uE8A7', folder: '\uE838', copy: '\uE8C8', chevron: '\uE76C',
  check: '\uE73E', up: '\uE74A', down: '\uE74B', text: '\uE8D2', add: '\uE710', send: '\uE724',
  share: '\uE72D', clip: '\uE77F', stack: '\uE8F1',
};
function icon(name, size = 16) {
  const i = el('i', { class: 'fi', textContent: ICONS[name] || '' });
  i.style.fontSize = `${size}px`;
  return i;
}
// ---- motion -----------------------------------------------------------------------------------
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
/**
 * A number that glides toward its target on every animation frame, so progress reported every
 * 100 ms reads as one continuous motion instead of a staircase of jumps. It is a critically damped
 * spring: speed changes smoothly too, and moving forward it never overshoots the real value.
 * All glides share one requestAnimationFrame loop that stops when everything has settled.
 */
const glide = (() => {
  const live = new Set();
  let raf = 0, last = 0;
  function frame(now) {
    const dt = Math.min(64, last ? now - last : 16);
    last = now;
    for (const g of live) {
      const w = 1000 / g.tau, s = dt / 1000;
      for (let k = 0; k < 2; k++) { // two half-steps keep the spring stable on slow frames
        g.vel += (w * w * (g.t - g.v) - 2 * w * g.vel) * (s / 2);
        g.v += g.vel * (s / 2);
      }
      if ((g.vel > 0 && g.v > g.t) || (g.vel < 0 && g.v < g.t)) { g.v = g.t; g.vel = 0; }
      if (Math.abs(g.t - g.v) < 0.0005 && Math.abs(g.vel) < 0.01) { g.v = g.t; g.vel = 0; live.delete(g); }
      g.apply(g.v);
    }
    if (live.size) raf = requestAnimationFrame(frame); else { raf = 0; last = 0; }
  }
  return (apply, tau = 110) => {
    const g = { v: 0, t: 0, vel: 0, tau, apply };
    return {
      get value() { return g.v; },
      to(t, instant) {
        g.t = t;
        if (instant || reduceMotion.matches || document.hidden) { g.v = t; g.vel = 0; live.delete(g); apply(t); return; }
        if (g.v === t) return;
        live.add(g);
        if (!raf) raf = requestAnimationFrame(frame);
      },
    };
  };
})();

/**
 * A progress ring: the arc glides, a comet orbits it while bytes move, and when the run ends the
 * arc closes the circle and fades (or turns red and fades, if something failed).
 */
function svgRing(viewBox, r) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', `0 0 ${viewBox} ${viewBox}`);
  s.classList.add('pring');
  const mk = (c) => {
    const ci = document.createElementNS(ns, 'circle');
    ci.setAttribute('cx', viewBox / 2); ci.setAttribute('cy', viewBox / 2); ci.setAttribute('r', r);
    ci.setAttribute('class', c);
    return ci;
  };
  const trk = mk('trk'), arc = mk('arc'), glint = mk('glint');
  const C = 2 * Math.PI * r;
  arc.style.strokeDasharray = String(C);
  arc.style.strokeDashoffset = String(C);
  glint.style.strokeDasharray = `${C * 0.07} ${C}`;
  s.append(trk, arc, glint);
  const g = glide((f) => { arc.style.strokeDashoffset = String(C * (1 - Math.max(0, Math.min(1, f)))); });
  let busy = false, timer = 0;
  return {
    svg: s,
    set: (f) => g.to(f),
    /** busy: files moving now; ok: how the run ended (only read when busy turns false). */
    run(isBusy, f, ok = true) {
      if (isBusy) {
        clearTimeout(timer);
        s.classList.remove('ring-end', 'bad');
        s.classList.add('ring-live');
        g.to(Math.max(0.02, f));
        busy = true;
      } else if (busy) {
        busy = false;
        s.classList.remove('ring-live');
        s.classList.toggle('bad', !ok);
        s.classList.add('ring-end');
        if (ok) g.to(1);
        timer = setTimeout(() => { s.classList.remove('ring-end', 'bad'); g.to(0, true); }, 950);
      }
    },
  };
}

/**
 * A progress bar that glides while bytes flow (with a sheen running along it), sweeps while
 * waiting, fills and turns green when the transfer completes, then folds away. Rows that were
 * already finished when they appeared never show it.
 */
function makeBar() {
  const fill = el('i');
  const bar = el('div', { class: 'bar hidden' }, fill);
  const g = glide((v) => { fill.style.clipPath = `inset(0 ${(100 - v * 100).toFixed(2)}% 0 0 round 2px)`; });
  let phase = 'idle', timer = 0;
  return {
    el: bar,
    set(state, progress) {
      const running = state === 'queued' || state === 'transferring';
      if (running) {
        clearTimeout(timer);
        bar.classList.remove('hidden', 'done', 'failed', 'leaving');
        bar.classList.toggle('queued', state === 'queued');
        if (state === 'queued') g.to(0, true);
        else g.to(Math.max(0.015, progress || 0), phase === 'idle' && progress > 0.05);
        phase = 'running';
      } else if (phase === 'running') {
        phase = 'ended';
        const ok = state === 'done';
        bar.classList.remove('queued');
        bar.classList.add(ok ? 'done' : 'failed');
        if (ok) g.to(1);
        timer = setTimeout(() => {
          bar.classList.add('leaving');
          timer = setTimeout(() => bar.classList.add('hidden'), 340);
        }, ok ? 750 : 1400);
      } else if (phase === 'idle') bar.classList.add('hidden');
    },
  };
}

/** Marks a node for a moment (a finish flash, a burst), restarting the animation if it is already on. */
function flash(node, cls, ms) {
  node.classList.remove(cls);
  void node.offsetWidth;
  node.classList.add(cls);
  clearTimeout(node[`_${cls}`]);
  node[`_${cls}`] = setTimeout(() => node.classList.remove(cls), ms);
}
/** 'Fresh' items (that arrived or were sent just now) get an entrance; old ones are simply there. */
const isFresh = (t) => Date.now() - (t.ts || 0) < 5000;

const FILE_TYPES = [
  ['image', /\.(png|jpe?g|gif|bmp|webp|heic|svg|tiff?)$/i],
  ['video', /\.(mp4|mkv|mov|avi|webm|m4v|3gp)$/i],
  ['audio', /\.(mp3|wav|flac|aac|ogg|m4a|opus)$/i],
  ['pdf', /\.pdf$/i],
  ['sheet', /\.(xlsx?|xlsm|ods|csv|tsv)$/i],
  ['slides', /\.(pptx?|odp|key)$/i],
  ['doc', /\.(docx?|txt|rtf|odt|md|pages)$/i],
  ['archive', /\.(zip|rar|7z|tar|gz|bz2|xz)$/i],
  ['app', /\.(apk|exe|msi|appx|dmg)$/i],
  ['code', /\.(js|ts|py|java|kt|c|cpp|h|cs|go|rs|html|css|json|xml|sh)$/i],
];
const fileType = (n) => (FILE_TYPES.find(([, re]) => re.test(n || '')) || ['other'])[0];
const extLabel = (n) => ((n && n.includes('.') ? n.split('.').pop() : '') || 'FILE').slice(0, 4).toUpperCase();

// A file as a document: a small page with a folded corner and a glyph for its kind. The extension
// itself is shown in the text next to it ("2.8 MB · MP4"), not inside the icon.
const FILE_GLYPH = {
  image: '\uE91B', video: '\uE714', audio: '\uE8D6', pdf: '\uEA90', sheet: '\uE80A', slides: '\uE786',
  doc: '\uE8E4', archive: '\uF012', app: '\uE7B8', code: '\uE943', other: '\uE7C3', text: '\uE8D2',
};
const SVG_NS = 'http://www.w3.org/2000/svg';
function pageShape() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 32 40');
  svg.setAttribute('class', 'page');
  svg.setAttribute('aria-hidden', 'true');
  const body = document.createElementNS(SVG_NS, 'path');
  body.setAttribute('class', 'pg');
  body.setAttribute('d', 'M6 1.5h14.5l9 9V35.5A3 3 0 0 1 26.5 38.5H6A3 3 0 0 1 3 35.5V4.5A3 3 0 0 1 6 1.5Z');
  const fold = document.createElementNS(SVG_NS, 'path');
  fold.setAttribute('class', 'fold');
  fold.setAttribute('d', 'M20.5 1.5V7.5a3 3 0 0 0 3 3h6Z');
  svg.append(body, fold);
  return svg;
}
function fileIcon(name, kind) {
  if (kind === 'folder') return el('div', { class: 'file-ic ft-folder is-folder' }, icon('folder', 20));
  const type = kind === 'text' ? 'text' : fileType(name);
  const glyph = el('i', { class: 'fi', textContent: FILE_GLYPH[type] || FILE_GLYPH.other });
  return el('div', { class: `file-ic ft-${type}`, title: kind === 'text' ? 'Message' : extLabel(name) }, pageShape(), glyph);
}

function fmtSize(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function fmtDay(ts) {
  const d = new Date(ts), n = new Date();
  if (d.toDateString() === n.toDateString()) return 'Today';
  const y = new Date(n - 864e5);
  return d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}
function fmtEta(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  if (sec < 60) return `${Math.ceil(sec)}s left`;
  return `${Math.floor(sec / 60)}m ${Math.ceil(sec % 60)}s left`;
}
function speedOf(list) {
  if (!list.length) return 0;
  const t0 = Math.min(...list.map((t) => t.startedAt || t.ts));
  const bytes = list.reduce((s, t) => s + (t.bytes || 0), 0);
  const secs = (Date.now() - t0) / 1000;
  return secs > 0.5 && bytes ? bytes / secs : 0;
}

function toast(msg) {
  if (!msg) return;
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
  clearTimeout(toast.h);
  toast.h = setTimeout(() => t.classList.add('hidden'), 2600);
}

function linkify(text) {
  const frag = document.createDocumentFragment();
  const re = /https?:\/\/[^\s<>"']+/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    frag.append(text.slice(last, m.index));
    const url = m[0];
    frag.append(el('a', { href: '#', textContent: url, onclick: (e) => { e.preventDefault(); e.stopPropagation(); api.openExternal(url); } }));
    last = m.index + url.length;
  }
  frag.append(text.slice(last));
  return frag;
}

// thumbnails are cached per transfer id / tray path
const thumbs = new Map();
function thumbFor(key, loader) {
  if (!thumbs.has(key)) thumbs.set(key, loader().catch(() => null));
  return thumbs.get(key);
}
/** Fills a photo-like box with a transfer's picture: a thumbnail, a coloured file badge or a text snippet. */
function fillMedia(box, t) {
  if (t.kind === 'text') {
    box.classList.add('txt');
    box.append(el('span', { textContent: (t.text || '').slice(0, 260) }));
    return box;
  }
  box.classList.add(`ft-${fileType(t.name)}`);
  box.append(el('span', { class: 'ext', textContent: extLabel(t.name) }));
  if (isImage(t.name) && t.state === 'done' && (t.incoming || t.path)) {
    thumbFor(t.id, () => api.thumbnail(t.id)).then((u) => { if (u) box.append(el('img', { src: u, alt: '' })); });
  }
  return box;
}

// ---- theme & accent (follows Windows unless the user picks Light or Dark) -----------------
let themePref = 'system';
let accentHex = null;
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function mix(h, target, t) {
  const a = hexToRgb(h), b = hexToRgb(target);
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;
}
function applyAccent() {
  const root = document.documentElement.style;
  if (!accentHex) { ['--accent', '--accent-hover', '--on-accent', '--accent-soft'].forEach((k) => root.removeProperty(k)); return; }
  const dark = document.documentElement.dataset.theme === 'dark';
  // Like Windows: a darker shade of the accent on light backgrounds, a lighter one on dark.
  const a = dark ? mix(accentHex, '#ffffff', 0.45) : mix(accentHex, '#000000', 0.18);
  const [r, g, b] = hexToRgb(a);
  root.setProperty('--accent', a);
  root.setProperty('--accent-hover', dark ? mix(a, '#000000', 0.1) : mix(a, '#ffffff', 0.12));
  root.setProperty('--on-accent', (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#000000' : '#ffffff');
  root.setProperty('--accent-soft', `rgba(${r},${g},${b},.14)`);
}
function applyTheme() {
  const t = themePref === 'system' ? (darkQuery.matches ? 'dark' : 'light') : themePref;
  document.documentElement.dataset.theme = t;
  applyAccent();
  document.querySelectorAll('#themeSeg button').forEach((b) => b.classList.toggle('sel', b.dataset.themeOpt === themePref));
}
function setThemePref(pref) {
  themePref = ['light', 'dark'].includes(pref) ? pref : 'system';
  try { localStorage.setItem('theme', themePref); } catch { /* ignore */ }
  // The main process recolours Mica and the window buttons; prefers-color-scheme follows it.
  Promise.resolve(api.setTheme && api.setTheme(themePref)).catch(() => {}).then(applyTheme);
  applyTheme();
}
(function initTheme() {
  let t = null;
  try { t = localStorage.getItem('theme'); } catch { /* ignore */ }
  themePref = ['light', 'dark'].includes(t) ? t : 'system';
  applyTheme();
  if (api.setTheme) Promise.resolve(api.setTheme(themePref)).catch(() => {}).then(applyTheme);
})();
darkQuery.addEventListener('change', applyTheme);
document.querySelectorAll('#themeSeg button').forEach((b) => { b.onclick = () => setThemePref(b.dataset.themeOpt); });
if (api.onAccent) api.onAccent((a) => { accentHex = a; applyAccent(); });

/** Native Windows right-click menu. items: [{id,label}|{type:'separator'}], run: {id: fn}. */
async function nativeMenu(e, items, run) {
  e.preventDefault();
  e.stopPropagation();
  if (!api.popupMenu) return;
  const id = await api.popupMenu(items.filter(Boolean));
  if (id && run[id]) run[id]();
}

// ---- navigation ------------------------------------------------------------------
const PAGES = ['home', 'device', 'received', 'activity', 'clipboard', 'phone'];
function showPage(p) {
  const changed = p !== page;
  page = p;
  document.querySelectorAll('.nav-item[data-page]').forEach((b) => b.classList.toggle('sel', b.dataset.page === p));
  for (const k of PAGES) $(`page-${k}`).classList.toggle('hidden', k !== p);
  $('backBtn').classList.toggle('hidden', p !== 'device');
  $('scroller').classList.toggle('chat-mode', p === 'device');
  if (p === 'received') receiveSeenAt = Date.now();
  if (p !== 'activity' && historySearch) { $('globalSearch').value = ''; historySearch = ''; }
  if (changed) $('scroller').scrollTop = 0;
  render();
}
document.querySelectorAll('.nav-item[data-page]').forEach((b) => { b.onclick = () => showPage(b.dataset.page); });
function openDevice(name) {
  const fresh = currentDevice !== name || page !== 'device';
  if (currentDevice !== name) { devCache.forEach((v) => v.el.remove()); devCache.clear(); stackKey = ''; closeDevText(); }
  currentDevice = name;
  if (fresh) { chatStick = true; chatCount = 0; }
  showPage('device');
  scrollChatToEnd();
  const ta = $('devTextInput');
  if (!ta.disabled) ta.focus();
  api.refresh();
}
$('backBtn').onclick = () => showPage('home');

// ---- render ----------------------------------------------------------------------
function render() {
  $('selfAvatar').src = avatarSrc(selfKey());
  $('selfName').textContent = state.self.name || 'This PC';
  renderNet();
  renderSide();
  renderHeader();
  renderBadge();
  if (page === 'home') renderHome();
  if (page === 'device') renderDevice();
  if (page === 'received') renderReceived();
  if (page === 'activity') renderHistory();
  if (page === 'clipboard') renderClipboard();
  if (page === 'phone' && window.renderPhoneHub) window.renderPhoneHub();
  renderClipNav();
  renderDock();
  renderSheet();
  renderRequests();
  renderArrivals();
}

function renderNet() {
  const n = state.network || {};
  const ok = n.mode === 'hotspot' || !!n.name;
  $('netDot').className = `dot ${ok ? 'on' : 'warn'}`;
  $('netChipTxt').textContent = n.mode === 'hotspot' ? 'Hotspot · direct link' : (n.name ? `${n.name} · ${n.ip}` : 'No network found');
  $('meBtn').title = `Your device (Ctrl+,)\n${$('netChipTxt').textContent}`;
}

function renderHeader() {
  const online = state.devices.filter((d) => d.online).length;
  let title = 'OnSpot', sub = '';
  if (page === 'home') {
    title = 'Home';
    sub = online ? `${plural(online, 'device')} nearby · visible as “${state.self.name || ''}”` : 'Searching for devices…';
  } else if (page === 'device') {
    const d = deviceByName(currentDevice);
    title = currentDevice || '';
    sub = d && d.online ? `Nearby${d.host ? ` · ${d.host}` : ''}` : 'Offline';
  } else if (page === 'received') {
    title = 'Received';
    sub = `Visible as “${state.self.name || ''}”`;
  } else if (page === 'phone') {
    title = 'Phone desktop';
    sub = 'Use your Android phone on this PC';
  } else if (page === 'clipboard') {
    title = 'Clipboard';
    sub = 'Copy on one device, paste on another, instantly';
  } else {
    title = 'Activity';
    sub = historySearch ? `Results for “${historySearch}”` : plural(state.transfers.length, 'item');
  }
  $('pageTitle').textContent = title;
  $('pageSub').textContent = sub;
}

let lastBadgeCount = 0;
function renderBadge() {
  const n = page === 'received' ? 0 : state.transfers.filter((t) => t.incoming && t.ts > receiveSeenAt && t.state !== 'failed').length;
  $('recvBadge').textContent = n > 99 ? '99+' : String(n);
  $('recvBadge').classList.toggle('hidden', !n);
  if (n > lastBadgeCount) flash($('recvBadge'), 'bump', 600);
  lastBadgeCount = n;
}

// ---- arrivals: an animated card while something comes in ------------------------------------------
// Files arriving from a device you are not looking at slide in as a card at the top right: the
// sender's picture inside a live ring with an arrow bobbing down, a flowing bar, then a ✓ that pops
// when everything has landed ("Received from Pixel 9 · Open"), and the card slides away. Messages
// show their text with a Copy button. Click the card to open the chat; hovering keeps it open.
const arrivalSince = Date.now();
const arrivalRunEnd = new Map(); // device -> files up to this time were already shown
const seenArrivalTexts = new Set();
let arrival = null;
function renderArrivals() {
  const fresh = state.transfers.filter((t) => t.incoming && t.ts >= arrivalSince);
  const viewing = page === 'device' ? currentDevice : null;
  const active = fresh.filter((t) => t.kind === 'file' && isActive(t));
  let a = arrival;
  if (active.length) {
    const peer = active[active.length - 1].device;
    if (peer === viewing) { closeArrival(); return; }
    if (!a || a.peer !== peer || a.textId) {
      const start = Math.max(arrivalRunEnd.get(peer) || arrivalSince, Math.min(...active.map((t) => t.ts)) - 15000);
      a = openArrival({ peer, start, ids: new Set() });
    }
    a.doneAt = 0;
    clearTimeout(a.timer);
  } else if (a && !a.textId && !a.doneAt) {
    a.doneAt = Date.now();
    scheduleArrivalClose(a, 4500);
  }
  if (a && !a.textId) {
    const run = fresh.filter((t) => t.kind === 'file' && t.device === a.peer && t.ts >= a.start);
    run.forEach((t) => a.ids.add(t.id));
    if (a.doneAt) arrivalRunEnd.set(a.peer, Math.max(a.start, ...run.map((t) => t.ts)) + 1);
  }
  const texts = fresh.filter((t) => t.kind === 'text' && !seenArrivalTexts.has(t.id));
  texts.forEach((t) => seenArrivalTexts.add(t.id));
  const text = texts[texts.length - 1];
  if (text && !active.length && text.device !== viewing) {
    a = openArrival({ peer: text.device, textId: text.id, ids: new Set() });
    scheduleArrivalClose(a, 6000);
  }
  if (arrival) drawArrival(arrival);
}
function scheduleArrivalClose(a, ms) {
  clearTimeout(a.timer);
  a.closeIn = ms;
  if (!a.hover) a.timer = setTimeout(() => { if (arrival === a) closeArrival(); }, ms);
}
function closeArrival() {
  const a = arrival;
  if (!a) return;
  arrival = null;
  clearTimeout(a.timer);
  a.el.classList.add('leaving');
  setTimeout(() => a.el.remove(), 320);
}
function openArrival(a) {
  closeArrival();
  const d = deviceByName(a.peer);
  const img = el('img', { alt: '', src: avatarSrc(d ? devKey(d) : 1) });
  const ring = svgRing(64, 29);
  const badge = el('span', { class: 'arr-badge' }, icon('down', 11));
  const title = el('b');
  const sub = el('small');
  const body = el('span', { class: 'arr-body hidden' });
  const bar = makeBar();
  const act = el('div', { class: 'arr-act' });
  const close = el('button', { class: 'arr-x', title: 'Dismiss', onclick: (e) => { e.stopPropagation(); if (arrival === a) closeArrival(); } }, icon('x', 10));
  a.el = el('div', { class: `arrival${a.textId ? ' is-text' : ''}` },
    el('span', { class: 'arr-av' }, ring.svg, img, a.textId ? null : badge),
    el('span', { class: 'arr-main' }, title, a.textId ? body : sub, a.textId ? null : bar.el),
    act, close);
  Object.assign(a, { ring, badge, title, sub, body, bar, act, actKey: '' });
  a.el.addEventListener('click', () => { if (arrival === a) closeArrival(); openDevice(a.peer); });
  a.el.addEventListener('mouseenter', () => { a.hover = true; clearTimeout(a.timer); });
  a.el.addEventListener('mouseleave', () => { a.hover = false; if (a.closeIn) scheduleArrivalClose(a, 2000); });
  $('arrivals').append(a.el);
  arrival = a;
  return a;
}
function drawArrival(a) {
  if (a.textId) {
    const t = state.transfers.find((x) => x.id === a.textId);
    a.title.textContent = a.peer;
    a.body.textContent = t ? t.text : '';
    a.body.classList.remove('hidden');
    if (a.actKey !== 'copy') {
      a.actKey = 'copy';
      a.act.replaceChildren(el('button', { class: 'btn sm', onclick: (e) => { e.stopPropagation(); api.copyText(t ? t.text : ''); toast('Copied to clipboard'); closeArrival(); } }, icon('copy', 12), ' Copy'));
    }
    return;
  }
  const files = state.transfers.filter((t) => a.ids.has(t.id));
  const total = files.reduce((s, t) => s + (t.size || 0), 0);
  const done = files.reduce((s, t) => s + (t.state === 'done' ? (t.size || 0) : (t.bytes || 0)), 0);
  const landed = files.filter((t) => t.state === 'done').length;
  const failed = files.filter((t) => t.state === 'failed' || t.state === 'cancelled').length;
  const finished = !!a.doneAt;
  const f = total ? done / total : 0;
  a.ring.run(!finished, f, !failed);
  a.bar.set(finished ? (failed ? 'failed' : 'done') : (files.every((t) => t.state === 'queued') ? 'queued' : 'transferring'), f);
  a.el.classList.toggle('done', finished && !failed);
  a.el.classList.toggle('bad', finished && !!failed);
  const badgeKey = finished ? (failed ? 'x' : 'check') : 'down';
  if (a.badgeKey !== badgeKey) {
    a.badgeKey = badgeKey;
    a.badge.replaceChildren(icon(badgeKey, 11));
    if (finished) { flash(a.badge, 'pop', 600); flash(a.el, 'landed', 700); }
  }
  a.title.textContent = !finished ? `${a.peer} is sending you ${files.length === 1 ? 'a file' : plural(files.length, 'file')}`
    : failed ? `${failed} of ${files.length} didn’t arrive` : `Received from ${a.peer}`;
  a.sub.textContent = files.length === 1
    ? `${files[0].name} · ${finished ? fmtSize(total) : `${Math.round(f * 100)}%`}`
    : finished ? `${plural(landed, 'file')} · ${fmtSize(total)}` : `${landed} of ${files.length} · ${fmtSize(done)} of ${fmtSize(total)}`;
  const one = finished && files.length === 1 && landed === 1 ? files[0] : null;
  const k = one ? `open:${one.id}` : (finished && landed ? 'show' : '');
  if (k !== a.actKey) {
    a.actKey = k;
    a.act.replaceChildren(...(one
      ? [el('button', { class: 'btn sm primary', onclick: (e) => { e.stopPropagation(); api.openTransfer(one.id); closeArrival(); } }, 'Open')]
      : k === 'show' ? [el('button', { class: 'btn sm', onclick: (e) => { e.stopPropagation(); closeArrival(); showPage('received'); } }, 'View')] : []));
  }
}

// ---- device activity (ring + ✓/✕ after a run) ------------------------------------------
const outcome = new Map(); // device -> {ok, failed, until}
const runIds = new Map(); // device -> Set of outgoing ids seen while busy

function deviceActivity(name) {
  const mine = state.transfers.filter((t) => t.device === name && !t.incoming && t.kind === 'file');
  const active = mine.filter(isActive);
  let ids = runIds.get(name);
  if (active.length) {
    if (!ids) { ids = new Set(); runIds.set(name, ids); }
    active.forEach((t) => ids.add(t.id));
    const run = mine.filter((t) => ids.has(t.id));
    const total = run.reduce((s, t) => s + (t.size || 0), 0);
    const done = run.reduce((s, t) => s + (t.state === 'done' ? (t.size || 0) : (t.bytes || 0)), 0);
    return { busy: true, queuedOnly: active.every((t) => t.state === 'queued'), progress: total ? done / total : 0, left: active.length };
  }
  if (ids) {
    runIds.delete(name);
    const run = mine.filter((t) => ids.has(t.id));
    const failed = run.filter((t) => t.state === 'failed').length;
    const cancelled = run.filter((t) => t.state === 'cancelled').length;
    if (run.length && cancelled < run.length) {
      outcome.set(name, { ok: !failed, failed, until: Date.now() + 4000 });
      setTimeout(render, 4100);
    }
  }
  return { busy: false };
}
function flashOutcome(name) {
  outcome.set(name, { ok: true, failed: 0, until: Date.now() + 2500 });
  setTimeout(render, 2600);
}

const fmtCode = (c) => (c ? `${c.slice(0, 3)} ${c.slice(3)}` : '');

/** Asks `name` to pair; the code shown must match the one on the other device. */
async function startPair(name) {
  const r = await api.pair(name);
  if (!r || !r.ok) { toast((r && r.error) || 'Could not reach the device'); return; }
  if (r.paired) { toast(`Already paired with ${name}`); return; }
  toast(`Code ${fmtCode(r.code)} · accept on ${name} if it shows the same code`);
  render();
}

function personStatus(d, act, inSheet) {
  const o = outcome.get(d.name);
  if (!d.online) return { text: d.lastActivity ? `Seen ${fmtDay(d.lastActivity).toLowerCase()}` : 'Offline' };
  if (d.outdated) return { text: 'Needs update', cls: 'bad' };
  if (d.pairState === 'pending') return { text: `Code ${fmtCode(d.pairCode)}`, cls: 'busy' };
  if (!d.paired) return { text: inSheet ? 'Click to pair' : 'Not paired', cls: 'warn' };
  if (act.busy) return act.queuedOnly ? { text: 'Waiting…', cls: 'busy' } : { text: `${Math.round(act.progress * 100)}%`, cls: 'busy' };
  if (o && o.until > Date.now()) return o.ok ? { text: 'Sent', cls: 'ok' } : { text: `${o.failed} failed`, cls: 'bad' };
  if (d.conflict) return { text: 'Name used twice', cls: 'bad' };
  return { text: inSheet ? 'Click to send' : 'Nearby' };
}

/** A round avatar with name, status, a progress ring while sending and a ✓/✕ afterwards. */
function makePerson(d0, inSheet) {
  const name = d0.name;
  const img = el('img', { alt: '' });
  const ring = svgRing(72, 34);
  const dot = el('i', { class: 'sd' });
  const badge = el('span', { class: 'badge-ic hidden' });
  const nameEl = el('span', { class: 'pn' });
  const sub = el('span', { class: 'ps' });
  const btn = el('button', { class: 'person' }, el('span', { class: 'pa' }, ring.svg, img, dot, badge), nameEl, sub);
  btn.addEventListener('click', () => {
    const d = deviceByName(name);
    if (inSheet && d && d.online && !d.paired && !d.outdated) { startPair(name); return; }
    if (inSheet) sendTrayTo(name); else openDevice(name);
  });
  if (!inSheet) btn.addEventListener('contextmenu', (e) => deviceMenu(e, name));
  addDropTarget(btn, name);
  let lastBadge = '';
  return {
    el: btn,
    update(d) {
      const act = deviceActivity(d.name);
      if (img.dataset.idx !== String(devKey(d))) { img.dataset.idx = String(devKey(d)); img.src = avatarSrc(devKey(d)); }
      nameEl.textContent = d.name;
      btn.title = d.online ? `${d.name}${d.host ? ` · ${d.host}` : ''}` : `${d.name} is offline`;
      btn.classList.toggle('off', !d.online);
      btn.classList.toggle('sending', !!act.busy);
      dot.classList.toggle('on', d.online);
      const o0 = outcome.get(d.name);
      ring.run(!!act.busy, act.progress, !o0 || o0.ok);
      const st = personStatus(d, act, inSheet);
      sub.textContent = st.text;
      sub.className = `ps ${st.cls || ''}`;
      const o = outcome.get(d.name);
      const b = !act.busy && o && o.until > Date.now() ? (o.ok ? 'ok' : 'bad') : '';
      if (b !== lastBadge) {
        lastBadge = b;
        badge.className = `badge-ic ${b}${b ? '' : ' hidden'}`;
        badge.replaceChildren(...(b ? [icon(b === 'ok' ? 'check' : 'x', 10)] : []));
        if (b) flash(btn.querySelector('.pa'), b === 'ok' ? 'burst' : 'burst-bad', 800);
      }
      dot.classList.toggle('hidden', !!b);
    },
  };
}

function deviceMenu(e, name) {
  const d = deviceByName(name);
  const paired = !!(d && d.paired);
  const online = !!(d && d.online) && paired;
  nativeMenu(e, [
    { id: 'files', label: 'Send files…', enabled: online },
    { id: 'folder', label: 'Send a folder…', enabled: online },
    { id: 'clip', label: 'Send clipboard', enabled: online },
    { type: 'separator' },
    paired ? { id: 'unpair', label: 'Unpair' } : { id: 'pair', label: 'Pair…', enabled: !!(d && d.online && !d.outdated) },
    { id: 'open', label: `Open ${name}` },
    { id: 'history', label: 'Show activity' },
  ], {
    pair: () => startPair(name),
    unpair: () => confirmUnpair(name),
    files: async () => sendPathsTo(name, await api.pickFiles()),
    folder: async () => sendPathsTo(name, await api.pickFolderToSend()),
    clip: async () => { const r = await api.sendClipboardNow(name); toast(r.ok ? 'Clipboard sent' : r.error); },
    open: () => openDevice(name),
    history: () => { historyFilter = `dev:${name}`; showPage('activity'); },
  });
}

// ---- chats: last message + unread per device ---------------------------------------------------
const appStartedAt = Date.now();
let chatSeen = {};
try { chatSeen = JSON.parse(localStorage.getItem('chatSeen') || '{}') || {}; } catch { chatSeen = {}; }
function markChatSeen(name) {
  chatSeen[name] = Date.now();
  try { localStorage.setItem('chatSeen', JSON.stringify(chatSeen)); } catch { /* ignore */ }
}
function lastItemOf(name) {
  let last = null;
  for (const t of state.transfers) if (t.device === name && (!last || t.ts > last.ts)) last = t;
  return last;
}
function unreadOf(name) {
  if (page === 'device' && currentDevice === name) return 0;
  const since = chatSeen[name] || appStartedAt;
  return state.transfers.filter((t) => t.device === name && t.incoming && t.ts > since && t.state !== 'failed').length;
}
/** "You: report.pdf", "See you at 5", "Photo" … one line for the chat list. */
function previewOf(t) {
  const what = t.kind === 'text' ? (t.text || '').replace(/\s+/g, ' ') : (isImage(t.name) ? `🖼 ${t.name}` : `📎 ${t.name}`);
  return `${t.incoming ? '' : 'You: '}${what}`;
}
function fmtShortTime(ts) {
  const d = new Date(ts), n = new Date();
  if (d.toDateString() === n.toDateString()) return fmtTime(ts);
  if (n - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

// ---- navigation pane: device list, shown as chats ------------------------------------------------
const sideCache = new Map();
function makeSideDev(d0) {
  const name = d0.name;
  const img = el('img', { alt: '' });
  const ring = svgRing(46, 21);
  const dot = el('i');
  const nameEl = el('b');
  const timeEl = el('time');
  const sub = el('small');
  const badge = el('span', { class: 'unread hidden' });
  const btn = el('button', { class: 'side-dev' },
    el('span', { class: 'sa' }, img, ring.svg, dot),
    el('span', { class: 'st' },
      el('span', { class: 'st-top' }, nameEl, timeEl),
      el('span', { class: 'st-bot' }, sub, badge)));
  btn.addEventListener('click', () => openDevice(name));
  btn.addEventListener('contextmenu', (e) => deviceMenu(e, name));
  addDropTarget(btn, name);
  return {
    el: btn,
    update(d) {
      const act = deviceActivity(d.name);
      if (img.dataset.idx !== String(devKey(d))) { img.dataset.idx = String(devKey(d)); img.src = avatarSrc(devKey(d)); }
      nameEl.textContent = d.name;
      btn.title = d.online ? `${d.name}${d.host ? ` · ${d.host}` : ''}\nDrop files here to send` : `${d.name} is offline`;
      btn.classList.toggle('off', !d.online);
      btn.classList.toggle('sel', page === 'device' && currentDevice === d.name);
      dot.className = d.online ? 'on' : '';
      const o0 = outcome.get(d.name);
      ring.run(!!act.busy, act.progress, !o0 || o0.ok);
      btn.classList.toggle('sending', !!act.busy);
      const last = lastItemOf(d.name);
      timeEl.textContent = last ? fmtShortTime(last.ts) : '';
      const st = personStatus(d, act, false);
      // Something happening (pairing, sending, offline…) wins; otherwise the last message, like a chat app.
      const quiet = st.text === 'Nearby' || (!d.online && !st.cls);
      if (quiet && last) { sub.textContent = previewOf(last); sub.className = ''; }
      else { sub.textContent = st.text === 'Nearby' ? (d.clipboardState === 'on' ? 'Clipboard synced' : 'Tap to start sharing') : st.text; sub.className = st.cls || ''; }
      const n = unreadOf(d.name);
      badge.textContent = n > 99 ? '99+' : String(n);
      badge.classList.toggle('hidden', !n);
      btn.classList.toggle('has-unread', !!n);
    },
  };
}
function renderSide() {
  const devs = sortedDevices();
  reconcile($('sideDevices'), sideCache, devs.map((d) => ({ key: d.name, data: d, make: makeSideDev })));
  $('sideNoDevices').classList.toggle('hidden', devs.some((d) => d.online));
}

function addDropTarget(node, name) {
  node.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); node.classList.add('drag-over'); } });
  node.addEventListener('dragleave', () => node.classList.remove('drag-over'));
  node.addEventListener('drop', (e) => {
    e.preventDefault(); e.stopPropagation();
    node.classList.remove('drag-over');
    endDrag();
    sendPathsTo(name, [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean));
  });
}

// ---- HOME ----------------------------------------------------------------------------------
const peopleCache = new Map();
const collectionCache = new Map();
function sortedDevices() {
  return [...state.devices].sort((a, b) => (b.online - a.online) || ((b.lastActivity || 0) - (a.lastActivity || 0)) || a.name.localeCompare(b.name));
}
function renderHome() {
  const devs = sortedDevices();
  const online = devs.filter((d) => d.online).length;
  reconcile($('people'), peopleCache, devs.map((d) => ({ key: d.name, data: d, make: (x) => makePerson(x, false) })));
  $('people').classList.toggle('hidden', !devs.length);
  $('nearbyCount').textContent = online ? `${online} online` : '';
  $('nearbyEmpty').classList.toggle('hidden', online > 0);
  $('radarAvatar').src = avatarSrc(selfKey());
  $('nearbyEmptySub').textContent = state.network && state.network.mode === 'hotspot'
    ? 'Join the same mobile hotspot and open OnSpot on the other device.'
    : 'Open OnSpot on your phone and stay on the same Wi‑Fi.';

  const groups = new Map();
  for (const t of state.transfers) {
    if (!groups.has(t.device)) groups.set(t.device, []);
    groups.get(t.device).push(t);
  }
  const cols = [...groups.entries()]
    .map(([name, items]) => ({ name, items: items.slice().sort((a, b) => b.ts - a.ts) }))
    .sort((a, b) => b.items[0].ts - a.items[0].ts);
  reconcile($('collections'), collectionCache, cols.map((c) => ({ key: c.name, data: c, make: makeCollection })));
  $('collectionsHead').classList.toggle('hidden', !cols.length);
  $('homeEmpty').classList.toggle('hidden', cols.length > 0);
}

/** A pastel card per device with the last few things shared, fanned out like photos. */
function makeCollection(c0) {
  const name = c0.name;
  const fan = el('div', { class: 'fan' });
  const add = el('button', {
    class: 'add-tile', title: `Send files to ${name}`,
    onclick: async (e) => { e.stopPropagation(); sendPathsTo(name, await api.pickFiles()); },
  }, icon('add', 20), el('small', { textContent: 'Send' }));
  const title = el('b');
  const meta = el('small');
  const devAv = el('img', { alt: '' });
  const meAv = el('img', { alt: '' });
  const busy = el('span', { class: 'col-busy hidden' });
  const card = el('div', { class: `collection tint-${tintOf(name)}`, tabIndex: 0, role: 'button' },
    busy, fan, el('div', { class: 'meta-row' }, el('div', {}, title, meta), el('div', { class: 'av-pair' }, devAv, meAv)));
  card.addEventListener('click', () => openDevice(name));
  card.addEventListener('contextmenu', (e) => deviceMenu(e, name));
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDevice(name); } });
  addDropTarget(card, name);
  let fanKey = '';
  return {
    el: card,
    update(c) {
      const d = deviceByName(name);
      const top = c.items.slice(0, 3);
      const k = top.map((t) => `${t.id}:${t.state}`).join('|');
      if (k !== fanKey) {
        fanKey = k;
        const photos = top.slice().reverse().map((t) => fillMedia(el('div', { class: 'photo' }), t));
        fan.replaceChildren(...photos, add);
      }
      add.disabled = !(d && d.online);
      title.textContent = name;
      const n = c.items.length;
      meta.textContent = `${plural(n, 'item')} • ${fmtDay(c.items[0].ts)}`;
      devAv.src = avatarSrc(devKey(d));
      meAv.src = avatarSrc(selfKey());
      const act = deviceActivity(name);
      const incoming = c.items.filter((t) => t.incoming && isActive(t));
      let pill = '';
      if (act.busy) pill = act.queuedOnly ? 'Waiting…' : `Sending ${Math.round(act.progress * 100)}%`;
      else if (incoming.length) pill = 'Receiving…';
      busy.textContent = pill;
      busy.classList.toggle('hidden', !pill);
    },
  };
}
$('firstSendBtn').onclick = () => openSendSheet();

// ---- DEVICE page: a chat with one device ------------------------------------------------------------
const devCache = new Map();
let stackKey = '';
let chatCount = 0;
let chatStick = true; // keep the newest message in view
const CLIP_SUB = {
  off: 'Clipboard sync',
  pending: 'Waiting…',
  on: 'Clipboard synced',
  conflict: 'Sync paused',
};

function confirmUnpair(name) {
  if (!window.confirm(`Unpair ${name}?\n\nYou won't be able to send files to each other until you pair again.`)) return;
  api.unpair(name).then(() => { toast(`Unpaired ${name}`); render(); });
}
function polaroid(cls, t, d) {
  const pic = el('div', { class: 'pic' });
  let capTitle, capSub;
  if (t) {
    fillMedia(pic, t);
    capTitle = t.kind === 'text' ? 'Message' : t.name;
    capSub = `${t.incoming ? 'Received' : 'Sent'} · ${fmtDay(t.ts)}`;
  } else {
    pic.classList.add('blank');
    pic.append(el('img', { class: 'big-av', src: avatarSrc(devKey(d)), alt: '' }));
    capTitle = currentDevice;
    capSub = 'Nothing shared yet';
  }
  const cap = el('div', { class: 'cap' }, el('div', {}, el('b', { textContent: capTitle }), el('small', { textContent: capSub })));
  if (cls === 'front') {
    cap.append(el('div', { class: 'av-pair' }, el('img', { src: avatarSrc(devKey(d)), alt: '' }), el('img', { src: avatarSrc(selfKey()), alt: '' })));
  }
  return el('div', { class: `polaroid ${cls}` }, pic, cap);
}

/**
 * One message in the chat. Text is a bubble; a photo shows as the photo itself; other files are a
 * quiet row (type icon, name, size, actions). Time and delivery status sit inside the bubble.
 */
const STATUS_GLYPH = { done: '\uE73E', wait: '\uE823', fail: '\uE783' };
function makeBubble(t0) {
  const isText = t0.kind === 'text';
  const bubble = el('div', { class: 'bubble' });
  const stamp = el('span', { class: 'stamp' });
  const note = el('div', { class: 'msg-note hidden' });
  const msg = el('div', { class: `msg ${t0.incoming ? 'in' : 'out'} ${isText ? 'is-text' : 'is-file'}${isFresh(t0) ? ' fresh' : ''}` }, bubble, note);
  let cur = t0;
  let img = null, ic = null, nameEl = null, sub = null, bar = null, acts = null;
  if (isText) {
    bubble.append(el('span', { class: 'text-body' }, linkify(t0.text || '')), stamp);
  } else {
    ic = fileIcon(t0.name, 'file');
    nameEl = el('b', { textContent: t0.name, title: t0.name });
    sub = el('small');
    bar = makeBar();
    acts = el('div', { class: 'acts' });
    img = el('div', { class: 'shot hidden' });
    bubble.append(img, el('div', { class: 'file-card' }, ic, el('span', { class: 'meta' }, nameEl, sub, bar.el), acts), stamp);
  }
  msg.addEventListener('contextmenu', (e) => transferMenu(e, cur));
  bubble.addEventListener('dblclick', () => {
    if (cur.kind === 'text') { api.copyText(cur.text); toast('Copied to clipboard'); } else if (cur.state === 'done' && cur.path) api.openTransfer(cur.id);
  });
  let thumbAsked = false, actKey = '', wasActive = isActive(t0);
  return {
    el: msg,
    update(x) {
      cur = x;
      const failed = x.state === 'failed' || x.state === 'cancelled';
      msg.classList.toggle('failed', failed);
      msg.classList.toggle('sending', x.state === 'transferring');
      if (wasActive && x.state === 'done') flash(msg, 'just-done', 1000);
      wasActive = isActive(x);
      const st = failed ? 'fail' : x.incoming ? null : x.state === 'done' ? 'done' : 'wait';
      const tip = failed ? (x.state === 'cancelled' ? 'Cancelled' : (x.incoming ? 'Not received' : 'Not sent')) : st === 'done' ? 'Delivered' : st === 'wait' ? (x.state === 'transferring' ? 'Sending' : 'Waiting') : '';
      stamp.replaceChildren(el('time', { textContent: fmtTime(x.ts) }), st ? el('i', { class: `fi st-${st}`, textContent: STATUS_GLYPH[st] }) : '');
      stamp.title = [new Date(x.ts).toLocaleString(), tip].filter(Boolean).join(' · ');
      note.classList.toggle('hidden', !failed);
      if (failed) note.textContent = `${tip}${x.error ? `: ${x.error}` : ''}`;
      if (isText) return;
      if (isImage(x.name) && x.state === 'done' && !thumbAsked && (x.incoming || x.path)) {
        thumbAsked = true;
        thumbFor(x.id, () => api.thumbnail(x.id)).then((u) => {
          if (!u) return;
          const stick = chatStick;
          img.replaceChildren(el('img', { src: u, alt: x.name, title: x.name, onload: () => { if (stick) scrollChatToEnd(); } }), el('div', { class: 'shot-acts' }, acts));
          img.classList.remove('hidden');
          msg.classList.add('has-shot');
          img.onclick = (e) => { if (!e.target.closest('button')) api.openTransfer(x.id); };
        });
      }
      const active = isActive(x);
      if (x.state === 'queued') sub.textContent = `Waiting · ${fmtSize(x.size)}`;
      else if (x.state === 'transferring') {
        const sp = speedOf([x]);
        sub.textContent = x.retrying && !x.bytes ? `Reconnecting (try ${x.retrying + 1})`
          : [`${Math.round((x.progress || 0) * 100)}% of ${fmtSize(x.size)}`, sp ? `${fmtSize(sp)}/s` : '', sp ? fmtEta((x.size - x.bytes) / sp) : ''].filter(Boolean).join(' · ');
      } else sub.textContent = `${fmtSize(x.size)} · ${extLabel(x.name)}`;
      bar.set(x.state, x.progress);
      const k = `${x.state}|${!!x.path}|${active}`;
      if (k !== actKey) { actKey = k; acts.replaceChildren(...rowActions(x, true)); }
    },
  };
}

function scrollChatToEnd() {
  const s = $('chatScroll');
  s.scrollTop = s.scrollHeight;
}
$('chatScroll').addEventListener('scroll', () => {
  const s = $('chatScroll');
  chatStick = s.scrollHeight - s.scrollTop - s.clientHeight < 60;
});

function renderDevice() {
  const name = currentDevice;
  const d = deviceByName(name);
  const items = state.transfers.filter((t) => t.device === name).sort((a, b) => a.ts - b.ts);
  if (!d && !items.length) { showPage('home'); return; }
  markChatSeen(name);
  const reachable = !!(d && d.online);
  const online = reachable && !!d.paired; // sending needs pairing
  const newest = items.slice(-3).reverse();
  const k = newest.map((t) => `${t.id}:${t.state}`).join('|') + `|${devKey(d)}|${selfKey()}`;
  if (k !== stackKey) {
    stackKey = k;
    $('devStack').replaceChildren(polaroid('back2', newest[2], d), polaroid('back1', newest[1], d), polaroid('front', newest[0], d));
  }
  const av = String(devKey(d));
  if ($('chatAvatar').dataset.idx !== av) { $('chatAvatar').dataset.idx = av; $('chatAvatar').src = avatarSrc(av); }
  $('chatDot').className = reachable ? 'on' : '';
  $('devName').textContent = name;
  $('devMeta').textContent = reachable ? `Nearby${d.host ? ` · ${d.host}` : ''}${d.paired ? ' · Paired 🔒' : ' · Not paired'}` : (d && d.lastActivity ? `Offline · seen ${fmtDay(d.lastActivity).toLowerCase()}` : 'Offline');
  $('chatIntroTitle').textContent = name;
  $('chatIntroSub').textContent = items.length
    ? `${plural(items.length, 'item')} shared · everything is end‑to‑end encrypted`
    : 'Say hi, or drop files anywhere on this window to send them.';
  for (const b of ['devSendBtn', 'devFolderBtn', 'devClipBtn', 'devPlusBtn']) $(b).disabled = !online;
  $('devTextInput').disabled = !online;
  refreshSend();
  $('devTextInput').placeholder = online ? `Message ${name}` : (reachable ? 'Pair first to send messages' : `${name} is offline`);
  const cs = (d && d.clipboardState) || 'off';
  $('clipSyncToggle').checked = cs !== 'off';
  $('clipSyncToggle').disabled = !online && cs === 'off';
  $('clipSyncSub').textContent = CLIP_SUB[cs] || CLIP_SUB.off;

  let text = '', btn = null;
  if (!reachable) text = `${name} is offline. Open OnSpot on it to send things again.`;
  else if (d.outdated) text = `${d.name} is using an older version of OnSpot without encryption. Update OnSpot on it to send things again.`;
  else if (d.conflict) text = `More than one device here is called “${d.name}”. Rename one of them before pairing or sending.`;
  else if (d.pairState === 'pending') {
    text = `Pairing… Check that ${d.name} shows the code ${fmtCode(d.pairCode)}, then accept there.`;
    btn = { label: 'Cancel', run: () => { api.cancelPair(d.name); render(); } };
  } else if (!d.paired) {
    text = `Pair with ${d.name} to send files securely. Both devices will show the same 6‑digit code.`;
    btn = { label: 'Pair', run: () => startPair(d.name) };
  }
  $('devBanner').classList.toggle('hidden', !text);
  $('devBannerText').textContent = text;
  $('devBannerBtn').classList.toggle('hidden', !btn);
  if (btn) { $('devBannerBtn').textContent = btn.label; $('devBannerBtn').onclick = btn.run; }

  // Oldest at the top, newest at the bottom, with a date line whenever the day changes.
  const shown = items.slice(-300);
  const entries = [];
  let day = '';
  for (const t of shown) {
    const dl = fmtDay(t.ts);
    if (dl !== day) { day = dl; entries.push({ key: `day:${dl}`, data: dl, make: (x) => ({ el: el('div', { class: 'chat-day' }, el('span', { textContent: x })) }) }); }
    entries.push({ key: t.id, data: t, make: makeBubble });
  }
  const stick = chatStick || (shown.length > chatCount && shown.length > 0 && !shown[shown.length - 1].incoming);
  reconcile($('devItems'), devCache, entries);
  // Messages from the same side within two minutes sit close together, like a chat app.
  let prev = null;
  for (const en of entries) {
    const v = devCache.get(en.key);
    if (!v || typeof en.data === 'string') { prev = null; continue; }
    const t = en.data;
    v.el.classList.toggle('cont', !!prev && prev.incoming === t.incoming && t.ts - prev.ts < 120000);
    prev = t;
  }
  chatCount = shown.length;
  if (stick) { scrollChatToEnd(); chatStick = true; }
}

$('chatBack').onclick = () => showPage('home');
$('devMoreBtn').onclick = (e) => {
  const name = currentDevice;
  const d = deviceByName(name);
  const paired = !!(d && d.paired);
  nativeMenu(e, [
    { id: 'folder', label: 'Send a folder…', enabled: !!(d && d.online && paired) },
    { id: 'history', label: 'Show in Activity' },
    { type: 'separator' },
    paired ? { id: 'unpair', label: 'Unpair…' } : { id: 'pair', label: 'Pair…', enabled: !!(d && d.online && !d.outdated) },
  ], {
    folder: async () => sendPathsTo(name, await api.pickFolderToSend()),
    history: () => { historyFilter = `dev:${name}`; showPage('activity'); },
    unpair: () => confirmUnpair(name),
    pair: () => startPair(name),
  });
};
$('devSendBtn').onclick = async () => { const name = currentDevice; sendPathsTo(name, await api.pickFiles()); };
$('devFolderBtn').onclick = async () => { const name = currentDevice; sendPathsTo(name, await api.pickFolderToSend()); };
$('devClipBtn').onclick = async () => {
  const r = await api.sendClipboardNow(currentDevice);
  toast(r.ok ? 'Clipboard sent' : r.error);
};
function growComposer() {
  const ta = $('devTextInput');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`;
}
function closeDevText() { $('devTextInput').value = ''; growComposer(); clearAttachments(); }
$('devTextInput').addEventListener('input', () => { growComposer(); refreshSend(); });

// Attachments: files and pictures waiting in the message field until you press Send.
let attachments = []; // {path, name, isDir, thumb}
function refreshSend() {
  $('devTextSend').disabled = $('devTextInput').disabled || (!$('devTextInput').value.trim() && !attachments.length);
}
function clearAttachments() { attachments = []; renderAttachments(); }
function renderAttachments() {
  const tray = $('attachTray');
  tray.textContent = '';
  tray.classList.toggle('hidden', !attachments.length);
  for (const a of attachments) {
    const remove = el('button', { class: 'att-x', title: 'Remove', 'onclick': (e) => { e.stopPropagation(); attachments = attachments.filter((x) => x !== a); renderAttachments(); } }, icon('x', 9));
    tray.append(a.thumb
      ? el('div', { class: 'att pic', title: a.name }, el('img', { src: a.thumb, alt: '' }), remove)
      : el('div', { class: 'att', title: a.name }, fileIcon(a.name, a.isDir ? 'folder' : 'file'), el('span', { class: 'att-name', textContent: a.name }), remove));
  }
  refreshSend();
}
async function attachPaths(paths) {
  const list = await api.describePaths((paths || []).filter(Boolean)); // also allows their thumbnails
  for (const it of list) {
    if (attachments.some((a) => a.path === it.path)) continue;
    const a = { path: it.path, name: it.name, isDir: it.isDir, thumb: null };
    attachments.push(a);
    if (!it.isDir && isImage(it.name)) api.pathThumbnail(it.path).then((u) => { if (u) { a.thumb = u; renderAttachments(); } });
  }
  renderAttachments();
  $('devTextInput').focus();
}
const clipHasFiles = (cd) => !!cd && [...(cd.items || [])].some((i) => i.kind === 'file');
/** Pasted files (copied in File Explorer) or a pasted picture (a screenshot) become attachments. */
async function pasteAttachments(cd) {
  const files = [...(cd.files || [])];
  const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
  if (paths.length) { attachPaths(paths); return; }
  const p = await api.pasteImage();
  if (p) attachPaths([p]); else toast('There is nothing to attach on the clipboard');
}
$('devTextInput').addEventListener('paste', (e) => {
  if (!clipHasFiles(e.clipboardData) || $('devTextInput').disabled) return;
  e.preventDefault();
  e.stopPropagation();
  pasteAttachments(e.clipboardData);
});
$('devPlusBtn').onclick = (e) => nativeMenu(e, [
  { id: 'files', label: 'Files…' },
  { id: 'folder', label: 'A folder…' },
  { type: 'separator' },
  { id: 'clip', label: 'What you copied' },
], {
  files: async () => attachPaths(await api.pickFiles()),
  folder: async () => attachPaths(await api.pickFolderToSend()),
  clip: () => $('devClipBtn').click(),
});
$('devTextSend').onclick = async () => {
  const text = $('devTextInput').value.trim();
  if (!text && !attachments.length) { $('devTextInput').focus(); return; }
  const name = currentDevice;
  if (attachments.length) {
    const paths = attachments.map((a) => a.path);
    clearAttachments();
    await sendPathsTo(name, paths);
  }
  if (text) {
    const r = await api.sendText(name, text);
    if (r && r.ok === false) { toast(r.error || 'Could not send'); return; }
  }
  closeDevText();
  chatStick = true;
  flashOutcome(name);
  $('devTextInput').focus();
};
$('devTextInput').addEventListener('keydown', (e) => {
  // Enter sends, Shift+Enter starts a new line, like most chat apps.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('devTextSend').click(); }
});
$('clipSyncToggle').addEventListener('change', async () => {
  const d = deviceByName(currentDevice);
  if (!d) return;
  const on = $('clipSyncToggle').checked;
  const r = await api.clipboardSync(d.name, on);
  if (on) toast(r && r.ok ? `Asked ${d.name} to allow clipboard sync…` : (r && r.error) || 'Could not send the request');
  else toast(d.clipboardState === 'pending' ? 'Request cancelled' : 'Clipboard sync off');
  render();
});

// ---- sending ----------------------------------------------------------------------------------
async function sendPathsTo(name, paths) {
  paths = (paths || []).filter(Boolean);
  const d = deviceByName(name);
  if (!d || !d.online) { toast(`${name} is offline`); return; }
  if (!d.paired) { toast(d.outdated ? `${name} needs the latest version of OnSpot` : `Pair with ${name} first`); return; }
  if (!paths.length) return;
  const r = await api.sendFiles(name, paths);
  if (r && r.ok === false) toast(r.error || 'Could not send');
  else toast(`Sending to ${name}`);
}

async function sendTrayTo(name) {
  const d = deviceByName(name);
  if (!d) return;
  if (!d.online) { toast(`${name} is offline`); return; }
  if (!d.paired) { toast(`Pair with ${name} first`); return; }
  if (!tray.length) { await sendPathsTo(name, await api.pickFiles()); return; }
  const items = tray;
  const paths = items.filter((t) => t.type !== 'text').map((t) => t.path);
  const texts = items.filter((t) => t.type === 'text');
  let failed = null;
  if (paths.length) {
    const r = await api.sendFiles(name, paths);
    if (r && r.ok === false) failed = r.error || 'Could not send';
  }
  for (const t of texts) {
    const r = await api.sendText(name, t.text);
    if (r && r.ok === false) failed = r.error;
  }
  if (failed) { toast(failed); return; }
  toast(`Sending ${plural(items.length, 'item')} to ${name}`);
  if (!paths.length) flashOutcome(name);
  tray = [];
  closeSendSheet();
  render();
}

// ---- SEND sheet -------------------------------------------------------------------------------
const trayCache = new Map();
const sheetPeopleCache = new Map();
function openSendSheet() {
  $('sendSheet').classList.remove('hidden');
  renderSheet();
  api.refresh();
}
function closeSendSheet() { $('sendSheet').classList.add('hidden'); closeTextEditor(); }
const sheetOpen = () => !$('sendSheet').classList.contains('hidden');
function renderSheet() {
  if (!sheetOpen()) return;
  const files = tray.filter((t) => t.type !== 'text');
  const texts = tray.filter((t) => t.type === 'text');
  const count = files.reduce((s, t) => s + (t.files || 1), 0);
  const size = files.reduce((s, t) => s + (t.size || 0), 0);
  const parts = [];
  if (count) parts.push(`${plural(count, 'file')} · ${fmtSize(size)}`);
  if (texts.length) parts.push(plural(texts.length, 'message'));
  $('sendTitle').textContent = tray.length ? 'Ready to send' : 'Send';
  $('traySummary').textContent = parts.length ? parts.join(' + ') : 'Files, folders, text or your clipboard';
  $('clearTrayBtn').classList.toggle('hidden', !tray.length);
  $('dropHint').classList.toggle('hidden', tray.length > 0);
  reconcile($('trayList'), trayCache, tray.map((t) => ({ key: t.key, data: t, make: makeTrayItem })));
  const devs = sortedDevices().filter((d) => d.online);
  reconcile($('sendPeople'), sheetPeopleCache, devs.map((d) => ({ key: d.name, data: d, make: (x) => makePerson(x, true) })));
  $('sendPeople').classList.toggle('hidden', !devs.length);
  $('sendNoPeople').classList.toggle('hidden', devs.length > 0);
  $('sendToHint').textContent = tray.length ? 'Click a device to send everything' : 'Click a device to pick files for it';
}

function makeTrayItem(t) {
  const remove = () => { tray = tray.filter((x) => x.key !== t.key); renderSheet(); };
  if (t.type === 'text') {
    return {
      el: el('div', { class: 'tray-item', title: t.text },
        fileIcon('', 'text'),
        el('span', { class: 'meta' }, el('b', { textContent: t.text.replace(/\s+/g, ' ').slice(0, 140) }), el('small', { textContent: `${t.label || 'Message'} · ${t.text.length} characters` })),
        el('button', { class: 'x', title: 'Remove', onclick: remove }, icon('x', 10))),
    };
  }
  const ic = fileIcon(t.name, t.type === 'folder' ? 'folder' : 'file');
  if (t.type === 'file' && isImage(t.name)) {
    thumbFor(`p:${t.path}`, () => api.pathThumbnail(t.path)).then((u) => { if (u) ic.append(el('img', { src: u, alt: '' })); });
  }
  return {
    el: el('div', { class: 'tray-item', title: t.path },
      ic,
      el('span', { class: 'meta' }, el('b', { textContent: t.name }),
        el('small', { textContent: t.type === 'folder' ? `${plural(t.files, 'file')} · ${fmtSize(t.size)}` : fmtSize(t.size) })),
      el('button', { class: 'x', title: 'Remove', onclick: remove }, icon('x', 10))),
  };
}

async function addPaths(paths) {
  paths = (paths || []).filter(Boolean);
  if (!paths.length) return;
  const have = new Set(tray.map((t) => t.path));
  const described = await api.describePaths(paths.filter((p) => !have.has(p)));
  for (const d of described) {
    tray.push({ key: `p:${d.path}`, type: d.isDir ? 'folder' : 'file', path: d.path, name: d.name, size: d.size, files: d.files });
  }
  if (!described.length) toast('Nothing new to add');
  openSendSheet();
}
function addText(text, label) {
  text = String(text || '').trim();
  if (!text) return;
  tray.push({ key: `t:${++textSeq}`, type: 'text', name: label || 'Message', text, label });
  openSendSheet();
}

$('sendBtn').onclick = () => openSendSheet();
$('sendClose').onclick = closeSendSheet;
$('sendSheet').addEventListener('mousedown', (e) => { if (e.target === $('sendSheet')) closeSendSheet(); });
$('addFilesBtn').onclick = async () => addPaths(await api.pickFiles());
$('addFolderBtn').onclick = async () => addPaths(await api.pickFolderToSend());
$('addTextBtn').onclick = () => {
  $('textEditor').classList.remove('hidden');
  $('textInput').focus();
  updateTextCount();
};
$('addClipBtn').onclick = async () => {
  const text = await api.readClipboard();
  if (!text || !text.trim()) { toast('The clipboard has no text'); return; }
  addText(text, 'Clipboard');
  toast('Clipboard added');
};
function updateTextCount() {
  const n = $('textInput').value.length;
  $('textCount').textContent = n ? `${n} characters · Ctrl+Enter to add` : '';
  $('addTextConfirm').disabled = !$('textInput').value.trim();
}
function closeTextEditor() { $('textEditor').classList.add('hidden'); $('textInput').value = ''; }
$('textInput').addEventListener('input', updateTextCount);
$('textInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('addTextConfirm').click(); }
});
$('addTextConfirm').onclick = () => { addText($('textInput').value); closeTextEditor(); };
$('cancelTextBtn').onclick = closeTextEditor;
$('clearTrayBtn').onclick = () => { tray = []; renderSheet(); };

// ---- RECEIVED -------------------------------------------------------------------------------
const incomingCache = new Map();
const receivedCache = new Map();
const recvChipCache = new Map();
function renderReceived() {
  $('beaconAvatar').src = avatarSrc(selfKey());
  $('recvName').textContent = state.self.name || '';
  const n = state.network || {};
  $('recvSub').textContent = n.mode === 'hotspot'
    ? 'Others on your hotspot can send to this PC.'
    : (n.name ? `Others on ${n.name} can send files and messages here.` : 'Connect to a Wi‑Fi network so others can find you.');
  $('recvFolder').textContent = settings.receiveDir || '';
  $('recvFolderBtn').title = `${settings.receiveDir || ''}\nClick to change`;

  const incoming = state.transfers.filter((t) => t.incoming && isActive(t));
  $('incomingSection').classList.toggle('hidden', !incoming.length);
  reconcile($('incomingList'), incomingCache, incoming.map((t) => ({ key: t.id, data: t, make: (x) => makeRow(x) })));

  const all = state.transfers.filter((t) => t.incoming && t.state === 'done');
  const counts = new Map();
  for (const t of all) counts.set(t.device, (counts.get(t.device) || 0) + 1);
  if (recvFilter && !counts.has(recvFilter)) recvFilter = null;
  const chips = counts.size > 1
    ? [{ id: 'all', label: 'All', count: all.length, sel: !recvFilter, onPick: () => { recvFilter = null; renderReceived(); } },
      ...[...counts.entries()].map(([name, c]) => ({ id: name, label: name, avatar: avatarOf(name), count: c, sel: recvFilter === name, onPick: () => { recvFilter = name; renderReceived(); } }))]
    : [];
  reconcile($('recvChips'), recvChipCache, chips.map((c) => ({ key: c.id, data: c, make: makeChip })));
  $('recvChips').classList.toggle('hidden', !chips.length);

  const received = all.filter((t) => !recvFilter || t.device === recvFilter).slice(-48).reverse();
  $('receivedEmpty').classList.toggle('hidden', received.length > 0);
  reconcile($('receivedGrid'), receivedCache, received.map((t) => ({ key: t.id, data: t, make: makeReceivedCard })));
}

function makeReceivedCard(t) {
  const av = el('img', { alt: '', title: t.device });
  const pic = fillMedia(el('div', { class: 'pic' }), t);
  const card = el('button', {
    class: 'pcard',
    title: t.kind === 'text' ? 'Click to copy' : `Open ${t.name}\nRight-click to show in folder`,
    onclick: () => {
      if (t.kind === 'text') { api.copyText(t.text); toast('Copied to clipboard'); } else api.openTransfer(t.id);
    },
    oncontextmenu: (e) => transferMenu(e, t),
  }, pic,
  el('div', { class: 'cap' },
    el('div', {}, el('b', { textContent: t.kind === 'text' ? 'Message' : t.name }),
      el('small', { textContent: `${t.kind === 'text' ? fmtTime(t.ts) : fmtSize(t.size)} · ${fmtDay(t.ts)}` })),
    av));
  return {
    el: card,
    update() { // the sender may change their picture after the file arrived
      const i = String(avatarOf(t.device));
      if (av.dataset.idx !== i) { av.dataset.idx = i; av.src = avatarSrc(i); }
    },
  };
}

function makeChip(c0) {
  let cur = c0;
  const img = el('img', { alt: '' });
  const label = el('span');
  const cnt = el('span', { class: 'cnt' });
  const b = el('button', { class: 'chip', onclick: () => cur.onPick() }, img, label, cnt);
  return {
    el: b,
    update(c) {
      cur = c;
      img.classList.toggle('hidden', !c.avatar);
      if (c.avatar && img.dataset.idx !== String(c.avatar)) { img.dataset.idx = String(c.avatar); img.src = avatarSrc(c.avatar); }
      b.classList.toggle('plain', !c.avatar);
      b.classList.toggle('sel', !!c.sel);
      label.textContent = c.label;
      cnt.textContent = c.count != null ? String(c.count) : '';
    },
  };
}

$('recvFolderBtn').onclick = async () => {
  const d = await api.pickDir();
  if (!d) return;
  settings = await api.saveSettings({ receiveDir: d });
  toast('Save folder changed');
  render();
};
$('openFolderBtn').onclick = () => api.openReceiveDir();

// ---- rows (activity / receiving now / device page) -----------------------------------------
function actionBtn(name, label, onclick, tip) {
  return el('button', { class: label ? '' : 'icon-only', title: tip || label || name, onclick: (e) => { e.stopPropagation(); onclick(); } }, icon(name, 12), label || null);
}

/** compact: icon-only buttons with the label as a tooltip (chat bubbles). */
function rowActions(x, compact = false) {
  const out = [];
  const btn = (n, label, fn) => (compact ? actionBtn(n, '', fn, label) : actionBtn(n, label, fn));
  if (isActive(x)) out.push(btn('x', 'Cancel', () => api.cancelTransfer(x.id)));
  else if (x.kind === 'text') out.push(btn('copy', 'Copy', () => { api.copyText(x.text); toast('Copied to clipboard'); }));
  else if (x.state === 'done' && x.path) {
    if (x.incoming) out.push(btn('open', 'Open', () => api.openTransfer(x.id)));
    out.push(compact ? actionBtn('folder', '', () => api.showTransfer(x.id), 'Show in folder') : actionBtn('folder', x.incoming ? '' : 'Show', () => api.showTransfer(x.id)));
  } else if ((x.state === 'failed' || x.state === 'cancelled') && !x.incoming && x.path) {
    out.push(btn('retry', 'Try again', () => api.retryTransfer(x.id)));
  }
  return out;
}

function transferMenu(e, x) {
  const file = x.kind === 'file' && x.state === 'done' && x.path;
  nativeMenu(e, [
    x.kind === 'text' ? { id: 'copy', label: 'Copy text' } : null,
    file ? { id: 'open', label: 'Open' } : null,
    file ? { id: 'show', label: 'Show in folder' } : null,
    isActive(x) ? { id: 'cancel', label: 'Cancel' } : null,
    (x.state === 'failed' || x.state === 'cancelled') && !x.incoming && x.path ? { id: 'retry', label: 'Try again' } : null,
    { type: 'separator' },
    { id: 'device', label: `Open ${x.device}` },
  ], {
    copy: () => { api.copyText(x.text); toast('Copied to clipboard'); },
    open: () => api.openTransfer(x.id),
    show: () => api.showTransfer(x.id),
    cancel: () => api.cancelTransfer(x.id),
    retry: () => api.retryTransfer(x.id),
    device: () => openDevice(x.device),
  });
}

function makeRow(t0, opts = {}) {
  const ic = fileIcon(t0.name, t0.kind);
  const title = t0.kind === 'text' ? el('b', { class: 'text-body' }, linkify(t0.text || '')) : el('b', { textContent: t0.name, title: t0.name });
  const sub = el('span', { class: 'sub' });
  const bar = makeBar();
  const acts = el('div', { class: 'acts' });
  const row = el('div', { class: `row ${t0.incoming ? 'in' : 'out'}${isFresh(t0) ? ' fresh' : ''}` }, ic, el('span', { class: 'meta' }, title, sub, bar.el), acts);
  let cur = t0;
  let wasActive = isActive(t0);
  row.addEventListener('contextmenu', (e) => transferMenu(e, cur));
  row.addEventListener('dblclick', () => {
    if (cur.kind === 'text') { api.copyText(cur.text); toast('Copied to clipboard'); } else if (cur.state === 'done' && cur.path) api.openTransfer(cur.id);
  });
  let thumbAsked = false;
  let actKey = '';
  return {
    el: row,
    update(x) {
      cur = x;
      if (isImage(x.name) && x.kind === 'file' && x.state === 'done' && !thumbAsked && (x.incoming || x.path)) {
        thumbAsked = true;
        thumbFor(x.id, () => api.thumbnail(x.id)).then((u) => { if (u) ic.append(el('img', { src: u, alt: '' })); });
      }
      const dir = el('span', { class: `dir ${x.incoming ? 'in' : 'out'}` }, icon(x.incoming ? 'down' : 'up', 10), opts.noDevice ? (x.incoming ? 'Received' : 'Sent') : `${x.incoming ? 'From' : 'To'} ${x.device}`);
      const bits = [];
      if (x.state === 'queued') bits.push(`Waiting · ${fmtSize(x.size)}`);
      else if (x.state === 'transferring') {
        if (x.retrying && !x.bytes) bits.push(`Reconnecting (try ${x.retrying + 1})`);
        else {
          const sp = speedOf([x]);
          bits.push(`${Math.round((x.progress || 0) * 100)}% of ${fmtSize(x.size)}`);
          if (sp) bits.push(`${fmtSize(sp)}/s`, fmtEta((x.size - x.bytes) / sp));
        }
      } else if (x.state === 'failed') bits.push(el('span', { class: 'failed', textContent: `Failed${x.error ? ` — ${x.error}` : ''}` }));
      else if (x.state === 'cancelled') bits.push(el('span', { class: 'failed', textContent: 'Cancelled' }));
      else { if (x.kind !== 'text') bits.push(fmtSize(x.size)); bits.push(fmtTime(x.ts)); }
      const parts = [dir];
      for (const b of bits.filter(Boolean)) parts.push(' · ', b);
      sub.replaceChildren(...parts);
      bar.set(x.state, x.progress);
      row.classList.toggle('sending', x.state === 'transferring');
      if (wasActive && x.state === 'done') flash(row, 'just-done', 1000);
      wasActive = isActive(x);
      const k = `${x.state}|${!!x.path}`;
      if (k !== actKey) { actKey = k; acts.replaceChildren(...rowActions(x)); }
    },
  };
}

function makeBatch(data) {
  let open = false;
  const ic = el('div', { class: 'file-ic ft-folder' }, icon('stack', 18));
  const title = el('b');
  const sub = el('span', { class: 'sub' });
  const bar = makeBar();
  const acts = el('div', { class: 'acts' });
  const chev = el('span', { class: 'chev' }, icon('chevron', 12));
  const body = el('div', { class: 'batch-body hidden' });
  const head = el('div', { class: `row ${data.members[0].incoming ? 'in' : 'out'}` }, ic, el('span', { class: 'meta' }, title, sub, bar.el), acts, chev);
  let wasRunning = false;
  const root = el('div', { class: 'batch' }, head, body);
  const cache = new Map();
  let members = data.members;
  const sync = () => { if (open) reconcile(body, cache, members.map((m) => ({ key: m.id, data: m, make: (x) => makeRow(x, { noDevice: true }) }))); };
  head.onclick = () => { open = !open; root.classList.toggle('open', open); body.classList.toggle('hidden', !open); sync(); };
  return {
    el: root,
    cache,
    update(d) {
      members = d.members;
      const first = members[0];
      // The UI only holds a window of records; the engine's totals cover the whole batch.
      const st = (state.batches || {})[first.batchId];
      const live = members.filter((m) => m.state === 'transferring').reduce((s, m) => s + (m.bytes || 0), 0);
      const total = st ? st.total : members.length;
      const done = st ? st.done : members.filter((m) => m.state === 'done').length;
      const failed = st ? st.failed : members.filter((m) => m.state === 'failed').length;
      const active = members.filter(isActive);
      const running = st ? st.queued + st.transferring : active.length;
      const bytes = st ? st.bytes : members.reduce((s, m) => s + (m.size || 0), 0);
      const doneBytes = st ? st.doneBytes + live : members.reduce((s, m) => s + (m.state === 'done' ? (m.size || 0) : (m.bytes || 0)), 0);
      const progress = bytes ? doneBytes / bytes : 0;
      title.textContent = `${total} files · ${fmtSize(bytes)}`;
      const dir = el('span', { class: `dir ${first.incoming ? 'in' : 'out'}` }, icon(first.incoming ? 'down' : 'up', 10), `${first.incoming ? 'From' : 'To'} ${first.device}`);
      const status = running
        ? `${done}/${total} done · ${Math.round(progress * 100)}%`
        : (failed ? el('span', { class: 'failed', textContent: `${done} sent, ${failed} failed` }) : `${fmtTime(first.ts)}`);
      sub.replaceChildren(dir, ' · ', status);
      bar.set(running ? 'transferring' : (failed ? 'failed' : 'done'), progress);
      head.classList.toggle('sending', !!running);
      if (wasRunning && !running && !failed) flash(head, 'just-done', 1000);
      wasRunning = !!running;
      acts.replaceChildren(...(running
        ? [actionBtn('x', 'Cancel all', () => active.forEach((m) => api.cancelTransfer(m.id)))]
        : (failed && !first.incoming ? [actionBtn('retry', 'Retry failed', () => api.retryBatch(first.batchId))] : [])));
      sync();
    },
  };
}

// ---- ACTIVITY ----------------------------------------------------------------------------
const historyCache = new Map();
const filterChipCache = new Map();
const BASE_FILTERS = [
  ['all', 'All', () => true],
  ['sent', 'Sent', (t) => !t.incoming],
  ['received', 'Received', (t) => t.incoming],
  ['text', 'Messages', (t) => t.kind === 'text'],
  ['failed', 'Failed', (t) => t.state === 'failed' || t.state === 'cancelled'],
];
function filterTest(id) {
  if (id.startsWith('dev:')) { const n = id.slice(4); return (t) => t.device === n; }
  return (BASE_FILTERS.find((f) => f[0] === id) || BASE_FILTERS[0])[2];
}
function historyMatches(t) {
  if (!filterTest(historyFilter)(t)) return false;
  if (historySearch) {
    const q = historySearch.toLowerCase();
    if (![t.name, t.text, t.device].some((s) => s && String(s).toLowerCase().includes(q))) return false;
  }
  return true;
}
function renderHistory() {
  const all = state.transfers;
  const devNames = [...new Set(all.map((t) => t.device))];
  if (historyFilter.startsWith('dev:') && !devNames.includes(historyFilter.slice(4))) historyFilter = 'all';
  const chips = [
    ...BASE_FILTERS.map(([id, label, test]) => ({ id, label, count: id === 'all' ? null : all.filter(test).length })).filter((c) => c.count !== 0),
    ...devNames.map((n) => ({ id: `dev:${n}`, label: n, avatar: avatarOf(n), count: all.filter((t) => t.device === n).length })),
  ].map((c) => ({ ...c, sel: c.id === historyFilter, onPick: () => { historyFilter = c.id; renderHistory(); } }));
  reconcile($('historyFilters'), filterChipCache, chips.map((c) => ({ key: c.id, data: c, make: makeChip })));

  const items = all.filter(historyMatches).sort((a, b) => b.ts - a.ts);
  const entries = [];
  const batches = new Map();
  let day = '';
  for (const t of items) {
    if (t.batchId && batches.has(t.batchId)) { batches.get(t.batchId).members.unshift(t); continue; }
    const d = fmtDay(t.ts);
    if (d !== day) {
      day = d;
      entries.push({ key: `day:${d}`, data: d, make: (x) => ({ el: el('div', { class: 'day-h', textContent: x }) }) });
    }
    if (t.batchId) {
      const data = { members: [t] };
      batches.set(t.batchId, data);
      entries.push({ key: `batch:${t.batchId}`, data, make: makeBatch });
    } else {
      entries.push({ key: t.id, data: t, make: (x) => makeRow(x) });
    }
  }
  reconcile($('historyList'), historyCache, entries);
  $('historyEmpty').classList.toggle('hidden', items.length > 0);
  $('historyEmpty').querySelector('b').textContent = all.length ? 'Nothing matches' : 'No transfers here yet';
  $('clearHistoryBtn').disabled = !all.length;
}
$('globalSearch').addEventListener('input', () => {
  historySearch = $('globalSearch').value.trim();
  if (historySearch && page !== 'activity') showPage('activity');
  else if (page === 'activity') { renderHistory(); renderHeader(); }
});
$('globalSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.stopPropagation(); clearSearch(); $('globalSearch').blur(); }
});
function clearSearch() {
  if (!historySearch && !$('globalSearch').value) return;
  $('globalSearch').value = '';
  historySearch = '';
  if (page === 'activity') { renderHistory(); renderHeader(); }
}
$('clearHistoryBtn').onclick = async () => {
  if (!confirm('Clear the transfer history? Files that were received stay on disk.')) return;
  await api.clearHistory();
  toast('History cleared');
};

// ---- dock --------------------------------------------------------------------------------
const DOCK_C = 2 * Math.PI * 15;
$('dockArc').style.strokeDasharray = String(DOCK_C);
$('dockArc').style.strokeDashoffset = String(DOCK_C);
let dockDone = false;
const dockGlide = glide((f) => {
  $('dockArc').style.strokeDashoffset = String(DOCK_C * (1 - Math.max(0, Math.min(1, f))));
  if (!dockDone) $('dockPct').textContent = `${Math.round(f * 100)}%`;
});
const dockRun = { ids: new Set(), outs: 0, ins: 0, peers: [], timer: 0 };
/** Nothing is moving any more: hold a "done" card for a moment, then slide the dock away. */
function finishDock() {
  const run = state.transfers.filter((t) => dockRun.ids.has(t.id));
  const failed = run.filter((t) => t.state === 'failed').length;
  const sent = run.filter((t) => t.state === 'done').length;
  dockRun.ids.clear();
  const dock = $('dock');
  if (!sent && !failed) { dock.classList.add('hidden'); return; }
  dockDone = true;
  dock.classList.remove('leaving');
  dock.classList.add('done');
  dock.classList.toggle('bad', !!failed);
  dockGlide.to(failed ? dockGlide.value : 1);
  $('dockPct').replaceChildren(icon(failed ? 'x' : 'check', 14));
  const who = dockRun.peers.length > 1 ? `${dockRun.peers.length} devices` : dockRun.peers[0] || '';
  $('dockTitle').textContent = failed ? `${failed} of ${sent + failed} didn’t go through`
    : dockRun.outs && dockRun.ins ? 'All transfers done'
      : `${dockRun.outs ? 'Sent to' : 'Received from'} ${who}`;
  $('dockSub').textContent = failed ? 'Open the chat to retry' : `${plural(sent, 'file')} · done`;
  clearTimeout(dockRun.timer);
  dockRun.timer = setTimeout(() => {
    dock.classList.add('leaving');
    dockRun.timer = setTimeout(() => { dock.classList.add('hidden'); dock.classList.remove('leaving', 'done', 'bad'); dockDone = false; dockGlide.to(0, true); }, 320);
  }, failed ? 4000 : 2200);
}
function renderDock() {
  const active = state.transfers.filter((t) => isActive(t) && t.kind === 'file');
  const a = state.activity;
  const moving = active.length || (a && a.files - a.finished > 0);
  if (!moving) {
    if (dockRun.ids.size && !dockDone) finishDock();
    else if (!dockDone) $('dock').classList.add('hidden');
    return;
  }
  if (dockDone || $('dock').classList.contains('hidden')) {
    clearTimeout(dockRun.timer);
    dockDone = false;
    $('dock').classList.remove('hidden', 'leaving', 'done', 'bad');
    if (!dockRun.ids.size) dockGlide.to(0, true);
  }
  for (const t of active) dockRun.ids.add(t.id);
  // Engine totals cover big batches the UI only sees part of; live bytes come from progress events.
  const live = active.filter((t) => t.state === 'transferring').reduce((s, t) => s + (t.bytes || 0), 0);
  const total = a ? a.totalBytes : active.reduce((s, t) => s + (t.size || 0), 0);
  const done = a ? Math.min(total, a.doneBytes + live) : active.reduce((s, t) => s + (t.bytes || 0), 0);
  const f = total ? done / total : 0;
  dockGlide.to(Math.max(0.02, f));
  const ins = a ? { length: a.ins } : active.filter((t) => t.incoming);
  const outs = a ? { length: a.outs } : active.filter((t) => !t.incoming);
  const peers = a ? a.peers : [...new Set(active.map((t) => t.device))];
  const n = a ? a.files - a.finished : active.length;
  dockRun.outs = outs.length; dockRun.ins = ins.length; dockRun.peers = peers;
  let title;
  if (ins.length && outs.length) title = `${n} transfers in progress`;
  else title = `${outs.length ? 'Sending' : 'Receiving'} ${plural(n, 'file')} ${outs.length ? 'to' : 'from'} ${peers.length > 1 ? `${peers.length} devices` : peers[0]}`;
  $('dockTitle').textContent = title;
  const sp = speedOf(active.filter((t) => t.state === 'transferring'));
  $('dockSub').textContent = `${fmtSize(done)} of ${fmtSize(total)}` + (sp ? ` · ${fmtSize(sp)}/s · ${fmtEta((total - done) / sp)}` : '');
}
$('dock').onclick = () => {
  const active = state.transfers.filter(isActive);
  const peers = [...new Set(active.map((t) => t.device))];
  if (active.length && active.every((t) => t.incoming)) showPage('received');
  else if (peers.length === 1) openDevice(peers[0]);
  else showPage('activity');
};

// ---- pairing + clipboard requests -------------------------------------------------------------
let lastRequestsKey = '';
function renderRequests() {
  const pairs = state.pairRequests || [];
  const key = state.pendingRequests.map((n) => `${n}:${avatarOf(n)}`).join(',') + '|' + pairs.map((p) => p.fp).join(',');
  if (key === lastRequestsKey) return;
  lastRequestsKey = key;
  const box = $('requests');
  box.replaceChildren();
  for (const p of pairs) {
    box.append(el('div', { class: 'req' },
      el('img', { src: avatarSrc(avatarOf(p.name)), alt: '' }),
      el('div', {},
        el('p', {}, el('b', { textContent: p.name }), ' wants to pair with this PC. Only accept if it shows this code:'),
        el('div', { class: 'pair-code', textContent: fmtCode(p.code) }),
        el('div', { class: 'btns' },
          el('button', { class: 'btn sm', textContent: 'Decline', onclick: () => api.pairRespond(p.fp, false) }),
          el('button', { class: 'btn sm primary', textContent: 'Pair', onclick: () => { api.pairRespond(p.fp, true); toast(`Paired with ${p.name}`); } })))));
  }
  for (const name of state.pendingRequests) {
    box.append(el('div', { class: 'req' },
      el('img', { src: avatarSrc(avatarOf(name)), alt: '' }),
      el('div', {},
        el('p', {}, el('b', { textContent: name }), ' wants to sync clipboards. Text you copy on either device will appear on the other.'),
        el('div', { class: 'btns' },
          el('button', { class: 'btn sm', textContent: 'Decline', onclick: () => api.clipboardRespond(name, false) }),
          el('button', { class: 'btn sm primary', textContent: 'Allow', onclick: () => api.clipboardRespond(name, true) })))));
  }
}

// ---- progress (lightweight updates while bytes flow) ------------------------------------------
let progressFrame = 0;
const pendingDevices = new Set();
function applyProgress(p) {
  const t = state.transfers.find((x) => x.id === p.id);
  if (!t) return;
  Object.assign(t, p);
  for (const cache of [incomingCache, devCache, historyCache]) {
    const v = cache.get(t.id);
    if (v && v.update) v.update(t);
  }
  if (t.batchId) {
    const b = historyCache.get(`batch:${t.batchId}`);
    if (b) b.update({ members: state.transfers.filter((x) => x.batchId === t.batchId && historyMatches(x)).sort((a, c) => a.ts - c.ts) });
  }
  pendingDevices.add(t.device);
  if (!progressFrame) {
    progressFrame = requestAnimationFrame(() => {
      progressFrame = 0;
      renderDock();
      if (arrival && !arrival.textId) drawArrival(arrival);
      for (const name of pendingDevices) {
        const d = deviceByName(name);
        for (const cache of [peopleCache, sheetPeopleCache, sideCache]) { const v = cache.get(name); if (v && d) v.update(d); }
        const c = collectionCache.get(name);
        if (c) c.update({ name, items: state.transfers.filter((x) => x.device === name).sort((a, b) => b.ts - a.ts) });
      }
      pendingDevices.clear();
    });
  }
}

// ---- drag & drop --------------------------------------------------------------------------
function hasFiles(e) { return e.dataTransfer && [...e.dataTransfer.types].includes('Files'); }
function endDrag() { dragDepth = 0; document.body.classList.remove('dragging'); $('dropOverlay').classList.add('hidden'); }
function dropTargetDevice() {
  if (page !== 'device' || sheetOpen()) return null;
  const d = deviceByName(currentDevice);
  return d && d.online ? d.name : null;
}
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (dragDepth++ === 0) {
    const target = dropTargetDevice();
    const online = state.devices.some((d) => d.online);
    if (target) {
      $('dropText').textContent = `Drop to send to ${target}`;
      $('dropSub').textContent = 'Sending starts straight away';
    } else {
      $('dropText').textContent = 'Drop to add to your selection';
      $('dropSub').textContent = page === 'home' && online ? 'Or drop on someone to send straight away' : 'Then pick a device to send to';
    }
    document.body.classList.add('dragging');
    $('dropOverlay').classList.remove('hidden');
  }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  if (--dragDepth <= 0) endDrag();
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  endDrag();
  const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
  const target = dropTargetDevice();
  if (target) sendPathsTo(target, paths);
  else addPaths(paths);
});

// ---- toolbar & shortcuts ---------------------------------------------------------------------
$('refreshBtn').onclick = () => {
  api.refresh();
  const b = $('refreshBtn');
  b.classList.remove('spin'); void b.offsetWidth; b.classList.add('spin');
  toast('Scanning…');
};
window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') {
    if (!$('modal').classList.contains('hidden')) { if (settings.onboarded) $('modal').classList.add('hidden'); }
    else if (!$('textEditor').classList.contains('hidden')) closeTextEditor();
    else if (sheetOpen()) closeSendSheet();
    else if (page === 'activity' && historySearch) clearSearch();
    else if (page === 'device' && !$('devTextInput').value) showPage('home');
  }
  if (e.key === 'F5') { e.preventDefault(); $('refreshBtn').click(); }
  if (mod && ['1', '2', '3'].includes(e.key)) { e.preventDefault(); showPage(['home', 'received', 'activity'][Number(e.key) - 1]); }
  if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); (page === 'device' && !$('devSendBtn').disabled ? $('devSendBtn') : $('addFilesBtn')).click(); }
  if (mod && e.key === ',') { e.preventDefault(); openSettings(false); }
  if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); $('globalSearch').focus(); $('globalSearch').select(); }
});
document.addEventListener('paste', (e) => {
  if (e.target.closest('input, textarea') || !$('modal').classList.contains('hidden')) return;
  if (page === 'device' && !$('devTextInput').disabled && clipHasFiles(e.clipboardData)) {
    e.preventDefault();
    pasteAttachments(e.clipboardData); // a screenshot or copied files: attach them to the message
    return;
  }
  const text = e.clipboardData && e.clipboardData.getData('text');
  if (!text || !text.trim()) return;
  if (page === 'device' && !$('devTextInput').disabled) {
    // In a chat, pasted text goes into the message box instead of the send dialog.
    const ta = $('devTextInput');
    ta.focus();
    ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
    growComposer();
    e.preventDefault();
    return;
  }
  addText(text, 'Pasted text'); toast('Text added');
});

// ---- settings / onboarding ------------------------------------------------------------------
function openSettings(first) {
  $('modalTitle').textContent = first ? 'Welcome to OnSpot' : 'Your device';
  $('modalSub').textContent = first ? 'Choose how this PC appears to your phone' : 'How others see this PC';
  $('cancelBtn').classList.toggle('hidden', !!first);
  $('setName').value = settings.deviceName;
  $('setDir').value = settings.receiveDir;
  $('setStart').checked = !!settings.startWithWindows;
  pickedDir = null;
  editAvatar = settings.avatarIndex;
  editPhoto = state.self.photo || null;
  if (editPhoto) wantPhoto(editPhoto);
  setMode(settings.connectionMode || 'wifi');
  loadNetworks(settings.networkInterface || 'auto');
  renderAvatarGrid();
  applyTheme();
  $('modal').classList.remove('hidden');
  $('setName').focus();
}
/** Presets plus "your photo": the photo tile (if any) comes first, then a tile to pick a new one. */
function renderAvatarGrid() {
  const grid = $('avatarGrid');
  const photoUrl = editPhoto && photoCache.get(editPhoto);
  $('previewAvatar').src = photoUrl || avatarSrc(editAvatar);
  const tiles = [];
  if (photoUrl) {
    tiles.push(el('button', { type: 'button', class: 'av-tile photo sel', title: 'Your photo (click to remove)', onclick: () => { editPhoto = null; renderAvatarGrid(); } },
      el('img', { src: photoUrl, alt: 'Your photo' }), el('span', { class: 'av-x' }, icon('x', 10))));
  }
  tiles.push(el('button', { type: 'button', class: 'av-tile add', title: 'Use your own photo', onclick: pickPhoto }, icon('add', 18), el('small', { textContent: 'Photo' })));
  for (let i = 1; i <= 11; i++) {
    tiles.push(el('img', {
      src: avatarSrc(i), alt: '', class: !photoUrl && i === editAvatar ? 'sel' : '',
      onclick: () => { editAvatar = i; editPhoto = null; renderAvatarGrid(); },
    }));
  }
  grid.replaceChildren(...tiles);
}
async function pickPhoto() {
  const r = await api.pickPhoto();
  if (!r) return;
  if (r.error) { toast(r.error); return; }
  photoCache.set(r.id, r.url);
  editPhoto = r.id;
  renderAvatarGrid();
}
// Clicking the big preview also picks a photo.
$('previewAvatar').addEventListener('click', pickPhoto);
$('previewAvatar').title = 'Choose a photo';
function setMode(m) {
  editMode = m;
  document.querySelectorAll('.mode').forEach((b) => b.classList.toggle('sel', b.dataset.mode === m));
  $('netRow').classList.toggle('hidden', m !== 'wifi');
}
document.querySelectorAll('.mode').forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });
async function loadNetworks(current) {
  const nets = await api.listNetworks();
  const sel = $('setNet');
  sel.replaceChildren(el('option', { value: 'auto', textContent: 'Automatic (best Wi‑Fi adapter)' }));
  for (const n of nets) sel.append(el('option', { value: n.id, textContent: `${n.name} · ${n.ip}${n.wifi ? ' (Wi‑Fi)' : ''}` }));
  sel.value = [...sel.options].some((o) => o.value === current) ? current : 'auto';
}
$('meBtn').onclick = () => openSettings(false);
$('settingsBtn').onclick = () => openSettings(false);
$('cancelBtn').onclick = () => $('modal').classList.add('hidden');
$('modal').addEventListener('mousedown', (e) => { if (e.target === $('modal') && settings.onboarded) $('modal').classList.add('hidden'); });
$('dirBtn').onclick = async () => { const d = await api.pickDir(); if (d) { pickedDir = d; $('setDir').value = d; } };
$('saveBtn').onclick = async () => {
  const patch = {
    deviceName: $('setName').value, avatarIndex: editAvatar, customAvatar: editPhoto,
    startWithWindows: $('setStart').checked, onboarded: true,
    connectionMode: editMode, networkInterface: $('setNet').value,
  };
  if (pickedDir) patch.receiveDir = pickedDir;
  settings = await api.saveSettings(patch);
  $('modal').classList.add('hidden');
  toast('Saved');
  render();
};

// ---- CLIPBOARD ---------------------------------------------------------------------------
const clipCache = new Map();
const clipDevCache = new Map();
function fmtAgo(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return fmtShortTime(ts);
}
function clipLive() {
  const c = state.clipboard || {};
  return !c.paused && (c.synced || []).some((d) => d.online);
}
function renderClipNav() {
  const c = state.clipboard || {};
  const dot = $('clipNavDot');
  dot.classList.toggle('hidden', !(c.synced || []).length);
  dot.classList.toggle('live', clipLive());
  dot.classList.toggle('paused', !!c.paused);
}
function makeClipRow(c0) {
  let c = c0;
  const ic = el('div', { class: 'file-ic' });
  const title = el('b');
  const sub = el('span', { class: 'sub' });
  const acts = el('div', { class: 'acts' });
  const root = el('div', { class: 'row clip-row' }, ic, el('span', { class: 'meta' }, title, sub), acts);
  const update = (x) => {
    c = x;
    const kindIcon = { text: 'text', image: 'share', file: 'stack', sensitive: 'x' }[c.kind] || 'clip';
    ic.replaceChildren(icon(kindIcon, 18));
    root.classList.toggle('skipped', c.kind === 'sensitive');
    title.textContent = c.kind === 'text' ? (c.text || '').replace(/\s+/g, ' ').trim() || '(empty)'
      : c.kind === 'sensitive' ? 'Password or secret, not synced' : (c.name || 'Clip');
    title.title = c.kind === 'text' ? c.text : '';
    const dir = c.dir === 'in'
      ? el('span', { class: 'dir in' }, icon('down', 10), ` From ${c.device}`)
      : c.dir === 'out' ? el('span', { class: 'dir out' }, icon('up', 10), ` To ${c.device || 'synced devices'}`)
        : el('span', { class: 'dir' }, 'Skipped');
    sub.replaceChildren(dir, ` · ${fmtAgo(c.ts)}${c.kind === 'text' && c.chars ? ` · ${c.chars.toLocaleString()} chars` : ''}`);
    acts.replaceChildren(...(c.kind === 'text'
      ? [actionBtn('copy', 'Copy again', async () => { if (await api.clipboardRecopy(c.id)) toast('Copied: syncing to your devices'); })]
      : []));
  };
  update(c0);
  return { el: root, update };
}
function makeClipDevice(d0) {
  const root = el('button', { class: 'chip' });
  const update = (d) => {
    root.replaceChildren(el('img', { src: avatarSrc(avatarOf(d.name)), alt: '' }), d.name, el('i', { class: `dot ${d.online ? 'on' : ''}` }));
    root.title = d.online ? 'Synced and nearby' : 'Synced, offline right now';
    root.onclick = () => openDevice(d.name);
  };
  update(d0);
  return { el: root, update };
}
function renderClipboard() {
  const c = state.clipboard || { synced: [], history: [], stats: {} };
  const synced = c.synced || [];
  const online = synced.filter((d) => d.online);
  const live = clipLive();
  $('clipHero').classList.toggle('live', live);
  $('clipHero').classList.toggle('paused', !!c.paused);
  $('clipPill').classList.toggle('off', !live);
  $('clipPillTxt').textContent = c.paused ? 'Paused' : live ? 'Live' : synced.length ? 'Waiting for devices' : 'Off';
  $('clipHeroTitle').textContent = live ? `Synced with ${online.map((d) => d.name).join(', ')}` : 'Universal clipboard';
  $('clipHeroSub').textContent = c.paused ? 'Copies stay on this PC until you resume.'
    : !synced.length ? 'Turn on clipboard sync in a device’s chat (top right) to start.'
      : live ? 'Copy anything: it appears on your other devices in a blink. Pass-through works too: phone → PC → tablet.'
        : 'Your synced devices are offline. Sync resumes on its own when they are back.';
  const st = c.stats || {};
  $('clipStats').replaceChildren(
    el('div', {}, el('b', { textContent: String((c.history || []).filter((h) => h.dir !== 'skip').length) }), el('small', { textContent: 'clips' })),
    el('div', {}, el('b', { textContent: st.lastMs != null ? `${st.lastMs} ms` : '–' }), el('small', { textContent: 'last delivery' })),
    el('div', {}, el('b', { textContent: st.lastAt ? fmtAgo(st.lastAt) : '–' }), el('small', { textContent: 'last sync' })));
  $('clipPauseToggle').checked = !!c.paused;
  $('clipImagesToggle').checked = !!c.images;
  $('clipSensitiveToggle').checked = c.skipSensitive !== false;
  $('clipSyncedHint').textContent = synced.length ? `${online.length} of ${synced.length} nearby` : 'None yet';
  reconcile($('clipDevices'), clipDevCache, synced.map((d) => ({ key: d.name, data: d, make: makeClipDevice })));
  const items = (c.history || []).slice().reverse();
  reconcile($('clipList'), clipCache, items.map((h) => ({ key: h.id, data: h, make: makeClipRow })));
  $('clipEmpty').classList.toggle('hidden', items.length > 0);
  $('clipClearBtn').disabled = !items.length;
}
$('clipPauseToggle').addEventListener('change', (e) => { api.clipboardOptions({ clipboardPaused: e.target.checked }); toast(e.target.checked ? 'Clipboard sync paused' : 'Clipboard sync resumed'); });
$('clipImagesToggle').addEventListener('change', (e) => api.clipboardOptions({ clipboardImages: e.target.checked }));
$('clipSensitiveToggle').addEventListener('change', (e) => api.clipboardOptions({ clipboardSkipSensitive: e.target.checked }));
$('clipClearBtn').onclick = () => api.clipboardClear();
// "2s ago" labels stay fresh while the page is open.
setInterval(() => { if (page === 'clipboard') renderClipboard(); }, 5000);

api.onState((s) => { state = s; render(); });
api.onProgress(applyProgress);
if (api.onOpenDevice) api.onOpenDevice((name) => openDevice(name));
(async () => {
  const init = await api.init();
  state = init.state;
  settings = init.settings;
  document.documentElement.classList.toggle('mica', !!init.mica);
  // Windows can turn Mica off later (energy saver, transparency off): then draw our own background.
  if (api.onBackdrop) api.onBackdrop((mica) => document.documentElement.classList.toggle('mica', !!mica));
  accentHex = init.accent || null;
  applyAccent();
  $('versionTxt').textContent = `OnSpot ${init.version}`;
  showPage('home');
  if (!settings.onboarded) openSettings(true);
})();
