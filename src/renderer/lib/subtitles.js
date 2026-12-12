// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Subtitles in the player: the CC menu's entries, which track to show, and adding cues to a
// text track. Cues arrive as plain text and go through `VTTCue`, never through HTML.

import { cueText, MAX_SUBTITLE_BYTES } from '../../shared/subtitles.js';

export { cueText, cuesToSrt, MAX_SUBTITLE_BYTES } from '../../shared/subtitles.js';

export const SUBTITLE_ACCEPT = '.srt,.vtt,.ass,.ssa';

export const SUBTITLE_STYLE_CHOICES = {
  font: { default: 'Sans-serif', serif: 'Serif', monospace: 'Monospace' },
  size: { small: 'Small', medium: 'Medium', large: 'Large' },
  background: { translucent: 'Translucent', solid: 'Solid', clear: 'None' },
};

const DEFAULT_STYLE = { font: 'default', size: 'medium', background: 'translucent' };

export function subtitleStyle(value) {
  const style = Object.fromEntries(Object.keys(DEFAULT_STYLE).map((key) => {
    const choice = value?.[key];
    return [key, Object.hasOwn(SUBTITLE_STYLE_CHOICES[key], choice) ? choice : DEFAULT_STYLE[key]];
  }));
  style.colour = typeof value?.colour === 'string' && /^#[0-9a-f]{6}$/i.test(value.colour)
    ? value.colour.toLowerCase() : '#ffffff';
  return style;
}

/** The CC menu's entries by source. */
export function subtitleOptions(list, locals, embedded = [], ffmpeg = false) {
  const files = (list?.files ?? []).map((f) => {
    const tooLarge = f.length > MAX_SUBTITLE_BYTES;
    return {
      id: `file:${f.fileIndex}`,
      label: f.label,
      detail: tooLarge ? 'too large to load' : f.label === f.fileName ? null : f.fileName,
      language: f.language ?? '',
      group: f.matched ? 'video' : 'other',
      enabled: !tooLarge,
      forced: f.forced,
    };
  });
  const internal = embedded.map((track) => ({
    id: `embedded:${track.index}`,
    label: track.label,
    detail: !track.text ? 'Image-based subtitles are unsupported' : !ffmpeg ? 'Requires FFmpeg' : null,
    language: track.language,
    group: 'embedded',
    enabled: track.text && ffmpeg,
    forced: track.forced,
  }));
  const loaded = locals.map((l) => ({ id: l.id, label: l.name, detail: 'from this computer', language: '', group: 'local', enabled: true, forced: false }));
  return [...internal, ...files.filter((o) => o.group === 'video'), ...loaded, ...files.filter((o) => o.group === 'other')];
}

export function subtitleGroups(options) {
  const of = (group) => options.filter((o) => o.group === group);
  return [
    { title: 'Embedded in video', options: of('embedded') },
    { title: 'Subtitle files in this torrent', options: of('video') },
    { title: 'Other subtitles in this torrent', options: of('other') },
    { title: 'From this computer', options: of('local') },
  ].filter((g) => g.options.length > 0);
}

let memory = null;

export function rememberSubtitle(option) {
  memory = option === null ? { on: false } : { on: true, language: option.language, label: option.label };
}

export function rememberedSubtitle() {
  return memory;
}

const primary = (tag) => tag.toLowerCase().split('-')[0] ?? '';

function inLanguage(options, language, label) {
  const want = primary(language);
  const same = want
    ? options.filter((o) => primary(o.language) === want)
    : options.filter((o) => label !== undefined && o.label === label);
  // An embedded track can need the whole video before FFmpeg can extract its cues.
  const files = same.filter((o) => o.group !== 'embedded');
  const choices = files.length ? files : same;
  return choices.find((o) => o.label === label) ?? choices.find((o) => !o.forced) ?? choices[0];
}

/** The option to show when a video starts, or null. */
export function initialSubtitle(options, remembered, byDefault, languages) {
  const usable = options.filter((o) => o.enabled && (o.group === 'video' || o.group === 'local' || o.group === 'embedded'));
  if (remembered !== null) {
    if (!remembered.on) return null;
    const same = inLanguage(usable, remembered.language, remembered.label);
    if (same) return same.id;
  }
  if (!byDefault) return null;
  for (const language of languages) {
    const found = inLanguage(usable, language);
    if (found) return found.id;
  }
  return null;
}

/** What the C key switches to. */
export function toggledSubtitle(options, current, last, languages) {
  if (current !== null) return null;
  const enabled = options.filter((o) => o.enabled);
  if (last !== null && enabled.some((o) => o.id === last)) return last;
  const remembered = rememberedSubtitle();
  return (
    initialSubtitle(options, remembered?.on ? remembered : null, true, languages) ??
    enabled.find((o) => o.group === 'video' || o.group === 'local')?.id ??
    enabled[0]?.id ??
    null
  );
}

/**
 * Adds cues to a text track. Each keeps its plain text as `plainText`, which the player's own
 * subtitle layer shows (as text, never as markup).
 */
export function addCues(track, cues) {
  for (const cue of cues) {
    const c = new VTTCue(cue.startMs / 1000, cue.endMs / 1000, cueText(cue.text));
    c.plainText = cue.text;
    track.addCue(c);
  }
  return cues.length;
}

export function checkSubtitleFile(file) {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  if (!SUBTITLE_ACCEPT.split(',').includes(`.${ext}`)) return 'Choose an SRT, WebVTT, ASS, or SSA subtitle file.';
  if (file.size > MAX_SUBTITLE_BYTES) return 'That subtitle file is larger than 5 MiB.';
  return null;
}
