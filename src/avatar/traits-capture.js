// Measures the traits of whoever is in front of the camera, by itself, for the
// "looks like me" avatar (docs/avatar-lookalike.md). A few good moments are
// enough; the middle value of the last ones is what is sent, so one bad picture
// does not show. Another face starts again.
export { encodeTraits } from './traits.js';
import { MIDDLE, SIDES, EYE, EYE_Y, RAYS, COLUMNS, NO_HAIR, middleOf, difference } from './traits.js';

// Points that expressions hardly move.
const STEADY = [10, 109, 338, 67, 297, 103, 332, 54, 284, 21, 251, 162, 389, 127, 356, 234, 454, 8, 9, 151, 168, 6, 197, 195, 33, 263, 133, 362];
const FIRM = [...STEADY, 1, 4, 5, 98, 327, 93, 323, 50, 280, 116, 345, 132, 361, 55, 285, 48, 278];
const OVAL = [356, 389, 251, 284, 332, 297, 338, 10, 109, 67, 103, 54, 21, 162, 127, 234, 93, 132, 58, 172, 136, 150, 149, 176, 148, 152, 377, 400, 378, 379, 365, 397, 288, 361, 323, 454];
const MOVING = [33, 246, 161, 160, 159, 158, 157, 173, 133, 7, 163, 144, 145, 153, 154, 155, 263, 466, 388, 387, 386, 385, 384, 398, 362, 249, 390, 373, 374, 380, 381, 382,
  78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308, 95, 88, 178, 87, 14, 317, 402, 318, 324];
const TONES = Array.from({ length: 468 }, (_, i) => i).filter((i) => i % 4 === 0 && !MOVING.includes(i));

const FIRST = 5, FIRST_MS = 350;      // this many samples soon after each other
const LATER_MS = 20000;               // then one now and then: glasses come off
const KEEP = 5;
const CHECK_MS = 400;
export const SAME_FACE = 0.57;        // sameness() under which it is taken for someone else (docs)
const MAX_DOUBT = 0.25;
const TONE_SIZE = 48;

// The picture everything is read from: the head upright, U pixels to E.
export const SIZE = 384, U = 64, CX = SIZE / 2, CY = 150;

// The rotation, size and place that best lay points A on points B (n x 3), by
// Horn's quaternion method: { R (row by row), s, t }.
export function align(A, B, idx) {
  const n = idx.length, a = [0, 0, 0], b = [0, 0, 0], S = new Array(9).fill(0);
  for (const i of idx) for (let k = 0; k < 3; k++) { a[k] += A[3 * i + k] / n; b[k] += B[3 * i + k] / n; }
  let aa = 0;
  for (const i of idx) for (let r = 0; r < 3; r++) {
    const x = A[3 * i + r] - a[r];
    aa += x * x;
    for (let c = 0; c < 3; c++) S[3 * r + c] += x * (B[3 * i + c] - b[c]);
  }
  const [xx, xy, xz, yx, yy, yz, zx, zy, zz] = S;
  const N = [
    [xx + yy + zz, yz - zy, zx - xz, xy - yx], [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, yy - xx - zz, yz + zy], [xy - yx, zx + xz, yz + zy, zz - xx - yy]
  ];
  const shift = Math.max(...N.map((r) => r.reduce((m, v) => m + Math.abs(v), 0)));
  let q = [1, 0.01, 0.01, 0.01];
  for (let it = 0; it < 60; it++) {
    const p = N.map((r, i) => r[0] * q[0] + r[1] * q[1] + r[2] * q[2] + r[3] * q[3] + shift * q[i]), l = Math.hypot(...p) || 1;
    q = p.map((v) => v / l);
  }
  const R = matrix([q[1], q[2], q[3], q[0]]);
  let dot = 0;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) dot += R[3 * r + c] * S[3 * c + r];
  const s = dot / (aa || 1);
  return { R, s, t: [0, 1, 2].map((r) => b[r] - s * (R[3 * r] * a[0] + R[3 * r + 1] * a[1] + R[3 * r + 2] * a[2])) };
}

// [x, y, z, w] → 3x3, row by row.
export function matrix([x, y, z, w]) {
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)
  ];
}

const smooth = (a, b, x) => { const k = Math.min(1, Math.max(0, (x - a) / (b - a))); return k * k * (3 - 2 * k); };
const lum = (c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];

// How far this moment is from a passport photo: 0 is ideal.
export function awkwardness({ q, shape, moved, facePx }) {
  const [x, y, z, w] = q, deg = 180 / Math.PI, over = (v, free) => Math.max(0, v - free);
  const yaw = Math.abs(Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y))) * deg;
  const pitch = Math.abs(Math.asin(Math.max(-1, Math.min(1, 2 * (w * x - y * z))))) * deg;
  const smile = (shape('mouthSmileLeft') + shape('mouthSmileRight')) / 2;
  return over(yaw, 5) / 8 + over(pitch, 8) / 12 + over(shape('jawOpen'), 0.04) * 5 + over(Math.max(shape('eyeBlinkLeft'), shape('eyeBlinkRight')), 0.25) * 3 +
    over(smile, 0.25) * 1.2 + over(shape('mouthPucker'), 0.5) + over(moved, 0.006) * 40 + over(90 - facePx, 0) / 40;
}

export const alike = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// How differently built two faces are: what is left between their steady points
// once one is laid on the other, of the face's size.
export function shapeGap(A, B) {
  const { R, s, t } = align(A, B, FIRM);
  let e = 0, size = 0;
  for (const i of FIRM) for (let r = 0; r < 2; r++) e += (s * (R[3 * r] * A[3 * i] + R[3 * r + 1] * A[3 * i + 1] + R[3 * r + 2] * A[3 * i + 2]) + t[r] - B[3 * i + r]) ** 2;
  for (let k = 0; k < 3; k++) size += (B[3 * 10 + k] - B[3 * 168 + k]) ** 2;
  return Math.sqrt(e / FIRM.length / (size || 1));
}

// Colours and build together, on real clips: 0.6 to 0.95 for one person, under
// 0.45 for two. A mistake costs a new measure of the same person.
export const sameness = (colours, gap) => colours - 4 * (gap - 0.035);

// Landmarks → pixels of the camera, y up, z toward it.
function pointsOf(lm, w, h) {
  const P = new Float32Array(lm.length * 3);
  lm.forEach((p, i) => { P[3 * i] = p.x * w; P[3 * i + 1] = -p.y * h; P[3 * i + 2] = -p.z * w; });
  return P;
}

// The face turned to the front, as offsets from the plain head's, in E.
export function faceOf(P, q) {
  const R = matrix(q), at = (i) => [0, 1].map((r) => R[r] * P[3 * i] + R[3 + r] * P[3 * i + 1] + R[6 + r] * P[3 * i + 2]);
  const corners = [33, 133, 362, 263].map(at), o = [0, 1].map((k) => corners.reduce((s, c) => s + c[k], 0) / 4);
  const dx = corners[3][0] - corners[0][0], dy = corners[3][1] - corners[0][1], E = Math.hypot(dx, dy) || 1, c = dx / E, s = dy / E;
  const f = (i) => { const p = at(i), x = (p[0] - o[0]) / E, y = (p[1] - o[1]) / E; return [x * c + y * s, y * c - x * s]; };
  const out = MIDDLE.map(([i, , y]) => f(i)[1] - (y - EYE_Y) / EYE);
  for (const [l, r, x, y] of SIDES) {
    const a = f(l), b = f(r);                 // both sides: the head's own is even
    out.push((a[0] - b[0]) / 2 - x / EYE, (a[1] + b[1]) / 2 - (y - EYE_Y) / EYE);
  }
  return out;
}

// One picture's traits. px: SIZE x SIZE RGBA, the head upright; hair: the same
// size, 0-1; at(i): landmark i in it; face: from faceOf(); lids: how shut the open
// eyes read.
export function readTraits(px, hair, at, face, whiteGain, lids) {
  const N = SIZE, clampI = (v) => Math.max(0, Math.min(N - 1, Math.round(v)));
  const seen = (x, y) => x >= 0 && y >= 0 && x < N && y < N && px[4 * (Math.round(y) * N + Math.round(x)) + 3] > 200;
  const isHair = (x, y) => seen(x, y) && hair[clampI(y) * N + clampI(x)] > 0.5;
  const rgb = (x, y) => { const i = 4 * (clampI(y) * N + clampI(x)); return [px[i], px[i + 1], px[i + 2]]; };
  // The colour in the middle of a list, by brightness.
  const typical = (list, part = 0.5, or = null) => {
    if (!list.length) return or;
    list.sort((a, b) => lum(a) - lum(b));
    const i = Math.floor(part * (list.length - 1)), some = list.slice(Math.max(0, i - (list.length >> 3)), i + (list.length >> 3) + 1);
    return [0, 1, 2].map((k) => some.reduce((s, c) => s + c[k], 0) / some.length);
  };
  const disc = (x, y, r, ok) => { const l = []; for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (dx * dx + dy * dy <= r * r && seen(x + dx, y + dy) && (!ok || ok(x + dx, y + dy))) l.push(rgb(x + dx, y + dy)); return l; };
  const mid = (a, b, k = 0.5) => { const p = at(a), q = at(b); return [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k]; };
  const bare = (x, y) => !isHair(x, y);

  // Skin: cheeks and forehead, the better lit half.
  const cheeks = [...disc(...at(50), 7, bare), ...disc(...at(280), 7, bare), ...disc(...at(205), 5, bare), ...disc(...at(425), 5, bare)];
  const skin = typical([...cheeks, ...disc(...at(151), 7, bare), ...disc(...at(9), 5, bare)], 0.72, [200, 160, 135]);
  const cheek = lum(typical(cheeks.slice(), 0.5, skin));

  // Hair: what the model calls so, joined to this head.
  const hairPx = [], first = U * 0.7;
  const reach = RAYS.map((deg) => {
    const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    let last = 0, gap = 0;
    for (let r = first; r < U * 3.1; r++) {
      const x = CX + c * r, y = CY - s * r;
      if (isHair(x, y)) { last = r; gap = 0; if (r % 2 < 1) hairPx.push([x, y]); } else if (last && ++gap > U * 0.09) break;
      if (!seen(x, y)) break;
    }
    return last / U;
  });
  // Above the brows, upward: the first hair met and not lost again at once.
  const line = COLUMNS.map((cx) => {
    const x = CX + cx * U;
    for (let y = CY - 0.12 * U; y > CY - NO_HAIR * U; y--) if (isHair(x, y) && isHair(x, y - 4) && isHair(x, y - 8)) return (CY - y) / U;
    return NO_HAIR;
  });
  // Beside the face and the neck, downward from the ears.
  const wide = [1, 1], long = [-1, 1].map((side, n) => {
    let last = 0, gap = 0;
    const mouthRow = at(13)[1];
    for (let y = Math.round(CY + 0.25 * U); y < Math.min(N, CY + 3.5 * U); y++) {
      let count = 0, far = 0;
      for (let r = U * 0.6; r < U * 2.4; r += 2) { const x = CX + side * r; if (isHair(x, y)) { count++; far = r; hairPx.push([x, y]); } }
      if (Math.abs(y - mouthRow) < 3 && far) wide[n] = Math.max(0.6, far / U);
      if (count >= 3) { last = y; gap = 0; } else if (++gap > U * 0.25) break;
    }
    const down = (last - CY) / U;
    return down > 0.7 ? down : 0;            // past the ears, or it is short hair
  });
  const hairColours = hairPx.map(([x, y]) => rgb(x, y)), hairColour = typical(hairColours, 0.35, null);

  // Curls: how little the strands agree on a direction, patch by patch.
  let agree = 0, patches = 0;
  const grey = (x, y) => { const i = 4 * (y * N + x); return 0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2]; };
  for (let y = 8; y < N - 8; y += 8) for (let x = 8; x < N - 8; x += 8) {
    if (!(isHair(x - 5, y - 5) && isHair(x + 5, y - 5) && isHair(x - 5, y + 5) && isHair(x + 5, y + 5)) || y > CY + U) continue;
    let xx = 0, yy = 0, xy = 0;
    for (let j = -5; j <= 5; j++) for (let i = -5; i <= 5; i++) { const gx = grey(x + i + 1, y + j) - grey(x + i - 1, y + j), gy = grey(x + i, y + j + 1) - grey(x + i, y + j - 1); xx += gx * gx; yy += gy * gy; xy += gx * gy; }
    if (xx + yy < 121 * 6) continue;         // too flat to say
    agree += Math.hypot(xx - yy, 2 * xy) / (xx + yy); patches++;
  }
  // And how uneven its outline is.
  let rough = 0, edges = 0, was = null;
  for (let deg = 30; deg <= 150; deg += 2) {
    const a = deg * Math.PI / 180;
    let last = 0;
    for (let r = first; r < U * 3; r++) if (isHair(CX + Math.cos(a) * r, CY - Math.sin(a) * r)) last = r;
    if (last && was) { rough += Math.abs(last - was); edges++; }
    was = last;
  }
  // Close-cropped hair gives few patches, and they say enough.
  const curl = patches > 2 ? smooth(0.62, 0.36, agree / patches) * 0.7 + smooth(1.2, 3, edges ? rough / edges : 0) * 0.5 : 0;

  // Brows, against the skin right above and below them.
  const browPx = [[70, 105], [105, 107], [336, 334], [334, 300]].flatMap(([a, b]) => [0.2, 0.5, 0.8].flatMap((k) => disc(...mid(a, b, k), 4)));
  const brow = typical(browPx.slice(), 0.2, skin);
  // Fine hair over skin, or a frame over the brow: mostly the hair's own colour.
  const browColour = hairColour ? brow.map((v, k) => 0.4 * v + 0.6 * Math.min(hairColour[k] * 1.1, skin[k] * 0.8)) : brow;
  const darkBrow = browPx.filter((c) => lum(c) < lum(skin) * 0.72).length / (browPx.length || 1);

  // Beard: darker than the cheeks and not a shadow's soft edge.
  const dark = (list) => { const c = typical(list, 0.4, skin); return smooth(0.85, 0.5, lum(c) / Math.max(1, cheek)); };
  const both = (a, b, k, r) => [...disc(...mid(a, b, k), r, bare)];
  const beard = [
    dark([...both(2, 0, 0.55, 3), ...both(98, 40, 0.5, 3), ...both(327, 270, 0.5, 3)]),
    dark([...both(17, 152, 0.55, 5), ...both(17, 152, 0.8, 5)]),
    Math.min(dark([...both(150, 61, 0.25, 5), ...both(172, 61, 0.2, 5)]), dark([...both(379, 291, 0.25, 5), ...both(397, 291, 0.2, 5)])),
    Math.min(dark([...both(132, 50, 0.15, 5)]), dark([...both(361, 280, 0.15, 5)]))
  ];
  const beardPx = beard[1] > 0.4 ? disc(...mid(17, 152, 0.6), 8, bare) : null;

  // Eyes: the ring between pupil and white, where no lid or highlight is.
  const irisPx = [[468, 469], [473, 474]].flatMap(([c, e]) => {
    const o = at(c), p = at(e), r = Math.hypot(o[0] - p[0], o[1] - p[1]);
    return disc(...o, Math.max(2, Math.round(r * 0.85)), (x, y) => { const d = Math.hypot(x - o[0], y - o[1]); return d > r * 0.45 && y > o[1] - r * 0.35; });
  });

  // Glasses: a thin line over the bridge of the nose and beside the eyes, where
  // skin has none. Thin is what tells it from a crease or a shadow: against the
  // rows two pixels away, not further.
  const thin = (x0, x1, y0, y1) => {
    let best = 0, row = y0;
    for (let y = y0; y < y1; y++) {
      let v = 0, n = 0;
      for (let x = x0; x <= x1; x += 2) { v += (lum(rgb(x, y - 2)) + lum(rgb(x, y + 2))) / 2 - lum(rgb(x, y)); n++; }
      v = Math.abs(v / n) / Math.max(20, cheek);
      if (v > best) { best = v; row = y; }
    }
    return { v: best, y: row };
  };
  const nose = at(168), bridge = thin(nose[0] - 5, nose[0] + 5, nose[1] - 10, nose[1] + 18);
  const arms = [thin(at(33)[0] - 17, at(33)[0] - 9, CY - 16, CY + 14), thin(at(263)[0] + 9, at(263)[0] + 17, CY - 16, CY + 14)];
  const glasses = smooth(0.06, 0.11, bridge.v + 0.15 * (arms[0].v + arms[1].v));
  const framePx = [-4, -2, 0, 2, 4].map((x) => rgb(nose[0] + x, bridge.y));
  // Their lower edge hangs a little toward the middle of each eye.
  let under = 0.035, lens = 0.33;
  for (let d = 0.2; d < 0.5; d += 1 / U) {
    const v = [[33, 133, 145], [362, 263, 374]].map((e) => {
      const x0 = at(e[0])[0], x1 = at(e[1])[0], low = at(e[2])[1];
      let sum = 0, n = 0;
      for (let k = 0.1; k <= 0.9; k += 0.1) { const x = x0 + (x1 - x0) * k, y = low + (d - 0.06 * (2 * k - 1) ** 2) * U; sum += (lum(rgb(x, y - 3)) + lum(rgb(x, y + 3))) / 2 - lum(rgb(x, y)); n++; }
      return Math.abs(sum / n) / Math.max(20, cheek);
    });
    if (Math.min(...v) > under) { under = Math.min(...v); lens = d + 0.05; }
  }

  // Clothes: under the chin, past the neck.
  const chin = at(152)[1], isSkin = (c) => Math.abs(lum(c) - lum(skin)) < 35 && Math.abs(c[0] - c[2] - skin[0] + skin[2]) < 30, cloth = [];
  for (let y = chin + 0.7 * U; y < Math.min(N, chin + 1.7 * U); y += 3) for (let x = -1.3 * U; x <= 1.3 * U; x += 4) if (seen(CX + x, y) && bare(CX + x, y)) { const c = rgb(CX + x, y); if (!isSkin(c)) cloth.push(c); }

  const light = (c) => c.map((v) => Math.min(255, v * whiteGain));
  return {
    skin: light(skin), hair: light(hairColour || brow), brow: light(beardPx ? typical(beardPx, 0.3, brow) : browColour), iris: light(typical(irisPx, 0.3, [70, 50, 35])),
    lips: light(typical([...disc(...mid(0, 13, 0.5), 2), ...disc(...mid(14, 17, 0.5), 3)], 0.5, skin)), shirt: light(typical(cloth, 0.55, [70, 80, 100])), frame: light(typical(framePx, 0.3, [30, 30, 30])),
    face, reach, line, long, wide, curl: [curl], beard, browSize: [0.4 + 1.6 * Math.min(1, darkBrow * 1.1)], glasses: [glasses], lens: [lens], rim: [smooth(0.1, 0.24, bridge.v)], lids
  };
}

// opts: { segment(canvas) → Promise<Float32Array of hair, 0-1, canvas-sized>,
// onTraits(traits), onSomeoneElse?() }. One sender's; see feed().
export function createTraitCapture(opts) {
  let samples = [], sent = null, who = null, from = 0, nextAt = 0, checkedAt = 0, doubt = 0, likeness = 1, person = 0, busy = false, stopped = false, before = null, beforeAt = 0;
  const canvas = document.createElement('canvas'), toneCanvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  toneCanvas.width = toneCanvas.height = TONE_SIZE;
  const g = canvas.getContext('2d', { willReadFrequently: true }), toneCtx = toneCanvas.getContext('2d', { willReadFrequently: true });

  // What was sent stays until the next person is measured.
  function restart() { samples = []; who = null; from = 0; nextAt = 0; doubt = 0; person++; }

  // The colours of the face at TONES, without the room's light: each channel
  // about its own mean, all divided by one contrast.
  function tones(source, lm, w, h) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const i of OVAL) { x0 = Math.min(x0, lm[i].x * w); x1 = Math.max(x1, lm[i].x * w); y0 = Math.min(y0, lm[i].y * h); y1 = Math.max(y1, lm[i].y * h); }
    toneCtx.drawImage(source, x0, y0, x1 - x0, y1 - y0, 0, 0, TONE_SIZE, TONE_SIZE);
    const px = toneCtx.getImageData(0, 0, TONE_SIZE, TONE_SIZE).data, out = new Float32Array(TONES.length * 3), mean = [0, 0, 0];
    const on = (v) => Math.max(0, Math.min(TONE_SIZE - 1, Math.floor(v * TONE_SIZE)));
    TONES.forEach((i, n) => {
      const p = 4 * (on((lm[i].y * h - y0) / (y1 - y0)) * TONE_SIZE + on((lm[i].x * w - x0) / (x1 - x0)));
      for (let k = 0; k < 3; k++) { out[3 * n + k] = Math.log(px[p + k] + 12); mean[k] += out[3 * n + k] / TONES.length; }
    });
    let e = 0;
    for (let i = 0; i < out.length; i++) { out[i] -= mean[i % 3]; e += out[i] * out[i]; }
    e = Math.sqrt(e) || 1;
    return out.map((v) => v / e);
  }

  async function sample(source, lm, P, w, h, q, lids, now) {
    busy = true;
    nextAt = now + (samples.length + 1 < FIRST ? FIRST_MS : LATER_MS);
    const mine = person;
    try {
      const face = faceOf(P, q), tone = who ? null : tones(source, lm, w, h);
      // The head upright and to scale, so that everything is where it is looked for.
      const c = [33, 133, 362, 263].map((i) => [lm[i].x * w, lm[i].y * h]), ox = c.reduce((s, p) => s + p[0], 0) / 4, oy = c.reduce((s, p) => s + p[1], 0) / 4;
      const dx = c[3][0] - c[0][0], dy = c[3][1] - c[0][1], cos = Math.max(0.8, 1 - 2 * (q[0] * q[0] + q[1] * q[1])), k = U / (Math.hypot(dx, dy) / cos), a = -Math.atan2(dy, dx);
      const co = Math.cos(a) * k, si = Math.sin(a) * k, tx = CX - ox * co + oy * si, ty = CY - ox * si - oy * co;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, SIZE, SIZE);
      g.imageSmoothingQuality = 'high';
      g.setTransform(co, si, -si, co, tx, ty);
      g.drawImage(source, 0, 0, w, h);
      const px = g.getImageData(0, 0, SIZE, SIZE).data, at = (i) => { const x = lm[i].x * w, y = lm[i].y * h; return [x * co - y * si + tx, x * si + y * co + ty]; };
      // How bright white is here: a dim room is not a dark skin.
      const light = [];
      for (let i = 0; i < px.length; i += 4 * 37) if (px[i + 3] > 200) light.push(0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2]);
      light.sort((x, y) => x - y);
      const gain = Math.min(1.3, Math.max(1, 215 / Math.max(60, light[Math.floor(light.length * 0.97)] || 215)));
      const hair = await opts.segment(canvas);
      if (stopped || mine !== person || !hair) return;
      samples.push(readTraits(px, hair, at, face, gain, lids));
      if (samples.length > KEEP) samples.shift();
      if (!who) who = { tones: tone, points: P };
      const now_ = middleOf(samples);
      if (!sent || difference(sent, now_) > 1) { sent = now_; opts.onTraits(now_); }
    } catch (e) {
      console.warn('[Avatar] could not measure the face:', e && e.message ? e.message : e);
    } finally { busy = false; }
  }

  return {
    // Once per tracked frame, in the same task as the detection, so that the
    // picture and the landmarks are of one moment. `lm` null = no face.
    feed(source, lm, w, h, q, shape, now = performance.now()) {
      if (stopped) return;
      if (!lm) { before = null; return; }
      const facePx = Math.hypot((lm[10].x - lm[152].x) * w, (lm[10].y - lm[152].y) * h);
      let moved = before ? 0 : 1;
      if (before) for (const i of STEADY) moved += 42 / Math.max(20, now - beforeAt) * Math.hypot((lm[i].x - before[i].x) * w, (lm[i].y - before[i].y) * h) / STEADY.length / facePx;
      before = lm; beforeAt = now;
      if (busy) return;
      const turned = 1 - 2 * (q[0] * q[0] + q[1] * q[1]);          // cosine, face to camera
      let P = null;
      if (who && turned > 0.9 && now - checkedAt > CHECK_MS) {
        checkedAt = now;
        P = pointsOf(lm, w, h);
        likeness = sameness(alike(who.tones, tones(source, lm, w, h)), shapeGap(who.points, P));
        // Doubt adds up check by check, and one good look at the right face takes it away.
        doubt = Math.max(0, doubt + SAME_FACE - likeness);
        if (doubt > MAX_DOUBT) { restart(); if (opts.onSomeoneElse) opts.onSomeoneElse(); }
      }
      if (now < nextAt || turned < 0.9 || doubt) return;
      if (!from) from = now;
      // Picky at first, then less, so that there is an avatar within seconds.
      const late = samples.length ? 1 : 0.6 + (now - from) / 900;
      if (awkwardness({ q, shape, moved, facePx }) < late) sample(source, lm, P || pointsOf(lm, w, h), w, h, q, [shape('eyeBlinkLeft'), shape('eyeBlinkRight')], now);
    },
    restart,
    info() { return { samples: samples.length, likeness, busy, traits: sent }; },
    _tones: tones,
    stop() { stopped = true; samples = []; who = null; canvas.width = canvas.height = toneCanvas.width = toneCanvas.height = 0; }
  };
}
