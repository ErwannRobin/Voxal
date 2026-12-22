#!/usr/bin/env node
// The "looks like me" avatar on real people (docs/avatar-lookalike.md): runs the
// clips of tests/bench/integration (`node scripts/integration-footage.mjs`)
// through the app's own tracker, measuring and drawing code. Writes one sheet:
// a row a clip, the camera beside the avatar at three moments; and prints what
// was measured.
//
//   node scripts/avatar-lookalike/clips.mjs [folder] [--clips id,id] [--step 2] [--faces]
//   ... --clips a+b     clip b takes over from a in front of the same camera
//
// --faces instead measures the "is it still the same person" check between all
// clips. Pictures are of Pexels footage: look at them, do not commit them.
/* global document, createImageBitmap, FaceAvatar, VideoEffects */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { readUnder } from '../avatar-likeness/serve.mjs';

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const only = opt('--clips', ''), step = +opt('--step', 2), faces = args.includes('--faces');
const out = args.find((a) => !a.startsWith('--')) || 'avatar-previews';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FOOTAGE = path.join(ROOT, 'bench-results/integration/footage');
const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.jpg': 'image/jpeg' };
const PAGE = '<!doctype html><body><script src="/video-scenes.js"></script><script src="/video-effects.js"></script><script src="/face-avatar.js"></script>';
fs.mkdirSync(out, { recursive: true });
const have = fs.readdirSync(FOOTAGE).filter((d) => /^(pexels|pond5)/.test(d));
const ids = only ? only.split(',').map((o) => o.split('+').map((x) => have.find((d) => d.includes(x))).join('+')) : have;
const srv = http.createServer((q, r) => {
  const u = q.url.split('?')[0];
  const b = u === '/' ? PAGE : u.startsWith('/footage/') ? readUnder(FOOTAGE, u.slice(8)) : readUnder(path.join(ROOT, 'src'), u);
  r.writeHead(b ? 200 : 404, { 'Content-Type': u === '/' ? 'text/html' : MIME[path.extname(u)] || 'application/octet-stream' });
  r.end(b || '');
}).listen(0, '127.0.0.1');
await new Promise((r) => srv.on('listening', r));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

async function run(id) {
  const page = await browser.newPage();
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/GPU stall|favicon|404|gl_context|landmark_projection|inference_feedback|OpenGL error checking|INFO:|ERR_/.test(m.text())) console.error(id + ': ' + m.text().slice(0, 400)); });
  await page.goto(`http://127.0.0.1:${srv.address().port}/`);
  const clips = id.split('+').map((c) => JSON.parse(fs.readFileSync(path.join(FOOTAGE, c, 'clip.json')))), clip = { fps: clips[0].fps, frames: clips.reduce((n, c) => n + c.frames, 0) };
  const files = clips.flatMap((c) => Array.from({ length: c.frames }, (_, i) => `/footage/${c.id}/${String(i).padStart(4, '0')}.jpg`));
  const res = await page.evaluate(async ({ files, n, fps, step, faces }) => {
    const [cap, mod, wire] = await Promise.all(['traits-capture', 'gnm-head', 'traits'].map((f) => import(`/avatar/${f}.js`)));
    const rt = await VideoEffects.loadVisionRuntime();
    const lmk = await rt.FaceLandmarker.createFromOptions(rt.fileset, { baseOptions: { modelAssetPath: '/assets/seg/face_landmarker.task', delegate: 'CPU' }, runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true });
    const hair = FaceAvatar.createHairSegmenter(rt), made = [], ms = [], samples = [];
    let at = 0, traits = null;
    const capture = cap.createTraitCapture({ segment: (c) => hair.segment(c), onTraits: (t) => { made.push(+(at / 1000).toFixed(1)); traits = wire.decodeTraits(wire.encodeTraits(t)); } });
    const src = document.createElement('canvas'), g = src.getContext('2d'), want = [0.35, 0.65, 0.95].map((p) => Math.floor(p * n / step));
    const W = 480, H = 360, sheet = document.createElement('canvas');
    sheet.width = W * 6; sheet.height = H;
    const sx = sheet.getContext('2d');
    for (let f = 0, k = 0; f < n; f += step, k++) {
      const img = await createImageBitmap(await (await fetch(files[f])).blob());
      if (src.width !== img.width || src.height !== img.height) { src.width = img.width; src.height = img.height; }
      g.drawImage(img, 0, 0); img.close();
      const ts = at = f / fps * 1000 + 1, r = lmk.detectForVideo(src, ts), lm = r.faceLandmarks[0];
      if (!lm) { capture.feed(src, null, src.width, src.height, [0, 0, 0, 1], () => 0, ts); continue; }
      const shapes = FaceAvatar.shapesFromCategories(r.faceBlendshapes[0].categories), pose = FaceAvatar.poseFromMatrix(r.facialTransformationMatrixes[0].data);
      const shape = (s) => shapes[FaceAvatar.BLENDSHAPES.indexOf(s)], t0 = performance.now(), busy = capture.info().busy;
      capture.feed(src, lm, src.width, src.height, pose.q, shape, ts);
      for (let i = 0; i < 400 && capture.info().busy; i++) await new Promise((r2) => setTimeout(r2, 2));
      if (!busy && performance.now() - t0 > 20) ms.push(Math.round(performance.now() - t0));
      if (faces) { samples.push({ t: Array.from(capture._tones(src, lm, src.width, src.height)), p: lm.flatMap((q) => [q.x * src.width, -q.y * src.height, -q.z * src.width]) }); continue; }
      const col = want.indexOf(k);
      if (col < 0) continue;
      const w = src.width, h = src.height, size = Math.hypot((lm[10].x - lm[152].x) * w, (lm[10].y - lm[152].y) * h), z = 172 / size;
      sx.save(); sx.beginPath(); sx.rect(col * 2 * W, 0, W, H); sx.clip();
      sx.drawImage(src, col * 2 * W + W / 2 - (lm[10].x + lm[152].x) / 2 * w * z, 185 - (lm[10].y + lm[152].y) / 2 * h * z, w * z, h * z);
      sx.restore();
      if (!traits) continue;
      const head = await mod.createHead({ seed: 1, traits, shapeNames: FaceAvatar.BLENDSHAPES }), cv = document.createElement('canvas');
      cv.width = 640; cv.height = 480;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#46505c'; ctx.fillRect(0, 0, 640, 480);
      head.draw(ctx, 640, 480, { shapes, shape, q: pose.q, t: [0, 0, -50], hands: [], room: 0, tongueSide: 0 });
      sx.drawImage(cv, (col * 2 + 1) * W, 0, W, H);
      head.dispose();
    }
    if (faces) return { samples };
    ms.sort((a, b) => a - b);
    const round = {};
    if (traits) for (const k of Object.keys(traits)) round[k] = traits[k].map((v) => +v.toFixed(wire.COLORS.includes(k) ? 0 : 2)).join(' ');
    return { png: sheet.toDataURL('image/jpeg', 0.9), madeAt: made, g: globalThis.__g, measureMs: ms[ms.length >> 1], ...round };
  }, { files, n: clip.frames, fps: clip.fps, step, faces });
  await page.close();
  return res;
}
try {
  const all = await Promise.all(ids.map((id) => run(id).then((r) => [id, r])));
  if (faces) {
    // Both signals of the check, between pictures of the same clip and of different ones.
    const { alike, shapeGap, sameness } = await import('../../src/avatar/traits-capture.js');
    const rows = [], one = (v) => { v.sort((p, q) => p - q); return [0.01, 0.5, 0.99].map((p) => v[Math.floor(p * (v.length - 1))].toFixed(3)).join(' '); };
    for (const [ia, a] of all) for (const [ib, b] of all) {
      const tones = [], gaps = [], both = [];
      for (const x of a.samples.filter((_, i) => i % 3 === 0)) for (const y of b.samples.filter((_, i) => i % 3 === 0)) if (x !== y) { tones.push(alike(x.t, y.t)); gaps.push(shapeGap(x.p, y.p)); both.push(sameness(tones.at(-1), gaps.at(-1))); }
      if (tones.length) rows.push(`${ia === ib ? 'same ' : 'other'} ${ia} ${ib}  tones ${one(tones)}  shape ${one(gaps)}  together ${one(both)}`);
    }
    console.log(rows.sort().join('\n'));
  } else {
    const page = await browser.newPage(), rows = all.map(([, r]) => r.png);
    const png = await page.evaluate(async (list) => {
      const im = await Promise.all(list.map(async (u) => createImageBitmap(await (await fetch(u)).blob()))), c = document.createElement('canvas');
      c.width = im[0].width / 1.5; c.height = im.length * im[0].height / 1.5;
      im.forEach((x, i) => c.getContext('2d').drawImage(x, 0, i * x.height / 1.5, c.width, x.height / 1.5));
      return c.toDataURL('image/jpeg', 0.9);
    }, rows);
    fs.writeFileSync(path.join(out, 'lookalike.jpg'), Buffer.from(png.split(',')[1], 'base64'));
    for (const [id, r] of all) { delete r.png; console.log(id, JSON.stringify(r)); }
  }
} finally { await browser.close(); srv.close(); }
