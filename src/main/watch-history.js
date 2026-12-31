// SPDX-License-Identifier: MIT OR Apache-2.0
// The portable part of watch history. Sources and storage stay in the local library.

import { watchedRelease } from '../shared/copies.js';
import { fileKind } from '../shared/files.js';
import { tvmazeIdOf } from '../shared/meta/tvmaze.js';
import { FIRST_RELEASE_YEAR, titleKey } from '../shared/release.js';
import { fileKey, RESUME_MARGIN_SECS, watchCheckpoint } from '../shared/watch.js';

export const MAX_WATCH_RECORDS = 2000;

function watchTitle(release) {
  const { kind, title, year, season, episode, tvmazeId } = release ?? {};
  if (kind !== 'movie' && kind !== 'tv') return null;
  if (typeof title !== 'string' || title.length > 300 || !titleKey(title) || /[\u0000-\u001f\u007f]/.test(title)) return null;
  const dated = Number.isInteger(year) && year >= FIRST_RELEASE_YEAR && year < 2100 ? year : null;
  if (kind === 'movie') return { kind, title, year: dated };
  if (!Number.isInteger(season) || season < 0 || season >= 200 ||
      !Number.isInteger(episode) || episode < 0 || episode >= 5000) return null;
  return { kind, title, year: dated, season, episode, tvmazeId: tvmazeIdOf({ tvmazeId }) };
}

function fromLibrary(item) {
  const kind = item.mediaKind ?? fileKind(item.filePath ?? item.title ?? '');
  const release = watchedRelease(item);
  if (kind === 'audio' || !release) return null;
  if (release.kind === 'unknown' && kind === 'video') release.kind = 'movie';
  return watchTitle(release);
}

export function watchRecord(record) {
  const release = watchTitle(record?.release);
  if (!release || !Number.isSafeInteger(record.at) || record.at <= 0 ||
      !Number.isFinite(record.positionSecs) || record.positionSecs < 0) return null;
  const durationSecs = Number.isFinite(record.durationSecs) && record.durationSecs > 0 ? record.durationSecs : null;
  return {
    release, at: record.at,
    positionSecs: Math.floor(durationSecs ? Math.min(durationSecs, record.positionSecs) : record.positionSecs),
    durationSecs: durationSecs === null ? null : Math.ceil(durationSecs),
    completed: record.completed === true,
    replaying: record.completed === true && record.replaying === true,
  };
}

const byName = (release) => release.kind + ':' + titleKey(release.title);

/** Resolve legacy records without an edition only when the available identities agree. */
function editionKey(releases) {
  const years = new Map();
  const ids = new Map();
  const add = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  };
  for (const release of releases) {
    const name = byName(release);
    if (release.year !== null) add(years, name, release.year);
    if (release.tvmazeId) add(ids, name + ':' + (release.year ?? ''), release.tvmazeId);
  }
  const unique = (choices) => choices?.size === 1 ? choices.values().next().value : null;
  return (release) => {
    const name = byName(release);
    const year = release.year ?? unique(years.get(name));
    const named = name + ':' + (year ?? '');
    if (release.kind === 'movie') return named;
    const id = release.tvmazeId ?? unique(ids.get(named));
    return (id ? 'tvmaze:' + id : named) + ':S' + release.season + 'E' + release.episode;
  };
}

export function localWatchSnapshot(items) {
  const records = [];
  for (const item of items) {
    const checkpoint = watchCheckpoint(item);
    if (!checkpoint) continue;
    const record = watchRecord({ ...checkpoint, release: fromLibrary(item) });
    if (record) records.push(record);
  }
  records.sort((a, b) => b.at - a.at);
  const key = editionKey(records.map((row) => row.release));
  const selected = new Map();
  for (const row of records) {
    const id = key(row.release);
    const latest = selected.get(id);
    if (!latest) selected.set(id, row);
    // A rewatch can be on a different copy of the same title or episode.
    else if (row.completed && !latest.completed) selected.set(id, { ...latest, completed: true, replaying: true });
  }
  return [...selected.values()].slice(0, MAX_WATCH_RECORDS);
}

/** Overlay portable checkpoints only for titles received from the other device. */
export function syncedWatchHistory(items, remote, preferRemoteOnTie, downloads = []) {
  if (!remote.length) return items;
  const local = items.map((item) => ({ item, release: fromLibrary(item), checkpoint: watchCheckpoint(item) }));
  // A completed download can replace the selected library source. Reuse timing
  // only from that exact file, since another cut may have a different runtime.
  const byFile = new Map();
  if (downloads.length) {
    for (const row of local) if (row.item.infoHash) byFile.set(fileKey(row.item), row);
  }
  const ready = downloads.filter((item) => item.progress?.state === 'complete' && item.source)
    .map((item) => {
      const match = item.infoHash && byFile.get(fileKey(item));
      return { item, release: fromLibrary(item), offlineOnly: true, checkpoint: match?.checkpoint, durationSecs: match?.item.durationSecs };
    }).filter((row) => row.release);
  const key = editionKey([...local, ...ready, ...remote].map((row) => row.release).filter(Boolean));
  const shared = new Map();
  for (const record of remote) {
    const id = key(record.release);
    const group = shared.get(id);
    if (!group) shared.set(id, { best: record, peer: record, source: null, at: -1, remote: true, completed: record.completed });
    else {
      group.completed ||= record.completed;
      if (record.at > group.best.at) group.best = group.peer = record;
    }
  }
  const history = [];
  for (const { item, release, checkpoint } of local) {
    const group = release && shared.get(key(release));
    if (!group) {
      history.push(item);
      continue;
    }
    const at = checkpoint?.at ?? 0;
    group.completed ||= checkpoint?.completed === true;
    if (item.source && at > group.at) {
      group.source = { item, release, checkpoint };
      group.at = at;
    }
    const best = group.best;
    // Keep a credible local position when a peer reports activity in the future.
    // Ordinary rewinds still follow the newest checkpoint, not the furthest.
    const ahead = group.remote && best.at > Date.now() + 120_000;
    if (checkpoint && (ahead || at > best.at || (at === best.at && group.remote && !preferRemoteOnTie))) {
      group.best = { ...checkpoint, release };
      group.remote = false;
    }
  }
  for (const row of ready) {
    const group = shared.get(key(row.release));
    if (group && !group.source?.offlineOnly) group.source = row;
  }
  for (const { best, peer, source, completed } of shared.values()) {
    const duration = source?.item.durationSecs || source?.durationSecs || source?.checkpoint?.durationSecs;
    const tooLate = (row) => duration > 0 && row.positionSecs > duration - RESUME_MARGIN_SECS;
    const finished = (row) => row.completed && !row.replaying;
    let selected = best;
    if (tooLate(best) && !finished(best)) {
      const fallback = source?.checkpoint;
      selected = fallback && (finished(fallback) || fallback.positionSecs <= duration)
        ? { ...fallback, release: source.release }
        : { ...best, positionSecs: 0 };
    }
    const { release, at, ...progress } = selected;
    if (duration > 0) {
      progress.durationSecs = duration;
      if (finished(progress)) progress.positionSecs = duration;
    }
    const identity = { ...release, year: release.year ?? source?.release.year ?? null };
    if (identity.kind === 'tv') identity.tvmazeId ??= source?.release.tvmazeId ?? null;
    history.push({
      ...source?.item, ...progress, title: source?.item.title ?? release.title,
      completed, replaying: progress.replaying === true || (completed && !progress.completed),
      peerPositionSecs: finished(peer) || tooLate(peer) ? null : peer.positionSecs,
      watchRelease: identity, syncedAt: at, canReopen: Boolean(source),
      offlineOnly: source?.offlineOnly === true,
      updatedAtSecs: Math.floor(at / 1000), lastPlayedAtSecs: Math.floor(at / 1000),
    });
  }
  return history.sort((a, b) => (b.syncedAt ?? watchCheckpoint(b)?.at ?? 0) - (a.syncedAt ?? watchCheckpoint(a)?.at ?? 0));
}
