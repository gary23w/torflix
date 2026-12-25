// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The pieces Browse and title pages share: a title's poster card, and one torrent of a title
// as a line with Play.

import { h, icon, ICONS, replace, setIfChanged } from '../lib/dom.js';
import { formatBytes } from '../../shared/format.js';

/** A title's poster card; a click, Enter or the remote's OK opens it. */
export function posterCard(t, { onOpen }) {
  const card = h(
    'li.poster-card',
    {
      tabindex: '0',
      role: 'button',
      dataset: { key: t.key },
      'aria-label': `${t.title}${t.year ? ` (${t.year})` : ''}`,
      onclick: () => onOpen(t),
      onkeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(t);
        }
      },
    },
    h('div.poster'),
    h('div.card-caption', null, h('span.card-title', null, t.title), h('span.card-sub')),
  );
  fillCard(card, t);
  return card;
}

/** Fills (or refills, as information arrives) a card's poster and caption. */
export function fillCard(card, t) {
  const poster = card.querySelector('.poster');
  const sub = card.querySelector('.card-sub');
  const title = card.querySelector('.card-title');
  setIfChanged(title, 'textContent', t.meta?.title ?? t.title);
  if (t.meta?.poster) {
    const image = poster.querySelector('img');
    if (!image) {
      replace(poster, h('img', { src: t.meta.poster, alt: '', loading: 'lazy', decoding: 'async' }));
      poster.classList.remove('text');
    } else if (image.getAttribute('src') !== t.meta.poster) {
      image.setAttribute('src', t.meta.poster);
    }
  } else {
    const fallback = poster.querySelector('.poster-text');
    const year = t.year ? String(t.year) : '';
    if (fallback) {
      setIfChanged(fallback, 'textContent', t.title);
      setIfChanged(poster.querySelector('.poster-year'), 'textContent', year);
    } else {
      replace(poster, h('span.poster-text', null, t.title), h('span.poster-year', null, year));
      poster.classList.add('text');
      poster.style.setProperty('--hue', String(hueOf(t.key ?? t.title)));
    }
  }
  const bits = [];
  if (t.year) bits.push(String(t.year));
  if (t.seeders !== null && t.seeders !== undefined) bits.push(`${t.seeders} seeders`);
  else if (t.scheduled?.airtime) bits.push(`${t.scheduled.airtime}${t.meta?.network ? ` · ${t.meta.network}` : ''}`);
  if (t.best?.quality?.label) bits.push(t.best.quality.label.split(' ')[0]);
  if (t.meta?.rating) bits.push(`★ ${t.meta.rating.toFixed(1)}`);
  setIfChanged(sub, 'textContent', bits.join(' · '));
  const badge = card.querySelector('.card-badge');
  if (t.scheduled) {
    const label = t.scheduled.number ? `S${t.scheduled.season} E${t.scheduled.number}` : 'Today';
    if (badge) setIfChanged(badge, 'textContent', label);
    else card.append(h('span.card-badge.soft', null, label));
  } else badge?.remove();
}

/** A card's place in a top-ten row, shown large on its poster. */
export function rankCard(card, rank) {
  card.querySelector('.poster').dataset.rank = String(rank);
  card.setAttribute('aria-label', `${rank}. ${card.getAttribute('aria-label')}`);
}

/** A colour for a title with no poster, the same every time. */
export function hueOf(text) {
  let n = 0;
  for (const ch of String(text)) n = (n * 31 + ch.codePointAt(0)) % 360;
  return n;
}

/** One torrent of a title, with fields arranged for comparing releases. */
export function torrentLine(tor, { onPlay, onDownload, playLabel = 'Play', scopeLabel }) {
  const quality = [tor.quality?.label, tor.quality?.codec].filter(Boolean).join(' · ') || 'Quality unknown';
  const stat = (label, value) => h('div', null, h('dt', null, label), h('dd', null, value));
  return h(
    'li.torrent-line',
    { dataset: { key: tor.key ?? tor.infoHash ?? tor.link } },
    h('div.copy-release', null,
      h('p.copy-name', null, tor.title),
      h('div.copy-details', null,
        scopeLabel ? h('span.copy-scope', null, scopeLabel) : null,
        h('span.copy-quality', null, quality),
        h('span.copy-source', null, tor.indexers?.join(', ') || 'Source unknown'),
      ),
    ),
    h('dl.copy-stats', null,
      stat('Size', tor.sizeBytes > 0 ? formatBytes(tor.sizeBytes) : 'Unknown'),
      stat('Seeds', tor.seeders?.toLocaleString() ?? 'Unknown'),
    ),
    h('div.actions', null,
      h('button.btn.primary', { type: 'button', onclick: () => onPlay(tor) }, icon(playLabel === 'Play' ? ICONS.play : ICONS.files, { size: 16 }), playLabel),
      onDownload ? h('button.btn', { type: 'button', onclick: () => onDownload(tor) }, icon(ICONS.download, { size: 16 }), 'Download') : null,
    ),
  );
}
