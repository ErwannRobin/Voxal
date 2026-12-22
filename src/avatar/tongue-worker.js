// Runs GLR-small (glr.js) for the tongue away from the page's thread: on a
// computer's processor one picture is a tenth of a second.
//
// In:  { type: 'load', base, backend? ('webgpu' | 'wasm': only that one) }
//      { type: 'read', id, picture: ImageBitmap 448 x 448, points?: true }
// Out: { type: 'ready', backend, ms } | { type: 'failed', error }
//      { type: 'reading', id, ms, spread, side, corners, points?, sd? }
import { readPoints, SIZE } from './tongue.js';
import { openGlr } from './glr.js';

let glr = null;
const canvas = new OffscreenCanvas(SIZE, SIZE);
const ctx = canvas.getContext('2d', { willReadFrequently: true });

async function load({ base, backend }) {
  glr = await openGlr(base, backend);
  // The first pictures say nothing about speed.
  await glr.run();
  const times = [];
  for (let i = 0; i < 3; i++) { const t = performance.now(); await glr.run(); times.push(performance.now() - t); }
  return { backend: glr.backend, ms: times.sort((a, b) => a - b)[1] };
}

async function read({ id, picture, points }) {
  const t = performance.now();
  ctx.drawImage(picture, 0, 0);
  picture.close();
  const [xy, variances] = await glr.run(ctx.getImageData(0, 0, SIZE, SIZE).data);
  const reading = readPoints(xy, variances);
  self.postMessage({ type: 'reading', id, ms: performance.now() - t, ...reading, ...(points ? { points: Array.from(xy), sd: Array.from(variances, (v) => Math.sqrt(Math.max(0, v))) } : {}) });
}

const failed = (e) => self.postMessage({ type: 'failed', error: String((e && e.message) || e) });
self.onmessage = ({ data }) => {
  if (data.type === 'load') load(data).then((r) => self.postMessage({ type: 'ready', ...r }), failed);
  else if (data.type === 'read') read(data).catch(failed);
};
