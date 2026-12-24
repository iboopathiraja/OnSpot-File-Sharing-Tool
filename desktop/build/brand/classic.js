'use strict';
// The original OnSpot icon (two sweeping arrows around the wordmark on a white tile), redrawn as
// clean vector art in the Fluent style: tapered arrows, subtle 120° gradients, layer shadows.
// Preview:  npx electron build/brand/classic.js   -> build/brand/out/classic/

const fs = require('fs');
const path = require('path');

const f = (n) => Math.round(n * 10) / 10;
const rad = (d) => (d * Math.PI) / 180;

function squircle(x, y, size, n = 5) {
  const a = size / 2, cx = x + a, cy = y + a;
  let d = '';
  for (let i = 0; i < 200; i++) {
    const t = (i / 200) * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
    d += `${i ? 'L' : 'M'}${f(cx + a * Math.sign(c) * Math.abs(c) ** (2 / n))} ${f(cy + a * Math.sign(s) * Math.abs(s) ** (2 / n))}`;
  }
  return `${d}Z`;
}

/**
 * A sweeping arrow along an ellipse, thin at the tail and full at the head.
 * Angles are SVG angles (0 = right, clockwise). Returns body + head paths and end points.
 */
function sweep({ cx = 512, cy = 512, rx, ry, from, to, wTail = 4, wHead = 46, head = 136, headW = 100, turn = -20 }) {
  const P = (t) => [cx + rx * Math.cos(rad(t)), cy + ry * Math.sin(rad(t))];
  const N = (t) => { const x = ry * Math.cos(rad(t)), y = rx * Math.sin(rad(t)), l = Math.hypot(x, y); return [x / l, y / l]; };
  const outer = [], inner = [];
  const steps = 60;
  for (let i = 0; i <= steps; i++) {
    const k = i / steps, t = from + (to - from) * k;
    const w = wTail + (wHead - wTail) * Math.pow(k, 0.7);
    const [x, y] = P(t), [nx, ny] = N(t);
    outer.push([x + nx * w, y + ny * w]);
    inner.push([x - nx * w, y - ny * w]);
  }
  const body = `M${outer.map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}L${inner.reverse().map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}Z`;
  const [ex, ey] = P(to);
  let tx = -rx * Math.sin(rad(to)), ty = ry * Math.cos(rad(to));
  const tl = Math.hypot(tx, ty); tx /= tl; ty /= tl;
  if (to < from) { tx = -tx; ty = -ty; }
  { const c = Math.cos(rad(turn)), sn = Math.sin(rad(turn)); [tx, ty] = [tx * c - ty * sn, tx * sn + ty * c]; }
  const hx = -ty, hy = tx; // head base runs across the turned direction
  const bx = ex - tx * 14, by = ey - ty * 14;
  const tip = [ex + tx * head, ey + ty * head];
  const h = `M${f(tip[0])} ${f(tip[1])}L${f(bx + hx * headW)} ${f(by + hy * headW)}L${f(bx - hx * headW)} ${f(by - hy * headW)}Z`;
  return { body, head: h, tail: P(from), tip };
}

const TILE = squircle(64, 64, 896);
const FONT = `font-family="Segoe UI Variable Display, Segoe UI, sans-serif" font-weight="700"`;

/** Two arrows: the top one sweeps over, the bottom one is the same shape turned half a turn. */
function arrows({ id, colorA, colorB, rx = 300, ry = 236, cy = 448, pivot = 522, shadow = true }) {
  const top = sweep({ cy, rx, ry, from: 196, to: 314 });
  const grad = `<linearGradient id="${id}t" gradientUnits="userSpaceOnUse" x1="${f(top.tail[0])}" y1="${f(top.tail[1])}" x2="${f(top.tip[0])}" y2="${f(top.tip[1])}">
      <stop offset="0" stop-color="${colorA}" stop-opacity=".15"/><stop offset=".4" stop-color="${colorA}"/><stop offset="1" stop-color="${colorB}"/></linearGradient>`;
  const one = `<path d="${top.body}" fill="url(#${id}t)"/><path d="${top.head}" fill="url(#${id}t)" stroke="url(#${id}t)" stroke-width="22" stroke-linejoin="round"/>`;
  return {
    defs: grad,
    body: `<g${shadow ? ` filter="url(#${id}s)"` : ''}>${one}<g transform="rotate(180 512 ${pivot})">${one}</g></g>`,
  };
}

const shadowDefs = (id) => `
  <filter id="${id}s" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="#0B3BA8" flood-opacity=".22"/></filter>
  <filter id="${id}d" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="16" stdDeviation="22" flood-color="#0A1A4A" flood-opacity=".20"/></filter>`;

/** A · Classic — faithful: white tile, two arrows, "OnSpot". */
function classic() {
  const a = arrows({ id: 'a', colorA: '#36C6FF', colorB: '#1D5BFF' });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><defs>
    <linearGradient id="tileW" x1=".25" y1="0" x2=".75" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#ECF2FB"/></linearGradient>
    <linearGradient id="spotTxt" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2FB4FF"/><stop offset="1" stop-color="#1D4FFF"/></linearGradient>
    ${shadowDefs('a')}${a.defs}</defs>
    <g filter="url(#ad)"><path d="${TILE}" fill="url(#tileW)"/></g>
    <path d="${TILE}" fill="none" stroke="#0B1430" stroke-opacity=".06" stroke-width="4"/>
    ${a.body}
    <text x="512" y="594" text-anchor="middle" ${FONT} font-size="200" letter-spacing="-4"><tspan fill="#0F1A36">On</tspan><tspan fill="url(#spotTxt)">Spot</tspan></text>
  </svg>`;
}

/** B · Mark — same arrows, the wordmark replaced by the spot (for small sizes and Android). */
function mark({ tile = true } = {}) {
  const a = arrows({ id: 'b', colorA: '#36C6FF', colorB: '#1D5BFF', rx: 292, ry: 262, cy: 512, pivot: 512 });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><defs>
    <linearGradient id="tileW" x1=".25" y1="0" x2=".75" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#ECF2FB"/></linearGradient>
    <linearGradient id="dot" x1=".25" y1="0" x2=".75" y2="1"><stop offset="0" stop-color="#2FB4FF"/><stop offset="1" stop-color="#1D4FFF"/></linearGradient>
    ${shadowDefs('b')}${a.defs}</defs>
    ${tile ? `<g filter="url(#bd)"><path d="${TILE}" fill="url(#tileW)"/></g><path d="${TILE}" fill="none" stroke="#0B1430" stroke-opacity=".06" stroke-width="4"/>` : ''}
    ${a.body}
    <circle cx="512" cy="512" r="128" fill="none" stroke="#2F7BFF" stroke-opacity=".22" stroke-width="22"/>
    <circle cx="512" cy="512" r="70" fill="url(#dot)" filter="url(#bs)"/>
  </svg>`;
}

/** C · Blue — the classic on a brand-blue tile with white arrows and wordmark. */
function blue() {
  const a = arrows({ id: 'c', colorA: '#FFFFFF', colorB: '#FFFFFF' });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><defs>
    <linearGradient id="tileB" x1=".25" y1="0" x2=".75" y2="1"><stop offset="0" stop-color="#3AA0FF"/><stop offset="1" stop-color="#1446E0"/></linearGradient>
    ${shadowDefs('c')}${a.defs}</defs>
    <g filter="url(#cd)"><path d="${TILE}" fill="url(#tileB)"/></g>
    <path d="${TILE}" fill="none" stroke="#fff" stroke-opacity=".14" stroke-width="4"/>
    ${a.body}
    <text x="512" y="594" text-anchor="middle" ${FONT} font-size="200" letter-spacing="-4" fill="#fff"><tspan fill-opacity=".78">On</tspan><tspan>Spot</tspan></text>
  </svg>`;
}

module.exports = { classic, mark, blue, sweep };

const b64 = (s) => `data:image/svg+xml;base64,${Buffer.from(s).toString('base64')}`;

if (process.versions.electron && process.type === 'browser' && process.argv.some((a) => a.endsWith('classic.js'))) {
  const { app, BrowserWindow } = require('electron');
  const out = path.join(__dirname, 'out', 'classic');
  const legacy = path.join(__dirname, 'legacy', 'icon.png');
  const raster = async (win, s, w, h) => {
    const b = await win.webContents.executeJavaScript(`(async()=>{const i=new Image();i.src=${JSON.stringify(b64(s))};await i.decode();await new Promise(r=>setTimeout(r,300));const c=document.createElement('canvas');c.width=${w};c.height=${h};c.getContext('2d').drawImage(i,0,0,${w},${h});return c.toDataURL('image/png').slice(22)})()`);
    return Buffer.from(b, 'base64');
  };
  app.whenReady().then(async () => {
    try {
      const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
      await win.loadURL('data:text/html,<!doctype html><title>c</title>');
      fs.mkdirSync(out, { recursive: true });
      const items = [
        { key: 'classic', name: 'A · Classic', note: 'Your icon, redrawn', svg: classic() },
        { key: 'mark', name: 'B · Mark', note: 'Same arrows, no text (small sizes, Android)', svg: mark() },
        { key: 'blue', name: 'C · Blue', note: 'The classic on a brand-blue tile', svg: blue() },
      ];
      for (const it of items) {
        fs.writeFileSync(path.join(out, `${it.key}.svg`), it.svg);
        fs.writeFileSync(path.join(out, `${it.key}.png`), await raster(win, it.svg, 512, 512));
      }
      const old = `data:image/png;base64,${fs.readFileSync(legacy).toString('base64')}`;
      const colW = 340, W = colW * 4 + 40, H = 640;
      const col = (i, name, note, href) => {
        const x = 20 + i * colW, cx = x + colW / 2;
        return `<rect x="${x + 15}" y="20" width="310" height="310" rx="22" fill="#F3F3F3"/>
          <image href="${href}" x="${x + 45}" y="50" width="250" height="250"/>
          <text x="${cx}" y="372" text-anchor="middle" font-family="Segoe UI Variable Display, Segoe UI" font-weight="600" font-size="25" fill="#0B1430">${name}</text>
          <text x="${cx}" y="400" text-anchor="middle" font-family="Segoe UI" font-size="15" fill="#6B7390">${note}</text>
          <rect x="${x + 15}" y="424" width="310" height="80" rx="16" fill="#EEF0F4"/>
          <image href="${href}" x="${x + 44}" y="440" width="48" height="48"/><image href="${href}" x="${x + 124}" y="448" width="32" height="32"/>
          <image href="${href}" x="${x + 190}" y="452" width="24" height="24"/><image href="${href}" x="${x + 248}" y="456" width="16" height="16"/>
          <rect x="${x + 15}" y="514" width="310" height="80" rx="16" fill="#1C1C1C"/>
          <image href="${href}" x="${x + 44}" y="530" width="48" height="48"/><image href="${href}" x="${x + 124}" y="538" width="32" height="32"/>
          <image href="${href}" x="${x + 190}" y="542" width="24" height="24"/><image href="${href}" x="${x + 248}" y="546" width="16" height="16"/>`;
      };
      const sheet = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#fff"/>
        ${col(0, 'Original', 'For comparison', old)}${items.map((it, i) => col(i + 1, it.name, it.note, b64(it.svg))).join('')}
        <text x="40" y="626" font-family="Segoe UI" font-size="14" fill="#9AA1B5">Small sizes: in the final icon, 16–32 px use B (the wordmark can't be read that small).</text></svg>`;
      fs.writeFileSync(path.join(out, 'sheet.png'), await raster(win, sheet, W * 2, H * 2));
      console.log('wrote', out);
    } catch (e) { console.error('ERR', e); }
    app.quit();
  });
}
