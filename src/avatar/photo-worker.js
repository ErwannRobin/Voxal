// Makes the photo of the "looks like me" avatar (docs/avatar-lookalike.md) away from
// the page's thread: landmarks, fit, painting, JPEG.
//
// In:  { type: 'load', assets, glr: use Google's landmarks where its files are }
//      { type: 'view', key, picture: ImageBitmap 448 x 448, w, h, crop, q, weights,
//        marks: Float32Array (MediaPipe's, px of the camera's picture), hair, white }
//        (another one with a key replaces it)
//      { type: 'forget' }                 all views
//      { type: 'paint', id }              from the views so far, 'front' first
// Out: { type: 'ready' }, once a paint can be asked for
//      { type: 'better' }                 Google's landmarks are there from now on
//      { type: 'photo', id, bytes, kind, seen, ms, off, tried, views } | { type: 'none', id }
//      { type: 'failed', error }
import { parse } from './gnm-file.js';
import { fitModel, fitWell } from './photo-fit.js';
import { createBaker } from './photo-bake.js';
import { encodePhoto, restingShapes, SIDE } from './photo.js';
import { openGlr } from './glr.js';
import { SIZE } from './tongue.js';

const MARK_SD = 4;                       // of MediaPipe's landmarks, px of a crop
const QUALITY = [0.8, 0.6];

let head = null, photo = null, baker = null, glr = null;
const views = new Map(), models = {};
const canvas = new OffscreenCanvas(SIZE, SIZE), ctx = canvas.getContext('2d', { willReadFrequently: true });

const get = (url, magic) => fetch(url).then((r) => { if (!r.ok) throw new Error(url + ': HTTP ' + r.status); return r.arrayBuffer(); }).then((b) => parse(b, magic));
const modelFor = (kind) => models[kind] || (models[kind] = fitModel(head, photo, kind));

async function load({ assets, glr: wanted }) {
  [head, photo] = await Promise.all([get(new URL('avatar/gnm-head.bin', assets).href, 'VXGH'), get(new URL('avatar/gnm-photo.bin', assets).href, 'VXGP')]);
  baker = createBaker(head, photo);
  self.postMessage({ type: 'ready' });
  if (!wanted) return;
  // On the processor only: some graphics drivers return points that are wrong
  // without an error, and here a tenth of a second does not matter.
  glr = await openGlr(new URL('tongue/', assets).href, 'wasm').catch(() => null);
  if (glr) self.postMessage({ type: 'better' });
}

function addView(v) {
  ctx.drawImage(v.picture, 0, 0);
  v.picture.close();
  const { type: _, picture: __, key, ...rest } = v;
  views.set(key, { ...rest, size: SIZE, unit: v.crop.side / SIZE, pixels: ctx.getImageData(0, 0, SIZE, SIZE).data });
}

async function pointsOf(v, kind) {
  if (kind === 'mediapipe') return { ...v, points: v.marks, sd: MARK_SD * v.unit };
  if (!v.glr) {
    const [xy, variances] = await glr.run(v.pixels);
    v.glr = { points: Float32Array.from(xy, (c, i) => (i % 2 ? v.crop.y : v.crop.x) + c * v.unit), sd: Float32Array.from(variances, (s) => Math.max(1, Math.sqrt(Math.max(0, s))) * v.unit) };
  }
  return { ...v, ...v.glr };
}

async function paint({ id }) {
  const t = performance.now(), mine = [...views].sort(([a], [b]) => (b === 'front') - (a === 'front')).map((e) => e[1]);
  for (const kind of glr ? ['glr', 'mediapipe'] : ['mediapipe']) {
    const seen = [];
    for (const v of mine) seen.push(await pointsOf(v, kind));
    const fit = fitWell(modelFor(kind), seen);
    if (!fit) continue;
    const made = baker.bake(modelFor(kind), fit.kept, fit, SIDE), out = new OffscreenCanvas(SIDE, SIDE);
    out.getContext('2d').putImageData(new ImageData(made.pixels, SIDE, SIDE), 0, 0);
    for (const quality of QUALITY) {
      const jpeg = new Uint8Array(await (await out.convertToBlob({ type: 'image/jpeg', quality })).arrayBuffer());
      const bytes = encodePhoto({ identity: fit.identity, habit: fit.habit, jpeg }, restingShapes(head));
      if (bytes.length > 48000 && quality !== QUALITY[QUALITY.length - 1]) continue;
      self.postMessage({ type: 'photo', id, bytes, kind, seen: made.seen, off: fit.views.map((v, i) => v.off / fit.kept[i].unit), tried: seen.length, ms: performance.now() - t, views: fit.kept.length }, [bytes.buffer]);
      return;
    }
  }
  self.postMessage({ type: 'none', id });
}

// One thing at a time, in the order asked.
let line = Promise.resolve();
const failed = (e) => self.postMessage({ type: 'failed', error: String((e && e.message) || e) });
self.onmessage = ({ data }) => {
  if (data.type === 'load') load(data).catch(failed);
  else if (data.type === 'paint') line = line.then(() => paint(data)).catch(failed);
  else line = line.then(() => { if (data.type === 'view') addView(data); else views.clear(); }).catch(failed);
};
