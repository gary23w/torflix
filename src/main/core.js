// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Everything behind the window: the torrent engine, the loopback stream server, search, the
// queue's background downloads, the library, and settings, wired together and to one event
// sink. The Electron main process and the Android backend both start the app through here, so
// they run the same services in the same order.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fsp from 'node:fs/promises';
import { checkFolder, SettingsStore } from './settings.js';
import { Library } from './library.js';
import { Engine } from './engine.js';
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
import { Cache, managedCacheDir } from './cache.js';
import { MediaTools } from './media-tools.js';
import { ShareServer } from './share.js';
import { PhoneRemote } from './phone-remote.js';

async function openDownloadStorage(dataDir, savedDir, { recoverFolder, desktop, chosenFolder }) {
  let downloadDir = savedDir;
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
      const cacheDir = await managedCacheDir(dataDir, downloadDir, { requireRegisteredCache: desktop });
      // Desktop can offer another folder if this disk is full or read-only. TV can
      // still open Settings and play existing files without a startup write.
      if (desktop && recoverFolder) {
        const probe = await fsp.mkdtemp(path.join(cacheDir, '.write-check-'));
        await fsp.rmdir(probe);
      }
      return { downloadDir, cacheDir };
    } catch (err) {
      if (!recoverFolder) throw err;
      downloadDir = await recoverFolder(downloadDir, err.message);
      if (!downloadDir) return null;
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
 * @param {(name: string, payload: any) => void} opts.send delivers an event to the window
 * @param {string} opts.version Torflix's version, for the User-Agent metadata sources see
 * @param {string} opts.platform 'desktop' or 'android-tv', the same
 * @param {(folder: string, reason: string) => Promise<string|null>} [opts.recoverFolder] retry, choose another folder, or quit before starting services
 * @param {object} [opts.share] for sharing to TVs (share.js): `deviceName`, `iconPath`, `onMulticast`
 */
export async function createCore({ dataDir, defaultDownloadDir, send, version = '0', platform = null, share: shareOpts = {}, phoneAssets, recoverFolder }) {
  const settings = new SettingsStore(dataDir, defaultDownloadDir, { managedVolume: platform === 'android-tv' });
  const savedDir = settings.activeDownloadDir;
  const storage = await openDownloadStorage(dataDir, savedDir, {
    recoverFolder, desktop: platform === 'desktop', chosenFolder: settings.settings.storage.downloadDir !== null,
  });
  if (!storage) return null;
  const { downloadDir, cacheDir } = storage;
  const changedLocation = path.relative(savedDir, downloadDir) !== '';
  // The old layout belongs only to the folder used at upgrade. Take a one-time
  // inventory so a later search or folder change cannot import unrelated files.
  const legacyFile = path.join(dataDir, 'legacy-cache.json');
  let legacy;
  try {
    legacy = JSON.parse(await fsp.readFile(legacyFile, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    let files = [];
    try {
      files = await fsp.readdir(path.join(dataDir, 'resume'));
    } catch (readError) {
      if (readError.code !== 'ENOENT') throw readError;
    }
    const location = changedLocation ? { downloadDir: savedDir } : { cacheDir };
    legacy = { ...location, hashes: files.filter((name) => /^[0-9a-f]{40}\.torrent$/.test(name)).map((name) => name.slice(0, 40)) };
    const tmp = legacyFile + '.' + process.pid + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(legacy));
    await fsp.rename(tmp, legacyFile);
  }
  const originalRoot = legacy.cacheDir === cacheDir || (legacy.downloadDir && path.relative(legacy.downloadDir, downloadDir) === '');
  const legacyHashes = new Set(originalRoot ? legacy.hashes : []);
  const library = new Library(dataDir);
  // Saved metadata makes reopening independent of peers. Disk pieces are checked on reopen.
  const resume = new ResumeStore(path.join(dataDir, 'resume'));
  const engine = new Engine({ downloadDir: cacheDir, legacyDir: downloadDir, legacyHashes, settings, resume });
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
  const titles = new Titles({ browse, metadata, search, library });
  const offline = new OfflineDownloads({ dataDir, downloadDir, legacyDownloadDir: savedDir, engine, preloader });
  if (changedLocation) {
    // Keep the old queue from silently filling the replacement drive.
    const queue = library.loadQueue();
    if (queue.items.some((item) => !item.paused)) {
      library.saveQueue({ ...queue, items: queue.items.map((item) => ({ ...item, paused: true })) });
    }
    settings.update({ storage: { downloadDir: path.relative(downloadDir, defaultDownloadDir) === '' ? null : downloadDir } });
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
  resume.prune(undefined, retainedMetadata).catch(() => {});
  const downloads = new Downloads({ engine, library, streams, settings, offline });
  const cache = new Cache({ managedDir: cacheDir, engine, library, settings, offline });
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
  preloader.on('status', (status) => send('preload-status', status));
  prefetch.on('thumbnail', (payload) => send('thumbnail', payload));
  prefetch.on('prefetched', (payload) => send('prefetched', payload));
  browse.on('rows', (payload) => send('browse-rows', payload));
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

  const ctx = { engine, server, streams, search, preloader, prefetch, library, downloads, settings, cache, downloadDir, browse, titles, metadata, media, share, phoneRemote, offline };

  ctx.startBackground = () => {
    downloads.start();
    cache.start();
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
        await server.close();
        await engine.destroy();
        await releaseNative();
        await settings.flush();
        await library.flush();
        await offline.flush();
        await metadata.flush();
        await browse.flush();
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
