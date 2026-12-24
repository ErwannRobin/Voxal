// The hair of a photo head as real locks (hair.js), like the made avatars': the pictures
// only say where there is hair, how far it stands off, which way it lies and in what
// colour. A picture of hair laid on a head is a helmet, and tears where the head turns.
// Worked out where it is drawn, from what the photo carries already (photo.js), and the
// same on every device. docs/avatar-lookalike.md. No DOM, no Three.js.
//
// Lengths are metres, in the head's own space: x to its left, y up, z forward.
import { BOX, MID, CELLS, onDisc, toDisc } from './photo-hair.js';
import { clamp, mix, smooth } from './shape.js';
import { hairline } from './hair.js';

const N = 256;                      // px of the maps read here, a side
const G = 64;                       // cells of the map of directions, a side
const COLS = 12, COL = 0.004;       // columns of the forehead to either side, metres apart
const HANGS = 0.255;                // hair that ends higher beside the face does not hang
const EAR = 0.066;                  // from here outward a front picture shows what is beside the face
const line3 = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luma = (c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];

// The running mean of a square map, in place.
function ease(f, n, r) {
  for (const [d, e] of [[1, n], [n, 1]]) {
    const g = f.slice();
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = -r; j < n; j++) {
        if (j + r < n) s += g[i * e + (j + r) * d];
        if (j - r - 1 >= 0) s -= g[i * e + (j - r - 1) * d];
        if (j >= 0) f[i * e + j * d] = s / (2 * r + 1);
      }
    }
  }
  return f;
}

// px: RGBA, S x S, alpha: how much is hair → { a: that, N x N, c: the hair's own colour
// (linear), calm, w: how much of a place it is known from }
function calmed(px, S) {
  const k = S / N, a = new Float32Array(N * N), w = new Float32Array(N * N), c = [0, 1, 2].map(() => new Float32Array(N * N));
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const o = y * N + x;
    let all = 0, some = 0;
    for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) {
      const q = 4 * ((y * k + j) * S + x * k + i), m = px[q + 3];
      all += m;
      if (m > 150) { some++; for (let n = 0; n < 3; n++) c[n][o] += line3(px[q + n]); }
    }
    a[o] = all / (k * k * 255); w[o] = some / (k * k);
    for (let n = 0; n < 3; n++) c[n][o] /= k * k;
  }
  ease(w, N, 2); c.forEach((f) => ease(f, N, 2));
  return { a, w, c };
}

// Which way the strands lie in the picture: { x, y: a direction (y up), or its opposite,
// k: 0-1, how sure }, G x G, and tight. Across them the picture changes most.
function directions(px, S) {
  const k = S / G, xx = new Float32Array(G * G), yy = new Float32Array(G * G), xy = new Float32Array(G * G), l = new Float32Array(S * S);
  for (let o = 0; o < S * S; o++) l[o] = Math.log(luma([px[4 * o], px[4 * o + 1], px[4 * o + 2]]) + 12);
  // Not at the hair's own edge: that says where it ends, not how it lies.
  const hair = (o) => px[4 * o + 3] > 235, E = 4;
  for (let y = E; y < S - E; y++) for (let x = E; x < S - E; x++) {
    const o = y * S + x;
    if (!hair(o) || !hair(o - E) || !hair(o + E) || !hair(o - E * S) || !hair(o + E * S)) continue;
    const u = l[o + 1] - l[o - 1], v = l[o - S] - l[o + S], q = Math.floor(y / k) * G + Math.floor(x / k);
    xx[q] += u * u; yy[q] += v * v; xy[q] += u * v;
  }
  for (const f of [xx, yy, xy]) ease(f, G, 1);
  const out = { x: new Float32Array(G * G), y: new Float32Array(G * G), k: new Float32Array(G * G), tight: false };
  let some = 0, much = 0, one = 0;
  for (let o = 0; o < G * G; o++) {
    const sum = xx[o] + yy[o], d = Math.hypot(xx[o] - yy[o], 2 * xy[o]), a = 0.5 * Math.atan2(2 * xy[o], xx[o] - yy[o]) + Math.PI / 2;
    out.x[o] = Math.cos(a); out.y[o] = Math.sin(a); out.k[o] = sum > 0.05 ? smooth(0.15, 0.6, d / sum) : 0;
    if (sum > 0) { some++; much += sum; one += d; }
  }
  // Strong lines that lead nowhere: close, tight curls, too small to be measured as curls.
  out.tight = much > 1.2 * some && one < 0.28 * much;
  return out;
}

// hair: { size, pixels: RGBA from the front (photo-hair.js's BOX), cap: { pixels, thick:
// metres, CELLS x CELLS } all around, on its disc }, place(azimuth, elevation): that point
// of the skin → what growLike() asks for, or null where there is too little hair to tell
export function readHair({ size: S, pixels, cap }, place) {
  if (!cap || S % N) return null;
  const F = calmed(pixels, S), D = calmed(cap.pixels, S), way = directions(pixels, S), mean = [0, 0, 0];
  let n = 0;
  for (let o = 0; o < N * N; o++) if (F.w[o] > 0.95) { n++; for (let k = 0; k < 3; k++) mean[k] += F.c[k][o] / F.w[o]; }
  if (n < N * N * 0.004) return null;
  for (let k = 0; k < 3; k++) mean[k] = Math.max(0.004, mean[k] / n);

  const cell = (x, y, n) => { const u = Math.floor((x - BOX.x) / BOX.side * n), v = Math.floor((BOX.y - y) / BOX.side * n); return u < 0 || v < 0 || u >= n || v >= n ? -1 : v * n + u; };
  const front = (x, y) => { const o = cell(x, y, N); return o < 0 ? 0 : F.a[o]; };
  const disc = (x, y, z) => { const a = x - MID[0], b = y - MID[1], c = z - MID[2], l = Math.hypot(a, b, c) || 1; return toDisc(a / l, b / l, c / l); };
  const around = (x, y, z) => { const [u, v] = disc(x, y, z); return Math.hypot(u, v) > 0.99 ? 0 : onDisc(D.a, N, u, v); };
  const thick = (x, y, z) => { const [u, v] = disc(x, y, z), k = Math.min(1, 0.98 / (Math.hypot(u, v) || 1)); return onDisc(cap.thick, CELLS, u * k, v * k); };

  // Where the hair ends over the forehead, by column. The highest place, near the middle,
  // is where it parts.
  const low = Array.from({ length: 2 * COLS + 1 }, (_, i) => { const x = (i - COLS) * COL; let y = 0.44; while (y > 0.24 && front(x, y) < 0.5) y -= 0.002; while (y > 0.24 && front(x, y) > 0.5) y -= 0.002; return y; });
  const edge = low.map((_, i) => (low[Math.max(0, i - 1)] + 2 * low[i] + low[Math.min(2 * COLS, i + 1)]) / 4), parting = (i) => edge[i] - 0.12 * Math.abs(i - COLS) * COL;
  let part = COLS;
  edge.forEach((_, i) => { if (parting(i) > parting(part)) part = i; });
  const line = Math.max(...edge), corner = [6, 7, 8].reduce((s, i) => s + edge[i] + edge[2 * COLS - i], 0) / 6;

  // Its mask has holes: well above the usual hairline the hair all around counts as well.
  const crown = (p) => { const x = p[0] - MID[0], y = p[1] - MID[1], z = p[2] - MID[2], over = Math.atan2(y, Math.hypot(x, z)) * 180 / Math.PI - hairline(Math.atan2(x, z) * 180 / Math.PI, true); return over > 4 && around(...p) > 0.9 ? 1 : 0; };

  // Beside the face and the neck: from where to where there is hair, by height.
  const spans = new Map(), span = (side, y) => {
    const key = side * (1 + Math.round(y / 0.005));
    if (!spans.has(key)) { let a = 0, b = 0; for (let x = 0.036; x < 0.205; x += 0.002) if (front(side * x, y) > 0.5) { a = a || x; b = x; } spans.set(key, a ? [a, b] : null); }
    return spans.get(key);
  };
  const ends = [-1, 1].map((side) => { let last = 0.27; for (let y = 0.27; y > 0.03 && last - y < 0.02; y -= 0.004) { const s = span(side, y); if (s && s[1] > EAR && s[1] - s[0] > 0.008) last = y; } return last; });
  // The hairline, where the front picture shows it: the usual one, higher where the
  // forehead is, and lower at the temples. A fringe hides it: hair low on the forehead
  // says nothing.
  const lines = Array.from({ length: 37 }, (_, i) => {
    const az = (i - 18) * 4, usual = hairline(az, true), a = Math.abs(az), least = usual - 24 * smooth(38, 50, a);
    let el = 62;
    for (let e = 62; e >= least; e -= 1.5) { const p = place(az, e); if (front(p[0], p[1]) > 0.5 || crown(p)) el = e; else if (el < 62) break; }
    return el >= 62 ? 0 : clamp(el, least, usual + 12) - usual;
  });
  const hairs = (az) => {
    const u = clamp(az, -71.9, 71.9) / 4 + 18, i = Math.floor(u), f = (k) => (lines[clamp(k - 1, 0, 36)] + 2 * lines[clamp(k, 0, 36)] + lines[clamp(k + 1, 0, 36)]) / 4;
    return hairline(az, true) + mix(f(i), f(i + 1), u - i) * (1 - smooth(68, 84, Math.abs(az)));
  };
  // How far from the middle the hair begins, at a height: what is nearer is the face.
  const rims = new Map(), rim = (side, y) => {
    const key = side * (1 + Math.round(y / 0.004));
    if (!rims.has(key)) { let x = 0; while (x < 0.09 && front(side * x, y) < 0.5) x += 0.002; rims.set(key, x >= 0.09 ? 0.066 : x); }
    return rims.get(key);
  };
  const at = Array.from({ length: 24 }, (_, i) => { const a = i / 24 * 2 * Math.PI; return onDisc(cap.thick, CELLS, 0.45 * Math.sin(a), 0.45 * Math.cos(a)); }).sort((a, b) => a - b);
  return {
    front, around, crown, thick, span, rim, hairs, ends, mean, line, corner, tight: way.tight, part: (part - COLS) * COL, usual: at[12],
    // How far a place on the forehead is above the hair's lower edge there, metres.
    above(x, y) { const u = clamp(x / COL + COLS, 0, 2 * COLS - 0.001), i = Math.floor(u); return y - mix(edge[i], edge[i + 1], u - i); },
    // The strands' direction before a point, or null.
    way(x, y) { const o = cell(x, y, G); return o < 0 || way.k[o] < 0.05 ? null : [way.x[o], way.y[o], way.k[o]]; },
    // Its colour, as a share of the hair's usual one: what is light or dark in the picture,
    // and a little of its hue, which is the room's as much as the hair's.
    tint([x, y, z]) {
      const f = smooth(-0.005, 0.03, y < 0.25 ? z + 0.05 : z), o = cell(x, y, N), [u, v] = disc(x, y, z), q = clamp(Math.floor((v + 1) / 2 * N), 0, N - 1) * N + clamp(Math.floor((u + 1) / 2 * N), 0, N - 1), c = [0, 0, 0];
      let w = 0;
      for (const [map, i, k] of [[F, o, f], [D, q, 1.001 - f]]) if (i >= 0 && map.w[i] > 0.3) { w += k; for (let n = 0; n < 3; n++) c[n] += k * map.c[n][i] / map.w[i] / mean[n]; }
      if (w < 0.05) return [0.85, 0.85, 0.85];
      const l = Math.max(1e-3, luma(c) / w), light = clamp(l, 0.3, 2.8) ** 0.8;
      return c.map((v) => light * clamp(1 + 0.4 * (v / w / l - 1), 0.6, 1.5));
    },
  };
}

// The locks: what growHair() calls instead of one of its styles. maps: readHair()'s; curl:
// 0-1, as measured (traits.js). The picture says where a lock may grow and where it ends.
export const growLike = (maps, curl) => ({ spread, edge, lock, parted, line, rootAt, solid, add, unit, lerp, cross, rand, fine, eyes }) => {
  const r2 = () => rand() * 2 - 1, DOWN = [0, -1, 0];
  const long = maps.ends.map((y) => y < HANGS), coily = curl > 0.55 && maps.usual > 0.024;
  // Brushed up: the forehead is free to its corners.
  const up = !long[0] && !long[1] && maps.corner > 0.372 && maps.line - maps.corner < 0.03;
  const beside = (x, y) => { const s = maps.span(x < 0 ? -1 : 1, y); return !!s && s[1] > EAR; };
  // How much of a place is hair. What faces the front the picture says; the rest the cap,
  // and at the temples what the front shows at the same height.
  const here = (p) => {
    const f = smooth(0.3, 0.7, (p[2] - MID[2]) / Math.hypot(p[0] - MID[0], p[1] - MID[1], p[2] - MID[2]));
    const side = p[2] < 0.05 && Math.abs(p[0]) > 0.055 && p[1] > 0.25 && beside(p[0], p[1]) ? 0.9 : 0;
    return f * Math.max(maps.front(p[0], p[1]), maps.crown(p)) + (1 - f) * Math.max(maps.around(...p), side);
  };
  const part = parted(curl > 0.45 && !long[0] && !long[1] ? clamp(maps.part, -0.02, 0.02) : maps.part, up ? 0 : -0.045), wavy = smooth(0.10, 0.6, curl);

  // depth: 0 for what lies under, 1 for what is seen.
  const strand = (depth) => (r) => {
    const s = r.p[0] < maps.part ? 0 : 1, out = s ? 1 : -1, hangs = long[s], k = depth ? mix(0.70, 1.02, Math.sqrt(rand())) : mix(0.25, 0.6, rand()), place = rand(), fan = rand();
    const thick = maps.thick(...r.p), ahead = smooth(-0.02, 0.05, r.p[2]) * smooth(18, 38, r.el), top = smooth(22, 48, r.el), end = maps.ends[s] + 0.022 * rand(), lean = r2();
    const reach = hangs ? 0.55 : mix(clamp(1.7 * thick, 0.012, 0.05) * mix(0.8, 1.2, rand()), up ? mix(0.030, 0.055, rand()) + 0.7 * thick : mix(0.06, 0.11, rand()) + thick, Math.max(top, ahead));
    const flow = (p, n, t) => {
      let v;
      if (up) v = add([r.p[0] * 5 + lean * 0.12, mix(-0.4, 0.8, ahead) - t * 14, -0.5 - t * 6], n, 0.3 * (1 - t * 12));
      else {
        v = lerp(unit(part(p)), DOWN, smooth(0.35, -0.02, (p[1] - 0.30 - eyes * 0.5) / 0.1));
        if (!hangs && ahead > 0.4) v = add(v, [0, 0, 0.35 * (1 - t * 14)]);
        // As the picture shows it.
        const w = maps.way(p[0], p[1]), seen = p[1] < 0.24 ? 0.8 * smooth(-0.09, -0.02, p[2]) : smooth(0.0, 0.045, p[2]);
        if (w && seen > 0) { const flat = Math.hypot(v[0], v[1]), d = w[0] * v[0] + w[1] * v[1], q = 0.75 * w[2] * seen * smooth(0.15, 0.5, Math.abs(d) / (flat || 1)), g = Math.sign(d) * flat; v = [mix(v[0], w[0] * g, q), mix(v[1], w[1] * g, q), v[2]]; }
      }
      // Beside the face, never over it: along the edge that the picture shows. How far
      // forward it is there no front picture can say; it lies back toward the ear.
      if (hangs && p[2] > 0.0 && p[1] < maps.line) {
        const x = out * p[0], w = maps.rim(out, p[1] - 0.010) + 0.003, near = smooth(w + 0.006 + 0.004 * fan, w - 0.012, x);
        v = add(v, [out * 2.6 * near, 0.5 * near * smooth(0.32, 0.35, p[1]), -(0.9 + 1.2 * fan) * smooth(0.012, 0.045, p[2]) * smooth(0.355, 0.31, p[1])]);
      } else if (!hangs && p[1] < 0.33 && p[2] > -0.02 && Math.abs(p[0]) > 0.055) {
        const none = 1 - smooth(0.3, 0.7, maps.front(p[0] + 0.004 * v[0], p[1] - 0.006));
        v = add(v, [out * 0.5 * none, 0, -1.6 * Math.max(none, 0.7 * smooth(0.015, 0.045, p[2]))]);
      }
      // Under the ears: between the inner and the outer edge that the picture shows.
      if (hangs && p[1] < 0.25 && r.p[2] > -0.05) { const w = maps.span(out, p[1]); if (w) v = add(v, [clamp((out * mix(w[0], w[1], 0.1 + 0.88 * place) - p[0]) * 40, -0.9, 0.9), 0, 0]); }
      return v;
    };
    let gone = 0;
    return {
      len: reach, flow, rise: up ? 0.6 : 0.3, bend: 0.35, over: r.el > 55 ? 0.018 : 0.03, cling: 0.75, tint: maps.tint,
      shell: (p) => {
        const flat = (0.004 + 0.010 * k) * k;
        // Close to the face it lies on it, or it would stand before it from the side.
        if (p[1] < 0.25) return flat;
        // It rises from the hairline, and does not hang over the forehead like a roof.
        const high = maps.thick(...p) * k * (hangs ? mix(1, mix(0.35, 1, smooth(0, 0.035, maps.above(p[0], p[1]))), smooth(0.03, 0.06, p[2])) : 1);
        return Math.max(0.002, mix(high, Math.min(flat, high), smooth(0.01, 0.04, p[2]) * smooth(0.355, 0.325, p[1])));
      },
      until: (p, t) => {
        if (hangs && p[1] < end) return true;
        if (t < 0.010) return false;
        if (p[2] > 0.045 && p[1] < 0.30 && Math.abs(p[0]) < 0.066) return maps.front(p[0], p[1]) < 0.5;
        if (hangs) return false;
        gone = here(p) < 0.42 ? gone + 1 : 0;
        return gone > depth;
      },
      w: curl > 0.45 ? 0.0095 : 0.0138, h: curl > 0.45 ? 0.0055 : 0.0044, root: 0.9, tip: 0.1, segs: hangs ? 14 : curl > 0.45 ? 10 : 7, sway: hangs ? 0.8 : 0.3,
      ...(curl > 0.45 ? { coil: mix(0.003, 0.0085, curl), coilRate: 32, tip: 0.6 } : wavy > 0.02 ? { wave: [0.0015 + 0.007 * wavy, mix(9, 17, curl)], phase: r.az * 0.05 + rand() * 0.9 } : null),
    };
  };
  const may = (az, el) => (here(rootAt(az, el).p) > 0.45 ? 1 : 0);

  // A drawn picture (photo-style.js) has lost its strands: then as it was measured.
  const cropped = maps.usual < (maps.tight ? 0.024 : curl > 0.55 ? 0.016 : 0) && !long[0] && !long[1];
  if (coily || cropped) {
    // Tightly curled: small coils that fill what the picture shows, and none that falls.
    const big = cropped ? 0.42 : 1 + 6 * maps.usual, more = cropped ? 1.5 : Math.min(1.6, 1 + 8 * maps.usual);
    const coil = (at, away, tone) => {
      // None lies flat: seen from its side it would be a line.
      const n = unit(add(away, [r2(), r2(), r2()], 0.75));
      const u = unit(cross(n, [r2(), r2(), r2()])), v = cross(n, u), q = 0.0080 * big * mix(0.8, 1.25, rand()), a0 = rand() * 6.28;
      lock({ p: at, n }, { path: Array.from({ length: 15 }, (_, i) => { const a = a0 + i * 0.56, l = q * (1.05 - i / 15 * 0.75); return add(add(add(at, u, Math.cos(a) * l), v, Math.sin(a) * l), n, i / 15 * 0.006); }), w: (fine ? 0.0066 : 0.0075) * big, h: 0.0040, root: 0.8, tip: 0.5, segs: 11, sway: 0.25, flat: 1, tone, tint: maps.tint });
    };
    for (const k of cropped ? [0.62, 0.97] : [0.36, 0.68, 0.97]) spread((fine ? 46 + 40 * k : 60) * more, may, (r) => { coil(add(r.p, r.n, maps.thick(...r.p) * k * mix(0.9, 1.05, rand())), r.n, mix(0.8, 1, k)); return null; });
    edge(120, (r) => { if (may(r.az, r.el)) coil(add(r.p, r.n, 0.003 + 0.6 * rand() * Math.min(0.03, maps.thick(...r.p))), r.n, 0.85); return null; });
    // And below the crown, as wide behind as beside, but not before the face.
    for (let i = long[0] || long[1] ? fine ? 850 : 120 : 0; i > 0; i--) {
      const az = mix(1.05, 2 * Math.PI - 1.05, rand()), side = Math.sin(az) < 0 ? -1 : 1, y = mix(maps.ends[side < 0 ? 0 : 1], 0.33, rand()), w = maps.span(side, y);
      if (!w) continue;
      const far = mix(Math.max(0.05, w[0]), w[1], rand()), n = [Math.sin(az), 0, Math.cos(az)], p = [far * n[0], y, far * n[2] * 0.9 - 0.012];
      if (solid(...p) > 0.002 && (p[2] < -0.01 || side * p[0] > w[0] + 0.006)) coil(p, n, mix(0.8, 1, rand()));
    }
    return;
  }
  spread(32, may, strand(0));
  spread(112, may, strand(1));
  // Where it parts and at the crown it all leads away, and the skin would show.
  spread(56, (az, el) => (el > 48 ? may(az, el) * Math.max(smooth(66, 78, el), smooth(0.028, 0.012, Math.abs(rootAt(az, el).p[0] - maps.part))) : 0), strand(1));
  edge(76, (r) => (may(r.az, r.el) ? strand(1)(r) : null));
};
