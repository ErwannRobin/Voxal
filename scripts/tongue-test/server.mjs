// `make tongue-test`: serves the tongue test page (page.html) to THIS computer
// only. Not part of the app. See docs/avatar-camera.md, Tongue.
//
// The Content-Security-Policy keeps the page's promise in the browser: it may
// talk to this server and to nothing else, and this server only hands out files.
// The two Cross-Origin headers are those of the web deploy; they allow threads.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUnder } from '../avatar-likeness/serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../src');
const PORT = Number(process.env.PORT ?? 8098);
const OWN = { '/': 'page.html', '/tongue-test.js': 'page.js' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };
const CSP = "default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'unsafe-inline'; connect-src 'self' blob:; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const own = Object.hasOwn(OWN, url) ? OWN[url] : null;
  const body = req.method !== 'GET' ? null : own ? fs.readFileSync(path.join(HERE, own)) : readUnder(SRC, url);
  if (!body) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(own || url)] || 'application/octet-stream',
    'Content-Security-Policy': CSP,
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
  res.end(body);
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `✗ Port ${PORT} is busy. Try: PORT=8123 make tongue-test` : e);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Tongue test page: http://localhost:${server.address().port}   (only this computer can open it; Ctrl+C stops it)`);
});
