'use strict';
// Renders the final OnSpot icon (design 1: the classic arrows with the wordmark in Segoe UI Black
// Italic) to every file the PC app, the installer and the Android app need.
// Run with:  npm run build:brand   (electron build/brand/render.js)
//
// Writes:
//   build/icon.ico, build/icon.png, src/renderer/app-icon.png      (Windows app, window, tray)
//   build/installerSidebar.bmp, build/installerHeader.bmp          (NSIS installer pages)
//   build/brand/out/final/...                                      (SVG masters, Android set)
//
// Large sizes use the full icon (A); 16–32 px and the notification glyph use the mark (B: the
// same arrows around the spot), because the word can't be read that small.
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const { icon } = require('./variants');
const { options: TASKBAR } = require('./taskbar');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(__dirname, 'out', 'final');

const PALETTE = { tile: ['#FFFFFF', '#ECF2FB'], top: ['#36C6FF', '#1D5BFF'], on: '#070D22', spot: ['#1C8CFF', '#0B34C8'] };
const FONT = { family: 'Segoe UI Black', weight: 900, style: 'italic', spacing: -0.03, thick: 4, width: 690 };

let win;
const b64 = (s) => `data:image/svg+xml;base64,${Buffer.from(s).toString('base64')}`;

async function raster(svg, w, h = w) {
  const out = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image(); img.src = ${JSON.stringify(b64(svg))}; await img.decode();
    await new Promise((r) => setTimeout(r, 200));
    const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h};
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, ${w}, ${h});
    return c.toDataURL('image/png').slice(22);
  })()`);
  return Buffer.from(out, 'base64');
}

async function decode(png) {
  const r = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image(); img.src = 'data:image/png;base64,${png.toString('base64')}'; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let s = ''; for (let i = 0; i < d.length; i += 32768) s += String.fromCharCode.apply(null, d.subarray(i, i + 32768));
    return { width: c.width, height: c.height, b64: btoa(s) };
  })()`);
  return { width: r.width, height: r.height, rgba: Buffer.from(r.b64, 'base64') };
}

/** Size the wordmark so "OnSpot" is FONT.width wide and centred between the arrows. */
async function wordmarkMetrics() {
  const m = await win.webContents.executeJavaScript(`(() => {
    const c = document.createElement('canvas').getContext('2d');
    c.font = '${FONT.style} ${FONT.weight} 200px "${FONT.family}"';
    const t = c.measureText('OnSpot'); return { w: t.width, cap: t.actualBoundingBoxAscent };
  })()`);
  const size = (200 * (FONT.width - 2 * FONT.thick)) / (m.w + 6 * FONT.spacing * 200);
  return {
    font: `font-family="${FONT.family}" font-weight="${FONT.weight}" font-style="${FONT.style}"`,
    fontSize: Math.round(size),
    ls: Math.round(FONT.spacing * size * 10) / 10,
    ty: Math.round(516 + (m.cap * size) / 400),
    thick: FONT.thick,
  };
}

function ico(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const e = 6 + i * 16;
    header.writeUInt8(size >= 256 ? 0 : size, e); header.writeUInt8(size >= 256 ? 0 : size, e + 1);
    header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(png.length, e + 8); header.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.png)]);
}

function bmp({ width, height, rgba }, bg = [255, 255, 255]) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const buf = Buffer.alloc(54 + row * height);
  buf.write('BM', 0); buf.writeUInt32LE(buf.length, 2); buf.writeUInt32LE(54, 10); buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18); buf.writeInt32LE(height, 22); buf.writeUInt16LE(1, 26); buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(row * height, 34); buf.writeInt32LE(3780, 38); buf.writeInt32LE(3780, 42);
  for (let y = 0; y < height; y++) {
    const dst = 54 + (height - 1 - y) * row;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4, a = rgba[s + 3] / 255;
      buf[dst + x * 3] = Math.round(rgba[s + 2] * a + bg[2] * (1 - a));
      buf[dst + x * 3 + 1] = Math.round(rgba[s + 1] * a + bg[1] * (1 - a));
      buf[dst + x * 3 + 2] = Math.round(rgba[s] * a + bg[0] * (1 - a));
    }
  }
  return buf;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  console.log(`  ${path.relative(ROOT, file)}  (${data.length.toLocaleString()} bytes)`);
}

// ── Installer artwork (light theme) ─────────────────────────────────────────────────────
// Drawn at the exact pixel size of the installer at 125 % display scale (the common laptop
// setting), so Windows shows it 1:1 and crisp. The pages lay themselves out around it
// (see build/installer.nsh).
const HERO_W = 581, HERO_H = 200;
const FONT_WM = 'font-family="Segoe UI Black" font-weight="900" font-style="italic"';

/** Wide banner across the top of the welcome / finish pages. done = finish (check badge). */
function hero(markHref, done = false, w = HERO_W, h = HERO_H) {
  const icon = 108, gap = 22, textW = 214, x0 = Math.round((w - (icon + gap + textW)) / 2), cy = 96;
  const rings = [70, 112, 160, 214, 274].map((r, i) => `<circle cx="${x0 + icon / 2}" cy="${cy}" r="${r}" fill="none" stroke="#2F7BFF" stroke-opacity="${(0.13 - i * 0.022).toFixed(3)}" stroke-width="1.4"/>`).join('');
  const badge = done ? `<g transform="translate(${x0 + icon - 20} ${cy + icon / 2 - 30})"><circle r="19" fill="#18B26B" stroke="#FFFFFF" stroke-width="4"/><path d="M-8 0.5L-2.5 6L8.5 -5.5" fill="none" stroke="#FFFFFF" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/></g>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F3F8FF"/><stop offset="1" stop-color="#E8F1FF"/></linearGradient>
    <filter id="blur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="34"/></filter>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset=".62" stop-color="#FFFFFF" stop-opacity="0"/><stop offset="1" stop-color="#FFFFFF"/></linearGradient>
    <linearGradient id="spot" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1C8CFF"/><stop offset="1" stop-color="#0B34C8"/></linearGradient>
    <linearGradient id="hfade" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#FFFFFF"/><stop offset=".05" stop-color="#FFFFFF" stop-opacity="0"/><stop offset=".95" stop-color="#FFFFFF" stop-opacity="0"/><stop offset="1" stop-color="#FFFFFF"/></linearGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#bg)"/>
  <g filter="url(#blur)" opacity=".75">
    <circle cx="60" cy="30" r="120" fill="#BFE4FF"/><circle cx="${w - 40}" cy="${h - 30}" r="140" fill="#DCD4FF"/><circle cx="${w * 0.62}" cy="-20" r="110" fill="#CBEFFF"/>
  </g>
  ${rings}
  <rect width="${w}" height="${h}" fill="url(#fade)"/>
  <rect width="${w}" height="${h}" fill="url(#hfade)"/>
  <image href="${markHref}" x="${x0}" y="${cy - icon / 2}" width="${icon}" height="${icon}"/>${badge}
  <text x="${x0 + icon + gap}" y="${cy + 6}" ${FONT_WM} font-size="54" letter-spacing="-1.5"><tspan fill="#070D22">On</tspan><tspan fill="url(#spot)">Spot</tspan></text>
  <text x="${x0 + icon + gap + 3}" y="${cy + 34}" font-family="Segoe UI" font-size="14" fill="#5B6788">${done ? 'Installed and ready to go' : 'Your phone and PC, one tap apart'}</text>
</svg>`;
}

/** Uninstaller sidebar (MUI's 109 x 193 du panel, 192 x 384 px at 125 %). */
function sideLight(markHref, w = 192, h = 384) {
  const s = 96;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>
    <linearGradient id="bg" x1="0" y1="0" x2=".4" y2="1"><stop offset="0" stop-color="#F3F8FF"/><stop offset="1" stop-color="#E3EDFF"/></linearGradient>
    <filter id="blur"><feGaussianBlur stdDeviation="28"/></filter></defs>
    <rect width="${w}" height="${h}" fill="url(#bg)"/>
    <g filter="url(#blur)" opacity=".7"><circle cx="20" cy="40" r="90" fill="#BFE4FF"/><circle cx="${w}" cy="${h - 40}" r="100" fill="#DCD4FF"/></g>
    <image href="${markHref}" x="${(w - s) / 2}" y="${h * 0.4 - s / 2}" width="${s}" height="${s}"/>
    <text x="${w / 2}" y="${h * 0.4 + s / 2 + 40}" text-anchor="middle" ${FONT_WM} font-size="30"><tspan fill="#070D22">On</tspan><tspan fill="#1257E6">Spot</tspan></text></svg>`;
}

/** Inner-page header image (MUI: 150 x 57 px at 96 dpi -> 188 x 71 at 125 %), on white. */
function header(markHref, w = 188, h = 71) {
  const s = 52;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">
    <rect width="${w}" height="${h}" fill="#FFFFFF"/>
    <image href="${markHref}" x="${w - s - 12}" y="${(h - s) / 2}" width="${s}" height="${s}"/></svg>`;
}

async function main() {
  const wm = await wordmarkMetrics();
  const full = icon({ ...PALETTE, ...wm });
  const mark = icon({ ...PALETTE, mark: true });
  // the app icon: bold Mark on a solid OnSpot-blue tile, so it stands out in the taskbar
  const appMark = icon(TASKBAR.blue.o);
  const appMarkSmall = icon({ ...TASKBAR.blue.o, ringW: 0 }); // 16–24 px: no faint ring

  write(path.join(OUT, 'svg', 'icon.svg'), full);
  write(path.join(OUT, 'svg', 'icon-mark.svg'), mark);

  // Windows
  const images = [];
  for (const size of [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]) images.push({ size, png: await raster(size <= 24 ? appMarkSmall : appMark, size) });
  write(path.join(ROOT, 'build', 'icon.ico'), ico(images));
  const png512 = await raster(full, 512);
  const mark512 = await raster(appMark, 512);
  write(path.join(ROOT, 'build', 'icon.png'), mark512);
  write(path.join(ROOT, 'src', 'renderer', 'app-icon.png'), await raster(appMark, 64));
  write(path.join(OUT, 'windows', 'icon-1024.png'), await raster(appMark, 1024));
  write(path.join(OUT, 'svg', 'app-icon.svg'), appMark);
  write(path.join(OUT, 'windows', 'icon-with-name-1024.png'), await raster(full, 1024));

  // Installer (light)
  const markHref = `data:image/png;base64,${mark512.toString('base64')}`;
  const white = [255, 255, 255];
  const put = async (name, svg, w, h, file) => {
    const png = await raster(svg, w, h);
    write(path.join(OUT, 'installer', `${name}.png`), png);
    write(path.join(ROOT, 'build', file), bmp(await decode(png), white));
  };
  await put('welcome', hero(markHref), HERO_W, HERO_H, 'installerSidebar.bmp');
  // banners for each display scale (100–200 %), so the installer can show one 1:1, never stretched
  for (const scale of [100, 125, 150, 175, 200]) {
    const bw = Math.round((HERO_W * scale) / 125), bh = Math.round((HERO_H * scale) / 125);
    for (const [name, done] of [['welcome', false], ['finish', true]]) {
      const png = await raster(hero(markHref, done), bw, bh);
      write(path.join(ROOT, 'build', 'banners', `${name}-${scale}.bmp`), bmp(await decode(png), white));
    }
  }
  await put('uninstall', sideLight(markHref), 192, 384, 'uninstallerSidebar.bmp');
  await put('header', header(markHref), 188, 71, 'installerHeader.bmp');

  // Android (drop the res folder into app/src/main/res)
  const res = path.join(OUT, 'android', 'res');
  const dens = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
  const inSafeZone = (svg) => svg.replace('<svg ', '<svg ').replace(/(<\/defs>)/, '$1<g transform="translate(512 512) scale(.62) translate(-512 -512)">').replace(/<\/svg>$/, '</g></svg>');
  // Same icon as the PC app: the bold mark (arrows around the spot) on the OnSpot-blue tile.
  const blue = TASKBAR.blue.o;
  const fg = inSafeZone(icon({ ...blue, noTile: true }));
  const mono = inSafeZone(icon({ ...blue, noTile: true, monoColor: '#000000' }));
  const bgLayer = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><defs><linearGradient id="t" x1=".25" y1="0" x2=".75" y2="1"><stop offset="0" stop-color="${blue.tile[0]}"/><stop offset="1" stop-color="${blue.tile[1]}"/></linearGradient></defs><rect width="1024" height="1024" fill="url(#t)"/></svg>`;
  const noEdgeR = (svg) => svg.replace(/<path d="[^"]*" fill="none" stroke="#[0-9A-Fa-f]{6}"[^>]*\/>/, '');
  const legacy = appMark;
  const round = noEdgeR(appMark).replace(/<path d="M[^"]*Z" fill="url\(#tileG\)"\/>/, '<circle cx="512" cy="512" r="452" fill="url(#tileG)"/>');
  for (const [d, k] of Object.entries(dens)) {
    const dir = path.join(res, `mipmap-${d}`);
    write(path.join(dir, 'ic_launcher.png'), await raster(legacy, Math.round(48 * k)));
    write(path.join(dir, 'ic_launcher_round.png'), await raster(round, Math.round(48 * k)));
    write(path.join(dir, 'ic_launcher_foreground.png'), await raster(fg, Math.round(108 * k)));
    write(path.join(dir, 'ic_launcher_background.png'), await raster(bgLayer, Math.round(108 * k)));
    write(path.join(dir, 'ic_launcher_monochrome.png'), await raster(mono, Math.round(108 * k)));
    write(path.join(res, `drawable-${d}`, 'ic_stat_onspot.png'), await raster(icon({ ...PALETTE, mark: true, noTile: true, monoColor: '#FFFFFF' }), Math.round(24 * k)));
  }
  const adaptive = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@mipmap/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />
</adaptive-icon>
`;
  write(path.join(res, 'mipmap-anydpi-v26', 'ic_launcher.xml'), adaptive);
  write(path.join(res, 'mipmap-anydpi-v26', 'ic_launcher_round.xml'), adaptive);
  const store = noEdgeR(appMark).replace(/<g filter="url\(#td\)"><path d="[^"]*"/, '<g><path d="M0 0H1024V1024H0Z"');
  write(path.join(OUT, 'android', 'playstore-512.png'), await raster(store, 512));
  // The logo the app's own intro animation shows (res/drawable/app_icon.png).
  write(path.join(res, 'drawable', 'app_icon.png'), await raster(appMark, 1024));
  // The intro builds the icon from its parts: the blue tile and the two arrows, as separate layers on
  // the same 1024 canvas so they line up exactly (the spot and its ring are drawn by the app itself).
  const noCenter = { ...blue, ringW: 0, dotR: 0 };
  const introTile = icon(noCenter).replace(/<g filter="url\(#sh\)"><path[\s\S]*?<\/g><\/g>/, '');
  const introArrows = icon({ ...noCenter, noTile: true });
  write(path.join(res, 'drawable-nodpi', 'intro_tile.png'), await raster(introTile, 576));
  write(path.join(res, 'drawable-nodpi', 'intro_arrows.png'), await raster(introArrows, 576));
}

app.whenReady().then(async () => {
  win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,<!doctype html><title>render</title>');
  try { await main(); console.log('done'); } catch (e) { console.error(e); process.exitCode = 1; }
  app.quit();
});
