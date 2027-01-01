// SPDX-License-Identifier: MIT OR Apache-2.0
// One opt-in pair on the LAN. The TV can display the invite and the PC polls in
// both directions, so the PC needs no incoming connection.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import { currentNetworks, networkOf, plainAddress } from './share.js';
import { JsonStore } from './store.js';
import { localWatchSnapshot, MAX_WATCH_RECORDS, syncedWatchHistory, watchRecord } from './watch-history.js';

const ROUTE = '/torflix-watch-sync/v1';
const POLL_MS = 8000;
const CLEANUP_ERROR = 'Disconnected, but Torflix could not remove the saved peer history. Restart Torflix to retry.';
const TIMEOUT_MS = 4500;
const INVITE_MS = 5 * 60_000;
const MAX_PACKET = 4 * 1024 * 1024;
const TOKEN = /^[a-f0-9]{32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const newToken = () => randomBytes(16).toString('hex');
const sha = (value) => createHash('sha256').update(value).digest('hex');
const digestOf = (value) => sha(JSON.stringify(value));
const encryptionKey = (secret) => createHash('sha256').update('Torflix watch sync v1\0' + secret).digest();
const packetType = 'application/octet-stream';

// Routed invitations are explicit on both devices. Never expand access for
// phone controls, file sharing or the playback bridge.
function privateAddress(ip) {
  if (!isIPv4(ip)) return false;
  const [first, second] = ip.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

export function allowsWatchPeer(ip, networks, pairing) {
  if (pairing?.routed !== true) return Boolean(networkOf(ip, networks));
  return privateAddress(ip) && (pairing.peer == null || pairing.peer === ip);
}

function parseInvite(code) {
  if (typeof code !== 'string' || code.length > 128) return null;
  const m = /^([\d.]+):(\d{1,5})\/([a-f0-9-]+)$/i.exec(code.replace(/\s/g, ''));
  if (!m) return null;
  const [, host, digits, grouped] = m;
  const port = Number(digits);
  const secret = grouped.replaceAll('-', '').toLowerCase();
  return isIPv4(host) && port >= 1024 && port <= 65535 && TOKEN.test(secret) ? { host, port, secret } : null;
}

function savedLink(link) {
  if (!link || !TOKEN.test(link.secret) || !TOKEN.test(link.clientId) ||
      !Number.isInteger(link.port) || link.port < 1024 || link.port > 65535) return null;
  if (link.role === 'client' && !isIPv4(link.host)) return null;
  if (link.routed === true && !privateAddress(link.role === 'host' ? link.peer : link.host)) return null;
  return link.role === 'host' || link.role === 'client' ? link : null;
}

function seal(key, aad, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]);
}

function open(key, aad, packet) {
  if (packet.length < 29) throw new Error('Bad watch sync packet.');
  const cipher = createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12), { authTagLength: 16 });
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(packet.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(packet.subarray(28)), cipher.final()]).toString('utf8'));
}

async function readBody(stream, limit) {
  if (!stream) throw new Error('Missing watch sync request.');
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('Watch sync request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function snapshot(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_WATCH_RECORDS) throw new Error('Bad watch sync history.');
  const clean = rows.map(watchRecord);
  if (clean.some((row) => !row)) throw new Error('Bad watch sync checkpoint.');
  return { digest: digestOf(clean), rows: clean };
}

export class WatchSync extends EventEmitter {
  constructor({ dataDir, library, offlineItems = () => [], networks = currentNetworks }) {
    super();
    this.library = library;
    this.networks = networks;
    this.offlineItems = offlineItems;
    this.linkStore = new JsonStore(path.join(dataDir, 'watch-sync.json'), () => ({}));
    this.historyStore = new JsonStore(path.join(dataDir, 'watch-sync-peer.json'), () => ({}));
    this.link = savedLink(this.linkStore.loadSync().link);
    this.invite = null;
    this.pending = null;
    this.local = null;
    this.remote = null;
    this.discarded = new Set();
    this.sent = null;
    this.lastSync = null;
    this.issue = null;
    this.server = null;
    this.listenPromise = null;
    this.challenge = null;
    this.started = false;
    this.timer = null;
    this.inviteTimer = null;
    this.controller = null;
    this.busy = false;
    this.polling = false;
    this.closing = false;
    this.revision = 0;

    const saved = this.historyStore.loadSync();
    // Disconnect revokes the link first. Finish erasing a stranded snapshot
    // if the previous run stopped or the disk was full between the two writes.
    if (!this.link && Object.keys(saved).length) {
      try {
        this.historyStore.saveSync({});
      } catch {
        this.issue = CLEANUP_ERROR;
      }
    }
    if (this.link && saved.clientId === this.link.clientId) {
      if (Array.isArray(saved.discarded)) {
        this.discarded = new Set(saved.discarded.slice(-MAX_WATCH_RECORDS)
          .filter((id) => typeof id === 'string' && DIGEST.test(id)));
      }
      try {
        const remote = snapshot(saved.rows);
        this.remote = {
          digest: DIGEST.test(saved.digest) ? saved.digest : remote.digest,
          rows: remote.rows.filter((row) => !this.discarded.has(digestOf(row))),
        };
      } catch { /* the peer can send the history again */ }
    }
  }

  history() {
    const items = this.library.list();
    if (!this.remote?.rows.length) return items;
    return syncedWatchHistory(items, this.remote.rows, this.link?.role === 'client', this.offlineItems());
  }

  /** Discard imported positions on this device and accept later checkpoints from the peer. */
  async clearImportedHistory() {
    const link = this.link;
    if (!link) return;
    let pending;
    do {
      pending = this.historyStore.flush();
      await pending;
    } while (pending !== this.historyStore.flush());
    if (this.link !== link || !this.remote?.rows.length) return;
    // Keep the snapshot's digest for acknowledgements and remember which exact
    // checkpoints were cleared. The other device's clock can move backwards.
    const discarded = [...this.discarded, ...this.remote.rows.map(digestOf)].slice(-MAX_WATCH_RECORDS);
    const remote = { digest: this.remote.digest, rows: [] };
    this.historyStore.saveSync({ clientId: link.clientId, ...remote, discarded });
    this.discarded = new Set(discarded);
    this.remote = remote;
    this.emit('history');
  }

  #local() {
    if (!this.local || this.local.revision !== this.library.revision) {
      const rows = localWatchSnapshot(this.library.list());
      this.local = { revision: this.library.revision, digest: digestOf(rows), rows };
    }
    return this.local;
  }

  status() {
    const connection = this.link ?? this.invite;
    return {
      port: connection?.port ?? null, routed: connection?.routed === true,
      peer: connection?.host ?? connection?.peer ?? null,
      revision: this.revision, paired: Boolean(this.link), role: this.link?.role ?? null,
      online: Boolean(this.lastSync && Date.now() - this.lastSync <= POLL_MS * 3),
      lastSync: this.lastSync, issue: this.issue,
      invite: this.invite ? { codes: this.invite.codes, expires: this.invite.expires } : null,
    };
  }

  #statusChanged() {
    this.revision++;
    this.emit('status', this.status());
  }

  #synced() {
    this.lastSync = Date.now();
    this.issue = null;
    this.#statusChanged();
  }

  start() {
    if (this.started || this.closing) return;
    this.started = true;
    if (this.link?.role === 'host' && !this.server) {
      this.listenPromise = this.#listen(this.link.port).catch(() => {
        if (!this.link || this.closing) return;
        this.issue = 'Could not reopen the local connection. Disconnect and pair again.';
        this.#statusChanged();
      });
    } else if (this.link?.role === 'client') void this.#poll();
    this.#updateTimer();
  }

  #updateTimer() {
    // Unpaired devices have nothing to poll. Invitations have their own expiry timer.
    if (!this.started || !this.link || this.closing) {
      clearInterval(this.timer);
      this.timer = null;
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.link?.role === 'client') void this.#poll();
      else if (this.lastSync && !this.status().online) {
        this.lastSync = null;
        this.#statusChanged();
      }
    }, POLL_MS);
    this.timer.unref?.();
  }

  async makeInvite(routed = false, requestedPort = 0, peer = null) {
    routed = routed === true;
    if (this.link || this.invite) throw new Error('Disconnect or cancel the current pairing first.');
    if (!Number.isInteger(requestedPort) || (requestedPort !== 0 && (requestedPort < 1024 || requestedPort > 65535))) {
      throw new Error('Choose a TCP port from 1024 to 65535 or leave it blank for automatic selection.');
    }
    if (peer !== null && (!routed || !privateAddress(peer))) {
      throw new Error('Enter the other device’s private IPv4 address or leave it blank.');
    }
    if (this.busy || this.closing) throw new Error('Watch sync is already changing.');
    this.busy = true;
    try {
      const networks = await this.networks();
      const addresses = [...new Set(networks.map((net) => net.address).filter(routed ? privateAddress : isIPv4))];
      if (!addresses.length) throw new Error('Connect to your local network to get a pairing code.');
      const port = (await this.#listen(requestedPort)).address().port;
      if (this.closing) throw new Error('Torflix is closing.');
      const secret = newToken();
      const grouped = secret.match(/.{8}/g).join('-').toUpperCase();
      this.invite = {
        secret, port, routed, peer, expires: Date.now() + INVITE_MS,
        codes: addresses.slice(0, 6).map((ip) => ip + ':' + port + '/' + grouped),
      };
      clearTimeout(this.inviteTimer);
      this.inviteTimer = setTimeout(() => {
        if (this.invite?.expires <= Date.now()) this.disconnect().catch(() => {});
      }, INVITE_MS);
      this.inviteTimer.unref?.();
      this.#statusChanged();
      return this.status();
    } finally {
      this.busy = false;
    }
  }

  async connect(code, routed = false) {
    if (this.link || this.invite) throw new Error('Disconnect or cancel the current pairing first.');
    if (this.busy || this.closing) throw new Error('Watch sync is already changing.');
    const invite = parseInvite(code);
    if (!invite) throw new Error('Enter the full pairing code shown on the other device.');
    const clientId = this.pending?.secret === invite.secret ? this.pending.clientId : newToken();
    const link = { ...invite, role: 'client', clientId, routed: routed === true };
    this.pending = link;
    this.busy = true;
    try {
      // Prove that the invite is valid before remembering the link. Retrying an
      // interrupted exchange with the same code keeps the original claimant.
      const reply = await this.#exchange(link, { pairing: true });
      if (this.closing) throw new Error('Torflix is closing.');
      this.#saveLink(link);
      this.pending = null;
      this.#receive(reply.remote);
      this.sent = reply.seen;
      this.#synced();
      return this.status();
    } finally {
      this.busy = false;
    }
  }

  async disconnect() {
    if (this.busy || this.closing) throw new Error('Watch sync is already changing.');
    this.busy = true;
    try {
      if (this.link) this.#saveLink(null);
      this.invite = null;
      this.pending = null;
      this.remote = null;
      this.discarded.clear();
      this.sent = null;
      this.lastSync = null;
      this.issue = null;
      clearTimeout(this.inviteTimer);
      this.controller?.abort();
      await this.listenPromise;
      await this.#stopServer();
      try {
        await this.historyStore.save({}, { strict: true });
      } catch {
        this.issue = CLEANUP_ERROR;
      }
      this.emit('history');
      this.#statusChanged();
      if (this.issue) throw new Error(this.issue);
      return this.status();
    } finally {
      this.busy = false;
    }
  }

  async close() {
    this.closing = true;
    this.#updateTimer();
    clearTimeout(this.inviteTimer);
    this.controller?.abort();
    await this.listenPromise;
    await this.#stopServer();
    await this.historyStore.flush();
  }

  #saveLink(link) {
    this.linkStore.saveSync({ link });
    this.link = link;
    this.#updateTimer();
  }

  #receive(remote) {
    if (!remote || remote.digest === this.remote?.digest) return;
    // Keep cleared rows still in the peer's snapshot at the end. When the
    // next clear hits the cap, superseded checkpoints drop out first.
    const rows = remote.rows.filter((row) => {
      const id = digestOf(row);
      if (!this.discarded.delete(id)) return true;
      this.discarded.add(id);
      return false;
    });
    this.remote = { digest: remote.digest, rows };
    this.historyStore.save({ clientId: this.link.clientId, ...this.remote, discarded: [...this.discarded] });
    this.emit('history');
  }

  async #listen(port = 0) {
    const server = createServer({ requestTimeout: 6000, headersTimeout: 5000 }, (request, response) => {
      this.#respond(server, request, response).catch(() => {
        if (!response.headersSent) response.writeHead(403, { Connection: 'close' });
        response.end();
      });
    });
    server.maxConnections = 12;
    server.setTimeout(6000, (socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', resolve);
      });
      if (this.closing) throw new Error('Torflix is closing.');
    } catch (err) {
      server.close();
      if (err.code === 'EADDRINUSE') throw new Error('This TCP port is in use. Choose a different port or use automatic selection.');
      throw err;
    }
    server.removeAllListeners('error');
    server.on('error', () => {
      this.issue = 'The local watch sync connection could not stay open.';
      this.#statusChanged();
    });
    this.challenge = newToken();
    this.server = server;
    return server;
  }

  #stopServer() {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }

  async #respond(server, request, response) {
    const remote = plainAddress(request.socket.remoteAddress);
    const networks = await this.networks();
    if (request.url !== ROUTE || request.headers.origin || !allowsWatchPeer(remote, networks, this.link ?? this.invite)) {
      throw new Error('Not on an allowed network.');
    }
    const invite = this.invite;
    const link = this.link;
    const secret = link?.secret ?? (invite?.expires > Date.now() ? invite.secret : null);
    if (this.closing || this.server !== server || !secret) throw new Error('Watch sync is inactive.');
    if (request.method === 'GET') {
      response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' }).end(this.challenge);
      return;
    }
    if (request.method !== 'POST' || request.headers['content-type'] !== packetType ||
        Number(request.headers['content-length']) > MAX_PACKET) throw new Error('Bad watch sync request.');
    const challenge = this.challenge;
    const packet = await readBody(request, MAX_PACKET);
    if (this.closing || this.server !== server || this.challenge !== challenge || this.link !== link ||
        this.invite !== invite || (!link && invite.expires <= Date.now())) throw new Error('Pairing changed.');
    const key = encryptionKey(secret);
    const data = open(key, 'request:' + challenge, packet);
    if (!TOKEN.test(data?.clientId) || (link && data.clientId !== link.clientId)) throw new Error('Device is not paired.');
    const incoming = data.rows === undefined ? null : snapshot(data.rows);
    const local = this.#local();
    if (!link) {
      // Pin only after authenticating the first exchange. An unauthenticated
      // greeting must never claim a pairing or change its address.
      this.#saveLink({ role: 'host', port: invite.port, secret, clientId: data.clientId,
        ...(invite.routed && { routed: true, peer: remote }) });
      this.invite = null;
      clearTimeout(this.inviteTimer);
    }
    // Every accepted exchange consumes this challenge, including across restarts.
    this.challenge = newToken();
    this.#receive(incoming);
    const reply = seal(key, 'response:' + challenge + ':' + packet.subarray(0, 12).toString('hex'), {
      seen: this.remote?.digest ?? null,
      ...(data.seen !== local.digest && { rows: local.rows }),
    });
    response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': packetType }).end(reply);
    this.#synced();
  }

  async #exchange(link, { pairing = false } = {}) {
    if (!allowsWatchPeer(link.host, await this.networks(), link)) {
      throw new Error(link.routed ? 'Use a private IPv4 address for routed sync.' :
        'Use the same local network or enable trusted subnet pairing on both devices.');
    }
    if (this.closing || this.link !== (pairing ? null : link)) throw new Error('Pairing changed.');
    const controller = new AbortController();
    this.controller = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    const url = 'http://' + link.host + ':' + link.port + ROUTE;
    const options = { signal, redirect: 'error', cache: 'no-store' };
    try {
      const greeting = await fetch(url, options);
      if (!greeting.ok) throw new Error('Could not contact the device.');
      const challenge = (await readBody(greeting.body, 32)).toString('ascii');
      if (!TOKEN.test(challenge)) throw new Error('Bad watch sync response.');
      const key = encryptionKey(link.secret);
      const local = this.#local();
      const packet = seal(key, 'request:' + challenge, {
        clientId: link.clientId,
        seen: this.remote?.digest ?? null,
        ...(this.sent !== local.digest && { rows: local.rows }),
      });
      const reply = await fetch(url, { ...options, method: 'POST', body: packet, headers: { 'Content-Type': packetType } });
      if (!reply.ok) throw new Error('Pairing code was rejected.');
      const data = open(key, 'response:' + challenge + ':' + packet.subarray(0, 12).toString('hex'), await readBody(reply.body, MAX_PACKET));
      return { remote: data?.rows === undefined ? null : snapshot(data.rows), seen: DIGEST.test(data?.seen) ? data.seen : null };
    } catch {
      if (link.routed) throw new Error('Check the code and allowed device address. Your router must allow this device to reach ' + link.host + ' on TCP port ' + link.port + '.');
      throw new Error('Could not sync. Check the pairing code and keep Torflix open on both devices.');
    } finally {
      if (this.controller === controller) this.controller = null;
      controller.abort();
    }
  }

  async #poll() {
    const link = this.link;
    if (this.polling || this.closing || this.busy || link?.role !== 'client') return;
    this.polling = true;
    try {
      const reply = await this.#exchange(link);
      if (this.link !== link || this.closing) return;
      this.#receive(reply.remote);
      this.sent = reply.seen;
      this.#synced();
    } catch {
      if (this.link !== link || this.closing || this.issue) return;
      this.lastSync = null;
      this.issue = 'Waiting for the paired device. Open Torflix on both devices.';
      this.#statusChanged();
    } finally {
      this.polling = false;
    }
  }
}
