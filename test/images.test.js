// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createImages } from '../src/android/images.js';

const POSTER = 'https://static.tvmaze.com/uploads/images/medium_portrait/1/1.jpg';

function response() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.setHeader = (name, value) => (res.headers[name.toLowerCase()] = value);
  res.end = (body) => (res.body = body ?? null);
  return res;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'torflix-images-'));
}

function imageReply(bytes) {
  return { ok: true, headers: new Map([['content-type', 'image/jpeg']]), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
}

test('a picture is fetched once, kept, and served from disk after', async () => {
  const dir = tempDir();
  let fetches = 0;
  const images = createImages({
    dir,
    userAgent: 'Torflix/test',
    fetchImpl: async (_url, init) => {
      fetches++;
      assert.equal(init.headers['User-Agent'], 'Torflix/test');
      return imageReply(Buffer.from('jpeg bytes'));
    },
  });
  await images.prune();
  // A row of cards asking for the same poster at once: one download.
  const [a, b] = [response(), response()];
  await Promise.all([images.serve(POSTER, a), images.serve(POSTER, b)]);
  assert.equal(fetches, 1);
  assert.equal(a.statusCode, 200);
  assert.equal(String(a.body), 'jpeg bytes');
  assert.equal(String(b.body), 'jpeg bytes');
  const c = response();
  await images.serve(POSTER, c);
  assert.equal(fetches, 1);
  assert.equal(String(c.body), 'jpeg bytes');
  assert.ok(fs.existsSync(path.join(dir, crypto.createHash('sha1').update(POSTER).digest('hex'))));
});

test('only https pictures; a failed or non-image reply is a 404', async () => {
  const dir = tempDir();
  const images = createImages({ dir, userAgent: 'Torflix/test', fetchImpl: async () => ({ ok: true, headers: new Map([['content-type', 'text/html']]), arrayBuffer: async () => new ArrayBuffer(4) }) });
  await images.prune();
  for (const link of ['http://example.com/a.jpg', 'not a url', null]) {
    const res = response();
    await images.serve(link, res);
    assert.equal(res.statusCode, 400, String(link));
  }
  const res = response();
  await images.serve(POSTER, res);
  assert.equal(res.statusCode, 404);
});

test('pictures not shown for two months are deleted at start-up', async () => {
  const dir = tempDir();
  const images = createImages({ dir, userAgent: 'Torflix/test', fetchImpl: async () => null });
  await images.prune();
  const old = path.join(dir, 'old');
  const recent = path.join(dir, 'recent');
  fs.writeFileSync(old, 'x');
  fs.writeFileSync(recent, 'x');
  const day = 24 * 3600 * 1000;
  fs.utimesSync(old, new Date(Date.now() - 61 * day), new Date(Date.now() - 61 * day));
  await images.prune();
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(recent), true);
});
