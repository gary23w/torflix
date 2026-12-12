// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Torflix relay (relay/):
//
//   node tools/relay.mjs --serve    runs it on this computer (port 8790, or PORT), open to
//                                   anyone on it: no accounts, no allowances
//   node tools/relay.mjs --deploy   deploys it to Vercel, in production: every copy (COPIES
//                                   below), each its own project in its own region. A tab
//                                   sends a torrent to one of them by its hash and turns to
//                                   the others when that one does not answer (src/web/relay.js).
//                                   They share one database, so the allowances are counted
//                                   once for all of them. A new copy needs its project made
//                                   first, with the settings the others have.
//
// What the deployed relay refuses, without a deploy (it shows within two minutes: the relay
// asks the database about a member that often):
//
//   node tools/relay.mjs --block <info hash or magnet link>     a torrent (--unblock undoes it)
//   node tools/relay.mjs --ban <member's address>               a member  (--unban undoes it)
//   node tools/relay.mjs --refused                              lists both
//
// These write to the community's database, named by KV_REST_API_URL and KV_REST_API_TOKEN in
// the environment or in relay/.env.local (which git ignores).
//
// To try the web app against the local one, in the page's console:
//   localStorage.setItem('torflix-relay', 'http://127.0.0.1:8790/v1/relay')

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const relay = path.join(root, 'relay');

if (process.argv.includes('--serve')) {
  const { createRelay } = await import(pathToFileURL(path.join(relay, 'relay.js')));
  const handle = createRelay();
  const port = Number(process.env.PORT ?? 8790);
  http
    .createServer(async (req, res) => {
      const started = Date.now();
      const { pathname } = new URL(req.url, 'http://x');
      if (!pathname.startsWith('/v1/relay/')) return res.writeHead(404).end();
      const out = await handle({ method: req.method, path: decodeURIComponent(pathname.slice('/v1/relay/'.length)), range: req.headers.range ?? '', origin: req.headers.origin ?? '', bearer: /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '' });
      res.writeHead(out.status, out.headers).end(out.body ?? undefined);
      console.log(`[relay] ${out.status} ${req.method} ${req.url.slice(0, 80)} ${req.headers.range ?? ''} ${Date.now() - started} ms`);
    })
    .listen(port, '127.0.0.1', () => console.log(`[relay] http://127.0.0.1:${port}/v1/relay/health`));
} else if (process.argv.includes('--deploy')) {
  // On Windows the CLI is a .cmd script, which only cmd.exe runs.
  const run = (args) => {
    const r = process.platform === 'win32' ? spawnSync('cmd.exe', ['/d', '/c', 'vercel', ...args], { cwd: relay, stdio: 'inherit' }) : spawnSync('vercel', args, { cwd: relay, stdio: 'inherit' });
    if (r.status !== 0) process.exit(r.status ?? 1);
  };
  // The same code to every copy, so no two answer differently. The folder ends linked to the
  // first, as the other commands expect.
  const COPIES = [['torflix-relay', 'iad1'], ['torflix-relay-eu', 'fra1'], ['torflix-relay-ap', 'sin1']];
  for (const [project, region] of [...COPIES.slice(1), COPIES[0]]) {
    run(['link', '--yes', '--project', project]);
    run(['deploy', '--prod', '--yes', '--regions', region]);
  }
} else if (['--block', '--unblock', '--ban', '--unban', '--refused'].some((a) => process.argv.includes(a))) {
  const env = { ...process.env };
  const file = path.join(relay, '.env.local');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
    }
  }
  const url = (env.KV_REST_API_URL ?? '').replace(/\/+$/, '');
  const token = env.KV_REST_API_TOKEN ?? '';
  if (!url || !token) {
    console.error('[relay] KV_REST_API_URL and KV_REST_API_TOKEN are needed, in the environment or in relay/.env.local.');
    process.exit(1);
  }
  const redis = async (...command) => {
    const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || out.error) throw new Error(out.error ?? `the database answered ${res.status}`);
    return out.result;
  };
  const after = (flag) => process.argv[process.argv.indexOf(flag) + 1] ?? '';
  /** A torrent's info hash from 40 hex digits or a magnet link (hex ones; lowercase). */
  const hashOf = (text) => /^(?:magnet:\?.*?xt=urn:btih:)?([0-9a-f]{40})(?:&|$)/i.exec(text.trim())?.[1].toLowerCase() ?? null;
  const addressOf = (text) => (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text.trim()) ? text.trim() : null);
  const jobs = [
    ['--block', 'SADD', 'relay:blocked', hashOf, 'an info hash (40 hex digits) or a magnet link', 'blocked'],
    ['--unblock', 'SREM', 'relay:blocked', hashOf, 'an info hash (40 hex digits) or a magnet link', 'no longer blocked'],
    ['--ban', 'SADD', 'relay:banned', addressOf, "a member's address", 'banned from the relay'],
    ['--unban', 'SREM', 'relay:banned', addressOf, "a member's address", 'no longer banned from the relay'],
  ];
  try {
    for (const [flag, command, set, read, wants, done] of jobs) {
      if (!process.argv.includes(flag)) continue;
      const value = read(after(flag));
      if (!value) {
        console.error(`[relay] ${flag} takes ${wants}.`);
        process.exit(1);
      }
      const changed = await redis(command, set, value);
      console.log(`[relay] ${value}: ${done}${Number(changed) ? '' : ' (it already was)'}`);
    }
    if (process.argv.includes('--refused')) {
      const [torrents, members] = [await redis('SMEMBERS', 'relay:blocked'), await redis('SMEMBERS', 'relay:banned')];
      console.log(`[relay] blocked torrents (${torrents.length}):${torrents.map((t) => `\n  ${t}`).join('')}`);
      console.log(`[relay] banned members (${members.length}):${members.map((m) => `\n  ${m}`).join('')}`);
    }
  } catch (err) {
    console.error(`[relay] ${err.message}`);
    process.exit(1);
  }
} else {
  console.log('node tools/relay.mjs --serve | --deploy | --block <hash> | --unblock <hash> | --ban <address> | --unban <address> | --refused');
}
