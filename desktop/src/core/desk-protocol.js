'use strict';
// OnSpot Desk Protocol (ODP/1): the PC side of the link to the phone agent (agent/src/...).
// Every link starts with: 32-byte session token, u8 link type (0 control, 1 media), media: u16 handle.
// Frames: u8 kind, u32 BE length, payload.
//   control link: kind 1 JSON (both ways), kind 2 input (to the phone)
//   video link:   kind 10 config, 11 key frame, 12 frame (payload: u64 pts µs + H.264/H.265 Annex-B),
//                 kind 13 format (JSON {w,h,dpi,display,codec,mirror,bitrate})
//   audio link:   kind 23 format (JSON {codec:'opus'|'pcm',rate,channels}), 20 config, 21 Opus, 22 PCM s16le
//                 (packets: u64 pts µs + data)

const KIND = Object.freeze({
  JSON: 1, INPUT: 2, CONFIG: 10, KEY: 11, DELTA: 12, FORMAT: 13,
  AUDIO_CONFIG: 20, AUDIO_OPUS: 21, AUDIO_PCM: 22, AUDIO_FORMAT: 23,
});
const LINK = Object.freeze({ CONTROL: 0, MEDIA: 1, AUDIO: 2 });
const INPUT = Object.freeze({ TOUCH: 1, HOVER: 2, SCROLL: 3, KEY: 4, TEXT: 5 });
const TOUCH = Object.freeze({ DOWN: 0, UP: 1, MOVE: 2, CANCEL: 3 });
const TOOL = Object.freeze({ FINGER: 0, MOUSE: 1, PEN: 2 });
const MAX_FRAME = 16 << 20;

function frame(kind, payload) {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

const jsonFrame = (obj) => frame(KIND.JSON, Buffer.from(JSON.stringify(obj), 'utf8'));

function handshake(token, link, handle = 0) {
  if (!Buffer.isBuffer(token) || token.length !== 32) throw new Error('token must be 32 bytes');
  const tail = Buffer.alloc(link === LINK.MEDIA ? 3 : 1);
  tail[0] = link;
  if (link === LINK.MEDIA) tail.writeUInt16BE(handle, 1);
  return Buffer.concat([token, tail]);
}

/** Push parser: feed socket chunks, get whole frames. Throws on an oversized frame. */
class FrameParser {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.chunks = [];
    this.size = 0;
  }
  push(chunk) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    for (;;) {
      if (this.size < 5) return;
      const head = this._peek(5);
      const len = head.readUInt32BE(1);
      if (len > MAX_FRAME) throw new Error('frame too large');
      if (this.size < 5 + len) return;
      const all = this._take(5 + len);
      this.onFrame(all[0], all.subarray(5));
    }
  }
  _peek(n) {
    if (this.chunks[0].length >= n) return this.chunks[0];
    const b = Buffer.concat(this.chunks);
    this.chunks = [b];
    return b;
  }
  _take(n) {
    const b = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const out = b.subarray(0, n);
    const rest = b.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    return out;
  }
}

/** Splits a video frame payload into its timestamp (µs, Number) and data. */
function videoPayload(payload) {
  return { pts: Number(payload.readBigUInt64BE(0)), data: payload.subarray(8) };
}

// ---- input messages ----------------------------------------------------------------------------
const clampU16 = (v) => Math.max(0, Math.min(65535, Math.round(v)));
const norm = (v) => clampU16(v * 65535); // 0..1 -> 0..65535

function inputHead(type, handle, extra) {
  const b = Buffer.alloc(3 + extra);
  b[0] = type;
  b.writeUInt16BE(handle, 1);
  return b;
}

/** x, y: 0..1 across the display. pressure 0..1. */
function touch(handle, { action, pointer = 0, tool = TOOL.FINGER, x, y, pressure = 1, buttons = 0, actionButton = 0 }) {
  const b = inputHead(INPUT.TOUCH, handle, 11);
  b[3] = action; b[4] = pointer & 0xff; b[5] = tool;
  b.writeUInt16BE(norm(x), 6); b.writeUInt16BE(norm(y), 8);
  b.writeUInt16BE(norm(pressure), 10);
  b[12] = buttons & 0xff; b[13] = actionButton & 0xff;
  return b;
}

function hover(handle, x, y) {
  const b = inputHead(INPUT.HOVER, handle, 4);
  b.writeUInt16BE(norm(x), 3); b.writeUInt16BE(norm(y), 5);
  return b;
}

/** h, v: wheel notches (positive v = scroll up, Android's convention). */
function scroll(handle, x, y, h, v) {
  const s16 = (n) => Math.max(-32768, Math.min(32767, Math.round(n * 256)));
  const b = inputHead(INPUT.SCROLL, handle, 8);
  b.writeUInt16BE(norm(x), 3); b.writeUInt16BE(norm(y), 5);
  b.writeInt16BE(s16(h), 7); b.writeInt16BE(s16(v), 9);
  return b;
}

function key(handle, down, keycode, meta = 0, repeat = 0) {
  const b = inputHead(INPUT.KEY, handle, 9);
  b[3] = down ? 0 : 1;
  b.writeUInt16BE(keycode, 4);
  b.writeUInt32BE(meta >>> 0, 6);
  b.writeUInt16BE(Math.min(repeat, 65535), 10);
  return b;
}

function text(handle, str) {
  let utf8 = Buffer.from(String(str), 'utf8');
  if (utf8.length > 4000) utf8 = utf8.subarray(0, 4000);
  const b = inputHead(INPUT.TEXT, handle, 2);
  b.writeUInt16BE(utf8.length, 3);
  return Buffer.concat([b, utf8]);
}

// ---- keyboard: KeyboardEvent.code -> Android KeyEvent keycode ----------------------------------
const KEYCODES = (() => {
  const m = {
    Enter: 66, NumpadEnter: 66, Backspace: 67, Delete: 112, Tab: 61, Escape: 111, Space: 62,
    ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Home: 122, End: 123, PageUp: 92, PageDown: 93, Insert: 124,
    Minus: 69, Equal: 70, BracketLeft: 71, BracketRight: 72, Backslash: 73, Semicolon: 74, Quote: 75,
    Comma: 55, Period: 56, Slash: 76, Backquote: 68, IntlBackslash: 73,
    NumpadAdd: 157, NumpadSubtract: 156, NumpadMultiply: 155, NumpadDivide: 154, NumpadDecimal: 158,
    AudioVolumeUp: 24, AudioVolumeDown: 25, AudioVolumeMute: 164, MediaPlayPause: 85, MediaTrackNext: 87,
    MediaTrackPrevious: 88, MediaStop: 86, ContextMenu: 82, PrintScreen: 120, BrowserBack: 4, BrowserSearch: 84,
  };
  for (let i = 0; i < 26; i++) m[`Key${String.fromCharCode(65 + i)}`] = 29 + i;
  for (let i = 0; i < 10; i++) { m[`Digit${i}`] = 7 + i; m[`Numpad${i}`] = 144 + i; }
  for (let i = 1; i <= 12; i++) m[`F${i}`] = 130 + i;
  return Object.freeze(m);
})();
const MODIFIER_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn']);

const META = Object.freeze({ SHIFT: 0x41, ALT: 0x12, CTRL: 0x3000, META: 0x30000 });
function metaState({ shift, alt, ctrl, meta }) {
  return (shift ? META.SHIFT : 0) | (alt ? META.ALT : 0) | (ctrl ? META.CTRL : 0) | (meta ? META.META : 0);
}

/** One printable character (including emoji made of a surrogate pair). */
const isPrintable = (k) => typeof k === 'string' && k.length > 0 && [...k].length === 1 && k.codePointAt(0) >= 0x20 && k !== '\u007f';

/**
 * Input messages for one keyboard event from the desk window.
 * e: {type:'down'|'up', code, key, repeat, shift, ctrl, alt, meta, altGraph}
 * Plain typing goes as text (works with any keyboard layout, AltGr and dead keys); shortcuts and
 * special keys go as keycodes with modifiers.
 */
function keyboard(handle, e) {
  if (!e || typeof e.code !== 'string' || MODIFIER_CODES.has(e.code)) return [];
  const typing = isPrintable(e.key) && (e.altGraph || (!e.ctrl && !e.alt && !e.meta));
  if (typing) return e.type === 'down' ? [text(handle, e.key)] : [];
  const code = KEYCODES[e.code];
  if (!code) return [];
  return [key(handle, e.type === 'down', code, metaState(e), e.repeat ? 1 : 0)];
}

const ANDROID_KEY = Object.freeze({ HOME: 3, BACK: 4, APP_SWITCH: 187, POWER: 26, VOLUME_UP: 24, VOLUME_DOWN: 25, MENU: 82, PASTE: 279 });

module.exports = {
  KIND, LINK, INPUT, TOUCH, TOOL, META, KEYCODES, ANDROID_KEY, MAX_FRAME,
  frame, jsonFrame, handshake, FrameParser, videoPayload,
  touch, hover, scroll, key, text, keyboard, metaState, isPrintable,
};
