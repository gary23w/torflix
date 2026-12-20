// SPDX-License-Identifier: MIT OR Apache-2.0
// The Settings page: playback, storage, bandwidth and seeding, search, network, advanced, about.

import { h, replace } from '../lib/dom.js';
import { formatBytes } from '../../shared/format.js';
import { AUDIO_LANGUAGE_CHOICES } from '../../shared/languages.js';

/** What turning the metadata service back on sets (the main process' default). */
const DEFAULT_META_SERVICE = 'https://torflix-meta.vercel.app';
const DEFAULT_COMMUNITY_SERVICE = 'https://torflix-social.vercel.app';

export class SettingsView {
  constructor(root, { api, onChanged, onError, onCheckUpdates }) {
    this.root = root;
    this.api = api;
    this.onChanged = onChanged;
    this.onError = onError;
    this.onCheckUpdates = onCheckUpdates;
    this.view = null;
    this.info = null;
    this.usage = null;
    /** Sharing to TVs: its name, addresses and any problem (shareStatus). */
    this.share = null;
    this.fieldErrors = new Map();
    this.search = h('input#settings-search', {
      type: 'search',
      placeholder: 'Find a setting',
      autocomplete: 'off',
      oninput: () => this.#findSettings(),
    });
    this.matches = h('p.settings-matches', { role: 'status', hidden: true });
    this.notices = h('div');
    this.sections = h('div.settings-sections');
    replace(this.root, h('section.page.settings-page', { 'aria-labelledby': 'settings-heading' },
      h('header.settings-head', null,
        h('h2#settings-heading', { tabindex: '-1' }, 'Settings'),
        h('label.sr-only', { for: 'settings-search' }, 'Search settings'),
        this.search,
      ),
      this.notices,
      this.matches,
      this.sections,
    ));
    this.render();
  }

  setView(view) {
    this.view = view;
    this.render();
  }

  setShare(status) {
    this.share = status;
    this.render();
  }

  async refresh() {
    try {
      const [view, info] = await Promise.all([this.api.getSettings(), this.info ?? this.api.appInfo()]);
      this.info = info;
      this.view = view;
      this.render();
      [this.usage, this.tools, this.share, this.bridgeStatus] = await Promise.all([this.api.cacheUsage(), this.api.mediaTools().catch(() => null), this.api.shareStatus().catch(() => null), Promise.resolve(this.api.bridge?.('status')).catch(() => null)]);
      this.render();
    } catch (err) {
      this.onError(err);
    }
  }

  async update(patch) {
    try {
      this.fieldErrors.clear();
      this.view = await this.api.updateSettings(patch);
      this.onChanged(this.view);
      if (patch.advanced && 'ffmpegDir' in patch.advanced) {
        this.tools = null;
        this.render();
        this.tools = await this.api.mediaTools().catch(() => null);
      }
      if (patch.network && 'shareOnLan' in patch.network) this.share = await this.api.shareStatus().catch(() => null);
    } catch (err) {
      if (Array.isArray(err.fieldErrors)) for (const fe of err.fieldErrors) this.fieldErrors.set(fe.field, fe.message);
      else this.onError(err);
    }
    this.render();
  }

  /** Under the switch: how a TV finds this device, or why it cannot. */
  #shareStatus(on) {
    const share = this.share;
    const line = (text, cls = 'p.help') => h(cls, { style: { margin: '0.25rem 0 0.5rem', color: 'var(--text-muted)', fontSize: '0.85rem' } }, text);
    if (!on) return null;
    if (!share) return line('Starting…');
    const parts = [];
    if (share.running && share.addresses.length > 0) {
      parts.push(line(`Shared as “${share.name}” (${share.addresses.map((a) => `${a}:${share.port}`).join(', ')}). On the Apple TV, open VLC, go to Local Network, and choose “${share.name}”.`));
    }
    if (share.error) parts.push(h('div.notice', null, share.error));
    // The system asks once whether Torflix may take connections; refused, no TV reaches it.
    parts.push(h('p.help.desktop-only', { style: { margin: '0 0 0.5rem', color: 'var(--text-muted)', fontSize: '0.85rem' } }, 'The first time, your computer may ask whether Torflix may accept connections: allow it, on the kind of network your TV is on.'));
    return parts;
  }

  #findSettings() {
    if (!this.view) return;
    const synonyms = { freezing: 'switch', buffering: 'switch', sound: 'audio' };
    const terms = this.search.value.toLowerCase().trim().split(/\s+/).filter(Boolean)
      .map((word) => Object.hasOwn(synonyms, word) ? synonyms[word] : word);
    const searching = terms.length > 0;
    const tv = document.documentElement.classList.contains('tv');
    let count = 0;
    for (const section of this.sections.children) {
      const rows = [...section.querySelectorAll('.field')];
      const title = section.querySelector('h3').textContent;
      const matches = (text) => terms.every((word) => text.toLowerCase().includes(word));
      let visible = 0;
      for (const row of rows) {
        const shown = !(tv && row.classList.contains('desktop-only')) && matches(title + ' ' + row.textContent);
        row.hidden = searching && !shown;
        row.classList.toggle('settings-match', searching && shown);
        if (shown) visible++;
      }
      if (!rows.length && matches(section.textContent)) visible = 1;
      section.hidden = searching && visible === 0;
      count += visible;
    }
    this.matches.hidden = !searching;
    this.matches.textContent = count ? `${count} ${count === 1 ? 'match' : 'matches'}` : 'No settings match';
  }

  render() {
    if (!this.view) return replace(this.sections, h('p.empty', null, 'Loading…'));
    const s = this.view.settings;
    const onComputer = this.api.platform === 'desktop' || this.api.platform === undefined || this.api.platform === null;
    const onTv = this.api.platform === 'android-tv';
    const err = (field) => (this.fieldErrors.has(field) ? h('span.error', null, this.fieldErrors.get(field)) : null);

    const toggle = (field, label, help, value, onchange) =>
      h(
        'div.field',
        null,
        h('span.label', null, label),
        help ? h('span.help', null, help) : null,
        h('span.control', null, h('label.toggle', null, h('input', { type: 'checkbox', checked: value, disabled: this.view.lockedFields?.includes(field) ?? false, 'aria-label': label, onchange: (e) => onchange(e.target.checked) }), h('span.track'))),
        err(field),
      );
    const number = (field, label, help, value, { min, max, step = 1, unit = '', blankMeans = null, onchange }) => {
      const input = h('input', {
        type: 'number',
        min,
        max,
        step,
        value: value === null ? '' : String(value),
        placeholder: blankMeans ?? '',
        'aria-label': label,
        onchange: (e) => {
          const raw = e.target.value.trim();
          if (raw === '' && blankMeans !== null) return onchange(null);
          const n = Number(raw);
          if (Number.isFinite(n)) onchange(n);
        },
      });
      return h('div.field', null, h('span.label', null, label), help ? h('span.help', null, help) : null, h('span.control', null, input, unit ? h('span.muted', null, unit) : null), err(field));
    };
    const select = (field, label, help, value, options, onchange) =>
      h(
        'div.field',
        null,
        h('span.label', null, label),
        help ? h('span.help', null, help) : null,
        h(
          'span.control',
          null,
          h(
            'select',
            { 'aria-label': label, onchange: (e) => onchange(e.target.value) },
            options.map(([v, text]) => h('option', { value: v, selected: String(value) === v }, text)),
          ),
        ),
        err(field),
      );
    const section = (title, ...children) => h('section.settings-section', null, h('h3', null, title), children);

    const warnings = this.view.warnings.length > 0 ? h('div.notice', null, this.view.warnings.map((w) => h('div', null, w))) : null;
    const restart = this.view.restartRequired.length > 0 ? h('div.notice', null, 'Some changes apply after Torflix restarts: ', this.view.restartRequired.join(', ')) : null;
    const usage = this.usage;

    replace(this.notices, warnings, restart);
    replace(
      this.sections,
      [
        section(
          'Playback',
          select('playback.defaultSpeed', 'Default speed', 'Speed new videos start at.', s.playback.defaultSpeed, [['0.75', '0.75×'], ['1', '1×'], ['1.25', '1.25×'], ['1.5', '1.5×'], ['1.75', '1.75×'], ['2', '2×'], ['2.5', '2.5×'], ['3', '3×']], (v) => this.update({ playback: { defaultSpeed: Number(v) } })),
          toggle('playback.resumePosition', 'Resume where you left off', 'Reopening an unfinished video offers to continue from its last position.', s.playback.resumePosition, (v) => this.update({ playback: { resumePosition: v } })),
          toggle('playback.subtitlesByDefault', 'Subtitles on by default', 'Turn on subtitles in your language when a video has them.', s.playback.subtitlesByDefault, (v) => this.update({ playback: { subtitlesByDefault: v } })),
          toggle(
            'playback.prebufferTitles',
            'Buffer a preview when opening a title',
            'Fetch the start of the first available copy when its title opens.',
            s.playback.prebufferTitles,
            (v) => this.update({ playback: { prebufferTitles: v } }),
          ),
          toggle('playback.switchDeadCopies', 'Switch to another copy when one sends nothing', 'If a torrent sends no data within 20 seconds of Play, the next copy of the same film or episode plays instead. A toast offers to go back.', s.playback.switchDeadCopies, (v) => this.update({ playback: { switchDeadCopies: v } })),
        ),
        section(
          'Storage',
          h(
            'div.field.block.desktop-only',
            null,
            h('span.label', null, 'Download folder'),
            h('span.help', null, 'Where videos are stored while they play and after. A change applies after a restart.'),
            h(
              'span.control',
              null,
              h('span.path', null, s.storage.downloadDir ?? this.view.defaultDownloadDir),
              h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  onclick: async () => {
                    const dir = await this.api.chooseDownloadDir().catch(this.onError);
                    if (dir) this.update({ storage: { downloadDir: dir } });
                  },
                },
                'Choose…',
              ),
              s.storage.downloadDir ? h('button.btn.secondary.small', { type: 'button', onclick: () => this.update({ storage: { downloadDir: null } }) }, 'Use default') : null,
              h('button.btn.secondary.small', { type: 'button', onclick: () => this.api.openDownloadDir().catch(this.onError) }, 'Show folder'),
            ),
            err('storage.downloadDir'),
          ),
          number('storage.cacheLimitGb', 'Cache size limit', 'Oldest finished, unqueued downloads are removed when the folder grows past this.', s.storage.cacheLimitGb, { min: 1, max: 100000, unit: 'GB', blankMeans: 'unlimited', onchange: (v) => this.update({ storage: { cacheLimitGb: v } }) }),
          number('storage.cleanupAfterDays', 'Remove downloads after', 'Finished, unqueued downloads older than this are removed.', s.storage.cleanupAfterDays, { min: 1, max: 3650, unit: 'days', blankMeans: 'never', onchange: (v) => this.update({ storage: { cleanupAfterDays: v } }) }),
          h(
            'div.field',
            null,
            h('span.label', null, 'Space used'),
            h('span.help', null, usage ? `${formatBytes(usage.bytes)} in ${usage.files} files${usage.complete ? '' : ' (at least)'} · ${formatBytes(usage.reclaimableBytes)} in ${usage.reclaimableDownloads} finished, unqueued downloads can be cleared.` : 'Measuring…'),
            h(
              'span.control',
              null,
              h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  disabled: !usage || usage.reclaimableDownloads === 0,
                  onclick: async () => {
                    const r = await this.api.clearCache().catch(this.onError);
                    if (r) this.onChanged(this.view, `Cleared ${formatBytes(r.removedBytes)} in ${r.removedDownloads} downloads.`);
                    this.usage = await this.api.cacheUsage().catch(() => null);
                    this.render();
                  },
                },
                'Clear now',
              ),
            ),
          ),
        ),
        section(
          'Bandwidth and seeding',
          number('bandwidth.downloadLimitKib', 'Download limit', 'For every torrent together; 0 means unlimited.', s.bandwidth.downloadLimitKib, { min: 0, max: 1048576, unit: 'KiB/s', onchange: (v) => this.update({ bandwidth: { downloadLimitKib: v } }) }),
          number('bandwidth.uploadLimitKib', 'Upload limit', 'For every torrent together; 0 means unlimited.', s.bandwidth.uploadLimitKib, { min: 0, max: 1048576, unit: 'KiB/s', onchange: (v) => this.update({ bandwidth: { uploadLimitKib: v } }) }),
          number('bandwidth.peerLimit', 'Peers', 'Most connected peers at once.', s.bandwidth.peerLimit, { min: 5, max: 500, onchange: (v) => this.update({ bandwidth: { peerLimit: v } }) }),
          toggle('bandwidth.seedAfterWatching', 'Keep sharing after watching', 'Off: a torrent stops uploading as soon as nothing is playing it. On: keep uploading to other peers after watching, until the targets below.', s.bandwidth.seedAfterWatching, (v) => this.update({ bandwidth: { seedAfterWatching: v } })),
          number('bandwidth.seedRatioTarget', 'Stop at ratio', 'Uploaded ÷ downloaded; 0 keeps sharing while Torflix runs.', s.bandwidth.seedRatioTarget, { min: 0, max: 100, step: 0.5, onchange: (v) => this.update({ bandwidth: { seedRatioTarget: v } }) }),
          number('bandwidth.seedTimeLimitMinutes', 'Stop after', 'Minutes of sharing after a download finished; 0 for no time limit.', s.bandwidth.seedTimeLimitMinutes, { min: 0, max: 525600, unit: 'min', onchange: (v) => this.update({ bandwidth: { seedTimeLimitMinutes: v } }) }),
        ),
        section(
          'Search',
          h('p.help', { style: { margin: '0 0 0.5rem', color: 'var(--text-muted)', fontSize: '0.85rem' } }, this.api.platform === 'web'
            ? 'The metadata service passes search terms to Knaben and The Pirate Bay.'
            : 'Searches go from this device straight to Knaben (api.knaben.org), The Pirate Bay (apibay.org) and any other enabled indexes, which see your search terms and IP address. Pasting a magnet link needs nothing but the swarm.'),
          this.api.platform !== 'web' ? [
            toggle('search.theRarBg', 'Search The RarBg', 'Include results from therarbg.com.', s.search.theRarBg, (v) => this.update({ search: { theRarBg: v } })),
            toggle('search.kickassTorrents', 'Search KickassTorrents', 'Include results from kickasstorrents.xyz.', s.search.kickassTorrents, (v) => this.update({ search: { kickassTorrents: v } })),
            toggle('search.knaben1337x', 'Search 1337x via Knaben', 'Include magnet links from the 1337x feed on rss.knaben.org.', s.search.knaben1337x, (v) => this.update({ search: { knaben1337x: v } })),
          ] : null,
          toggle('search.hideAdult', 'Hide adult categories', this.view.lockedFields?.includes('search.hideAdult') ? 'Adult categories stay hidden in this edition.' : null, s.search.hideAdult, (v) => this.update({ search: { hideAdult: v } })),
          select('search.audioLanguage', 'Preferred audio language',
            'Hide videos explicitly tagged with other audio languages only. Search keeps videos whose release names give no audio language.',
            s.search.audioLanguage ?? '', [['', 'Any language'], ...AUDIO_LANGUAGE_CHOICES], (v) => this.update({ search: { audioLanguage: v } })),
          toggle('search.preloadTopResult', 'Preload the best pick', 'Fetch the start of the best search result, and of the title opened on Browse, so Play starts at once. Uses your connection for videos you may not watch; never uploaded, deleted if unused.', s.search.preloadTopResult, (v) => this.update({ search: { preloadTopResult: v } })),
          toggle('search.prefetchResults', 'Fetch details and pictures from results', 'Joins the swarms of the results on screen for their file lists and a picture from inside each torrent. Posters from TVmaze and Wikipedia show either way.', s.search.prefetchResults, (v) => this.update({ search: { prefetchResults: v } })),
          number('search.resultsPerSearch', 'Results per search', null, s.search.resultsPerSearch, { min: 10, max: 500, onchange: (v) => this.update({ search: { resultsPerSearch: v } }) }),
        ),
        section(
          'Share to TVs',
          toggle(
            'network.shareOnLan',
            'Share to TVs on this network',
            'VLC on an Apple TV, and other UPnP and DLNA players on your network, find Torflix and play from it: Continue watching, Recently played, Playing now and the Browse rows. Videos download here while they play, one at a time.',
            s.network.shareOnLan,
            (v) => this.update({ network: { shareOnLan: v } }),
          ),
          this.#shareStatus(s.network.shareOnLan),
        ),
        section(
          'Network',
          h(
            'div.notice',
            null,
            'This build connects directly. Keep a VPN app connected at the system level if you want your address hidden from peers; the built-in WireGuard tunnel and SOCKS5 modes of the original app are not part of this Electron rebuild.',
          ),
          toggle('network.incomingPeers.enabled', 'Incoming peer connections', 'Listen on a fixed port for more peers and better uploads. Applies after a restart.', s.network.incomingPeers.enabled, (v) => this.update({ network: { incomingPeers: { enabled: v } } })),
          number('network.incomingPeers.port', 'Port', '1024–65535, or 0 for a random port each run.', s.network.incomingPeers.port, { min: 0, max: 65535, onchange: (v) => this.update({ network: { incomingPeers: { port: v } } }) }),
          toggle('network.incomingPeers.upnp', 'Map the port with UPnP / NAT-PMP', 'Ask the router to forward the port.', s.network.incomingPeers.upnp, (v) => this.update({ network: { incomingPeers: { upnp: v } } })),
        ),
        section(
          'Browse',
          h('p.help', { style: { margin: '0 0 0.5rem', color: 'var(--text-muted)', fontSize: '0.85rem' } }, 'Browse ranks films and series by their seeders on the public index. Posters and information come from Wikipedia and Wikidata (films) and TVmaze (series), which see the titles asked for; none needs a key or an account.'),
          toggle('browse.enabled', 'Browse page', 'Read the index for the best-seeded films and series.', s.browse.enabled, (v) => this.update({ browse: { enabled: v } })),
          toggle('browse.fetchInfo', 'Posters and information', 'Look up the titles on Browse and in search results.', s.browse.fetchInfo, (v) => this.update({ browse: { fetchInfo: v } })),
          toggle(
            'browse.metaService',
            'Through the Torflix metadata service',
            'Faster, and kind to the sources: every Torflix user shares one cached answer per title. The service (torflix-meta.vercel.app, open source, keeps no logs of its own) sees the titles asked for. Off: Torflix asks the sources itself.',
            Boolean(s.browse.metaService),
            (v) => this.update({ browse: { metaService: v ? DEFAULT_META_SERVICE : '' } }),
          ),
          h(
            'div.field',
            null,
            h('span.label', null, 'Country'),
            h('span.help', null, 'For today’s streaming and TV schedules (two-letter code).'),
            h(
              'span.control',
              null,
              h('input', {
                type: 'text',
                value: s.browse.region,
                maxlength: '2',
                style: { width: '4.5rem', textTransform: 'uppercase' },
                'aria-label': 'Country',
                onchange: (e) => this.update({ browse: { region: e.target.value.trim().toUpperCase() } }),
              }),
            ),
            err('browse.region'),
          ),
        ),
        onComputer || onTv
          ? section(
              'Bridge',
              toggle('bridge.enabled', 'Fetch for people watching in a browser', `Torflix in a browser tab cannot reach ordinary peers. On: when a member of Torflix Social asks, this ${onTv ? 'TV' : 'computer'} fetches the torrent they chose from the ordinary swarm and passes it to their tab, then keeps sharing it. Your connection downloads and uploads what they chose, within the allowances below; blocked torrents are refused. Off: it shares only what you watched yourself.`, s.bridge.enabled, (v) => this.update({ bridge: { enabled: v } })),
              number('bridge.dailyGb', 'Fetch at most', 'For everyone together, each day.', s.bridge.dailyGb, { min: 1, max: 1000, unit: 'GB a day', onchange: (v) => this.update({ bridge: { dailyGb: v } }) }),
              number('bridge.memberGb', 'For one member', 'Each day.', s.bridge.memberGb, { min: 1, max: 1000, unit: 'GB a day', onchange: (v) => this.update({ bridge: { memberGb: v } }) }),
              number('bridge.diskGb', 'Keep at most', 'Of what was fetched for others; the one unused longest is deleted first.', s.bridge.diskGb, { min: 1, max: 10000, unit: 'GB', onchange: (v) => this.update({ bridge: { diskGb: v } }) }),
              onComputer ? toggle('bridge.quic', 'Also listen over QUIC', `Tabs that are told of this computer connect to it directly, on the UDP port below, with no tracker in between. It is told of only while your router lets that port through. ${quicLine(this.bridgeStatus?.quic)}`, s.bridge.quic, (v) => this.update({ bridge: { quic: v } })) : null,
              onComputer ? number('bridge.quicPort', 'QUIC port', 'UDP.', s.bridge.quicPort, { min: 1024, max: 65535, unit: '', onchange: (v) => this.update({ bridge: { quicPort: v } }) }) : null,
            )
          : null,
        // An edition without Social (STORE_LOCKS) has no switch to show.
        this.view.lockedFields?.includes('community.service')
          ? null
          : section(
              'Social',
              toggle(
                'community.service',
                'Torflix Social',
                'Members post torrents, review films and series, and like, comment on and repost each other’s posts. An account is a Solana wallet address. The service (torflix-social.vercel.app, open source) sees a member’s address and what they do there; it is asked nothing until you make an account. Off: the Social page, its row on Browse and the reviews on title pages are gone.',
                Boolean(s.community.service),
                (v) => this.update({ community: { service: v ? DEFAULT_COMMUNITY_SERVICE : '' } }),
              ),
            ),
        section(
          'Advanced',
          this.api.platform === 'web'
            ? h(
                'div.field.block',
                null,
                h('span.label', null, 'Dolby and DTS audio'),
                h(
                  'span.help',
                  null,
                  'Many releases carry Dolby Digital, Dolby Digital Plus, TrueHD or DTS audio, which browsers cannot decode. ',
                  this.tools?.ffmpeg
                    ? `This site converts that audio in your browser as the video plays, with FFmpeg's decoders (version ${this.tools.version}). `
                    : 'This site was built without its audio converter, so those videos are silent. ',
                  h('a', { href: '../licenses.html', target: '_blank', rel: 'noopener' }, 'Licences'),
                ),
              )
            : h(
            'div.field.block.desktop-only',
            null,
            h('span.label', null, 'FFmpeg (for Dolby and DTS audio)'),
            h(
              'span.help',
              null,
              'Many releases carry Dolby Digital, Dolby Digital Plus, TrueHD or DTS audio, which the built-in player cannot decode. With FFmpeg, Torflix converts that audio as the video plays; without it those videos are silent. Optional; Torflix never downloads it. ',
              this.tools === undefined || this.tools === null
                ? 'Looking for FFmpeg…'
                : this.tools.ffmpeg && this.tools.ffprobe
                  ? `Found${this.tools.version ? ` (version ${this.tools.version})` : ''}: ${this.tools.ffmpeg}`
                  : this.tools.ffmpeg
                    ? 'FFmpeg found, but not ffprobe next to it.'
                    : 'Not found. Install it (for example: winget install Gyan.FFmpeg) or choose its folder.',
            ),
            h(
              'span.control',
              null,
              s.advanced.ffmpegDir ? h('span.path', null, s.advanced.ffmpegDir) : h('span.muted', { style: { fontSize: '0.85rem' } }, 'Looking on PATH'),
              h(
                'button.btn.secondary.small',
                {
                  type: 'button',
                  onclick: async () => {
                    const dir = await this.api.chooseFfmpegDir().catch(this.onError);
                    if (dir) this.update({ advanced: { ffmpegDir: dir } });
                  },
                },
                'Choose folder…',
              ),
              s.advanced.ffmpegDir ? h('button.btn.secondary.small', { type: 'button', onclick: () => this.update({ advanced: { ffmpegDir: null } }) }, 'Use PATH') : null,
            ),
            err('advanced.ffmpegDir'),
          ),
          toggle('advanced.debugOverlay', 'Debug overlay', 'Allow the D key to show live download details and a piece map over the video.', s.advanced.debugOverlay, (v) => this.update({ advanced: { debugOverlay: v } })),
        ),
        section(
          'About',
          this.onCheckUpdates ? h('div.field', null,
            h('span.label', null, 'Software updates'),
            h('button.btn.secondary.small', { type: 'button', onclick: this.onCheckUpdates }, 'Check for updates')) : null,
          h(
            'div.about',
            null,
            h(
              'dl',
              null,
              h('dt', null, 'Torflix'),
              h('dd', null, `${this.info?.version ?? ''} (Electron)`),
              h('dt', null, 'License'),
              h('dd', null, 'MIT OR Apache-2.0'),
              h('dt', null, 'Engine'),
              h('dd', null, 'WebTorrent'),
              h('dt', null, 'Runtime'),
              h('dd', null, this.info ? `Electron ${this.info.electron} · Chromium ${this.info.chrome} · Node ${this.info.node}` : ''),
              h('dt', null, 'Telemetry'),
              h('dd', null, 'none'),
            ),
          ),
        ),
      ],
    );
    this.#findSettings();
  }
}

/** What the bridge's QUIC listener is doing, in a sentence for Settings. */
function quicLine(quic) {
  if (!quic) return '';
  if (quic.listening) return quic.announced ? `Listening on UDP ${quic.port}; tabs are told of it.` : `Listening on UDP ${quic.port}; your router did not let the port through, so tabs are not told of it.`;
  if (quic.why === 'unavailable') return 'Not available in this build of Torflix.';
  if (quic.why === 'port') return 'The port is in use: choose another.';
  return '';
}
