// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DesktopUpdates, desktopRelease } from '../src/main/desktop-updates.js';

import { UpdateNotice } from '../src/renderer/views/updates.js';
import { Element } from './helpers/renderer-dom.js';

const content = Buffer.from('synthetic installer');
const name = 'Torflix-Setup-0.32.0.exe';
const url = 'https://github.com/gary23w/torflix/releases/download/v0.32.0/' + name;
const asset = { name, browser_download_url: url, size: content.length, digest: 'sha256:' + createHash('sha256').update(content).digest('hex') };
const release = { tag_name: 'v0.32.0', body: 'Changes in this release', assets: [asset] };

test('update offers target a newer stable release and the matching verified package', () => {
  const select = (r, current = '0.31.1', arch = 'x64') => desktopRelease(r, current, 'win32', arch);
  assert.equal(select(release).asset.name, name);
  assert.equal(select(release).notes, release.body);
  assert.equal(select(release, '0.32.0').isCurrent, true);
  assert.equal(select(release, '0.32.0').asset, null);
  assert.equal(select(release, '1.0.0'), null);
  assert.equal(select({ ...release, prerelease: true }), null);
  assert.equal(select(release, '0.30.0', 'arm64').asset, null);
  assert.equal(select({ ...release, assets: [{ ...asset, browser_download_url: 'https://example.invalid/update' }] }).asset, null);
});

test('installation verifies the contents before opening the package and cleans up a failed download', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'torflix-update-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  let bytes = Buffer.alloc(content.length);
  let opened = 0;
  const updates = new DesktopUpdates({ current: '0.31.1', temp, platform: 'win32', arch: 'x64',
    fetcher: async (endpoint) => endpoint === url ? new Response(bytes) : Response.json(release),
    open: async (file) => { assert.deepEqual(await readFile(file), content); opened++; return ''; } });
  const available = await updates.check();
  await assert.rejects(updates.install('1.2.3'), /Check for updates/);
  await assert.rejects(updates.install(available.version), /verification failed/);
  bytes = Buffer.alloc(content.length + 1);
  await assert.rejects(updates.install(available.version), /exceeds the size/);
  bytes = content.subarray(1);
  await assert.rejects(updates.install(available.version), /verification failed/);
  assert.deepEqual(await readdir(temp), []);
  assert.equal(opened, 0);
  bytes = content;
  await Promise.all([updates.install(available.version), updates.install(available.version)]);
  assert.equal(opened, 1);
});

test('cancelling a desktop transfer removes its partial installer and permits a verified retry', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'torflix-update-cancel-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const started = Promise.withResolvers();
  let openCount = 0;
  let retry = false;
  const updates = new DesktopUpdates({ current: '0.31.1', temp, platform: 'win32', arch: 'x64',
    fetcher: async (endpoint) => {
      if (endpoint !== url) return Response.json(release);
      if (retry) return new Response(content);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(content.subarray(0, 3)); started.resolve(); } }));
    },
    open: async () => { openCount++; return ''; } });
  const available = await updates.check();
  const first = updates.install(available.version);
  await started.promise;
  assert.equal(updates.cancel('different-version'), false);
  assert.equal(updates.cancel(available.version), true);
  await assert.rejects(first, /Download cancelled/);
  assert.equal(openCount, 0);
  assert.deepEqual(await readdir(temp), []);
  retry = true;
  await updates.install(available.version);
  assert.equal(updates.cancel(), false);
  assert.equal(openCount, 1);
});

test('the update screen distinguishes release notes from markup and requires an install click', async (t) => {
  const body = new Element('body');
  t.mock.method(document, 'createElement', (tag) => {
    const el = new Element(tag);
    if (tag === 'dialog') {
      el.showModal = () => { el.open = true; };
      el.close = () => { el.open = false; el.events.close(); };
    }
    return el;
  });
  const originalBody = document.body;
  document.body = body;
  t.after(() => { document.body = originalBody; });
  let installed = null;
  const notes = 'Fixed subtitles\n<img src=example>';
  const notice = new UpdateNotice({ checkForUpdates: async () => ({ version: '2.1.0', current: '2.0.0', notes, canInstall: true }),
    installUpdate: async (version) => { installed = version; return 'Installer open'; } });
  await notice.check(true);
  assert.equal(notice.dialog.querySelector('.release-notes').firstChild.textContent, notes);
  assert.equal(notice.dialog.querySelectorAll('img').length, 0);
  assert.equal(installed, null);
  await notice.dialog.querySelectorAll('button')[0].events.click();
  assert.equal(installed, '2.1.0');
  notice.dialog.close();
  assert.equal(notice.dialog, null);
  const sameVersion = Promise.withResolvers();
  notice.api.checkForUpdates = () => sameVersion.promise;
  const automatic = notice.check();
  await notice.check(true);
  sameVersion.resolve({ version: '2.1.0', current: '2.1.0', notes, canInstall: false, isCurrent: true });
  await automatic;
  const buttons = notice.dialog.querySelectorAll('button').map((button) => button.firstChild.textContent);
  assert.deepEqual(buttons, ['View on GitHub', 'Close']);
  notice.dialog.close();
});
