// SPDX-License-Identifier: MIT OR Apache-2.0
//
// A certificate a bridge makes for itself, for its QUIC listener (quic.js). A browser connects
// to a WebTransport server that no authority vouches for only when it is told the SHA-256 of
// the certificate beforehand (`serverCertificateHashes`), and only if the certificate is X.509
// version 3, uses an ECDSA P-256 key and is valid for less than two weeks. So: a new key and a
// new certificate every few days, and the hash is what a bridge publishes.
//
// Written out in DER by hand: Node signs and exports keys but does not make certificates.

import crypto from 'node:crypto';

/** Shorter than the two weeks a browser allows, with room for clocks that are off. */
export const CERT_DAYS = 10;

const len = (n) => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  return Buffer.concat([Buffer.from([tag, ...len(body.length)]), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const oid = (...bytes) => tlv(0x06, bytes);
const utcTime = (ms) => tlv(0x17, Buffer.from(`${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
/** A positive INTEGER: a leading zero where the first bit is set. */
function integer(bytes) {
  // DER rejects redundant leading zeroes. The serial must also be non-zero.
  const first = bytes.findIndex((byte) => byte !== 0);
  const value = first < 0 ? Buffer.from([1]) : bytes.subarray(first);
  return tlv(0x02, value[0] & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

const ECDSA_SHA256 = seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
const NAME = seq(tlv(0x31, seq(oid(0x55, 0x04, 0x03), tlv(0x0c, Buffer.from('Torflix bridge')))));
/** subjectAltName: a name no one resolves. The hash is what identifies the bridge. */
const EXTENSIONS = tlv(0xa3, seq(seq(oid(0x55, 0x1d, 0x11), tlv(0x04, seq(tlv(0x82, Buffer.from('bridge.torflix.invalid')))))));

/**
 * @param {object} [opts]
 * @param {number} [opts.now]
 * @param {number} [opts.days]
 * @returns {{ cert: string, key: string, hash: string, expires: number }} the certificate and
 *   its private key in PEM, the SHA-256 of the certificate (hex), and when it stops being valid
 */
export function makeCert({ now = Date.now(), days = CERT_DAYS } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  // An hour back: a browser whose clock is a little behind still takes it.
  const from = now - 3600_000;
  const expires = now + days * 86_400_000;
  const tbs = seq(
    tlv(0xa0, tlv(0x02, [2])),
    integer(crypto.randomBytes(16)),
    ECDSA_SHA256,
    NAME,
    seq(utcTime(from), utcTime(expires)),
    NAME,
    publicKey.export({ type: 'spki', format: 'der' }),
    EXTENSIONS,
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), signature));
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { cert: pem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }), hash: crypto.createHash('sha256').update(der).digest('hex'), expires };
}
