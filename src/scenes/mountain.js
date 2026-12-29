// mountain.js — "Mountain": a Dolomites lake at first sun, late September.
//
// From a shingle shore, the eye 1.6 m above a glassy emerald lake: limestone
// spires turned gold by a sun just up, in a V — a low hazy col behind the head, the big summits at
// the sides and in the upper corners — golden larches among dark spruce, a
// weathered boathouse on stilts with its jetty and two rowboats, pale boulders
// in the clear shallows, and a band of mist lying on the far water. In a dark
// room it is the blue hour: the alpenglow fading off the summits, a warm band
// low over the key side, two windows in the boathouse and one hut high on the
// right, all of it mirrored in the lake.
//
// Authored with the key light on +x (the engine mirrors the picture for a light
// on the left). Metres, the lake's surface is y = 0, the camera looks down -z
// with its pitch at 0.03 rad (the mirror test reads the horizon there).
//
// Layers and what draws them (six programs: sky, world, world instanced,
// boughs, water, glow; no shadow map — everything here is far, its light is baked):
//   * sky — kit.sky with this file's fragment: the morning gradient, a warm
//     band over the key side at dusk, cirrus combed by the wind and lit rose,
//     and the mist band's own share of the low sky;
//   * terrain — ONE polar grid round the camera (azimuth -1.05..1.05 rad, rings
//     that grow with distance: a few cm at the shore, ~35 m on the summits), so
//     the near shingle, the shore, the far forest and the spires 3 km away are
//     all about one buffer pixel per vertex and the silhouettes read. The
//     height is shaped by hand: shore distances per azimuth (promontory left,
//     the boathouse bank right), a back ridge whose crest makes the col, and
//     towers on scree pedestals for the summits, their walls cut into
//     buttresses and gullies; vertex colours carry forest, scree, limestone,
//     snow in a few couloirs and the hollows' shade. In the shader (footprint-
//     filtered): strata, black water streaks, shingle, planks, underwater tint,
//     alpenglow, mist. Boulders, the drift log and the boathouse share it;
//   * trees — spruces and larches (instanced): boughs with alpha-cut twigs up to
//     250 m, stacked cones past that, the far forest as camera-facing
//     three-tier impostors;
//   * water — a transparent mirror over the real lake bed: planar reflection,
//     depth-tinted emerald body, cat's-paws only in the side thirds;
//   * glow — the boathouse windows and the hut's light at night.
//
// All of this is the front, the 120 degrees a call sees. The rest of the circle,
// for whoever walks round an avatar, is mountain-back.js: it meets this land at
// its two edges, and neither draws nor is drawn while the other fills the picture.

import { THREE } from './engine.js';
import * as K from './kit.js';
import { landBehind, around, wedge, inView } from './mountain-back.js';

const SEED = 0x30b7a1;
const EYE = 1.6;
const PITCH = 0.03;
const TH = 1.05;                         // azimuths the front's terrain covers: -TH..TH
const NEAR = 5.5;                        // where its near ground ends and the rest begins

// The sun just after it is up: 11 degrees high, 112 degrees round from the view
// toward the key side — across the picture from the right, a little from behind,
// so every buttress has a lit side and a shaded one. No disc in view.
const SUN_AZ = 1.95, SUN_EL = 0.2;
const SUN = new THREE.Vector3(Math.sin(SUN_AZ) * Math.cos(SUN_EL), Math.sin(SUN_EL), -Math.cos(SUN_AZ) * Math.cos(SUN_EL));
// The alpenglow at dusk comes from the same side, the sun just under the horizon.
const GLOW_DIR = new THREE.Vector3(SUN.x, 0.05, SUN.z).normalize();

// --- colours by what they show as (see island.js) ------------------------------------
function srgbLin(v) { return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
function invAces(y) {
  y = Math.min(Math.max(y, 0), 0.985);
  const a = 2.43 * y - 2.51, b = 0.59 * y - 0.03, c = 0.14 * y;
  return (-b - Math.sqrt(Math.max(b * b - 4 * a * c, 0))) / (2 * a);
}
function shows(hex, E = 1, gain = 1) {
  const f = (v) => invAces(srgbLin(v / 255)) / (0.55 * E) * gain;
  return new THREE.Color().setRGB(f((hex >> 16) & 255), f((hex >> 8) & 255), f(hex & 255));
}
const lin = (hex, s = 1) => new THREE.Color(hex).multiplyScalar(s);
const linA = (hex, s = 1) => { const c = lin(hex, s); return [c.r, c.g, c.b]; };
const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const sq = (x) => x * x;
const mixA = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

// --- the land ------------------------------------------------------------------------------
//
// Where the shore is, per azimuth (0 = straight ahead, + = key side): the
// distance to the first land beyond the lake. Left, a wooded promontory from
// the frame's edge out to its tip at x 29 %; ahead the far shore 1.5-1.7 km
// out; right, the bank the larches stand on, receding past the boathouse.
const SHORE = [
  [-1.25, 13], [-1.0, 15], [-0.85, 19], [-0.69, 25], [-0.6, 29], [-0.5, 35], [-0.42, 44], [-0.36, 58], [-0.32, 76],
  [-0.295, 160], [-0.27, 600], [-0.22, 1350], [-0.1, 1600], [0.05, 1700], [0.18, 1450], [0.24, 900], [0.29, 420],
  [0.34, 230], [0.39, 150], [0.44, 100], [0.48, 80], [0.52, 52], [0.56, 33], [0.6, 24], [0.68, 19], [0.85, 15], [1.25, 12]
];

// The summits: azimuth, distance, height above the lake, wall radius, pedestal
// height, wall exponent (lower = squarer tower), elongation, its direction,
// whether its gullies hold snow. Left: the big summit at x ~19 % and its
// shoulders; the portrait anchors either side of the col; right: the spire
// group at x 70-90 %.
const PEAKS = [
  { th: -0.86, D: 2300, H: 880, R: 520, Hp: 320, w: 0.55, ax: 1.5, rot: 0.6 },
  { th: -0.64, D: 2650, H: 860, R: 420, Hp: 320, w: 0.6, ax: 1.4, rot: -0.3 },
  { th: -0.47, D: 3300, H: 1320, R: 560, Hp: 430, w: 0.62, ax: 1.35, rot: 0.25, snow: true },
  { th: -0.37, D: 3500, H: 1150, R: 300, Hp: 420, w: 0.75, ax: 1.0, rot: 0 },
  { th: -0.29, D: 3800, H: 1420, R: 380, Hp: 460, w: 0.7, ax: 1.1, rot: 0.5 },
  { th: 0.30, D: 3700, H: 1400, R: 360, Hp: 460, w: 0.7, ax: 1.1, rot: -0.4 },
  { th: 0.36, D: 3150, H: 1180, R: 200, Hp: 420, w: 0.85, ax: 1.0, rot: 0 },
  { th: 0.405, D: 2950, H: 1330, R: 240, Hp: 430, w: 0.8, ax: 1.0, rot: 0, snow: true },
  { th: 0.455, D: 3050, H: 1240, R: 220, Hp: 430, w: 0.85, ax: 1.0, rot: 0 },
  { th: 0.51, D: 2850, H: 1120, R: 250, Hp: 400, w: 0.8, ax: 1.1, rot: 0.3 },
  { th: 0.58, D: 2700, H: 960, R: 330, Hp: 360, w: 0.65, ax: 1.3, rot: 0.4 },
  { th: 0.77, D: 2400, H: 880, R: 520, Hp: 320, w: 0.55, ax: 1.5, rot: -0.5 }
];

function makeWorld() {
  const N = K.noise2(SEED), N2 = K.noise2(SEED + 101), N3 = K.noise2(SEED + 202);
  const tab = (T, th) => {
    if (th <= T[0][0]) return T[0][1];
    for (let i = 1; i < T.length; i++) {
      if (th <= T[i][0]) {
        const u = (th - T[i - 1][0]) / (T[i][0] - T[i - 1][0]);
        return Math.exp(Math.log(T[i - 1][1]) * (1 - u) + Math.log(T[i][1]) * u);
      }
    }
    return T[T.length - 1][1];
  };
  const shoreR = (th) => tab(SHORE, th) * (1 + 0.1 * (N.fbm(th * 11 + 3.3, 1.7, 3) - 0.5));
  const beachR = (th) => 5.4 - 2.2 * th * th + 0.7 * (N.fbm(th * 16 + 9.1, 7.1, 2) - 0.5);
  const place = (list) => list.map((p, i) => {
    const x = p.D * Math.sin(p.th), z = -p.D * Math.cos(p.th);
    const reach = p.R * 1.18 * 5 * Math.max(1, p.ax);
    return Object.assign({}, p, { x, z, c: Math.cos(p.rot), s: Math.sin(p.rot), reach2: reach * reach,
      ox: 3.7 * i + 1.3, oy: 5.1 * i + 2.9, gk: 3.4 });
  });
  const peaks = place(PEAKS);
  // What H() found last (for the colours): zone (0 the camera's shingle, 1
  // the lake bed, 2 land), distance from the shore, the land and the range's
  // own heights, and the summit it is on with how deep in a gully it is.
  const info = { zone: 0, s: 0, hl: 0, hm: 0, peak: -1, g: 1, t: 9 };

  // (past the sides the noise runs back the way it came: no seam straight behind)
  function backRidge(x, z, r, th) {
    const a = Math.abs(th), fold = a > Math.PI / 2 ? Math.sign(th) * Math.PI - th : th;
    const D = 5300 - 500 * sstep(0.05, 0.5, a) + 300 * (N.fbm(fold * 6 + 11, 2.2, 3) - 0.5);
    const C = (1235 + 1400 * Math.min(th * th, 0.1)) * (0.9 + 0.2 * N2.ridged(x / 600 + 7, z / 600 + 3, 4));
    const sd = r - D;
    return C * (sd < 0 ? Math.exp(-sq(sd / 1500)) : Math.exp(-sq(sd / 3000)));
  }

  // `more`: summits only the land behind the camera has, `grown` (0..1) of their height.
  function range(x, z, r, th, more = null, grown = 0) {
    let h = backRidge(x, z, r, th);
    info.peak = -1; info.g = 1; info.t = 9;
    for (let i = 0, n = peaks.length + (more ? more.length : 0); i < n; i++) {
      const p = i < peaks.length ? peaks[i] : more[i - peaks.length];
      const dx = x - p.x, dz = z - p.z;
      if (dx * dx + dz * dz > p.reach2) continue;
      const u = (dx * p.c - dz * p.s) / p.ax, v = dx * p.s + dz * p.c;
      const d = Math.sqrt(u * u + v * v) + 1e-6;
      // buttresses (1) and gullies (0) round the tower
      const g = N3.ridged(u / d * p.gk + p.ox, v / d * p.gk + p.oy, 3);
      const rw = p.R * (0.68 + 0.5 * g);
      const t = d / rw;
      let ph = t < 1 ? p.Hp + (p.H - p.Hp) * Math.pow(1 - t, p.w) : p.Hp * sq(Math.max(0, 1 - (t - 1) / 4));
      if (i >= peaks.length) ph *= grown;
      if (ph > h) { h = ph; info.peak = i; info.g = g; info.t = t; }
    }
    // ledges: the walls stepped into bands, as limestone beds weather
    const P = 105, f = h / P, fl = Math.floor(f);
    h += (P * (fl + sstep(0.2, 0.8, f - fl)) - h) * 0.5 * sstep(380, 620, h);
    // the crests' teeth
    h += sstep(300, 1100, h) * 85 * (N2.ridged(x / 160 + 5, z / 160 + 9, 4) - 0.45);
    return h;
  }

  // A shore that runs away from the camera is reached sideways, not along the
  // ray: how far, at this radius, to the nearest azimuth where the lake (or
  // the land) is. Searched up to ~60 m each way.
  const isLake = (r, th) => r > beachR(th) && r < shoreR(th);
  function lateral(r, th, lake) {
    const step = Math.min(0.1, 7.5 / r);
    for (let j = 1; j <= 8; j++) {
      const d = j * step;
      const m = isLake(r, th - d) === lake ? -1 : isLake(r, th + d) === lake ? 1 : 0;
      if (m) {
        // refined, so the distance (and the bank on it) is continuous
        let lo = d - step, hi = d;
        for (let q = 0; q < 5; q++) { const mid = 0.5 * (lo + hi); if (isLake(r, th + m * mid) === lake) hi = mid; else lo = mid; }
        return r * 0.5 * (lo + hi);
      }
    }
    return 1e9;
  }

  function H(x, z) {
    const r = Math.hypot(x, z), th = Math.atan2(x, -z);
    const rb = beachR(th), rs = shoreR(th);
    info.hm = 0; info.peak = -1;
    if (r <= rb) {
      const s = rb - r;
      info.zone = 0; info.s = s; info.hl = 0;
      return 0.07 * s + 0.12 * (1 - Math.exp(-s / 0.6)) + 0.05 * (N3.fbm(x * 0.9, z * 0.9, 2) - 0.5) * sstep(0, 1.5, s);
    }
    if (r < rs) {
      const u = Math.min(r - rb, rs - r, lateral(r, th, false));
      info.zone = 1; info.s = u; info.hl = 0;
      const shelf = 0.085 * u + 0.12 * (1 - Math.exp(-u / 0.6));
      const drop = Math.min(26, Math.max(0, u - 7) * 0.65);
      return -(shelf + drop) + 0.08 * (N3.fbm(x * 0.4, z * 0.4, 2) - 0.5) * sstep(0, 2, u);
    }
    const s = Math.min(r - rs, lateral(r, th, true));
    info.zone = 2; info.s = s;
    const bank = 1.6 * (1 - Math.exp(-s / 7)) + 0.1 * (1 - Math.exp(-s / 0.8)) + 0.045 * s;
    const roll = (N.fbm(x / 260, z / 260, 3) - 0.45) * 22 * sstep(10, 150, s) +
                 (N2.fbm(x / 900, z / 900, 3) - 0.4) * 110 * sstep(300, 1500, s);
    const hl = bank + roll;
    const mt = range(x, z, r, th) * sstep(rs + 120, rs + 650, r);
    info.hl = hl; info.hm = mt;
    if (mt <= hl) info.peak = -1;
    return Math.max(hl, mt);
  }

  // Forest where it grows: below the tree line, not on walls, with clearings.
  const treeLine = (x, z) => 320 + 160 * (N.fbm(x / 500 + 2, z / 500 + 8, 2) - 0.5);
  const forestMask = (x, z) => N2.fbm(x / 140 + 3.1, z / 140 + 1.7, 3);
  const larchMask = (x, z) => N3.fbm(x / 90 + 11, z / 90 + 4, 2);
  return { H, info, range, place, shoreR, beachR, peaks, N, N2, N3, treeLine, forestMask, larchMask };
}

// --- the terrain grid ------------------------------------------------------------------------
function ringRadii() {
  const step = (r) => r < 30 ? 0.05
    : r < 1000 ? 0.05 - 0.025 * Math.log(r / 30) / Math.log(1000 / 30)
      : r < 2200 ? 0.025 - 0.014 * Math.log(r / 1000) / Math.log(2.2)
        : r < 4300 ? 0.011 : 0.011 + 0.009 * Math.min(1, Math.log(r / 4300) / Math.log(8000 / 4300));
  const out = [1.2];
  let r = 1.2;
  while (r < 8000) { r = Math.min(8000, r * (1 + step(r))); out.push(r); }
  return out;
}

const GROUND = {
  shingle: linA(0x9d978c, 0.75), bed: linA(0x8f8b7c, 0.7), silt: linA(0x4f584c, 0.6),
  lime: linA(0xdccbb0, 0.44), limeWarm: linA(0xe8c48e, 0.44), limeGrey: linA(0x9c9e9c, 0.32),
  scree: linA(0xa8a399, 0.4), snow: linA(0xf2f4f6, 0.8),
  forest: linA(0x23402f, 0.5), larch: linA(0xb98a34, 0.45), meadow: linA(0x6a6a38, 0.62), bank: linA(0x6e675a, 0.5)
};

// What the ground is made of at a point of the land: its colour, how much rock
// and how much shingle. `v` is where it is, how steep, and what H() said of it;
// `open` (0..1) keeps the forest's floor off a clearing.
function groundColour(W, peaks, v, open = 0) {
  const C = GROUND, { x, y, z, r, slope, nz } = v;
  let cc, rock = 0, shingle;
  if (v.zone === 0) {
    cc = C.shingle; shingle = 1;
  } else if (v.zone === 1) {
    cc = mixA(C.bed, C.silt, sstep(2, 10, v.s));
    shingle = sstep(9, 3, v.s) * sstep(40, 15, r);
  } else {
    const s = v.s, tl = W.treeLine(x, z);
    // the range's rock only above the forested foothills
    const onRange = (v.peak >= 0 || v.hm > v.hl) && y > 170 + 120 * nz;
    const wall = sstep(0.38, 0.62, slope);
    const fm = W.forestMask(x, z);
    const forest = sstep(tl + 10, tl - 40, y) * sstep(0.5, 0.32, slope) * sstep(2.5, 8, s) * sstep(0.28, 0.42, fm) * (1 - open);
    const lk = sstep(0.55, 0.7, W.larchMask(x, z));
    const lime = mixA(mixA(C.lime, C.limeWarm, sstep(0.45, 0.7, nz)), C.limeGrey, sstep(0.55, 0.3, nz) * 0.6);
    let ground = mixA(C.meadow, C.bank, sstep(2.5, 0.8, s));
    // gullies grey and darker, buttresses warm
    const gully = v.peak >= 0 ? sstep(0.35, 0.08, v.g) * sstep(1.05, 0.9, v.t) : 0;
    if (onRange) ground = mixA(mixA(C.scree, lime, wall), C.limeGrey, gully * 0.7);
    else ground = mixA(ground, mixA(C.forest, C.bank, 0.4), sstep(0.3, 0.55, slope));
    cc = mixA(ground, mixA(C.forest, C.larch, lk * 0.55), forest);
    rock = onRange ? 0.35 + 0.65 * wall : 0.4 * wall;
    shingle = sstep(3, 0.5, s) * sstep(80, 25, r);
    // snow only in a few couloirs: the deepest gullies of two summits, on the wall
    if (v.peak >= 0 && peaks[v.peak].snow && v.g < 0.12 && v.t > 0.25 && v.t < 0.9 && y > 600) {
      const k2 = sstep(0.12, 0.05, v.g) * sstep(600, 700, y);
      cc = mixA(cc, C.snow, k2); rock *= 1 - k2;
    }
  }
  return { cc, rock, shingle };
}

function terrainGeo(W) {
  // Columns stand closer together where the picture is than at the far sides,
  // which only a turned phone sees: u in -1..1 -> azimuth TH (0.7 u + 0.3 u^3).
  const rings = ringRadii(), nth = 460, NJ = nth + 1, NI = rings.length;
  const thAt = (j) => { const u = 2 * j / nth - 1; return TH * (0.7 * u + 0.3 * u * u * u); };
  const colAt = (th) => { const v = th / TH; let u = v; for (let q = 0; q < 5; q++) u -= (0.7 * u + 0.3 * u * u * u - v) / (0.7 + 0.9 * u * u); return (u + 1) * 0.5 * nth; };
  const n = NI * NJ;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3), mat = new Float32Array(n * 3);
  const zone = new Uint8Array(n), sArr = new Float32Array(n), hm = new Float32Array(n), hl = new Float32Array(n);
  const pk = new Int8Array(n), gA = new Float32Array(n), tA = new Float32Array(n);
  for (let i = 0; i < NI; i++) {
    const r = rings[i];
    for (let j = 0; j < NJ; j++) {
      const th = thAt(j);
      const x = r * Math.sin(th), z = -r * Math.cos(th);
      const y = W.H(x, z);
      const o = i * NJ + j;
      pos[o * 3] = x; pos[o * 3 + 1] = y; pos[o * 3 + 2] = z;
      const f = W.info;
      zone[o] = f.zone; sArr[o] = f.s; hm[o] = f.hm; hl[o] = f.hl; pk[o] = f.peak; gA[o] = f.g; tA[o] = f.t;
    }
  }
  const P = (i, j) => (Math.min(NI - 1, Math.max(0, i)) * NJ + Math.min(NJ - 1, Math.max(0, j))) * 3;
  const nv = new THREE.Vector3(), ta = new THREE.Vector3(), tb = new THREE.Vector3();
  for (let i = 0; i < NI; i++) {
    for (let j = 0; j < NJ; j++) {
      const o = i * NJ + j, o3 = o * 3;
      const a = P(i, j + 1), b = P(i, j - 1), c = P(i + 1, j), d = P(i - 1, j);
      ta.set(pos[a] - pos[b], pos[a + 1] - pos[b + 1], pos[a + 2] - pos[b + 2]);
      tb.set(pos[c] - pos[d], pos[c + 1] - pos[d + 1], pos[c + 2] - pos[d + 2]);
      nv.crossVectors(ta, tb).normalize();
      nor[o3] = nv.x; nor[o3 + 1] = nv.y; nor[o3 + 2] = nv.z;
      // hollows in shade, crests a little lighter: the change of slope across a cell
      const y = pos[o3 + 1];
      const da = ta.length() * 0.5, db = tb.length() * 0.5;
      // (none at the shingle's own edges: with a neighbour on one side only, any slope is
      // a hollow, and the ground beside goes on without it)
      const last = i < 60 && (j === 0 || j === nth);
      const lap = (!last ? (pos[a + 1] + pos[b + 1] - 2 * y) / Math.max(da, 1e-3) : 0) + (i ? (pos[c + 1] + pos[d + 1] - 2 * y) / Math.max(db, 1e-3) : 0);
      const ao = (1 - 0.62 * sstep(0.02, 0.5, lap)) * (1 + 0.12 * sstep(0.05, 0.6, -lap));
      const x = pos[o3], z = pos[o3 + 2], r = Math.hypot(x, z);
      const slope = 1 - nv.y;
      const nz = W.N.fbm(x / 37 + 4, z / 37 + 1, 2);
      const { cc, rock, shingle } = groundColour(W, W.peaks, { x, y, z, r, slope, nz, zone: zone[o], s: sArr[o], hm: hm[o], hl: hl[o], peak: pk[o], g: gA[o], t: tA[o] });
      const v = (0.9 + 0.2 * nz) * (zone[o] === 2 && pk[o] >= 0 ? 1 - 0.3 * sstep(0.3, 0.05, gA[o]) : 1);
      col[o3] = cc[0] * ao * v; col[o3 + 1] = cc[1] * ao * v; col[o3 + 2] = cc[2] * ao * v;
      mat[o3] = rock; mat[o3 + 1] = 0; mat[o3 + 2] = shingle;
    }
  }
  // What the eye can never see: walking out along each azimuth, a vertex
  // under the highest slope seen so far (with a pixel's margin) is behind a
  // ridge. The camera only turns, never moves, and the mirror's eye is lower
  // still, so it sees less. The deep lake bed stays: a ray into the shelf can
  // run on under the water to it, and a hole there would show the sky.
  const hidden = new Uint8Array(n);
  for (let j = 0; j < NJ; j++) {
    let top = -1e9;
    for (let i = 0; i < NI; i++) {
      const o = i * NJ + j, rr = rings[i];
      const tn = (pos[o * 3 + 1] - EYE) / rr;
      if (tn < top - 0.004) hidden[o] = 1;
      if (pos[o * 3 + 1] > 0) top = Math.max(top, tn);
    }
  }
  const idx = [];
  for (let i = 0; i < NI - 1; i++) {
    for (let j = 0; j < nth; j++) {
      const a = i * NJ + j, b = a + 1, c = a + NJ, d = c + 1;
      if (hidden[a] && hidden[b] && hidden[c] && hidden[d]) continue;
      idx.push(a, b, d, a, d, c);
    }
  }
  // The shadows the summits lay on each other: from each vertex of the range,
  // along the light over the grid itself (bilinear), how close it comes to being
  // stopped. A ray that leaves the grid is free.
  const shade = new Float32Array(n);
  {
    const lr = new Float32Array(NI);
    for (let i = 0; i < NI; i++) lr[i] = rings[i];
    const ringAt = (r) => { let lo = 0, hi = NI - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (lr[m] <= r) lo = m; else hi = m; } return lo + (r - lr[lo]) / (lr[hi] - lr[lo]); };
    const flat = Math.hypot(SUN.x, SUN.z), ux = SUN.x / flat, uz = SUN.z / flat, up = SUN.y / flat;
    for (let i = 0; i < NI; i++) {
      if (rings[i] < 900) continue;
      for (let j = 0; j < NJ; j++) {
        const o = i * NJ + j;
        if (hidden[o]) continue;
        const x = pos[o * 3], y = pos[o * 3 + 1], z = pos[o * 3 + 2];
        let open = 1;
        for (let d = 45; d < 2600 && open > 0; d *= 1.22) {
          const px = x + ux * d, pz = z + uz * d, r = Math.hypot(px, pz), th = Math.atan2(px, -pz);
          const fj = colAt(th);
          if (fj < 0 || fj >= nth || r < 900 || r > rings[NI - 1]) break;
          const fi = Math.min(NI - 2, ringAt(r)), i0 = Math.floor(fi), j0 = Math.floor(fj), a = fi - i0, b = fj - j0;
          const q = (i0 * NJ + j0) * 3 + 1, w = NJ * 3;
          const hh = (pos[q] * (1 - b) + pos[q + 3] * b) * (1 - a) + (pos[q + w] * (1 - b) + pos[q + w + 3] * b) * a;
          open = Math.min(open, 0.5 + (y + 6 + up * d - hh) / (0.05 * d + 10));
        }
        shade[o] = 1 - Math.max(0, open);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aMat', new THREE.BufferAttribute(mat, 3));
  g.setAttribute('aSun', new THREE.BufferAttribute(shade, 1));
  const far = new THREE.BufferGeometry();
  for (const [name, attr] of Object.entries(g.attributes)) far.setAttribute(name, attr);
  const at = idx.findIndex((o) => rings[Math.floor(o / NJ)] >= NEAR), cut = at - at % 3;
  g.setIndex(new THREE.Uint32BufferAttribute(idx.slice(0, cut), 1));
  far.setIndex(new THREE.Uint32BufferAttribute(idx.slice(cut), 1));
  // (the land behind starts from this one's two edges)
  g.userData = { rings, NJ, far };
  return g;
}

// The lake's surface: flat polar grids (coarser than the land) carrying the
// water's depth under each vertex in uv.x. `sheets`: [from, to] in azimuth, columns, how
// far out; `height` gives the bed.
function waterGeo(sheets, height) {
  const rings = [];
  for (let r = 1.2; r < 7000; r *= 1.055) rings.push(r);
  rings.push(7000);
  const pos = [], uv = [], nor = [], idx = [];
  for (const [from, to, nth, far] of sheets) {
    const NJ = nth + 1, NI = rings.findIndex((r) => r >= far) + 1, first = pos.length / 3, land = [];
    for (let i = 0; i < NI; i++) {
      for (let j = 0; j < NJ; j++) {
        const th = from + (to - from) * j / nth, r = rings[i];
        const x = r * Math.sin(th), z = -r * Math.cos(th);
        const h = height(x, z);
        pos.push(x, 0, z);
        nor.push(0, 1, 0);
        uv.push(Math.max(0, -h), 0);
        land.push(h > 0.6);
      }
    }
    for (let i = 0; i < NI - 1; i++) {
      for (let j = 0; j < nth; j++) {
        const a = i * NJ + j, b = a + 1, c = a + NJ, d = c + 1;
        if (land[a] && land[b] && land[c] && land[d]) continue;
        idx.push(first + a, first + b, first + d, first + a, first + d, first + c);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(new THREE.Uint32BufferAttribute(idx, 1));
  g.computeBoundingSphere();
  return g;
}

// --- small geometry helpers -------------------------------------------------------------------
// Give a geometry flat vertex colour and a material code (aMat: rock, wood, shingle).
function paint(g, rgb, m = [0, 0, 0]) {
  g = g.index ? g.toNonIndexed() : g;
  g.deleteAttribute('uv');
  const n = g.getAttribute('position').count;
  const c = new Float32Array(n * 3), a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { c.set(rgb, i * 3); a.set(m, i * 3); }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  g.setAttribute('aMat', new THREE.BufferAttribute(a, 3));
  return g;
}
const boxG = (w, h, d, x, y, z, rgb, m) => paint(K.boxAt(w, h, d, x, y, z), rgb, m);

// A boulder of size s lying at (x, y0, z).
function boulder(W, rng, ico, x, y0, z, s) {
  const g = ico.clone();
  const p = g.getAttribute('position'), o = rng() * 100;
  // broken, then worn: a lump cut by a few planes, its corners rounded
  const cuts = [];
  for (let q = 0; q < 9; q++) { const a = rng() * 6.2832, e = rng.range(-0.5, 1.2); cuts.push([Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e), rng.range(0.62, 0.92)]); }
  for (let i = 0; i < p.count; i++) {
    const vx = p.getX(i), vy = p.getY(i), vz = p.getZ(i);
    let f = 1 + 0.3 * (W.N3.fbm(vx * 1.3 + o, vz * 1.3 + vy * 0.7, 3) - 0.5);
    for (const c of cuts) { const d = vx * c[0] + vy * c[1] + vz * c[2]; if (d > 0.05) { const lim = c[3] / d; if (f > lim) f = lim + 0.18 * (f - lim); } }
    p.setXYZ(i, vx * f * s * 1.25, vy * f * s * 0.72, vz * f * s);
  }
  g.rotateY(rng() * 6.28);
  g.translate(x, y0 + s * 0.05, z);
  const gf = g;
  gf.computeVertexNormals();
  const tone = rng.range(0.85, 1.1);
  const pg = paint(gf, linA(0xb8b0a2, 0.42 * tone), [0.15, 0, 0]);
  const pc = pg.getAttribute('color'), pp = pg.getAttribute('position');
  for (let i = 0; i < pc.count; i++) {
    const v = 0.75 + 0.5 * W.N2.fbm(pp.getX(i) * 9 + o, pp.getZ(i) * 9 + pp.getY(i) * 5, 2);
    pc.setXYZ(i, pc.getX(i) * v, pc.getY(i) * v, pc.getZ(i) * v);
  }
  return pg;
}

// A conifer of stacked cone tiers, height 1 (instanced, scaled): each tier's
// rim jagged and drooping, dark inside, lit at its tips.
function coneTree(rng, o) {
  const P = [], Nn = [], Cc = [];
  const push = (p, n, c) => { P.push(p[0], p[1], p[2]); Nn.push(n[0], n[1], n[2]); Cc.push(c, c, c); };
  const vary = () => 0.7 + 0.6 * rng();
  // trunk
  const tr = o.trunk, ts = 5;
  for (let s = 0; s < ts; s++) {
    const a0 = s / ts * 6.2832, a1 = (s + 1) / ts * 6.2832;
    const p0 = [Math.cos(a0) * tr, 0, Math.sin(a0) * tr], p1 = [Math.cos(a1) * tr, 0, Math.sin(a1) * tr];
    const q0 = [p0[0] * 0.4, 0.9, p0[2] * 0.4], q1 = [p1[0] * 0.4, 0.9, p1[2] * 0.4];
    const n0 = [Math.cos(a0), 0, Math.sin(a0)], n1 = [Math.cos(a1), 0, Math.sin(a1)];
    push(p0, n0, 0.18); push(q1, n1, 0.18); push(p1, n1, 0.18);
    push(p0, n0, 0.18); push(q0, n0, 0.18); push(q1, n1, 0.18);
  }
  for (let t = 0; t < o.tiers; t++) {
    const f = t / (o.tiers - 1);
    const yb = o.base + (0.9 - o.base) * Math.pow(f, 0.92);
    const ht = (o.tierH - 0.08 * f) ;
    const yt = Math.min(1.0, yb + ht);
    const R = (o.width * (1 - 0.9 * f) + 0.025) * (1 + (o.irreg || 0) * (rng() - 0.5));
    const off = rng() * 6.2832, segs = o.segs;
    const rim = [];
    for (let s = 0; s < segs; s++) {
      const a = off + s / segs * 6.2832;
      const rr = R * (1 + o.jag * ((s & 1) ? -0.5 : 0.5) * (0.5 + rng()));
      rim.push([Math.cos(a) * rr, yb - o.droop * R * (0.6 + 0.8 * rng()), Math.sin(a) * rr, a]);
    }
    const shade = 0.62 + 0.38 * f;
    for (let s = 0; s < segs; s++) {
      const A = rim[s], B = rim[(s + 1) % segs];
      const am = (A[3] + (s === segs - 1 ? B[3] + 6.2832 : B[3])) * 0.5;
      const cn = (a) => { const v = new THREE.Vector3(Math.cos(a) * ht, R, Math.sin(a) * ht).normalize(); return [v.x, v.y, v.z]; };
      push([0, yt, 0], cn(am), 0.3 * shade);
      push([B[0], B[1], B[2]], cn(B[3]), shade * vary());
      push([A[0], A[1], A[2]], cn(A[3]), shade * vary());
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(Nn, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(Cc, 3));
  g.setAttribute('aMat', new THREE.Float32BufferAttribute(new Float32Array(P.length), 3));
  g.computeBoundingSphere();
  return g;
}

// A conifer close enough to see its boughs, height 1 (instanced, scaled): a
// trunk, and whorls of boughs, each a strip folded along its middle that leaves
// the trunk, sags and lifts its tip. The needles are cut out of the strip in the
// shader (TREE_PATCH) from aBr: along the bough 0..1, across it -1..1, how many
// side twigs it carries, a number of its own.
function boughTree(rng, o) {
  const P = [], N = [], C = [], B = [];
  const vert = (p, n, c, b) => { P.push(p[0], p[1], p[2]); N.push(n[0], n[1], n[2]); C.push(c, c, c); B.push(b[0], b[1], b[2], b[3]); };
  const ts = 6;
  for (let s = 0; s < ts; s++) {
    const a = [s, s + 1].map((i) => [Math.cos(i / ts * 6.2832), Math.sin(i / ts * 6.2832)]);
    const q = (i, y, r) => [[a[i][0] * r, y, a[i][1] * r], [a[i][0], 0, a[i][1]], 0.2, [0, 0, 0, 0]];
    for (const v of [q(0, -0.05, o.trunk), q(1, 0.97, o.trunk * 0.15), q(1, -0.05, o.trunk), q(0, -0.05, o.trunk), q(0, 0.97, o.trunk * 0.15), q(1, 0.97, o.trunk * 0.15)]) vert(...v);
  }
  const segs = o.segs || 3;
  for (let w = 0; w < o.whorls; w++) {
    const f = w / (o.whorls - 1);
    const y0 = o.base + (0.975 - o.base) * Math.pow(f, 0.94);
    const R = o.width * Math.pow(1 - f, 0.82) * (1 - 0.35 * sstep(0.16, 0, f)) + 0.016;
    const per = Math.max(4, Math.round(o.per * (0.55 + 0.45 * (1 - f))));
    const a0 = rng() * 6.2832;
    for (let b = 0; b < per; b++) {
      const az = a0 + (b + (rng() - 0.5) * 0.7) / per * 6.2832;
      const L = R * (1 - o.irreg * rng());
      const y1 = y0 + (rng() - 0.5) * 0.6 / o.whorls;
      const dx = Math.cos(az), dz = Math.sin(az), sx = -dz, sz = dx;
      const sag = o.sag * (1.1 - 0.9 * f) * (0.75 + 0.5 * rng()), lift = o.lift * (0.6 + 0.8 * rng());
      const half = Math.min(L * o.fan, 0.055 + 0.3 * L), id = rng();
      const at = (u) => y1 - L * (sag * u - lift * u * u * u);
      const tone = (u) => (0.3 + 0.7 * u) * (0.68 + 0.32 * f) * (0.85 + 0.3 * id);
      const row = (u) => {
        const y = at(u), wd = half * (0.35 + 0.65 * Math.sin(Math.PI * Math.min(1, 0.12 + u * 0.86)));
        const slope = -(at(u + 0.05) - y) / (0.05 * L);
        const up = [dx * slope * 0.7 + dx * 0.35, 1, dz * slope * 0.7 + dz * 0.35];
        const nl = (k) => { const v = [up[0] + sx * k, up[1], up[2] + sz * k], m = Math.hypot(...v); return v.map((c) => c / m); };
        const p = (k, drop) => [dx * L * u + sx * wd * k, y - drop, dz * L * u + sz * wd * k];
        return [
          [p(-1, wd * 0.55), nl(-0.9), tone(u) * 0.92, [u, -1, o.twigs * L, id]],
          [p(0, 0), nl(0), tone(u), [u, 0, o.twigs * L, id]],
          [p(1, wd * 0.55), nl(0.9), tone(u) * 0.92, [u, 1, o.twigs * L, id]]];
      };
      let r0 = row(0.03);
      for (let s = 1; s <= segs; s++) {
        const r1 = row(s / segs);
        for (let q = 0; q < 2; q++) for (const v of [r0[q], r1[q], r1[q + 1], r0[q], r1[q + 1], r0[q + 1]]) vert(...v);
        r0 = r1;
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.setAttribute('aBr', new THREE.Float32BufferAttribute(B, 4));
  g.computeBoundingSphere();
  return g;
}

// A far tree: three stacked triangles facing +z (turned to the camera per
// instance), normals bent outward so it is lit like a cone.
function impostorGeo() {
  const P = [], Nn = [], Cc = [];
  const tiers = [[0.0, 0.5, 0.36], [0.28, 0.75, 0.27], [0.55, 1.0, 0.17]];
  for (const [yb, yt, w] of tiers) {
    P.push(-w, yb, 0, w, yb, 0, 0, yt, 0);
    Nn.push(-0.62, 0.3, 0.72, 0.62, 0.3, 0.72, 0, 0.5, 0.87);
    Cc.push(0.55, 0.55, 0.55, 0.55, 0.55, 0.55, 1, 1, 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(Nn, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(Cc, 3));
  g.setAttribute('aMat', new THREE.Float32BufferAttribute(new Float32Array(P.length), 3));
  return g;
}

// --- GLSL ------------------------------------------------------------------------------------------

// The mist lying on the far water: a thin exponential layer (density at the
// water, falloff per metre), counted only beyond `start` metres, breathing
// slowly at the sides and never behind the head.
const MIST_GLSL = `
// An azimuth that runs back the way it came past the sides: patterns drawn along
// it have no seam straight behind the camera. (Macros without a branch: a function
// is not run for the pixels outside a triangle's edge on a software rasteriser, and
// the footprint beside a ridge was measured against nothing.)
#define FOLDED(a) step(1.5707963, abs(a))
#define FOLD_AZ(a) ((a) + FOLDED(a) * (sign(a) * 3.1415927 - 2.0 * (a)))
uniform vec4 uMist;      // density at the water (1/m), falloff (1/m), start (m), max opacity
uniform vec3 uMistCol;
float mistDepth(vec3 ro, vec3 rd, float dist) {
  float kd = uMist.y * rd.y * dist;
  float t = abs(kd) > 1e-3 ? (1.0 - exp(-kd)) / kd : 1.0 - 0.5 * kd;
  return uMist.x * exp(-uMist.y * max(ro.y, 0.0)) * t * dist;
}
float mistBreath(vec3 rd) {
  float th = atan(rd.x, -rd.z);
  float n = vnoise(vec2(FOLD_AZ(th) * 5.0 + uTime * 0.01, uTime * 0.009 + 4.0));
  // thickest over the far water behind the head, thin along the side shores
  return (1.0 + 0.5 * (n - 0.5) * sstep(0.12, 0.4, abs(th))) * mix(0.3, 1.0, sstep(0.36, 0.16, abs(th)));
}
vec3 applyMist(vec3 col, vec3 wp) {
  vec3 d = wp - cameraPosition;
  float dist = length(d);
  vec3 rd = d / max(dist, 1e-4);
  // the mist lies on the water, not under it: a ray into the lake stops at its surface
  if (wp.y < 0.0 && cameraPosition.y > 0.0) dist *= cameraPosition.y / max(cameraPosition.y - wp.y, 1e-3);
  float od = mistDepth(cameraPosition, rd, dist) - mistDepth(cameraPosition, rd, min(dist, uMist.z));
  float f = min(1.0 - exp(-max(od, 0.0) * mistBreath(rd)), uMist.w);
  return mix(col, uMistCol, f);
}
`;

// The valley at sunrise is still in the shadow of the range behind the camera,
// on the sun's side. That range is not modelled, only its shadow: a plane that
// comes down along the light, its edge the range's crest. The summits stand in
// the sun, the lake in blue shade; one pass in the crest lets the light through
// to the woods on both shores. A function of position alone, so everything
// that shares the material agrees about where the sun is.
const SHADE_GLSL = `
float sunReach(vec3 P) {
  float s = dot(P.xz, vec2(${Math.sin(SUN_AZ).toFixed(4)}, ${(-Math.cos(SUN_AZ)).toFixed(4)}));
  float c = dot(P.xz, vec2(${(-Math.cos(SUN_AZ)).toFixed(4)}, ${(-Math.sin(SUN_AZ)).toFixed(4)}));
  float pass = exp(-sq((c - 128.0) / 62.0));
  // (and one behind the camera, for the meadow there; it ends before the picture does)
  pass += exp(-sq((c + 76.0) / 34.0)) * sstep(0.0, -20.0, c);
  float crest = 235.0 - 262.0 * pass + 90.0 * (vnoise(vec2(c / 330.0, 2.0)) - 0.5) + 12.0 * (vnoise(vec2(c / 24.0, 7.0)) - 0.5);
  float y = crest + ${Math.tan(SUN_EL).toFixed(4)} * s;
  float soft = 3.0 + 26.0 * (1.0 - pass);
  return sstep(y - soft, y + soft, P.y);
}
`;

const WORLD_PATCH = {
  key: 'mtnWorld',
  vertexHead: 'attribute vec3 aMat;\nattribute float aSun;\nvarying vec3 vMat;\nvarying vec3 vNrmW;\nvarying float vSun;\n',
  vertex: { begin_vertex: 'vMat = aMat;\nvSun = 1.0 - aSun;\nvNrmW = normalize(mat3(modelMatrix) * objectNormal);' },
  fragmentHead: MIST_GLSL + SHADE_GLSL + `
varying vec3 vMat;
varying vec3 vNrmW;
varying float vSun;      // how much of the sun the land between lets past (baked)
vec3 gBump = vec3(0.0);  // what the detail below adds to the surface's normal (world)
float gWet = 0.0;
// The relief of a limestone wall, in metres: x along the wall, y up. Cracks and
// chimneys run down it, beds across it; an octave a pixel cannot hold is left
// out (fw = metres a pixel covers).
float wallRelief(vec2 p, float fw) {
  vec2 q = p + 30.0 * vec2(vnoise(p / 160.0 + 3.0), vnoise(p / 210.0 + 11.0));
  float h = 0.0;
  // each octave a face cut by cracks: flat-topped, its edges sharp
  float a = abs(2.0 * vnoise(q * vec2(1.0 / 92.0, 1.0 / 360.0)) - 1.0);
  float b = abs(2.0 * vnoise(q * vec2(1.0 / 43.0, 1.0 / 150.0) + 5.0) - 1.0);
  float c = abs(2.0 * vnoise(q * vec2(1.0 / 21.0, 1.0 / 58.0) + 9.0) - 1.0);
  float d = abs(2.0 * vnoise(q * vec2(1.0 / 10.5, 1.0 / 23.0) + 2.0) - 1.0);
  h += 58.0 * min(a, 0.42) * sstep(60.0, 20.0, fw);
  h += 34.0 * min(b, 0.38) * sstep(26.0, 9.0, fw);
  h += 19.0 * min(c, 0.36) * sstep(13.0, 5.0, fw);
  h += 9.0 * min(d, 0.4) * sstep(6.5, 2.6, fw);
  // beds: a step every so often, never the same height, thinner ones between
  float y = q.y / 34.0 + 1.6 * vnoise(p / vec2(520.0, 900.0));
  float s0 = fract(y), s1 = fract(y * 2.7 + 0.3);
  h += 9.0 * hash11(floor(y)) * sstep(0.0, 0.16, s0) * sstep(1.0, 0.7, s0) * sstep(12.0, 5.0, fw);
  h += 4.0 * hash11(floor(y * 2.7 + 0.3) + 40.0) * sstep(0.0, 0.25, s1) * sstep(5.0, 2.4, fw);
  return h;
}
float lump(vec3 p) { return (vnoise(p.xy) + vnoise(p.yz + 17.0) + vnoise(p.zx + 31.0)) / 3.0; }
float stoneRelief(vec3 p) { return lump(p * 6.0) * 0.09 + lump(p * 17.0) * 0.032 + lump(p * 43.0) * 0.011; }
uniform vec3 uAlpen;     // alpenglow on the summits at dusk
uniform vec3 uGlowDir;
uniform vec3 uAbsorb;    // what a metre of lake water takes from each channel
// A shingle of rounded stones: the way to this stone's middle, the distance to
// the gap, the stone's tone.
vec4 pebbles(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  float d1 = 8.0, d2 = 8.0; vec2 id = vec2(0.0), way = vec2(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 o = vec2(float(x), float(y));
    vec2 c = o + 0.15 + 0.7 * hash22(i + o) - f;
    float d = dot(c, c);
    if (d < d1) { d2 = d1; d1 = d; id = i + o; way = c; } else if (d < d2) { d2 = d; }
  }
  return vec4(way, sqrt(d2) - sqrt(d1), hash12(id * 1.37 + 0.5));
}
`,
  fragment: {
    color_fragment: `{
  float calmK = 1.0 - 0.5 * subjectMask(gl_FragCoord.xy / uRes);
  float far = length(vWorld - cameraPosition);
  if (vMat.x > 0.0 && far > 150.0) {
    // limestone: its relief as a normal and as the shade in its cracks, thin
    // seams that follow the beds, ochre where it is dry and black where it is wet
    float wallK = sstep(0.2, 0.6, 1.0 - abs(vNrmW.y));
    float r = length(vWorld.xz);
    float az = atan(vWorld.x, -vWorld.z);
    vec2 wp = vec2(FOLD_AZ(az) * r, vWorld.y);
    float fw = max(1.7 * max(footprint(wp.x), footprint(wp.y)), 0.5);
    float e = max(fw * 0.8, 1.6);
    float h0 = wallRelief(wp, fw), hx = wallRelief(wp + vec2(e, 0.0), fw), hy = wallRelief(wp + vec2(0.0, e), fw);
    vec3 along = vec3(-vWorld.z, 0.0, vWorld.x) / max(r, 1.0) * (1.0 - 2.0 * FOLDED(az));
    vec2 g = clamp(vec2(hx - h0, hy - h0) / e, -1.6, 1.6);
    gBump = -(along * g.x + vec3(0.0, g.y * 0.8, 0.0)) * (0.4 + 0.75 * wallK) * vMat.x * calmK;
    float crack = sstep(8.0, 34.0, h0);
    float sy = vWorld.y / 27.0 + 1.1 * vnoise(vWorld.xz * 0.0035);
    float bed = mix(vnoise(vec2(sy * 0.27, 1.7)), 0.5, sstep(0.25, 0.9, footprint(sy * 0.27)));
    float ax = wp.x / 13.0;
    float st = mix(sstep(0.62, 0.9, vnoise(vec2(ax, vWorld.y / 170.0))), 0.1, sstep(0.25, 0.9, footprint(ax)));
    float ochre = sstep(0.45, 0.75, vnoise(wp / vec2(70.0, 150.0) + 21.0));
    float sh = mix(0.55, 1.1, crack) * (0.86 + 0.28 * bed) * (1.0 - 0.42 * st * wallK);
    diffuseColor.rgb *= mix(vec3(1.0), sh * mix(vec3(1.0), vec3(1.12, 0.93, 0.72), ochre * wallK * 0.8), vMat.x * calmK);
  } else if (vMat.x > 0.0) {
    // a boulder at your feet
    float e = 0.012 + 0.0012 * far;
    float h0 = stoneRelief(vWorld);
    vec3 g = vec3(stoneRelief(vWorld + vec3(e, 0.0, 0.0)), stoneRelief(vWorld + vec3(0.0, e, 0.0)), stoneRelief(vWorld + vec3(0.0, 0.0, e))) - h0;
    gBump = -g / e * 0.9 * sstep(30.0, 8.0, far);
    diffuseColor.rgb *= 0.72 + 4.2 * h0;
    gWet = sstep(0.07, 0.01, vWorld.y);
  }
  if (vMat.x <= 0.5 && vMat.y <= 0.0 && far < 420.0 && vWorld.y > 0.02) {
    // the banks: autumn grass in tussocks, needle litter, bare earth
    vec2 q = vWorld.xz;
    // (by the redraw's own pixel: finer than that, each redraw saw other grass)
    float fw = fwidth(q.x) + fwidth(q.y);
    float big = fbm2(q * 0.16 + 7.0, 3);
    float tuft = mix(vnoise(q * 1.9), 0.5, sstep(0.15, 0.5, fw * 1.9));
    float blade = mix(vnoise(q * vec2(9.0, 7.0)), 0.5, sstep(0.15, 0.5, fw * 9.0));
    vec3 grass = mix(vec3(0.42, 0.5, 0.2), vec3(1.0, 0.74, 0.32), sstep(0.35, 0.65, big + 0.25 * (tuft - 0.5)));
    float k = (1.0 - vMat.z) * sstep(420.0, 250.0, far);
    diffuseColor.rgb *= mix(vec3(1.0), grass * (0.55 + 0.9 * tuft) * (0.7 + 0.6 * blade) * 1.9, k * 0.85);
  }
  if (vMat.y > 0.0) {
    // weathered boards: vertical on walls, along x on decks
    float u = abs(vNrmW.y) > 0.7 ? vWorld.x : (abs(vNrmW.x) > abs(vNrmW.z) ? vWorld.z : vWorld.x);
    float b = u / 0.19;
    float fb = footprint(b);
    float seam = pulse(b, 0.0, 0.1, max(fb, 1e-3));
    float tone = mix(hash12(vec2(floor(b), 3.1)), 0.5, sstep(0.3, 0.9, fb));
    diffuseColor.rgb *= mix(1.0, (1.0 - 0.45 * seam) * (0.82 + 0.36 * tone), vMat.y);
  }
  if (vMat.z > 0.0) {
    // (one size of cell, stones of many sizes in it: two sizes of cell met in a
    // seam of crushed stones, which read as paving and flickered)
    vec2 pp = (vWorld.xz + 0.05 * vnoise(vWorld.xz * 5.0)) / 0.095;
    float pf = mix(footprint(pp.x) + footprint(pp.y), fwidth(pp.x) + fwidth(pp.y), sstep(7.0, 16.0, far));
    float k = sstep(0.7, 0.2, pf) * vMat.z * calmK;
    if (k > 0.0) {
      vec4 pb = pebbles(pp);
      // rounded stones of every size, dark wet grit between them
      float rd = length(pb.xy) * (0.85 + 0.75 * fract(pb.w * 13.7));
      float gap = max(1.0 - sstep(0.02, 0.24 + pf * 0.6, pb.z), sstep(0.38 - pf * 0.3, 0.62 + pf * 0.3, rd));
      float sh = (0.55 + 0.75 * pb.w * pb.w) * (1.0 - 0.6 * gap);
      diffuseColor.rgb *= mix(vec3(1.0), sh / 0.86 * mix(vec3(1.08, 1.0, 0.9), vec3(0.9, 0.98, 1.08), fract(pb.w * 7.3)), k);
      gBump = vec3(-pb.x, 0.0, -pb.y) * 1.9 * k * (1.0 - gap);
      gWet = max(gWet, sstep(0.09, 0.02, vWorld.y) * vMat.z * sstep(24.0, 9.0, far));
    }
  }
  diffuseColor.rgb *= 1.0 - 0.45 * gWet;
  // From above, the bed under the water: wet all over and without a sheen of its
  // own, which broke up into dashes where a pixel stops holding a stone. Only for a
  // camera that has left its place (a walk round an avatar).
  float bedK = sstep(0.0, 0.3, distance(cameraPosition, vec3(0.0, ${EYE.toFixed(4)}, 0.0))) * step(0.0, cameraPosition.y) * sstep(0.0, -0.06, vWorld.y);
  diffuseColor.rgb *= mix(1.0, (1.0 - 0.45 * vMat.z) / (1.0 - 0.45 * gWet), bedK);
  gWet *= 1.0 - bedK;
  gBump *= 1.0 - 0.7 * bedK;
  // under the lake the water takes the red first (down and back up)
  float uw = max(-vWorld.y, 0.0);
  diffuseColor.rgb *= exp(-uAbsorb * uw * 2.2) * (1.0 - 0.35 * sstep(0.0, 0.05, uw));
}`,
    roughnessmap_fragment: 'roughnessFactor = mix(roughnessFactor, 0.3, gWet);',
    normal_fragment_maps: 'normal = normalize(normal + (viewMatrix * vec4(gBump, 0.0)).xyz);',
    lights_fragment_begin: 'float SUNK = sunReach(vWorld) * vSun;\nreflectedLight.directDiffuse *= SUNK;\nreflectedLight.directSpecular *= SUNK;',
    premultiplied_alpha_fragment: 'gl_FragColor.rgb = applyMist(gl_FragColor.rgb, vWorld);'
  },
  fragmentBefore: {
    opaque_fragment: `{
  float hiK = sstep(380.0, 1150.0, vWorld.y) * vMat.x;
  float face = max(dot(normalize(vNrmW), uGlowDir), 0.0);
  outgoingLight += diffuseColor.rgb * uAlpen * hiK * (0.2 + 0.8 * face);
}`
  }
};

// The near trees: the world's light and mist, on boughs cut out of strips.
const TREE_PATCH = {
  key: 'mtnTree',
  vertexHead: 'attribute vec4 aBr;\nvarying vec4 vBr;\n',
  vertex: { begin_vertex: 'vBr = aBr;' },
  fragmentHead: MIST_GLSL + SHADE_GLSL + 'varying vec4 vBr;\nuniform vec3 uSunDirW;\n',
  fragment: {
    color_fragment: `{
  if (vBr.z > 0.0) {
    // twigs slant forward from the bough on both sides, needles thin at their tips
    float v = abs(vBr.y), n = vBr.x * vBr.z - v * 0.9 + vBr.w * 7.0;
    float fw = fwidth(vBr.x * vBr.z) + fwidth(v) * 0.9;
    float id = hash12(vec2(floor(n), vBr.w * 91.0 + sign(vBr.y)));
    float reach = (0.62 + 0.38 * id) * (1.0 - 0.75 * vBr.x * vBr.x);
    float t = abs(fract(n) - 0.5) * 2.0;
    float twig = 0.92 - 0.62 * v / max(reach, 0.05) - t;
    // where a pixel spans a twig, its share of the bough
    float solid = 0.62 - 0.75 * v / max(reach, 0.05);
    float a = mix(twig, solid, sstep(0.07, 0.22, fw));
    a = max(a, 0.10 - v);
    // (multisampled, three turns the field's edge into a share of the samples)
    #ifdef ALPHA_TO_COVERAGE
    diffuseColor.a = 0.5 + a;
    #else
    diffuseColor.a = step(0.0, a);
    #endif
    diffuseColor.rgb *= mix(1.0, 0.6 + 0.7 * sstep(0.7, 0.0, t), sstep(0.22, 0.07, fw)) * (1.0 + (0.3 * id - 0.15) * sstep(0.4, 0.12, fw));
  }
}`,
    lights_fragment_begin: `{
  float SUNK = sunReach(vWorld);
  // needles let some of the light through toward you
  vec3 Vd = normalize(cameraPosition - vWorld);
  float thru = pow(max(dot(-Vd, uSunDirW), 0.0), 2.0) * 0.6 + 0.12;
  reflectedLight.directDiffuse += diffuseColor.rgb * directionalLights[0].color * thru * 0.3183 * step(0.001, vBr.z);
  reflectedLight.directDiffuse *= SUNK;
  reflectedLight.directSpecular *= 0.0;
}`,
    premultiplied_alpha_fragment: 'gl_FragColor.rgb = applyMist(gl_FragColor.rgb, vWorld);'
  }
};

const SKY_HEAD = MIST_GLSL + `
uniform vec3 uVenus;       // the rose band over the shadow of the earth, opposite the sun
uniform vec3 uDusk;        // the warm band low over the key side at dusk
uniform vec4 uAlto;        // cirrus: coverage, scale (1/m), height (m), wind (m/s)
uniform vec3 uAltoLit; uniform vec3 uAltoShade;
`;
const SKY_FRAG = `
  vec3 dir = normalize(vWorld - cameraPosition);
  vec3 c = skyBase(dir);
  float hz = exp(-max(dir.y, 0.0) * 6.0);
  float keyS = sstep(-0.35, 0.8, dir.x / max(length(dir.xz), 1e-3));
  c += uDusk * hz * keyS;
  c += uVenus * exp(-sq((dir.y - 0.115) / 0.085));
  // cirrus: long fibres combed by the wind aloft, and small cells where it is
  // thicker, catching the first light from the sun's side; thin behind the head
  if (dir.y > 0.03) {
    vec2 p = dir.xz / (dir.y + 0.06) * uAlto.z + vec2(uTime * uAlto.w, uTime * uAlto.w * 0.35);
    vec2 q = mat2(0.86, 0.5, -0.5, 0.86) * p * uAlto.y;
    q += 0.55 * vec2(vnoise(q * 0.8 + 3.0), vnoise(q * 0.8 + 19.0));
    float fw = footprint(q.x) + footprint(q.y);
    int oct = fw > 0.5 ? 2 : fw > 0.15 ? 3 : 5;
    float body = fbm2(q * vec2(0.32, 1.0) + 1.7, oct);
    float fibre = mix(vnoise(q * vec2(1.1, 9.0) + 5.0), 0.5, sstep(0.25, 0.8, fw * 9.0));
    float cells = mix(vnoise(q * 5.0 + 7.0), 0.5, sstep(0.25, 0.8, fw * 5.0));
    float az = abs(dir.x) / max(length(dir.xz), 1e-3);
    float where = sstep(0.05, 0.3, dir.y) * (0.45 + 0.55 * sstep(0.05, 0.5, az));
    float d = body + 0.2 * (fibre - 0.5) + 0.1 * (cells - 0.5);
    float cov = smoothstep(1.0 - uAlto.x, 1.0 - uAlto.x + 0.34, d) * where;
    float lit = clamp(0.35 + 1.1 * (d - (1.0 - uAlto.x)) + 0.35 * fibre, 0.0, 1.0);
    c = mix(c, mix(uAltoShade, uAltoLit, lit), clamp(cov * 0.9, 0.0, 0.7));
  }
  // the mist's share of the low sky: the whole ray through the layer
  {
    float dy = max(dir.y, 1e-4);
    float od = uMist.x * exp(-uMist.y * cameraPosition.y) / (uMist.y * dy) - mistDepth(cameraPosition, dir, uMist.z);
    c = mix(c, uMistCol, min(1.0 - exp(-max(od, 0.0) * mistBreath(dir)), uMist.w));
  }
  gl_FragColor = vec4(c, 0.0);
`;

const WATER_HEAD = MIST_GLSL + `
uniform vec3 uShallow; uniform vec3 uDeep; uniform vec3 uSkyRefl;
uniform vec4 uWave;     // wavelet scale (1/m), drift (m/s), base mirror lod, distortion
uniform vec4 uPaw;      // cat's-paw scale (1/m), drift, strength, turbidity (1/m)
// The reflection, clamped at the texture's border rather than faded to a
// fallback colour (a faded border reads as a pale band down each side).
vec3 mirrorAt(vec3 wp, vec2 off, float lod) {
  vec4 c = uMirrorMatrix * vec4(wp, 1.0);
  return textureLod(uMirror, clamp(c.xy / c.w + off, 0.002, 0.998), lod).rgb;
}
vec2 wave(vec2 x) {
  vec2 a = x * uWave.x + vec2(uTime * uWave.y, uTime * uWave.y * 0.6);
  vec2 b = x * uWave.x * 2.3 - vec2(uTime * uWave.y * 0.5, -uTime * uWave.y * 0.8);
  float fa = 1.0 - sstep(0.15, 0.6, footprint(a.x) + footprint(a.y));
  float fb = 1.0 - sstep(0.15, 0.6, footprint(b.x) + footprint(b.y));
  vec2 e = vec2(0.08, 0.0);
  vec2 g = vec2(vnoise(a + e.xy) - vnoise(a - e.xy), vnoise(a + e.yx) - vnoise(a - e.yx)) * fa;
  g += 0.5 * vec2(vnoise(b + e.xy) - vnoise(b - e.xy), vnoise(b + e.yx) - vnoise(b - e.yx)) * fb;
  return g;
}
`;
const WATER_FRAG = `
  vec3 Vd = cameraPosition - vWorld;
  float dist = length(Vd);
  vec3 V = Vd / max(dist, 1e-4);
  float NdV = clamp(abs(V.y), 1e-3, 1.0);
  float calm = 1.0 - subjectMask(gl_FragCoord.xy / uRes);
  float th = atan(vWorld.x, -vWorld.z);
  float side = sstep(0.22, 0.45, abs(th)) * calm;
  // cat's-paws: two still patterns of wind patches, each fading in and out over 30 s
  float pawK = side * uPaw.z * sstep(30.0, 70.0, dist) * sstep(700.0, 300.0, dist);
  float paw = 0.0;
  if (pawK > 0.0) {
    vec2 q = vWorld.xz * uPaw.x;
    float pf = footprint(q.x) + footprint(q.y);
    float wa = sq(sin(uTime * 0.05236));
    float na = fbm2(q + vec2(uTime * uPaw.y, 0.0), 3);
    float nb = fbm2(q * 1.3 + vec2(17.3, 5.1) + vec2(0.0, uTime * uPaw.y), 3);
    paw = wa * sstep(0.6, 0.72, na) + (1.0 - wa) * sstep(0.6, 0.72, nb);
    paw = mix(paw, 0.1, sstep(0.5, 1.5, pf)) * pawK;
  }
  // wavelets: in the paws, and lapping near the shore at the bottom corners
  float wk = paw + 0.45 * side * sstep(14.0, 5.0, dist);
  vec2 g = wk > 0.0 ? wave(vWorld.xz) * wk : vec2(0.0);
  float F = 0.04 + 0.96 * pow(1.0 - NdV, 4.0);
  vec3 refl = uMirrorOn > 0.5 ? mirrorAt(vWorld, g * uWave.w, uWave.z + paw * 1.3) : uSkyRefl;
  refl = mix(refl, uSkyRefl, paw * 0.18);
  // under the surface: the bed shows through the shallows
  float depth = max(vUv.x, 0.0);
  float ct = sqrt(max(1.0 - (1.0 - NdV * NdV) / 1.77, 0.05));
  float T = exp(-uPaw.w * depth / ct) * sstep(16.0, 10.0, depth);
  vec3 body = mix(uShallow, uDeep, sstep(0.6, 5.0, depth));
  body = applyMist(engFog(body, vWorld), vWorld);
  float a = clamp(1.0 - (1.0 - F) * T, 0.0, 1.0);
  gl_FragColor = vec4((F * refl + (1.0 - F) * (1.0 - T) * body) / max(a, 1e-3), a);
`;

const GLOW_FRAG = `
  vec2 c = vUv * 2.0 - 1.0;
  float r2 = dot(c, c);
  float m = uRound > 0.5 ? (exp(-r2 * 5.0) * 0.35 + exp(-r2 * 70.0)) * step(r2, 1.0) : 1.0;
  gl_FragColor = vec4(engFog(uGlow * uEmis * m, vWorld), uRound > 0.5 ? 1.0 : 0.0);
`;

// --- the scene ---------------------------------------------------------------------------------------

export default {
  id: 'mountain',
  camera: { pos: [0, EYE, 0], target: [0, EYE + Math.tan(PITCH) * 1000, -1000], fov: 50, near: 0.8, far: 14000 },
  nearness: [3, 25],
  post: { ao: { radius: 0.4, grow: 0.05, strength: 1, sun: 0.5, far: 9000 }, bloom: { strength: 0.25, threshold: 1.0, knee: 0.4, veil: 0.02 } },

  build(k) {
    const st = {};
    const W = makeWorld();
    const rng = k.rng(SEED);
    st.W = W;

    // --- sky and light ------------------------------------------------------------------------
    const mistU = { uMist: { value: new THREE.Vector4(0.00055, 1 / 24, 480, 0.62) }, uMistCol: { value: shows(0xb9c8d8) } };
    const skyO = {
      zenith: shows(0x2f62a4), horizon: shows(0xa9c3dc), ground: lin(0x55645a, 0.6),
      zenithNight: shows(0x24375e, 0.25), horizonNight: shows(0x56658a, 0.25), groundNight: lin(0x262c3c, 0.5),
      sunDir: SUN.toArray(), sunColor: 0xfff0d8, sunIntensity: 0.3, disc: 0, haze: 0.42,
      cloud: { coverage: 0.3, lit: shows(0xf4f2ee), shade: shows(0xb7c0cc), litNight: shows(0xc89a9a, 0.25), shadeNight: shows(0x4a4e6a, 0.25) },
      fragmentHead: SKY_HEAD, fragment: SKY_FRAG
    };
    const sky = K.sky(k, skyO);
    Object.assign(sky.mesh.material.uniforms, mistU, {
      uDusk: { value: new THREE.Color(0, 0, 0) }, uVenus: { value: new THREE.Color(0, 0, 0) },
      uAlto: { value: new THREE.Vector4(0.44, 0.00042, 4200, 2.5) },
      uAltoLit: { value: shows(0xf6f3ee) }, uAltoShade: { value: shows(0xb9c3d0) }
    });
    st.sky = sky;
    st.env = K.envFollower(k, skyO, 0.25, 1);
    st.env(0);
    const sun = new THREE.DirectionalLight(0xffffff, 8);
    sun.position.copy(SUN).multiplyScalar(1000);
    k.scene.add(sun);
    st.sun = sun;

    // --- the land --------------------------------------------------------------------------------
    const worldU = Object.assign({}, mistU, {
      uAlpen: { value: new THREE.Color(0, 0, 0) }, uGlowDir: { value: GLOW_DIR.clone() },
      uAbsorb: { value: new THREE.Vector3(0.6, 0.12, 0.16) }
    });
    st.worldU = worldU;
    const patch = Object.assign({}, WORLD_PATCH, { uniforms: worldU });
    const worldMat = (recv) => k.std({ vertexColors: true, roughness: 0.92, metalness: 0, receiver: recv, patch });
    // (in two meshes over the same vertices: from behind, only the ground near the camera's
    // place is in the picture, not the range)
    const landMat = worldMat(0.3), landGeo = terrainGeo(W);
    const land = [landGeo, landGeo.userData.far].map((g) => {
      const m = new THREE.Mesh(g, landMat);
      m.frustumCulled = false;
      k.scene.add(m);
      return m;
    });

    // --- boulders in the shallows, the drift log ---------------------------------------------------
    const rocks = [];
    const ico = THREE.mergeVertices(new THREE.IcosahedronGeometry(1, 6).deleteAttribute('normal').deleteAttribute('uv'));
    for (let n = 0, tries = 0; n < 40 && tries < 500; tries++) {
      const side = rng() < 0.5 ? -1 : 1;
      const th = side * rng.range(0.3, 1.0), r = rng.range(3.4, 12);
      const x = r * Math.sin(th), z = -r * Math.cos(th);
      const y0 = W.H(x, z);
      if (y0 < -0.9 || W.info.zone === 2) continue;
      const s = rng.range(0.12, 0.45) * (r < 6 ? 0.6 : 1.0);
      const pg = boulder(W, rng, ico, x, y0, z, s);
      rocks.push(pg);
      n++;
    }
    {
      const th = -0.62, r = 6.4;
      const x = r * Math.sin(th), z = -r * Math.cos(th);
      const log = new THREE.CylinderGeometry(0.1, 0.13, 2.8, 9).rotateZ(Math.PI / 2).rotateY(0.5);
      log.deleteAttribute('uv');
      log.translate(x, W.H(x, z) + 0.1, z);
      rocks.push(paint(log, linA(0x9a9184, 0.42), [0, 0, 0]));
    }
    k.scene.add(new THREE.Mesh(K.merge(rocks.map((g) => g.index ? g.toNonIndexed() : g)), worldMat(0.5)));

    // --- the boathouse, its jetty, two rowboats ----------------------------------------------------
    const bh = boathouse(W, k, worldMat(0.1), rng);
    st.windows = bh.windows;

    // --- trees ---------------------------------------------------------------------------------------
    const treeMat = k.std({ color: 0xa8a8a8, vertexColors: true, roughness: 0.95, metalness: 0, side: THREE.DoubleSide, receiver: 0.2, patch });
    const boughMat = k.std({
      vertexColors: true, roughness: 0.9, metalness: 0, side: THREE.DoubleSide, receiver: 0.2, alphaTest: 0.5, alphaToCoverage: k.quality.samples > 0,
      patch: Object.assign({}, TREE_PATCH, { uniforms: Object.assign({ uSunDirW: { value: SUN.clone() } }, mistU) })
    });
    const nearSpruceG = [0, 1].map(() => boughTree(rng, { whorls: 24, per: 8, width: 0.2, base: 0.05, irreg: 0.35, sag: 0.62, lift: 0.34, fan: 0.56, twigs: 64, trunk: 0.013 }));
    const nearLarchG = [0, 1].map(() => boughTree(rng, { whorls: 22, per: 7, width: 0.19, base: 0.1, irreg: 0.55, sag: 0.3, lift: 0.3, fan: 0.54, twigs: 52, trunk: 0.012 }));
    const midSpruceG = boughTree(rng, { whorls: 14, per: 6, width: 0.2, base: 0.05, irreg: 0.35, sag: 0.62, lift: 0.34, fan: 0.6, twigs: 60, trunk: 0.013, segs: 2 });
    const midLarchG = boughTree(rng, { whorls: 13, per: 6, width: 0.19, base: 0.1, irreg: 0.5, sag: 0.3, lift: 0.3, fan: 0.55, twigs: 50, trunk: 0.012, segs: 2 });
    const spruceG = coneTree(rng, { tiers: 12, segs: 11, width: 0.24, tierH: 0.24, base: 0.06, jag: 0.8, droop: 0.35, trunk: 0.02, irreg: 0.25 });
    const larchG = coneTree(rng, { tiers: 16, segs: 7, width: 0.2, tierH: 0.19, base: 0.14, jag: 1.4, droop: 0.1, trunk: 0.018, irreg: 0.7 });
    const SPR = linA(0x35563c, 1.15), LAR = linA(0xe0a033, 0.95);
    const spruces = [], larches = [];
    const tint = (base, v) => new THREE.Color(base[0] * v, base[1] * v * rng.range(0.92, 1.08), base[2] * v);
    const plant = (list, th, r, h, base, wscale = 1) => {
      const x = r * Math.sin(th), z = -r * Math.cos(th);
      const y = W.H(x, z);
      if (W.info.zone !== 2 || y < 0.4) return false;
      if (Math.hypot(x - bh.cx, z - bh.cz) < 9) return false;
      list.push({ p: [x, y - 0.3, z], r: [0, rng() * 6.28, 0], s: [h * wscale * rng.range(0.85, 1.15), h, h * wscale * rng.range(0.85, 1.15)], c: tint(base, rng.range(0.8, 1.15)) });
      return true;
    };
    // the promontory: tall spruces framing the left edge, smaller toward its tip
    for (let n = 0, i = 0; n < 9 && i < 200; i++) if (plant(spruces, rng.range(-1.0, -0.58), rng.range(34, 70), rng.range(12, 20), SPR)) n++;
    for (let n = 0, i = 0; n < 22 && i < 300; i++) {
      const lk = rng() < 0.25;
      if (plant(lk ? larches : spruces, rng.range(-0.58, -0.31), rng.range(50, 160), rng.range(6, 11), lk ? LAR : SPR)) n++;
    }
    // right: three larches on the near bank, more along it, spruces behind the boathouse
    for (let n = 0, i = 0; n < 3 && i < 200; i++) if (plant(larches, rng.range(0.6, 0.82), rng.range(22, 34), rng.range(6, 8.5), LAR)) n++;
    for (let n = 0, i = 0; n < 5 && i < 200; i++) if (plant(larches, rng.range(0.5, 0.64), rng.range(40, 95), rng.range(7, 10), LAR)) n++;
    for (let n = 0, i = 0; n < 10 && i < 300; i++) if (plant(spruces, rng.range(0.36, 0.58), rng.range(105, 230), rng.range(13, 22), SPR)) n++;
    // dwarf pine and bilberry along the water, where the banks would be bare
    const shrubs = [];
    for (let n = 0, i = 0; n < 130 && i < 2500; i++) {
      const side = rng() < 0.5 ? -1 : 1, th = side * rng.range(0.34, 1.0);
      const r = W.shoreR(th) + Math.pow(rng(), 1.6) * 34 + 0.8;
      const x = r * Math.sin(th), z = -r * Math.cos(th), y = W.H(x, z);
      if (W.info.zone !== 2 || y < 0.25 || Math.hypot(x - bh.cx, z - bh.cz) < 8) continue;
      const h = rng.range(0.5, 1.5), w = h * rng.range(2.6, 4.2);
      const base = rng() < 0.34 ? linA(0xb4552c, 0.8) : rng() < 0.5 ? linA(0x9a8436, 0.8) : SPR;
      shrubs.push({ p: [x, y - 0.12 * h, z], r: [0, rng() * 6.28, 0], s: [w, h, w], c: tint(base, rng.range(0.8, 1.25)) });
      n++;
    }
    // the mid-distance woods along both shores
    for (let n = 0, i = 0; n < 320 && i < 6000; i++) {
      const th = rng.range(-1.0, 1.0), r = Math.exp(rng.range(Math.log(140), Math.log(650)));
      const x = r * Math.sin(th), z = -r * Math.cos(th);
      if (W.forestMask(x, z) < 0.36) continue;
      const lk = W.larchMask(x, z) > 0.58 && rng() < 0.6;
      if (plant(lk ? larches : spruces, th, r, rng.range(14, 26), lk ? LAR : SPR)) n++;
    }
    const woods = [];
    const addInst = (geo, list, mat = treeMat) => {
      if (!list.length) return;
      const m = K.instances(k, geo, mat, list, { receiveShadow: false });
      k.scene.add(m);
      woods.push(m);
    };
    // boughs you can count close by, fewer further out, cones past that
    const split = (list, near, mid, cone) => {
      const R = (it) => Math.hypot(it.p[0], it.p[2]);
      const nr = list.filter((it) => R(it) < 105);
      near.forEach((g, i) => addInst(g, nr.filter((_, q) => q % near.length === i), boughMat));
      addInst(mid, list.filter((it) => R(it) >= 105 && R(it) < 250), boughMat);
      addInst(cone, list.filter((it) => R(it) >= 250));
    };
    split(spruces, nearSpruceG, midSpruceG, spruceG);
    split(larches, nearLarchG, midLarchG, larchG);
    const shrubG = boughTree(rng, { whorls: 7, per: 9, width: 0.27, base: 0.02, irreg: 0.45, sag: -0.1, lift: 0.25, fan: 0.55, twigs: 60, trunk: 0.01, segs: 2 });
    addInst(shrubG, shrubs, boughMat);
    // the far forest: impostors turned to the camera
    const far = [];
    const nFar = Math.round(4200 * Math.max(0.5, k.quality.particles));
    for (let n = 0, i = 0; n < nFar && i < 60000; i++) {
      const th = rng.range(-1.02, 1.02), r = Math.exp(rng.range(Math.log(600), Math.log(4800)));
      const x = r * Math.sin(th), z = -r * Math.cos(th);
      const y = W.H(x, z);
      if (W.info.zone !== 2 || W.info.s < 6 || y > W.treeLine(x, z) || W.forestMask(x, z) < 0.38) continue;
      const e = 4;
      const sl = Math.hypot(W.H(x + e, z) - W.H(x - e, z), W.H(x, z + e) - W.H(x, z - e)) / (2 * e);
      if (sl > 0.75) continue;
      const lk = W.larchMask(x, z) > 0.6 && rng() < 0.7;
      const h = rng.range(18, 30);
      far.push({ p: [x, y - 1, z], r: [0, Math.atan2(-x, -z), 0], s: [h * rng.range(0.85, 1.2), h, h], c: tint(lk ? LAR : SPR, rng.range(0.75, 1.15)) });
      n++;
    }
    addInst(impostorGeo(), far);


    // --- the lights of the blue hour -------------------------------------------------------------------
    const glowMat = (round) => k.shader({
      uniforms: { uGlow: { value: new THREE.Color(0, 0, 0) }, uRound: { value: round ? 1 : 0 } },
      head: 'uniform vec3 uGlow;\nuniform float uRound;\n', fragment: GLOW_FRAG,
      transparent: round, additive: round, side: THREE.DoubleSide
    });
    st.glows = [];
    for (const wdw of bh.windows) {
      const m = new THREE.Mesh(wdw, glowMat(false));
      k.scene.add(m);
      st.glows.push({ m, col: lin(0xffb070), base: 2.2, day: lin(0x2a3138, 0.35) });
    }
    {
      // the hut high on the right: on a ledge of the spire group's pedestal
      const th = 0.535, r = 2350;
      const x = r * Math.sin(th), z = -r * Math.cos(th);
      const y = W.H(x, z) + 12;
      const disc = new THREE.Mesh(new THREE.PlaneGeometry(56, 56), glowMat(true));
      disc.position.set(x, y, z);
      disc.lookAt(0, EYE, 0);
      disc.renderOrder = 20;
      k.scene.add(disc);
      st.glows.push({ m: disc, col: lin(0xffa860), base: 5.0, day: new THREE.Color(0, 0, 0) });
    }

    // --- the lake ---------------------------------------------------------------------------------------
    const water = new THREE.Mesh(waterGeo([[-TH, TH, 120, 7000]], W.H), null);
    water.frustumCulled = false;
    water.renderOrder = 5;
    const scale = k.quality.mirror ? Math.min(1, k.quality.mirror * 1.6) : 0.5;
    const pm = K.planarMirror(k, water, { normal: new THREE.Vector3(0, 1, 0), scale, every: 2, follow: true });
    const waterU = Object.assign({}, pm.uniforms, mistU, {
      uShallow: { value: shows(0x2f7f78) }, uDeep: { value: shows(0x15394a) }, uSkyRefl: { value: shows(0x9cb8d0) },
      uWave: { value: new THREE.Vector4(1.1, 0.07, 0.35, 0.035) },
      uPaw: { value: new THREE.Vector4(0.018, 0.12, 1.0, 0.22) }
    });
    water.material = k.shader({ uniforms: waterU, fragmentHead: pm.glsl + WATER_HEAD, fragment: WATER_FRAG, transparent: true, depthWrite: false });
    k.scene.add(water);

    // --- the rest of the circle -------------------------------------------------------------------------
    // Built when a camera first leaves its place or turns that far, which most never do:
    // it takes a fifth of the front's own time. A few milliseconds of it a redraw while
    // the viewer sets out, the rest at once if they are there before it is.
    let back = null, job = null;
    const build = (budget) => {
      if (!job) job = landBehind(k, W, {
        TH, EYE, SEED, front: landGeo, landMat, woodMat: worldMat(0.1), treeMat, boughMat,
        groundColour, boulder, paint, boxG, linA, SPR, LAR,
        trees: { nearSpruceG, nearLarchG, midSpruceG, midLarchG, spruceG, larchG, far: impostorGeo() },
        shrubG
      });
      const until = performance.now() + budget;
      let step;
      do step = job.next(); while (!step.done && performance.now() < until);
      if (!step.done) return;
      back = step.value;
      const front = water.geometry;
      water.geometry = K.merge([front, waterGeo(back.coves.map(([from, to]) => [from, to, 16, 20]), back.H)]);
      front.dispose();
      st.glows.push({ m: back.window(glowMat(false)), col: lin(0xffb070), base: 2.2, day: lin(0x2a3138, 0.35) });
      light(st, k.U.uNight.value);
    };
    // Which part of the circle this camera (the picture's, or the lake's mirror) looks
    // at: the land is drawn without Three's own culling (it stands all round the camera),
    // and a lake out of sight would still have its reflection drawn. The mirror's camera
    // has no say about the lake, which hides itself from its own reflection.
    const place = new THREE.Vector3(0, EYE, 0), circle = around(TH), landAt = [wedge(-TH, TH, 6, 3), wedge(-TH, TH, 8000, 1700, NEAR)], woodsAt = wedge(-TH - 0.12, TH + 0.12, 8000, 1700, NEAR), lakeAt = [wedge(-TH, TH, 8000, 0, 2.4), ...circle.coves];
    k.scene.onBeforeRender = (r, sc, cam) => {
      const seen = inView(cam), sectors = circle.sectors.map(seen);
      if (!back && cam === k.camera) {
        if (sectors.some(Boolean)) build(Infinity);
        else if (cam.position.distanceTo(place) > 0.01) build(8);
      }
      if (back) back.show(sectors, seen);
      land.forEach((m, i) => { m.visible = seen(landAt[i]); });
      const front = seen(woodsAt);
      woods.forEach((m) => { m.visible = front; });
      if (cam === k.camera) water.visible = lakeAt.some(seen);
    };
    st.waterU = waterU;
    st.mistU = mistU;
    st.day = {
      shallow: shows(0x2f7f78), deep: shows(0x15394a), skyRefl: shows(0x9cb8d0), mist: shows(0xb9c8d8),
      shallowN: shows(0x1d4a52, 0.25), deepN: shows(0x13253a, 0.25), skyReflN: shows(0x3a4a6c, 0.25), mistN: shows(0x6a7590, 0.25),
      dusk: shows(0xc89078, 0.25), alpen: lin(0xf2a38a), altoLit: shows(0xfff0dc), altoShade: shows(0xb9c2d8),
      altoLitN: shows(0xc49aa0, 0.25), altoShadeN: shows(0x404866, 0.25)
    };
    return st;
  },

  update(k, st, t, look) {
    const n = look.night, key = look.key, E = look.exposure;
    const comp = (0.65 + 0.35 * E) / E;
    const lift = 1 + (comp - 1) * n;
    const D = st.day;
    // the sun is down at the blue hour; what is left is the sky
    st.sun.color.setRGB(1.0, 0.56, 0.27);
    st.sun.intensity = 17.5 * (0.72 + 0.28 * key) * (1 - n);
    if (st.env(n)) k.renderer.resetState();
    k.scene.environmentIntensity = (0.68 + 0.2 * (1 - key)) * (1 - n) + 1.0 * n;
    const U = st.sky.mesh.material.uniforms;
    U.uSkySunCol.value.setRGB(1.0, 0.94, 0.82).multiplyScalar(0.3 * (1 - n));
    U.uVenus.value.setRGB(0.20, 0.07, 0.05).multiplyScalar(1 - n);
    U.uDusk.value.copy(D.dusk).sub(U.uHorizonN.value).multiplyScalar(n);
    U.uAltoLit.value.copy(D.altoLit).lerp(D.altoLitN, n);
    U.uAltoShade.value.copy(D.altoShade).lerp(D.altoShadeN, n);
    // aerial perspective toward the horizon's colour
    const hz = new THREE.Color().copy(U.uHorizon.value).lerp(U.uHorizonN.value, n);
    k.fog({ density: 6e-5, falloff: 1 / 1800, base: 0, max: 0.85, color: hz, sun: new THREE.Color(0, 0, 0), sunDir: SUN });
    st.mistU.uMistCol.value.copy(D.mist).lerp(D.mistN, n);
    // the alpenglow: summits catching the last light, fading with the hour
    st.worldU.uAlpen.value.copy(D.alpen).multiplyScalar(0.55 * n * (1.2 - 0.5 * n) * lift);
    st.waterU.uShallow.value.copy(D.shallow).lerp(D.shallowN, n);
    st.waterU.uDeep.value.copy(D.deep).lerp(D.deepN, n);
    st.waterU.uSkyRefl.value.copy(D.skyRefl).lerp(D.skyReflN, n);
    light(st, n);
  }
};

// The windows and the hut's light, for the hour.
function light(st, n) {
  const on = sstep(0.3, 0.85, n);
  for (const g of st.glows) {
    g.m.material.uniforms.uGlow.value.copy(g.day).multiplyScalar(1 - on).add(g.col.clone().multiplyScalar(g.base * on));
  }
}

// The boathouse on stilts at the water's edge, its long side to the camera,
// the boat door at the lake end; a jetty along its front and two rowboats.
function boathouse(W, k, mat, rng) {
  const th = 0.462, r0 = W.shoreR(th);
  const cx = r0 * Math.sin(th), cz = -r0 * Math.cos(th);
  const toCam = new THREE.Vector2(-cx, -cz).normalize();
  const rot = Math.atan2(toCam.x, toCam.y);
  const WOOD = linA(0x8d877c, 0.5), DARK = linA(0x3a342e, 0.4), ROOF = linA(0x4a4038, 0.32), DOOR = linA(0x15130f, 0.3);
  const WD = [0, 1, 0];
  const parts = [];
  for (const px of [-3.8, -1.3, 1.3, 3.8]) for (const pz of [-2.3, 2.3]) parts.push(boxG(0.24, 3.0, 0.24, px, -2.0, pz, DARK, WD));
  parts.push(boxG(8.6, 0.22, 5.3, 0, 0.95, 0, DARK, WD));
  parts.push(boxG(8.0, 2.7, 4.8, 0, 1.17, 0, WOOD, WD));
  parts.push(boxG(0.08, 2.1, 3.0, -4.02, 1.17, 0, DOOR));
  // gable ends and the roof
  const gable = (x) => {
    const g = new THREE.BufferGeometry();
    const P = [x, 3.87, -2.4, x, 3.87, 2.4, x, 5.55, 0];
    if (x > 0) P.splice(0, 6, x, 3.87, 2.4, x, 3.87, -2.4);
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.computeVertexNormals();
    return paint(g, WOOD, WD);
  };
  parts.push(gable(-4.0), gable(4.0));
  const pitch = Math.atan2(1.75, 2.45);
  for (const s of [-1, 1]) {
    const slab = new THREE.BoxGeometry(8.9, 0.14, 3.25);
    slab.rotateX(s * pitch);
    slab.translate(0, 4.72, s * 1.32);
    parts.push(paint(slab, ROOF));
  }
  // a veranda along the front with its rail, the jetty beyond it
  parts.push(boxG(6.0, 0.14, 1.1, 0.6, 1.0, 2.95, WOOD, WD));
  parts.push(boxG(6.0, 0.08, 0.08, 0.6, 2.0, 3.45, WOOD));
  for (const px of [-2.3, 0.6, 3.5]) parts.push(boxG(0.08, 1.0, 0.08, px, 1.0, 3.45, WOOD));
  parts.push(boxG(13.0, 0.12, 1.3, -7.0, 0.55, 4.5, WOOD, WD));
  for (let px = -13; px <= -1; px += 2.4) for (const pz of [3.95, 5.05]) parts.push(boxG(0.16, 2.2, 0.16, px, -1.6, pz, DARK));
  // rowboats: half shells with a dark floor
  const boat = (x, z, a, rgb) => {
    const hull = new THREE.SphereGeometry(1, 14, 5, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
    hull.scale(2.0, 0.42, 0.62).rotateY(a).translate(x, 0.28, z);
    const floor = new THREE.CircleGeometry(1, 14).rotateX(-Math.PI / 2).scale(1.9, 1, 0.56).rotateY(a).translate(x, 0.22, z);
    return [paint(hull, rgb), paint(floor, linA(0x2a241e, 0.4), WD)];
  };
  parts.push(...boat(-12.2, 6.3, 0.15, linA(0x7a3a2a, 0.5)), ...boat(-6.0, 1.0, -0.1, linA(0x4a6a78, 0.5)));
  const g = K.merge(parts.map((p) => p.index ? p.toNonIndexed() : p));
  g.rotateY(rot);
  g.translate(cx, 0, cz);
  k.scene.add(new THREE.Mesh(g, mat));
  // the two windows on the long side (lit at dusk)
  const windows = [-1.4, 1.7].map((wx) => {
    const q = new THREE.PlaneGeometry(0.75, 0.85);
    q.translate(wx, 2.45, 2.43);
    q.rotateY(rot);
    q.translate(cx, 0, cz);
    return q;
  });
  return { cx, cz, windows };
}
