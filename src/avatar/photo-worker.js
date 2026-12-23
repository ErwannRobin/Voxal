// Makes the photo of the "looks like me" avatar (docs/avatar-lookalike.md) away from
// the page's thread: landmarks, fit, painting, JPEG.
//
// In:  { type: 'load', assets, glr: use Google's landmarks where its files are }
//      { type: 'view', key, picture: ImageBitmap, square, 448 px or more, w, h, crop, q, weights,
//        marks: Float32Array (MediaPipe's, px of the camera's picture), hair (448 x 448),
//        white, crisp, glasses, wide: { picture, crop, hair, hairSize } of a larger square,
//        or null, top: the head is bowed, and only its hair is wanted }
//        (another one with a key replaces it)
//      { type: 'forget' }                 all views
//      { type: 'paint', id }              from the views so far, 'front' first
//      { type: 'style', id, bytes, style, glasses }   a photo, drawn over (photo-style.js)
// Out: { type: 'ready' }, once a paint can be asked for
//      { type: 'better' }                 Google's landmarks are there from now on
//      { type: 'photo', id, bytes, kind, seen, ms, off, tried, views } | { type: 'none', id }
//      { type: 'styled', id, bytes }
//      { type: 'failed', error }
import { parse } from './gnm-file.js';
import { fitModel, fitWell, fitFace } from './photo-fit.js';
import { createBaker } from './photo-bake.js';
import { capOf } from './photo-cap.js';
import { skullOn, capMesh, onDisc } from './photo-hair.js';
import { encodePhoto, decodePhoto, restingShapes, layOut, takeOut, thicknessOf, SIDE, HIGH, HAIR, MAX_BYTES } from './photo.js';
import { drawOver } from './photo-style.js';
import { openGlr } from './glr.js';
import { SIZE } from './tongue.js';

const ENOUGH = MAX_BYTES * 0.75;
const MARK_SD = 4;                       // of MediaPipe's landmarks, px of a crop
const QUALITY = [0.86, 0.78, 0.66, 0.5, 0.35];

let head = null, photo = null, baker = null, glr = null;
const views = new Map(), models = {};

const get = (url, magic) => fetch(url).then((r) => { if (!r.ok) throw new Error(url + ': HTTP ' + r.status); return r.arrayBuffer(); }).then((b) => parse(b, magic));
const modelFor = (kind) => models[kind] || (models[kind] = fitModel(head, photo, kind));

async function load({ assets, glr: wanted }) {
  [head, photo] = await Promise.all([get(new URL('avatar/gnm-head.bin', assets).href, 'VXGH'), get(new URL('avatar/gnm-photo.bin', assets).href, 'VXGP')]);
  baker = createBaker(head, photo);
  self.postMessage({ type: 'ready' });
  // On the processor only: some graphics drivers return points that are wrong
  // without an error, and here a tenth of a second does not matter.
  if (wanted) openGlr(new URL('tongue/', assets).href, 'wasm').then((g) => { glr = g; self.postMessage({ type: 'better' }); }).catch(() => {});
}

function read(picture, n) {
  const ctx = new OffscreenCanvas(n, n).getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(picture, 0, 0, n, n);
  return ctx.getImageData(0, 0, n, n).data;
}

function addView(v) {
  const size = v.picture.width, { type: _, picture: __, key, ...rest } = v, pixels = read(v.picture, size);
  if (v.wide) { const { picture, ...of } = v.wide; rest.wide = { ...of, size: picture.width, pixels: read(picture, picture.width) }; picture.close(); }
  // small: what Google's landmarks are read from; unit: camera pixels to one of its.
  views.set(key, { ...rest, size, pixels, hairSize: SIZE, small: size === SIZE ? pixels : read(v.picture, SIZE), unit: v.crop.side / SIZE });
  v.picture.close();
}

async function pointsOf(v, kind) {
  if (kind === 'mediapipe') return { ...v, points: v.marks, sd: MARK_SD * v.unit };
  if (!v.glr) {
    const [xy, variances] = await glr.run(v.small);
    v.glr = { points: Float32Array.from(xy, (c, i) => (i % 2 ? v.crop.y : v.crop.x) + c * v.unit), sd: Float32Array.from(variances, (s) => Math.max(1, Math.sqrt(Math.max(0, s))) * v.unit) };
  }
  return { ...v, ...v.glr };
}

// The JPEG as fine as fits. of: { identity, habit, style, thick, rough }
async function encode(pixels, of) {
  const out = new OffscreenCanvas(SIDE, HIGH);
  out.getContext('2d').putImageData(new ImageData(pixels, SIDE, HIGH), 0, 0);
  for (const quality of QUALITY) {
    const jpeg = new Uint8Array(await (await out.convertToBlob({ type: 'image/jpeg', quality })).arrayBuffer());
    const bytes = encodePhoto({ identity: of.identity, habit: of.habit, thick: of.thick, rough: of.rough, jpeg, style: of.style }, restingShapes(head));
    if (bytes.length <= ENOUGH || quality === QUALITY[QUALITY.length - 1]) return bytes;
  }
}

let chart = null;
async function drawn({ id, bytes, style, glasses }) {
  await loaded;
  const p = decodePhoto(bytes, restingShapes(head));
  if (!p) throw new Error('not a photo');
  chart = chart || baker.chart(SIDE);
  const picture = await createImageBitmap(new Blob([p.jpeg], { type: 'image/jpeg' })), ctx = new OffscreenCanvas(SIDE, HIGH).getContext('2d', { willReadFrequently: true });
  ctx.drawImage(picture, 0, 0);
  picture.close();
  const skin = ctx.getImageData(0, 0, SIDE, SIDE).data, [hair, cap] = takeOut(ctx.getImageData(0, SIDE, SIDE, 2 * HAIR).data);
  const made = drawOver(style, skin, SIDE, { pixels: hair.pixels, around: cap.pixels, size: HAIR }, chart.at, chart.lip, glasses), out = await encode(layOut(made.skin, { pixels: made.hair }, { pixels: made.around }), { ...p, style });
  self.postMessage({ type: 'styled', id, bytes: out }, [out.buffer]);
}

// Every picture says something of the hair, also one that the face was not fitted to: its
// head's shape is known by then. The front one first.
const POSED = 9;                         // of a landmark's distance, in the units of photo-fit.js's limits
function hairViews(model, seen, fit) {
  const out = [], resting = Object.fromEntries(Object.entries(fit.habit).map(([k, w]) => [k, Math.max(0, w)]));
  for (const v of seen) {
    if (!v.wide || !v.wide.hair) continue;
    // A bowed face is seen from above, and the tracker reads an expression into that.
    const i = fit.kept.indexOf(v), st = i >= 0 ? fit.views[i] : fitFace(model, [v.top ? { ...v, weights: resting } : v], { known: fit, still: v.top ? 0.05 : 0 }).views[0];
    if (i < 0 && st.off / v.unit > POSED) continue;
    out[i === 0 ? 'unshift' : 'push']({ ...v, st });
  }
  return out;
}

async function paint({ id }) {
  const t = performance.now(), mine = [...views].sort(([a], [b]) => (b === 'front') - (a === 'front')).map((e) => e[1]);
  for (const kind of glr ? ['glr', 'mediapipe'] : ['mediapipe']) {
    const seen = [];
    for (const v of mine) seen.push(await pointsOf(v, kind));
    const fit = fitWell(modelFor(kind), seen.filter((v) => !v.top));
    if (!fit) continue;
    const made = baker.bake(modelFor(kind), fit.kept, fit, SIDE), front = fit.kept[0], shape = baker.shapeOf(fit.identity), gain = made.balance.map((v) => v * (front.white || 1));
    const wide = hairViews(modelFor(kind), seen, fit), cap = wide.length && wide[0].wide === front.wide ? capOf(shape, baker.tris, baker.pivot, wide, HAIR, gain) : null;
    const mesh = cap && capMesh(skullOn(shape, baker.tris, 0, baker.tris.length), thicknessOf(cap.thick), (x, y) => onDisc(cap.alpha, HAIR, x, y));
    const hair = front.wide && front.wide.hair ? baker.bakeHair(front, fit.views[0], shape, mesh, front.wide, HAIR, gain, cap && cap.sure) : null;
    const bytes = await encode(layOut(made.pixels, hair, hair && cap), { ...fit, ...(hair && cap ? { thick: cap.thick, rough: cap.rough } : null) });
    self.postMessage({ type: 'photo', id, bytes, kind, seen: made.seen, off: fit.views.map((v, i) => v.off / fit.kept[i].unit), tried: seen.length, cut: !!hair && hair.cut, around: cap ? cap.views : 0, ms: performance.now() - t, views: fit.kept.length }, [bytes.buffer]);
    return;
  }
  self.postMessage({ type: 'none', id });
}

// One thing at a time, in the order asked.
let line = Promise.resolve(), loaded = null;
const failed = (e) => self.postMessage({ type: 'failed', error: String((e && e.message) || e) });
self.onmessage = ({ data }) => {
  if (data.type === 'load') { loaded = load(data); loaded.catch(failed); }
  else if (data.type === 'style') line = line.then(() => drawn(data)).catch(failed);
  else if (data.type === 'paint') line = line.then(() => paint(data)).catch(failed);
  else line = line.then(() => { if (data.type === 'view') addView(data); else views.clear(); }).catch(failed);
};
