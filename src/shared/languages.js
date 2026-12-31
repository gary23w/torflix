// SPDX-License-Identifier: MIT OR Apache-2.0

const LANGUAGES = {
  ar: ['Arabic', 'ara'],
  zh: ['Chinese', 'chi', 'zho', 'mandarin', 'cantonese'],
  cs: ['Czech', 'ces', 'cze'],
  da: ['Danish', 'dan'],
  nl: ['Dutch', 'dut', 'nld', 'nederlands'],
  en: ['English', 'eng'],
  fi: ['Finnish', 'fin'],
  fr: ['French', 'fra', 'fre', 'francais', 'truefrench', 'vf', 'vff', 'vfq'],
  de: ['German', 'deu', 'ger', 'deutsch'],
  el: ['Greek', 'ell', 'gre'],
  he: ['Hebrew', 'heb'],
  hi: ['Hindi', 'hin'],
  hu: ['Hungarian', 'hun'],
  id: ['Indonesian', 'ind'],
  it: ['Italian', 'ita', 'italiano'],
  ja: ['Japanese', 'jpn'],
  ko: ['Korean', 'kor'],
  no: ['Norwegian', 'nor', 'nob', 'nno', 'nb', 'nn'],
  pl: ['Polish', 'pol', 'polski'],
  pt: ['Portuguese', 'por', 'portugues', 'ptbr'],
  ro: ['Romanian', 'ron', 'rum'],
  ru: ['Russian', 'rus'],
  es: ['Spanish', 'spa', 'esp', 'espanol', 'castellano', 'latino'],
  sv: ['Swedish', 'swe'],
  ta: ['Tamil', 'tam'],
  te: ['Telugu', 'tel'],
  th: ['Thai', 'tha'],
  tr: ['Turkish', 'tur', 'turkce'],
  uk: ['Ukrainian', 'ukr'],
  vi: ['Vietnamese', 'vie'],
};

export const AUDIO_LANGUAGE_CHOICES = Object.entries(LANGUAGES).map(([code, [name]]) => [code, name]);
export const audioLanguageName = (code) => LANGUAGES[code]?.[0];
const aliases = new Map(Object.entries(LANGUAGES).flatMap(([code, names]) =>
  [code, ...names].map((name) => [name.toLowerCase(), code])));

/** Common ISO 639 variants and regional tags refer to the same primary language. */
export function trackLanguage(value) {
  const tag = typeof value === 'string' ? value.trim().toLowerCase().split(/[-_]/)[0] : '';
  return aliases.get(tag) ?? (/^[a-z]{2}$/.test(tag) ? tag : null);
}

const RELEASE_MARKER = /\b(?:19\d{2}|20\d{2}|s\d{1,3}(?:e\d{1,4})?|(?:2160|1080|720|576|480)[pi]|4k|web[ ._-]?dl|webrip|bluray|bdrip|hdtv|dvd(?:rip)?|[xh]26[45]|hevc|av1|mkv|mp4)\b/i;
const AUDIO = /^(?:audio|dub|dubbed|dubbing|lektor)$/;
const SUBTITLE = /^(?:subs?|subbed|subtitles?|hardsubs?|captions?|vost\w*)$/;

/** Reads language tags from release names. Bare words in titles and subtitle tags are not audio evidence. */
export function releaseAudioLanguages(title) {
  if (typeof title !== 'string') return [];
  const text = title.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
    .replaceAll('_', ' ').replace(/\bpt[- ]br\b/g, 'ptbr');
  const marker = text.search(RELEASE_MARKER);
  const languages = new Set();
  const parts = text.split(/(\[[^\]]*\]|\([^)]*\))/);
  let offset = 0;
  let prefix = '';
  for (const part of parts) {
    const tagged = part.startsWith('[') || part.startsWith('(');
    const inReleaseTags = marker >= 0 && offset + part.length > marker;
    const start = !tagged && inReleaseTags ? Math.max(0, marker - offset) : 0;
    const words = part.slice(start).match(/[\p{L}\p{N}]+/gu) ?? [];
    for (let i = 0; i < words.length;) {
      if (!aliases.has(words[i])) { i++; continue; }
      const first = i;
      while (aliases.has(words[i])) i++;
      // A label immediately before a bracket belongs to that group, e.g. Subs:[French].
      const before = words[first - 1] ?? prefix;
      const after = words[i] ?? '';
      const explicit = AUDIO.test(before) || AUDIO.test(after);
      // In "Audio French Subs English" the next label starts a new group.
      const audioPrefix = AUDIO.test(before) && SUBTITLE.test(after) && aliases.has(words[i + 1]);
      if ((SUBTITLE.test(after) && !audioPrefix) || (SUBTITLE.test(before) && !AUDIO.test(after))) continue;
      if (!inReleaseTags && !explicit) continue;
      for (const word of words.slice(first, i)) {
        if (word.length > 2 || explicit || (tagged && words.length === i - first)) languages.add(aliases.get(word));
      }
    }
    prefix = tagged ? '' : words.at(-1) ?? '';
    offset += part.length;
  }
  return [...languages];
}

export function matchesAudioLanguage(result, language) {
  if (!language || ['audio', 'notVideo'].includes(result.quality?.kind)) return true;
  const languages = result.audioLanguages ?? releaseAudioLanguages(result.title);
  return languages.length === 0 || languages.includes(language);
}
