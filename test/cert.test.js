// SPDX-License-Identifier: MIT OR Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { makeCert, CERT_DAYS } from '../src/main/cert.js';

test('a bridge makes a certificate a browser takes by its hash: version 3, P-256, under two weeks', () => {
  const now = Date.UTC(2027, 0, 1);
  const made = makeCert({ now });
  const x = new crypto.X509Certificate(made.cert);
  assert.equal(x.subject, 'CN=Torflix bridge');
  assert.equal(x.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.equal(x.verify(x.publicKey), true); // signed with its own key
  assert.equal(x.checkPrivateKey(crypto.createPrivateKey(made.key)), true);
  assert.equal(x.fingerprint256.replaceAll(':', '').toLowerCase(), made.hash);
  assert.equal(Date.parse(x.validTo), made.expires);
  assert.ok(Date.parse(x.validTo) - Date.parse(x.validFrom) < 14 * 86_400_000);
  assert.equal(made.expires, now + CERT_DAYS * 86_400_000);
  assert.match(x.subjectAltName, /bridge\.torflix\.invalid/);
  assert.notEqual(makeCert({ now }).hash, made.hash);
});

test('a serial with redundant leading zeroes still produces a readable certificate', (t) => {
  t.mock.method(crypto, 'randomBytes', () => Buffer.from('00000123456789abcdef0123456789ab', 'hex'));
  const cert = new crypto.X509Certificate(makeCert().cert);
  assert.equal(cert.serialNumber, '0123456789ABCDEF0123456789AB');
});
