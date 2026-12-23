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
export const LARGEST = 1024;             // px: a picture is kept as large as the camera made it, up to this

const HAIR_SIZE = 512, HAIR_ROOM = 2.5;   // px, and how much larger than the face the picture of the hair is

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

// The larger square its hair is taken from.
export function wideOf(crop) {
  const side = crop.side / EXPAND * HAIR_ROOM;
  return { x: crop.x + (crop.side - side) / 2, y: crop.y + (crop.side - side) / 2, side };
}

export const yawOf = (q) => 2 * (q[0] * q[2] + q[3] * q[1]), pitchOf = (q) => 2 * (q[3] * q[0] - q[1] * q[2]);

// How crisp a face is, whatever its light and size: how much of its fine detail is
// left. A head that moves, or a lens that looks for its focus, loses it first.
// px: RGBA of n x n; at(i): landmark i in it.
export function crispness(px, n, at) {
  const [x0] = at(234), [x1] = at(454), y0 = at(105)[1], y1 = at(17)[1], step = Math.max(1, Math.round(n / 448));
  let fine = 0, coarse = 0, count = 0;
  const lum = (x, y) => { const o = 4 * (y * n + x); return 0.3 * px[o] + 0.59 * px[o + 1] + 0.11 * px[o + 2]; };
  for (let y = Math.max(4 * step, y0 | 0); y < Math.min(n - 4 * step, y1); y += 2) for (let x = Math.max(4 * step, Math.min(x0, x1) | 0); x < Math.min(n - 4 * step, Math.max(x0, x1)); x += 2) {
    const c = 2 * lum(x, y);
    fine += Math.abs(c - lum(x - step, y) - lum(x + step, y)) + Math.abs(c - lum(x, y - step) - lum(x, y + step));
    coarse += Math.abs(c - lum(x - 4 * step, y) - lum(x + 4 * step, y)) + Math.abs(c - lum(x, y - 4 * step) - lum(x, y + 4 * step));
    count++;
  }
  return count ? fine / Math.max(1, coarse) : 0;
}

// How much brighter the room should have been: white is somewhere in most pictures.
export function whiteGain(px) {
  const light = [];
  for (let i = 0; i < px.length; i += 4) light.push(0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2]);
  light.sort((a, b) => a - b);
  return Math.min(1.5, Math.max(1, 215 / Math.max(1, light[Math.floor(light.length * 0.97)])));
}

// The guided set-up (setup.js) asks for one view after another. How far each turns the
// head: radians, and against the way it looks at the camera when it looks straight.
export const AIMS = {
  front: { of: () => 1 },
  left: { of: (yaw, pitch, at) => (yaw - at[0]) / 0.46, max: (yaw, pitch) => Math.abs(yaw) < 0.80 && Math.abs(pitch) < NOD },
  right: { of: (yaw, pitch, at) => (at[0] - yaw) / 0.46, max: (yaw, pitch) => Math.abs(yaw) < 0.80 && Math.abs(pitch) < NOD },
  up: { of: (yaw, pitch, at) => (at[1] - pitch) / 0.22, max: (yaw, pitch) => pitch > -0.55 && Math.abs(yaw) < 0.4 },
  down: { of: (yaw, pitch, at) => (pitch - at[1]) / 0.22, max: (yaw, pitch) => pitch < 0.55 && Math.abs(yaw) < 0.4 },
  // The top of the hair. The tracker says 0.45 of a head bowed by 0.7, and loses the face
  // soon after: every step on the way there is taken, and the last one counts.
  top: { of: (yaw, pitch, at) => (pitch - at[1]) / 0.42, max: (yaw) => Math.abs(yaw) < 0.45, from: 0.62 },
};
export const SHUT = 0.07;                // jawOpen: what the front view's lips are painted from is a closed mouth
const DEEPER = 0.12, BACK = 0.25, LOST_MS = 500;   // of AIMS.top.of(): worth another picture; the head comes up again

// opts: { segment(canvas) → Promise of the hair (Float32Array, canvas-sized), names: the
// tracker's blendshapes, glr: may Google's landmarks be used, onPhoto(bytes, info),
// worker(): for tests }. Guided: aim() → { name: one of AIMS, at: [yaw, pitch] of the front
// view, late: 0-1, how much less will do by now } or null, onView(name, [yaw, pitch]) when
// one is taken, onUnfit() when nothing could be made of them; it paints once finish() is
// called. → { feed(), finish(), restart(), info(), stop() }
export function createPhotoCapture(opts) {
  const canvas = document.createElement('canvas'), large = document.createElement('canvas'), small = document.createElement('canvas');
  const hairs = document.createElement('canvas');
  canvas.width = canvas.height = SIZE; small.width = 64; small.height = 48; hairs.width = hairs.height = HAIR_SIZE;
  const g = canvas.getContext('2d', { willReadFrequently: true }), lg = large.getContext('2d', { willReadFrequently: true }), sg = small.getContext('2d', { willReadFrequently: true });
  let held = !!opts.aim, worker = null, state = 'off', person = 0, busy = false, fresh = false, painting = false, best = new Map();
  let paints = 0, paintedAt = 0, startedAt = 0, nextAt = 0, before = null, beforeAt = 0, last = null, timer = null;
  let bow = { k: 0, at: null };          // the deepest one taken of a bowed head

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
        else { best.clear(); worker.postMessage({ type: 'forget' }); if (opts.onUnfit) opts.onUnfit(); }   // none of these would do: take others
      }
      paint();
    };
    worker.postMessage({ type: 'load', assets: new URL('../assets/', import.meta.url).href, glr: !!opts.glr });
  }

  // With the first good front view, then again when there is more to go by, less and
  // less often: each one is sent to everybody.
  function paint(atOnce) {
    clearTimeout(timer);
    if (state !== 'on' || held || painting || !fresh || !best.has('front')) return;
    const wait = paintedAt + PAINTS_MS[Math.min(paints, PAINTS_MS.length - 1)] - performance.now();
    if (paints && wait > 0 && atOnce !== true) { timer = setTimeout(paint, wait); return; }
    fresh = false; painting = true; paints++; paintedAt = performance.now();
    worker.postMessage({ type: 'paint', id: person });
  }

  // quiet: onView() is not told yet, a better one of these may follow.
  async function take(source, lm, w, h, q, shapes, key, score, quiet) {
    busy = true;
    const mine = person, crop = cropOf(lm, w, h), side = Math.round(Math.min(LARGEST, Math.max(SIZE, crop.side)));
    try {
      // Twice: small for the models, and as the camera made it for the painting.
      // Black outside the picture, as Google's model was trained.
      if (large.width !== side) large.width = large.height = side;
      const draw = (to, n, sq) => {
        const q = n / sq.side;
        to.fillStyle = '#000';
        to.fillRect(0, 0, n, n);
        to.imageSmoothingQuality = 'high';
        to.drawImage(source, -sq.x * q, -sq.y * q, w * q, h * q);
      };
      draw(g, SIZE, crop); draw(lg, side, crop);
      sg.drawImage(source, 0, 0, 64, 48);
      const px = g.getImageData(0, 0, SIZE, SIZE).data;
      const on = (n) => (i) => [(lm[i].x * w - crop.x) * n / crop.side, (lm[i].y * h - crop.y) * n / crop.side];
      const top = key === 'top';             // looks down: no eyes to be seen
      if (!top && !eyesThere(px, SIZE, on(SIZE))) return;
      const crisp = crispness(lg.getImageData(0, 0, side, side).data, side, on(side));
      const white = whiteGain(sg.getImageData(0, 0, 64, 48).data), weights = {};
      opts.names.forEach((n, i) => (ARKIT_TO_GNM[n] || []).forEach(([t, by]) => { weights[t] = (weights[t] || 0) + shapes[i] * by; }));
      const marks = Float32Array.from({ length: 936 }, (_, i) => i % 2 ? lm[i >> 1].y * h : lm[i >> 1].x * w);
      // And once more for the hair, which reaches further.
      const sq = wideOf(crop), n = Math.round(Math.min(LARGEST, Math.max(HAIR_SIZE, sq.side))), all = document.createElement('canvas');
      all.width = all.height = n;
      draw(all.getContext('2d'), n, sq);
      draw(hairs.getContext('2d', { willReadFrequently: true }), HAIR_SIZE, sq);
      const near = opts.segment(canvas), [picture, hair, whole, around] = await Promise.all([createImageBitmap(large), near, createImageBitmap(all), near.then(() => opts.segment(hairs))]);
      if (mine !== person || !worker) { picture.close(); whole.close(); return; }
      const wide = { crop: sq, hairSize: HAIR_SIZE, picture: whole, hair: around };
      best.set(key, score);
      worker.postMessage({ type: 'view', key, picture, w, h, crop, q: Array.from(q), weights, marks, hair, white, crisp, glasses: !!(opts.glasses && opts.glasses()), wide, top }, [picture, whole]);
      fresh = true;
      if (opts.onView && !quiet) opts.onView(key, [yawOf(q), pitchOf(q)]);
      paint();
    } catch (e) { giveUp(e); } finally { busy = false; }
  }

  // A head that bows, to show the top of its hair. It cannot see what is asked of it
  // then, and the tracker loses its face sooner or later: so each deeper picture is
  // taken, and it is over once deep enough, or once the head has come up again or is lost.
  function bowed(a, source, lm, w, h, q, shapes, moved, facePx, now) {
    const by = AIMS.top, yaw = yawOf(q), pitch = pitchOf(q), k = by.of(yaw, pitch, a.at);
    if (busy) return;
    if (bow.k && k < bow.k - BACK) { bowEnds(); return; }
    if (!worker || now < nextAt || facePx < 60 || k < Math.max(by.from, bow.k + DEEPER) || !by.max(yaw, pitch) || moved > 0.018 + 0.03 * a.late) return;
    nextAt = now + EVERY_MS / 2;
    bow = { k, at: [yaw, pitch] };
    take(source, lm, w, h, q, shapes, 'top', 0, k < 1);
  }
  function bowEnds() { const { at } = bow; bow = { k: 0, at: null }; if (opts.onView) opts.onView('top', at); }

  return {
    // As createTraitCapture()'s: once per tracked frame, in the detection's own task.
    feed(source, lm, w, h, q, shapes, shape, now = performance.now()) {
      if (state === 'stopped' || state === 'failed' || state === 'done') return;
      if (!lm) {
        if (bow.k && !busy && now - beforeAt > LOST_MS) { const a = opts.aim(); if (a && a.name === 'top') bowEnds(); }
        before = null;
        return;
      }
      if (state === 'off') open();
      if (!startedAt) startedAt = now;
      if (!opts.aim && paints && !painting && now - startedAt > ENOUGH_MS) { close('done'); return; }
      const facePx = Math.hypot((lm[10].x - lm[152].x) * w, (lm[10].y - lm[152].y) * h);
      let moved = 1;
      if (before) { moved = 0; for (const i of [10, 152, 234, 454, 1]) moved += 42 / Math.max(20, now - beforeAt) * Math.hypot((lm[i].x - before[i].x) * w, (lm[i].y - before[i].y) * h) / 5 / facePx; }
      before = lm; beforeAt = now;
      const shown = FACE.every((i) => lm[i].x > 0.01 && lm[i].x < 0.99 && lm[i].y > 0.01 && lm[i].y < 0.99);
      if (opts.aim) {
        const a = opts.aim(), yaw = yawOf(q), pitch = pitchOf(q);
        if (a && a.name === 'top') { bowed(a, source, lm, w, h, q, shapes, moved, facePx, now); return; }
        bow = { k: 0, at: null };
        if (busy || !a || !worker || now < nextAt || facePx < 60 || !shown) return;
        const by = AIMS[a.name];
        if (a.name === 'front' ? Math.hypot(yaw, pitch) > 0.15 + 0.2 * a.late : by.of(yaw, pitch, a.at) < 1 - 0.35 * a.late || !by.max(yaw, pitch)) return;
        if (a.name === 'front' && shape('jawOpen') > SHUT + 0.3 * a.late) return;
        if (awkwardness({ q: [0, 0, 0, 1], shape, moved, facePx }) > 0.45 + 1.2 * a.late) return;
        nextAt = now + EVERY_MS;
        take(source, lm, w, h, q, shapes, a.name, 0);
        return;
      }
      if (busy || !worker || now < nextAt || facePx < 60 || !shown) return;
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
    // Guided: that is all there is. Better points may still come and paint it again.
    finish() { held = false; paint(true); },
    // Somebody else, or the same one with other glasses.
    restart() {
      if (state === 'stopped' || state === 'failed') return;
      person++; best.clear(); fresh = false; held = !!opts.aim; paints = 0; startedAt = 0; nextAt = 0;
      if (state === 'done') state = 'off';
      else if (worker) worker.postMessage({ type: 'forget' });
    },
    info() { return { state, views: best.size, paints, busy: busy || painting, fresh, last }; },
    _paint() { paint(true); },             // for scripts that do not wait
    stop() { close('stopped'); person++; canvas.width = canvas.height = large.width = large.height = small.width = small.height = hairs.width = hairs.height = 0; }
  };
}
