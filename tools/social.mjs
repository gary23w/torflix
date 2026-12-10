// SPDX-License-Identifier: MIT OR Apache-2.0
//
// The community service (social/): copies the code it shares with the app from
// src/shared/social into social/lib, then
//
//   node tools/social.mjs            only that
//   node tools/social.mjs --serve    runs the service on this computer (port 8788, or PORT),
//                                    keeping everything in memory until it stops
//   node tools/social.mjs --deploy   deploys it to Vercel (project torflix-social), in production
//
// To try the app against the local one: Settings, Community service, http://127.0.0.1:8788.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const social = path.join(root, 'social');
const lib = path.join(social, 'lib', 'shared', 'social');

fs.rmSync(path.join(social, 'lib'), { recursive: true, force: true });
fs.mkdirSync(lib, { recursive: true });
for (const f of fs.readdirSync(path.join(root, 'src', 'shared', 'social'))) {
  if (f.endsWith('.js')) fs.copyFileSync(path.join(root, 'src', 'shared', 'social', f), path.join(lib, f));
}
console.log('[social] social/lib: the community service code');

if (process.argv.includes('--serve')) {
  const { createSocial } = await import(pathToFileURL(path.join(lib, 'service.js')));
  const { MemoryStore } = await import(pathToFileURL(path.join(lib, 'store.js')));
  // SOCIAL_OWNERS (or --owner <address>, repeated): who moderates this copy.
  const owners = [...(process.env.SOCIAL_OWNERS ?? '').split(','), ...process.argv.flatMap((a, i, all) => (a === '--owner' ? [all[i + 1]] : []))].map((a) => String(a ?? '').trim()).filter(Boolean);
  // A signer of its own, new each run: passes and a blocklist for bridges that use this copy.
  const { signerOf } = await import(pathToFileURL(path.join(lib, 'pass.js')));
  const handle = createSocial({ store: new MemoryStore(), owners, signer: await signerOf() });
  const port = Number(process.env.PORT ?? 8788);
  http
    .createServer(async (req, res) => {
      const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...headers, 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' }).end();
        return;
      }
      const url = new URL(req.url, 'http://x');
      if (!url.pathname.startsWith('/v1/social/')) return res.writeHead(404, headers).end('{"error":"unknownPath"}');
      let text = '';
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 8192) return res.writeHead(413, headers).end('{"error":"tooLarge"}');
      }
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        return res.writeHead(400, headers).end('{"error":"json"}');
      }
      const out = await handle({ method: req.method, path: url.pathname.slice('/v1/social'.length), query: url.searchParams, body, token: /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null, ip: String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '') });
      res.writeHead(out.status, headers).end(JSON.stringify(out.body));
    })
    .listen(port, '127.0.0.1', () => console.log(`[social] http://127.0.0.1:${port}/v1/social/ (in memory)`));
} else if (process.argv.includes('--deploy')) {
  const run = (args) => {
    const r = process.platform === 'win32' ? spawnSync('cmd.exe', ['/d', '/c', 'vercel', ...args], { cwd: social, stdio: 'inherit' }) : spawnSync('vercel', args, { cwd: social, stdio: 'inherit' });
    if (r.status !== 0) process.exit(r.status ?? 1);
  };
  if (!fs.existsSync(path.join(social, '.vercel', 'project.json'))) run(['link', '--yes', '--project', 'torflix-social']);
  run(['deploy', '--prod', '--yes']);
}
