// Hair, as locks: each one leaves the scalp at its root, follows the style's
// flow over the skull, falls, and is kept outside the head and the shoulders on
// its way. A drawn avatar wears some eighty thick ones, a natural one several
// hundred thin ones, from the same styles.
//
// Everything is worked out once, when the avatar is made, on the head at rest;
// the vertex shader then turns and swings it (see `sway` below). The same style,
// numbers and seed give the same hair on every device.
import * as THREE from '../assets/three/three.min.js';
import { clamp, mix, smooth, gradient, outside } from './shape.js';

// In this order for good: a recipe (recipe.js) names a style by its place here.
export const HAIR_STYLES = [
  'none', 'buzz', 'crop', 'sidepart', 'quiff', 'slick', 'messy', 'spiky', 'curls', 'afro', 'pixie', 'bob',
  'long', 'wavy', 'ringlets', 'ponytail', 'bun', 'twintails', 'braids', 'mohawk', 'hime', 'undercut', 'locs', 'halfup', 'lob', 'short',
];

const DEG = Math.PI / 180;
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const lerp = (a, b, k) => [mix(a[0], b[0], k), mix(a[1], b[1], k), mix(a[2], b[2], k)];
const DOWN = [0, -1, 0];

export function rng(seed) {
  let h = seed >>> 0;
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The lowest place hair grows, in degrees above the ears' level, by the angle
// from the front: a drawn head's, softer, and a real one's, which goes down the
// temple to the front of the ear.
const LINES = [
  [[0, 33], [25, 34], [45, 32], [58, 22], [68, 8], [78, -3], [88, 4], [100, 6], [120, -14], [145, -32], [180, -38]],
  [[0, 34], [22, 36], [38, 35], [48, 29], [56, 19], [64, 5], [74, -8], [82, -6], [90, 7], [102, 8], [120, -14], [145, -32], [180, -38]],
];
export function hairline(az, real) {
  const a = Math.abs(az), at = LINES[real ? 1 : 0];
  for (let i = 1; i < at.length; i++) if (a <= at[i][0]) return mix(at[i - 1][1], at[i][1], (a - at[i - 1][0]) / (at[i][0] - at[i - 1][0]));
  return at[at.length - 1][1];
}

const dirOf = (az, el) => [Math.sin(az * DEG) * Math.cos(el * DEG), Math.sin(el * DEG), Math.cos(az * DEG) * Math.cos(el * DEG)];

// where: { skull(x, y, z): the head's distance field, body(x, y, z): the
//   shoulders' (or null), mid: the point the skull is seen from, eyes: how much
//   higher than a drawn head's the eyes are }
// o: { style: a name, length, volume, curl, fringe: 0-1, seed, fine: thin
//   locks, shape(locks, skull, gradient): a last
//   change to them, grow(tools): grows them instead of a style, line(az): another
//   hairline (both photo-locks.js) }
// → { locks: [{ c: points, w, h: half width and thickness at each, tint: a colour at each or null, tone, rand, sway, edge: less than 1 near the hairline, dense: how many single hairs it has, 1 = as most }], ties, cap: 0-1 }
export function growHair(where, o) {
  const rand = rng((o.seed || 1) * 7919 + 13), r2 = () => rand() * 2 - 1;
  const { skull, mid } = where, L = clamp(o.length), V = clamp(o.volume), C = clamp(o.curl);
  // Hair rests on the skull, the ears and the shoulders.
  const ear = (x, y, z) => Math.hypot((Math.abs(x) - 0.081) / 0.9, (y - 0.277) / 1.6, (z + 0.004) / 1.1) - (o.grow ? 0.0165 : 0.0115);
  const solid = (x, y, z) => { const d = Math.min(skull(x, y, z), ear(x, y, z)); return where.body && y < 0.24 ? Math.min(d, where.body(x, y, z) - 0.006) : d; };
  const locks = [], ties = [];
  const K = o.fine ? 1 : 0, U = where.eyes || 0, line = o.line || ((az) => hairline(az, !!K));
  const many = (n) => Math.round(n * (K ? 6.4 : 1)), thin = (w) => w * (K ? 0.62 : 1);

  function rootAt(az, el) {
    const d = dirOf(az, el), r = outside(skull, mid, d, 0.2), p = add(mid, d, r);
    return { p, n: gradient(skull, ...p), az, el };
  }

  // One lock from its root. f: { len, flow(p, n, s, root) → where it wants to go,
  // rise: how much it stands up at first, lift: [at the root, further on], over: how
  // soon it gets there, shell(p): that height at a place instead, cling: how closely it follows the head, bend, until(p) }
  function grow(root, f) {
    const step = 0.0055, total = f.len;
    let p = add(root.p, root.n, 0.001), dir = null, s = 0;
    let lying = 0;
    const pts = [p.slice()], lift = f.lift || [0.002, 0.008], over = f.over || 0.04, bend = f.bend || 0.4;
    while (s < total && pts.length < 90) {
      const D = solid(...p), g = D < 0.05 ? gradient(solid, ...p) : root.n;
      let v = f.flow(p, g, s, root);
      const into = dot(v, g), near = 1 - smooth(0.012, 0.04, D);
      if (into < 0) v = add(v, g, -into * near);
      // Hair falls back to the head it has stood up from.
      else if (!f.free && g[1] > -0.15) v = add(v, g, -into * smooth(mix(lift[0], lift[1], 0.5), lift[1] + 0.012, D));
      v = unit(v);
      dir = dir ? unit(lerp(dir, v, bend)) : unit(lerp(v, root.n, f.rise === undefined ? 0.4 : f.rise));
      p = add(p, dir, step);
      s += step;
      const want = f.shell ? mix(0.0015, f.shell(p), smooth(0, over, s)) : mix(lift[0], lift[1], smooth(0, over, s)) + (root.layer || 0), now = solid(...p);
      if (now < want) p = add(p, gradient(solid, ...p), want - now);
      else if (f.cling && now < 0.06 && (f.close || p[1] > 0.27)) p = add(p, gradient(solid, ...p), (want - now) * f.cling);
      pts.push(p.slice());
      if (f.until && f.until(p, s)) break;
      // What lands on a real shoulder ends there, or it lies all over it.
      if (o.fine && where.body && p[1] < 0.2 && dir[1] > -0.72 && (lying += step) > 0.022) break;
    }
    return pts;
  }

  // Same length pieces.
  function even(pts, n) {
    const at = [0];
    for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + len(sub(pts[i], pts[i - 1])));
    const total = at[at.length - 1], out = [];
    for (let i = 0, j = 0; i <= n; i++) {
      const t = total * i / n;
      while (j < pts.length - 2 && at[j + 1] < t) j++;
      out.push(lerp(pts[j], pts[j + 1], clamp((t - at[j]) / ((at[j + 1] - at[j]) || 1))));
    }
    out.total = total;
    return out;
  }

  // f, besides grow()'s: { w, h: half width and thickness, root: how wide it is at
  // its root, tip: how blunt, 0 = a point, wave: [how far, how many a metre, together], coil, tone, tint(p), segs, sway }
  function lock(root, f) {
    const raw = f.path || grow(root, f);
    if (raw.length < 3) return;
    // Thin hair does not turn a corner: eased, and kept outside what it lies on.
    if (K && !f.path) for (let k = 0; k < 10; k++) {
      let last = raw[0];
      for (let i = 1; i < raw.length - 1; i++) { const p = raw[i]; raw[i] = lerp(p, lerp(last, raw[i + 1], 0.5), 0.6); last = p; }
      if (k % 3 === 0) for (let i = 1; i < raw.length; i++) { const D = solid(...raw[i]); if (D < 0.0015) raw[i] = add(raw[i], gradient(solid, ...raw[i]), 0.0015 - D); }
    }
    // A curl drawn with too few points is a zigzag: six a turn at least on a thin
    // lock, and no more turns than that allows.
    let segs = f.segs || (K ? 12 : 11), rate = 1;
    const often = Math.max(f.wave ? f.wave[1] : 0, f.coil ? f.coilRate : 0);
    if (K && often) {
      let far = 0;
      for (let i = 1; i < raw.length; i++) far += len(sub(raw[i], raw[i - 1]));
      segs = Math.max(segs, Math.min(44, Math.ceil(far * often * 6)));
      rate = Math.min(1, segs / (far * often * 6 || 1));
    }
    const c = even(raw, segs), w = [], h = [], phase = f.phase === undefined ? rand() * 6.28 : f.phase;
    if (c.total < 0.004) return;
    // Finer where the hair begins: a hairline is not a row of teeth.
    const edge = root.az === undefined || f.path ? 1 : K ? mix(0.5, 1, smooth(0, 7, root.el - line(root.az))) : mix(0.30, 1, smooth(1, 13, root.el - line(root.az)));
    const W = thin(f.w) * mix(0.78, 1.22, rand()), H = (f.h || f.w * 0.5) * (K ? 0.55 : 1);
    for (let i = 0; i <= segs; i++) {
      const s = i / segs, base = (f.root === undefined ? 0.55 : f.root) * edge;
      const body = mix(base, 1, smooth(0, 0.3, s)), tip = f.tip || 0, end = f.point ? Math.pow(1 - s, 0.72) : Math.pow(Math.max(0, 1 - Math.pow(s, 2.4 + tip * 6)), 0.8);
      w.push(W * body * Math.max(end, i === segs ? tip * 0.35 : 0.02));
      h.push(H * body * Math.max(Math.sqrt(end), 0.04));
    }
    const amp = f.wave ? f.wave[0] : 0, coil = f.coil || 0;
    if (amp || coil) {
      const src = c.map((p) => p.slice());
      for (let i = 1; i <= segs; i++) {
        const T = unit(sub(src[Math.min(segs, i + 1)], src[i - 1])), out = unit(sub(src[i], [mid[0], Math.min(src[i][1], mid[1]), mid[2]]));
        const side = unit(cross(T, out)), s = i / segs * c.total, grown = smooth(0, 0.35, i / segs);
        if (amp) { const a = phase + s * f.wave[1] * rate * 6.28; c[i] = add(add(c[i], side, Math.sin(a) * amp * grown), out, (0.6 + 0.6 * Math.cos(a)) * amp * 0.7 * grown); }
        if (coil) { const a = phase + s * f.coilRate * rate * 6.28; c[i] = add(add(c[i], side, Math.cos(a) * coil * grown), out, (1 + Math.sin(a)) * coil * grown); }
      }
    }
    locks.push({ c, w, h, tint: f.tint ? c.map(f.tint) : null, tone: (f.tone || 1) * (1 + 0.07 * r2()), rand: rand(), sway: f.sway === undefined ? 1 : f.sway, flat: f.flat || 0, tie: f.tie || null, edge, dense: f.dense || 1 });
  }

  // Roots spread evenly over a part of the scalp. inside(az, el) → 0-1: how likely.
  function spread(n, inside, make) {
    const total = many(n), turn = 137.50776, from = rand() * 360;
    // A spiral over the whole ball: only what is above the hairline is used, so
    // ask for as many more.
    const all = Math.round(total * 1.75);
    const roots = [];
    for (let i = 0; i < all; i++) {
      const el = Math.asin(1 - (i + 0.5) / all * 1.7) / DEG + r2() * 2.4, az = (((i * turn + from) % 360) + 540) % 360 - 180 + r2() * 3;
      if (el < line(az) + 0.5) continue;
      const k = inside(az, el);
      if (k <= 0 || (k < 1 && rand() > k)) continue;
      roots.push([az, el]);
    }
    // Lower ones first: what grows higher lies over them.
    roots.sort((a, b) => a[1] - b[1]);
    for (const [az, el] of roots) { const r = rootAt(az, el); const f = make(r); if (f) lock(r, f); }
  }

  // A row of roots along the front hairline, from one angle to another.
  function row(n, from, to, el, make) {
    const total = Math.round(n * (K ? 3 : 1));
    for (let i = 0; i < total; i++) {
      const k = total > 1 ? i / (total - 1) : 0.5, az = mix(from, to, k) + r2() * 1.5, r = rootAt(az, typeof el === 'function' ? el(az) + r2() * 1.5 : el + r2() * 1.5);
      const f = make(r, k);
      if (f) lock(r, f);
    }
  }

  // --- Flows ---
  // Away from a parting that runs back from the hairline at x, and from its end at the crown.
  const parted = (x, crown = -0.045) => (p) => {
    const z = clamp(p[2], crown, 0.075), q = [x * mix(0.5, 1, smooth(crown, 0.06, z)), 0.42, z];
    const v = [p[0] - q[0], 0, p[2] - q[2]], l = Math.hypot(v[0], v[2]) || 1;
    return [v[0] / l, -0.55, v[2] / l];
  };
  const whorl = parted(0.008, 0);                          // everything from the crown
  const fall = (first, soon = 0.05, g = 1) => (p, n, s, r) => lerp(unit(first(p, n, s, r)), DOWN, smooth(soon * 0.3, soon * 1.6, s) * g);
  const top = (el0, el1) => (az, el) => smooth(el0, el1, el);
  const everywhere = () => 1;
  const isFront = (r) => Math.abs(r.az) < 62;

  // Degrees above the hairline, wherever a lock has come to.
  const above = (p) => { const x = p[0] - mid[0], y = p[1] - mid[1], z = p[2] - mid[2], a = Math.abs(Math.atan2(x, z) / DEG); return Math.atan2(y, Math.hypot(x, z)) / DEG - line(a); };

  // Hair combed down round the head to a height: long hair, bobs.
  function hang(f) {
    const part = parted(f.part || 0), end = f.end;
    spread((f.n || 92) * 1.35, (az, el) => f.where ? f.where(az, el) : 1, (r) => {
      const a = Math.abs(r.az), front = a < 58, from = Math.sign(r.p[0] - (f.part || 0)) || 1;
      // Beside the face, never over it.
      const open = f.open === undefined ? 0.066 : f.open;
      const flow = (p, n, s) => {
        // One that began at the parting goes on where it went, or it turns back over the forehead.
        const side = K && s > 0.012 && Math.abs(r.p[0]) < 0.03 ? Math.sign(p[0] - (f.part || 0)) || 1 : from;
        let v = lerp(unit(part(p)), DOWN, smooth(0.35, -0.02, (p[1] - 0.30 - U * 0.5) / 0.1));
        if (p[2] > 0.02 && p[1] < 0.345 + U) v = add(v, [side * smooth(open + 0.006, open - 0.02, Math.abs(p[0])) * 2.2, 0, -0.35]);
        // Thin locks follow the hairline round the forehead: one that crosses it is seen
        // alone, with skin on both sides.
        if (K) { const k = smooth(5, 0, above(p)) * smooth(0.0, 0.03, p[2]) * smooth(0.29 + U * 0.5, 0.32 + U, p[1]); if (k) v = lerp(unit(v), [side * 0.80, -0.36, -0.33], k); }
        return v;
      };
      const layer = 0.0005 + 0.006 * V * smooth(0, 80, r.el);
      r.layer = layer;
      return Object.assign({ len: 0.55, until: (p) => p[1] < end + (f.ragged || 0.012) * r2() * 0.8 + (front ? f.frontUp || 0 : 0), flow, rise: 0.25, lift: [0.002, 0.005 + 0.011 * V], over: 0.05, cling: 0.35,
        w: 0.0125, h: 0.0046, root: 0.95, segs: K ? 26 : 15 }, f.lock, typeof f.each === 'function' ? f.each(r) : null);
    });
  }

  // Straight across the forehead, down to a height.
  function bangs(f = {}) {
    const end = (f.end || 0.304) + U, half = f.half || 50;
    row((f.n || 11) * (K ? 2 : 1), -half, half, (az) => mix(58, 46, Math.abs(az) / half) - (K ? 9 * rand() : 0), (r) => {
      r.layer = 0.004;
      const drift = f.sweep || 0;
      return { len: 0.16, until: (p) => p[1] < end + 0.004 * r2() * (f.ragged || 1) + Math.abs(p[0]) * (f.arch || 0), flow: (p) => [r.p[0] * 3.2 + drift, -1, 0.5], rise: 0.3, lift: [0.003, 0.006 + 0.005 * V], cling: 0.5,
        w: f.w || 0.0095, h: 0.0038, root: 0.7, tip: f.tip || 0, sway: 0.45, wave: f.wave, phase: r.az * 0.06, dense: 2.6 };
    });
  }

  // Locks that frame the face, one side each.
  function frame(f = {}) {
    for (const side of [-1, 1]) row(f.n || 2, side * 56, side * 66, 34, (r) => {
      r.layer = 0.005;
      return { len: 0.4, until: (p) => p[1] < (f.end || 0.215) + 0.008 * r2(), flow: (p) => [side * smooth(0.082, 0.064, Math.abs(p[0])) * 1.2, -1, 0.35 * smooth(0.03, 0.06, 0.075 - p[2])], rise: 0.3, lift: [0.004, 0.008], w: f.w || 0.0085, h: 0.004, wave: f.wave, phase: side, dense: 1.6 };
    });
  }

  // Short hair on the sides and the back, combed down or back.
  function sides(f = {}) {
    spread(f.n || 60, (az, el) => smooth(f.top || 52, (f.top || 52) - 10, el) * (Math.abs(az) > 46 ? 1 : 0), (r) => {
      const a = Math.abs(r.az);
      return { len: (f.len || 0.026) * mix(0.9, 1.3, rand()) * (a > 110 ? 1.35 : 1.1), flow: (p) => add([0, -0.9, 0], [0, 0, a < 120 ? -(f.back || 0.7) : 0]), rise: f.rise || 0.22, lift: [0.0015, 0.0035 + (f.puff || 0) * 0.01], cling: 0.5, w: 0.0105, h: 0.0030, root: 0.85, segs: 6, sway: 0.1 };
    });
  }

  // More roots along the hairline itself, all round.
  function edge(n, make) {
    const total = many(n) >> (K ? 1 : 0);
    for (let i = 0; i < total; i++) { const az = (i + 0.5) / total * 360 - 180 + r2() * 2, r = rootAt(az, line(az) + 1.5 + 3 * rand()), f = make(r); if (f) lock(r, Object.assign(f, { w: f.w * 0.72 })); }
  }

  // Pulled to one place, where it is tied.
  function pulled(to, f = {}) {
    const strand = (r) => {
      const goal = to(r);
      if (!goal) return null;
      const d = len(sub(goal, r.p));
      return { len: d * 1.7 + 0.01, until: (p) => len(sub(p, goal)) < 0.013, flow: (p) => sub(goal, p), rise: 0.12, lift: [0.0015, 0.0045 + 0.007 * V], cling: 0.55, over: 0.03, close: true, w: 0.0118, h: 0.0038, root: 1, tip: 0.6, segs: K ? 10 : 9, sway: 0, wave: f.wave };
    };
    spread((f.n || 78) * 1.45, f.where || everywhere, strand);
    if (!f.where) edge(64, strand);
  }

  // What hangs from a tie: at a point, first in a direction.
  function tail(at, dir, f) {
    const n = Math.round((f.n || 14) * (K ? 5 : 1)), end = f.end;
    for (let i = 0; i < n; i++) {
      const a = i * 2.4, q = Math.sqrt((i + 0.5) / n), side = unit(cross(dir, [0, 1, 0.01])), up = unit(cross(side, dir));
      const off = add([side[0] * Math.cos(a) * q, side[1] * Math.cos(a) * q, side[2] * Math.cos(a) * q], up, Math.sin(a) * q), R = f.r || 0.018;
      const root = { p: add(at, off, 0.007), n: dir, az: 0, el: 0 };
      let p = root.p.slice(), d = unit(add(dir, off, 0.35));
      const pts = [p.slice()], L2 = f.len * mix(0.82, 1.06, rand());
      for (let s = 0; s < L2; s += 0.007) {
        d = unit(lerp(d, DOWN, 0.07 + (f.droop || 0) * 0.1));
        p = add(p, d, 0.007);
        // A bunch opens, then gathers toward its end.
        const k = Math.sin(Math.min(1, s / L2 * 1.25) * Math.PI * 0.8), centre = add(at, off, 0);
        if (centre) p = add(p, off, (R * k - 0.4 * R) * 0.035);
        const D = solid(...p);
        if (D < 0.006) p = add(p, gradient(solid, ...p), 0.006 - D);
        pts.push(p.slice());
        if (end && p[1] < end) break;
      }
      lock(root, { path: pts, w: f.w || 0.0095, h: 0.005, root: 0.6, wave: f.wave, coil: f.coil, coilRate: f.coilRate, phase: f.wave ? a * 0.15 : undefined, segs: K ? 16 : 14, sway: 1.6, tie: at });
    }
    ties.push({ at, dir, r: 0.0125 });
  }

  function ball(at, R, f = {}) {
    const n = Math.round((f.n || 22) * (K ? 3.6 : 1));
    for (let i = 0; i < n; i++) {
      // Arcs of circles wound round it, like yarn.
      const axis = unit([r2(), 0.55 + 0.5 * rand(), r2()]), u = unit(cross(axis, [0.3, 0.2, 1])), v = cross(axis, u), a0 = rand() * 6.28, pts = [], tilt = r2() * 0.5;
      for (let j = 0; j <= 16; j++) { const a = a0 + j / 16 * 3.4, y = tilt, q = Math.sqrt(1 - y * y); pts.push(add(add(add(at, u, Math.cos(a) * q * R), v, Math.sin(a) * q * R), axis, y * R)); }
      lock({ p: at, n: axis }, { path: pts, w: f.w || 0.0075, h: 0.004, root: 0.5, segs: 12, sway: 0, flat: 1, tie: at });
    }
  }

  // Three strands over and under, along a path.
  function braid(path, f = {}) {
    const p = even(path, 60), R = f.r || 0.0085, turns = p.total / (f.pitch || 0.042);
    const k = K ? 5 : 1;
    for (let i = 0; i < 3 * k; i++) {
      const strand = Math.floor(i / k), pts = [], sx = k > 1 ? r2() * 0.0035 : 0, sz = k > 1 ? r2() * 0.0035 : 0;
      p.forEach((q, j) => {
        const s = j / 60, a = s * turns * 6.28 + strand * 2.094, T = unit(sub(p[Math.min(60, j + 1)], p[Math.max(0, j - 1)])), out = unit(add([q[0], 0, q[2] + 0.02], [0, 0, 0.06])), side = unit(cross(T, out)), z = cross(side, T), thinner = mix(1, 0.62, s);
        pts.push(add(add(q, side, (Math.sin(a) * R + sx) * thinner), z, (Math.sin(2 * a) * R * 0.55 + sz) * thinner));
      });
      lock({ p: p[0], n: [0, 0, 1] }, { path: pts, w: K ? 0.010 : 0.0078, h: 0.0062, root: 0.9, tip: 1, segs: 54, sway: 1.1, tie: path[0], flat: 0 });
    }
    const end = p[60], d = unit(sub(p[60], p[56]));
    ties.push({ at: end, dir: d, r: 0.0085 });
    for (let i = 0; i < 6 * k; i++) {
      const a = i * 1.05, off = [Math.cos(a) * 0.5, 0, Math.sin(a) * 0.5];
      lock({ p: end, n: d }, { path: [0, 1, 2, 3, 4].map((j) => add(add(end, d, j * 0.009), off, 0.008 * Math.sin(j * 0.7))), w: 0.006, h: 0.004, segs: 6, sway: 1.1, tie: path[0] });
    }
  }

  // Down from a point to a height, over the shoulder: the line a braid follows.
  function plumb(at, out, end) {
    let p = at.slice(), d = unit(out);
    const pts = [p.slice()];
    for (let i = 0; i < 70 && p[1] > end; i++) {
      d = unit(lerp(d, DOWN, 0.16));
      p = add(p, d, 0.007);
      const D = solid(...p);
      if (D < 0.013) p = add(p, gradient(solid, ...p), 0.013 - D);
      pts.push(p.slice());
    }
    return pts;
  }

  // --- The styles ---
  const wave = C > 0.05 ? [0.0015 + 0.0075 * C, mix(11, 19, C)] : null;
  let cap = 1;
  const STYLE = {
    none() { cap = 0; },
    buzz() { cap = 0.35 + 0.65 * L; },
    crop() {
      sides({ len: 0.024, n: 100 });
      spread(120, top(30, 42), (r) => {
        r.layer = 0.001 + 0.004 * rand() + 0.003 * smooth(30, 80, r.el);
        return { len: mix(0.034, 0.066, L) * mix(0.75, 1.2, rand()), flow: (p, n, s) => add([p[0] * 7 + r2() * 0.3, 0, 1], n, 0.7 * (1 - s * 26)), rise: 0.5, lift: [0.002, 0.006 + 0.010 * V], over: 0.025, w: 0.0115, h: 0.0048, root: 0.8, segs: 7, sway: 0.3, wave };
      });
    },
    // Brushed up from the forehead, a little to one side, over short sides.
    short() {
      sides({ len: 0.022, n: 110, back: 0.8 });
      const strand = (r) => {
        const f = smooth(-0.03, 0.062, r.p[2]);
        r.layer = 0.001 + 0.003 * rand() * V;
        return { len: mix(0.030, 0.056, L) * mix(0.85, 1.15, rand()) * mix(0.85, 1.05, f), flow: (p, n, s) => add([r.p[0] * 4 - 0.30 - s * 9 * f, mix(-0.1, 0.9, f) - s * 16, mix(-0.9, -0.35, f) - s * 12], n, 0.25), rise: mix(0.35, 0.75, f), bend: 0.35, lift: [0.002, 0.005 + 0.012 * V], over: 0.03, cling: 0.35 * (1 - f), w: 0.0125, h: 0.0050, root: 0.9, segs: 8, sway: 0.25, wave };
      };
      spread(130, top(28, 40), strand);
      row(18, -56, 56, (az) => line(az) + 2, strand);
    },
    sidepart() {
      sides({ len: 0.030, n: 100, back: 0.9 });
      const px = 0.030, part = parted(px, -0.05);
      spread(104, top(30, 42), (r) => {
        const big = r.p[0] < px;
        r.layer = big ? 0.002 + 0.005 * smooth(px, -0.05, r.p[0]) : 0;
        return { len: (big ? mix(0.085, 0.13, L) : 0.052) * mix(0.85, 1.1, rand()), flow: (p, n, s) => add(add(part(p), n, isFront(r) && big ? 0.9 - s * 18 : 0), [0, -s * 5, isFront(r) ? 0.22 - s * 5 : -0.35]), rise: big ? 0.5 : 0.25, lift: [0.002, (big ? 0.008 : 0.004) + 0.012 * V], over: 0.03, cling: 0.4, w: 0.0128, h: 0.0048, root: 0.85, sway: 0.4, wave };
      });
    },
    quiff() {
      sides({ len: 0.026, n: 100, back: 1 });
      const strand = (r) => {
        const f = smooth(-0.01, 0.062, r.p[2]);
        r.layer = 0.0015 * rand();
        // Up from the forehead, then over to one side and back.
        return { len: mix(0.075, 0.12, L) * mix(0.75, 1.05, f) * mix(0.88, 1.1, rand()), free: true,
          flow: (p, n, s) => { const over = smooth(0.012, 0.055, s) * f; return add([r.p[0] * 5 - 0.10 - 0.75 * over, mix(-0.05, 1.5, f) - 1.9 * over, mix(-1, -0.15, f) - 1.15 * over], n, mix(0.05, 0.4, f)); },
          rise: mix(0.3, 0.7, f), bend: 0.34, lift: [0.003, 0.004 + 0.010 * V], over: 0.03, cling: 0.10 * (1 - f), w: 0.0150, h: 0.0052, root: 0.9, segs: 12, sway: 0.35, wave };
      };
      spread(120, top(30, 42), strand);
      row(18, -56, 56, (az) => line(az) + 2, strand);
    },
    slick() {
      const strand = (r) => ({ len: mix(0.10, 0.18, L), until: (p) => p[1] < mix(0.235, 0.20, L) && p[2] < 0, flow: (p) => [p[0] * 2.2, smooth(0.0, -0.09, p[2]) * -1.6, -1], rise: 0.2 + 0.3 * V * smooth(20, 40, r.el), lift: [0.0015, 0.004 + 0.012 * V], cling: 0.6, close: true, w: 0.0120, h: 0.0036, root: 0.9, sway: 0.15, wave: wave && [wave[0] * 0.5, wave[1]] });
      spread(130, everywhere, strand);
      edge(70, strand);
    },
    messy() {
      spread(124, everywhere, (r) => {
        const a = Math.abs(r.az), front = a < 58 && r.el < 78, low = smooth(20, -20, r.el);
        r.layer = 0.001 + 0.007 * V * rand() + 0.005 * smooth(20, 70, r.el);
        const end = front ? U + mix(0.316, 0.292, L) + 0.011 * r2() - Math.abs(r.p[0]) * 0.30 : mix(0.262, 0.215, L) + 0.014 * r2();
        const jit = [r2() * 0.5, 0, r2() * 0.3], first = front ? (p) => [p[0] * 7 + 0.15, -0.2, 0.9] : whorl;
        return { len: mix(0.085, 0.14, L) * mix(0.85, 1.15, rand()) * mix(1, 0.65, low), until: (p) => p[1] < end, flow: (p, n, s) => add(add(fall(first, 0.05)(p, n, s, r), jit), n, 0.5 * (1 - s * 14)), rise: 0.55, lift: [0.003, 0.009 + 0.014 * V], over: 0.035, cling: 0.12, w: 0.0135, h: 0.0058, sway: 0.6, wave };
      });
    },
    spiky() {
      const size = mix(0.050, 0.088, L);
      const spike = (r) => {
        const back = smooth(0.06, -0.07, r.p[2]), top = smooth(28, 66, r.el), lean = 0.30 * r2(), low = smooth(5, -25, r.el);
        r.layer = 0.001 + 0.004 * top;
        const want = [r.n[0] * mix(0.75, 0.55, top) + lean, mix(-0.10, 1.0, top) - 0.7 * low, r.n[2] * 0.35 - mix(0.55, 0.45, top) - 0.35 * back];
        return { len: size * mix(0.75, 1.0, top) * mix(0.8, 1.25, rand()) * mix(1, 0.8, low), free: true, flow: (p, n, s) => add(add(want, n, 0.30), [0, -s * 3.5, -s * 4]), rise: 0.35, bend: 0.35, lift: [0.002, 0.006 + 0.010 * V], w: 0.0205, h: 0.0095, root: 0.95, point: true, segs: 10, sway: 0.35 };
      };
      sides({ len: 0.03, n: 70 });
      spread(78, (az, el) => (Math.abs(az) < 44 && el < 50 ? 0 : 1), spike);
      row(8, -46, 46, 44, (r, k) => { r.layer = 0.004; const side = k < 0.42 ? -1 : 1; return { len: 0.080 * mix(0.85, 1.2, rand()), until: (p) => p[1] < 0.298 + 0.010 * r2(), free: true, flow: (p, n, s) => add([r.p[0] * 5 + side * 0.28, 0.9 - s * 54, 0.5 - s * 4], [r2() * 0.1, 0, 0]), rise: 0.6, lift: [0.004, 0.009], w: 0.0150, h: 0.0065, root: 0.9, point: true, segs: 10, sway: 0.4 }; });
    },
    curls() {
      sides({ len: 0.026, n: 80, puff: V });
      for (const layer of [0, 1]) spread(layer ? 110 : 70, top(26, 40), (r) => {
        r.layer = 0.010 * layer * (0.4 + V);
        return { len: mix(0.045, 0.080, L) * mix(0.8, 1.2, rand()), flow: (p, n, s) => add(add(whorl(p), n, 0.9 - s * 14), [r2() * 0.5, 0, 0.35]), rise: 0.7, lift: [0.004, 0.008 + 0.014 * V], w: 0.0070, h: 0.0052, root: 0.9, tip: 0.6, coil: mix(0.0045, 0.0075, C), coilRate: 34, segs: K ? 18 : 16, sway: 0.4 };
      });
    },
    afro() {
      const R = mix(0.018, 0.052, V * 0.6 + L * 0.4), reach = (r) => R * mix(0.55, 1, smooth(-35, 25, r.el));
      if (!K) spread(130, everywhere, (r) => ({ len: reach(r), free: true, flow: (p, n) => n, rise: 1, bend: 0.3, lift: [0.002, 0.004], w: 0.0165, h: 0.0165, root: 1, tip: 1, segs: 4, sway: 0.15, tone: 0.86 }));
      // Its surface is curls, each a small coil lying on it.
      for (const k of K ? [0.35, 0.68, 1] : [1]) spread(K ? 95 : 190, everywhere, (r) => {
        const at = add(r.p, r.n, reach(r) * k * mix(0.93, 1.07, rand())), u = unit(cross(r.n, [r2(), r2(), r2()])), v = cross(r.n, u), q = 0.0085 * mix(0.8, 1.2, rand()), a0 = rand() * 6.28;
        return { path: Array.from({ length: 15 }, (_, i) => { const a = a0 + i * 0.56, l = q * (1.05 - i / 15 * 0.75); return add(add(add(at, u, Math.cos(a) * l), v, Math.sin(a) * l), r.n, i / 15 * 0.006); }), w: K ? 0.0062 : 0.0042, h: 0.0040, root: 0.8, tip: 0.5, segs: 14, sway: 0.25, flat: 1, tone: mix(0.8, 1, k) };
      });
    },
    pixie() {
      sides({ len: 0.036, n: 58, back: 0.25 });
      spread(112, top(24, 38), (r) => {
        const front = isFront(r);
        r.layer = 0.001 + 0.003 * rand();
        const end = front ? U + mix(0.322, 0.302, L) - r.p[0] * 0.22 : 0.26;
        return { len: mix(0.065, 0.10, L), until: (p) => p[1] < end + 0.005 * r2(), flow: (p, n, s) => add(fall(parted(0.026), 0.07)(p, n, s, r), front ? [-0.55, 0, 0.25] : [0, 0, 0]), rise: 0.4, lift: [0.002, 0.007 + 0.010 * V], over: 0.03, cling: 0.3, w: 0.0122, h: 0.0046, root: 0.85, sway: 0.4, wave };
      });
    },
    bob() {
      const end = mix(0.232, 0.188, L);
      hang({ end, n: 96, ragged: 0.006, lock: { tip: 0.5, wave, sway: 0.7, w: 0.0125, lift: [0.002, 0.007 + 0.014 * V] }, each: (r) => ({ phase: r.az * 0.05 }) });
      bangs({ end: 0.3065, tip: 0.35, ragged: 0.6 });
    },
    lob() {
      hang({ part: 0.026, end: mix(0.232, 0.188, L), n: 100, ragged: 0.006, lock: { tip: 0.5, wave, sway: 0.7, w: 0.0125, lift: [0.002, 0.007 + 0.014 * V] }, each: (r) => ({ phase: r.az * 0.05 }) });
    },
    long() {
      hang({ part: 0.004, end: mix(0.17, 0.045, L), n: 100, ragged: 0.03, lock: { w: 0.0118, wave: wave && [wave[0] * 0.5, wave[1] * 0.7] }, each: (r) => ({ phase: r.az * 0.05 }) });
    },
    wavy() {
      const A = mix(0.0045, 0.0095, C);
      hang({ part: 0.026, end: mix(0.17, 0.05, L), n: 92, ragged: 0.03, lock: { w: 0.0135, h: 0.0062, wave: [A, 14], lift: [0.003, 0.010 + 0.015 * V], segs: K ? 26 : 20 }, each: (r) => ({ phase: r.az * 0.045 + rand() * 0.8 }) });
    },
    ringlets() {
      hang({ part: 0.014, end: mix(0.19, 0.07, L), n: 98, ragged: 0.035, lock: { w: 0.0075, h: 0.0062, root: 0.8, tip: 0.6, coil: mix(0.006, 0.0105, C), coilRate: 26, lift: [0.004, 0.012 + 0.022 * V], segs: K ? 30 : 30 } });
      if (V > 0.35) spread(40, top(40, 60), (r) => ({ len: 0.05, flow: (p, n, s) => add(whorl(p), n, 1 - s * 16), rise: 0.8, lift: [0.006, 0.016 + 0.014 * V], w: 0.0062, h: 0.005, coil: 0.007, coilRate: 30, segs: 14, sway: 0.5, tip: 0.6 }));
    },
    ponytail() {
      const at = [0, 0.372, -0.098];
      pulled(() => at);
      tail(at, unit([0, 0.35, -1]), { len: mix(0.16, 0.34, L), n: 18, r: 0.026 + 0.018 * V, w: 0.0115, wave: wave || [0.002, 6] });
      frame({ end: 0.232, n: 1, w: 0.0065 });
    },
    bun() {
      const at = [0, 0.408 + 0.012 * V, -0.052];
      pulled(() => [0, 0.392, -0.046]);
      ball(at, mix(0.026, 0.040, V));
      ties.push({ at: [0, 0.394, -0.048], dir: unit([0, 1, -0.35]), r: 0.02 });
      frame({ end: 0.236, n: 1, w: 0.006, wave });
    },
    twintails() {
      const at = (s) => [s * 0.088, 0.352, -0.038];
      pulled((r) => at(r.p[0] < 0 ? -1 : 1), { where: (az, el) => (Math.abs(az) < 50 && el < 62 ? 0 : 1) });
      bangs({ end: 0.301, half: 54, n: 11 });
      for (const s of [-1, 1]) tail(at(s), unit([s, 0.42, -0.12]), { len: mix(0.17, 0.36, L), n: 15, r: 0.024 + 0.018 * V, w: 0.0115, wave: wave || [0.002, 6], droop: 0.35 });
      frame({ end: 0.225, n: 1 });
    },
    braids() {
      const at = (s) => [s * 0.066, 0.238, -0.052];
      pulled((r) => at(r.p[0] < 0 ? -1 : 1));
      for (const s of [-1, 1]) braid(plumb(at(s), [s * 0.7, -0.6, 0.55], mix(0.11, 0.02, L)));
      frame({ end: 0.25, n: 1, w: 0.006 });
    },
    mohawk() {
      cap = 0.5;
      const size = mix(0.040, 0.066, L);
      // Along the middle, from the forehead over the top to the nape.
      const total = many(66);
      for (let i = 0; i < total; i++) {
        const k = (i + 0.5) / total, a = mix(44, 200, k), over = a > 90, r = rootAt((over ? 180 : 0) + r2() * 6 / Math.max(0.25, Math.abs(Math.cos(a * DEG))), over ? 180 - a : a);
        const tall = Math.sin(Math.min(1, k * 1.5 + 0.22) * Math.PI / 2) * mix(1, 0.62, smooth(0.45, 1, k));
        r.p[0] = Math.max(-0.014, Math.min(0.014, r.p[0]));
        lock(r, { len: size * tall * mix(0.88, 1.12, rand()), free: true, flow: (p, n, s) => add(n, [-p[0] * 12, 0.25, -0.40 - s * 9]), rise: 0.9, bend: 0.3, lift: [0.002, 0.004], w: 0.0150, h: 0.0075, root: 0.95, sway: 0.4, wave });
      }
    },
    hime() {
      hang({ part: 0, end: mix(0.13, 0.03, L), n: 100, ragged: 0.006, where: (az, el) => (Math.abs(az) < 46 && el < 50 ? 0 : 1), open: 0.074, lock: { tip: 0.8, w: 0.0122 } });
      for (const s of [-1, 1]) row(4, s * 50, s * 72, (az) => mix(38, 24, (Math.abs(az) - 50) / 22), (r) => { r.layer = 0.007; return { len: 0.4, until: (p) => p[1] < 0.222 + 0.001 * r2(), flow: (p) => [s * smooth(0.080, 0.064, Math.abs(p[0])), -1, 0.2], rise: 0.3, lift: [0.004, 0.010], w: 0.0095, h: 0.004, tip: 1 }; });
      bangs({ end: 0.3035, tip: 1, ragged: 0.12, n: 13, w: 0.0088, half: 54 });
    },
    undercut() {
      cap = 0.62;
      const px = 0.036, part = parted(px, -0.06);
      spread(118, (az, el) => smooth(36, 44, el), (r) => {
        r.layer = 0.002 + 0.004 * rand();
        const big = r.p[0] < px + 0.004;
        return { len: (big ? mix(0.10, 0.175, L) : 0.06) * mix(0.85, 1.1, rand()), flow: (p, n, s) => add(add(lerp(unit(part(p)), DOWN, smooth(0.05, 0.13, s)), n, 0.8 - s * 16), [big ? -0.40 : 0.2, -s * 5, isFront(r) ? 0.20 : -0.2]), rise: 0.5, lift: [0.003, 0.008 + 0.014 * V], over: 0.03, cling: 0.2, w: 0.0138, h: 0.0054, root: 0.9, sway: 0.7, wave };
      });
    },
    locs() {
      const end = mix(0.24, 0.07, L);
      hang({ part: 0.010, end, n: 78, ragged: 0.03, lock: { w: K ? 0.0105 : 0.0062, h: K ? 0.0105 : 0.006, root: 0.95, tip: 1, lift: [0.004, 0.010 + 0.014 * V], wave: [0.0022, 13], segs: 20 } });
    },
    halfup() {
      hang({ part: 0, end: mix(0.16, 0.05, L), n: 74, ragged: 0.025, where: (az, el) => smooth(40, 28, el), lock: { wave: wave || [0.002, 7] }, each: (r) => ({ phase: r.az * 0.05 }) });
      const at = [0, 0.388, -0.072];
      pulled(() => at, { where: top(30, 42), n: 72 });
      ball([0, 0.400, -0.080], 0.021 + 0.010 * V, { n: 14, w: 0.0065 });
      frame({ end: 0.212, n: 2, wave });
    },
  };
  if (o.grow) o.grow({ spread, edge, lock, parted, line, rootAt, solid, add, unit, lerp, cross, rand, fine: !!K, eyes: U });
  else (STYLE[o.style] || STYLE.crop)();
  // A fringe asked for, on top of whatever the style is.
  if (!o.grow && o.fringe > 0.05 && o.style !== 'none' && o.style !== 'buzz') bangs({ end: mix(0.335, 0.288, o.fringe), ragged: 1.6, tip: 0.2, arch: -0.10, n: 13 });
  if (o.shape) o.shape(locks, skull, gradient);
  // How far the hair stands off the skull in a direction: what is worn on it
  // sits there.
  const cover = (d) => {
    let most = 0;
    for (const l of locks) for (let i = 0; i < l.c.length; i++) {
      const v = sub(l.c[i], mid);
      if (dot(v, d) > 0.972 * len(v)) most = Math.max(most, skull(...l.c[i]) + l.h[i]);
    }
    return Math.min(most, 0.06);
  };
  return { locks, ties, cap, cover };
}

// How much light gets to a place in the hair (0-1), by how deep it lies: the outermost
// lock in every direction from the middle of the head, and how far under it one is.
export function lightIn(locks, mid) {
  const U = 36, V = 20, far = new Float32Array(U * V);
  const cell = (p) => { const v = sub(p, mid), l = len(v) || 1e-6; return [(Math.atan2(v[0], v[2]) / (2 * Math.PI) + 0.5) * U, (Math.asin(v[1] / l) / Math.PI + 0.5) * V, l]; };
  for (const l of locks) for (const p of l.c) {
    const [u, v, r] = cell(p), i = Math.floor(u) % U, j = Math.min(V - 1, Math.floor(v));
    far[j * U + i] = Math.max(far[j * U + i], r);
  }
  const at = (i, j) => far[Math.max(0, Math.min(V - 1, j)) * U + (i % U + U) % U];
  return (p) => {
    const [u, v, r] = cell(p), i = Math.floor(u - 0.5), j = Math.floor(v - 0.5), a = u - 0.5 - i, b = v - 0.5 - j;
    return mix(1, 0.28, smooth(0.001, 0.020, mix(mix(at(i, j), at(i + 1, j), a), mix(at(i, j + 1), at(i + 1, j + 1), a), b) - r));
  };
}

// Locks → one geometry. `ring`: how many points round a lock; 0: a curved
// ribbon, for the thin ones. `mid`: the middle of the head: darker deep in the hair. `few`: every how manieth lock is in a second,
// shorter list at the end of the index (userData: { all, few }: their lengths). Attributes, all at rest:
//   position, normal, tangent (along the lock, away from the root),
//   lock: across (-1 to 1), along (0-1), tone, random
//   free: how far it swings, how much it follows the head
//   edge: a ribbon's, less than 1 near the hairline
//   color: only if the locks have a tint
export function hairGeometry(locks, o) {
  const ring = o.ring || 0, across = ring || 3, { skull, mould = 0.5 } = o, light = o.mid ? lightIn(locks, o.mid) : null;
  let nv = 0, ni = 0;
  for (const l of locks) { const s = l.c.length; nv += s * (ring ? across + 1 : across); ni += (s - 1) * (ring ? across : across - 1) * 6; }
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), tan = new Float32Array(nv * 3), at = new Float32Array(nv * 4), free = new Float32Array(nv * 2), edge = ring ? null : new Float32Array(nv);
  let index = new Uint32Array(ni);
  const marks = [], tint = locks.some((l) => l.tint) ? new Float32Array(nv * 3).fill(1) : null;
  let v = 0, k = 0;
  // The front ones first: what they hide is then not worked out at all.
  const ahead = (l) => l.c.reduce((q, p) => q + p[2] + 2 * skull(...p), 0) / l.c.length;
  for (const l of o.few ? locks.map((q) => [ahead(q), q]).sort((a, b) => b[0] - a[0]).map((q) => q[1]) : locks) {
    const n = l.c.length, start = v;
    let N = null, run = 0;
    for (let i = 0; i < n; i++) {
      const c = l.c[i], T = unit(sub(l.c[Math.min(n - 1, i + 1)], l.c[Math.max(0, i - 1)]));
      if (i) run += len(sub(c, l.c[i - 1]));
      const D = skull(...c), g = l.flat && l.tie ? unit(sub(c, l.tie)) : D < 0.05 && c[1] > 0.2 ? gradient(skull, ...c) : unit([c[0], (c[1] - 0.25) * 0.2, c[2] + 0.012]);
      const want = add(g, T, -dot(g, T)), wl = len(want);
      if (!N) N = wl > 0.15 ? unit(want) : unit(cross(T, [1, 0.1, 0]));
      else { let t = add(N, T, -dot(N, T)); t = unit(t); N = wl > 0.15 ? unit(lerp(t, unit(want), 0.45)) : t; }
      const B = cross(T, N);
      // The round head under the hair shows through its light: a lock is shaded
      // partly as the ball it lies on.
      const loose = l.tie ? Math.max(0.02, len(sub(c, l.tie))) : Math.max(0, D - 0.008) * 1.6 + Math.max(0, run - 0.05) * 0.35;
      const swing = Math.min(1, l.sway * loose / 0.13), follow = 1 - 0.55 * smooth(0.235, 0.09, c[1]);
      const lit = light ? light(c) : 1;
      for (let j = 0; j < (ring ? across + 1 : across); j++) {
        let x, y, nx, ny;
        if (ring) { const a = j / across * 2 * Math.PI; x = Math.cos(a); y = Math.sin(a); nx = x / (l.w[i] + 1e-5); ny = y / (l.h[i] + 1e-5); if (y < 0) y *= 0.55; const q = Math.hypot(nx, ny) || 1; nx /= q; ny /= q; }
        else { x = j / (across - 1) * 2 - 1; y = (1 - x * x); nx = x * 0.45; ny = 1; const q = Math.hypot(nx, ny); nx /= q; ny /= q; }
        const p = add(add(c, B, x * l.w[i]), N, y * l.h[i]);
        const m = unit(lerp([B[0] * nx + N[0] * ny, B[1] * nx + N[1] * ny, B[2] * nx + N[2] * ny], g, ring && ny < 0 ? mould * 0.3 : mould));
        for (let q = 0; q < 3; q++) { pos[v * 3 + q] = p[q]; nor[v * 3 + q] = m[q]; tan[v * 3 + q] = T[q]; }
        if (l.tint) tint.set(l.tint[i], v * 3);
        at[v * 4] = ring ? x : x; at[v * 4 + 1] = i / (n - 1); at[v * 4 + 2] = l.tone * lit; at[v * 4 + 3] = l.rand; if (edge) edge[v] = l.edge === undefined ? 1 : l.edge;
        free[v * 2] = swing; free[v * 2 + 1] = l.tie ? 1 - 0.4 * smooth(0.22, 0.08, c[1]) : follow;
        v++;
      }
    }
    marks.push(k);
    const row = ring ? across + 1 : across, cols = ring ? across : across - 1;
    for (let i = 0; i < n - 1; i++) for (let j = 0; j < cols; j++) {
      const a = start + i * row + j, b = a + 1, c = a + row, d = c + 1;
      if (ring) { index[k++] = a; index[k++] = c; index[k++] = b; index[k++] = b; index[k++] = c; index[k++] = d; }
      else { index[k++] = a; index[k++] = b; index[k++] = c; index[k++] = b; index[k++] = d; index[k++] = c; }
    }
  }
  const geo = new THREE.BufferGeometry();
  if (o.few) {
    // A share of the locks again, after the others: enough for a shadow.
    const share = [];
    for (let i = 0; i < marks.length; i += o.few) for (let j = marks[i]; j < (i + 1 < marks.length ? marks[i + 1] : ni); j++) share.push(index[j]);
    const all = new Uint32Array(ni + share.length);
    all.set(index); all.set(share, ni);
    index = all;
    geo.userData = { all: ni, few: share.length };
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  geo.setAttribute('aTangent', new THREE.BufferAttribute(tan, 3));
  geo.setAttribute('aLock', new THREE.BufferAttribute(at, 4));
  geo.setAttribute('aFree', new THREE.BufferAttribute(free, 2));
  if (edge) geo.setAttribute('aEdge', new THREE.BufferAttribute(edge, 1));
  if (tint) geo.setAttribute('color', new THREE.BufferAttribute(tint, 3));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  return geo;
}

// How hair swings: a weight on a spring, pulled the other way by every move of
// the head. push(q, t): the head's turn and place (metres) now → the pull, in
// the head's own space, metres at the tips.
export function createSwing() {
  const at = new THREE.Vector3(), v = new THREE.Vector3(), prev = new THREE.Vector3(), now = new THREE.Vector3(), q = new THREE.Quaternion(), out = new THREE.Vector3(), a = new THREE.Vector3();
  let last = 0;
  return {
    push(quat, x, y, z, time) {
      // A point in front of the face and one of the neck, together: it feels
      // turns, nods and steps.
      q.set(quat[0], quat[1], quat[2], quat[3]);
      now.set(0, 0.10, 0.13).applyQuaternion(q);
      now.x += x; now.y += y; now.z += z;
      const dt = Math.min(0.05, Math.max(0, time - last));
      if (!last || time === last || time - last > 0.5) { prev.copy(now); at.copy(now); v.set(0, 0, 0); last = time; return out.set(0, 0, 0); }
      last = time;
      for (let i = 0; i < 2 && dt > 0; i++) {
        const h = dt / 2;
        a.copy(now).sub(at).multiplyScalar(95).addScaledVector(v, -7.5);
        v.addScaledVector(a, h); at.addScaledVector(v, h);
      }
      out.copy(at).sub(now);
      const l = out.length();
      if (l > 0.05) out.multiplyScalar(0.05 / l);
      return out.applyQuaternion(q.invert());
    },
  };
}
