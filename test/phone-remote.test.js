// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { buffer } from 'node:stream/consumers';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { PhoneRemote } from '../src/main/phone-remote.js';
import { Streams } from '../src/main/streams.js';
import { createCommands, invokeCommand } from '../src/main/commands.js';
import { Countdown } from '../src/renderer/lib/stats.js';
import { Player } from '../src/renderer/views/player.js';
import { resumePosition } from '../src/shared/watch.js';

const assets = fileURLToPath(new URL('../src/renderer/phone/', import.meta.url));
const episode = { series: 'Fixture Show', season: 2, episode: 3 };
const item = { infoHash: 'a'.repeat(40), fileIndex: 0, title: 'Fixture.Show.S02E03.mkv', source: 'internal-fixture-source', positionSecs: 42, durationSecs: 600, episode };

test('phone playback commands target only the visible active stream', async () => {
  let starts = 0;
  const player = { active: true, info: { streamId: 9 }, video: { paused: true, pause() {} }, resume: { hidden: true },
    countdown: { running: false }, report() {}, togglePlay() { starts++; } };
  const send = (command, streamId = 9) => Player.prototype.phoneCommand.call(player, { command, streamId });
  assert.equal(await send('pause'), true);
  assert.equal(await send('play', 8), false);
  assert.equal(await send('play'), true);
  player.viewHidden = true;
  assert.equal(await send('playPause'), false);
  assert.equal(starts, 1);
});

async function fixture(t, overrides = {}) {
  const root = await realpath(os.tmpdir());
  const dataDir = await mkdtemp(path.join(root, 'torflix-remote-test-'));
  const state = { stream: { ...item, id: 17, paused: false }, handled: true, events: [] };
  const opts = { dataDir, assets, streams: { active: () => state.stream },
    library: { get: () => item, list: () => [item] }, downloads: { offlineItems: () => [
      { ...item, progress: { state: 'complete' } }, { ...item, fileIndex: 1, progress: { state: 'downloading' } },
    ] }, thumbnail: () => 'data:image/png;base64,Y292ZXI=', platform: 'desktop', port: 0, networks: async () => [],
    send: (name, payload) => { if (name === 'phone-command') { state.events.push(payload); state.remote.ack(payload.id, state.handled); } },
    ...overrides };
  state.remote = new PhoneRemote(opts);
  // The OS can pick a port that browser Fetch refuses. The fixture only talks to loopback.
  const call = async (route, { key, method = 'GET', body, headers } = {}) => {
    const response = await new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: state.remote.server.address().port, path: route, method,
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...(key && { Authorization: 'Bearer ' + key }), ...headers },
      }, resolve);
      req.once('error', reject);
      req.end(body && JSON.stringify(body));
    });
    const bytes = await buffer(response);
    return new Response(bytes.length ? bytes : null, { status: response.statusCode, headers: response.headers });
  };
  const pair = async () => {
    const { code } = state.remote.pair().pairing;
    const res = await call('/api/pair', { method: 'POST', body: { code } });
    assert.equal(res.status, 200);
    return (await res.json()).token;
  };
  t.after(async () => {
    await state.remote.apply(false);
    if (path.dirname(dataDir) === root && path.basename(dataDir).startsWith('torflix-remote-test-')) await rm(dataDir, { recursive: true, force: true });
  });
  return { state, opts, call, pair };
}

test('remote is opt-in and serves a same-origin pairing page without library or privileged RPC access', async (t) => {
  const { state, call, pair } = await fixture(t);
  assert.equal(state.remote.status().running, false);
  assert.throws(() => state.remote.pair());
  await state.remote.apply(true);
  const page = await call('/');
  assert.match(await page.text(), /Pair your phone/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/api/library')).status, 401);
  assert.equal((await call('/', { headers: { Origin: 'https://unrelated.invalid' } })).status, 403);
  const key = await pair();
  assert.equal((await call('/rpc/getSettings', { key })).status, 404);
  assert.equal((await call('/api/command/arbitrary', { key, method: 'POST' })).status, 404);
});

test('pairing codes are bounded, expire, rotate and can be redeemed once, including concurrent requests', async (t) => {
  const { state, call } = await fixture(t);
  await state.remote.apply(true);
  const post = (code) => call('/api/pair', { method: 'POST', body: { code } });
  const firstPin = state.remote.pair().pairing.code;
  const wrong = firstPin === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await post(wrong)).status, 403);
  assert.equal((await post(firstPin)).status, 403);
  state.remote.pair();
  state.remote.pin.expires = Date.now() - 1;
  assert.equal((await post(state.remote.pin.code)).status, 403);
  const code = state.remote.pair().pairing.code;
  const results = await Promise.all([post(code), post(code)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
  assert.equal(state.remote.status().count, 1);
  assert.equal(state.remote.status().pairing, null);
});

test('the paired library projects titles and progress, prefers finished offline files, and plays only a current entry', async (t) => {
  const { state, call, pair } = await fixture(t);
  await state.remote.apply(true);
  const key = await pair();
  const info = await (await call('/api/state', { key })).json();
  assert.deepEqual(info.nowPlaying, { id: 17, title: 'Fixture Show', kind: 'tv', detail: 'S2 E3', position: 42, duration: 600, paused: false, artwork: true, volume: null, audioTracks: false, audioState: 'loading', playing: false, subtitles: false });
  const res = await call('/api/artwork/17', { key });
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(await res.text(), 'cover');
  const rows = await (await call('/api/library', { key })).json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].offline, true);
  assert.equal(rows[0].kind, 'tv');
  assert.equal((await call('/api/artwork/' + rows[0].id)).status, 401);
  assert.equal(await (await call('/api/artwork/' + rows[0].id, { key })).text(), 'cover');
  assert.doesNotMatch(JSON.stringify(rows), /internal-fixture-source|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  const play = (id) => call('/api/command/playItem', { key, method: 'POST', body: { id } });
  assert.equal((await play(item.source)).status, 404);
  assert.equal((await play(rows[0].id)).status, 200);
  assert.equal(state.events.at(-1).item.source, item.source);
  assert.equal(state.events.at(-1).offline, true);
});

test('the phone can open the audio menu before track discovery has finished', async (t) => {
  const { state, call, pair } = await fixture(t);
  state.stream.kind = 'video';
  state.stream.hasAudioTracks = false;
  await state.remote.apply(true);
  const key = await pair();
  const status = await (await call('/api/state', { key })).json();
  assert.equal(status.nowPlaying.audioTracks, true);
  assert.equal((await call('/api/command/audioTracks', { key, method: 'POST' })).status, 200);
  assert.equal(state.events.at(-1).command, 'audioTracks');
  assert.equal(status.nowPlaying.audioState, 'loading');
  const count = state.events.length;
  for (const audioState of ['missing', 'unsupported']) {
    state.stream.audioState = audioState;
    assert.equal((await (await call('/api/state', { key })).json()).nowPlaying.audioTracks, false);
    assert.equal((await call('/api/command/audioTracks', { key, method: 'POST' })).status, 409);
  }
  assert.equal(state.events.length, count);
  state.stream.audioState = 'multiple';
  state.stream.watchSample = { playing: true };
  state.stream.paused = false;
  const ready = (await (await call('/api/state', { key })).json()).nowPlaying;
  assert.equal(ready.playing, true);
  assert.equal(ready.audioTracks, true);
  assert.equal(ready.audioState, 'multiple');
});

test('the phone sees playback state reported by the player while a video is loading', async (t) => {
  const streams = new Streams({ library: {}, server: { status: () => null } });
  streams.streams.set(17, { ...item, id: 17, kind: 'video' });
  const commands = createCommands({ streams }, {});
  const player = Object.assign(Object.create(Player.prototype), {
    info: { streamId: 17 }, video: { paused: false, ended: false }, positionReady: false,
    volume: 0.35, muted: false, audioInfo: { tracks: [{ decodes: true }] },
    api: { reportPlayback: async (id, report) => commands.reportPlayback(id, report) },
  });
  const { state, call, pair } = await fixture(t, { streams });
  await state.remote.apply(true);
  const key = await pair();
  player.report({ pauseChange: true });
  let current = (await (await call('/api/state', { key })).json()).nowPlaying;
  assert.equal(current.paused, false);
  assert.equal(current.volume, 0.35);
  assert.equal(current.playing, false);
  assert.equal(current.audioState, 'available');
  assert.equal(current.audioTracks, true);
  player.video.paused = true;
  player.muted = true;
  player.report({ pauseChange: true });
  current = (await (await call('/api/state', { key })).json()).nowPlaying;
  assert.equal(current.paused, true);
  assert.equal(current.volume, 0);
});

test('a phone gets the actual open result through the renderer after acceptance', async (t) => {
  const source = await readFile(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  const history = source.match(/^function playHistory\([\s\S]*?^\}/m)?.[0];
  assert.ok(history, 'find the renderer history playback helper');
  const start = source.indexOf("api.on('phone-command'");
  const end = source.indexOf('// ----- keyboard', start);
  const listeners = {};
  const completions = [];
  let remote;
  const renderer = {
    on: (name, callback) => { listeners[name] = callback; },
    phoneRemoteAck: async (...args) => remote.ack(...args),
  };
  runInNewContext(history + '\n' + source.slice(start, end), {
    api: renderer, onError: assert.fail, resumePosition,
    playSource(item, start) {
      const result = Promise.withResolvers();
      completions.push({ ...result, start: { ...start } });
      return result.promise;
    },
  });
  const { state, call, pair } = await fixture(t, { send(name, value) { void listeners[name]?.(value); } });
  remote = state.remote;
  await remote.apply(true);
  const key = await pair();
  const another = await pair();
  const [row] = await (await call('/api/library', { key })).json();
  const open = async () => {
    const response = await call('/api/command/playItem', { method: 'POST', key, body: { id: row.id } });
    assert.equal(response.status, 200);
    return '/api/play-result/' + (await response.json()).operationId;
  };
  const failed = await open();
  assert.deepEqual(completions[0].start, { positionSecs: 42, fromStart: false, offlineOnly: true });
  assert.deepEqual(await (await call(failed, { key })).json(), { state: 'opening' });
  assert.equal((await call(failed, { key: another })).status, 404);
  completions[0].resolve({ state: 'failed', kind: 'notDownloaded', message: 'Private raw failure' });
  assert.deepEqual(await (await call(failed, { key })).json(),
    { state: 'failed', message: 'This offline download is unavailable.' });
  const superseded = await open();
  const succeeded = await open();
  completions[1].resolve({ state: 'superseded' });
  completions[2].resolve({ state: 'opened' });
  assert.deepEqual(await (await call(superseded, { key })).json(), { state: 'superseded' });
  assert.deepEqual(await (await call(succeeded, { key })).json(), { state: 'opened' });
});

test('a player with watch history alone can list and play titles from the phone', async (t) => {
  const { state, call, pair } = await fixture(t, { downloads: {} });
  await state.remote.apply(true);
  const key = await pair();
  const status = await (await call('/api/state', { key })).json();
  assert.equal(status.offlineDownloads, false);
  const [row] = await (await call('/api/library', { key })).json();
  assert.equal(row.title, 'Fixture Show');
  assert.equal(row.offline, false);
  assert.equal((await call('/api/command/playItem', { key, method: 'POST', body: { id: row.id } })).status, 200);
  assert.equal(state.events.at(-1).item.fileIndex, item.fileIndex);
});

test('posters use the existing title metadata and share a single image across paired views', async (t) => {
  const requests = [];
  const poster = 'https://static.tvmaze.com/uploads/images/medium_portrait/1/fixture.jpg';
  const metadata = { enabled: true, peek: () => ({ title: 'Fixture Programme', kind: 'tv', poster }) };
  const fetchImage = async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, undefined);
    return new Response('fixture poster', { headers: { 'content-type': 'image/jpeg' } });
  };
  const { state, call, pair } = await fixture(t, { metadata, fetchImage, thumbnail: () => null });
  await state.remote.apply(true);
  const key = await pair();
  const [film] = await (await call('/api/library', { key })).json();
  assert.equal(film.title, 'Fixture Programme');
  assert.equal(film.artwork, true);
  assert.equal(requests.length, 0);
  const paths = ['/api/artwork/17', '/api/artwork/' + film.id];
  const images = await Promise.all(paths.map(async (route) => (await call(route, { key })).text()));
  assert.deepEqual(images, ['fixture poster', 'fixture poster']);
  assert.deepEqual(requests, [poster]);
  metadata.enabled = false;
  const stateAfter = await (await call('/api/state', { key })).json();
  assert.equal(stateAfter.nowPlaying.artwork, false);
  assert.equal((await call(paths[0], { key })).status, 404);
});

test('unavailable or oversized posters fall back without repeated image requests', async (t) => {
  let poster;
  let requests = 0;
  const metadata = { enabled: true, peek: () => ({ poster }) };
  const fetchImage = async (url) => {
    requests++;
    return url.endsWith('large') ? new Response(new Uint8Array(512 * 1024 + 1), { headers: { 'content-type': 'image/jpeg' } })
      : new Response('<html/>', { headers: { 'content-type': 'text/html' } });
  };
  const { state, call, pair } = await fixture(t, { metadata, fetchImage, thumbnail: () => null });
  await state.remote.apply(true);
  const key = await pair();
  const cover = () => call('/api/artwork/17', { key });
  poster = 'https://unrelated.invalid/fixture.jpg';
  assert.equal((await cover()).status, 404);
  assert.equal(requests, 0);
  for (const name of ['wrong-type', 'large']) {
    poster = 'https://upload.wikimedia.org/wikipedia/commons/' + name;
    assert.equal((await cover()).status, 404);
    assert.equal((await cover()).status, 404);
  }
  assert.equal(requests, 2);
});

test('playback commands are acknowledged, have a stream identity, and reject a stale timeline', async (t) => {
  const { state, call, pair } = await fixture(t);
  await state.remote.apply(true);
  const key = await pair();
  const send = (action, body) => call('/api/command/' + action, { key, body, method: 'POST' });
  assert.equal((await send('seek', { streamId: 16, seconds: 56 })).status, 409);
  assert.equal((await send('setVolume', { streamId: 16, volume: 0.4 })).status, 409);
  assert.equal((await send('setVolume', { streamId: 17, volume: 1.1 })).status, 400);
  assert.equal((await send('setVolume', { streamId: 17, volume: 0.4 })).status, 200);
  assert.equal(state.events.at(-1).volume, 0.4);
  assert.equal((await send('seek', { streamId: 17, seconds: 601 })).status, 400);
  assert.equal((await send('seek', { streamId: 17, seconds: 55 })).status, 200);
  assert.equal(state.events.at(-1).seconds, 55);
  const paused = await send('pause');
  assert.equal(paused.status, 200);
  assert.deepEqual(await paused.json(), { ok: true });
  assert.equal(state.events.at(-1).streamId, 17);
  state.stream.externalPlayer = true;
  assert.equal((await (await call('/api/state', { key })).json()).nowPlaying, null);
  assert.equal((await send('pause')).status, 409);
  state.handled = false;
  assert.equal((await send('down')).status, 409);
  state.stream = null;
  assert.equal((await send('playPause')).status, 409);
  assert.equal((await (await call('/api/state', { key })).json()).nowPlaying, null);
});

test('pairing survives a restart and can be revoked individually or altogether', async (t) => {
  const { state, opts, call, pair } = await fixture(t);
  await state.remote.apply(true);
  const a = await pair(), b = await pair();
  assert.ok(!(await readFile(path.join(opts.dataDir, 'phone-remotes.json'), 'utf8')).includes(a));
  await state.remote.apply(false);
  state.remote = new PhoneRemote(opts);
  await state.remote.apply(true);
  assert.equal((await call('/api/state', { key: a })).status, 200);
  assert.equal((await call('/api/forget', { key: a, method: 'POST' })).status, 200);
  assert.equal((await call('/api/state', { key: a })).status, 401);
  assert.equal((await call('/api/state', { key: b })).status, 200);
  state.remote.forget();
  assert.equal((await call('/api/state', { key: b })).status, 401);
});

test('the player can view and forget one pairing without interrupting another bearer key', async (t) => {
  const pending = Promise.withResolvers();
  const { state, opts, call, pair } = await fixture(t, {
    send(name, value) { if (name === 'phone-command') pending.resolve(value); },
  });
  await state.remote.apply(true);
  const a = await pair();
  const b = await pair();
  const [first, second] = state.remote.status().remotes;
  assert.ok(first.pairedAt > 0);
  assert.equal(first.lastUsedAt, null);
  assert.equal(second.lastUsedAt, null);
  const hash = createHash('sha256').update(a).digest('hex');
  const remoteView = JSON.stringify(state.remote.status().remotes);
  assert.ok(!remoteView.includes(a) && !remoteView.includes(hash));

  const command = call('/api/command/down', { key: a, method: 'POST' });
  await pending.promise;
  assert.ok(state.remote.status().remotes[0].lastUsedAt >= first.pairedAt);
  const commands = createCommands({ phoneRemote: state.remote }, {});
  const { ok, value } = await invokeCommand(commands, 'phoneRemoteForget', [first.id]);
  assert.equal(ok, true);
  assert.deepEqual(value.remotes.map(({ id }) => id), [second.id]);
  assert.equal((await command).status, 409);
  assert.equal((await call('/api/library', { key: a })).status, 401);
  assert.equal((await call('/api/state', { key: b })).status, 200);

  await state.remote.apply(false);
  state.remote = new PhoneRemote(opts);
  await state.remote.apply(true);
  assert.equal((await call('/api/state', { key: a })).status, 401);
  assert.equal((await call('/api/state', { key: b })).status, 200);
});

test('legacy pairings survive migration and idle keys expire across restarts', async (t) => {
  const day = 24 * 60 * 60 * 1000;
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);
  const { state, opts, call, pair } = await fixture(t);
  const legacy = 'a'.repeat(64);
  const hash = createHash('sha256').update(legacy).digest('hex');
  const file = path.join(opts.dataDir, 'phone-remotes.json');
  await writeFile(file, JSON.stringify([hash]));
  state.remote = new PhoneRemote(opts);
  assert.equal(state.remote.status().remotes[0].pairedAt, null);
  assert.equal((JSON.parse(await readFile(file, 'utf8'))[0]).expiresAt, now + 30 * day);
  await state.remote.apply(true);
  assert.equal((await call('/api/state', { key: legacy })).status, 200);
  const active = await pair();
  const idle = await pair();
  now += 20 * day;
  assert.equal((await call('/api/state', { key: active })).status, 200);

  await state.remote.apply(false);
  now += 11 * day;
  state.remote = new PhoneRemote(opts);
  await state.remote.apply(true);
  assert.equal(state.remote.status().count, 1);
  assert.equal((await call('/api/state', { key: legacy })).status, 401);
  assert.equal((await call('/api/state', { key: idle })).status, 401);
  assert.equal((await call('/api/state', { key: active })).status, 200);
});

function webPlayer() {
  return Object.assign(Object.create(Player.prototype), {
    info: { streamId: 9 }, pendingStart: null, resume: { hidden: true },
    countdown: { running: false }, cancelUpNext() { this.countdown.running = false; },
    report() {}, renderControls() {}, showControls() {},
    seek: { el: { setAttribute() {} }, played: { style: {} }, knob: { style: {} } },
    video: { paused: true, currentTime: 0, duration: 120, readyState: 0,
      pause() { this.paused = true; }, async play() { this.paused = false; } },
  });
}

test('pausing before metadata keeps the resume position without starting playback', async () => {
  const player = webPlayer();
  player.resumeFrom(42);
  assert.equal(await player.phoneCommand({ command: 'pause', streamId: 9 }), true);
  player.video.readyState = 1;
  player.onMeta();
  assert.equal(player.video.currentTime, 42);
  assert.equal(player.positionReady, true);
  assert.equal(player.video.paused, true);
  await player.phoneCommand({ command: 'play', streamId: 9 });
  assert.equal(player.video.paused, false);
});

test('the remote acknowledges Play before buffering finishes', async () => {
  const player = webPlayer();
  let finish;
  player.video.play = () => new Promise((resolve) => { finish = resolve; });
  const accepted = player.phoneCommand({ command: 'play', streamId: 9 });
  assert.equal(await Promise.race([accepted, new Promise((resolve) => setImmediate(resolve, false))]), true);
  finish();
});

test('replaying or seeking from the phone cancels Up next', async () => {
  for (const command of ['play', 'playPause', 'seek', 'rewind10']) {
    const player = webPlayer();
    player.duration = 120;
    player.video.ended = true;
    player.countdown.running = true;
    assert.equal(await player.phoneCommand({ command, streamId: 9, seconds: 7 }), true);
    assert.equal(player.countdown.running, false);
  }
});

test('an explicit phone pause prevents Up next from starting another episode', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const player = webPlayer();
  player.video.ended = true;
  let starts = 0;
  player.countdown = new Countdown(() => {}, () => { starts++; });
  player.cancelUpNext = Player.prototype.cancelUpNext;
  player.controls = { querySelector: () => null };
  player.hideUpNext = () => {};
  player.countdown.start(2);
  t.mock.timers.tick(1000);
  assert.equal(await player.phoneCommand({ command: 'pause', streamId: 9 }), true);
  t.mock.timers.tick(2000);
  assert.equal(starts, 0);
  assert.equal(player.video.paused, true);
});
