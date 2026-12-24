'use strict';
// Phone notifications for OnSpot Desk. The agent sends the useful lines of the phone's notification
// list (`dumpsys notification`); this turns them into records and picks out the new ones.

const QUIET_FLAGS = ['ONGOING_EVENT', 'FOREGROUND_SERVICE', 'GROUP_SUMMARY', 'NO_CLEAR'];
const QUIET_BITS = 0x2 | 0x40 | 0x200 | 0x20; // ONGOING, FOREGROUND_SERVICE, GROUP_SUMMARY, NO_CLEAR

const value = (line, name) => {
  const m = line.match(new RegExp(`^android\\.${name}=\\w+ \\((.*)\\)$`));
  return m ? m[1] : null;
};

/** -> [{key, pkg, title, text, when, quiet}] */
function parseNotifications(dump) {
  const out = [];
  let cur = null;
  for (const raw of String(dump || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('NotificationRecord(')) {
      const pkg = (line.match(/\bpkg=(\S+)/) || [])[1];
      const key = (line.match(/\bkey=(.*?): Notification\(/) || [])[1];
      cur = { key: key || `${pkg}:${out.length}`, pkg: pkg || '', title: '', text: '', when: 0, quiet: false };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('flags=')) {
      const f = line.slice(6);
      cur.quiet = /^\d+$/.test(f) ? (Number(f) & QUIET_BITS) !== 0 : QUIET_FLAGS.some((q) => f.split('|').includes(q));
    } else if (line.startsWith('when=')) {
      cur.when = Number((line.match(/^when=(\d+)/) || [])[1]) || 0;
    } else {
      const t = value(line, 'title') || value(line, 'conversationTitle');
      if (t !== null && !cur.title) cur.title = t;
      const big = value(line, 'bigText');
      const txt = value(line, 'text');
      if (big !== null && big.length > cur.text.length) cur.text = big;
      else if (txt !== null && !cur.text) cur.text = txt;
    }
  }
  return out;
}

/**
 * Remembers what was already shown. The first call only learns what is on the phone already;
 * later calls return notifications that are new or were updated with new text.
 */
class NotificationTracker {
  constructor() { this.seen = null; }
  update(dump) {
    const list = parseNotifications(dump).filter((n) => !n.quiet && (n.title || n.text));
    const sig = (n) => `${n.when}|${n.title}|${n.text}`;
    const fresh = [];
    const next = new Map();
    for (const n of list) {
      next.set(n.key, sig(n));
      if (this.seen && this.seen.get(n.key) !== sig(n)) fresh.push(n);
    }
    this.seen = next;
    return fresh;
  }
}

module.exports = { parseNotifications, NotificationTracker };
