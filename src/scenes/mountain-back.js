// mountain-back.js — the part of "Mountain" that the usual picture never shows: the
// 240 degrees beside and behind the camera, for a viewer who walks round an avatar.
//
// The shingle goes on under the camera and up into a meadow; the lake ends in a cove
// on either side; spruces and larches stand on the slope, open in the middle onto a
// hay hut in a patch of sun, and summits close the valley. It is the front's own land
// carried on (mountain.js: the same noise, colours, materials and tree shapes), with
// about a tenth of its vertices, for it is seen less often.
//
// It must cost the front nothing: a mesh round the camera is always "in view" for
// Three's own test (its bounding sphere holds the camera), so everything here stands
// in four sectors, each shown only while its wedge of the circle is in the picture.

import { THREE } from './engine.js';
import * as K from './kit.js';

const TAU = Math.PI * 2;
const SECTORS = 4, FINE = 84;           // sectors, and columns in each where the land is far
const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => a + (b - a) * t;

// The summits behind: as PEAKS in mountain.js. On the sun's side the ridge whose shadow
// lies on the valley, straight behind the high group, on the other side the sunlit one.
const PEAKS = [
  { th: 1.52, D: 2500, H: 800, R: 480, Hp: 300, w: 0.55, ax: 1.5, rot: 0.4 },
  { th: 1.9, D: 2700, H: 860, R: 460, Hp: 330, w: 0.6, ax: 1.5, rot: -0.3 },
  { th: 2.3, D: 2900, H: 1000, R: 400, Hp: 360, w: 0.65, ax: 1.3, rot: 0.5 },
  { th: 2.68, D: 3100, H: 1180, R: 340, Hp: 420, w: 0.75, ax: 1.1, rot: 0.2 },
  { th: 2.96, D: 3300, H: 1420, R: 380, Hp: 440, w: 0.72, ax: 1.1, rot: 0, snow: true },
  { th: 3.12, D: 3150, H: 1220, R: 230, Hp: 420, w: 0.85, ax: 1.0, rot: 0 },
  { th: 3.42, D: 3000, H: 1130, R: 300, Hp: 400, w: 0.75, ax: 1.2, rot: 0.4 },
  { th: 3.8, D: 2700, H: 980, R: 440, Hp: 350, w: 0.6, ax: 1.4, rot: -0.4 },
  { th: 4.3, D: 2550, H: 960, R: 500, Hp: 330, w: 0.55, ax: 1.5, rot: 0.3 },
  { th: 4.78, D: 2450, H: 860, R: 480, Hp: 320, w: 0.55, ax: 1.5, rot: -0.2 }
];
// Where the two coves end: azimuth and distance, right and left.
const COVE = { 1: { th: 1.72, r: 8.8 }, [-1]: { th: 1.5, r: 8.2 } };
// The opening in the woods, and the hut in it (azimuths run on past PI here).
const OPEN = { th: 3.3, half: 0.3 }, HUT = { th: 3.36, r: 74 };

// --- what a camera sees --------------------------------------------------------------------
// A test for a camera: is any of a convex body (its corners) in the picture? The four
// sides of the frustum, and the plane through the eye: the mirror's near and far planes
// are bent to the water, and nothing here is nearer or further than they allow.
export function inView(cam) {
  const planes = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)).planes.slice(0, 4);
  const eye = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
  planes.push(new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld), eye));
  return (corners) => planes.every((p) => corners.some((c) => p.distanceToPoint(c) > 0));
}

// The corners of a wedge of the circle, azimuths a0..a1 (under half a turn), from r0 out to
// r1 and y1. Its height grows with the distance: as high at the camera's feet as at the
// summits, it would reach into every picture that looks up at all.
export function wedge(a0, a1, r1 = 8000, y1 = 1700, r0 = 0.6) {
  const out = [], bulge = 1 / Math.cos((a1 - a0) / 4), mid = (a0 + a1) / 2;
  for (const [r, y] of [[r0, -1.5], [r0, 3], [15, 32], [r1, -1.5], [r1, y1]]) {
    if (r > r1) continue;
    for (const [a, f] of [[a0, 1], [(a0 + mid) / 2, bulge], [mid, bulge], [(mid + a1) / 2, bulge], [a1, 1]]) {
      out.push(new THREE.Vector3(r * f * Math.sin(a), Math.min(y, y1), -r * f * Math.cos(a)));
    }
  }
  return out;
}

// Where each piece of the circle is, before any of it is built: the sectors, and the
// two ends of the lake.
export function around(TH) {
  const width = (TAU - 2 * TH) / SECTORS;
  return {
    sectors: Array.from({ length: SECTORS }, (_, q) => wedge(TH + q * width, TH + (q + 1) * width)),
    coves: covesAt(TH).map(([a, b]) => wedge(a, b, 17, 0, 2.4))
  };
}
const covesAt = (TH) => [[TH, COVE[1].th + 0.03], [-COVE[-1].th - 0.03, -TH]];

// A generator: it can be built a few milliseconds at a time while a viewer starts to
// walk, and returns the land when it is done.
export function* landBehind(k, W, M) {
  const { TH } = M, FROM = TH + 0.012, TO = TAU - TH - 0.012;
  const peaks = W.place(PEAKS), all = W.peaks.concat(peaks);
  // (its own random numbers: the front keeps the ones it had)
  const rng = k.rng(M.SEED + 317);
  const info = { zone: 0, s: 0, hl: 0, hm: 0, peak: -1, g: 1, t: 9, beach: 0 };

  // --- the lake's two ends ---
  // From the edge of the front's land each shore bends toward the other, and they meet
  // round the end of the cove.
  const cove = (th) => {
    const side = th < 0 ? -1 : 1, a = Math.abs(th), c = COVE[side], u = (a - TH) / (c.th - TH);
    if (u >= 1) return null;
    const b = W.beachR(side * TH), s = W.shoreR(side * TH);
    const mid = mix((b + s) / 2, c.r, u), half = (s - b) / 2 * Math.sqrt(1 - u) * (1 - 0.25 * u);
    const wob = 0.7 * (W.N.fbm(a * 9 + side, 5.2, 2) - 0.5) * sstep(0, 0.3, u);
    return [mid - half + wob, mid + half + wob * 0.6];
  };
  // The whole outline that anything back here is near to, as segments.
  const shores = [];
  {
    const line = (pts) => { for (let i = 1; i < pts.length; i++) shores.push([...pts[i - 1], ...pts[i]]); };
    const at = (r, th) => [r * Math.sin(th), -r * Math.cos(th)];
    const n = 40, beach = [], bank = { 1: [], [-1]: [] };
    for (let i = 0; i <= n; i++) { const th = TH * (2 * i / n - 1); beach.push(at(W.beachR(th), th)); }
    line(beach);
    for (const side of [1, -1]) {
      for (let i = 0; i <= 12; i++) { const th = side * mix(0.45, TH, i / 12); bank[side].push(at(W.shoreR(th), th)); }
      const near = [], far = [];
      for (let i = 0; i <= 28; i++) {
        const u = 1 - Math.pow(1 - i / 28, 2), th = side * mix(TH, COVE[side].th - 1e-4, u), c = cove(th);
        near.push(at(c[0], th)); far.push(at(c[1], th));
      }
      line(bank[side]); line(far); line(near.concat([far[far.length - 1]]));
    }
  }
  const toShore = (x, z) => {
    let best = 1e12;
    for (const [ax, az, bx, bz] of shores) {
      const dx = bx - ax, dz = bz - az, t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz + 1e-9)));
      const ex = x - ax - dx * t, ez = z - az - dz * t, d = ex * ex + ez * ez;
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  };

  // --- the height ---
  // How far round from the middle of the opening (0..PI).
  const offOpen = (th) => { const d = Math.abs(((th < 0 ? th + TAU : th) - OPEN.th)); return Math.min(d, TAU - d); };
  function own(x, z, r, th) {
    const s = r < 100 ? toShore(x, z) : r < 150 ? mix(toShore(x, z), r - 9, (r - 100) / 50) : r - 9, a = Math.abs(th), c = a > TH ? cove(th) : null;
    info.s = s; info.hl = 0; info.hm = 0; info.peak = -1; info.beach = 0;
    if (c && r > c[0] && r < c[1]) {
      info.zone = 1;
      return -(0.085 * s + 0.12 * (1 - Math.exp(-s / 0.6))) + 0.08 * (W.N3.fbm(x * 0.4, z * 0.4, 2) - 0.5) * sstep(0, 2, s);
    }
    info.zone = 2;
    // shingle round the camera's place, then the bank the front's shores have
    const grass = sstep(5.2, 6.6, r + 5 * (W.N2.fbm(x * 0.55, z * 0.55, 3) - 0.5));
    const flat = 0.07 * s + 0.12 * (1 - Math.exp(-s / 0.6)) + 0.05 * (W.N3.fbm(x * 0.9, z * 0.9, 2) - 0.5) * sstep(0, 1.5, s);
    const bank = 1.6 * (1 - Math.exp(-s / 7)) + 0.1 * (1 - Math.exp(-s / 0.8)) + 0.045 * s;
    info.beach = 1 - grass;
    // the slope, gentler in the opening: the summits show over it, and it steepens as
    // it goes, so that the meadow in the sun turns its face to the camera
    const up = Math.max(0, r - 7), climb = mix(0.06 * up + 0.0011 * up * Math.min(up, 110), up * up / (up + 14) * 0.2, sstep(0.2, 0.75, offOpen(th)));
    const hill = sstep(TH + 0.05, TH + 0.6, a) * 70 * (1 - Math.exp(-climb / 70));
    const knolls = 1.5 * (W.N2.fbm(x / 15 + 5, z / 15 + 2, 2) - 0.5) * sstep(9, 26, r);
    const roll = (W.N.fbm(x / 260, z / 260, 3) - 0.45) * 22 * sstep(10, 150, s) +
                 (W.N2.fbm(x / 900, z / 900, 3) - 0.4) * 110 * sstep(300, 1500, s);
    const hl = mix(flat, bank, sstep(4, 12, r)) + hill + knolls + roll;
    let hm = 0;
    if (r > 130) {
      hm = W.range(x, z, r, th, peaks, sstep(TH, TH + 0.35, a)) * sstep(130, 660, r);
      if (hm > hl) { info.peak = W.info.peak; info.g = W.info.g; info.t = W.info.t; }
    }
    info.hl = hl; info.hm = hm;
    return Math.max(hl, hm);
  }
  // Next to the front's edges, the front's own land, giving way to this one.
  function H(x, z) {
    const r = Math.hypot(x, z), th = Math.atan2(x, -z), w = sstep(TH, TH + 0.3, Math.abs(th));
    let h = own(x, z, r, th), edge = w < 1 ? W.H(x, z) : 0;
    // The front's shingle falls away toward its edges: round the camera's feet it stops
    // falling there and is let up again slowly, or a groove ran out along both.
    const a = Math.abs(th), side = Math.sign(th) * TH, b = W.beachR(side), feet = sstep(b * 1.05, b * 0.85, r);
    if (feet > 0) {
      const level = W.H(r * Math.sin(side), -r * Math.cos(side));
      h = mix(h, level, feet * (1 - sstep(TH, TH + 1.2, a)));
      edge = mix(edge, level, feet);
    }
    return w < 1 ? mix(edge, h, w) : h;
  }

  // --- the ground: rings of the front's, one in two to four of them, and fewer
  // columns near the camera ---
  const { rings, NJ } = M.front.userData, fa = M.front.attributes;
  const pick = [];
  for (let i = 0; i < rings.length; i += rings[i] < 30 ? 2 : rings[i] < 1000 ? 3 : 4) pick.push(i);
  if (pick[pick.length - 1] !== rings.length - 1) pick.push(rings.length - 1);
  const cols = SECTORS * FINE;
  const strideAt = (r) => r < 12 ? 6 : r < 60 ? 4 : r < 300 ? 2 : 1;
  const pos = [], extra = [], ring = [];           // extra: what H() said, per vertex
  const add = (x, y, z) => { pos.push(x, y, z); extra.push(Object.assign({}, info)); return pos.length / 3 - 1; };
  for (const i of pick) {
    const r = rings[i], m = strideAt(r), row = [];
    for (let j = 0; j <= cols; j += m) {
      const th = FROM + (TO - FROM) * j / cols, x = r * Math.sin(th), z = -r * Math.cos(th);
      row.push({ v: add(x, H(x, z), z), u: j });
    }
    ring.push(row);
    yield;
  }
  const own0 = pos.length / 3;
  // the front's edges, vertex for vertex, and its first ring for the ground underfoot
  const taken = [];
  const front = (o) => {
    info.zone = -1;
    taken.push(o);
    return add(fa.position.getX(o), fa.position.getY(o), fa.position.getZ(o));
  };
  const right = rings.map((_, i) => ({ v: front(i * NJ + NJ - 1), u: i }));
  const left = rings.map((_, i) => ({ v: front(i * NJ), u: i }));
  const inner = [];
  for (let j = 0; j < NJ; j += 6) inner.push(front(Math.min(j, NJ - 1)));
  own(0, 0.01, 0.01, Math.PI);
  const centre = add(0, own(0, 0.01, 0.01, Math.PI), 0);

  // Triangles between two rows of vertices that need not have the same number.
  const zip = (out, A, B) => {
    let a = 0, b = 0;
    while (a < A.length - 1 || b < B.length - 1) {
      const first = b === B.length - 1 || (a < A.length - 1 && A[a + 1].u <= B[b + 1].u);
      out.push(A[a].v, first ? A[a + 1].v : B[b + 1].v, B[b].v);
      if (first) a++; else b++;
    }
  };
  const parts = Array.from({ length: SECTORS }, () => []), disc = [];
  for (let i = 0; i < ring.length - 1; i++) {
    for (let q = 0; q < SECTORS; q++) {
      const inside = (row) => row.filter((p) => p.u >= q * FINE && p.u <= (q + 1) * FINE);
      zip(parts[q], inside(ring[i]), inside(ring[i + 1]));
    }
  }
  const along = (side) => ring.map((row, i) => ({ v: row[side ? row.length - 1 : 0].v, u: pick[i] }));
  // (a column is walked outward: the pair the other way round, to face up)
  zip(parts[0], along(0), right);
  zip(parts[SECTORS - 1], left, along(1));
  {
    const round = inner.concat(ring[0].map((p) => p.v));
    round.forEach((v, i) => disc.push(centre, round[(i + 1) % round.length], v));
  }

  // normals of the whole, so that sectors meet smoothly; the front's where they touch it,
  // and across the narrow strip that joins them, which would show as a line
  const index = [].concat(...parts, disc), geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(new THREE.Uint32BufferAttribute(index, 1));
  geo.computeVertexNormals();
  const n = pos.length / 3, nor = geo.attributes.normal, col = new Float32Array(n * 3), mat = new Float32Array(n * 3), sun = new Float32Array(n);
  // how hollow each place is: the change of slope over it, along its ring and across
  const lap = new Float32Array(n);
  const bend = (a, o, b) => {
    const d = Math.hypot(pos[b * 3] - pos[a * 3], pos[b * 3 + 2] - pos[a * 3 + 2]) / 2;
    return (pos[a * 3 + 1] + pos[b * 3 + 1] - 2 * pos[o * 3 + 1]) / Math.max(d, 1e-3);
  };
  ring.forEach((row, i) => row.forEach((p, j) => {
    const near = (other) => other[Math.round(p.u / cols * (other.length - 1))].v;
    if (j && j < row.length - 1) lap[p.v] += bend(row[j - 1].v, p.v, row[j + 1].v);
    if (i && i < ring.length - 1) lap[p.v] += bend(near(ring[i - 1]), p.v, near(ring[i + 1]));
  }));
  for (let o = 0; o < n; o++) {
    if (o % 1000 === 0) yield;
    const v = extra[o], x = pos[o * 3], y = pos[o * 3 + 1], z = pos[o * 3 + 2], r = Math.hypot(x, z);
    if (v.zone < 0) {
      const f = taken[o - own0];
      nor.setXYZ(o, fa.normal.getX(f), fa.normal.getY(f), fa.normal.getZ(f));
      for (let c = 0; c < 3; c++) { col[o * 3 + c] = fa.color.array[f * 3 + c]; mat[o * 3 + c] = fa.aMat.array[f * 3 + c]; }
      sun[o] = fa.aSun.getX(f);
      continue;
    }
    // hollows in shade, as in front (but none on the shingle, which has none there)
    lap[o] *= sstep(5, 12, r);
    const ao = (1 - 0.62 * sstep(0.02, 0.5, lap[o])) * (1 + 0.12 * sstep(0.05, 0.6, -lap[o]));
    const at = Object.assign({}, v, { x, y, z, r, slope: 1 - nor.getY(o), nz: W.N.fbm(x / 37 + 4, z / 37 + 1, 2) });
    // no forest floor on the meadow
    const mead = v.zone === 2 ? sstep(OPEN.half + 0.25, OPEN.half - 0.05, offOpen(Math.atan2(x, -z))) * sstep(230, 120, r) + sstep(24, 12, r) : 0;
    let g = M.groundColour(W, all, at, Math.min(1, mead));
    if (v.zone === 2 && v.beach > 0) {
      const b = M.groundColour(W, all, Object.assign(at, { zone: 0 }));
      g = { cc: g.cc.map((c, i) => mix(c, b.cc[i], v.beach)), rock: g.rock * (1 - v.beach), shingle: mix(g.shingle, 1, v.beach) };
    }
    const tone = (0.9 + 0.2 * at.nz) * (v.peak >= 0 ? 1 - 0.3 * sstep(0.3, 0.05, v.g) : 1) * ao;
    for (let c = 0; c < 3; c++) col[o * 3 + c] = g.cc[c] * tone;
    mat[o * 3] = g.rock; mat[o * 3 + 2] = g.shingle;
  }
  ring.forEach((row, i) => [[row[0].v, NJ - 1], [row[row.length - 1].v, 0]].forEach(([v, j]) => {
    const f = pick[i] * NJ + j;
    nor.setXYZ(v, fa.normal.getX(f), fa.normal.getY(f), fa.normal.getZ(f));
  }));
  // the shade one summit lays on another is not worked out here: the front's, at its
  // edges, fades away
  ring.forEach((row, i) => row.forEach((p) => {
    const th = FROM + (TO - FROM) * p.u / cols, from = Math.min(th - TH, TAU - TH - th);
    if (from < 0.3) sun[p.v] = fa.aSun.getX(pick[i] * NJ + (th < Math.PI ? NJ - 1 : 0)) * (1 - sstep(0, 0.3, from));
  }));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aMat', new THREE.BufferAttribute(mat, 3));
  geo.setAttribute('aSun', new THREE.BufferAttribute(sun, 1));

  // --- the sectors ---
  const piece = (list) => {
    const g = new THREE.BufferGeometry();
    for (const [name, attr] of Object.entries(geo.attributes)) g.setAttribute(name, attr);
    g.setIndex(new THREE.Uint32BufferAttribute(list, 1));
    const m = new THREE.Mesh(g, M.landMat);
    m.frustumCulled = false;
    return m;
  };
  const width = (TO - FROM) / SECTORS;
  const sectors = parts.map((list, q) => {
    const group = new THREE.Group();
    group.add(piece(list));
    group.visible = false;
    k.scene.add(group);
    return group;
  });
  const underfoot = piece(disc);
  underfoot.visible = false;
  k.scene.add(underfoot);
  const underfootAt = [];
  for (let i = 0; i < 8; i++) for (const y of [0.1, 0.55]) underfootAt.push(new THREE.Vector3(1.3 * Math.sin(i * TAU / 8), y, 1.3 * Math.cos(i * TAU / 8)));

  yield;

  // --- what stands on it ---
  const sectorOf = (th) => Math.min(SECTORS - 1, Math.max(0, Math.floor((th - FROM) / width)));
  const place = (th, r) => { const x = r * Math.sin(th), z = -r * Math.cos(th), y = H(x, z); return { x, y, z, land: info.zone === 2 && y > 0.2 && info.s > 1.2, s: info.s }; };
  const hutAt = place(HUT.th, HUT.r);
  const stands = new Map();
  // `half`: how far it reaches to a side, so that none leans into the front's picture.
  const clear = (th, r, half) => Math.min(Math.abs(th) - TH, TAU - TH - Math.abs(th)) * r > half + 0.02 * r;
  const put = (geometry, material, th, item) => {
    const q = sectorOf(th);
    if (!stands.has(geometry)) stands.set(geometry, { material, lists: sectors.map(() => []) });
    stands.get(geometry).lists[q].push(item);
  };
  const tint = (base, v) => new THREE.Color(base[0] * v, base[1] * v * rng.range(0.92, 1.08), base[2] * v);
  const T = M.trees;
  const tree = (th, r, h, larch) => {
    const p = place(th, r);
    if (!p.land || !clear(th, r, 0.26 * h) || Math.hypot(p.x - hutAt.x, p.z - hutAt.z) < 11) return false;
    const w = rng.range(0.85, 1.15) * h;
    const g = r < 36 ? (larch ? T.nearLarchG : T.nearSpruceG)[rng() < 0.5 ? 0 : 1] : r < 190 ? (larch ? T.midLarchG : T.midSpruceG) : larch ? T.larchG : T.spruceG;
    put(g, r < 190 ? M.boughMat : M.treeMat, th, { p: [p.x, p.y - 0.3, p.z], r: [0, rng() * TAU, 0], s: [w, h, w], c: tint(larch ? M.LAR : M.SPR, rng.range(0.8, 1.15)) });
    return true;
  };
  const grow = (count, make) => { for (let i = 0, made = 0; i < count * 12 && made < count; i++) if (make()) made++; };
  // the edge of the wood on both sides of the opening, larches at its rim
  for (const [a0, a1, count] of [[1.75, 2.72, 13], [3.9, 4.75, 12]]) {
    grow(count, () => { const th = rng.range(a0, a1); return tree(th, rng.range(27, 66), rng.range(9, 17), offOpen(th) < 0.85 && rng() < 0.45); });
  }
  // a few on the coves' far banks, small, so that the front's trees do not stop short
  for (const [a0, a1] of [[1.08, 1.6], [4.72, 5.2]]) grow(6, () => tree(rng.range(a0, a1), rng.range(24, 80), rng.range(7, 14), rng() < 0.35));
  // the wood behind them, and round the head of the meadow
  grow(150, () => {
    const th = rng.range(FROM, TO), r = Math.exp(rng.range(Math.log(55), Math.log(560)));
    if (offOpen(th) < OPEN.half * sstep(330, 130, r) + 0.06 * (W.N2.fbm(r / 30, 3.3, 2) - 0.5)) return false;
    const p = place(th, r);
    if (W.forestMask(p.x, p.z) < 0.34) return false;
    return tree(th, r, rng.range(12, 23), W.larchMask(p.x, p.z) > 0.55 || (offOpen(th) < 0.5 && rng() < 0.4));
  });
  // dwarf pine and bilberry where the shingle ends and along the banks
  grow(54, () => {
    const th = rng.range(FROM, TO), r = 7.5 + Math.pow(rng(), 1.5) * 34, p = place(th, r);
    if (!p.land || p.s < 2 || !clear(th, r, 1.6) || (offOpen(th) < 0.22 && r > 12 && rng() < 0.75)) return false;
    const h = rng.range(0.4, 1.2), w = h * rng.range(2.6, 4.2);
    const base = rng() < 0.4 ? M.linA(0xb4552c, 0.8) : rng() < 0.5 ? M.linA(0x9a8436, 0.8) : M.SPR;
    put(M.shrubG, M.boughMat, th, { p: [p.x, p.y - 0.12 * h, p.z], r: [0, rng() * TAU, 0], s: [w, h, w], c: tint(base, rng.range(0.8, 1.25)) });
    return true;
  });
  yield;
  // the far forest
  grow(900, () => {
    const th = rng.range(FROM, TO), r = Math.exp(rng.range(Math.log(420), Math.log(3400)));
    const p = place(th, r);
    if (!clear(th, r, 14) || p.y > W.treeLine(p.x, p.z) || W.forestMask(p.x, p.z) < 0.36) return false;
    if (Math.hypot(H(p.x + 4, p.z) - p.y, H(p.x, p.z + 4) - p.y) > 3) return false;
    const h = rng.range(18, 30), larch = W.larchMask(p.x, p.z) > 0.6 && rng() < 0.7;
    put(T.far, M.treeMat, th, { p: [p.x, p.y - 1, p.z], r: [0, Math.atan2(-p.x, -p.z), 0], s: [h * rng.range(0.85, 1.2), h, h], c: tint(larch ? M.LAR : M.SPR, rng.range(0.75, 1.15)) });
    return true;
  });
  stands.forEach(({ material, lists }, geometry) => lists.forEach((list, q) => {
    if (list.length) sectors[q].add(K.instances(k, geometry, material, list, { receiveShadow: false }));
  }));

  yield;
  // boulders on the shingle and in the meadow, one mesh a sector
  const stones = sectors.map(() => []);
  const ico = THREE.mergeVertices(new THREE.IcosahedronGeometry(1, 3).deleteAttribute('normal').deleteAttribute('uv'));
  grow(17, () => {
    const th = rng.range(FROM + 0.1, TO - 0.1), r = 4 + 22 * Math.pow(rng(), 1.4), p = place(th, r);
    if (info.zone === 1 ? p.y < -0.5 : p.s < 0.6) return false;
    stones[sectorOf(th)].push(M.boulder(W, rng, ico, p.x, p.y - 0.04, p.z, rng.range(0.14, 0.42) * (r < 7 ? 0.7 : 1.3)));
    return true;
  });
  stones[sectorOf(HUT.th)].push(hayHut(M, hutAt));
  stones.forEach((list, q) => { if (list.length) sectors[q].add(new THREE.Mesh(K.merge(list), M.woodMat)); });

  return {
    H, coves: covesAt(TH),
    // the hut's window under its gable, in the front's material for one lit at dusk
    window(material) {
      const m = new THREE.Mesh(turned(new THREE.PlaneGeometry(0.7, 0.7).translate(0, 3.45, 3.13), hutAt), material);
      sectors[sectorOf(HUT.th)].add(m);
      return m;
    },
    // `inPicture`: which sectors are
    show(inPicture, seen) {
      sectors.forEach((group, q) => { group.visible = inPicture[q]; });
      underfoot.visible = seen(underfootAt);
    }
  };
}

// A hay hut of dark larch boards on the meadow, its gable to the lake.
const turned = (g, at) => g.rotateY(Math.atan2(-at.x, -at.z) + 0.5).translate(at.x, at.y + 0.1, at.z);
function hayHut(M, at) {
  const { paint, boxG, linA } = M, WD = [0, 1, 0];
  const WOOD = linA(0x7d6a54, 0.5), DARK = linA(0x2c241d, 0.35), ROOF = linA(0x5d554c, 0.4), STONE = linA(0x9a948a, 0.4);
  const parts = [
    boxG(5.2, 1.6, 6.4, 0, -1.0, 0, STONE), boxG(5.0, 2.7, 6.2, 0, 0.6, 0, WOOD, WD),
    boxG(1.5, 1.9, 0.08, 0, 0.7, 3.12, DARK), boxG(0.16, 2.7, 0.16, -2.45, 0.6, 3.1, DARK), boxG(0.16, 2.7, 0.16, 2.45, 0.6, 3.1, DARK)
  ];
  for (const z of [3.1, -3.1]) {
    const g = new THREE.BufferGeometry(), s = Math.sign(z);
    g.setAttribute('position', new THREE.Float32BufferAttribute([-2.5 * s, 3.3, z, 2.5 * s, 3.3, z, 0, 4.9, z], 3));
    g.computeVertexNormals();
    parts.push(paint(g, WOOD, WD));
  }
  for (const s of [-1, 1]) {
    const slab = new THREE.BoxGeometry(3.55, 0.16, 7.6);
    slab.rotateZ(-s * Math.atan2(1.6, 2.5));
    slab.translate(s * 1.45, 4.05, 0.2);
    parts.push(paint(slab, ROOF));
  }
  return turned(K.merge(parts.map((p) => p.index ? p.toNonIndexed() : p)), at);
}
