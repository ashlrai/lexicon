#!/usr/bin/env node
/** Tiny static server for site/dist (npm run dev:site). No dependencies. */
import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), 'dist');
const port = Number(process.env.PORT ?? 4173);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  // install.sh is copied into dist; text/plain so a browser shows it and curl | sh reads it.
  '.sh': 'text/plain; charset=utf-8' };

const server = createServer((req, res) => {
  let decoded;
  try {
    decoded = decodeURIComponent((req.url ?? '/').split('?')[0]);
  } catch {
    // A malformed escape (`/%E0`) threw out of the handler and stopped the server.
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('bad request');
    return;
  }
  const path = normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  let file = join(dist, path);
  if (!file.startsWith(dist)) file = dist;
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(file).pipe(res);
});
server.listen(port, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  process.stdout.write(`serving ${dist} at http://localhost:${actualPort}\n`);
});
