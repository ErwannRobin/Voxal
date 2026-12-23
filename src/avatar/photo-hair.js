// The hair of a photo head (photo.js), in two parts. The cap: a closed surface that
// stands off the skull as far as the hair does, with a picture of it from all sides
// (photo-cap.js). And the hair seen from the front (photo-bake.js), on two sheets: one
// that lies on the cap and goes on past its outline, for the strands that stand out and
// what hangs down, and one behind the neck. The worker paints them and the drawing puts
// them on (gnm-wear.js); both need to know where they are, so that is here. No imports,
// no DOM. docs/avatar-lookalike.md.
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

const EAR = (x, y, z) => Math.abs(x) > 0.079 && y > 0.24 && y < 0.335 && z < 0.03;     // stands off the head

// How far forward and back the skin goes at every place of the box, and where there
// is none, on from its outline. pos: the head at rest; index, from, count: its skin's
// triangles; over: { pos, index } of the cap, which is then the outline. → { front,
// back, solid }
export function depthsOf(pos, index, from, count, over = null) {
  const n = ACROSS * ACROSS, front = new Float32Array(n).fill(-1), back = new Float32Array(n).fill(1), k = G / BOX.side;
  const all = [[pos, index, from, count, true]];
  if (over) all.push([over.pos, over.index, 0, over.index.length, false]);
  for (const [pos, index, from, count, bare] of all) for (let t = from; t < from + count; t += 3) {
    const p = [0, 1, 2].map((c) => { const v = 3 * index[t + c]; return [(pos[v] - BOX.x) * k, (BOX.y - pos[v + 1]) * k, pos[v + 2], bare && EAR(pos[v], pos[v + 1], pos[v + 2])]; });
    if (p[0][3] || p[1][3] || p[2][3]) continue;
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
// → 0-1, before and behind; close: they lie on the cap, which has the hair's thickness.
// → { front, behind }: { pos, uv, free (how much of the
// head's turn each point takes), index }
export function sheetsOf(depths, here, behind, close = false) {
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
  return { front: make(depths.front, close ? 0.001 : 0.016, 1, a), behind: make(depths.back, close ? 0.004 : 0.022, -1, b) };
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

// --- The cap --------------------------------------------------------------------------
// Laid out on a disc: its middle is the crown, the way from there is the angle down from
// it, the front of the head is below. x, y: -1 to 1.
export const MID = [0, 0.300, -0.004];
export const LOW = 2.27;                       // radians from the crown to the disc's edge
export const CELLS = 40, THICK = 0.13;         // of its thickness on the wire, a byte each; metres of the largest
const SKULL = 96, SPOKES = 112, RINGS = 46;

export function discAt(x, y) {
  const r = Math.hypot(x, y), a = Math.min(Math.PI, r * LOW), s = r < 1e-6 ? LOW : Math.sin(a) / r;
  return [x * s, Math.cos(a), y * s];
}
export function toDisc(x, y, z) {
  const flat = Math.hypot(x, z), r = Math.atan2(flat, y) / LOW, s = flat < 1e-9 ? 0 : r / flat;
  return [x * s, z * s];
}
// A map of the disc (n x n) at a place in it.
export function onDisc(map, n, x, y) {
  const u = clamp((x + 1) / 2 * (n - 1), 0, n - 1.001), v = clamp((y + 1) / 2 * (n - 1), 0, n - 1.001), i = u | 0, j = v | 0, a = u - i, b = v - j, o = j * n + i;
  return (map[o] * (1 - a) + map[o + 1] * a) * (1 - b) + (map[o + n] * (1 - a) + map[o + n + 1] * a) * b;
}

// How far the skin is from the middle of the head, without the ears.
export function skullOn(pos, index, from, count) {
  const n = SKULL, out = new Float32Array(n * n);
  for (let t = from; t < from + count; t += 3) {
    const p = [];
    for (let c = 0; c < 3; c++) {
      const v = 3 * index[t + c], x = pos[v], y = pos[v + 1], z = pos[v + 2];
      if (y < 0.16 || EAR(x, y, z)) break;
      const d = toDisc(x - MID[0], y - MID[1], z - MID[2]);
      p.push([(d[0] + 1) / 2 * (n - 1), (d[1] + 1) / 2 * (n - 1), Math.hypot(x - MID[0], y - MID[1], z - MID[2])]);
    }
    if (p.length < 3) continue;
    const [A, B, C] = p, area = (B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1]);
    // One that goes round the disc's edge would lie across all of it.
    if (Math.abs(area) < 1e-9 || Math.max(Math.hypot(A[0] - B[0], A[1] - B[1]), Math.hypot(A[0] - C[0], A[1] - C[1])) > n / 6) continue;
    for (let y = Math.max(0, Math.ceil(Math.min(A[1], B[1], C[1]))); y <= Math.min(n - 1, Math.max(A[1], B[1], C[1])); y++) for (let x = Math.max(0, Math.ceil(Math.min(A[0], B[0], C[0]))); x <= Math.min(n - 1, Math.max(A[0], B[0], C[0])); x++) {
      const b = ((x - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (y - A[1])) / area, c = ((B[0] - A[0]) * (y - A[1]) - (x - A[0]) * (B[1] - A[1])) / area;
      if (b >= -1e-6 && c >= -1e-6 && b + c <= 1 + 1e-6) out[y * n + x] = Math.max(out[y * n + x], A[2] + (B[2] - A[2]) * b + (C[2] - A[2]) * c);
    }
  }
  // Holes take their neighbours'.
  for (let left = 1, round = 0; left && round < n; round++) {
    left = 0;
    const was = out.slice();
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (was[y * n + x]) continue;
      let s = 0, c = 0;
      for (const [i, j] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) if (i >= 0 && j >= 0 && i < n && j < n && was[j * n + i]) { s += was[j * n + i]; c++; }
      if (c) out[y * n + x] = s / c; else left++;
    }
  }
  return out;
}

// The cap's surface on an n x n grid of the disc: { pos, nor }. thick: metres, CELLS x CELLS
export function capGrid(skull, thick, n) {
  const pos = new Float32Array(n * n * 3), nor = new Float32Array(n * n * 3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = 2 * i / (n - 1) - 1, y = 2 * j / (n - 1) - 1, d = discAt(x, y), r = onDisc(skull, SKULL, x, y) + onDisc(thick, CELLS, x, y) + LIFT / 2;
    for (let k = 0; k < 3; k++) pos[3 * (j * n + i) + k] = MID[k] + d[k] * r;
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const at = (a, b) => 3 * (clamp(b, 0, n - 1) * n + clamp(a, 0, n - 1)), a = at(i + 1, j), b = at(i - 1, j), c = at(i, j + 1), e = at(i, j - 1), o = 3 * (j * n + i);
    const u = [0, 1, 2].map((k) => pos[a + k] - pos[b + k]), v = [0, 1, 2].map((k) => pos[c + k] - pos[e + k]), m = [v[1] * u[2] - v[2] * u[1], v[2] * u[0] - v[0] * u[2], v[0] * u[1] - v[1] * u[0]], l = Math.hypot(...m) || 1;
    for (let k = 0; k < 3; k++) nor[o + k] = m[k] / l;
  }
  return { pos, nor };
}

const LEAST = 0.0022;                    // metres: any closer and the skin comes through it
// The cap as triangles. alpha(x, y): how much of a place of the disc is hair, 0-1. → { pos, uv, free (as sheetsOf()'s), index }
export function capMesh(skull, thick, alpha) {
  const n = SPOKES * RINGS + 1, pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), free = new Float32Array(n * 2), on = new Float32Array(n), index = [];
  const put = (o, x, y) => {
    const d = discAt(x, y), r = onDisc(skull, SKULL, x, y) + Math.max(LEAST, onDisc(thick, CELLS, x, y) + LIFT / 4);
    for (let k = 0; k < 3; k++) pos[3 * o + k] = MID[k] + d[k] * r;
    uv.set([(x + 1) / 2, (y + 1) / 2], 2 * o);
    free[2 * o + 1] = smooth(0.02, 0.20, pos[3 * o + 1]);
    on[o] = alpha(x, y);
  };
  put(0, 0, 0);
  const at = (r, s) => (r ? 1 + (r - 1) * SPOKES + s % SPOKES : 0);
  for (let r = 1; r <= RINGS; r++) for (let s = 0; s < SPOKES; s++) { const a = s / SPOKES * 2 * Math.PI, q = r / RINGS; put(at(r, s), Math.sin(a) * q, Math.cos(a) * q); }
  for (let r = 0; r < RINGS; r++) for (let s = 0; s < SPOKES; s++) {
    const a = at(r, s), b = at(r, s + 1), c = at(r + 1, s), d = at(r + 1, s + 1);
    if (Math.max(on[a], on[b], on[c], on[d]) < 0.02) continue;
    index.push(a, c, d);
    if (r) index.push(a, d, b);
  }
  return { pos, uv, free, index };
}

// The outline of the cap is as smooth as a helmet's: small locks that stand out of it, the
// same on every device, in the colours of what they lie on. far: metres, as far as one
// may. → as capMesh()'s, and nor
const LOCKS = 2600;
export function locksOn(skull, thick, alpha, far) {
  const pos = [], uv = [], free = [], nor = [], index = [], turn = Math.PI * (3 - Math.sqrt(5));
  let seed = 11;
  const chance = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8 & 0xffff) / 0xffff; };
  const at = (x, y, up) => { const d = discAt(x, y), r = onDisc(skull, SKULL, x, y) + Math.max(LEAST, onDisc(thick, CELLS, x, y) + LIFT / 4) + up; return { p: d.map((c, k) => MID[k] + c * r), d, x, y }; };
  for (let k = 0; k < LOCKS; k++) {
    // Evenly over the head, down from the crown as strands are, none the same.
    const r = Math.acos(1 - (k + 0.5) / LOCKS * (1 - Math.cos(LOW))) / LOW, az = k * turn, tall = far * (0.25 + 0.75 * chance() ** 2), way = az + (chance() - 0.5) * 1.3, long = (0.008 + 0.009 * chance()) / (0.13 * LOW), wide = 0.0012 + 0.0018 * chance();
    const x = Math.sin(az) * r, y = Math.cos(az) * r, ends = [0, 0.55, 1].map((s) => [x + Math.sin(way) * long * s, y + Math.cos(way) * long * s]);
    if (ends.some(([u, v]) => Math.hypot(u, v) > 0.98 || alpha(u, v) < 0.8)) continue;
    const [a, b, c] = ends.map(([u, v], i) => at(u, v, [-0.001, 0.6 * tall, tall][i])), l = c.p.map((v, i) => v - a.p[i]), n = a.d, side = [l[1] * n[2] - l[2] * n[1], l[2] * n[0] - l[0] * n[2], l[0] * n[1] - l[1] * n[0]], one = Math.hypot(...side) || 1, o = pos.length / 3;
    for (const [q, w] of [[a, -wide], [a, wide], [b, -0.8 * wide], [b, 0.8 * wide], [c, 0]]) {
      pos.push(...q.p.map((v, i) => v + side[i] / one * w)); uv.push((q.x + 1) / 2, (q.y + 1) / 2); free.push(0, smooth(0.02, 0.20, q.p[1])); nor.push(...q.d);
    }
    index.push(o, o + 1, o + 3, o, o + 3, o + 2, o + 2, o + 3, o + 4);
  }
  return { pos: Float32Array.from(pos), uv: Float32Array.from(uv), free: Float32Array.from(free), nor: Float32Array.from(nor), index };
}

// How many cells each place of an n x n map that is something (over 0.5) has to the
// nearest that is not.
export function distance(cover, n) {
  const d = Float32Array.from(cover, (c) => (c > 0.5 ? 1e6 : 0)), D = Math.SQRT2;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const o = y * n + x; if (x) d[o] = Math.min(d[o], d[o - 1] + 1); if (y) { d[o] = Math.min(d[o], d[o - n] + 1); if (x) d[o] = Math.min(d[o], d[o - n - 1] + D); if (x < n - 1) d[o] = Math.min(d[o], d[o - n + 1] + D); } }
  for (let y = n - 1; y >= 0; y--) for (let x = n - 1; x >= 0; x--) { const o = y * n + x; if (x < n - 1) d[o] = Math.min(d[o], d[o + 1] + 1); if (y < n - 1) { d[o] = Math.min(d[o], d[o + n] + 1); if (x < n - 1) d[o] = Math.min(d[o], d[o + n + 1] + D); if (x) d[o] = Math.min(d[o], d[o + n - 1] + D); } }
  return d;
}
