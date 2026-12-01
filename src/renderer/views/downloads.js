// SPDX-License-Identifier: MIT OR Apache-2.0

import { h, replace, setIfChanged } from '../lib/dom.js';
import { episodeLabel, episodeTag } from '../../shared/episodes.js';
import { formatBytes } from '../../shared/format.js';

const STORAGE_REFRESH_MS = 15_000;
const FILTERS = [['all', 'All'], ['active', 'In progress'], ['ready', 'Ready offline'], ['failed', 'Needs attention']];

function statusText(progress, total, percent) {
  if (!progress) return 'Checking file…';
  if (progress.state === 'complete') return 'Ready offline';
  if (progress.state === 'saving') return 'Saving download…';
  if (progress.state === 'savingFailed') return 'Could not save download status. Retrying automatically.';
  if (progress.waitReason === 'expired') return 'Expired';
  if (progress.waitReason === 'storage') return 'Waiting for free space';
  if (progress.waitReason === 'playback') return 'Waiting for playback to buffer';
  if (progress.waitReason === 'limit') return 'Waiting for a download slot';
  if (progress.state === 'failed') {
    if (progress.retry === false) return progress.error || 'This download could not continue.';
    return progress.error ? progress.error + ' Retrying automatically.' : 'Could not connect. Retrying automatically.';
  }
  if (progress.state === 'starting') return 'Checking file…';
  if (progress.state === 'connecting') return 'Waiting for peers';
  if (progress.state === 'queued') return 'Queued';
  return total > 0 ? percent + '% · ' + formatBytes(progress.downloaded) + ' of ' + formatBytes(total) : 'Downloading…';
}

export class DownloadsView {
  constructor(root, { api, onPlay, onSearch, onError }) {
    this.api = api;
    this.onPlay = onPlay;
    this.onSearch = onSearch;
    this.onError = onError;
    this.rows = new Map();
    this.request = 0;
    this.listPending = 0;
    this.empty = h('p.empty', null, 'Choose Download for offline on a title or Download next to a file.');
    this.groups = new Map();
    this.filter = 'all';
    this.summary = h('p.muted');
    this.storageText = h('p', null, 'Checking available space…');
    this.cacheText = h('p.muted');
    this.otherLocations = h('p.muted', { hidden: true });
    this.removalNote = h('p.muted', { role: 'status' });
    this.directory = h('code.path');
    this.directoryRow = h('div.download-location', { hidden: true },
      h('span', null, 'Active cache folder'), this.directory,
      api.platform !== 'android-tv' && api.openDownloadDir ? h('button.btn.small', {
        type: 'button', onclick: () => api.openDownloadDir('cache').catch(onError),
      }, 'Open folder') : null);
    this.storageMeter = h('meter.download-storage-meter', {
      min: 0, max: 100, value: 0, hidden: true, 'aria-label': 'Space used on the download drive',
    });
    this.volumeRows = new Map();
    this.volumeGrid = h('div.volume-grid', { hidden: true });
    this.volumeNote = h('p.muted', { role: 'status', hidden: true });
    this.volumeBridge = typeof globalThis.tpNative?.storageVolumes === 'function' ? globalThis.tpNative : null;
    this.storage = h('section.download-storage', { 'aria-labelledby': 'download-storage-heading' },
      h('h3#download-storage-heading', null, 'Storage'),
      this.volumeGrid, this.volumeNote,
      this.storageText,
      this.storageMeter,
      this.cacheText, this.directoryRow, this.otherLocations,
    );
    this.storageCheckedAt = 0;
    this.storagePending = false;
    this.list = h('div.download-groups');
    this.filters = h('div.download-filters', { role: 'group', 'aria-label': 'Filter downloads' },
      FILTERS.map(([key, label]) =>
        h('button.btn.small', { type: 'button', 'aria-pressed': String(key === 'all'),
          dataset: { key: 'download-filter-' + key }, onclick: () => {
            this.filter = key;
            this.render(this.items ?? []);
          } }, label)));
    this.noMatch = h('p.empty', { hidden: true }, 'No downloads match this filter.');
    this.heading = h('h2#downloads-heading', { tabindex: '-1' }, 'Downloads');
    replace(root, h('section.page', { 'aria-labelledby': 'downloads-heading' },
      this.heading,
      h('p.lead', null, 'Keep Torflix open while downloads finish. Play them here when they’re ready.'),
      this.storage,
      this.summary,
      this.filters,
      this.empty,
      this.noMatch,
      this.list, this.removalNote,
    ));
  }

  async refresh({ quiet = false } = {}) {
    void this.refreshStorage(quiet);
    // A slow list read must still get a chance to render when polling faster than the response.
    if (quiet && this.listPending) return;
    const request = ++this.request;
    this.listPending = request;
    try {
      const items = await this.api.offlineItems();
      if (request !== this.request) return;
      this.render(items);
    } catch (err) {
      if (request === this.request && !quiet) this.onError(err);
    } finally {
      if (this.listPending === request) this.listPending = 0;
    }
  }

  async refreshStorage(quiet) {
    if (this.storagePending || (quiet && Date.now() - this.storageCheckedAt < STORAGE_REFRESH_MS)) return;
    this.storagePending = true;
    this.storageCheckedAt = Date.now();
    try {
      const volumesVisible = this.volumeBridge ? this.refreshVolumes() : false;
      this.storageText.hidden = volumesVisible;
      const usage = await this.api.cacheUsage();
      const elsewhere = usage.otherLocationDownloads ?? 0;
      this.otherLocations.hidden = elsewhere === 0;
      this.otherLocations.textContent = elsewhere ? `${elsewhere} download${elsewhere === 1 ? ' is' : 's are'} listed under another download location. ${this.api.platform === 'android-tv' ? 'Reconnect or select the original drive, then reopen Torflix.' : 'Select the original folder in Settings, then reopen Torflix.'}` : '';
      this.empty.textContent = elsewhere ? 'No downloads in this location.' : 'Choose Download on a title, search result or file.';
      this.directory.textContent = usage.cacheDirectory ?? '';
      this.directoryRow.hidden = !usage.cacheDirectory;
      const reading = usage.device;
      const device = reading && Number.isFinite(reading.capacityBytes) && reading.capacityBytes > 0 &&
        Number.isFinite(reading.availableBytes) && reading.availableBytes >= 0 && reading.availableBytes <= reading.capacityBytes
        ? reading : null;
      this.storageMeter.hidden = volumesVisible || !device;
      this.storageText.textContent = device
        ? `${formatBytes(device.capacityBytes - device.availableBytes)} used of ${formatBytes(device.capacityBytes)} · ${formatBytes(device.availableBytes)} available`
        : 'Available drive space could not be measured.';
      if (device) {
        this.storageMeter.value = 100 * ((device.capacityBytes - device.availableBytes) / device.capacityBytes);
        this.storageMeter.setAttribute('aria-valuetext', this.storageText.textContent);
      } else {
        this.storageMeter.removeAttribute('aria-valuetext');
      }
      this.cacheText.textContent = [
        Number.isFinite(usage.bytes) ? `${usage.complete ? '' : 'At least '}${formatBytes(usage.bytes)} in Torflix cache` : null,
        Number.isFinite(usage.limitBytes) ? `${formatBytes(usage.limitBytes)} cache limit` : null,
      ].filter(Boolean).join(' · ');
    } catch {
      this.storageMeter.hidden = true;
      this.storageMeter.removeAttribute('aria-valuetext');
      this.storageText.textContent = 'Storage information is unavailable.';
      this.cacheText.textContent = '';
      this.directoryRow.hidden = true;
    } finally {
      this.storagePending = false;
    }
  }

  selectVolume(id) {
    try {
      if (this.volumeBridge.selectStorageVolume(id)) {
        this.refreshVolumes();
        return;
      }
    } catch {
      // The volume may have disappeared since this card was drawn.
    }
    this.refreshVolumes();
    this.volumeNote.hidden = false;
    this.volumeNote.textContent = 'Could not select this drive. Check that it is connected and writable.';
  }

  refreshVolumes() {
    let snapshot;
    try {
      snapshot = JSON.parse(this.volumeBridge.storageVolumes());
      if (!Array.isArray(snapshot?.drives) || !snapshot.drives.some((drive) => drive?.id === 'primary' && typeof drive.label === 'string')) {
        throw new Error('Volume status is incomplete.');
      }
    } catch {
      if (this.volumeGrid.contains(document.activeElement)) this.heading.focus({ preventScroll: true });
      this.volumeGrid.hidden = true;
      this.volumeNote.hidden = false;
      this.volumeNote.textContent = 'Drive selection is unavailable.';
      return false;
    }
    const { active, preferred } = snapshot;
    const drives = new Map();
    for (const drive of snapshot.drives) {
      if (typeof drive?.id === 'string' && typeof drive.label === 'string') drives.set(drive.id, drive);
    }
    const canSelect = typeof this.volumeBridge.selectStorageVolume === 'function';
    let restoreFocus = false;
    for (const [id, row] of this.volumeRows) {
      if (drives.has(id)) continue;
      restoreFocus ||= row.el.contains(document.activeElement);
      row.el.remove();
      this.volumeRows.delete(id);
    }
    for (const drive of drives.values()) {
      let row = this.volumeRows.get(drive.id);
      if (!row) {
        const name = h('strong');
        const detail = h('p');
        const meter = h('meter.download-storage-meter', { min: 0, max: 100 });
        const button = h('button.btn.small', { type: 'button', onclick: () => this.selectVolume(drive.id) });
        const el = h('div.volume-card', null, name, meter, detail, button);
        row = { el, name, meter, detail, button };
        this.volumeRows.set(drive.id, row);
        this.volumeGrid.append(el);
      }
      row.name.textContent = drive.label + (drive.id === active ? ' · In use' : '');
      const measured = [drive.total, drive.used, drive.free].every(Number.isFinite) && drive.total > 0 &&
        drive.used >= 0 && drive.free >= 0 && drive.used + drive.free <= drive.total;
      row.meter.hidden = !measured;
      row.meter.value = measured ? 100 * drive.used / drive.total : 0;
      row.meter.setAttribute('aria-label', drive.label + ' space used');
      row.detail.textContent = measured
        ? `${formatBytes(drive.used)} used of ${formatBytes(drive.total)} · ${formatBytes(drive.free)} available`
        : 'Capacity unavailable';
      if (measured) row.meter.setAttribute('aria-valuetext', row.detail.textContent);
      else row.meter.removeAttribute('aria-valuetext');
      row.button.disabled = drive.writable !== true || !canSelect;
      restoreFocus ||= row.button.disabled && document.activeElement === row.button;
      row.button.setAttribute('aria-pressed', String(drive.id === preferred));
      row.button.textContent = !drive.writable ? 'Unavailable for downloads' : drive.id === preferred ? 'Selected for downloads' : 'Use for downloads';
      row.button.setAttribute('aria-label', drive.label + ': ' + row.button.textContent);
    }
    this.volumeGrid.hidden = false;
    if (restoreFocus) {
      const primary = this.volumeRows.get('primary')?.button;
      const fallback = (primary && !primary.disabled ? primary : [...this.volumeRows.values()].find((row) => !row.button.disabled)?.button) ?? this.heading;
      fallback.focus({ preventScroll: true });
    }
    const activeDrive = drives.get(active);
    const preferredDrive = drives.get(preferred);
    let note = '';
    if (!canSelect) note = 'Drive selection is unavailable.';
    else if (!active) note = 'Checking the active download drive…';
    else if (!activeDrive) note = 'The download drive is disconnected. Reconnect it, or choose another drive and reopen Torflix.';
    else if (!activeDrive.writable) note = 'The download drive is no longer writable. Choose another drive and reopen Torflix.';
    else if (!preferredDrive?.writable) note = `The preferred drive is unavailable. Downloads are using ${activeDrive.label} for this session.`;
    else if (active !== preferred) note = `Exit and reopen Torflix to use ${preferredDrive.label}. Existing downloads stay on their original drive.`;
    else if (drives.size === 1) note = 'Connect a writable USB drive to choose another download location.';
    else if (active === 'primary' && [...drives.values()].every((drive) => drive.id === 'primary' || !drive.writable)) {
      note = 'The connected external drives are unavailable for downloads.';
    }
    this.volumeNote.textContent = note;
    this.volumeNote.hidden = !note;
    return true;
  }

  render(items) {
    this.items = items;
    setIfChanged(this.filters, 'hidden', !items.length);
    const filterIndex = FILTERS.findIndex(([key]) => key === this.filter);
    [...this.filters.children].forEach((button, i) => {
      const pressed = String(i === filterIndex);
      if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
    });
    for (const group of this.groups.values()) {
      group.count = 0;
      group.ready = 0;
      group.visible = 0;
    }
    const ids = new Set(items.map((item) => item.id));
    for (const [id, row] of this.rows) {
      if (ids.has(id)) continue;
      const wasFocused = row.el.contains(document.activeElement);

      row.el.remove();
      this.rows.delete(id);
      if (wasFocused) {
        const target = items.length ? this.filters.children[filterIndex] : this.heading;
        target?.focus({ preventScroll: true });
      }
    }
    setIfChanged(this.empty, 'hidden', items.length > 0);
    let readyCount = 0;
    let expiredCount = 0;
    let failedCount = 0;
    let bytes = 0;
    for (const item of items) {
      const group = this.groupFor(item);
      group.count++;
      const row = this.rows.get(item.id) ?? this.addRow(item);
      row.item = item;
      const episode = item.episode?.episode ?? 0;
      if (row.el.parentElement !== group.list || Number(row.el.dataset.episode) !== episode) {
        const focused = row.el.contains(document.activeElement) ? document.activeElement : null;
        row.el.dataset.episode = String(episode);
        const siblings = group.list.children;
        let next = null;
        // Season downloads normally arrive in order, so start at the last episode.
        for (let i = siblings.length - 1; i >= 0; i--) {
          const sibling = siblings[i];
          if (sibling === row.el) continue;
          if (Number(sibling.dataset.episode) <= episode) break;
          next = sibling;
        }
        group.list.insertBefore(row.el, next);
        focused?.focus({ preventScroll: true });
      }
      const title = item.episode ? `${episodeLabel(item.episode.season, item.episode.episode)} · ${item.title}` : item.title;
      if (row.title.textContent !== title) {
        row.title.textContent = title;
        row.progress.setAttribute('aria-label', `Download progress for ${title}`);
      }
      const progress = item.progress;
      const ready = progress?.state === 'complete';
      const expired = progress?.waitReason === 'expired';
      const failed = progress?.state === 'failed' && progress.retry === false;
      const total = progress?.length > 0 ? progress.length : item.sizeBytes;
      if (ready) {
        group.ready++;
        readyCount++;
      }
      if (expired) expiredCount++;
      else bytes += total ?? 0;
      if (failed) failedCount++;
      const hidden = (this.filter === 'ready' && !ready) || (this.filter === 'failed' && !failed) ||
        (this.filter === 'active' && (ready || expired || failed));
      if (!hidden) group.visible++;
      if (hidden && row.el.contains(document.activeElement)) this.filters.children[filterIndex]?.focus({ preventScroll: true });
      setIfChanged(row.el, 'hidden', hidden);
      if (document.activeElement === row.find && !failed) row.remove.focus({ preventScroll: true });
      setIfChanged(row.find, 'hidden', !failed || !this.onSearch);
      const percent = ready ? 100 : total > 0 ? Math.min(99, Math.max(0, Math.floor(100 * (progress?.downloaded ?? 0) / total))) : 0;
      setIfChanged(row.details, 'textContent', [total > 0 ? formatBytes(total) : null, item.retention === 'temporary' ? 'Temporary' : 'Permanent'].filter(Boolean).join(' · '));
      setIfChanged(row.progress, 'value', percent);
      setIfChanged(row.progress, 'hidden', expired || (!ready && !(total > 0)));
      setIfChanged(row.status, 'textContent', statusText(progress, total, percent));
      if (!ready && document.activeElement === row.play) row.remove.focus({ preventScroll: true });
      setIfChanged(row.play, 'disabled', !ready);
    }
    let shown = 0;
    for (const [key, group] of this.groups) {
      if (!group.count) {
        group.el.remove();
        this.groups.delete(key);
        continue;
      }
      shown += group.visible;
      setIfChanged(group.note, 'textContent', `${group.ready} of ${group.count} ready offline`);
      setIfChanged(group.el, 'hidden', !group.visible);
    }
    const activeCount = items.length - readyCount - expiredCount - failedCount;
    const summary = items.length
      ? [`${readyCount} ready offline`, `${activeCount} in progress`, expiredCount ? `${expiredCount} expired` : null, failedCount ? `${failedCount} ${failedCount === 1 ? 'needs' : 'need'} attention` : null,
        bytes > 0 ? `${formatBytes(bytes)} selected` : null].filter(Boolean).join(' · ')
      : '';
    setIfChanged(this.summary, 'textContent', summary);
    setIfChanged(this.noMatch, 'hidden', !items.length || shown > 0);
    if (!items.length && this.filters.contains(document.activeElement)) this.heading.focus();
  }

  groupFor(item) {
    const episode = item.episode;
    const key = episode ? `${episode.seriesKey}/${episode.season}` : '';
    if (!this.groups.has(key)) {
      const note = h('span.muted');
      const list = h('ul.library-list');
      const el = h('section.download-group', { dataset: { downloadGroup: key } },
        h('div.download-group-head', null, h('h3', null, episode ? `${episode.series} · ${episode.season === 0 ? 'Specials' : 'Season ' + episode.season}` : 'Other downloads'), note),
        list);
      const next = episode ? [...this.list.children].find((element) => {
        const current = this.groups.get(element.dataset.downloadGroup)?.episode;
        return !current || current.series.localeCompare(episode.series) > 0 ||
          (current.series === episode.series && current.season > episode.season);
      }) : null;
      this.groups.set(key, { el, list, note, episode, count: 0, ready: 0, visible: 0 });
      this.list.insertBefore(el, next ?? null);
    }
    return this.groups.get(key);
  }

  addRow(item) {
    const status = h('span.sub');
    const title = h('span.title');
    const details = h('span.sub');
    const progress = h('progress.download-progress', { max: 100, value: 0, 'aria-label': `Download progress for ${item.title}` });
    const play = h('button.btn.primary.small', { type: 'button', disabled: true, onclick: () => this.onPlay(row.item) }, 'Play offline');
    const find = h('button.btn.small', { type: 'button', hidden: true, onclick: () => {
      const { episode, title } = row.item;
      this.onSearch?.(episode ? `${episode.series} ${episodeTag(episode.season, episode.episode)}` : title);
    } }, 'Find another copy');
    const remove = h('button.btn.small', { type: 'button', onclick: async () => {
      if (row.removing) return;
      row.removing = true;
      remove.setAttribute('aria-disabled', 'true');
      try {
        await this.api.removeOffline(item.id);
        this.removalNote.textContent = `Removed ${row.item.title} from Downloads. Use Settings → Storage to clear eligible cached files.`;
        await this.refresh();
      } catch (err) {
        this.onError(err);
      } finally {
        row.removing = false;
        remove.setAttribute('aria-disabled', 'false');
      }
    }, title: 'Remove from Downloads. To free the cached space, use Settings → Storage.' }, 'Remove from Downloads');
    const el = h('li.library-item', { dataset: { episode: String(item.episode?.episode ?? 0) } },
      title,
      details,
      status,
      progress,
      h('div.actions', null, play, find, remove),
    );
    const row = { el, item, title, details, status, progress, play, find, remove, removing: false };
    this.rows.set(item.id, row);
    return row;
  }
}
