// SPDX-License-Identifier: MIT OR Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Streams } from '../src/main/streams.js';
import { MediaTools as BrowserMediaTools } from '../src/web/media-tools.js';
import { AudioSync } from '../src/renderer/lib/audio-sync.js';
import { Player } from '../src/renderer/views/player.js';

test('volume input keeps its range element and writes through to the video', () => {
  const slider = {};
  let reports = 0;
  const player = { video: {}, volumeSlider: slider, muted: true, applyVolume: Player.prototype.applyVolume, report: () => reports++ };
  Player.prototype.setVolume.call(player, 0.35);
  assert.equal(player.volumeSlider, slider);
  assert.equal(slider.value, '0.35');
  assert.equal(player.video.volume, 0.35);
  assert.equal(player.video.muted, false);
  assert.equal(reports, 1);
});

test('a stalled conversion stops requesting audio and reports failure once', () => {
  const sync = Object.create(AudioSync.prototype);
  let failures = 0;
  let loads = 0;
  Object.assign(sync, {
    video: { currentTime: 0, readyState: 4, removeEventListener() {} },
    el: { pause() {}, removeAttribute() {}, load() { loads++; } },
    listeners: {}, running: true, pending: true, offset: 0, lead: 1, missedStarts: 0,
    onFailure: () => { failures++; }, urlAt: () => 'fixture',
  });
  for (let i = 0; i < 5; i++) {
    sync.video.currentTime = sync.offset + 1;
    sync.tick();
  }
  assert.equal(sync.running, false);
  assert.equal(failures, 1);
  assert.equal(loads, 5);
});
test('the desktop resume prompt preserves its checkpoint until the chosen position is available', () => {
  const reported = [];
  const player = Object.assign(Object.create(Player.prototype), {
    info: { streamId: 1 }, resume: { hidden: false }, pendingStart: null, positionReady: false,
    video: { currentTime: 0, readyState: 0, duration: 1000, play: async () => {} },
    seek: { el: { setAttribute() {} } }, renderControls() {},
    api: { reportPlayback: async (_id, report) => { reported.push(report); } },
  });
  player.report();
  player.resumeFrom(600);
  player.report();
  assert.ok(reported.every((report) => !('positionSecs' in report) && !('paused' in report)));
  player.video.readyState = 1;
  player.video.seeking = true;
  player.onMeta();
  player.report();
  assert.ok(reported.every((report) => !('positionSecs' in report)));
  player.video.seeking = false;
  player.report({ seek: true });
  assert.equal(reported.at(-1).positionSecs, 600);
});

test('an old stats request cannot initialise the next stream or trigger a copy switch', async () => {
  const pending = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const player = Object.assign(Object.create(Player.prototype), {
    info: { streamId: 1 }, api: { streamStats: () => pending[calls++].promise },
    loadedAt: performance.now(), video: { currentTime: 0 }, receivedAtLoad: null, onNoData: assert.fail,
    downEwma: { next() {} }, upEwma: { next() {} },
    drawPieces() {}, renderStatus() {}, renderCenter() {},
  });
  const first = player.pollStats();
  await player.pollStats();
  assert.equal(calls, 1);
  player.info = { streamId: 2 };
  player.pendingStats = null; // Unloading invalidates the old poll.
  const second = player.pollStats();
  pending[0].resolve({ receivedBytes: 50_000_000 });
  await first;
  assert.equal(player.receivedAtLoad, null);
  pending[1].resolve({ receivedBytes: 80_000_000, fileDownloaded: 2_000_000 });
  await second;
  assert.equal(player.receivedAtLoad, 2_000_000);
});

test('leaving Playing before either the stream or its metadata is ready defers playback until return', () => {
  for (const streamReady of [false, true]) {
    let plays = 0;
    const video = {
      paused: true, ended: false, readyState: 0, currentTime: 0, duration: 120,
      pause() { this.paused = true; },
      async play() { this.paused = false; plays++; },
    };
    const info = { streamId: 1 };
    const player = Object.assign(Object.create(Player.prototype), {
      info: streamReady ? info : null, video, resume: { hidden: true }, pendingStart: null,
      countdown: { cancel() {} }, hideUpNext() {}, showControls() {}, report() {},
      seek: { el: { setAttribute() {} } }, renderControls() {},
    });
    if (streamReady) player.resumeFrom(35);
    player.hide();
    if (!streamReady) {
      player.info = info;
      player.resumeFrom(35);
    }
    video.readyState = 1;
    player.onMeta();
    assert.equal(plays, 0);
    assert.equal(video.currentTime, 35);
    player.reveal();
    assert.equal(plays, 1);
  }
});

test('late subtitle imports respect a newer import, an existing track and Off', async (t) => {
  const parsed = { cues: [{ startMs: 0, endMs: 1000, text: 'Fixture' }] };
  const pending = new Map();
  if (!globalThis.VTTCue) {
    globalThis.VTTCue = class {};
    t.after(() => { delete globalThis.VTTCue; });
  }
  const player = Object.assign(Object.create(Player.prototype), {
    info: { streamId: 1 }, subtitleRequest: 0, subtitle: null, locals: [], reusableTracks: [],
    tracks: new Map([['file:7', {}]]),
    subtitleList: { files: [{ fileIndex: 7, matched: true, label: 'Existing' }] },
    video: { addTextTrack: () => ({ addCue() {} }) }, renderControls() {}, renderCues() {}, onError: assert.fail,
    api: { parseSubtitles: (_bytes, name) => pending.get(name).promise },
  });
  const importFile = (name) => {
    pending.set(name, Promise.withResolvers());
    return player.importSubtitle({ name, size: 1, arrayBuffer: async () => new ArrayBuffer(1) });
  };
  const first = importFile('first.srt');
  const second = importFile('second.srt');
  pending.get('second.srt').resolve(parsed);
  await second;
  pending.get('first.srt').resolve(parsed);
  await first;
  assert.equal(player.subtitle, player.locals.find((f) => f.name === 'second.srt').id);
  for (const chosen of ['file:7', null]) {
    const slow = importFile('slow.srt');
    await player.chooseSubtitle(chosen);
    pending.get('slow.srt').resolve(parsed);
    await slow;
    assert.equal(player.subtitle, chosen);
  }
});

test('a subtitle picker belongs to the stream that opened it and cancellation preserves a pending track', () => {
  const imports = [];
  const file = { name: 'chosen.srt' };
  const input = { files: [file], click() {} };
  const player = Object.assign(Object.create(Player.prototype), {
    info: { streamId: 1 }, subtitleRequest: 0, subtitleFile: input,
    importSubtitle: (selected) => imports.push(selected),
  });
  player.pickSubtitleFile();
  player.info = { streamId: 2 };
  input.onchange();
  player.pickSubtitleFile();
  input.files = []; // Cancelling does not abandon the track that was loading.
  input.onchange();
  assert.equal(player.subtitleRequest, 0);
  input.files = [file];
  player.pickSubtitleFile();
  input.onchange();
  assert.deepEqual(imports, [file]);
  assert.equal(input.value, '');
});

test('audio discovery shares an in-flight probe and retries after failure', async (t) => {
  t.mock.method(console, 'error', () => {});
  const streams = Object.create(Streams.prototype);
  streams.streams = new Map([[7, {}]]);
  streams.server = { internalUrl: () => 'http://127.0.0.1/fixture', audioUrl: () => 'audio' };
  const probe = Promise.withResolvers();
  const tracks = [{ n: 0, language: 'en', decodes: true }, { n: 1, language: 'es', decodes: true }];
  let calls = 0;
  streams.media = {
    tools: async () => ({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }),
    probeTracks: () => ++calls === 1 ? probe.promise : Promise.resolve({ audio: tracks, subtitles: [] }),
  };
  const first = streams.audio(7);
  const second = streams.audio(7);
  probe.reject(new Error('interrupted'));
  assert.equal((await first).retryAudio, true);
  assert.equal((await second).retryAudio, true);
  assert.equal(calls, 1);
  assert.equal((await streams.audio(7, ['es'])).chosen, 1);
  assert.equal((await streams.audio(7, ['en'])).chosen, 0);
  assert.equal(calls, 2);
});

test('A opens the desktop audio track control from Playing', () => {
  const player = Object.create(Player.prototype);
  let opens = 0;
  player.info = { streamId: 7 };
  player.showControls = () => {};
  player.controlsRow = { querySelector(selector) {
    assert.equal(selector, '[data-player-control="Audio tracks"]');
    return { click: () => opens++ };
  } };
  assert.equal(player.handleKey({ key: 'a' }), true);
  assert.equal(opens, 1);
});

test('the browser converter provides audio through the shared track probe', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  let stopped = false;
  class WorkerFixture {
    postMessage(request) {
      assert.equal(request.mode, 'probe');
      queueMicrotask(() => this.onmessage({ data: { probe: { streams: [
        { codec_name: 'dts', channels: 6, tags: { language: 'eng' } },
      ] } } }));
    }

    terminate() {
      stopped = true;
    }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: WorkerFixture });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else delete globalThis.Worker;
  });
  const media = new BrowserMediaTools({ base: 'https://torflix.example.invalid/' });
  t.mock.method(media, 'tools', async () => ({ ffprobe: 'test converter' }));
  const { audio, subtitles } = await media.probeTracks('https://torflix.example.invalid/media');
  assert.equal(audio[0].codec, 'dts');
  assert.deepEqual(subtitles, []);
  assert.equal(stopped, true);
});

test('after the first frame only an active stalled player can trigger recovery', () => {
  const video = { currentTime: 350, readyState: 2 };
  let switches = 0;
  const player = Object.assign(Object.create(Player.prototype), {
    info: {}, video, firstFrameSeen: true, lastPosition: 350, onNoData: () => switches++,
  });
  const tick = () => {
    player.lastMovement = performance.now() - 16_000;
    player.checkNoData({ receivedBytes: 90_000_000, fileDownloaded: 0 });
  };
  for (const key of ['paused', 'seeking', 'ended']) {
    video[key] = true;
    tick();
    video[key] = false;
  }
  player.info.offlineOnly = true;
  tick();
  player.info.offlineOnly = false;
  video.currentTime++;
  tick();
  assert.equal(switches, 0);
  tick();
  tick();
  assert.equal(switches, 1);
});
