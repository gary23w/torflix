// SPDX-License-Identifier: MIT OR Apache-2.0
//
// What a Torflix bridge (src/main/bridge.js) checks before it fetches a torrent for a browser
// tab, with no server asked: everything here is a signature, checked where it is read.
//
//   pass       Torflix Social's word that an address is a member in good standing, good for a
//              day, and that a key made in the tab speaks for it. The service signs it (its
//              signer key, `GET /signer`); a banned member gets none.
//   ask        the tab's request for one torrent, signed with that key. A wallet extension is
//              never asked to sign these: the member would be prompted for every film.
//   blocklist  the torrents no bridge fetches, as the SHA-256 of each info hash (so the list
//              is no catalogue), signed by the service.
//
// Keys and signatures are Ed25519, written in base58 like a Solana address.

import { decode58, encode58 } from './base58.js';

/** The swarm on the WebSocket trackers where bridges wait to be asked (the SHA-1 of "Torflix bridge swarm 1"). */
export const BRIDGE_SWARM = '368e4a211013bb4504f4fef34fe0296ad600779a';
export const PASS_SECS = 86400;
/** How long an ask is good for: long enough for clocks that disagree a little. */
export const ASK_SECS = 300;
/** Most torrents a blocklist names. */
export const BLOCKLIST_MAX = 20_000;

const PKCS8 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const HASH = /^[0-9a-f]{40}$/;
const utf8 = (text) => new TextEncoder().encode(text);

export const passText = (p) => `torflix-pass:1:${p.address}:${p.key}:${p.expires}`;
export const askText = (a) => `torflix-ask:1:${a.infoHash}:${a.piece ?? ''}:${a.expires}`;
export const blocklistText = (b) => `torflix-blocklist:1:${b.issued}:${b.hashes.join(',')}`;

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', utf8(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Whether `signature` is `key`'s over `message` (both base58). */
export async function signedBy(key, message, signature) {
  const k = decode58(String(key ?? ''));
  const s = decode58(String(signature ?? ''));
  if (k?.length !== 32 || s?.length !== 64) return false;
  try {
    const publicKey = await crypto.subtle.importKey('raw', k, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, publicKey, s, utf8(message));
  } catch {
    return false;
  }
}

/**
 * A signing key from its 32-byte seed (base58), or a new one with none.
 * @returns {Promise<{key: string, seed: string, sign: (message: string) => Promise<string>}>}
 */
export async function signerOf(seed = null) {
  let bytes = seed ? decode58(String(seed).trim()) : null;
  if (seed && bytes?.length !== 32) throw new Error('A signer seed is 32 bytes in base58.');
  if (!bytes) {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    bytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).slice(-32);
  }
  const privateKey = await crypto.subtle.importKey('pkcs8', Uint8Array.from([...PKCS8, ...bytes]), { name: 'Ed25519' }, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  const key = encode58(Uint8Array.from(atob(jwk.x.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
  return {
    key,
    seed: encode58(bytes),
    sign: async (message) => encode58(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, utf8(message)))),
  };
}

/** The request a tab sends a bridge for one torrent, from `piece` on when given. */
export async function makeAsk({ infoHash, piece = null, pass, signer, now = Date.now }) {
  const ask = { v: 1, infoHash: infoHash.toLowerCase(), piece: Number.isInteger(piece) && piece >= 0 ? piece : null, expires: now() + ASK_SECS * 1000, pass };
  return { ...ask, signature: await signer.sign(askText(ask)) };
}

/**
 * Whether an ask is a member's, as far as signatures say.
 * @param {object} ask what the tab sent
 * @param {object} opts
 * @param {string} opts.signer the service's signer key (base58)
 * @returns {Promise<{ok: true, address: string, infoHash: string, piece: number|null} | {ok: false, why: string}>}
 */
export async function checkAsk(ask, { signer, now = Date.now }) {
  const no = (why) => ({ ok: false, why });
  if (!ask || typeof ask !== 'object' || ask.v !== 1) return no('malformed');
  const { infoHash, piece, expires, pass, signature } = ask;
  if (typeof infoHash !== 'string' || !HASH.test(infoHash)) return no('malformed');
  if (!(piece === null || (Number.isInteger(piece) && piece >= 0))) return no('malformed');
  if (!Number.isFinite(expires) || !pass || typeof pass !== 'object') return no('malformed');
  if (typeof pass.address !== 'string' || typeof pass.key !== 'string' || !Number.isFinite(pass.expires)) return no('malformed');
  const at = now();
  if (expires < at || expires > at + 2 * ASK_SECS * 1000) return no('expired');
  if (pass.expires < at || pass.expires > at + 2 * PASS_SECS * 1000) return no('passExpired');
  if (!signer || !(await signedBy(signer, passText(pass), pass.signature))) return no('notMember');
  if (!(await signedBy(pass.key, askText(ask), signature))) return no('signature');
  return { ok: true, address: pass.address, infoHash, piece };
}

/** The blocklist's hashes as a Set when the service signed it; null otherwise. */
export async function readBlocklist(list, signer) {
  if (!list || !Array.isArray(list.hashes) || list.hashes.length > BLOCKLIST_MAX || !Number.isFinite(list.issued)) return null;
  if (!list.hashes.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))) return null;
  if (!(await signedBy(signer, blocklistText(list), list.signature))) return null;
  return new Set(list.hashes);
}
