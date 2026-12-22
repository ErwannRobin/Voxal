#!/usr/bin/env node
// Draws the avatar picker's small pictures, src/assets/avatar/thumbs/<id>.jpg,
// with the app's own renderer. Run it again when an avatar is added or its look
// changes; the pictures are committed.
//
//   node scripts/avatar-thumbs.mjs           the pictures
//   node scripts/avatar-thumbs.mjs --sheet <file.png>   one large sheet, to look at
//
// CHROMIUM=<path> picks a browser.
/* global document, FaceAvatar */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { readUnder } from './avatar-likeness/serve.mjs';

const args = process.argv.slice(2), sheet = args.includes('--sheet') ? args[args.indexOf('--sheet') + 1] : null;
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const OUT = path.join(SRC, 'assets/avatar/thumbs');
const srv = http.createServer((q, r) => {
  const u = q.url.split('?')[0], b = u === '/' ? '<!doctype html><body><script src="/face-avatar.js"></script>' : readUnder(SRC, u);
  r.writeHead(b ? 200 : 404, { 'Content-Type': u === '/' ? 'text/html' : u.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' });
  r.end(b || '');
}).listen(0, '127.0.0.1');
await new Promise((r) => srv.on('listening', r));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage();
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/GPU stall|favicon|404/.test(m.text())) console.error(m.text().slice(0, 800)); });
  await page.goto(`http://127.0.0.1:${srv.address().port}/`);
  const pictures = await page.evaluate(async (large) => {
    const W = 960, H = 720, out = {}, all = document.createElement('canvas');
    all.width = 4 * 480; all.height = 2 * Math.ceil(FaceAvatar.AVATARS.length / 4) * 360;
    const pose = (yaw, named) => ({ seq: 0, present: true, q: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], t: [0, 0, -50], shapes: FaceAvatar.BLENDSHAPES.map((n) => named[n] || 0) });
    const smile = { mouthSmileLeft: 0.55, mouthSmileRight: 0.55 };
    // Somebody made up, for the avatar that looks like its owner.
    const { encodeTraits } = await import('/avatar/traits.js');
    const somebody = encodeTraits({
      skin: [214, 164, 136], hair: [92, 48, 26], brow: [70, 40, 26], iris: [84, 110, 84], lips: [176, 92, 86], shirt: [232, 176, 66], frame: [32, 34, 44],
      face: Array(34).fill(0), reach: [0, 1.05, 1.15, 1.35, 1.45, 1.5, 1.5, 1.5, 1.45, 1.35, 1.15, 1.05, 0], line: [0.35, 0.65, 0.72, 0.78, 0.82, 0.7, 0.35],
      long: [0, 0], wide: [1, 1], curl: [0.9], beard: [0, 0, 0, 0], browSize: [1.1], glasses: [1], lens: [0.33], rim: [0.8], lids: [0, 0]
    });
    for (const [i, a] of FaceAvatar.AVATARS.entries()) {
      const r = FaceAvatar.createRenderer({ seed: 'thumb', style: a.id, width: W, height: H });
      if (a.own) r.setTraits(somebody);
      // The pixelated face is a mosaic of somebody's picture: of a 3D face here.
      if (a.pixel) r.setStyle('face1');
      if (!(await r.ready3d()) && a.head) throw new Error(a.id + ': no 3D head');
      r.push({ ...pose(0.3, smile), seq: 1 }); r._settle();
      const c = document.createElement('canvas');
      c.width = c.height = 128;
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(r.canvas, W / 2 - 290, 40, 580, 580, 0, 0, 128, 128);
      if (a.pixel) {                    // blocks over the head, the shoulders as they are
        const small = document.createElement('canvas');
        small.width = small.height = 16;
        const s = small.getContext('2d');
        s.imageSmoothingQuality = 'high';
        s.drawImage(c, 0, 0, 16, 16);
        g.imageSmoothingEnabled = false;
        g.drawImage(small, 3, 1, 10, 12, 24, 8, 80, 96);
      }
      if (a.own) {                      // a viewfinder: this one is made from your camera
        g.strokeStyle = '#fff'; g.lineWidth = 5; g.lineCap = g.lineJoin = 'round';
        for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { g.beginPath(); g.moveTo(64 + x * 52, 64 + y * 32); g.lineTo(64 + x * 52, 64 + y * 52); g.lineTo(64 + x * 32, 64 + y * 52); g.stroke(); }
      }
      out[a.id] = c.toDataURL('image/jpeg', 0.86).split(',')[1];
      if (large) {
        const x = (i % 4) * 480, y = Math.floor(i / 4) * 720, s = all.getContext('2d');
        s.drawImage(r.canvas, x, y, 480, 360);
        r.push({ ...pose(-0.6, { jawOpen: 0.7, eyeBlinkLeft: 0.7, eyeLookOutRight: 0.6, browInnerUp: 0.8 }), seq: 2 }); r._settle();
        s.drawImage(r.canvas, x, y + 360, 480, 360);
      }
      r.destroy();
    }
    return { out, sheet: large ? all.toDataURL('image/png').split(',')[1] : null };
  }, !!sheet);
  if (sheet) fs.writeFileSync(sheet, Buffer.from(pictures.sheet, 'base64'));
  else {
    fs.mkdirSync(OUT, { recursive: true });
    for (const [id, b] of Object.entries(pictures.out)) fs.writeFileSync(path.join(OUT, id + '.jpg'), Buffer.from(b, 'base64'));
    console.log(`${Object.keys(pictures.out).length} pictures → src/assets/avatar/thumbs/`);
  }
} finally { await browser.close(); srv.close(); }
