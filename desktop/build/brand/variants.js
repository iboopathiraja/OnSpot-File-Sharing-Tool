'use strict';
// More icons in the style of classic.js (A · Classic / B · Mark / C · Blue): the OnSpot wordmark
// with two sweeping arrows on a rounded tile, in different colour and tile combinations.
// Preview:  npx electron build/brand/variants.js   -> build/brand/out/variants/

const fs = require('fs');
const path = require('path');
const { sweep } = require('./classic');

const f = (n) => Math.round(n * 10) / 10;
function squircle(x, y, size, n = 5) {
  const a = size / 2, cx = x + a, cy = y + a;
  let d = '';
  for (let i = 0; i < 200; i++) {
    const t = (i / 200) * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
    d += `${i ? 'L' : 'M'}${f(cx + a * Math.sign(c) * Math.abs(c) ** (2 / n))} ${f(cy + a * Math.sign(s) * Math.abs(s) ** (2 / n))}`;
  }
  return `${d}Z`;
}
const TILE = squircle(64, 64, 896);
const FONT = 'font-family="Segoe UI Variable Display, Segoe UI, sans-serif" font-weight="700"';

/**
 * One icon.
 * tile: [top, bottom] colours · edge: hairline colour · top/bottom: arrow [tail, head] colours ·
 * on: colour of "On" · spot: [from, to] colours of "Spot" · mark: spot instead of the word.
 */
function icon({ tile, edge = '#0B1430', edgeOpacity = 0.06, top, bottom = top, on, spot, mark = false, glow = false, shadow = '#0B3BA8', font = FONT, fontSize = 200, ls = -4, ty = 594, fontCss = '', thick = 0, noTile = false, monoColor = null, inset = 64, wTail = 4, wHead = 46, headLen = 136, headW = 100, tailOpacity = 0.15, dotR = 70, ringR = 128, ringW = 22, ringOpacity = 0.25, mrx = 292, mry = 262 }) {
  const tilePath = inset === 64 ? TILE : squircle(inset, inset, 1024 - 2 * inset, 4.6);
  if (monoColor) { top = [monoColor, monoColor]; bottom = top; on = monoColor; spot = [monoColor, monoColor]; }
  const rx = mark ? mrx : 300, ry = mark ? mry : 236, cy = mark ? 512 : 448, pivot = mark ? 512 : 522;
  const a = sweep({ cy, rx, ry, from: 196, to: 314, wTail, wHead, head: headLen, headW });
  const grad = (id, [c1, c2]) => `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${f(a.tail[0])}" y1="${f(a.tail[1])}" x2="${f(a.tip[0])}" y2="${f(a.tip[1])}">
    <stop offset="0" stop-color="${c1}" stop-opacity="${monoColor ? 1 : tailOpacity}"/><stop offset=".4" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient>`;
  const arrow = (id) => `<path d="${a.body}" fill="url(#${id})"/><path d="${a.head}" fill="url(#${id})" stroke="url(#${id})" stroke-width="22" stroke-linejoin="round"/>`;
  const center = mark
    ? `${ringW ? `<circle cx="512" cy="512" r="${ringR}" fill="none" stroke="${spot[1]}" stroke-opacity="${ringOpacity}" stroke-width="${ringW}"/>` : ''}<circle cx="512" cy="512" r="${dotR}" fill="url(#spotG)"${monoColor ? '' : ' filter="url(#sh)"'}/>`
    : `<text x="512" y="${ty}" text-anchor="middle" ${font} font-size="${fontSize}" letter-spacing="${ls}"><tspan fill="${on}"${thick ? ` stroke="${on}" stroke-width="${thick}" stroke-linejoin="round"` : ''}>On</tspan><tspan fill="url(#spotG)"${thick ? ` stroke="url(#spotG)" stroke-width="${thick}" stroke-linejoin="round"` : ''}>Spot</tspan></text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><defs>
    <linearGradient id="tileG" x1=".25" y1="0" x2=".75" y2="1"><stop offset="0" stop-color="${tile[0]}"/><stop offset="1" stop-color="${tile[1]}"/></linearGradient>
    <linearGradient id="spotG" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${spot[0]}"/><stop offset="1" stop-color="${spot[1]}"/></linearGradient>
    <radialGradient id="glowG" cx=".5" cy=".42" r=".55"><stop offset="0" stop-color="${top[1]}" stop-opacity=".35"/><stop offset="1" stop-color="${top[1]}" stop-opacity="0"/></radialGradient>
    <filter id="td" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="16" stdDeviation="22" flood-color="#0A1A4A" flood-opacity=".20"/></filter>
    <filter id="sh" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="${shadow}" flood-opacity=".22"/></filter>
    ${fontCss ? `<style>${fontCss}</style>` : ''}${grad('arT', top)}${grad('arB', bottom)}</defs>
    ${noTile ? '' : `<g filter="url(#td)"><path d="${tilePath}" fill="url(#tileG)"/></g>
    ${glow ? `<path d="${tilePath}" fill="url(#glowG)"/>` : ''}
    <path d="${tilePath}" fill="none" stroke="${edge}" stroke-opacity="${edgeOpacity}" stroke-width="4"/>`}
    <g${monoColor ? '' : ' filter="url(#sh)"'}>${arrow('arT')}<g transform="rotate(180 512 ${pivot})">${arrow('arB')}</g></g>
    ${center}</svg>`;
}

const WHITE = ['#FFFFFF', '#ECF2FB'];
const variants = [
  { key: 'ocean', name: '1 · Ocean', note: 'Aqua-to-blue arrows, crisp white',
    o: { tile: WHITE, top: ['#2EE6D6', '#1E7BFF'], on: '#0F1A36', spot: ['#18C9E0', '#1E6BFF'] } },
  { key: 'duo', name: '2 · Duo', note: 'Send in cyan, receive in indigo',
    o: { tile: WHITE, top: ['#3CCBFF', '#1E8BFF'], bottom: ['#8A7BFF', '#4B3BFF'], on: '#0F1A36', spot: ['#2FB4FF', '#5B45FF'] } },
  { key: 'royal', name: '3 · Royal', note: 'Blue-to-violet, deep navy text',
    o: { tile: WHITE, top: ['#4FA8FF', '#6A3CFF'], on: '#141A3C', spot: ['#3D8BFF', '#7B3CFF'] } },
  { key: 'sky', name: '4 · Sky', note: 'Soft sky tile, deep blue',
    o: { tile: ['#EEF7FF', '#D6EAFF'], top: ['#58B8FF', '#0F4FD8'], on: '#0B1E4A', spot: ['#2A8CFF', '#0F45C8'] } },
  { key: 'electric', name: '5 · Electric', note: 'Brand blue tile, cyan arrows',
    o: { tile: ['#2F7BFF', '#1238C8'], edge: '#FFFFFF', edgeOpacity: 0.14, top: ['#8FF0FF', '#FFFFFF'], on: '#FFFFFF', spot: ['#B6F4FF', '#FFFFFF'] } },
  { key: 'twilight', name: '6 · Twilight', note: 'Blue-to-violet tile, all white',
    o: { tile: ['#3A8BFF', '#5B2BE0'], edge: '#FFFFFF', edgeOpacity: 0.14, top: ['#FFFFFF', '#FFFFFF'], on: '#FFFFFF', spot: ['#FFFFFF', '#E4DCFF'] } },
  { key: 'midnight', name: '7 · Midnight', note: 'Navy tile, glowing cyan',
    o: { tile: ['#1B2752', '#0A1130'], edge: '#FFFFFF', edgeOpacity: 0.10, glow: true, top: ['#5BE0FF', '#3D8BFF'], on: '#FFFFFF', spot: ['#6BE6FF', '#3D8BFF'], shadow: '#000000' } },
  { key: 'graphite', name: '8 · Graphite', note: 'Black tile, blue-violet light',
    o: { tile: ['#1E1F26', '#0B0B0F'], edge: '#FFFFFF', edgeOpacity: 0.10, glow: true, top: ['#4FC3FF', '#7A5CFF'], on: '#FFFFFF', spot: ['#4FC3FF', '#8A6BFF'], shadow: '#000000' } },
  { key: 'sunrise', name: '9 · Sunrise', note: 'Blue sends, coral returns',
    o: { tile: WHITE, top: ['#3CCBFF', '#1E6BFF'], bottom: ['#FFB36B', '#FF5A6E'], on: '#0F1A36', spot: ['#2FB4FF', '#1D4FFF'] } },
  { key: 'mint', name: '10 · Mint', note: 'Fresh teal-green on white',
    o: { tile: WHITE, top: ['#5BF0B0', '#0FA896'], on: '#0E2A2A', spot: ['#19C9A4', '#0A8F8A'] } },
];
// matching no-text marks for small sizes
for (const v of variants) v.markSvg = icon({ ...v.o, mark: true });
for (const v of variants) v.svg = icon(v.o);
module.exports = { icon, variants };

const b64 = (s) => `data:image/svg+xml;base64,${Buffer.from(s).toString('base64')}`;

if (process.versions.electron && process.type === 'browser' && process.argv.some((a) => a.endsWith('variants.js'))) {
  const { app, BrowserWindow } = require('electron');
  const out = path.join(__dirname, 'out', 'variants');
  const raster = async (win, s, w, h) => {
    const b = await win.webContents.executeJavaScript(`(async()=>{const i=new Image();i.src=${JSON.stringify(b64(s))};await i.decode();await new Promise(r=>setTimeout(r,300));const c=document.createElement('canvas');c.width=${w};c.height=${h};c.getContext('2d').drawImage(i,0,0,${w},${h});return c.toDataURL('image/png').slice(22)})()`);
    return Buffer.from(b, 'base64');
  };
  app.whenReady().then(async () => {
    try {
      const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
      await win.loadURL('data:text/html,<!doctype html><title>v</title>');
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      for (const v of variants) {
        fs.writeFileSync(path.join(out, `${v.key}.svg`), v.svg);
        fs.writeFileSync(path.join(out, `${v.key}-mark.svg`), v.markSvg);
        fs.writeFileSync(path.join(out, `${v.key}.png`), await raster(win, v.svg, 512, 512));
      }
      const colW = 300, rowH = 420, W = colW * 5 + 40, H = rowH * 2 + 30;
      const cells = variants.map((v, i) => {
        const x = 20 + (i % 5) * colW, y = 20 + Math.floor(i / 5) * rowH, cx = x + colW / 2;
        return `<rect x="${x + 10}" y="${y}" width="${colW - 20}" height="280" rx="20" fill="#F3F3F3"/>
          <image href="${b64(v.svg)}" x="${x + 30}" y="${y + 20}" width="240" height="240"/>
          <text x="${cx}" y="${y + 316}" text-anchor="middle" font-family="Segoe UI Variable Display, Segoe UI" font-weight="600" font-size="23" fill="#0B1430">${v.name}</text>
          <text x="${cx}" y="${y + 342}" text-anchor="middle" font-family="Segoe UI" font-size="14" fill="#6B7390">${v.note}</text>
          <rect x="${x + 10}" y="${y + 356}" width="${colW - 20}" height="50" rx="12" fill="#EEF0F4"/>
          <image href="${b64(v.markSvg)}" x="${x + 40}" y="${y + 363}" width="36" height="36"/>
          <image href="${b64(v.markSvg)}" x="${x + 104}" y="${y + 369}" width="24" height="24"/>
          <image href="${b64(v.markSvg)}" x="${x + 156}" y="${y + 373}" width="16" height="16"/>
          <text x="${x + 196}" y="${y + 386}" font-family="Segoe UI" font-size="12" fill="#9AA1B5">small sizes</text>`;
      }).join('');
      const sheet = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#fff"/>${cells}</svg>`;
      fs.writeFileSync(path.join(out, 'sheet.png'), await raster(win, sheet, W * 2, H * 2));
      console.log('wrote', out);
    } catch (e) { console.error('ERR', e); }
    app.quit();
  });
}
