// SPDX-License-Identifier: MIT OR Apache-2.0
const get = (id) => document.getElementById(id);
const paths = {
  menu: 'M4 6h16 M4 12h16 M4 18h16', close: 'm6 6 12 12 M18 6 6 18',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z m-2 5 6 6',
  remote: 'M8 2h8v6h6v8h-6v6H8v-6H2V8h6z M10 12h4',
  film: 'M3 9h18v11H3z M3 9 2 5l18-4 1 4z M7 4l3 3 M13 3l3 3',
  series: 'M3 6h18v12H3z M9 21h6 M12 18v3',
  up: 'M4 16q-.7 0-.2-.7l7.5-8.1q.7-.8 1.4 0l7.5 8.1q.5.7-.2.7z',
  down: 'M4 8q-.7 0-.2.7l7.5 8.1q.7.8 1.4 0l7.5-8.1q.5-.7-.2-.7z',
  left: 'M16 4q0-.7-.7-.2l-8.1 7.5q-.8.7 0 1.4l8.1 7.5q.7.5.7-.2z',
  right: 'M8 4q0-.7.7-.2l8.1 7.5q.8.7 0 1.4l-8.1 7.5q-.7.5-.7-.2z',
  play: 'M7 4.8q0-1.2 1-.6l12 7.1q1.1.7 0 1.4l-12 7.1q-1 .6-1-.6z',
  pause: 'M6 4h4v16H6z M14 4h4v16h-4z',
  rewind: 'M4 9a8 8 0 1 1 0 7 M4 4v5h5', forward: 'M20 9a8 8 0 1 0 0 7 M20 4v5h-5',
  back: 'm9 6-6 6 6 6 M4 12h9c4 0 6 2 7 5v-3',
  home: 'm3 11 9-8 9 8 M5 10v11h5v-7h4v7h5V10',
  library: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  offline: 'M12 3v12 m-5-5 5 5 5-5 M4 16v4h16v-4',
  connect: 'M3 9V5h18v14H11 M3 13a6 6 0 0 1 6 6 M3 17a2 2 0 0 1 2 2',
  quieter: 'M3 10h4l5-4v12l-5-4H3z M16 10a4 4 0 0 1 0 4',
  speaker: 'M3 10h4l5-4v12l-5-4H3z M16 9a5 5 0 0 1 0 6 M19 6a9 9 0 0 1 0 12',
  audio: 'M4 14v-2a8 8 0 0 1 16 0v2 M4 13h3v7H5a1 1 0 0 1-1-1z M20 13h-3v7h2a1 1 0 0 0 1-1z',
  captions: 'M3 5h18v14H3z M6 11h4 M13 11h5 M6 15h6 M15 15h3',
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  if (name === 'rewind' || name === 'forward') {
    const label = document.createElementNS(ns, 'text');
    for (const [k,v] of Object.entries({ x: 12, y: 15, 'text-anchor': 'middle', 'font-size': 8, 'font-weight': 650, fill: 'currentColor', stroke: 'none' })) label.setAttribute(k, v);
    label.textContent = '10';
    svg.append(label);
  }
  return svg;
}
for (const el of document.querySelectorAll('[data-icon]')) el.append(icon(el.dataset.icon));

const storageKey = 'torflix-local-remote-key';
let token = '';
try { token = localStorage.getItem(storageKey) || ''; } catch {}
const pages = { remote: 'Remote', library: 'Library', films: 'Films', series: 'Series', offline: 'Offline', connection: 'Connection' };
const isLibrary = () => ['library', 'films', 'series', 'offline'].includes(tab);
const requestedPage = () => Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'remote';
let tab = requestedPage();
let entries = [];
let now = null;
let connecting = false;
const dragging = new Map();
let polling = false;
let again = false;
let online = false;
let offlineDownloads = true;
let messageTimer;
let libraryUpdated = 0;
let opening = null;
let currentCover = null;
const rowImages = new Map();
const observeRows = new IntersectionObserver((records) => {
  for (const record of records) {
    if (!record.isIntersecting) continue;
    observeRows.unobserve(record.target);
    const img = record.target.querySelector('img');
    if (img?.isConnected) void loadRowArtwork(img);
  }
}, { rootMargin: '96px' });

function saveToken(value) {
  token = value;
  try { if (value) localStorage.setItem(storageKey, value); else localStorage.removeItem(storageKey); } catch {}
  if (!value) {
    entries = [];
    now = null;
    online = false;
    dragging.clear();
    opening = null;
    tab = 'remote';
    history.replaceState(null, '', location.pathname);
    if (get('drawer').open) get('drawer').close();
    clearRowImages();
    get('filter').value = '';
    get('search-field').hidden = true;
    get('apps').open = false;
    get('integration').hidden = true;
    get('show-request').textContent = 'Show connection details';
    void showArtwork(null);
    get('show-request').setAttribute('aria-expanded', 'false');
    get('request-auth').value = get('curl').value = '';
    get('curl').hidden = true;
    get('device').textContent = 'Disconnected';
    get('library').replaceChildren();
  }
  showPanel();
}

async function request(route, method = 'GET', body) {
  const key = token;
  const headers = {};
  if (key) headers.Authorization = 'Bearer ' + key;
  if (body) headers['Content-Type'] = 'application/json';
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 6500);
  try {
    const res = await fetch(route, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: abort.signal, credentials: 'omit' });
    const value = await res.json();
    if (!res.ok) {
      if (res.status === 401 && key === token) saveToken('');
      throw Object.assign(new Error(value.error || 'The player could not complete this request.'), { status: res.status });
    }
    return value;
  } catch (err) {
    if (err instanceof TypeError || err.name === 'AbortError') throw new Error('Player unreachable. Check the Wi-Fi connection.');
    throw err;
  } finally { clearTimeout(timeout); }
}

function message(text, persist = false) {
  clearTimeout(messageTimer);
  get('feedback').textContent = text;
  get('feedback').hidden = !text;
  if (text && !persist) messageTimer = setTimeout(() => { get('feedback').hidden = true; }, 5500);
}

function showPanel() {
  const paired = Boolean(token);
  const onRemote = paired && tab === 'remote';
  document.body.classList.toggle('online', paired && online);
  document.body.classList.toggle('on-remote', onRemote);
  get('page-title').textContent = paired ? pages[tab] : 'Torflix';
  get('brand-mark').hidden = paired;
  get('menu').hidden = get('host').hidden = get('dock').hidden = !paired;
  get('library-search').hidden = !paired || !isLibrary();
  get('pair-panel').hidden = Boolean(token);
  get('remote-panel').hidden = !onRemote;
  get('library-panel').hidden = !paired || !isLibrary();
  get('connection-panel').hidden = !paired || tab !== 'connection';
  get('shortcuts').hidden = !onRemote;
  get('mini').hidden = onRemote || !paired;
  for (const el of document.querySelectorAll('[data-page]')) {
    if (el.dataset.page === 'offline') el.hidden = !offlineDownloads;
    const selected = el.dataset.page === tab;
    if (selected) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  }
}

function clock(total) {
  const seconds = Math.max(0, Math.floor(total || 0));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  return (h ? h + ':' + String(m).padStart(2,'0') : m) + ':' + String(seconds % 60).padStart(2, '0');
}

function paintPlayer() {
  void showArtwork(now?.artwork ? now.id : null);
  const playing = Boolean(now && !now.paused);
  const transport = playing ? (now.playing === false ? 'Buffering' : 'Playing') : 'Paused';
  const audio = { missing: 'No audio track', unsupported: 'Unsupported audio', multiple: 'Multiple audio tracks' };
  const detail = now ? [now.detail, transport, audio[now.audioState]].filter(Boolean).join(' · ') : '';
  document.body.classList.toggle('idle', !now);
  get('now-title').textContent = now?.title || 'Nothing playing';
  get('mini-title').textContent = now?.title || 'Remote control';
  get('now-detail').textContent = get('mini-detail').textContent = detail;
  get('idle-library').hidden = Boolean(now);
  get('transport').hidden = get('levels').hidden = get('mini-play').hidden = !now;
  for (const play of [get('play'), get('mini-play')]) {
    const nextIcon = playing ? 'pause' : 'play';
    play.title = playing ? 'Pause' : 'Play';
    play.setAttribute('aria-label', play.title);
    if (play.dataset.icon !== nextIcon) { play.dataset.icon = nextIcon; play.replaceChildren(icon(nextIcon)); }
  }
  for (const el of document.querySelectorAll('[data-cmd]')) el.disabled = !online || (Boolean(el.closest('.now')) && !now);
  for (const name of ['audioTracks', 'subtitles']) document.querySelector(`[data-cmd="${name}"]`).disabled = !online || !now?.[name];
  const timeline = get('timeline');
  timeline.disabled = !online || !now?.duration;
  if (!dragging.has('timeline')) {
    timeline.max = String(now?.duration || 1);
    timeline.value = String(now?.position || 0);
    get('position').textContent = clock(now?.position);
  }
  get('duration').textContent = clock(now?.duration);
  const volume = get('volume');
  volume.disabled = !online || !Number.isFinite(now?.volume);
  if (!dragging.has('volume')) volume.value = String(Math.round((now?.volume ?? 0) * 100));
  paintSlider(timeline);
  paintSlider(volume);
}

function paintSlider(input) {
  const value = Number(input.value);
  if (input.id === 'timeline') {
    get('seek-fill').max = Number(input.max) || 1;
    get('seek-fill').value = value;
    get('position').textContent = clock(value);
    input.setAttribute('aria-valuetext', clock(value) + ' of ' + clock(now?.duration));
  } else {
    get('volume-fill').value = value;
    get('volume-value').textContent = Number.isFinite(now?.volume) ? value + '%' : '–';
    input.setAttribute('aria-valuetext', value + '%');
  }
}

// Decode once before exposing an image. The same object URL can then serve the
// cover, backdrop and mini-player without additional requests from the phone.
async function loadPicture(id, entry) {
  try {
    const res = await fetch('/api/artwork/' + id, { headers: { Authorization: 'Bearer ' + token }, credentials: 'omit', signal: entry.controller.signal });
    if (!res.ok) return false;
    const body = await res.blob();
    if (entry.controller.signal.aborted) return false;
    entry.url = URL.createObjectURL(body);
    const decoded = new Image();
    decoded.src = entry.url;
    await decoded.decode();
    return !entry.controller.signal.aborted;
  } catch {
    if (entry.url) URL.revokeObjectURL(entry.url);
    entry.url = '';
    return false;
  }
}
function releasePicture(entry) {
  if (!entry) return;
  entry.controller.abort();
  if (entry.url) URL.revokeObjectURL(entry.url);
  entry.url = '';
}
async function showArtwork(id) {
  if (id == null && !currentCover) return;
  if (currentCover?.id === id && Date.now() < currentCover.retryAt) return;
  releasePicture(currentCover);
  const images = [get('art'), get('ambient-art'), get('mini-art')];
  for (const img of images) { img.hidden = true; img.removeAttribute('src'); }
  currentCover = null;
  if (id == null) return;
  const entry = { id, controller: new AbortController(), url: '', retryAt: Infinity };
  currentCover = entry;
  if (!await loadPicture(id, entry)) { entry.retryAt = Date.now() + 30_000; return; }
  if (currentCover === entry) for (const img of images) { img.src = entry.url; img.hidden = false; }
}
function releaseRowImage(img) {
  observeRows.unobserve(img.parentElement);
  releasePicture(rowImages.get(img));
  rowImages.delete(img);
}
function clearRowImages() {
  observeRows.disconnect();
  for (const entry of rowImages.values()) releasePicture(entry);
  rowImages.clear();
}
async function loadRowArtwork(img) {
  const entry = { controller: new AbortController(), url: '' };
  rowImages.set(img, entry);
  if (await loadPicture(img.dataset.id, entry) && rowImages.get(img) === entry) {
    img.src = entry.url;
    img.hidden = false;
  }
}

function createLibraryRow(row) {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.dataset.item = row.id;
  const cover = document.createElement('span');
  cover.className = 'library-cover';
  cover.append(icon(row.kind === 'tv' ? 'series' : row.kind === 'audio' ? 'audio' : 'film'));
  const copy = document.createElement('span');
  copy.className = 'library-copy';
  copy.append(document.createElement('strong'), document.createElement('small'));
  button.append(cover, copy, icon('right'));
  li.append(button);
  return li;
}

function updateLibraryRow(li, row) {
  const cover = li.querySelector('.library-cover');
  const existing = cover.querySelector('img');
  if (row.artwork && !existing) {
    const img = document.createElement('img');
    img.alt = '';
    img.dataset.id = row.id;
    img.hidden = true;
    cover.append(img);
    observeRows.observe(cover);
  } else if (!row.artwork && existing) {
    releaseRowImage(existing);
    existing.remove();
  }
  const resume = row.completed ? 'Watched' : row.position > 0 ? 'Resume at ' + clock(row.position) : '';
  const duration = row.duration > 0 ? clock(row.duration) : '';
  const detail = [row.detail, row.offline ? 'Ready offline' : '', resume || duration].filter(Boolean).join(' · ');
  li.querySelector('strong').textContent = row.title;
  li.querySelector('small').textContent = detail;
  li.firstElementChild.setAttribute('aria-label', 'Play ' + [row.title, detail].filter(Boolean).join(', '));
}

function paintLibrary() {
  const filter = get('filter').value.trim().toLocaleLowerCase();
  const matches = entries.filter((row) => (tab !== 'films' || row.kind === 'movie') && (tab !== 'series' || row.kind === 'tv') &&
    (tab !== 'offline' || row.offline) && [row.title, row.detail].join(' ').toLocaleLowerCase().includes(filter));
  const empty = { films: 'No films in your library yet.', series: 'No series in your library yet.', offline: 'Finished downloads appear here.' };
  get('library-status').textContent = matches.length ? '' : filter ? 'No matching titles.' : empty[tab] || 'Watched titles and finished downloads appear here.';
  const list = get('library');
  const existing = new Map(Array.from(list.children, (li) => [li.firstElementChild.dataset.item, li]));
  let next = list.firstElementChild;
  for (const row of matches) {
    const li = existing.get(row.id) || createLibraryRow(row);
    existing.delete(row.id);
    if (li !== next) list.insertBefore(li, next);
    next = li.nextElementSibling;
    updateLibraryRow(li, row);
  }
  for (const li of existing.values()) {
    const img = li.querySelector('img');
    if (img) releaseRowImage(img);
    li.remove();
  }
}

async function refreshOpening() {
  const selection = opening;
  if (!selection?.operationId) return;
  try {
    const result = await request('/api/play-result/' + selection.operationId);
    if (opening !== selection || result.state === 'opening') return;
    opening = null;
    message(result.state === 'opened' ? '' : result.message || 'A newer selection replaced this request.');
  } catch (err) {
    if (opening !== selection || err.status !== 404) return;
    opening = null;
    message(err.message);
  }
}

async function refresh() {
  if (!token || document.hidden) return;
  if (polling) { again = true; return; }
  const key = token;
  polling = true;
  try {
    const state = await request('/api/state');
    if (key !== token) return;
    online = true;
    offlineDownloads = state.offlineDownloads !== false;
    if (!offlineDownloads && tab === 'offline') {
      history.replaceState(null, '', '#library');
      changePage();
    }
    now = state.nowPlaying;
    await refreshOpening();
    if (key !== token) return;
    get('device').textContent = get('connected-device').textContent = state.device;
    if (isLibrary() && Date.now() - libraryUpdated > 8000) {
      const result = await request('/api/library');
      if (key !== token) return;
      if (isLibrary()) {
        if (JSON.stringify(entries) !== JSON.stringify(result) || !libraryUpdated) { entries = result; paintLibrary(); }
        libraryUpdated = Date.now();
      }
    }
  } catch (err) {
    if (key !== token) return;
    if (online) message(err.message);
    online = false;
    get('device').textContent = 'Reconnecting…';
  } finally {
    polling = false;
    paintPlayer();
    showPanel();
    if (again) { again = false; void refresh(); }
  }
}

get('pair-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (connecting) return;
  connecting = true;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const { token: key } = await request('/api/pair', 'POST', { code: get('code').value.trim() });
    get('code').value = '';
    saveToken(key);
    message('');
    await refresh();
  } catch (err) { message(err.message); }
  finally { connecting = false; button.disabled = false; }
});

function changePage() {
  const next = requestedPage();
  const wasLibrary = isLibrary();
  if (get('drawer').open) get('drawer').close();
  if (tab === next) return;
  cancelHold();
  tab = next;
  if (isLibrary()) {
    paintLibrary();
    if (!wasLibrary) {
      libraryUpdated = 0;
      if (!entries.length) get('library-status').textContent = 'Loading library…';
    }
  } else if (wasLibrary) {
    clearRowImages();
    get('library').replaceChildren();
    get('filter').value = '';
    setSearch(false);
  }
  if (tab !== 'connection') {
    get('integration').hidden = true;
    get('apps').open = false;
    integration();
  }
  showPanel();
  window.scrollTo(0, 0);
  void refresh();
}

function showTab(name) {
  if (!token || !Object.hasOwn(pages, name)) return;
  if (get('drawer').open) get('drawer').close();
  if (tab !== name) {
    history.pushState(null, '', '#' + name);
    changePage();
  }
}
window.addEventListener('hashchange', changePage);
document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-page]');
  if (link) showTab(link.dataset.page);
});
const drawer = get('drawer');
get('menu').addEventListener('click', () => {
  drawer.showModal();
  get('menu').setAttribute('aria-expanded', 'true');
  (drawer.querySelector('nav [aria-current]') ?? drawer.querySelector('nav button')).focus();
});
drawer.addEventListener('click', (e) => {
  if (e.target === drawer && e.clientX >= drawer.getBoundingClientRect().right) drawer.close();
});
get('close-menu').addEventListener('click', () => drawer.close());
drawer.addEventListener('close', () => get('menu').setAttribute('aria-expanded', 'false'));
function setSearch(open) {
  get('search-field').hidden = !open;
  get('library-search').setAttribute('aria-expanded', String(open));
  if (open) get('filter').focus();
  else if (get('filter').value) { get('filter').value = ''; paintLibrary(); }
}
get('library-search').addEventListener('click', () => setSearch(get('search-field').hidden));
get('filter').addEventListener('keydown', (e) => { if (e.key === 'Escape') { setSearch(false); get('library-search').focus(); } });

async function command(name, payload) {
  try {
    await request('/api/command/' + name, 'POST', payload);
    if (!['up', 'down', 'left', 'right'].includes(name)) void refresh();
    return true;
  }
  catch (err) { message(err.message); return false; }
}
document.addEventListener('click', (e) => {
  const action = e.target.closest('[data-cmd]');
  if (action && !action.disabled && (e.detail === 0 || !suppressTap(action))) void command(action.dataset.cmd);
});

// Dispatch the next repeat only after the player has accepted the previous one.
// A finger lifted from a slow connection must not leave a queue of arrows behind.
let hold = null;
let lastHeld = null;
function cancelHold() {
  if (!hold) return;
  clearTimeout(hold.timer);
  hold.button.classList.remove('held');
  if (hold.repeated) lastHeld = hold.button;
  hold = null;
}
function suppressTap(button) {
  const suppress = lastHeld === button;
  lastHeld = null;
  return suppress;
}
const pad = document.querySelector('.pad');
pad.addEventListener('pointerdown', (e) => {
  const button = e.target.closest('.arm');
  if (!button || button.disabled || !e.isPrimary || e.button !== 0) return;
  cancelHold();
  lastHeld = null;
  const press = { button, id: e.pointerId, repeated: false, timer: 0 };
  hold = press;
  button.setPointerCapture(e.pointerId);
  const repeat = async () => {
    if (hold !== press || !online || document.hidden || tab !== 'remote') return cancelHold();
    press.repeated = true;
    button.classList.add('held');
    const accepted = await command(button.dataset.cmd);
    if (hold !== press) return;
    if (accepted) press.timer = setTimeout(repeat, 155);
    else cancelHold();
  };
  press.timer = setTimeout(repeat, 380);
});
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  pad.addEventListener(name, (e) => { if (hold?.id === e.pointerId) cancelHold(); });
}
window.addEventListener('blur', cancelHold);
for (const input of [get('timeline'), get('volume')]) {
  const key = input.id;
  input.addEventListener('pointerdown', () => dragging.set(key, now?.id));
  input.addEventListener('input', () => {
    if (!dragging.has(key)) dragging.set(key, now?.id);
    paintSlider(input);
  });
  input.addEventListener('change', () => {
    const streamId = dragging.get(key) ?? now?.id;
    const value = Number(input.value);
    dragging.delete(key);
    if (streamId == null) return;
    if (key === 'volume') void command('setVolume', { streamId, volume: value / 100 });
    else void command('seek', { streamId, seconds: value });
  });
  input.addEventListener('pointercancel', () => { dragging.delete(key); paintPlayer(); });
  input.addEventListener('pointerup', () => { setTimeout(() => dragging.delete(key), 0); });
}
get('filter').addEventListener('input', paintLibrary);
get('library').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-item]');
  if (!button) return;
  button.disabled = true;
  const selection = { operationId: null };
  opening = selection;
  try {
    const result = await request('/api/command/playItem', 'POST', { id: button.dataset.item });
    if (opening !== selection) return;
    selection.operationId = result.operationId;
    showTab('remote');
    message('Opening on the player…', true);
    void refresh();
  } catch (err) {
    if (opening === selection) {
      opening = null;
      message(err.message);
    }
  } finally {
    button.disabled = false;
  }
});
get('forget').addEventListener('click', async () => {
  try { await request('/api/forget', 'POST'); saveToken(''); get('code').focus(); }
  catch (err) { message(err.message); }
});

const actions = { playPause: 'Play / pause', play: 'Play', pause: 'Pause', rewind10: 'Back 10 seconds', forward10: 'Forward 10 seconds', volumeDown: 'Lower volume', volumeUp: 'Raise volume', audioTracks: 'Audio tracks', subtitles: 'Subtitles', up: 'Up', down: 'Down', left: 'Left', right: 'Right', select: 'Select', back: 'Back', browse: 'Browse' };
for (const [value, label] of Object.entries(actions)) get('action').add(new Option(label, value));
get('address').textContent = location.origin;
function integration() {
  const show = !get('integration').hidden;
  get('show-request').setAttribute('aria-expanded', String(show));
  get('show-request').textContent = show ? 'Hide connection details' : 'Show connection details';
  get('request-url').value = show ? location.origin + '/api/command/' + get('action').value : '';
  get('request-auth').value = show ? 'Bearer ' + token : '';
  get('curl').value = show ? "curl -X POST '" + get('request-url').value + "' -H 'Authorization: " + get('request-auth').value + "'" : '';
  if (!show) get('curl').hidden = true;
}
get('show-request').addEventListener('click', () => {
  const show = get('integration').hidden;
  get('integration').hidden = !show;
  integration();
});
get('action').addEventListener('change', integration);
get('copy-command').addEventListener('click', async () => {
  const field = get('curl');
  try { await navigator.clipboard.writeText(field.value); message('Command copied.'); }
  catch {
    field.hidden = false;
    field.focus();
    field.select();
    message('Copy the selected command.');
  }
});
showPanel();
paintPlayer();
void refresh();
setInterval(refresh, 2500);
document.addEventListener('visibilitychange', () => { if (document.hidden) cancelHold(); else void refresh(); });
