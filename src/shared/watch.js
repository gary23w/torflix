// SPDX-License-Identifier: MIT OR Apache-2.0
export const RESUME_MARGIN_SECS = 10;

export function resumePosition(item) {
  const position = item?.positionSecs;
  if ((item?.completed && !item.replaying) || !Number.isFinite(position) || position < RESUME_MARGIN_SECS) return null;
  return item.durationSecs > 0 && position > item.durationSecs - RESUME_MARGIN_SECS ? null : position;
}

/** The last playback activity, independent of opening a file or receiving its duration. */
export function watchCheckpoint(item) {
  if (Object.hasOwn(item, 'watchCheckpoint')) return item.watchCheckpoint;
  const { positionSecs, durationSecs, completed, replaying } = item;
  const at = Math.max(
    Number.isSafeInteger(item.watchedAt) ? item.watchedAt : 0,
    (item.lastPlayedAtSecs ?? ((completed || resumePosition(item) !== null) ? item.updatedAtSecs ?? 0 : 0)) * 1000,
  );
  return at > 0 ? { at, positionSecs, durationSecs, completed, replaying } : null;
}

export const fileKey = (item) => item.infoHash.toLowerCase() + ':' + item.fileIndex;

export function mergeLibraryItem(history, download) {
  return { ...history, ...download, episode: download.episode ?? history?.episode };
}
