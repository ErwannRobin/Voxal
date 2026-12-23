#!/usr/bin/env node
// The photo head on real people (docs/avatar-lookalike.md): the clips of
// tests/bench/integration (`make integration-footage`), or folders of pictures of
// one person, through the app's own picking, fit, paint and drawing code. One row a
// person: camera, texture, the head in that pose, from the front, turned both ways.
//
//   node scripts/avatar-lookalike/photo.mjs [folder] [--clips id,id] [--dir pictures/] [--points glr|mediapipe]
//
// Needs make seg-assets face-assets tongue-assets. The pictures are of real people:
// look at them, do not commit them.
/* global document, createImageBitmap, FaceAvatar, VideoEffects, Worker */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { readUnder } from '../avatar-likeness/serve.mjs';

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const only = opt('--clips', ''), dir = opt('--dir', ''), kind = opt('--points', 'glr'), out = args.find((a) => !a.startsWith('--')) || 'avatar-previews';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FOOTAGE = dir ? path.resolve(dir) : path.join(ROOT, 'bench-results/integration/footage');
const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.jpg': 'image/jpeg' };
const PAGE = '<!doctype html><body><script src="/video-scenes.js"></script><script src="/video-effects.js"></script><script src="/face-avatar.js"></script>';
fs.mkdirSync(out, { recursive: true });
const ids = fs.readdirSync(FOOTAGE).filter((d) => fs.statSync(path.join(FOOTAGE, d)).isDirectory() && (!only || only.split(',').some((o) => d.includes(o))));
const srv = http.createServer((q, r) => {
  const u = q.url.split('?')[0], b = u === '/' ? PAGE : u.startsWith('/footage/') ? readUnder(FOOTAGE, u.slice(8)) : readUnder(path.join(ROOT, 'src'), u);
  r.writeHead(b ? 200 : 404, { 'Content-Type': u === '/' ? 'text/html' : MIME[path.extname(u)] || 'application/octet-stream' });
  r.end(b || '');
}).listen(0, '127.0.0.1');
await new Promise((r) => srv.on('listening', r));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const one = async (id) => {
    const files = fs.readdirSync(path.join(FOOTAGE, id)).filter((f) => f.endsWith('.jpg')).sort(), pick = files.length > 12 ? files.filter((_, i) => i % 3 === 0) : files;
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error(id, e));
    page.on('console', (m) => { if (/warn|error/.test(m.type()) && !/GPU|404|gl_|INFO|WebGL|landmark|inference|OpenGL/.test(m.text())) console.error(id, m.text().slice(0, 300)); });
    await page.goto(`http://127.0.0.1:${srv.address().port}/`);
    const r = await page.evaluate(async ({ urls, glr }) => {
      const [traitMod, photoMod, mod, wire] = await Promise.all(['traits-capture', 'photo-capture', 'gnm-head', 'traits'].map((f) => import(`/avatar/${f}.js`)));
      const rt = await VideoEffects.loadVisionRuntime(), hair = FaceAvatar.createHairSegmenter(rt), names = FaceAvatar.BLENDSHAPES, rest = (ms) => new Promise((ok) => setTimeout(ok, ms));
      const lmk = await rt.FaceLandmarker.createFromOptions(rt.fileset, { baseOptions: { modelAssetPath: '/assets/seg/face_landmarker.task', delegate: 'CPU' }, runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true });
      let traits = null, photo = null, info = null, front = null, better = false;
      const sizes = [], looks = traitMod.createTraitCapture({ segment: (c) => hair.segment(c), onTraits: (t) => { traits = wire.decodeTraits(wire.encodeTraits(t)); } });
      const worker = () => { const w = new Worker('/avatar/photo-worker.js', { type: 'module' }); w.addEventListener('message', (e) => { if (e.data.type === 'better') better = true; }); return w; };
      const capture = photoMod.createPhotoCapture({ segment: (c) => hair.segment(c), names, glr, worker, onPhoto: (b, i) => { photo = b; info = i; sizes.push(+(b.length / 1000).toFixed(1)); } });
      const src = document.createElement('canvas'), g = src.getContext('2d', { willReadFrequently: true });
      for (const [k, u] of urls.entries()) {
        const img = await createImageBitmap(await (await fetch(u)).blob()), w = src.width = img.width, h = src.height = img.height, at = 1 + k * 125;
        g.drawImage(img, 0, 0); img.close();
        const d = lmk.detectForVideo(src, at), lm = d.faceLandmarks[0];
        if (!lm) continue;
        const shapes = FaceAvatar.shapesFromCategories(d.faceBlendshapes[0].categories), q = FaceAvatar.poseFromMatrix(d.facialTransformationMatrixes[0].data).q, shape = (s) => shapes[names.indexOf(s)];
        looks.feed(src, lm, w, h, q, shape, at);
        capture.feed(src, lm, w, h, q, shapes, shape, at);
        while (looks.info().busy || (capture.info().busy && !photo)) await rest(4);
        const score = traitMod.awkwardness({ q, shape, moved: 0, facePx: 200 });
        if (!front || score < front.score) { const cv = document.createElement('canvas'), c = photoMod.cropOf(lm, w, h); cv.width = cv.height = 420; cv.getContext('2d').drawImage(src, c.x, c.y, c.side, c.side, 0, 0, 420, 420); front = { score, cv, q, shapes }; }
      }
      if (!front) return null;
      for (let i = 0; glr && !better && i < 600; i++) await rest(50);
      while (capture.info().busy) await rest(20);
      capture._paint();
      while (capture.info().busy) await rest(20);
      if (!photo) return { state: JSON.stringify(capture.info()) };
      const T = 420, sheet = document.createElement('canvas'), x = sheet.getContext('2d'), face = await mod.openPhoto(photo);
      sheet.width = T * 6; sheet.height = T;
      x.drawImage(front.cv, 0, 0); x.drawImage(face.picture, 0, 0, face.picture.width, face.picture.width, T, 0, T, T);
      const t0 = performance.now(), head = await mod.createHead({ seed: 1, traits, shapeNames: names, photo: face }), headMs = Math.round(performance.now() - t0), by = (a) => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
      [[front.shapes, front.q], [new Float32Array(52), by(0)], [new Float32Array(52), by(0.6)], [new Float32Array(52), by(-0.6)]].forEach(([shapes, q], i) => {
        const cv = document.createElement('canvas'); cv.width = 760; cv.height = 570; const c = cv.getContext('2d'); c.fillStyle = '#46505c'; c.fillRect(0, 0, 760, 570);
        head.draw(c, 760, 570, { shapes, shape: (s) => shapes[names.indexOf(s)], q, t: [0, 0, -50], hands: [], room: 0, tongueSide: 0 });
        x.drawImage(cv, 170, 60, 420, 420, T * (2 + i), 0, T, T);
      });
      head.dispose();
      return { jpg: sheet.toDataURL('image/jpeg', 0.9), kind: info.kind, views: info.views + '/' + info.tried, off: info.off.map((q) => q.toFixed(1)).join(' '), paintMs: Math.round(info.ms), headMs, kB: sizes.join(' '), seen: +info.seen.toFixed(2) };
    }, { urls: pick.map((f) => `/footage/${id}/${f}`), glr: kind === 'glr' });
    await page.close();
    if (!r || !r.jpg) { console.log(id, r ? r.state : 'no face'); return; }
    fs.writeFileSync(path.join(out, `photo-${id}.jpg`), Buffer.from(r.jpg.split(',')[1], 'base64'));
    delete r.jpg;
    console.log(id, JSON.stringify(r));
  };
  // A few at a time: each runs its models on the processor.
  const line = ids.slice();
  await Promise.all(Array.from({ length: Math.max(1, Math.min(6, os.cpus().length >> 1)) }, async () => { while (line.length) await one(line.shift()); }));
} finally { await browser.close(); srv.close(); }
