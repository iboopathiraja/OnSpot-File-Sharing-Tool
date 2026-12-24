'use strict';
/* global $, el, api, toast, nativeMenu, page */
// "Phone desktop" page: phones seen by adb, wireless pairing, the app grid and OnSpot Desk options.
(() => {
  let hub = null; // {adb, devices, mdns, options}
  let selected = null; // serial whose apps are shown
  let apps = null;
  let appsVersion = 0; // bumps whenever the app list is replaced
  let appsSig = '';
  let mdnsSig = '';
  let appsLoading = false;
  const busy = new Set(); // action keys in progress
  let pollTimer = 0;
  const TOGGLES = [['phClipToggle', 'clipboard'], ['phSoundToggle', 'sound'], ['phNotifyToggle', 'notify'], ['phScreenOffToggle', 'screenOff'], ['phAwakeToggle', 'keepAwake'], ['phDirectToggle', 'direct'], ['phFreeToggle', 'freeform']];

  const errText = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  async function act(key, fn, okMsg) {
    if (busy.has(key)) return;
    busy.add(key);
    render();
    try {
      const r = await fn();
      if (okMsg) toast(okMsg);
      return r;
    } catch (e) {
      toast(errText(e));
      return null;
    } finally {
      busy.delete(key);
      render();
    }
  }

  async function refresh() {
    try { hub = await api.deskHub(); } catch { /* keep the last state */ }
    render();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      if (page === 'phone' && document.visibilityState === 'visible') await refresh();
      schedulePoll();
    }, 3000);
  }

  const online = (d) => d.state === 'device';
  const kindLabel = (d) => (d.emulator ? 'Emulator' : d.wifi ? 'Wi-Fi' : 'USB');
  const kindIcon = (d) => (d.emulator ? '\uE7F4' : d.wifi ? '\uE701' : '\uE88E');

  // "3 min", "1 h 5 min": how long something has been going.
  function span(ms) {
    const m = Math.floor(Math.max(0, ms) / 60000);
    if (m < 1) return '';
    if (m < 60) return `${m} min`;
    return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  }
  const chip = (icon, text, cls = '') => el('span', { class: `ph-chip ${cls}` }, icon ? el('i', { class: 'fi' }, icon) : null, text);
  const sinceText = (node) => {
    const t = Number(node.dataset.since);
    if (!t) return;
    const d = span(Date.now() - t);
    node.textContent = d ? `${node.dataset.prefix || ''}${d}` : (node.dataset.fresh || '');
  };
  // Durations tick without re-rendering the cards.
  setInterval(() => document.querySelectorAll('#phDevices [data-since]').forEach(sinceText), 30000);

  const WINDOW_KIND = {
    desktop: { icon: '\uE7F4', what: 'Desktop window' },
    mirror: { icon: '\uE8EA', what: 'Mirror' },
    app: { icon: '\uE71D', what: 'App window' },
  };

  function sessionRow(d, w) {
    const k = WINDOW_KIND[w.kind] || WINDOW_KIND.app;
    const pic = w.icon ? el('img', { src: w.icon, alt: '', draggable: false }) : el('span', { class: 'ph-sess-ic' }, el('i', { class: 'fi' }, k.icon));
    const when = el('small', {}, k.what);
    const dur = el('small', { class: 'ph-dur' });
    dur.dataset.since = w.openedAt || '';
    dur.dataset.prefix = 'open ';
    dur.dataset.fresh = 'just opened';
    sinceText(dur);
    return el('div', { class: `ph-sess k-${w.kind}` },
      pic,
      el('span', { class: 'ph-sess-text' }, el('b', {}, w.label), el('span', { class: 'ph-sess-meta' }, when, dur)),
      el('button', { class: 'btn sm', title: 'Bring this window to the front', onclick: () => api.deskFocusWindow(w.id) }, 'Show'),
      el('button', { class: 'ph-end', title: `End ${w.label}`, onclick: () => act(`close:${w.id}`, async () => { hub = await api.deskCloseWindow(w.id); }) },
        el('i', { class: 'fi' }, '\uE711')));
  }

  function activePanel(d) {
    const since = el('small', { class: 'ph-dur' });
    since.dataset.since = d.since || '';
    since.dataset.prefix = 'for ';
    since.dataset.fresh = 'just connected';
    sinceText(since);
    const endKey = `end:${d.serial}`;
    const rows = (d.windows || []).map((w) => sessionRow(d, w));
    if (!rows.length) {
      rows.push(el('div', { class: 'ph-sess empty' }, el('span', { class: 'ph-sess-ic' }, el('i', { class: 'fi' }, '\uE916')),
        el('span', { class: 'ph-sess-text' }, el('b', {}, 'Nothing is open'), el('small', {}, 'The connection stays ready for a moment so reopening is instant, then closes on its own.'))));
    }
    return el('div', { class: 'ph-active' },
      el('div', { class: 'ph-active-head' },
        el('span', { class: 'ph-pulse' }),
        el('b', {}, 'Active now'),
        since,
        d.sound ? chip('\uE767', 'Sound plays on this PC', 'accent') : null,
        d.agentSource === 'app' ? chip('\uE8EA', 'Using the OnSpot app') : null,
        el('span', { class: 'ph-spacer' }),
        el('button', { class: 'btn sm ph-endall', disabled: busy.has(endKey), onclick: () => act(endKey, async () => { hub = await api.deskEnd(d.serial); }, 'Ended. The phone is back to normal.') },
          el('i', { class: 'fi' }, '\uE711'), busy.has(endKey) ? 'Ending…' : (d.windows && d.windows.length ? 'End all' : 'End now'))),
      el('div', { class: 'ph-sessions' }, ...rows));
  }

  function deviceCard(d) {
    const name = d.info ? [d.info.manufacturer && d.info.manufacturer[0].toUpperCase() + d.info.manufacturer.slice(1), d.info.model].filter(Boolean).join(' ') : (d.model || d.serial);
    let warn = null;
    if (d.state === 'unauthorized') warn = el('small', { class: 'ph-warn' }, 'Unlock your phone and tap “Allow” on the USB debugging prompt.');
    else if (d.state === 'offline') warn = el('small', { class: 'ph-warn' }, 'Offline. Reconnect the cable or turn Wireless debugging off and on.');
    else if (d.state !== 'device') warn = el('small', { class: 'ph-warn' }, d.state);
    const status = d.connected ? ['Connected', 'on'] : d.starting ? ['Connecting…', 'busy'] : online(d) ? ['Ready', 'ready']
      : d.state === 'unauthorized' ? ['Needs your OK', 'warn'] : ['Offline', 'off'];
    const chips = [
      chip(kindIcon(d), kindLabel(d)),
      d.info ? chip('\uE8EA', `Android ${d.info.release}`) : null,
      d.battery != null ? chip(d.charging ? '\uE945' : '\uE83F', `${d.battery}%${d.charging ? ' charging' : ''}`, d.charging ? 'ok' : d.battery <= 15 ? 'warn' : '') : null,
      d.direct ? chip('\uE701', 'Direct Wi-Fi link', 'accent') : null,
      chip(null, d.serial, 'muted'),
    ];
    const openKey = `open:${d.serial}`;
    const actions = online(d) ? [
      el('button', { class: 'btn primary sm', disabled: busy.has(openKey), onclick: () => act(openKey, () => api.deskOpen(d.serial, { kind: 'desktop' })) },
        el('i', { class: 'fi' }, '\uE7F4'), busy.has(openKey) ? 'Starting…' : 'Open desktop'),
      el('button', { class: `btn sm${selected === d.serial ? ' sel' : ''}`, onclick: () => showApps(d.serial) }, el('i', { class: 'fi' }, '\uE71D'), 'Apps'),
      el('button', { class: 'btn sm', title: 'Show and control the phone’s own screen', onclick: () => act(`mirror:${d.serial}`, () => api.deskOpen(d.serial, { kind: 'mirror' })) }, el('i', { class: 'fi' }, '\uE8EA'), 'Mirror'),
      el('button', { class: 'icon-btn', title: 'More', onclick: (e) => moreMenu(e, d) }, el('i', { class: 'fi' }, '\uE712')),
    ] : [];
    return el('div', { class: `ph-dev${online(d) ? '' : ' off'}${d.connected ? ' live' : ''}` },
      el('div', { class: 'ph-row' },
        el('span', { class: `ph-av ${status[1]}` }, el('i', { class: 'fi' }, '\uE8EA'), el('i', { class: 'fi ph-kind' }, kindIcon(d))),
        el('span', { class: 'ph-dev-text' },
          el('span', { class: 'ph-title' }, el('b', {}, name), el('span', { class: `ph-status ${status[1]}` }, el('i'), status[0])),
          el('span', { class: 'ph-chips' }, ...chips.filter(Boolean)),
          warn),
        el('span', { class: 'ph-dev-actions' }, ...actions)),
      d.connected ? activePanel(d) : null);
  }

  function moreMenu(e, d) {
    const monitors = (hub.monitors || []).length > 1 ? hub.monitors : [];
    const run = {};
    monitors.forEach((m, i) => { run[`mon${i}`] = () => act(`open:${d.serial}`, () => api.deskOpen(d.serial, { kind: 'desktop', monitor: m.id })); });
    nativeMenu(e, [
      { id: 'desktop', label: 'Open desktop' },
      ...monitors.map((m, i) => ({ id: `mon${i}`, label: `Open desktop full screen on ${m.label} (${m.size})${m.primary ? ' · main' : ''}` })),
      { id: 'mirror', label: 'Show the phone’s own screen' },
      { id: 'apps', label: 'Show apps' },
      { type: 'separator' },
      !d.wifi && !d.emulator ? { id: 'wifi', label: 'Use over Wi-Fi (unplug afterwards)' } : null,
      d.wifi ? { id: 'disconnect', label: 'Disconnect' } : null,
    ], {
      desktop: () => act(`open:${d.serial}`, () => api.deskOpen(d.serial, { kind: 'desktop' })),
      ...run,
      mirror: () => act(`mirror:${d.serial}`, () => api.deskOpen(d.serial, { kind: 'mirror' })),
      apps: () => showApps(d.serial),
      wifi: () => act(`wifi:${d.serial}`, async () => { const r = await api.deskWireless(d.serial); hub = r.status; return r; }, 'Connected over Wi-Fi. You can unplug the cable now.'),
      disconnect: () => act(`dc:${d.serial}`, async () => { hub = await api.deskDisconnect(d.serial); }),
    });
  }

  async function showApps(serial, reload = false) {
    selected = serial;
    if (!reload) { apps = null; appsVersion++; }
    appsLoading = true;
    render();
    try {
      apps = await api.deskApps(serial, reload);
      appsVersion++;
    } catch (e) {
      toast(errText(e));
      apps = [];
      appsVersion++;
    } finally {
      appsLoading = false;
      render();
    }
  }

  function appTile(a) {
    const icon = a.icon ? el('img', { src: a.icon, alt: '', draggable: false }) : el('span', { class: 'mono' }, (a.label || '?').slice(0, 1).toUpperCase());
    return el('button', {
      class: 'ph-app', title: `${a.label}\nClick to open in its own window`,
      onclick: () => act(`app:${a.pkg}`, () => api.deskOpen(selected, { kind: 'app', pkg: a.pkg, activity: a.activity })),
      oncontextmenu: async (e) => {
        const pins = await api.deskPinned(selected);
        const isPinned = pins.includes(a.pkg);
        nativeMenu(e, [
          { id: 'open', label: 'Open in its own window' },
          { id: 'pin', label: isPinned ? 'Unpin from the phone desktop taskbar' : 'Pin to the phone desktop taskbar' },
        ], {
          open: () => act(`app:${a.pkg}`, () => api.deskOpen(selected, { kind: 'app', pkg: a.pkg, activity: a.activity })),
          pin: () => api.deskPin(selected, a.pkg, !isPinned).then(() => toast(isPinned ? 'Unpinned' : 'Pinned to the taskbar')),
        });
      },
    }, icon, el('span', {}, a.label));
  }

  function renderApps() {
    const dev = hub && hub.devices.find((d) => d.serial === selected && online(d));
    const show = !!dev;
    $('phAppsHead').classList.toggle('hidden', !show);
    $('phApps').classList.toggle('hidden', !show);
    if (!show) return;
    const q0 = $('phAppSearch').value.trim().toLowerCase();
    const sig = JSON.stringify([selected, appsVersion, appsLoading, q0, (dev.info && dev.info.model) || dev.model]);
    if (sig === appsSig) return; // unchanged: keep the grid (and its icons) as they are
    appsSig = sig;
    $('phAppsTitle').textContent = `Apps on ${(dev.info && dev.info.model) || dev.model || dev.serial}`;
    const box = $('phApps');
    box.textContent = '';
    if (appsLoading && !apps) { box.append(el('div', { class: 'ph-apps-note' }, el('span', { class: 'spinner' }), 'Reading apps and icons from the phone…')); return; }
    const q = $('phAppSearch').value.trim().toLowerCase();
    const list = (apps || []).filter((a) => !q || a.label.toLowerCase().includes(q) || a.pkg.includes(q));
    if (!list.length) { box.append(el('div', { class: 'ph-apps-note' }, q ? `No apps match “${q}”.` : 'No apps.')); return; }
    for (const a of list) box.append(appTile(a));
  }

  function renderMdns() {
    const box = $('phMdns');
    const known = new Set((hub.devices || []).map((d) => d.serial));
    const sig = JSON.stringify([hub.mdns || [], [...known]]);
    if (sig === mdnsSig) return;
    mdnsSig = sig;
    box.textContent = '';
    for (const m of hub.mdns || []) {
      if (m.kind === 'connect' && known.has(m.address)) continue;
      const pairing = m.kind === 'pairing';
      box.append(el('button', {
        class: 'chip plain', title: pairing ? 'Phone is waiting to pair: fill in the address' : 'Paired phone found: connect',
        onclick: () => {
          if (pairing) { $('phPairAddr').value = m.address; $('phPairCode').focus(); } else act(`conn:${m.address}`, async () => { hub = await api.deskConnect(m.address); }, 'Connected');
        },
      }, el('i', { class: 'fi' }, pairing ? '\uE8D7' : '\uE701'), `${pairing ? 'Pair' : 'Connect'} ${m.address}`));
    }
    box.classList.toggle('hidden', !box.childElementCount);
  }

  function setSeg(id, value) {
    document.querySelectorAll(`#${id} button`).forEach((b) => b.classList.toggle('sel', b.dataset.v === String(value)));
  }

  // The page re-renders on every OnSpot state change (often several a second), so nothing here may be
  // rebuilt unless its content changed: a rebuilt card replays its entrance animation and blinks.
  const cards = new Map(); // serial -> { el, sig }
  function renderDevices() {
    const box = $('phDevices');
    const seen = new Set();
    let prev = null;
    for (const d of hub.devices) {
      const sig = JSON.stringify([d, selected === d.serial, [...busy].filter((k) => k.endsWith(`:${d.serial}`) || (d.windows || []).some((w) => k === `close:${w.id}`))]);
      let c = cards.get(d.serial);
      if (!c) {
        c = { el: deviceCard(d), sig };
        cards.set(d.serial, c);
      } else if (c.sig !== sig) {
        const fresh = deviceCard(d);
        c.el.className = fresh.className;
        c.el.replaceChildren(...fresh.childNodes); // same element: no entrance animation again
        c.sig = sig;
      }
      seen.add(d.serial);
      const want = prev ? prev.nextSibling : box.firstChild;
      if (want !== c.el) box.insertBefore(c.el, want); // move only when the order changed
      prev = c.el;
    }
    for (const [k, c] of cards) if (!seen.has(k)) { c.el.remove(); cards.delete(k); }
  }

  function render() {
    if (!hub) return;
    $('phAdbMissing').classList.toggle('hidden', !!hub.adb);
    renderDevices();
    $('phEmpty').classList.toggle('hidden', !hub.adb || hub.devices.length > 0);
    renderMdns();
    renderApps();
    const o = hub.options || {};
    setSeg('phScale', o.scale);
    setSeg('phQuality', o.quality);
    setSeg('phMouse', o.mouse);
    setSeg('phRight', o.rightClick);
    setSeg('phFps', o.fps);
    setSeg('phCodec', o.codec);
    for (const [id, k] of TOGGLES) $(id).checked = !!o[k];
    $('phPairBtn').disabled = busy.has('pair');
    $('phConnBtn').disabled = busy.has('connect');
    $('phoneNavDot').classList.toggle('hidden', !hub.devices.some((d) => d.connected));
  }

  // ---- wiring ------------------------------------------------------------------------------------
  $('phRefresh').onclick = () => refresh();
  $('phPickAdb').onclick = async () => { hub = await api.deskPickAdb(); render(); };
  $('phGetAdb').onclick = () => api.openExternal('https://developer.android.com/tools/releases/platform-tools');
  $('phPairBtn').onclick = () => act('pair', async () => {
    hub = await api.deskPair($('phPairAddr').value, $('phPairCode').value);
    $('phPairCode').value = '';
  }, 'Paired. Now connect with the address at the top of Wireless debugging.');
  $('phConnBtn').onclick = () => act('connect', async () => { hub = await api.deskConnect($('phConnAddr').value); }, 'Connected');
  $('phPairCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('phPairBtn').click(); });
  $('phConnAddr').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('phConnBtn').click(); });
  $('phAppSearch').addEventListener('input', renderApps);
  $('phAppsRefresh').onclick = () => selected && showApps(selected, true);

  const segOption = (id, key, parse = (v) => v) => {
    document.querySelectorAll(`#${id} button`).forEach((b) => {
      b.onclick = async () => { hub = await api.deskSetOptions({ [key]: parse(b.dataset.v) }); render(); };
    });
  };
  segOption('phScale', 'scale', Number);
  segOption('phQuality', 'quality');
  segOption('phMouse', 'mouse');
  segOption('phRight', 'rightClick');
  segOption('phFps', 'fps', Number);
  segOption('phCodec', 'codec');
  for (const [id, k] of TOGGLES) $(id).onchange = async (e) => { hub = await api.deskSetOptions({ [k]: e.target.checked }); render(); };

  api.onDeskHub((s) => { if (s) { hub = s; render(); } });

  let shown = false;
  window.renderPhoneHub = () => {
    if (!shown) { shown = true; refresh(); schedulePoll(); return; }
    render();
  };
})();
