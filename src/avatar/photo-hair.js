// The hair of a photo head (photo.js): a picture of it seen from the front, on two
// sheets that stand off the skull and meet at its outline, one before and one behind.
// The worker takes the picture off the camera's (photo-bake.js) and the drawing puts
// it on (gnm-wear.js); both need to know where the sheets are, so that is here. No
// imports, no DOM. docs/avatar-lookalike.md.
//
// Lengths are metres, in the head's own space: x to its left, y up, z forward.

export const BOX = { x: -0.21, y: 0.47, side: 0.42 };   // what the picture shows, from its upper left corner
const G = 84, ACROSS = G + 1;                           // cells of the sheets
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };

const ease = (f, turns, still) => {
  for (let t = 0; t < turns; t++) {
    const c = f.slice();
    for (let j = 0; j < ACROSS; j++) for (let i = 0; i < ACROSS; i++) {
      const o = j * ACROSS + i;
      if (still && still[o]) continue;
      f[o] = (c[j * ACROSS + Math.max(0, i - 1)] + c[j * ACROSS + Math.min(G, i + 1)] + c[Math.max(0, j - 1) * ACROSS + i] + c[Math.min(G, j + 1) * ACROSS + i]) / 4;
    }
  }
  return f;
};

// How far forward and back the skin goes at every place of the box, and where there
// is none, on from its outline. pos: the head at rest; index, from, count: its skin's
// triangles. → { front, back, solid }
export function depthsOf(pos, index, from, count) {
  const n = ACROSS * ACROSS, front = new Float32Array(n).fill(-1), back = new Float32Array(n).fill(1), k = G / BOX.side;
  for (let t = from; t < from + count; t += 3) {
    const p = [0, 1, 2].map((c) => { const v = 3 * index[t + c]; return [(pos[v] - BOX.x) * k, (BOX.y - pos[v + 1]) * k, pos[v + 2], Math.abs(pos[v]) > 0.079 && pos[v + 1] > 0.24 && pos[v + 1] < 0.335 && pos[v + 2] < 0.03]; });
    if (p[0][3] || p[1][3] || p[2][3]) continue;          // ears stand off the head
    const [A, B, C] = p, area = (B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1]);
    if (Math.abs(area) < 1e-9) continue;
    for (let y = Math.max(0, Math.ceil(Math.min(A[1], B[1], C[1]))); y <= Math.min(G, Math.max(A[1], B[1], C[1])); y++) for (let x = Math.max(0, Math.ceil(Math.min(A[0], B[0], C[0]))); x <= Math.min(G, Math.max(A[0], B[0], C[0])); x++) {
      const b = ((x - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (y - A[1])) / area, c = ((B[0] - A[0]) * (y - A[1]) - (x - A[0]) * (B[1] - A[1])) / area;
      if (b < -1e-6 || c < -1e-6 || b + c > 1 + 1e-6) continue;
      const z = A[2] + (B[2] - A[2]) * b + (C[2] - A[2]) * c, o = y * ACROSS + x;
      front[o] = Math.max(front[o], z); back[o] = Math.min(back[o], z);
    }
  }
  const solid = Uint8Array.from(front, (z) => (z > -1 ? 1 : 0)), done = solid.slice();
  // Outward from the outline, then calmed.
  for (let left = 1; left;) {
    left = 0;
    const was = done.slice();
    for (let j = 0; j < ACROSS; j++) for (let i = 0; i < ACROSS; i++) {
      const o = j * ACROSS + i;
      if (was[o]) continue;
      let f = 0, b = 0, c = 0;
      for (const [x, y] of [[i - 1, j], [i + 1, j], [i, j - 1], [i, j + 1]]) { const q = y * ACROSS + x; if (x < 0 || y < 0 || x > G || y > G || !was[q]) continue; f += front[q]; b += back[q]; c++; }
      if (c) { front[o] = back[o] = (f + b) / 2 / c; done[o] = 1; } else left++;
    }
  }
  ease(front, 60, solid); ease(back, 60, solid);
  // Hair does not go down into the eyes and under the chin.
  const f = ease(front.slice(), 10), b = ease(back.slice(), 10);
  for (let o = 0; o < n; o++) { front[o] = Math.max(front[o], f[o]); back[o] = Math.min(back[o], b[o]); }
  return { front, back, solid };
}

// The value of a map of the box at a place in it.
export function onSheet(map, x, y) {
  const u = clamp((x - BOX.x) / BOX.side * G, 0, G - 0.001), v = clamp((BOX.y - y) / BOX.side * G, 0, G - 0.001), i = u | 0, j = v | 0, a = u - i, b = v - j, o = j * ACROSS + i;
  return (map[o] * (1 - a) + map[o + 1] * a) * (1 - b) + (map[o + ACROSS] * (1 - a) + map[o + ACROSS + 1] * a) * b;
}
export const LIFT = 0.007;      // how far off the skin the picture is taken to be

// The sheets, from the head's depths and how much of each place is hair: here(x, y)
// → 0-1, before and behind. → { front, behind }: { pos, uv, free (how much of the
// head's turn each point takes), index }
export function sheetsOf(depths, here, behind) {
  const n = ACROSS * ACROSS, a = new Float32Array(n), b = new Float32Array(n), at = (o) => [BOX.x + (o % ACROSS) / G * BOX.side, BOX.y - Math.floor(o / ACROSS) / G * BOX.side];
  for (let o = 0; o < n; o++) { a[o] = here(...at(o)); b[o] = Math.max(a[o], behind(...at(o))); }
  const thick = ease(b.slice(), 14), near = ease(a.slice(), 5);
  const make = (map, amount, sign, on) => {
    const pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), free = new Float32Array(n * 2), index = [];
    for (let o = 0; o < n; o++) {
      const [x, y] = at(o), full = smooth(0.45, 1, thick[o]);
      pos.set([x, y, map[o] + sign * (0.0025 + amount * full * (sign > 0 ? smooth(0.3, 1, near[o]) : 1))], 3 * o);
      uv.set([(o % ACROSS) / G, Math.floor(o / ACROSS) / G], 2 * o);
      free[2 * o + 1] = smooth(0.02, 0.20, y);
    }
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const o = j * ACROSS + i, c = [o, o + 1, o + ACROSS, o + ACROSS + 1];
      if (Math.max(...c.map((q) => ease1(on, q))) > 0.02) index.push(c[0], c[2], c[1], c[1], c[2], c[3]);
    }
    return { pos, uv, free, index };
  };
  return { front: make(depths.front, 0.016, 1, a), behind: make(depths.back, 0.022, -1, b) };
}
// A point or one of its neighbours: a hair between two points is hair.
const ease1 = (f, o) => Math.max(f[o], f[o - 1] || 0, f[o + 1] || 0, f[o - ACROSS] || 0, f[o + ACROSS] || 0);

// What hangs behind: all between the hair on either side of the neck, for as far down as
// it stays close to it; hair that lies on the shoulders closes nothing. mask: 0-255, S x S
export function behindOf(mask, S) {
  const out = new Uint8ClampedArray(mask), mid = S >> 1, near = Math.round(0.115 / BOX.side * S), ear = Math.round(0.045 / BOX.side * S), gap = Math.round(S * 0.03);
  let begun = false, missed = 0;
  for (let y = 0; y < S && missed <= gap; y++) {
    let l = mid, r = mid;
    while (l >= mid - near && !(mask[y * S + l] > 128)) l--;
    while (r <= mid + near && !(mask[y * S + r] > 128)) r++;
    if (l < mid - near || r > mid + near) { if (begun) missed++; continue; }
    begun = true; missed = 0;
    out.fill(255, y * S + l, y * S + r + 1);
    // And past each ear, which the picture has no hair on.
    for (const way of [-1, 1]) for (let x = way < 0 ? l : r, last = x; x >= 0 && x < S && Math.abs(x - last) <= ear; x += way) if (mask[y * S + x] > 128) { for (let k = last; k !== x; k += way) out[y * S + k] = 255; last = x; }
  }
  return out;
}
