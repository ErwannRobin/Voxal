// `make likeness-test`: serves the real-face test page (test-page.html) to THIS
// computer only. Not part of the app. See docs/avatar-likeness.md, "The test page".
//
// The Content-Security-Policy is the promise kept by the browser rather than by
// the code: the page may talk to this server and to nothing else, and this
// server only answers GETs for files. It has nowhere to put a picture.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUnder } from './serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../src');
const PORT = Number(process.env.PORT || 8099);
const OWN = { '/': 'test-page.html', '/test-page.js': 'test-page.js', '/fit-map.bin': 'fit-map.bin', '/fit-head.bin': 'fit-head.bin' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

for (const f of ['assets/seg/face_landmarker.task', 'assets/seg/vision_bundle.mjs']) {
  if (!fs.existsSync(path.join(SRC, f))) {
    console.error(`✗ src/${f} is missing. Run: make likeness-test`);
    process.exit(1);
  }
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const own = Object.hasOwn(OWN, url) ? OWN[url] : null;
  const body = req.method !== 'GET' ? null : own ? fs.readFileSync(path.join(HERE, own)) : readUnder(SRC, url);
  if (!body) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(own || url)] || 'application/octet-stream',
    'Content-Security-Policy': CSP,
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  });
  res.end(body);
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `✗ Port ${PORT} is busy. Try: PORT=8123 make likeness-test` : e);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Face test page: http://localhost:${PORT}   (only this computer can open it; Ctrl+C stops it)`);
});
