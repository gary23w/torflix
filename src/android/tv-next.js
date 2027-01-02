// SPDX-License-Identifier: MIT OR Apache-2.0
import { nextInSeries } from '../shared/next-in-series.js';

/** Local commands can return synchronously, unlike the desktop bridge. */
export async function tvNextEpisode(info, commands) {
  if (!info?.episode) return null;
  const next = await nextInSeries(info, {
    titleInfo: async (req) => commands.titleInfo(req),
    offlineItems: async () => commands.offlineItems(),
    libraryItems: async () => commands.libraryItems(),
  });
  if (!next) return null;
  const { episode, req, title, offline } = next;
  const copy = offline ?? await commands.titleEpisode(req, episode.season, episode.episode);
  if (!copy?.source) return null;
  const { source, infoHash, fileIndex, pick } = copy;
  return { title, source, infoHash, fileIndex, pick, episode, offlineOnly: Boolean(offline || copy.offlineOnly) };
}
