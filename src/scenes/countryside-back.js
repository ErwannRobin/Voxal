// countryside-back.js — the part of "Countryside" that the usual picture never shows:
// the 230 degrees beside and behind the camera, for a viewer who walks round an avatar.
//
// The meadow goes on under the camera and over the knoll's far side; olives stand on its
// flank, a file of cypresses leads down it, and across the valley a stone chapel has a
// rise to itself, with fields and the same ridges all round. It is the front's own land
// carried on (countryside.js: the same height, colours, materials and tree shapes) with
// about a quarter of its vertices, for it is seen less often. It has no shader of its own,
// so the first look compiles nothing.
//
// It must cost the front nothing: a mesh round the camera is always "in view" for
// Three's own test (its bounding sphere holds the camera), so everything here stands
// in four sectors, each shown only while its wedge of the circle is in the picture.

import { THREE } from './engine.js';
import * as K from './kit.js';

const TAU = Math.PI * 2;
const SECTORS = 4, FINE = 52;           // sectors, and columns in each where the land is far
const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// --- what a camera sees --------------------------------------------------------------------
// A test for a camera: is any of a convex body (its corners) in the picture? The four
// sides of the frustum, and the plane through the eye.
export function inView(cam) {
  const planes = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)).planes.slice(0, 4);
  const eye = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
  planes.push(new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld), eye));
  return (corners) => planes.every((p) => corners.some((c) => p.distanceToPoint(c) > 0));
}

// The corners of a wedge of the circle, azimuths a0..a1 (under half a turn). How low and
// how high it reaches grows with the distance (metres over the valley's floor, which the
// eye on its knoll is 30 m above): as deep and as high at the camera's feet as at the
// ridges, it would reach into every picture that is pitched at all.
// `r0`: how near it begins.
export function wedge(a0, a1, eye, r0 = 0.6) {
  const out = [], bulge = 1 / Math.cos((a1 - a0) / 4), mid = (a0 + a1) / 2;
  for (const [r, lo, hi] of [[r0, eye - 1.6 - r0 * 0.3, eye + 0.3 + r0 * 0.5], [15, eye - 6, eye + 8], [60, 8, 56], [250, -20, 90], [24000, -20, 2000]]) {
    if (r < r0) continue;
    for (const [a, f] of [[a0, 1], [(a0 + mid) / 2, bulge], [mid, bulge], [(mid + a1) / 2, bulge], [a1, 1]]) {
      for (const y of [lo, hi]) out.push(new THREE.Vector3(r * f * Math.sin(a), y, -r * f * Math.cos(a)));
    }
  }
  return out;
}

// Where each sector is, before any of it is built.
export function around(TH, eye) {
  const width = (TAU - 2 * TH) / SECTORS;
  return Array.from({ length: SECTORS }, (_, q) => wedge(TH + q * width, TH + (q + 1) * width, eye));
}

// A generator: it can be built a few milliseconds at a time while a viewer starts to
// walk, and returns the land when it is done.
export function* landBehind(k, W, M) {
  const { TH, SUN, CAM_Y } = M, FROM = TH, TO = TAU - TH, WIDTH = (TO - FROM) / SECTORS;
  // (its own random numbers: the front keeps the ones it had)
  const rng = k.rng(M.SEED + 318);
  const at = (th, r) => [r * Math.sin(th), -r * Math.cos(th)];

  // --- the ground: rings of the front's, one in two or three of them, and fewer
  // columns near the camera ---
  const { rings, NJ } = M.front.userData, fa = M.front.attributes;
  const pick = [];
  for (let i = 0; i < rings.length; i += rings[i] < 260 ? 2 : 3) pick.push(i);
  if (pick[pick.length - 1] !== rings.length - 1) pick.push(rings.length - 1);
  const cols = SECTORS * FINE;
  const strideAt = (r) => r < 7 ? 4 : r < 30 ? 2 : 1;
  const pos = [], nor = [], col = [], mat = [], hidden = [];
  const add = (x, y, z, n, c, m) => { pos.push(x, y, z); nor.push(...n); col.push(...c); mat.push(...m); return pos.length / 3 - 1; };
  // the front's edges, vertex for vertex, and its first ring for the ground underfoot
  const front = (o) => add(...[fa.position, fa.normal, fa.color, fa.aMat].flatMap((a, i) => {
    const v = Array.from(a.array.subarray(o * a.itemSize, (o + 1) * a.itemSize));
    return i ? [v] : v;
  }));
  const edges = [NJ - 1, 0].map((j) => rings.map((_, i) => ({ v: front(i * NJ + j), u: i })));
  // A vertex under the highest slope seen so far along its azimuth is behind a crest,
  // also for a viewer who looks from above (1 m higher at most).
  const eye = CAM_Y + 1.3, top = new Float32Array(cols + 1).fill(-1e9);
  const ring = [], heights = [];
  for (const i of pick) {
    const r = rings[i], row = [];
    for (let j = 0; j <= cols; j += strideAt(r)) row.push(W.H(...at(FROM + (TO - FROM) * j / cols, r)));
    heights.push(row);
    yield;
  }
  // The normal and the hollows from the neighbours in the grid: asking the land for them
  // at each vertex, as in front, took most of the build. Near the camera, where the grid is
  // finer than a hollow, it is asked.
  const across = new THREE.Vector3(), out = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < pick.length; i++) {
    const r = rings[pick[i]], m = strideAt(r), row = [], Y = heights[i];
    const i0 = Math.max(0, i - 1), i1 = Math.min(pick.length - 1, i + 1), r0 = rings[pick[i0]], r1 = rings[pick[i1]];
    const near = (q, j) => heights[q][Math.round(j / strideAt(rings[pick[q]]))], step = (TO - FROM) * m / cols * r;
    for (let j = 0; j <= cols; j += m) {
      const side = j === 0 ? 0 : j === cols ? 1 : -1;
      if (side >= 0) { row.push({ v: edges[side][pick[i]].v, u: j }); continue; }
      const th = FROM + (TO - FROM) * j / cols, s = Math.sin(th), c = Math.cos(th), x = r * s, z = -r * c;
      const y = Y[j / m], l = Y[j / m - 1], g = Y[j / m + 1], a = near(i0, j), b = near(i1, j);
      across.set(c * 2 * step, g - l, s * 2 * step);
      out.set(s * (r1 - r0), b - a, -c * (r1 - r0));
      n.crossVectors(across, out).normalize();
      const d = Math.max((r1 - r0) / 2, 1e-3), lap = (l + g - 2 * y) / (step * step) + (i0 < i && i < i1 ? (a + b - 2 * y) / (d * d) : 0);
      const look = r < 30 ? M.groundAt(x, z, r) : M.groundLook(x, z, n.y, lap * Math.max(1.5, r * 0.02));
      const v = add(x, y, z, (look.nv || n).toArray(), look.c, look.m), slope = (y - eye) / r;
      hidden[v] = slope < top[j] - 0.003;
      top[j] = Math.max(top[j], slope);
      row.push({ v, u: j });
    }
    ring.push(row);
    yield;
  }
  const g0 = M.groundAt(0, 0, 0.01);
  const centre = add(0, g0.y, 0, g0.nv.toArray(), g0.c, g0.m);

  // Triangles between two rows of vertices that need not have the same number.
  const zip = (out, A, B) => {
    const face = (a, b, c) => { if (!(hidden[a] && hidden[b] && hidden[c])) out.push(a, b, c); };
    let a = 0, b = 0;
    while (a < A.length - 1 || b < B.length - 1) {
      const first = b === B.length - 1 || (a < A.length - 1 && A[a + 1].u <= B[b + 1].u);
      face(A[a].v, first ? A[a + 1].v : B[b + 1].v, B[b].v);
      if (first) a++; else b++;
    }
  };
  const parts = Array.from({ length: SECTORS }, () => []), disc = [];
  for (let i = 0; i < ring.length - 1; i++) {
    for (let q = 0; q < SECTORS; q++) {
      const inside = (row) => row.filter((p) => p.u >= q * FINE && p.u <= (q + 1) * FINE);
      zip(parts[q], inside(ring[i]), inside(ring[i + 1]));
    }
    // the front's rings that were left out here, along its two edges: slivers, so that
    // the two lands share every vertex there
    for (const [q, side] of [[0, 0], [SECTORS - 1, 1]]) {
      for (let m = pick[i]; m + 2 <= pick[i + 1]; m++) {
        const t = [edges[side][pick[i]].v, edges[side][m + 1].v, edges[side][m + 2].v];
        parts[q].push(...t, t[0], t[2], t[1]);
      }
    }
  }
  {
    const inner = [];
    for (let j = 0; j < NJ; j++) inner.push(front(j));
    const round = inner.concat(ring[0].map((p) => p.v));
    round.forEach((v, i) => disc.push(centre, round[(i + 1) % round.length], v));
  }
  yield;
  const attributes = { position: [pos, 3], normal: [nor, 3], color: [col, 3], aMat: [mat, 4] };
  for (const [name, [data, size]] of Object.entries(attributes)) attributes[name] = new THREE.Float32BufferAttribute(data, size);
  const ground = (index, group) => {
    const g = new THREE.BufferGeometry();
    for (const [name, a] of Object.entries(attributes)) g.setAttribute(name, a);
    g.setIndex(new THREE.Uint32BufferAttribute(index, 1));
    return mesh(g, M.worldMat, group);
  };
  const mesh = (g, material, group) => {
    const m = new THREE.Mesh(g, material);
    m.frustumCulled = false;
    m.receiveShadow = material !== M.leafMat;    // (as in front: the same shaders)
    group.add(m);
    return m;
  };
  const sectors = parts.map((index) => {
    const group = new THREE.Group();
    ground(index, group);
    group.visible = false;
    k.scene.add(group);
    return group;
  });
  const underfoot = ground(disc, k.scene);
  underfoot.visible = false;
  const underfootAt = Array.from({ length: 8 }, (_, i) => { const [x, z] = at(i * TAU / 8, 1.1); return new THREE.Vector3(x, g0.y, z); });
  yield;

  // --- what stands on it ---
  const each = (make) => sectors.map(make);
  const things = each(() => []), grass = each(() => M.cards(rng)), glows = each(() => []);
  const leaf = each(() => ({ P: [], N: [], C: [], A: [], I: [] })), shades = each(() => ({ pos: [], nor: [], col: [], mat: [], I: [] }));
  const sectorOf = (x, z) => { const th = Math.atan2(x, -z); return Math.min(SECTORS - 1, Math.max(0, Math.floor(((th < 0 ? th + TAU : th) - FROM) / WIDTH))); };

  // The front's shadow map does not reach here. A long evening shadow is the land once
  // more, a hand above itself and darker: a strip from the foot of what throws it, as
  // wide at each step as that thing is at the height whose shadow falls there.
  const away = new THREE.Vector2(-SUN.x, -SUN.z).normalize(), drop = SUN.y / Math.hypot(SUN.x, SUN.z);
  const ACROSS = [-1.5, -0.75, 0, 0.75, 1.5];
  const shade = (x, z, h, half, step = h / 7) => {
    const s = shades[sectorOf(x, z)], y0 = W.H(x, z);
    let rows = 0;
    for (let d = 0; d < h * 6; d += step) {
      const cx = x + away.x * d, cz = z + away.y * d, up = W.H(cx, cz) - y0 + d * drop, t = up / h;
      const w = t < 1 ? Math.max(half(Math.max(0, t)), 0.05) + d * 0.008 : 0.05;
      for (const a of ACROSS) {
        const px = cx - away.y * a * w, pz = cz + away.x * a * w, r = Math.hypot(px, pz), g = M.groundAt(px, pz, r);
        s.pos.push(px, g.y + 0.05 + r * 0.0012, pz); s.nor.push(...g.nv.toArray()); s.col.push(...g.c);
        s.mat.push(g.m[0], g.m[1], g.m[2], g.m[3], Math.abs(a) < 1 && t < 1 ? 1 : 0);
      }
      if (rows++) {
        const o = s.pos.length / 3 - ACROSS.length * 2;
        for (let i = 0; i < ACROSS.length - 1; i++) { const a = o + i, b = a + ACROSS.length; s.I.push(a, a + 1, b, a + 1, b + 1, b); }
      }
      if (t >= 1) break;
    }
  };
  const flame = (h, w = 0.085) => (t) => h * w * 0.9 * (t < 0.24 ? 0.85 : Math.pow(1 - (t - 0.24) / 0.76, 0.92));
  const cypress = (x, z, h, w) => {
    M.cypressAt(rng, things[sectorOf(x, z)], x, z, h, w);
    if (Math.hypot(x, z) < 400) shade(x, z, h, flame(h, w));
  };

  // a file of cypresses down the knoll's flank
  for (let i = 0; i < 7; i++) {
    const [x, z] = at(2.24 + i * 0.07 + rng.range(-0.012, 0.012), 27 + i * 10 + rng.range(-1.5, 1.5));
    cypress(x, z, rng.range(11, 15));
    yield;
  }
  // the chapel, and the cypresses that keep it company
  const { x: hx, z: hz } = M.CHAPEL, turn = Math.atan2(-hx, -hz) - 0.5;
  things[sectorOf(hx, hz)].push(chapel(M, hx, W.H(hx, hz), hz, turn));
  shade(hx, hz, 9.5, () => 4.6);
  for (const [u, v, h] of [[-9.5, -2, 15], [-12, 2.5, 13], [-8.5, -7, 14], [9, -5, 15.5], [11.5, -1, 12.5]]) {
    cypress(hx + u * Math.cos(turn) + v * Math.sin(turn), hz - u * Math.sin(turn) + v * Math.cos(turn), h);
    yield;
  }
  // olives on the left flank, and one on the other side
  for (const [th, r, sc] of [[-1.62, 27, 1.05], [-1.86, 36, 1.15], [-2.12, 18, 0.95], [-1.72, 46, 1.1], [1.64, 17, 1.0]]) {
    const [x, z] = at(th, r), q = sectorOf(x, z);
    yield* olive(k, W, M, rng, x, z, sc, things[q], leaf[q]);
    shade(x, z, 3.7 * sc, (t) => 2.1 * sc * (t < 0.35 ? 0.16 : Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.68) / 0.36, 2)))), 0.5);
    yield;
  }
  // oaks, pairs of cypresses and farms out in the fields
  for (const [th, r, s] of [[1.5, 330, 6], [2.55, 420, 6.5], [-2.75, 360, 5.5], [-1.5, 520, 7], [3.05, 620, 7]]) M.oakAt(rng, things[sectorOf(...at(th, r))], ...at(th, r), s);
  yield;
  for (const [th, r] of [[1.36, 760], [1.95, 540], [2.8, 900], [-2.35, 640], [-1.4, 1150], [2.3, 1500], [-2.9, 1450]]) {
    const [x, z] = at(th, r);
    cypress(x, z, rng.range(14, 18), 0.1);
    cypress(x + rng.range(5, 9), z + rng.range(-4, 4), rng.range(12, 17), 0.1);
    yield;
  }
  for (const [th, r] of [[1.42, 1300], [1.98, 556], [2.62, 1250], [-2.38, 655], [-1.75, 1400], [3.0, 2200], [2.2, 3100], [-2.7, 3000]]) {
    const [x, z] = at(th, r), y = W.H(x, z), n = 1 - 9 / r;
    things[sectorOf(x, z)].push(M.farmGeo(x, y, z, rng() * Math.PI));
    glows[sectorOf(x, z)].push({ p: [x * n, y + 3, z * n], size: Math.max(7, r * 0.011), kind: 1, gain: 6.0, phase: 0, period: 1 });
  }
  yield;

  // --- grass and flowers: the front's two corners go on in loose drifts ---
  // (none leans into a picture of the front, a turned phone's included)
  const EDGE = TH + 0.02;
  for (let i = 0; i < 230; i++) {
    const th = rng.range(EDGE, TAU - EDGE), r = 2.4 + 9 * Math.pow(rng(), 1.3), [x, z] = at(th, r);
    if (W.N.fbm(x / 2.6 + 3, z / 2.6 + 8, 2) < 0.5) continue;
    const { blade } = grass[sectorOf(x, z)], y = W.H(x, z) - 0.03, h = rng.range(0.28, 0.6), ph = rng() * 6.28;
    const c = M.mixA(M.GR, M.GD, sstep(0.25, 0.85, rng()));
    for (let b = rng.int(4, 7); b > 0; b--) {
      blade(x + rng.range(-0.15, 0.15), y, z + rng.range(-0.15, 0.15), h * rng.range(0.55, 1.15), rng.range(0.013, 0.023),
        rng.range(0.25, 0.85), rng() * TAU, ph + rng.range(-0.4, 0.4), M.mixA(c, M.GD, rng() * 0.3));
    }
  }
  yield;
  for (let i = 0; i < 130; i++) {
    const th = rng.range(EDGE, TAU - EDGE), r = 2.6 + 12 * Math.pow(rng(), 1.4), [x, z] = at(th, r);
    if (W.N.fbm(x / 2.6 + 3, z / 2.6 + 8, 2) < 0.49) continue;
    grass[sectorOf(x, z)].cup(x, W.H(x, z) + rng.range(0.26, 0.54), z, rng.range(0.034, 0.05), M.mulA(M.POP, rng.range(0.85, 1.15)), rng() * 6.28, -th);
  }
  yield;

  const dark = [];
  for (let q = 0; q < SECTORS; q++) {
    if (things[q].length) mesh(K.merge(things[q]), M.worldMat, sectors[q]);
    if (leaf[q].I.length) mesh(M.leafGeo(leaf[q]), M.leafMat, sectors[q]);
    const g = grass[q].geometry();
    if (g.attributes.position.count) mesh(g, M.cardMat, sectors[q]);
    if (glows[q].length) mesh(M.glowGeo(glows[q]), M.glowMat, sectors[q]).renderOrder = 20;
    const s = shades[q];
    if (s.I.length) {
      const sg = new THREE.BufferGeometry(), n = s.pos.length / 3;
      for (const [name, data] of [['position', s.pos], ['normal', s.nor], ['color', s.col]]) sg.setAttribute(name, new THREE.Float32BufferAttribute(data, 3));
      const m = new THREE.BufferAttribute(new Float32Array(n * 4), 4);
      for (let i = 0; i < n; i++) for (let c = 0; c < 4; c++) m.array[i * 4 + c] = s.mat[i * 5 + c];
      sg.setAttribute('aMat', m);
      sg.setIndex(s.I);
      mesh(sg, M.worldMat, sectors[q]);
      dark.push({ m, s });
    }
    yield;
  }

  let hour = -1;
  return {
    // The shadows go with the sun.
    dusk(night) {
      if (Math.abs(night - hour) < 0.02) return;
      hour = night;
      for (const { m, s } of dark) {
        for (let i = 0; i < m.count; i++) m.array[i * 4 + 3] = s.mat[i * 5 + 3] * (1 - s.mat[i * 5 + 4] * 0.62 * (1 - night));
        m.needsUpdate = true;
      }
    },
    // `inPicture`: which sectors are
    show(inPicture, seen) {
      sectors.forEach((group, q) => { group.visible = inPicture[q]; });
      underfoot.visible = seen(underfootAt);
    }
  };
}

// An olive as the front's, with fewer clumps: a short twisted trunk, limbs, each holding
// its own mass of silver-green tufts.
function* olive(k, W, M, rng, x, z, sc, out, leaf) {
  const { paint, limbGeo, clumpGeo, leafCards, foliage, linA, mulA } = M, WOOD = [3, 0, 0, 0];
  const y = W.H(x, z), t1 = [x + 0.25 * sc, y + 1.1 * sc, z - 0.15], a0 = rng() * TAU;
  out.push(paint(limbGeo([x, y - 0.3, z], t1, 0.26 * sc, 0.19 * sc, [0.18, 0, 0.1], 8, 5), M.OBARK, WOOD));
  for (let m = 0; m < 4; m++) {
    const a = a0 + m / 4 * TAU + rng.range(-0.4, 0.4), rr = rng.range(0.9, 1.5) * sc, mr = rng.range(0.95, 1.25) * sc;
    const mc = [x + Math.cos(a) * rr, y + rng.range(2.3, 3.1) * sc, z + Math.sin(a) * rr * 0.9];
    out.push(paint(limbGeo(t1, [mc[0], mc[1] - 0.5 * sc, mc[2]], 0.13 * sc, 0.05 * sc, [0, 0.25, 0], 6, 3), M.OBARK, WOOD));
    for (let i = 0; i < 5; i++) {
      const b = rng() * TAU, q = Math.sqrt(rng()) * 0.8, s2 = rng.range(0.5, 0.72) * sc;
      const c = [mc[0] + Math.cos(b) * q * mr, mc[1] + rng.range(-0.35, 0.45) * mr * (1 - 0.5 * q), mc[2] + Math.sin(b) * q * mr];
      const g = clumpGeo(...c, s2 * 0.8, s2 * 0.58, s2 * 0.8, 1, W.N3, rng() * 40, mc, [mr, mr * 0.7, mr], 0.5, 0.45);
      leafCards(leaf, rng, c, [s2 * 1.1, s2 * 0.85, s2 * 1.1], Math.round(40 * Math.max(0.5, k.quality.particles)), 0.5 * sc,
        linA(0x72804f, 0.66), linA(0x9aa584, 0.74), 1, mc, [mr * 1.1, mr * 0.8, mr * 1.1], 0.5);
      out.push(foliage(g, mulA(M.OLV, 0.42), 0.16, (P) => 0.35 + 0.65 * sstep(0.2, 0.95, Math.hypot((P[0] - mc[0]) / mr, (P[1] - mc[1]) / (mr * 0.7), (P[2] - mc[2]) / mr)), 0.25));
    }
    yield;
  }
}

// A small stone chapel under one gabled roof: a door, a round window, a bell in its
// little arch. Its front is +z before it is turned.
function chapel(M, x, y, z, turn) {
  const { paint, wallBox, STONE, ROOF, linA, mulA } = M, PLAIN = [5, 0, 0, 0];
  const PALE = mulA(STONE, 1.12), DARK = linA(0x241c16, 0.4), W2 = 3.6, D2 = 6, EAVE = 5.6, RIDGE = 8.4;
  const parts = [wallBox(W2 * 2, EAVE + 3, D2 * 2, 0, -3, 0, STONE, false)];
  for (const s of [1, -1]) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-W2 * s, EAVE, D2 * s, W2 * s, EAVE, D2 * s, 0, RIDGE, D2 * s], 3));
    g.computeVertexNormals();
    parts.push(paint(g, STONE, PLAIN));
    const slab = new THREE.BoxGeometry(Math.hypot(W2 + 0.5, RIDGE - EAVE + 0.35), 0.22, D2 * 2 + 0.7);
    slab.rotateZ(-s * Math.atan2(RIDGE - EAVE, W2)).translate(s * (W2 + 0.4) / 2, (EAVE + RIDGE) / 2 + 0.1, 0);
    parts.push(paint(slab, ROOF, [6, 0, 0, 0]));
  }
  const box = (w, h, d, px, py, pz, c) => parts.push(paint(K.boxAt(w, h, d, px, py, pz), c, PLAIN));
  const round = (r, px, py, pz, c) => parts.push(paint(new THREE.CylinderGeometry(r, r, 0.12, 20).rotateX(Math.PI / 2).translate(px, py, pz), c, PLAIN));
  for (const s of [-1, 1]) box(0.7, EAVE + 3.1, 0.35, s * (W2 - 0.3), -3, D2 + 0.1, PALE);
  box(2.4, 3.4, 0.2, 0, 0, D2 + 0.06, PALE); box(1.5, 2.7, 0.2, 0, 0, D2 + 0.14, DARK);
  round(0.95, 0, 5.3, D2 + 0.04, PALE); round(0.65, 0, 5.3, D2 + 0.1, DARK);
  // the bell's arch on the ridge
  for (const s of [-1, 1]) box(0.4, 1.7, 0.6, s * 0.65, RIDGE - 0.3, D2 - 0.6, PALE);
  box(1.8, 0.4, 0.75, 0, RIDGE + 1.4, D2 - 0.6, PALE); box(0.5, 0.55, 0.4, 0, RIDGE + 0.6, D2 - 0.6, DARK);
  return K.merge(parts).rotateY(turn).translate(x, y, z);
}
