// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The Torflix relay (relay/):
//
//   node tools/relay.mjs --serve    runs it on this computer (port 8790, or PORT), open to
//                                   anyone on it: no accounts, no allowances
//   node tools/relay.mjs --deploy   deploys it to Vercel (project torflix-relay), in production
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
  if (!fs.existsSync(path.join(relay, '.vercel', 'project.json'))) run(['link', '--yes', '--project', 'torflix-relay']);
  run(['deploy', '--prod', '--yes']);
} else {
  console.log('node tools/relay.mjs --serve | --deploy');
}
