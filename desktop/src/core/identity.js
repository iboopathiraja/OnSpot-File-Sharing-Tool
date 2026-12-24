'use strict';
// This device's TLS identity: an EC P-256 key and a self-signed certificate, created once and
// kept in the app's data folder. Peers recognise each other by the certificate's SHA-256
// fingerprint (announced in discovery, checked on every connection, remembered when paired).
//
// The certificate is built by hand (a few lines of DER) so no extra library is needed; the
// Android app builds exactly the same structure.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeFileAtomic, readJson } = require('./settings');

// ---- minimal DER encoder --------------------------------------------------------------
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const utcTime = (s) => tlv(0x17, Buffer.from(s, 'ascii')); // YYMMDDHHMMSSZ
const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
const OID_ECDSA_SHA256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]; // 1.2.840.10045.4.3.2
const OID_COMMON_NAME = [0x55, 0x04, 0x03]; // 2.5.4.3

/** DER X.509 v3 certificate, self-signed with `privateKey`, valid 2024-01-01 .. 2049-12-31. */
function selfSignedCertificate(privateKey, publicKey, commonName = 'OnSpot') {
  const name = seq(set(seq(oid(OID_COMMON_NAME), utf8(commonName))));
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f; // positive
  if (serial[0] === 0) serial[0] = 1; // minimal encoding
  const algorithm = seq(oid(OID_ECDSA_SHA256));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version v3
    tlv(0x02, serial),
    algorithm,
    name,
    seq(utcTime('240101000000Z'), utcTime('491231235959Z')),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signature = crypto.sign('sha256', tbs, privateKey); // DER-encoded ECDSA signature
  return seq(tbs, algorithm, tlv(0x03, Buffer.from([0]), signature));
}

/** Lower-case hex SHA-256 of a DER certificate. */
function fingerprintOf(certDer) {
  return crypto.createHash('sha256').update(certDer).digest('hex');
}

const isFingerprint = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

/**
 * The 6-digit code both devices show while pairing. It depends on both certificates, so a
 * device sitting in the middle of the connection would make the two screens disagree.
 */
function pairingCode(fpA, fpB) {
  const [a, b] = [String(fpA).toLowerCase(), String(fpB).toLowerCase()].sort();
  const h = crypto.createHash('sha256').update(a + b, 'utf8').digest();
  return String(h.readUInt32BE(0) % 1000000).padStart(6, '0');
}

function toPem(der, label) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function build(privateKey) {
  const publicKey = crypto.createPublicKey(privateKey);
  const certDer = selfSignedCertificate(privateKey, publicKey);
  return fromParts(privateKey.export({ type: 'pkcs8', format: 'pem' }), certDer);
}

function fromParts(keyPem, certDer) {
  return { key: keyPem, cert: toPem(certDer, 'CERTIFICATE'), certDer, fingerprint: fingerprintOf(certDer) };
}

/** A fresh identity that is not saved anywhere (tests, or if the data folder is unwritable). */
function createIdentity() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return build(privateKey);
}

/** Loads this device's identity from `dir`, creating and saving it on first run. */
function loadOrCreateIdentity(dir) {
  const file = path.join(dir, 'identity.json');
  const saved = readJson(file);
  if (saved && typeof saved.key === 'string' && typeof saved.cert === 'string') {
    try {
      const certDer = Buffer.from(saved.cert, 'base64');
      new crypto.X509Certificate(certDer); // eslint-disable-line no-new -- validates it
      crypto.createPrivateKey(saved.key);
      return fromParts(saved.key, certDer);
    } catch (e) { console.error('identity.json is unusable, creating a new identity', e.message); }
  }
  const id = createIdentity();
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(file, JSON.stringify({ key: id.key, cert: id.certDer.toString('base64') }));
  } catch (e) { console.error('could not save identity', e.message); }
  return id;
}

module.exports = {
  createIdentity, loadOrCreateIdentity, fingerprintOf, pairingCode, isFingerprint, selfSignedCertificate,
};
