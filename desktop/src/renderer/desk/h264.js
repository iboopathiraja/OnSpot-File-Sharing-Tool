'use strict';
// H.264 helpers shared by the desk window (browser) and the tests (Node).
(function (root) {
  /** Positions of NAL units in an Annex-B buffer: [{type, start (after start code), end}]. */
  function nalUnits(buf) {
    const out = [];
    let i = 0;
    const n = buf.length;
    const startAt = (j) => (buf[j] === 0 && buf[j + 1] === 0 && (buf[j + 2] === 1 || (buf[j + 2] === 0 && buf[j + 3] === 1)));
    while (i + 3 < n && !startAt(i)) i++;
    while (i + 3 < n) {
      const sc = buf[i + 2] === 1 ? 3 : 4;
      const start = i + sc;
      let j = start;
      while (j + 3 < n && !startAt(j)) j++;
      const end = j + 3 < n ? j : n;
      if (start < end) out.push({ type: buf[start] & 0x1f, start, end });
      i = end;
    }
    return out;
  }

  /** WebCodecs codec string ("avc1.PPCCLL") from the SPS in a config packet, or null. */
  function codecString(buf) {
    const sps = nalUnits(buf).find((u) => u.type === 7);
    if (!sps || sps.end - sps.start < 4) return null;
    const hex = (b) => b.toString(16).padStart(2, '0');
    return `avc1.${hex(buf[sps.start + 1])}${hex(buf[sps.start + 2])}${hex(buf[sps.start + 3])}`;
  }

  /** NAL units of an H.265 Annex-B buffer: type is (byte >> 1) & 0x3f. */
  function hevcUnits(buf) {
    return nalUnits(buf).map((u) => ({ ...u, type: (buf[u.start] >> 1) & 0x3f }));
  }

  /** Bytes with the emulation-prevention 0x03 of 00 00 03 removed. */
  function unescape(bytes) {
    const out = [];
    for (let i = 0; i < bytes.length; i++) {
      if (i >= 2 && bytes[i] === 3 && bytes[i - 1] === 0 && bytes[i - 2] === 0 && out.length >= 2 && out[out.length - 1] === 0 && out[out.length - 2] === 0) continue;
      out.push(bytes[i]);
    }
    return out;
  }

  /** WebCodecs codec string ("hev1.1.6.L93.B0") from the SPS in an H.265 config packet, or null. */
  function hevcCodecString(buf) {
    const sps = hevcUnits(buf).find((u) => u.type === 33);
    if (!sps || sps.end - sps.start < 15) return null;
    const b = unescape(Array.from(buf.subarray ? buf.subarray(sps.start + 2, sps.end) : buf.slice(sps.start + 2, sps.end)));
    if (b.length < 13) return null;
    const space = b[1] >> 6, tier = (b[1] >> 5) & 1, profile = b[1] & 0x1f;
    let compat = ((b[2] << 24) | (b[3] << 16) | (b[4] << 8) | b[5]) >>> 0;
    let rev = 0;
    for (let i = 0; i < 32; i++) { rev = ((rev << 1) | (compat & 1)) >>> 0; compat >>>= 1; }
    const constraints = b.slice(6, 12);
    while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
    return ['hev1', `${['', 'A', 'B', 'C'][space]}${profile}`, rev.toString(16), `${tier ? 'H' : 'L'}${b[12]}`,
      ...constraints.map((c) => c.toString(16).toUpperCase())].join('.');
  }

  /** The codec string for a config packet of either codec. */
  function codecFor(codec, buf) { return codec === 'h265' ? hevcCodecString(buf) : codecString(buf); }

  const api = { nalUnits, codecString, hevcCodecString, codecFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.H264 = api;
}(typeof self !== 'undefined' ? self : this));
