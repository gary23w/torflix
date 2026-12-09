// SPDX-License-Identifier: MIT OR Apache-2.0

export { FIRST_RELEASE_YEAR } from './release.js';
// Browse handles moving pictures. The other index categories remain available in Search.
export function indexCategoryKind(id) {
  if (!Number.isSafeInteger(id) || id % 1000 !== 0) return null;
  if (id > 3_000_000 && id < 4_000_000) return 'movie';
  if (id > 2_000_000 && id < 3_000_000) return 'tv';
  if (id >= 6_000_000 && id <= 6_004_000) return 'anime';
  return null;
}

export const BROWSE_GENRES = [
  'Action', 'Adventure', 'Animation', 'Biography', 'Comedy', 'Crime', 'Documentary', 'Drama',
  'Family', 'Fantasy', 'Film Noir', 'History', 'Horror', 'Music', 'Musical', 'Mystery',
  'Reality TV', 'Romance', 'Sci-Fi', 'Sport', 'Thriller', 'War', 'Western',
];

export function genreKey(label) {
  return String(label ?? '').toLowerCase().replace(/[-‐‑–]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\b(?:science fiction|sci fi)\b/g, 'sci-fi').replace(/\banimated\b/g, 'animation')
    .replace(/\bbiographical\b/g, 'biography').replace(/\bsports\b/g, 'sport');
}

export function matchesGenre(labels, selected) {
  const term = ' ' + genreKey(selected) + ' ';
  return !selected || labels.some((label) => (' ' + genreKey(label) + ' ').includes(term));
}

export const browseYear = (title) => String(title.catalogueYear || title.meta?.year || title.year || '');

export function matchesBrowseFilters(title, { kind, category, genre, year }) {
  return (!kind || title.kind === kind) && (!category || title.catalogueCategories?.includes(category)) &&
    (!year || browseYear(title) === year) && matchesGenre([...(title.meta?.genres ?? []), ...(title.catalogueGenres ?? [])], genre);
}
