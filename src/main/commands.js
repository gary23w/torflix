// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Every command the renderer may invoke, with argument checks. Each command answers
// `{ ok: true, value }` or `{ ok: false, error: { kind, message, fieldErrors? } }`; the bridge
// in front of them (Electron IPC in ipc.js, HTTP on Android) turns the latter into a thrown
// error with the same fields. The commands know nothing of the platform: folder pickers,
// opening a folder or a link, and the version come in as `platform`.

import { Buffer } from 'node:buffer';
import { fileKind, isImage, MAX_TORRENT_LINK_LENGTH } from '../shared/files.js';
import { episodeDetails } from '../shared/episodes.js';
import { hasSeasonYear, tvmazeIdOf } from '../shared/meta/tvmaze.js';
import { EngineError } from './engine.js';
import { checkFolder } from './settings.js';

const MAX_TORRENT_FILE = 10 * 1024 * 1024;
const MAX_IMAGE_PREVIEW = 5 * 1024 * 1024;
const MAX_TEXT_PREVIEW = 64 * 1024;

const isInt = (v) => Number.isInteger(v) && v >= 0;
const isHash = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v);

function fail(kind, message) {
  const e = new EngineError(kind, message);
  return e;
}

function shape(err) {
  return {
    kind: err?.kind ?? (err?.fieldErrors ? 'invalidSettings' : 'internal'),
    message: err?.message ?? String(err),
    fieldErrors: err?.fieldErrors ?? null,
  };
}

/** Runs one command and shapes its outcome; an unknown name is answered like any failure. */
export async function invokeCommand(commands, name, args) {
  const fn = Object.hasOwn(commands, name) ? commands[name] : null;
  if (!fn) return { ok: false, error: { kind: 'unknownCommand', message: 'No such command.', fieldErrors: null } };
  try {
    return { ok: true, value: await fn(...args) };
  } catch (err) {
    if (!(err instanceof EngineError) && !err?.fieldErrors) console.error(`[ipc] ${name} failed:`, err?.stack ?? err);
    return { ok: false, error: shape(err) };
  }
}

/**
 * The commands, by name.
 * @param {object} ctx the services from core.js
 * @param {object} platform
 * @param {string} platform.version the app's version
 * @param {(opts: {title: string, create?: boolean}) => Promise<string|null>} platform.chooseFolder
 * @param {(dir: string) => Promise<boolean>} platform.openPath shows a folder; false if it could not
 * @param {(url: string) => Promise<void>} platform.openExternal opens an http(s) link
 */
export function createCommands(ctx, platform) {
  const { engine, streams, search, preloader, prefetch, library, downloads, settings, cache, downloadDir, browse, titles, metadata, offline } = ctx;
  const commands = {};
  const handle = (name, fn) => {
    commands[name] = fn;
  };

  const requireLink = (link) => {
    if (typeof link !== 'string' || link.length === 0 || link.length > MAX_TORRENT_LINK_LENGTH) throw fail('invalidLink', 'Enter a magnet link or a link to a .torrent file.');
    return link.trim();
  };
  const requireBytes = (bytes, max, what) => {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw fail('invalidFile', `That is not a ${what}.`);
    if (bytes.byteLength > max) throw fail('tooLarge', `That ${what} is too large.`);
    return bytes;
  };
  const entryOf = (id) => {
    const e = engine.get(id);
    if (!e || !e.ready) throw fail('noSuchTorrent', 'That torrent is not open.');
    return e;
  };
  /** A title page's title: `{ key, kind, title, year }`. */
  const requireTitle = (req) => {
    const key = typeof req?.key === 'string' && req.key.length <= 300 && /^(movie|tv|tvmaze):/.test(req.key) ? req.key : null;
    const title = typeof req?.title === 'string' ? req.title.trim().slice(0, 300) : '';
    if (!key || !title) throw fail('invalid', 'Bad title.');
    const year = Number.isInteger(req.year) && req.year >= 1870 && req.year <= 2100 ? req.year : null;
    const kind = req.kind === 'tv' ? 'tv' : 'movie';
    const tvmazeId = kind === 'tv' ? tvmazeIdOf(req) : null;
    const season = kind === 'tv' && hasSeasonYear({ year, season: req.season }) ? req.season : null;
    const resumeFile = typeof req.resumeFile === 'string' && /^[a-f0-9]{40}:\d{1,8}$/.test(req.resumeFile) ? req.resumeFile : null;
    const resumeEpisode = kind === 'tv' ? optionalPick(req.resumeEpisode) : null;
    return { key, kind, title, year, ...(resumeFile && { resumeFile }), ...(resumeEpisode && { resumeEpisode }),
      ...(tvmazeId ? { tvmazeId } : {}), ...(season ? { season } : {}) };
  };
  /** An episode to pick in a season pack: `{ season, episode }`, or null. */
  const optionalPick = (pick) => (pick && isInt(pick.season) && isInt(pick.episode) && pick.season < 200 && pick.episode < 5000 ? { season: pick.season, episode: pick.episode } : null);

  handle('appInfo', () => ({
    name: 'Torflix',
    version: platform.version,
    license: 'MIT OR Apache-2.0',
    electron: process.versions.electron ?? null,
    chrome: process.versions.chrome ?? null,
    node: process.versions.node,
    platform: process.platform,
    engine: 'WebTorrent',
    downloadDir,
  }));
  if (platform.updates) {
    handle('checkForUpdates', (manual) => platform.updates.check(manual === true));
    handle('installUpdate', (version) => platform.updates.install(version));
    handle('cancelUpdate', (version) => platform.updates.cancel(version));
  }
  handle('rendererReady', () => {
    ctx.onRendererReady?.();
    return true;
  });

  // ----- torrents -----
  handle('addTorrentLink', async (link, infoHash = null) => {
    const l = requireLink(link);
    const entry = await engine.add(l, { infoHash: isHash(infoHash) ? infoHash.toLowerCase() : null, origin: 'user' });
    preloader.claim(entry.infoHash);
    return engine.summary(entry);
  });
  handle('addTorrentFile', async (bytes) => {
    const b = requireBytes(bytes, MAX_TORRENT_FILE, '.torrent file');
    const entry = await engine.add(null, { bytes: b, origin: 'user' });
    preloader.claim(entry.infoHash);
    return engine.summary(entry);
  });
  handle('listTorrents', () => engine.list());
  handle('torrentDetails', (id) => engine.details(entryOf(id)));
  handle('removeTorrent', async (id, destroyStore = false) => {
    const e = entryOf(id);
    const active = streams.active();
    if (active && active.entry === e) streams.stop(active.id, 'removed');
    await engine.remove(e, { destroyStore: Boolean(destroyStore) });
    return true;
  });

  // ----- playback -----
  handle('startStream', async (req) => {
    if (!req || typeof req !== 'object') throw fail('invalid', 'Bad request.');
    const bytes = req.bytes instanceof Uint8Array ? requireBytes(req.bytes, MAX_TORRENT_FILE, '.torrent file') : null;
    const source = bytes ? null : requireLink(req.source);
    const fileIndex = req.fileIndex === null || req.fileIndex === undefined ? null : req.fileIndex;
    if (fileIndex !== null && !isInt(fileIndex)) throw fail('invalid', 'Bad file index.');
    const infoHash = isHash(req.infoHash) ? req.infoHash.toLowerCase() : null;
    const pick = fileIndex === null ? optionalPick(req.pick) : null;
    // Where to start: from the start, from a position the page chose, or (unsaid) the saved one.
    const positionSecs = req.fromStart === true ? 0 : typeof req.positionSecs === 'number' && Number.isFinite(req.positionSecs) && req.positionSecs >= 0 ? req.positionSecs : undefined;
    // A preload of something else would compete with this start for the connection; this
    // one's own (a title page's warm-up) is the viewer's now, before its metadata is even in.
    const preloading = preloader.status()?.infoHash ?? null;
    if (preloading && infoHash && preloading !== infoHash) preloader.cancel().catch(() => {});
    if (infoHash) preloader.claim(infoHash);
    const offlineOnly = req.offlineOnly === true;
    if (offlineOnly && !offline?.items.some((item) => item.infoHash === infoHash && item.fileIndex === fileIndex && !offline.isExpired(item))) {
      throw fail('notDownloaded', 'This file is no longer in Downloads.');
    }
    const episode = episodeDetails(req.episode);
    const info = await streams.start({ source, bytes, fileIndex, infoHash, pick, episode, positionSecs, offlineOnly,
      replacing: req.replacing === true, expectedEpisode: optionalPick(req.expectedEpisode) });
    if (preloader.status()?.infoHash && preloader.status().infoHash !== info.infoHash) preloader.cancel().catch(() => {});
    preloader.claim(info.infoHash);
    return info;
  });
  handle('stopStream', (id) => {
    if (isInt(id)) streams.stop(id);
    return true;
  });
  handle('streamStats', (id) => {
    if (!isInt(id)) throw fail('invalid', 'Bad stream id.');
    return streams.stats(id);
  });
  handle('reportPlayback', async (id, report) => {
    if (!isInt(id) || !report || typeof report !== 'object') return false;
    const saved = await streams.report(id, {
      positionSecs: Number(report.positionSecs),
      durationSecs: Number(report.durationSecs),
      ended: report.ended === true,
      paused: report.paused,
      playing: report.playing,
      sampledAtMs: report.sampledAtMs,
      playbackRate: report.playbackRate,
      hasAudioTracks: report.hasAudioTracks,
      audioState: report.audioState,
      volume: report.volume,
      seek: report.seek === true,
      firstFrameMs: typeof report.firstFrameMs === 'number' ? report.firstFrameMs : undefined,
      lastSeekMs: typeof report.lastSeekMs === 'number' ? report.lastSeekMs : undefined,
    });
    return saved !== false;
  });
  handle('streamSubtitles', (id) => {
    if (!isInt(id)) throw fail('invalid', 'Bad stream id.');
    return streams.subtitles(id);
  });
  handle('loadSubtitles', (id, fileIndex) => {
    if (!isInt(id) || !isInt(fileIndex)) throw fail('invalid', 'Bad request.');
    return streams.loadSubtitles(id, fileIndex);
  });
  handle('loadSubtitleTrack', (id, trackIndex) => {
    if (!isInt(id) || !isInt(trackIndex)) throw fail('invalid', 'Bad request.');
    return streams.loadSubtitleTrack(id, trackIndex);
  });
  handle('parseSubtitles', (bytes, name) => {
    const b = requireBytes(bytes, 5 * 1024 * 1024, 'subtitle file');
    return streams.parseLocal(b, typeof name === 'string' ? name.slice(0, 260) : '');
  });
  handle('streamAudio', (id, languages) => {
    if (!isInt(id)) throw fail('invalid', 'Bad stream id.');
    const langs = Array.isArray(languages) ? languages.filter((l) => typeof l === 'string' && l.length <= 35).slice(0, 8) : [];
    return streams.audio(id, langs);
  });
  handle('mediaTools', () => ctx.media.status());
  handle('chooseFfmpegDir', () => platform.chooseFolder({ title: 'Choose the folder with ffmpeg and ffprobe' }));

  // ----- search -----
  handle('searchTorrents', (query, opts) => {
    const categories = Array.isArray(opts?.categories) ? opts.categories.filter((c) => Number.isInteger(c)) : [];
    prefetch.reset();
    return search.start(typeof query === 'string' ? query : '', { categories });
  });
  handle('prefetchResults', (list) => {
    if (!Array.isArray(list)) throw fail('invalid', 'Bad request.');
    const clean = list
      .slice(0, 20)
      .filter((r) => r && typeof r.key === 'string' && r.key.length <= 4096 && typeof r.link === 'string' && r.link.length <= MAX_TORRENT_LINK_LENGTH)
      .map((r) => ({ key: r.key, link: r.link, infoHash: isHash(r.infoHash) ? r.infoHash.toLowerCase() : null }));
    // Off by default: it joins the swarms of the results on screen.
    if (!settings.settings.search.prefetchResults) return prefetch.snapshot(clean.map((r) => r.key));
    return prefetch.request(clean);
  });
  handle('previewFrame', () => preloader.frame());

  // ----- browse -----
  handle('browseRows', (opts) => browse.rows({ refresh: opts?.refresh === true }));
  handle('browseFilters', () => browse.enabled ? search.catalogueOptions() : { categories: [], genres: [] });
  handle('browseCatalogue', (filters) => {
    if (typeof filters?.cancel === 'string') { browse.cancelCatalogue(filters.cancel); return null; }
    return browse.catalogue(filters);
  });
  handle('titlePage', (req) => titles.page(requireTitle(req)));
  handle('titleInfo', (req) => titles.info(requireTitle(req)));
  handle('titleById', (qid) => {
    if (typeof qid !== 'string' || !/^Q\d{1,12}$/.test(qid)) throw fail('invalid', 'Bad title.');
    return metadata.byWikidata(qid);
  });
  handle('titleCopies', (req, opts) => titles.findCopies(requireTitle(req), { season: isInt(opts?.season) && opts.season < 200 ? opts.season : null }));
  handle('titleEpisode', (req, season, episode) => {
    if (!isInt(season) || !isInt(episode) || season >= 200 || episode >= 5000) throw fail('invalid', 'Bad episode.');
    return titles.episode(requireTitle(req), season, episode);
  });
  // Optional title preview, enabled in Playback settings.
  handle('warmUpTitle', (req) => {
    if (!req || typeof req !== 'object') return null;
    const owner = requireTitle(req.title).key;
    const fileIndex = isInt(req.fileIndex) ? req.fileIndex : null;
    const secs = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
    return preloader.preload({
      link: requireLink(req.link),
      infoHash: isHash(req.infoHash) ? req.infoHash.toLowerCase() : null,
      reason: 'title',
      owner,
      fileIndex,
      pick: fileIndex === null ? optionalPick(req.pick) : null,
      positionSecs: secs(req.positionSecs),
      durationSecs: secs(req.durationSecs),
    });
  });
  handle('coolDownTitle', async (key) => {
    if (typeof key === 'string' && key.length <= 300) await preloader.cancel({ owner: key });
    return true;
  });
  handle('browseVisible', (visible) => {
    browse.setVisible(visible === true);
    return true;
  });
  handle('lookupRelease', (name) => {
    if (typeof name !== 'string' || name.length === 0 || name.length > 1024) return null;
    return metadata.lookupRelease(name);
  });
  handle('cancelSearch', () => {
    search.cancel();
    return true;
  });
  handle('preloadBest', (req) => {
    if (!req || typeof req !== 'object') return null;
    const link = requireLink(req.link);
    return preloader.preload({ link, infoHash: isHash(req.infoHash) ? req.infoHash.toLowerCase() : null });
  });
  handle('cancelPreload', () => preloader.cancel().then(() => true));
  handle('preloadStatus', () => preloader.status());

  // ----- library and queue -----
  handle('libraryItems', () => library.list());
  if (ctx.watchSync) {
    handle('continueHistory', () => ctx.watchSync.history());
    handle('watchSyncStatus', () => ctx.watchSync.status());
    handle('watchSyncInvite', () => ctx.watchSync.makeInvite());
    handle('watchSyncConnect', (code) => ctx.watchSync.connect(code));
    handle('watchSyncDisconnect', () => ctx.watchSync.disconnect());
  }
  handle('libraryRemove', async (infoHash, fileIndex) => {
    if (!isHash(infoHash) || !isInt(fileIndex)) throw fail('invalid', 'Bad request.');
    await library.remove(infoHash.toLowerCase(), fileIndex);
    return true;
  });
  handle('libraryClear', async () => {
    await library.clear();
    try {
      await ctx.watchSync?.clearImportedHistory();
    } catch {
      throw fail('storage', 'Local watch history was cleared. Synced progress could not be cleared. Try clearing history again.');
    }
    return true;
  });
  handle('loadQueue', () => library.loadQueue());
  handle('saveQueue', (q) => library.saveQueue(q));
  handle('queueDownloads', (options) => {
    const snapshot = downloads.current();
    return options?.includeItems === false ? { link: snapshot.link } : snapshot;
  });
  handle('queueReadiness', (ids) => downloads.readiness(Array.isArray(ids) ? ids.filter((i) => typeof i === 'string') : []));

  if (offline) {
    handle('downloadOffline', async (req) => {
      if (!req || typeof req !== 'object') throw fail('invalid', 'Bad download request.');
      const retention = settings.settings.storage.offlineRetention;
      if (req.seasonRequest) {
        const { series: raw, season, episodes } = req.seasonRequest;
        const series = requireTitle(raw);
        if (series.kind !== 'tv' || !optionalPick({ season, episode: 0 }) ||
            !Array.isArray(episodes) || !episodes.length || episodes.length > 5000 ||
            episodes.some((ep) => !optionalPick({ season, episode: ep?.number })) ||
            new Set(episodes.map((ep) => ep.number)).size !== episodes.length) throw fail('invalid', 'Invalid season download.');
        const { torrents } = await titles.findCopies(series, { season }).catch(() => titles.page(series));
        const copies = torrents.filter((t) => t.episode === null && (t.season === season || t.season === null) && t.link)
          .sort((a, b) => Number(b.season === season) - Number(a.season === season))
          .slice(0, 3).map((t) => ({ source: t.link, infoHash: t.infoHash ?? null }));
        return offline.addSeason({ series: series.title, seriesKey: series.key, year: series.year, tvmazeId: series.tvmazeId, season, copies, retention,
          episodes: episodes.map((ep) => ({ number: ep.number, name: typeof ep.name === 'string' ? ep.name.slice(0, 1024) : '' })),
          resolveEpisode: (number) => titles.episodeDownloadCopies(series, season, number) });
      }
      const source = requireLink(req.source);
      const infoHash = isHash(req.infoHash) ? req.infoHash.toLowerCase() : null;
      const fileIndex = isInt(req.fileIndex) ? req.fileIndex : null;
      const pick = fileIndex === null ? optionalPick(req.pick) : null;
      const title = typeof req.title === 'string' ? req.title.trim().slice(0, 1024) : '';
      const episode = episodeDetails(req.episode);
      return offline.add({ source, infoHash, fileIndex, pick, title, episode, individualEpisode: Boolean(episode && !pick), retention });
    });
    handle('offlineItems', () => downloads.offlineItems());
    handle('removeOffline', (id) => offline.remove(id));
  }

  // ----- settings and storage -----
  handle('getSettings', () => settings.view());
  handle('updateSettings', (patch) => {
    if (!patch || typeof patch !== 'object') throw fail('invalid', 'Bad settings.');
    return settings.update(patch);
  });
  handle('chooseDownloadDir', async () => {
    const folder = await platform.chooseFolder({ title: 'Choose the download folder', create: true });
    if (folder) await ctx.verifyDownloadFolder(folder);
    return folder;
  });
  handle('cacheUsage', () => cache.usage());
  handle('shareStatus', () => ctx.share.status());
  handle('phoneRemoteStatus', () => ctx.phoneRemote.status());
  handle('phoneRemotePair', () => ctx.phoneRemote.pair());
  handle('phoneRemoteForget', (id) => ctx.phoneRemote.forget(id));
  handle('phoneRemoteAck', (id, handled, outcome) => ctx.phoneRemote.ack(id, handled, outcome));
  handle('clearCache', () => cache.clear());
  handle('openDownloadDir', (which) => platform.openPath(which === 'cache' ? cache.downloadDir : downloadDir));
  handle('openLink', async (url) => {
    if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(url) || url.length > 4096) throw fail('invalid', 'Only http(s) links can be opened.');
    await platform.openExternal(url);
    return true;
  });

  // ----- file explorer previews -----
  // The community (social.js): one command, the action by name.
  handle('social', (action, args) => {
    if (typeof action !== 'string' || action.length > 32 || (args !== undefined && args !== null && typeof args !== 'object')) throw fail('badRequest', 'That is not a community request.');
    return ctx.social.call(action, args ?? {});
  });

  // The bridge (bridge.js): its state for Settings, and, on a TV, the asks the app's WebView
  // brings from the bridge swarm (android/tv-bridge.js).
  handle('bridge', async (action, arg) => {
    const { bridge, quic } = ctx;
    if (!bridge) throw fail('badRequest', 'This Torflix has no bridge.');
    if (action === 'status') return { ...bridge.status(), remote: bridge.remote, trackers: bridge.trackers, pipes: bridge.pipes?.ports.size ?? 0, quic: quic?.status() ?? null };
    if (!bridge.remote) throw fail('badRequest', 'That is not a bridge request.');
    if (action === 'answer' && arg && typeof arg === 'object') return bridge.answer(arg);
    if (action === 'fetch' && typeof arg === 'string' && arg.length <= 40) return bridge.fetchAccepted(arg);
    throw fail('badRequest', 'That is not a bridge request.');
  });

  handle('previewFile', async (id, fileIndex) => {
    const e = entryOf(id);
    if (!isInt(fileIndex)) throw fail('invalid', 'Bad file index.');
    const file = engine.file(e, fileIndex);
    const kind = fileKind(file.path);
    const name = file.name;
    if (isImage(file.path)) {
      if (file.length > MAX_IMAGE_PREVIEW) return { kind: null, image: null, text: null, truncated: false, video: null, note: 'Picture too large to preview.' };
      const bytes = await readWhole(file, e);
      const mime = /\.png$/i.test(name) ? 'image/png' : /\.webp$/i.test(name) ? 'image/webp' : /\.gif$/i.test(name) ? 'image/gif' : 'image/jpeg';
      return { kind: 'image', image: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`, text: null, truncated: false, video: null, note: null };
    }
    if (kind === 'subtitle' || (kind === 'document' && /\.(txt|nfo|md|srt|vtt)$/i.test(name))) {
      const end = Math.min(file.length, MAX_TEXT_PREVIEW) - 1;
      if (end < 0) return { kind: 'text', image: null, text: '', truncated: false, video: null, note: null };
      const bytes = await readRange(file, e, 0, end);
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        text = new TextDecoder('windows-1252').decode(bytes);
      }
      return { kind: 'text', image: null, text, truncated: file.length > MAX_TEXT_PREVIEW, video: null, note: null };
    }
    if (kind === 'video' || kind === 'audio') return { kind: null, image: null, text: null, truncated: false, video: null, note: 'Press Play to watch it.' };
    return { kind: null, image: null, text: null, truncated: false, video: null, note: 'No preview for this kind of file.' };
  });

  async function readRange(file, entry, start, end) {
    const torrent = entry.torrent;
    const [a, b] = [Math.floor((file.offset + start) / torrent.pieceLength), Math.floor((file.offset + end) / torrent.pieceLength)];
    torrent.select(a, b, 3);
    try {
      return new Uint8Array(await withTimeout(file.arrayBuffer({ start, end }), 45_000));
    } finally {
      try {
        torrent.deselect(a, b);
      } catch {
        // gone
      }
    }
  }
  function readWhole(file, entry) {
    return readRange(file, entry, 0, file.length - 1);
  }

  return commands;
}

function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new EngineError('timeout', 'The file did not arrive in time.')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
