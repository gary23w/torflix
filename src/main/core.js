// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Everything behind the window: the torrent engine, the loopback stream server, search, the
// queue's background downloads, the library, and settings, wired together and to one event
// sink. The Electron main process and the Android backend both start the app through here, so
// they run the same services in the same order.

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import fsp from 'node:fs/promises';
import { checkFolder, SettingsStore, STORE_LOCKS } from './settings.js';
import { Library } from './library.js';
import { Engine, EXTRA_TRACKERS } from './engine.js';
import { WEB_TRACKERS } from '../shared/web-trackers.js';
import { ResumeStore } from './resume.js';
import { StreamServer } from './stream-server.js';
import { Streams } from './streams.js';
import { SearchService } from './search.js';
import { Preloader } from './preloader.js';
import { Prefetch } from './prefetch.js';
import { Metadata } from './metadata.js';
import { Browse } from './browse.js';
import { Titles } from './titles.js';
import { Downloads } from './downloads.js';
import { OfflineDownloads } from './offline-downloads.js';
import { Cache, legacyCacheHashes, managedCacheDir, verifyDownloadFolder } from './cache.js';
import { Bridge } from './bridge.js';
import { Pipes } from './pipes.js';
import { Quic } from './quic.js';
import { MediaTools } from './media-tools.js';
import { ShareServer } from './share.js';
import { Social } from './social.js';
import { JsonStore } from './store.js';
import { PhoneRemote } from './phone-remote.js';
import { WatchSync } from './watch-sync.js';

async function openDownloadStorage(dataDir, savedDir, { recoverFolder, desktop, chosenFolder }) {
  let downloadDir = savedDir;
  let replaceMissing = false;
  for (;;) {
    try {
      const problem = downloadDir !== savedDir && checkFolder(downloadDir);
      if (problem) throw new Error(problem);
      if (desktop && chosenFolder && path.relative(downloadDir, savedDir) === '') {
        // Recreating an absent mount path can put the old drive's jobs on the system drive.
        if (!(await fsp.stat(downloadDir)).isDirectory()) throw new Error('The chosen location is not a folder.');
      } else {
        await fsp.mkdir(downloadDir, { recursive: true });
      }
      const cacheDir = await managedCacheDir(dataDir, downloadDir, { replaceMissing });
      // Desktop can offer another folder if this disk is full or read-only. TV can
      // still open Settings and play existing files without a startup write.
      if (desktop && recoverFolder) {
        const probe = await fsp.mkdtemp(path.join(cacheDir, '.write-check-'));
        await fsp.rmdir(probe);
      }
      return { downloadDir, cacheDir };
    } catch (err) {
      if (!recoverFolder) throw err;
      const selected = await recoverFolder(downloadDir, err.message);
      if (!selected) return null;
      downloadDir = typeof selected === 'string' ? selected : selected.folder;
      replaceMissing = selected.replaceMissing === true;
    }
  }
}

/**
 * Starts the services and wires their events to `send(name, payload)`. Background downloads
 * and cache trimming wait for `startBackground()`, so the caller can register its commands
 * first.
 * @param {object} opts
 * @param {string} opts.dataDir settings, library, resume data and lookup caches
 * @param {string} opts.defaultDownloadDir used when none is chosen in Settings
 * @param {(folder: string) => string} [opts.resumeDirFor] resolve the active volume's resume store
 * @param {(name: string, payload: any) => void} opts.send delivers an event to the window
 * @param {string} opts.version Torflix's version, for the User-Agent metadata sources see
 * @param {string} opts.platform 'desktop' or 'android-tv', the same
 * @param {(folder: string, reason: string) => Promise<string|{folder:string, replaceMissing:boolean}|null>} [opts.recoverFolder] retry, choose a folder, or quit
 * @param {object} [opts.share] for sharing to TVs (share.js): `deviceName`, `iconPath`, `onMulticast`
 * @param {boolean} [opts.storeEdition] a store's package (Microsoft Store, Google Play): the
 *   settings in STORE_LOCKS stay fixed, and the bridge waits to be switched on
 * @param {boolean} [opts.fallbackDownloadVolume] Android is using a fallback volume for this run
 */
export async function createCore({
  dataDir, defaultDownloadDir, send, version = '0', platform = null, share: shareOpts = {},
  storeEdition = false, recoverFolder, fallbackDownloadVolume = false,
  resumeDirFor = () => path.join(dataDir, 'resume'), phoneAssets,
}) {
  // On a computer Torflix keeps sharing what was watched (until the ratio in Settings):
  // Torflix in a browser tab can get a film only from a computer that still has it. It is
  // switched on once, with a notice where it was off (settings.js). The TV and the Pi, which
  // have no WebRTC to share with a tab over, keep what they had.
  const onTv = platform === 'android-tv';
  const onComputer = platform !== 'android-tv' && platform !== 'raspberry-pi';
  // Settings are saved only once changed: a library, a queue or Browse rows show Torflix ran here.
  const usedBefore = ['library.json', 'queue.json', 'browse-cache.json'].some((name) => fs.existsSync(path.join(dataDir, name)));
  // A store edition fixes some settings (STORE_LOCKS in settings.js). Its bridge, which fetches
  // what strangers chose, stays an ordinary setting that starts off. On a computer outside a
  // store it is switched on once, with a notice. Android and the Pi are not bridges.
  const settings = new SettingsStore(dataDir, defaultDownloadDir, {
    shareAfterWatching: onComputer,
    usedBefore,
    bridge: onComputer && !storeEdition,
    locks: storeEdition ? STORE_LOCKS : {},
    managedVolume: onTv,
  });
  const savedDir = settings.activeDownloadDir;
  const storage = await openDownloadStorage(dataDir, savedDir, {
    recoverFolder, desktop: platform === 'desktop', chosenFolder: settings.settings.storage.downloadDir !== null,
  });
  if (!storage) return null;
  const { downloadDir, cacheDir } = storage;
  const changedLocation = path.relative(savedDir, downloadDir) !== '';
  const resumeDir = resumeDirFor(downloadDir);
  const fallbackVolume = fallbackDownloadVolume || (onTv && changedLocation);
  // A fallback drive cannot establish ownership of the original volume's flat files.
  const legacyHashes = fallbackVolume ? new Set() : await legacyCacheHashes(dataDir, downloadDir, cacheDir,
    onTv ? downloadDir : savedDir, resumeDir);

  const library = new Library(dataDir);
  // Saved metadata and volume-bound piece maps let unchanged downloads reopen directly.
  const resume = new ResumeStore(resumeDir);
  if (onTv) await resume.beginAndroidSession();
  // On a computer the engine also meets peers over WebRTC, through WebSocket trackers: that is
  // how Torflix in a browser tab (src/web), which can reach no ordinary peer, gets what this
  // one has. The TV and Raspberry Pi bundles have no WebRTC (tools/android/webrtc-stub.js).
  const webrtc = onComputer;
  const engine = new Engine({ downloadDir: cacheDir, legacyDir: downloadDir, legacyHashes, settings, resume,
    webrtc, trackers: webrtc ? [...EXTRA_TRACKERS, ...WEB_TRACKERS] : EXTRA_TRACKERS });
  const server = new StreamServer();
  const media = new MediaTools({ settings });
  const streams = new Streams({ engine, server, library, settings, media });
  server.convertAudio = (opts) => media.convertAudio(opts);
  server.subtitleSrt = (id, fileIndex) => streams.subtitleSrt(id, fileIndex);
  const search = new SearchService({ settings, version, platform });
  // With FFmpeg, Dolby and DTS audio plays (converted), so search stops ranking it down.
  const applyTools = (t) => {
    search.audioConverts = Boolean(t.ffmpeg);
  };
  media.onChange = applyTools;
  media.tools().then(applyTools).catch(() => {});
  const preloader = new Preloader({ engine, settings, server, library });
  const prefetch = new Prefetch({ engine });
  const metadata = new Metadata({ dataDir, settings, version, platform });
  const browse = new Browse({ dataDir, search, metadata, settings });
  const offline = new OfflineDownloads({ dataDir, downloadDir, legacyDownloadDir: savedDir, engine, preloader, settings, library,
    holdUnscoped: fallbackVolume });
  if (changedLocation) {
    if (platform !== 'android-tv') {
      settings.update({ storage: { downloadDir: path.relative(downloadDir, defaultDownloadDir) === '' ? null : downloadDir } });
    }
    settings.activeDownloadDir = downloadDir;
    settings.restartRequired.delete('storage.downloadDir');
  }
  const retainedMetadata = new Set([
    ...legacyHashes,
    ...offline.items.map((item) => item.infoHash),
    ...offline.otherRoots.map((item) => item.infoHash),
  ]);
  engine.keepPreviewStorage = (entry) => offline.items.some((item) => item.infoHash === entry.infoHash) ||
    library.queue.items.some((item) => item.infoHash === entry.infoHash || item.source === entry.source) || library.watched(entry.infoHash);
  if (!fallbackVolume) resume.prune(undefined, retainedMetadata).catch(() => {});
  const downloads = new Downloads({ engine, library, streams, settings, offline });
  const watchSync = new WatchSync({ dataDir, library, offlineItems: () => downloads.offlineItems().filter((item) => !offline.isExpired(item)) });
  const titles = new Titles({ browse, metadata, search, library, watchSync });
  const cache = new Cache({ managedDir: cacheDir, engine, library, settings, offline });
  const social = new Social({ store: new JsonStore(path.join(dataDir, 'account.json'), () => ({})), serviceOf: () => settings.settings.community.service });
  const share = new ShareServer({ dataDir, settings, library, browse, titles, streams, version, ...shareOpts });
  const phoneRemote = new PhoneRemote({ dataDir, streams, library, downloads, metadata, send, platform,
    thumbnail: (hash) => prefetch.snapshot([hash]).thumbnails[hash],
    assets: phoneAssets ?? fileURLToPath(new URL('../renderer/phone/', import.meta.url)) });

  await Promise.all([engine.start(), server.listen()]);
  // Sharing to TVs starts in the background; Settings turns it on and off.
  share.apply();
  if (settings.settings.network.phoneRemote) phoneRemote.apply(true);

  search.setSink((searchId, progress) => send('search-progress', { searchId, progress }));
  library.on('expired-playback-row', (id) => send('expired-playback-row', id));
  library.on('library-changed', () => send('library-changed', null));
  watchSync.on('status', (status) => send('watch-sync-status', status));
  watchSync.on('history', () => send('watch-sync-history', null));
  preloader.on('status', (status) => send('preload-status', status));
  prefetch.on('thumbnail', (payload) => send('thumbnail', payload));
  prefetch.on('prefetched', (payload) => send('prefetched', payload));
  browse.on('rows', (payload) => send('browse-rows', payload));
  browse.on('catalogue-progress', (payload) => send('catalogue-progress', payload));
  browse.on('title-meta', (payload) => send('title-meta', payload));
  engine.on('torrent-error', (entry, err) => send('torrent-error', { torrentId: entry.id, message: err?.message ?? String(err) }));
  engine.on('client-error', (payload) => send('engine-error', payload));
  engine.on('restarted', (payload) => send('engine-restarted', payload));
  streams.onStopped = (streamId, reason) => send('stream-stopped', { streamId, reason });
  engine.on('removed', (entry) => streams.stopEntry(entry));
  // The window keeps its own copy of the settings; a change from anywhere reaches it.
  settings.on('change', (_now, _before, changed) => {
    send('settings-changed', settings.view());
    if (changed.includes('network.shareOnLan')) share.apply();
    if (changed.includes('network.phoneRemote')) phoneRemote.apply(_now.network.phoneRemote);
  });
  share.on('status', () => share.status().then((status) => send('share-status', status)));

  // The bridge (bridge.js): fetches for members watching in a browser tab, while switched on.
  // Only a computer is one: its engine has WebRTC, and tabs can also come in over QUIC
  // (quic.js), through a pipe (pipes.js). Android's native shell has no WebView to lend it
  // WebRTC, and the Pi has none either; there the bridge is never started, so a TV that was one
  // before neither waits for asks nor adds back what it fetched for others.
  const serviceOf = () => settings.settings.community.service;
  const pipes = onComputer ? new Pipes({ portOf: () => engine.client?.torrentPort ?? 0 }) : null;
  const bridge = new Bridge({ engine, settings, store: new JsonStore(path.join(dataDir, 'bridge.json'), () => ({})), serviceOf, trackers: WEB_TRACKERS, pipes });
  const quic = onComputer ? new Quic({ bridge, settings, serviceOf }) : null;

  const ctx = { engine, server, streams, search, preloader, prefetch, library, downloads, settings, cache, dataDir, downloadDir, browse, titles, metadata, media, share, phoneRemote, offline, watchSync, social, bridge, pipes, quic };

  ctx.verifyDownloadFolder = (folder) => verifyDownloadFolder(dataDir, folder);
  ctx.startBackground = () => {
    downloads.start();
    cache.start();
    if (onComputer) bridge.start();
    quic?.start();
    watchSync.start();
  };

  /**
   * Stops everything and waits for the engine's sockets to close. `closeWindow` runs before any
   * stream stops, so nothing reads from the stream server while it closes (a player whose
   * stream closed first would flash an error). `releaseNative` frees native addons whose own
   * threads would crash the process on exit.
   */
  ctx.shutdown = async ({ closeWindow = () => {}, releaseNative = async () => {}, verbose = false } = {}) => {
    downloads.stop();
    cache.stop();
    await quic?.stop().catch(() => {});
    await bridge.stop().catch(() => {});
    search.cancel();
    const t0 = Date.now();
    closeWindow();
    streams.stopAll();
    await Promise.race([
      (async () => {
        await prefetch.reset();
        await preloader.destroy();
        await share.close();
        await phoneRemote.apply(false);
        await watchSync.close();
        await server.close();
        const resumeSaved = await engine.destroy();
        await releaseNative();
        await settings.flush();
        await library.flush();
        await offline.flush();
        await metadata.flush();
        await browse.flush();
        if (platform === 'android-tv' && resumeSaved) await resume.endAndroidSession();
      })(),
      new Promise((r) => setTimeout(r, 15_000)),
    ]);
    if (verbose) console.log(`[main] shutdown took ${Date.now() - t0} ms`);
    // The engine's sockets close asynchronously; leaving before they do crashes the process on
    // exit. Wait until no socket handles are left (or a few seconds), then a moment more.
    const live = () => process.getActiveResourcesInfo().filter((r) => /TCP|UDP|UTP|Pipe/i.test(r));
    const until = Date.now() + 6000;
    while (live().length > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    if (verbose) {
      const counts = {};
      for (const r of process.getActiveResourcesInfo()) counts[r] = (counts[r] ?? 0) + 1;
      console.log(`[main] resources at exit: ${JSON.stringify(counts)}`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  };

  return ctx;
}
