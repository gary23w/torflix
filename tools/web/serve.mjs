// SPDX-License-Identifier: MIT OR Apache-2.0
//
// Serves the built web app on this computer the way a static host does, to try it:
//
//   node tools/web/build.mjs && node tools/web/serve.mjs [--dir dist/web] [--port 5180]
//
// Plain files, no special headers, on 127.0.0.1 only.

import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const DIR = path.resolve(ROOT, arg('--dir', path.join('dist', 'web')));
const PORT = Number(arg('--port', process.env.PORT ?? 5180));
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', json: 'application/json', map: 'application/json' };

http
  .createServer(async (req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = path.join(DIR, pathname);
    if (!file.startsWith(DIR + path.sep) || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await fsp.readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404).end();
    }
  })
  .listen(PORT, '127.0.0.1', () => console.log(`[web] http://127.0.0.1:${PORT}/ serves ${path.relative(ROOT, DIR) || DIR}`));
