'use strict';
// OnSpot wordmark drawn from geometric strokes (not a font), so letters can play:
// the "po" can become an infinity sign, the "o" can be the spot or a pin, the S and t can carry
// arrows, the O can be the sync arrows. Ten icon variants are built from it.
// Preview:  npx electron build/brand/wordmark.js   -> build/brand/out/wordmark/

const fs = require('fs');
const path = require('path');

const f = (n) => Math.round(n * 10) / 10;
const rad = (d) => (d * Math.PI) / 180;

// ── Lettering grid (centre-lines; stroke W with round caps) ─────────────────────────────
const W = 44;
const XT = 472, XB = 578, XC = 525, R = 53; // x-height letters: top, bottom, centre, bowl radius
const CT = 412, CR = 83, CC = 495; // capitals: top, radius, centre
const DESC = 694; // descender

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

/** Filled arrowhead with rounded corners at (x, y) pointing along (dx, dy). */
function head(x, y, dx, dy, len, half, fill) {
  const l = Math.hypot(dx, dy); dx /= l; dy /= l;
  const nx = -dy, ny = dx;
  const bx = x - dx * 6, by = y - dy * 6;
  return `<path d="M${f(x + dx * len)} ${f(y + dy * len)}L${f(bx + nx * half)} ${f(by + ny * half)}L${f(bx - nx * half)} ${f(by - ny * half)}Z" fill="${fill}" stroke="${fill}" stroke-width="14" stroke-linejoin="round"/>`;
}
const stroke = (d, c, extra = '') => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${W}" stroke-linecap="${/butt/.test(extra) ? 'butt' : 'round'}" stroke-linejoin="round"/>`;
const circ = (cx, cy, r, c, extra = '') => `<circle cx="${f(cx)}" cy="${f(cy)}" r="${r}" fill="none" stroke="${c}" stroke-width="${W}" ${extra}/>`;

// Letters: { w: outer width, draw(x0, colour, opts) }
const L = {
  O: {
    w: 2 * CR + W,
    draw: (x, c, o) => {
      const cx = x + CR + W / 2;
      if (o.arrowO) {
        // the O is the sync arrows: two arcs chasing each other
        const arc = (a0, a1) => `M${f(cx + CR * Math.cos(rad(a0)))} ${f(CC + CR * Math.sin(rad(a0)))}A${CR} ${CR} 0 0 1 ${f(cx + CR * Math.cos(rad(a1)))} ${f(CC + CR * Math.sin(rad(a1)))}`;
        const tip = (a) => head(cx + CR * Math.cos(rad(a)), CC + CR * Math.sin(rad(a)), -Math.sin(rad(a)), Math.cos(rad(a)), 46, 40, c);
        return stroke(arc(190, 322), c, 'stroke-linecap="butt"') + tip(322) + stroke(arc(10, 142), c, 'stroke-linecap="butt"') + tip(142);
      }
      return circ(cx, CC, CR, c);
    },
  },
  n: { w: 2 * R + W, draw: (x, c) => { const s = x + W / 2; return stroke(`M${s} ${XT}V${XB}M${s} ${XC}A${R} ${R} 0 0 1 ${s + 2 * R} ${XC}V${XB}`, c); } },
  S: {
    w: 116 + W,
    draw: (x, c, o) => {
      const rx = 58, ry = (XB - CT) / 4, cx = x + W / 2 + rx, c1 = CT + ry, c2 = CT + 3 * ry;
      const a0 = o.arrowS ? 4 : -28, a1 = o.arrowS ? 184 : 152;
      const p0 = [cx + rx * Math.cos(rad(a0)), c1 + ry * Math.sin(rad(a0))];
      const p1 = [cx + rx * Math.cos(rad(a1)), c2 + ry * Math.sin(rad(a1))];
      let out = stroke(`M${f(p0[0])} ${f(p0[1])}A${rx} ${ry} 0 1 0 ${cx} ${f(c1 + ry)}A${rx} ${ry} 0 1 1 ${f(p1[0])} ${f(p1[1])}`, c, o.arrowS ? 'stroke-linecap="butt"' : '');
      if (o.arrowS) {
        // two-way S: the top end points down-right, the bottom end up-left
        out += head(p0[0], p0[1], -rx * Math.sin(rad(a0)) * 0 + 0.2, 1, 40, 36, c);
        out += head(p1[0], p1[1], -0.2, -1, 40, 36, c);
      }
      return out;
    },
  },
  p: { w: 2 * R + W, draw: (x, c) => { const s = x + W / 2; return stroke(`M${s} ${XT}V${DESC}`, c) + circ(s + R, XC, R, c); } },
  o: {
    w: 2 * R + W,
    draw: (x, c, o) => {
      const cx = x + W / 2 + R;
      if (o.spotO) {
        return `<circle cx="${cx}" cy="${XC}" r="${R + 6}" fill="none" stroke="${c}" stroke-opacity=".35" stroke-width="20"/><circle cx="${cx}" cy="${XC}" r="${R - 12}" fill="${c}"/>`;
      }
      if (o.pinO) {
        const pr = 52, pcy = XC - 16, tipY = XC + 112, d = tipY - pcy, a = Math.acos(pr / d) * 180 / Math.PI;
        const P = (ang) => `${f(cx + pr * Math.cos(rad(ang)))} ${f(pcy + pr * Math.sin(rad(ang)))}`;
        return stroke(`M${P(90 + a)}A${pr} ${pr} 0 1 1 ${P(90 - a)}L${cx} ${tipY}Z`, c) + `<circle cx="${cx}" cy="${pcy}" r="17" fill="${c}"/>`;
      }
      return circ(cx, XC, R, c) + (o.dotO ? `<circle cx="${cx}" cy="${XC}" r="15" fill="${c}"/>` : '');
    },
  },
  t: {
    w: 120,
    draw: (x, c, o) => {
      const s = x + W / 2 + 22;
      let out = stroke(`M${s} 418V540A38 38 0 0 0 ${s + 38} ${XB}H${s + 54}`, c);
      if (o.arrowT) out += stroke(`M${x + W / 2} ${XT}H${s + 70}`, c, 'stroke-linecap="butt"') + head(s + 70, XT, 1, 0, 44, 38, c);
      else out += stroke(`M${x + W / 2} ${XT}H${s + 52}`, c);
      return out;
    },
  },
};

/**
 * The wordmark as an SVG group, centred on (512, cy) at the given width.
 * opts: infinity (po linked), spotO, pinO, dotO, arrowO, arrowS, arrowT; colours on / spot / bg.
 */
function wordmark(opts = {}) {
  const G = 22, GW = 28;
  const on = opts.on || '#0F1A36';
  const spot = opts.spot || 'url(#wmSpot)';
  const parts = [];
  let x = 0;
  const place = (ch, gap) => { parts.push({ ch, x }); x += L[ch].w + gap; };
  place('O', G); place('n', GW); place('S', G); place('p', opts.infinity ? 0 : G);
  if (opts.infinity) x -= L.p.w - 2 * R - 24; // bowl centres 2R+24 apart, joined by a crossing: "po" reads as ∞
  place('o', G); place('t', 0);
  const total = x;
  const scale = (opts.width || 760) / total;
  const cy = opts.cy || 520;
  const tx = 512 - (total * scale) / 2, ty = cy - CC * scale;
  const pX = parts.find((p) => p.ch === 'p').x, oX = parts.find((p) => p.ch === 'o').x;
  let svg = '';
  const inf = opts.infinity && !opts.spotO && !opts.pinO;
  for (const { ch, x: px } of parts) {
    const c = ch === 'O' || ch === 'n' ? on : spot;
    if (inf && ch === 'p') { svg += stroke(`M${px + W / 2} ${XT}V${DESC}`, c); continue; }
    if (inf && ch === 'o') {
      // ∞: two loops joined by crossing straight lines (internal tangents); one line passes over the other
      const lc = pX + W / 2 + R, rc = px + W / 2 + R, m = (lc + rc) / 2, a = Math.acos(R / ((rc - lc) / 2)) * 180 / Math.PI;
      const Pl = (t) => `${f(lc + R * Math.cos(rad(t)))} ${f(XC + R * Math.sin(rad(t)))}`;
      const Pr = (t) => `${f(rc + R * Math.cos(rad(t)))} ${f(XC + R * Math.sin(rad(t)))}`;
      svg += stroke(`M${Pl(-a)}A${R} ${R} 0 1 0 ${Pl(a)}L${Pr(180 + a)}A${R} ${R} 0 1 1 ${Pr(180 - a)}`, c);
      // the second crossing line, over the first, with a thin knock-out each side
      const x0 = rc - R * Math.cos(rad(a)), y0 = XC + R * Math.sin(rad(a)), x1 = lc + R * Math.cos(rad(a)), y1 = XC - R * Math.sin(rad(a));
      const k = 0.22, sx = x0 + (x1 - x0) * k, sy = y0 + (y1 - y0) * k, ex = x1 - (x1 - x0) * k, ey = y1 - (y1 - y0) * k;
      svg += `<path d="M${f(sx)} ${f(sy)}L${f(ex)} ${f(ey)}" stroke="${opts.bg || '#F5F8FD'}" stroke-width="${W + 20}" stroke-linecap="butt"/>`;
      svg += stroke(`M${f(x0)} ${f(y0)}L${f(x1)} ${f(y1)}`, c);
      if (opts.dotO) svg += `<circle cx="${f(rc)}" cy="${XC}" r="16" fill="${c}"/>`;
      continue;
    }
    svg += L[ch].draw(px, c, opts);
  }
  void pX; void oX;
  const grad = `<linearGradient id="wmSpot" gradientUnits="userSpaceOnUse" x1="${parts[2].x}" y1="${CT}" x2="${total}" y2="${DESC}">
    <stop offset="0" stop-color="${opts.spotA || '#2FB4FF'}"/><stop offset="1" stop-color="${opts.spotB || '#1D4FFF'}"/></linearGradient>`;
  return { defs: grad, body: `<g transform="translate(${f(tx)} ${f(ty)}) scale(${f(scale * 1000) / 1000})">${svg}</g>` };
}

// ── Arrows around the word (same construction as classic.js) ───────────────────────────
function sweep({ cx = 512, cy = 512, rx, ry, from, to, wTail = 4, wHead = 46, headLen = 136, headW = 100, turn = -20 }) {
  const P = (t) => [cx + rx * Math.cos(rad(t)), cy + ry * Math.sin(rad(t))];
  const N = (t) => { const x = ry * Math.cos(rad(t)), y = rx * Math.sin(rad(t)), l = Math.hypot(x, y); return [x / l, y / l]; };
  const outer = [], inner = [];
  for (let i = 0; i <= 60; i++) {
    const k = i / 60, t = from + (to - from) * k, w = wTail + (wHead - wTail) * Math.pow(k, 0.7);
    const [x, y] = P(t), [nx, ny] = N(t);
    outer.push([x + nx * w, y + ny * w]); inner.push([x - nx * w, y - ny * w]);
  }
  const body = `M${outer.map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}L${inner.reverse().map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}Z`;
  const [ex, ey] = P(to);
  let tx = -rx * Math.sin(rad(to)), ty = ry * Math.cos(rad(to));
  const tl = Math.hypot(tx, ty); tx /= tl; ty /= tl;
  { const c = Math.cos(rad(turn)), s = Math.sin(rad(turn)); [tx, ty] = [tx * c - ty * s, tx * s + ty * c]; }
  const hx = -ty, hy = tx, bx = ex - tx * 14, by = ey - ty * 14;
  const tip = [ex + tx * headLen, ey + ty * headLen];
  return { body, head: `M${f(tip[0])} ${f(tip[1])}L${f(bx + hx * headW)} ${f(by + hy * headW)}L${f(bx - hx * headW)} ${f(by - hy * headW)}Z`, tail: P(from), tip };
}
function arrows({ id = 'ar', a = '#36C6FF', b = '#1D5BFF', rx = 300, ry = 236, cy = 448, pivot = 522, from = 196, to = 314, scale = 1 } = {}) {
  const top = sweep({ cy, rx, ry, from, to });
  const g = `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${f(top.tail[0])}" y1="${f(top.tail[1])}" x2="${f(top.tip[0])}" y2="${f(top.tip[1])}">
    <stop offset="0" stop-color="${a}" stop-opacity=".15"/><stop offset=".4" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
  const one = `<path d="${top.body}" fill="url(#${id})"/><path d="${top.head}" fill="url(#${id})" stroke="url(#${id})" stroke-width="22" stroke-linejoin="round"/>`;
  const t = scale === 1 ? '' : ` transform="translate(512 ${pivot}) scale(${scale}) translate(-512 -${pivot})"`;
  return { defs: g, body: `<g filter="url(#sh)"${t}>${one}<g transform="rotate(180 512 ${pivot})">${one}</g></g>` };
}
/** One long arrow sweeping under the word, left to right. */
function swoosh({ a = '#36C6FF', b = '#1D5BFF' } = {}) {
  const s = sweep({ cy: 330, rx: 330, ry: 430, from: 124, to: 62, wHead: 36, headLen: 104, headW: 76, turn: 0 });
  const g = `<linearGradient id="sw" gradientUnits="userSpaceOnUse" x1="${f(s.tail[0])}" y1="0" x2="${f(s.tip[0])}" y2="0"><stop offset="0" stop-color="${a}" stop-opacity=".15"/><stop offset=".45" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
  return { defs: g, body: `<g filter="url(#sh)"><path d="${s.body}" fill="url(#sw)"/><path d="${s.head}" fill="url(#sw)" stroke="url(#sw)" stroke-width="18" stroke-linejoin="round"/></g>` };
}

// ── Tiles ────────────────────────────────────────────────────────────────────────────────
const TILES = {
  white: { a: '#FFFFFF', b: '#ECF2FB', edge: '#0B1430', eo: 0.06, bg: '#F5F8FD' },
  blue: { a: '#3AA0FF', b: '#1446E0', edge: '#FFFFFF', eo: 0.14, bg: '#2775F2' },
  navy: { a: '#1B2752', b: '#0B1230', edge: '#FFFFFF', eo: 0.10, bg: '#141D42' },
};
function icon(tileKey, parts) {
  const t = TILES[tileKey];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><defs>
    <linearGradient id="tile" x1=".25" y1="0" x2=".75" y2="1"><stop offset="0" stop-color="${t.a}"/><stop offset="1" stop-color="${t.b}"/></linearGradient>
    <filter id="td" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="16" stdDeviation="22" flood-color="#0A1A4A" flood-opacity=".20"/></filter>
    <filter id="sh" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="#0B3BA8" flood-opacity=".20"/></filter>
    ${parts.map((p) => p.defs || '').join('')}</defs>
    <g filter="url(#td)"><path d="${TILE}" fill="url(#tile)"/></g>
    <path d="${TILE}" fill="none" stroke="${t.edge}" stroke-opacity="${t.eo}" stroke-width="4"/>
    ${parts.map((p) => p.body).join('')}</svg>`;
}

const variants = [
  { key: 'infinity', name: '1 · Infinity', note: 'The "po" links into ∞, arrows around', svg: icon('white', [arrows(), wordmark({ infinity: true })]) },
  { key: 'spot-o', name: '2 · Spot', note: 'The "o" is the spot itself', svg: icon('white', [arrows(), wordmark({ spotO: true })]) },
  { key: 'pin-o', name: '3 · Pin', note: 'The "o" is a location pin', svg: icon('white', [arrows(), wordmark({ pinO: true })]) },
  { key: 'sync-o', name: '4 · Sync O', note: 'The "O" is the two arrows; "po" is ∞', svg: icon('white', [wordmark({ arrowO: true, infinity: true, width: 790, cy: 540 })]) },
  { key: 'minimal', name: '5 · Minimal ∞', note: 'Just the wordmark, "po" as ∞', svg: icon('white', [wordmark({ infinity: true, width: 800, cy: 530 })]) },
  { key: 'send-t', name: '6 · Swoosh', note: 'One arrow carries the word; "po" is ∞', svg: icon('white', [wordmark({ infinity: true, width: 760, cy: 420 }), swoosh()]) },
  { key: 'infinity-dot', name: '7 · Infinity Spot', note: '∞ with the spot inside the o', svg: icon('white', [arrows(), wordmark({ infinity: true, dotO: true })]) },
  { key: 'sync-spot', name: '8 · Sync Spot', note: 'Sync O and a spot o', svg: icon('white', [wordmark({ arrowO: true, spotO: true, width: 790, cy: 540 })]) },
  { key: 'blue', name: '9 · Blue Infinity', note: 'Infinity on the brand blue', svg: icon('blue', [arrows({ id: 'arW', a: '#FFFFFF', b: '#FFFFFF' }), wordmark({ infinity: true, on: '#FFFFFF', spot: '#FFFFFF', bg: TILES.blue.bg })]) },
  { key: 'midnight', name: '10 · Midnight', note: 'Infinity on navy, glowing cyan', svg: icon('navy', [arrows({ id: 'arC', a: '#5BE0FF', b: '#3D8BFF' }), wordmark({ infinity: true, on: '#FFFFFF', spotA: '#6BE6FF', spotB: '#3D8BFF', bg: TILES.navy.bg })]) },
];
module.exports = { wordmark, variants };

const b64 = (s) => `data:image/svg+xml;base64,${Buffer.from(s).toString('base64')}`;

if (process.versions.electron && process.type === 'browser') {
  const { app, BrowserWindow } = require('electron');
  const out = path.join(__dirname, 'out', 'wordmark');
  const raster = async (win, s, w, h) => {
    const b = await win.webContents.executeJavaScript(`(async()=>{const i=new Image();i.src=${JSON.stringify(b64(s))};await i.decode();await new Promise(r=>setTimeout(r,300));const c=document.createElement('canvas');c.width=${w};c.height=${h};c.getContext('2d').drawImage(i,0,0,${w},${h});return c.toDataURL('image/png').slice(22)})()`);
    return Buffer.from(b, 'base64');
  };
  app.whenReady().then(async () => {
    try {
      const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
      await win.loadURL('data:text/html,<!doctype html><title>w</title>');
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      for (const v of variants) {
        fs.writeFileSync(path.join(out, `${v.key}.svg`), v.svg);
        fs.writeFileSync(path.join(out, `${v.key}.png`), await raster(win, v.svg, 512, 512));
      }
      const colW = 300, rowH = 380, W = colW * 5 + 40, H = rowH * 2 + 40;
      const cells = variants.map((v, i) => {
        const x = 20 + (i % 5) * colW, y = 20 + Math.floor(i / 5) * rowH, cx = x + colW / 2;
        return `<rect x="${x + 10}" y="${y}" width="${colW - 20}" height="280" rx="20" fill="#F3F3F3"/>
          <image href="${b64(v.svg)}" x="${x + 30}" y="${y + 20}" width="240" height="240"/>
          <text x="${cx}" y="${y + 318}" text-anchor="middle" font-family="Segoe UI Variable Display, Segoe UI" font-weight="600" font-size="23" fill="#0B1430">${v.name}</text>
          <text x="${cx}" y="${y + 344}" text-anchor="middle" font-family="Segoe UI" font-size="14" fill="#6B7390">${v.note.replace(/&/g, '&amp;')}</text>`;
      }).join('');
      const sheet = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#fff"/>${cells}</svg>`;
      fs.writeFileSync(path.join(out, 'sheet.png'), await raster(win, sheet, W * 2, H * 2));
      console.log('wrote', out);
    } catch (e) { console.error('ERR', e); }
    app.quit();
  });
}
