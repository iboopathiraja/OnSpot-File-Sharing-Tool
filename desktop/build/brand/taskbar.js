'use strict';
// Bold, high-contrast versions of the Mark for the taskbar, previewed at real sizes.
// Preview:  npx electron build/brand/taskbar.js   -> build/brand/out/taskbar/
const fs = require('fs');
const path = require('path');
const { icon } = require('./variants');

const BOLD = { mark: true, inset: 28, wTail: 20, wHead: 74, headLen: 168, headW: 134, tailOpacity: 0.6, dotR: 96, ringR: 158, ringW: 30, mrx: 300, mry: 270 };
const options = {
  blue: { name: 'A · Blue tile', o: { ...BOLD, tile: ['#3A93FF', '#1240D8'], edge: '#FFFFFF', edgeOpacity: 0.12, top: ['#FFFFFF', '#FFFFFF'], spot: ['#FFFFFF', '#FFFFFF'], ringOpacity: 0.35, shadow: '#061B66' } },
  navy: { name: 'B · Midnight tile', o: { ...BOLD, tile: ['#1E2C5E', '#0A1130'], edge: '#FFFFFF', edgeOpacity: 0.12, top: ['#6BE6FF', '#3D8BFF'], spot: ['#7FEAFF', '#3D8BFF'], ringOpacity: 0.35, shadow: '#000000' } },
  white: { name: 'C · White tile, bold', o: { ...BOLD, tile: ['#FFFFFF', '#E9F0FB'], edge: '#0B1430', edgeOpacity: 0.16, top: ['#2E9BFF', '#0B3FD6'], spot: ['#1C8CFF', '#0B34C8'], ringOpacity: 0.28 } },
};
module.exports = { BOLD, options };

const b64 = (s) => `data:image/svg+xml;base64,${Buffer.from(s).toString('base64')}`;
if (process.versions.electron && process.type === 'browser' && process.argv.some((a) => a.endsWith('taskbar.js'))) {
  const { app, BrowserWindow } = require('electron');
  const out = path.join(__dirname, 'out', 'taskbar');
  app.whenReady().then(async () => {
    try {
      const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
      await win.loadURL('data:text/html,<!doctype html><title>t</title>');
      const raster = async (svg, w, h = w) => Buffer.from(await win.webContents.executeJavaScript(`(async()=>{const i=new Image();i.src=${JSON.stringify(b64(svg))};await i.decode();await new Promise(r=>setTimeout(r,200));const c=document.createElement('canvas');c.width=${w};c.height=${h};c.getContext('2d').drawImage(i,0,0,${w},${h});return c.toDataURL('image/png').slice(22)})()`), 'base64');
      fs.mkdirSync(out, { recursive: true });
      const old = icon({ tile: ['#FFFFFF', '#ECF2FB'], top: ['#36C6FF', '#1D5BFF'], on: '#070D22', spot: ['#1C8CFF', '#0B34C8'], mark: true });
      const list = [['Current', old], ...Object.values(options).map((v) => [v.name, icon(v.o)])];
      // render each icon natively at taskbar sizes, then lay them out on light and dark taskbars
      const rows = [];
      for (const [name, svg] of list) {
        const px = {};
        for (const s of [24, 32, 48]) px[s] = `data:image/png;base64,${(await raster(svg, s)).toString('base64')}`;
        fs.writeFileSync(path.join(out, `${name.replace(/\W+/g, '-').toLowerCase()}.png`), await raster(svg, 256));
        rows.push({ name, px, big: b64(svg) });
      }
      const W = 1100, rowH = 120, H = rows.length * rowH + 20;
      const neighbours = ['#1E88E5', '#F4B400', '#E44D26', '#34A853', '#7B61FF'];
      const strip = (x, y, bg, px, size) => {
        let g = `<rect x="${x}" y="${y}" width="330" height="56" rx="10" fill="${bg}"/>`;
        neighbours.forEach((c, i) => { g += `<rect x="${x + 16 + i * 52}" y="${y + 28 - size / 2}" width="${size}" height="${size}" rx="${size * 0.22}" fill="${c}"/>`; });
        g += `<image href="${px}" x="${x + 16 + 5 * 52}" y="${y + 28 - size / 2}" width="${size}" height="${size}"/>`;
        return g;
      };
      const body = rows.map((r, i) => {
        const y = 10 + i * rowH;
        return `<text x="20" y="${y + 40}" font-family="Segoe UI" font-weight="600" font-size="18" fill="#0B1430">${r.name}</text>
          <image href="${r.big}" x="200" y="${y}" width="100" height="100"/>
          ${strip(330, y + 4, '#EEF2F8', r.px[24], 24)}${strip(700, y + 4, '#1F1F1F', r.px[24], 24)}
          ${strip(330, y + 62, '#EEF2F8', r.px[32], 32).replace('height="56"', 'height="56"')}${strip(700, y + 62, '#1F1F1F', r.px[32], 32)}`;
      }).join('');
      const sheet = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#fff"/>${body}</svg>`;
      fs.writeFileSync(path.join(out, 'sheet.png'), await raster(sheet, W, H));
      console.log('wrote', out);
    } catch (e) { console.error('ERR', e); }
    app.quit();
  });
}
