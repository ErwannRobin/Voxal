#!/usr/bin/env node
// Draws the 3D avatar head without and with its finer skin, hair, eyes and shadows, side by
// side, and measures both. See docs/avatar-camera.md, "Finer shading".
//
//   node scripts/avatar-preview.mjs [folder]          pictures (default avatar-previews/)
//   node scripts/avatar-preview.mjs --pictures        without the timing
//   node scripts/avatar-preview.mjs --gpu [folder]    on this machine's real graphics chip
//
// CHROMIUM=<path> picks a browser.
/* global document */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { readUnder } from './avatar-likeness/serve.mjs';

const args = process.argv.slice(2), gpu = args.includes('--gpu');
const out = args.find((a) => !a.startsWith('--')) || 'avatar-previews';
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src');
const MIME = { '.js': 'text/javascript' };
fs.mkdirSync(out, { recursive: true });
const srv = http.createServer((q, r) => {
  const u = q.url.split('?')[0], b = u === '/' ? '<!doctype html><body>' : readUnder(SRC, u);
  r.writeHead(b ? 200 : 404, { 'Content-Type': u === '/' ? 'text/html' : MIME[path.extname(u)] || 'application/octet-stream' });
  r.end(b || '');
}).listen(0, '127.0.0.1');
await new Promise((r) => srv.on('listening', r));
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  ...(gpu ? { channel: process.env.CHROMIUM ? undefined : 'chromium', args: ['--use-angle=' + (process.platform === 'darwin' ? 'metal' : 'default'), '--ignore-gpu-blocklist'] }
    : { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }),
});
let failed = false;
try {
  const page = await browser.newPage();
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/GPU stall|favicon|404/.test(m.text())) { failed ||= /shader|program|cannot take/i.test(m.text()); console.error(m.text().slice(0, 1500)); } });
  await page.goto(`http://127.0.0.1:${srv.address().port}/`);
  const run = (o) => page.evaluate(async ({ cases, w, h, crop, frames }) => {
    const { createHead } = await import('/avatar/gnm-head.js');
    const sheet = document.createElement('canvas'), [cx, cy, cw, ch] = crop;
    sheet.width = cw * cases.length; sheet.height = ch * 2;
    const sx = sheet.getContext('2d'), ms = [];
    const names = ['mouthSmileLeft', 'mouthSmileRight', 'jawOpen', 'eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookOutLeft', 'eyeLookInRight', 'eyeLookUpLeft', 'eyeLookUpRight'];
    for (let row = 0; row < 2; row++) {
      const t = [];
      for (const [i, c] of cases.entries()) {
        const head = await createHead({ shapeNames: names, ...c, fine: !!row });
        const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        const st = (yaw) => { const a = yaw * Math.PI / 360; return { shapes: names.map((n) => (c.does || {})[n] || 0), shape: (n) => (c.does || {})[n] || 0, q: [0, Math.sin(a), 0, Math.cos(a)], t: [0, 0, -42] }; };
        const g = ctx.createLinearGradient(0, 0, w, h); g.addColorStop(0, '#8d99a6'); g.addColorStop(1, '#4c5662');
        ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
        head.draw(ctx, w, h, st(c.yaw || 0));
        sx.drawImage(cv, cx, cy, cw, ch, i * cw, row * ch, cw, ch);
        // getImageData waits for the chip: the whole cost of a frame, not only the call.
        for (let k = 0; k < frames; k++) { const t0 = performance.now(); head.draw(ctx, w, h, st(k)); ctx.getImageData(0, 0, 1, 1); if (k > 2) t.push(performance.now() - t0); }
        head.dispose();
      }
      t.sort((a, b) => a - b);
      ms.push(t.length ? +t[t.length >> 1].toFixed(1) : null);
    }
    return { png: sheet.toDataURL('image/png').split(',')[1], ms };
  }, o);
  const who = [
    { seed: 11, skin: '#e0ac85', hair: '#5a3825', shirt: '#3a4a5c', look: { hair: 0, eyes: '#4f7596' }, yaw: 22 },
    { seed: 5, skin: '#7d4f33', hair: '#1b1b22', shirt: '#2f9e7a', look: { hair: 2, eyes: '#3f2a1c' }, yaw: -18, does: { mouthSmileLeft: 0.5, mouthSmileRight: 0.5 } },
    { seed: 23, skin: '#f2c9a8', hair: '#a0662f', shirt: '#8a55c9', look: { hair: 3, eyes: '#5f7f55' }, yaw: 28 },
    { seed: 8, skin: '#c68863', hair: '#d8b067', shirt: '#d6573d', look: { hair: 1, eyes: '#6b4a2f' }, yaw: -30 },
  ];
  const save = (n, r) => fs.writeFileSync(path.join(out, n), Buffer.from(r.png, 'base64'));
  save('close.png', await run({ cases: who, w: 1600, h: 1200, crop: [450, 60, 700, 960], frames: 0 }));
  // Facing the camera and turned a little: where the nose, chin and fringe cast.
  save('shadows.png', await run({ cases: [{ ...who[0], yaw: 0 }, { ...who[3], yaw: 12 }, { ...who[2], yaw: -20 }], w: 1200, h: 900, crop: [300, 40, 600, 860], frames: 0 }));
  // The eyes at work: wide of centre, up, half shut, shut.
  const side = { eyeLookOutLeft: 0.8, eyeLookInRight: 0.8 }, both = (k, v) => ({ [k + 'Left']: v, [k + 'Right']: v });
  save('eyes.png', await run({ cases: [side, both('eyeLookUp', 0.8), both('eyeBlink', 0.35), both('eyeBlink', 0.75)].map((does) => ({ ...who[0], yaw: 0, does })), w: 2400, h: 1800, crop: [890, 640, 620, 260], frames: 0 }));
  const n = args.includes('--pictures') ? 0 : gpu ? 60 : 12, tile = await run({ cases: who, w: 640, h: 480, crop: [120, 0, 400, 480], frames: n });
  save('tile.png', tile);
  const big = await run({ cases: who.slice(0, 2), w: 1280, h: 960, crop: [0, 0, 1280, 960], frames: n });
  const chip = await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'), e = g.getExtension('WEBGL_debug_renderer_info'); return g.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : g.RENDERER); });
  console.log(`${chip}\nms a head and frame, median: today → finer\n  640x480   ${tile.ms.join(' → ')}\n  1280x960  ${big.ms.join(' → ')}\n→ ${out}/close.png, shadows.png, eyes.png, tile.png`);
} finally { await browser.close(); srv.close(); }
process.exit(failed ? 1 : 0);
