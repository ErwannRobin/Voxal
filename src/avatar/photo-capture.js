// Picks the pictures the photo of the "looks like me" avatar is painted from, on the
// sender's device while that avatar is worn: a calm one from the front, then calm ones
// from other sides as they come by. photo-worker.js does the rest.
// docs/avatar-lookalike.md.
import { ARKIT_TO_GNM } from './gnm-file.js';
import { awkwardness } from './traits-capture.js';
import { SIZE, EXPAND } from './tongue.js';

const BIN = 0.2;                         // radians: one picture for each such step of turning
const FRONT = 0.24, SIDEWAYS = 0.75, NOD = 0.45;
const VIEWS = 7;
const EVERY_MS = 350;
const PAINTS_MS = [0, 3000, 6000, 12000, 25000, 40000];   // after the one before
const ENOUGH_MS = 90000;                 // then the worker and its models go
const BETTER = 0.35;                     // of awkwardness(): worth another picture

// Brows, eyes and mouth: a view without one of them says nothing about it.
const FACE = [105, 334, 33, 263, 61, 291, 17];

// Are the eyes where the landmarks say? Now and then they all sit a little too low,
// which no fit can tell: the iris is then as light as the cheek.
export function eyesThere(px, size, at) {
  const lum = ([x, y], r) => {
    let sum = 0, n = 0;
    for (let v = Math.round(y) - r; v <= y + r; v++) for (let u = Math.round(x) - r; u <= x + r; u++) {
      if (u < 0 || v < 0 || u >= size || v >= size) continue;
      const o = 4 * (v * size + u); sum += 0.3 * px[o] + 0.59 * px[o + 1] + 0.11 * px[o + 2]; n++;
    }
    return n ? sum / n : 0;
  };
  // An eye turned away or in the light of glasses does not count against the other.
  const cheek = (lum(at(50), 4) + lum(at(280), 4)) / 2;
  return Math.min(lum(at(468), 2) / Math.max(1, lum(at(50), 4)), lum(at(473), 2) / Math.max(1, lum(at(280), 4))) < 0.72 && cheek > 12;
}

// The square around a face that Google's landmarks and the painting want.
export function cropOf(lm, w, h) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of lm) { x0 = Math.min(x0, p.x * w); x1 = Math.max(x1, p.x * w); y0 = Math.min(y0, p.y * h); y1 = Math.max(y1, p.y * h); }
  const side = Math.max(x1 - x0, y1 - y0) * EXPAND;
  return { x: (x0 + x1 - side) / 2, y: (y0 + y1 - side) / 2, side };
}

export const yawOf = (q) => 2 * (q[0] * q[2] + q[3] * q[1]), pitchOf = (q) => 2 * (q[3] * q[0] - q[1] * q[2]);

// How much brighter the room should have been: white is somewhere in most pictures.
export function whiteGain(px) {
  const light = [];
  for (let i = 0; i < px.length; i += 4) light.push(0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2]);
  light.sort((a, b) => a - b);
  return Math.min(1.5, Math.max(1, 215 / Math.max(1, light[Math.floor(light.length * 0.97)])));
}

// opts: { segment(canvas) → Promise of the hair (Float32Array, canvas-sized), names: the
// tracker's blendshapes, glr: may Google's landmarks be used, onPhoto(bytes, info),
// worker(): for tests } → { feed(), restart(), info(), stop() }
export function createPhotoCapture(opts) {
  const canvas = document.createElement('canvas'), small = document.createElement('canvas');
  canvas.width = canvas.height = SIZE; small.width = 64; small.height = 48;
  const g = canvas.getContext('2d', { willReadFrequently: true }), sg = small.getContext('2d', { willReadFrequently: true });
  let worker = null, state = 'off', person = 0, busy = false, fresh = false, painting = false, best = new Map();
  let paints = 0, paintedAt = 0, startedAt = 0, nextAt = 0, before = null, beforeAt = 0, last = null, timer = null;

  function close(next) {
    if (worker) worker.terminate();
    worker = null; state = next; painting = false; best.clear();
    clearTimeout(timer);
  }
  function giveUp(e) {
    if (state === 'stopped') return;
    console.warn('[Avatar] no photo of your face:', e && e.message ? e.message : e);
    close('failed');
  }
  function open() {
    state = 'loading';
    try {
      worker = opts.worker ? opts.worker() : new Worker(new URL('./photo-worker.js', import.meta.url), { type: 'module' });
    } catch (e) { giveUp(e); return; }
    worker.onerror = (e) => giveUp(e.message || 'worker error');
    worker.onmessage = ({ data }) => {
      if (data.type === 'failed') return giveUp(data.error);
      if (data.type === 'ready') state = 'on';
      else if (data.type === 'better') { fresh = true; paintedAt = -1e9; }
      else {
        painting = false;
        if (data.id !== person) return;
        last = data;
        if (data.type === 'photo') opts.onPhoto(data.bytes, data);
        else { best.clear(); worker.postMessage({ type: 'forget' }); }   // none of these would do: take others
      }
      paint();
    };
    worker.postMessage({ type: 'load', assets: new URL('../assets/', import.meta.url).href, glr: !!opts.glr });
  }

  // With the first good front view, then again when there is more to go by, less and
  // less often: each one is sent to everybody.
  function paint(atOnce) {
    clearTimeout(timer);
    if (state !== 'on' || painting || !fresh || !best.has('front')) return;
    const wait = paintedAt + PAINTS_MS[Math.min(paints, PAINTS_MS.length - 1)] - performance.now();
    if (paints && wait > 0 && atOnce !== true) { timer = setTimeout(paint, wait); return; }
    fresh = false; painting = true; paints++; paintedAt = performance.now();
    worker.postMessage({ type: 'paint', id: person });
  }

  async function take(source, lm, w, h, q, shapes, key, score) {
    busy = true;
    const mine = person, crop = cropOf(lm, w, h), k = SIZE / crop.side;
    try {
      // Black outside the picture, as Google's model was trained.
      g.fillStyle = '#000';
      g.fillRect(0, 0, SIZE, SIZE);
      g.imageSmoothingQuality = 'high';
      g.drawImage(source, -crop.x * k, -crop.y * k, w * k, h * k);
      sg.drawImage(source, 0, 0, 64, 48);
      const px = g.getImageData(0, 0, SIZE, SIZE).data;
      if (!eyesThere(px, SIZE, (i) => [(lm[i].x * w - crop.x) * k, (lm[i].y * h - crop.y) * k])) return;
      const white = whiteGain(sg.getImageData(0, 0, 64, 48).data), weights = {};
      opts.names.forEach((n, i) => (ARKIT_TO_GNM[n] || []).forEach(([t, by]) => { weights[t] = (weights[t] || 0) + shapes[i] * by; }));
      const marks = Float32Array.from({ length: 936 }, (_, i) => i % 2 ? lm[i >> 1].y * h : lm[i >> 1].x * w);
      const [picture, hair] = await Promise.all([createImageBitmap(canvas), opts.segment(canvas)]);
      if (mine !== person || !worker) { picture.close(); return; }
      best.set(key, score);
      worker.postMessage({ type: 'view', key, picture, w, h, crop, q: Array.from(q), weights, marks, hair, white }, [picture]);
      fresh = true;
      paint();
    } catch (e) { giveUp(e); } finally { busy = false; }
  }

  return {
    // As createTraitCapture()'s: once per tracked frame, in the detection's own task.
    feed(source, lm, w, h, q, shapes, shape, now = performance.now()) {
      if (state === 'stopped' || state === 'failed' || state === 'done') return;
      if (!lm) { before = null; return; }
      if (state === 'off') open();
      if (!startedAt) startedAt = now;
      if (paints && !painting && now - startedAt > ENOUGH_MS) { close('done'); return; }
      const facePx = Math.hypot((lm[10].x - lm[152].x) * w, (lm[10].y - lm[152].y) * h);
      let moved = 1;
      if (before) { moved = 0; for (const i of [10, 152, 234, 454, 1]) moved += 42 / Math.max(20, now - beforeAt) * Math.hypot((lm[i].x - before[i].x) * w, (lm[i].y - before[i].y) * h) / 5 / facePx; }
      before = lm; beforeAt = now;
      if (busy || !worker || now < nextAt || facePx < 60 || !FACE.every((i) => lm[i].x > 0.01 && lm[i].x < 0.99 && lm[i].y > 0.01 && lm[i].y < 0.99)) return;
      const yaw = yawOf(q), pitch = pitchOf(q), turned = Math.hypot(yaw, pitch);
      // A camera beside the screen never sees the front: after a while, nearly is enough.
      const front = turned < (best.has('front') ? FRONT : FRONT + Math.min(0.24, (now - startedAt) / 16000));
      if (Math.abs(yaw) > SIDEWAYS || Math.abs(pitch) > NOD) return;
      const key = front ? 'front' : Math.round(yaw / BIN) + ',' + Math.round(pitch / BIN);
      // How it is turned is what it is wanted for: only the rest counts.
      const score = awkwardness({ q: front ? q : [0, 0, 0, 1], shape, moved, facePx });
      const had = best.get(key), late = best.has('front') ? 1 : 0.8 + (now - startedAt) / 1000;
      if (had === undefined ? score > late || (best.size >= VIEWS && !front) : score > had - BETTER) return;
      nextAt = now + EVERY_MS;
      take(source, lm, w, h, q, shapes, key, score);
    },
    // Somebody else, or the same one with other glasses.
    restart() {
      if (state === 'stopped' || state === 'failed') return;
      person++; best.clear(); fresh = false; paints = 0; startedAt = 0; nextAt = 0;
      if (state === 'done') state = 'off';
      else if (worker) worker.postMessage({ type: 'forget' });
    },
    info() { return { state, views: best.size, paints, busy: busy || painting, fresh, last }; },
    _paint() { paint(true); },             // for scripts that do not wait
    stop() { close('stopped'); person++; canvas.width = canvas.height = small.width = small.height = 0; }
  };
}
