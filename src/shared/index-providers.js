// SPDX-License-Identifier: MIT OR Apache-2.0

export const INDEX_PROVIDERS = [
  { key: 'knaben', name: 'Knaben', location: 'knaben.org' },
  { key: 'thePirateBay', name: 'The Pirate Bay', location: 'apibay.org' },
  { key: 'theRarBg', name: 'The RarBg', location: 'therarbg.com' },
  { key: 'kickassTorrents', name: 'KickassTorrents', location: 'kickasstorrents.xyz' },
  { key: 'knaben1337x', name: '1337x via Knaben', location: 'the 1337x index and feed on Knaben' },
];

export function indexEnabled(search, key) {
  return !key || (search?.[key] ?? (key === 'knaben' || key === 'thePirateBay')) === true;
}

export function indexScope(search) {
  return JSON.stringify([INDEX_PROVIDERS.filter(({ key }) => indexEnabled(search, key)).map(({ key }) => key),
    search?.hideAdult !== false, search?.audioLanguage ?? '']);
}

export const DEFAULT_INDEX_SCOPE = indexScope();
