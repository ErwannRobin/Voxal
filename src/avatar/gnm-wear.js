// Hair, clothes and what is worn on the head, for the natural 3D head
// (gnm-head.js) and its animated-film sister: the same hair (hair.js), cloth
// (wear.js) and props (props.js) as the drawn heads, made to the GNM head's own
// surface and lit like it.
import * as THREE from '../assets/three/three.min.js';
import { mix, smooth, outside, bodyField, gradient } from './shape.js';
import { growHair, hairGeometry, hairline, createSwing } from './hair.js';
import { dressBody, collarParts, clothAt } from './wear.js';
import { props } from './props.js';
import { strandMaterial, rigged } from './gnm-shading.js';
import { readHair, growLike } from './photo-locks.js';
import { depthsOf, sheetsOf, behindOf, onSheet, skullOn, capMesh, locksOn, onDisc, toDisc, discAt, distance, BOX, MID as CAP_MID } from './photo-hair.js';

const MID = [0, 0.300, -0.004], CHEST = [0, -0.02, -0.012], EYES_UP = 0.024;   // this head's eyes over a drawn one's

// A surface seen from a point, as a distance in every direction: made from
// points on it, smooth between them.
function shell(mid, U, V) {
  const R = new Float32Array(U * V);
  const at = (x, y, z) => { const l = Math.hypot(x, y, z) || 1e-6; return [(Math.atan2(x, z) / (2 * Math.PI) + 0.5) * U, (Math.asin(y / l) / Math.PI + 0.5) * (V - 1), l]; };
  const get = (u, v) => {
    const i = Math.floor(u), j = Math.min(V - 2, Math.floor(v)), a = u - i, b = v - j, p = ((i % U) + U) % U, q = (p + 1) % U;
    return mix(mix(R[j * U + p], R[j * U + q], a), mix(R[(j + 1) * U + p], R[(j + 1) * U + q], a), b);
  };
  return {
    R,
    put(x, y, z, more = 0) { const [u, v, l] = at(x - mid[0], y - mid[1], z - mid[2]), i = Math.round(u) % U, j = Math.round(v); R[j * U + i] = Math.max(R[j * U + i], l + more); },
    // Empty places take their neighbours', then all are eased.
    close(turns) {
      for (let k = 0; k < 24; k++) { let left = 0; const c = R.slice(); for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) if (!c[j * U + i]) { let s = 0, n = 0; for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const w = j + b < 0 || j + b >= V ? 0 : c[(j + b) * U + (i + a + U) % U]; if (w) { s += w; n++; } } if (n) R[j * U + i] = s / n; else left++; } if (!left) break; }
      for (let k = 0; k < turns; k++) { const c = R.slice(); for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) R[j * U + i] = c[j * U + i] * 0.4 + 0.15 * (c[j * U + (i + 1) % U] + c[j * U + (i + U - 1) % U] + c[Math.min(V - 1, j + 1) * U + i] + c[Math.max(0, j - 1) * U + i]); }
    },
    far(x, y, z) { const [u, v] = at(x - mid[0], y - mid[1], z - mid[2]); return get(u, v); },
    field: (x, y, z) => { const [u, v, l] = at(x - mid[0], y - mid[1], z - mid[2]); return (l - get(u, v)) * 0.92; },
  };
}

// base: the head's vertices at rest, this person's face included.
export function skullOf(m, base, SKIN) {
  const s = shell(MID, 72, 48), cls = m.a.cls;
  for (let i = 0; i < m.vertices; i++) if (cls[i] === SKIN && base[i * 3 + 1] > 0.20) {
    const x = base[i * 3], y = base[i * 3 + 1], z = base[i * 3 + 2];
    // Without the ears, which hair.js knows of.
    if (Math.abs(x) > 0.079 && y > 0.245 && y < 0.325 && z < 0.03) continue;
    s.put(x, y, z);
  }
  s.close(1);
  return s;
}

function torsoOf(m, base, r) {
  const s = shell(CHEST, 112, 80), own = bodyField({ shoulders: mix(0.35, 1, r.shoulders), neck: mix(0.45, 1, r.neck), up: 0.013 });
  // The chest's triangles are large: many points of each.
  const [first, count] = m.groups.skin, ix = m.a.index, N = 6;
  for (let i = first; i < first + count; i += 3) {
    const [A, B, C] = [ix[i] * 3, ix[i + 1] * 3, ix[i + 2] * 3];
    // Not the throat and the chin: they are over the clothes, not in them.
    if ([A, B, C].some((v) => base[v + 1] > (base[v + 2] > 0.035 ? 0.150 : 0.19))) continue;
    for (let u = 0; u <= N; u++) for (let v = 0; v <= N - u; v++) { const w = N - u - v; s.put(...[0, 1, 2].map((k) => (base[A + k] * u + base[B + k] * v + base[C + k] * w) / N), 0.0026); }
  }
  for (let j = 0; j < 80; j++) for (let i = 0; i < 112; i++) {
    const az = (i / 112 - 0.5) * 2 * Math.PI, el = (j / 79 - 0.5) * Math.PI;
    if (el < -1) { s.R[j * 112 + i] = 0.2; continue; }
    s.R[j * 112 + i] = Math.max(s.R[j * 112 + i], outside(own, CHEST, [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)], 0.42));
  }
  s.close(4);
  return s;
}

// The neck's own shape, for what goes round it: how far the skin is from the
// middle at every height and angle → (az in degrees, y) → metres. The chest's
// map is seen from below, and far too coarse here.
const NECK_LOW = 0.105, NECK_HIGH = 0.195, NECK_AXIS = (y) => -0.004 - (0.2 - y) * 0.05;
function neckOf(m, base) {
  const U = 72, V = 19, R = new Float32Array(U * V), [first, count] = m.groups.skin, ix = m.a.index, N = 4;
  for (let i = first; i < first + count; i += 3) {
    const [A, B, C] = [ix[i] * 3, ix[i + 1] * 3, ix[i + 2] * 3];
    if ([A, B, C].some((v) => base[v + 1] < NECK_LOW - 0.02 || base[v + 1] > NECK_HIGH + 0.02 || base[v + 2] > 0.052)) continue;
    for (let u = 0; u <= N; u++) for (let v = 0; v <= N - u; v++) {
      const w = N - u - v, [x, y, z] = [0, 1, 2].map((k) => (base[A + k] * u + base[B + k] * v + base[C + k] * w) / N), j = Math.round((y - NECK_LOW) / (NECK_HIGH - NECK_LOW) * (V - 1));
      if (j < 0 || j >= V) continue;
      const d = z - NECK_AXIS(y), k = j * U + ((Math.round((Math.atan2(x, d) / (2 * Math.PI) + 1) * U) % U) + U) % U;
      R[k] = Math.max(R[k], Math.min(0.095, Math.hypot(x, d)));
    }
  }
  // Under the chin and where nothing was met: as below it. Then eased.
  for (let j = 1; j < V; j++) for (let i = 0; i < U; i++) R[j * U + i] = R[j * U + i] ? Math.min(R[j * U + i], (R[(j - 1) * U + i] || 1) + 0.004) : R[(j - 1) * U + i];
  for (let k = 0; k < 6; k++) { const c = R.slice(); for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) R[j * U + i] = c[j * U + i] * 0.4 + 0.15 * (c[j * U + (i + 1) % U] + c[j * U + (i + U - 1) % U] + c[Math.min(V - 1, j + 1) * U + i] + c[Math.max(0, j - 1) * U + i]); }
  return (az, y) => {
    const u = ((az / 360 + 1) * U) % U, v = Math.max(0, Math.min(V - 1.001, (y - NECK_LOW) / (NECK_HIGH - NECK_LOW) * (V - 1))), i = Math.floor(u), j = Math.floor(v), a = u - i, b = v - j, n = (i + 1) % U;
    return mix(mix(R[j * U + i], R[j * U + n], a), mix(R[(j + 1) * U + i], R[(j + 1) * U + n], a), b);
  };
}

function clothMesh(torso, top, U = 128, V = 84) {
  const pos = [], nor = [], uv = [], cloth = [], free = [], index = [];
  for (let j = 0; j <= V; j++) for (let i = 0; i <= U; i++) {
    const az = (i / U * 2 - 1) * Math.PI, el = (-30 + 112 * Math.pow(j / V, 0.7)) * Math.PI / 180, d = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
    const r = torso.far(CHEST[0] + d[0], CHEST[1] + d[1], CHEST[2] + d[2]) + 0.0012, p = [CHEST[0] + d[0] * r, CHEST[1] + d[1] * r, CHEST[2] + d[2] * r];
    pos.push(...p); nor.push(...gradient(torso.field, ...p, 0.003)); free.push(0, smooth(0.165, 0.235, p[1]));
    uv.push(p[2] < -0.01 ? 0.93 : p[0] / 0.5 + 0.5, p[2] < -0.01 ? 0.5 : (p[1] + 0.2) / 0.5); cloth.push(clothAt(top, ...p));
  }
  for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) { const a = j * (U + 1) + i, b = a + 1, c = a + U + 1, d = c + 1; if (Math.max(cloth[a], cloth[b], cloth[c], cloth[d]) > -4) index.push(a, b, d, a, d, c); }
  const g = new THREE.BufferGeometry(), set = (k, x, n) => g.setAttribute(k, new THREE.BufferAttribute(new Float32Array(x), n));
  set('position', pos, 3); set('normal', nor, 3); set('uv', uv, 2); set('aFree', free, 2); set('aCloth', cloth, 1);
  g.setIndex(index);
  return g;
}

// What lies under the grown locks of a photo's hair (photo-locks.js): the same hair on the
// skull itself, thinner and in their shade, or its skin would show between them.
const UNDER = 0.45, LEVEL = 0.03, DEEP = 0.016, SHADE = 0.62;     // LEVEL: metres of hair from which on it is that much of it; DEEP: never higher
function underLocks(m, base, hair, seen, { own, uni, root }) {
  const S = hair.size, a = Float32Array.from({ length: S * S }, (_, o) => hair.cap.pixels[4 * o + 3] / 255), far = distance(a, S), data = new Uint8Array(hair.cap.pixels);
  for (let o = 0; o < S * S; o++) {
    const x = 2 * (o % S + 0.5) / S - 1, y = 2 * (Math.floor(o / S) + 0.5) / S - 1, d = discAt(x, y), el = Math.asin(d[1]) * 180 / Math.PI;
    // Short of the hair's edge, and of a hairline: it would be a stain on the forehead.
    data[4 * o + 3] = 255 * smooth(3, 10, far[o]) * smooth(0, 5, el - seen.hairs(Math.atan2(d[0], d[2]) * 180 / Math.PI));
    for (let k = 0; k < 3; k++) data[4 * o + k] *= seen.tight ? 0.9 : SHADE;
  }
  const [first, count] = m.groups.skin, alpha = Uint8Array.from({ length: S * S }, (_, o) => data[4 * o + 3]);
  const cap = capMesh(skullOn(base, m.a.index, first, count), hair.cap.thick.map((t) => Math.min(DEEP, t * UNDER * smooth(0, LEVEL, t))), (x, y) => onDisc(alpha, S, x, y) / 255);
  if (!cap.index.length) return;
  const map = own(new THREE.DataTexture(data, S, S)), g = own(new THREE.BufferGeometry());
  map.colorSpace = THREE.SRGBColorSpace; map.magFilter = THREE.LinearFilter; map.minFilter = THREE.LinearMipmapLinearFilter; map.generateMipmaps = true; map.needsUpdate = true;
  g.setAttribute('position', new THREE.BufferAttribute(cap.pos, 3)); g.setAttribute('uv', new THREE.BufferAttribute(cap.uv, 2)); g.setAttribute('aFree', new THREE.BufferAttribute(cap.free, 2));
  g.setIndex(cap.index); g.computeVertexNormals();
  const x = new THREE.Mesh(g, own(rigged(hair.material(map), uni, 'worn')));
  x.name = 'hair-under'; x.frustumCulled = false; x.renderOrder = 1;
  root.add(x);
}

// The hair of a photo that has none all around it (readHair() says so), as its picture:
// the cap all around the skull, a sheet before it that is the front
// picture and goes on past its outline, and one behind the neck. hair: { size, pixels:
// RGBA, alpha: how much is hair, cap: { pixels, thick, rough } or null, material(map) → a
// material, fine: with loose hairs }
function photoLocks(m, base, hair, { own, uni, root, ink }) {
  const S = hair.size, mask = new Uint8ClampedArray(S * S), [first, count] = m.groups.skin, near = (f, n) => (u, v) => f[Math.max(0, Math.min(n - 1, Math.round(v))) * n + Math.max(0, Math.min(n - 1, Math.round(u)))] / 255;
  for (let o = 0; o < S * S; o++) mask[o] = hair.pixels[4 * o + 3];
  const back = behindOf(mask, S), read = (f) => { const at = near(f, S); return (x, y) => at((x - BOX.x) / BOX.side * S, (BOX.y - y) / BOX.side * S); };
  const paint = (pixels, alpha) => {
    const data = new Uint8Array(pixels);
    for (let o = 0; o < S * S; o++) data[4 * o + 3] = alpha[o];
    const map = own(new THREE.DataTexture(data, S, S));
    map.colorSpace = THREE.SRGBColorSpace; map.magFilter = THREE.LinearFilter; map.minFilter = THREE.LinearMipmapLinearFilter; map.generateMipmaps = true; map.anisotropy = 4; map.needsUpdate = true;
    return map;
  };
  const add = (name, { pos, uv, free, index, nor }, map, order) => {
    if (!index.length) return null;
    const g = own(new THREE.BufferGeometry()), mat = own(rigged(hair.material(map), uni, 'worn'));
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); g.setAttribute('aFree', new THREE.BufferAttribute(free, 2));
    g.setIndex(index);
    if (nor) g.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); else g.computeVertexNormals();
    const x = new THREE.Mesh(g, mat);
    x.name = 'hair-' + name; x.frustumCulled = false; x.renderOrder = order;
    root.add(x);
    return g;
  };
  let cap = null, on = null;
  if (hair.cap) {
    const alpha = new Uint8ClampedArray(S * S);
    for (let o = 0; o < S * S; o++) alpha[o] = hair.cap.pixels[4 * o + 3];
    on = (x, y) => onDisc(alpha, S, x, y) / 255;
    const skull = skullOn(base, m.a.index, first, count);
    cap = capMesh(skull, hair.cap.thick, on);
    const map = paint(hair.cap.pixels, alpha), g = add('cap', cap, map, 2);
    if (g) ink(g, 'worn');
    // More where the person's own outline is uneven.
    if (g && hair.fine) add('locks', locksOn(skull, hair.cap.thick, on, Math.min(0.007, 0.0015 + Math.max(0, 7 * (hair.cap.rough - 0.0007)))), map, 2);
  }
  const depths = depthsOf(base, m.a.index, first, count, cap), sheets = sheetsOf(depths, read(mask), read(back), !!cap), front = mask.slice();
  const off = cap && distance(Float32Array.from(front, (_, o) => (onSheet(depths.solid, BOX.x + (o % S + 0.5) / S * BOX.side, BOX.y - (Math.floor(o / S) + 0.5) / S * BOX.side) > 0.5 ? 0 : 1)), S);
  // How much hair there is beside the cheeks, left and right in the picture (0.00 with short hair).
  const cheek = read(mask), hangs = [-1, 1].map((side) => { let sum = 0; for (let i = 0; i < 120; i++) sum += cheek(side * (0.045 + 0.05 * (i % 12) / 11), 0.228 + 0.024 * Math.floor(i / 12) / 9); return smooth(0.02, 0.08, sum / 120); });
  if (cap) for (let v = 0; v < S; v++) for (let u = 0; u < S; u++) {
    const o = v * S + u, x = BOX.x + (u + 0.5) / S * BOX.side, y = BOX.y - (v + 0.5) / S * BOX.side;
    // Over the head the cap is behind it already.
    back[o] *= 1 - smooth(0.245, 0.275, y);
    if (!front[o]) continue;
    // Over the ears it goes no further than loose hairs do.
    if (off[o]) { front[o] *= 1 - smooth(10, 24, off[o] * BOX.side / S * 1000) * smooth(0.31, 0.34, y); continue; }
    // Where the head turns away from the front, its picture is a smear: there the cap
    // shows, if it has hair there.
    const e = 0.004, z = onSheet(depths.front, x, y), sx = (onSheet(depths.front, x + e, y) - onSheet(depths.front, x - e, y)) / (2 * e), sy = (onSheet(depths.front, x, y + e) - onSheet(depths.front, x, y - e)) / (2 * e), flat = 1 / Math.hypot(1, sx, sy);
    if (flat < 0.62) front[o] *= 1 - (1 - smooth(0.34, 0.62, flat)) * smooth(0.5, 0.95, on(...toDisc(x - CAP_MID[0], y - CAP_MID[1], z - CAP_MID[2])));
    // Steeper still it is a smear, cap or not, unless this is hair that hangs.
    if (flat < 0.3 && y > 0.255) front[o] *= 1 - (1 - smooth(0.16, 0.3, flat)) * (1 - hangs[x < 0 ? 0 : 1]);
  }
  add('behind', sheets.behind, paint(hair.pixels, back), 1);
  add('front', sheets.front, paint(hair.pixels, front), 3);
}

// The dark inside a head of hair: how much light gets to a point, by how deep it lies
// under the outermost lock in its direction. → (point) => 0-1
const LIT = 0.016;     // metres of hair that take most of it
function buried(locks) {
  const U = 48, V = 40, far = new Float32Array(U * V);
  const at = (p) => {
    const y = Math.min(p[1], MID[1]), up = p[1] - y, x = p[0], z = p[2] - MID[2], flat = Math.hypot(x, z), r = Math.hypot(flat, up), high = up > 0 ? Math.atan2(up, flat) / Math.PI * 2 : (p[1] - MID[1]) / 0.3;
    return [(Math.floor((Math.atan2(x, z) / (2 * Math.PI) + 0.5) * U) % U) + U * Math.max(0, Math.min(V - 1, Math.floor((high + 1) / 2 * V))), r];
  };
  for (const l of locks) l.c.forEach((c) => { const [i, r] = at(c); far[i] = Math.max(far[i], r); });
  return (p) => { const [i, r] = at(p); return mix(1, 0.42, smooth(0.003, LIT, far[i] - r)); };
}

//   r: a whole recipe, and fit: a change to its hair (likeness.js); colours:
//   { hair, tips, wear, wear2 }, linear, already as they are to be lit; hideTop:
//   no bust (over the camera); paint: how much lighter cloth is painted;
//   matte: hair without shine; plain: the plainer locks, for a photo's head (see
//   patch() in gnm-shading.js) and where the finer shading is off
// → { root, cap: how much of the scalp shows as hair, under(x, y, z): degrees
//     above the hairline, and no ear, simple(on): fewer locks, hides(x, y, z): under the clothes, move(st, turn: the head's matrix, seconds), dispose() }
export function dressGnm(m, base, joints, r, { SKIN, colours, hideTop, shadows, paint = 1, matte = false, plain = false, photoHair = null, drawn = null }) {
  const root = new THREE.Group(), trash = [], own = (x) => { trash.push(x); return x; };
  const uni = { vxTurn: { value: new THREE.Matrix4() }, vxSwing: { value: new THREE.Vector3() }, vxTime: { value: 0 } };
  const bone = skullOf(m, base, SKIN), skull = bone.field, field = skull, torso = torsoOf(m, base, r);
  const deep = {};
  const depth = (kind) => deep[kind] || (deep[kind] = own(rigged(new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide }), uni, kind)));
  // The stuff everything here is made of: lit, or for a drawing (photo-look.js) flat,
  // with its outline.
  const lit = (o) => new THREE.MeshPhysicalMaterial(o), cloth = (o, kind) => own(rigged(drawn ? drawn.stuff({ map: o.map || null, color: o.map ? '#ffffff' : o.color, side: o.side, rig: true }) : lit(o), uni, drawn && kind === 'cloth' ? 'cut' : kind));
  const ink = (geo, kind, hair) => { if (drawn && drawn.hull) { const x = new THREE.Mesh(geo, own(rigged(drawn.hull({ rig: true, hair }), uni, kind === 'cloth' ? 'cut' : kind))); x.frustumCulled = false; root.add(x); } };
  const add = (geo, mat, { still, cut } = {}) => { const x = new THREE.Mesh(geo, mat); x.frustumCulled = false; x.castShadow = shadows && !still; x.receiveShadow = shadows; if (x.castShadow) x.customDepthMaterial = depth(cut ? 'cut' : 'depth'); root.add(x); return x; };

  // A photo's hair is grown like any other, by what its pictures show.
  const seen = photoHair && readHair(photoHair, (az, el) => { const a = az * Math.PI / 180, e = el * Math.PI / 180, d = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)], r = outside(skull, MID, d, 0.2); return MID.map((v, k) => v + r * d[k]); });
  if (seen) underLocks(m, base, photoHair, seen, { own, uni, root });
  else if (photoHair) photoLocks(m, base, photoHair, { own, uni, root, ink });
  const grown = growHair({ skull, body: hideTop ? null : torso.field, mid: MID, eyes: EYES_UP }, { style: photoHair ? 'none' : r.hairStyle, length: r.length, volume: r.volume, curl: r.curl, fringe: r.fringe, seed: r.seed, fine: true, shape: seen ? null : r.fit, grow: seen && growLike(seen, r.curl), line: seen && seen.hairs });
  let simple = () => {};
  if (grown.locks.length) {
    const geo = own(hairGeometry(grown.locks, { ring: 0, skull, mould: 0.72, few: 2, shade: photoHair || matte || plain ? null : buried(grown.locks) })), { all, few } = geo.userData;
    geo.setDrawRange(0, all);
    const kind = { afro: 0.15, locs: 0.35, curls: 0.55, ringlets: 0.7 }[r.hairStyle] ?? 1, same = seen && photoHair.colour(seen.mean);
    const hair = add(geo, own(drawn ? rigged(drawn.stuff({ color: same || colours.hair, vertexColors: !!seen, side: THREE.DoubleSide, rig: true, hair: true }), uni, 'worn')
      : strandMaterial(uni, seen ? { photo: true, a: same, b: same, mix: 0, gloss: photoHair.gloss, tinted: true } : { photo: !!matte || plain, a: colours.hair, b: colours.tips, mix: r.tipsMix, gloss: matte ? 0.08 : kind })));
    if (drawn) ink(geo, 'worn', true);
    hair.onBeforeShadow = () => geo.setDrawRange(all, few);
    hair.onAfterShadow = () => geo.setDrawRange(0, all);
    simple = (on) => (on ? geo.setDrawRange(all, few) : geo.setDrawRange(0, all));
  }

  if (!hideTop) {
    const top = dressBody(drawn ? Object.assign({}, r, { style: drawn.look.flat === 'manga' ? 'manga' : 'comic' }) : r, { ink: { x: 0, y: 0, z: 0 }, size: 1024 }), map = own(new THREE.CanvasTexture(top.canvas));
    map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = 4;
    const shirt = own(clothMesh(torso, r.top));
    add(shirt, cloth({ map, color: new THREE.Color(paint, paint, paint), roughness: 0.88, sheen: 0.25, sheenRoughness: 0.7, sheenColor: colours.wear, side: THREE.DoubleSide }, 'cloth'), { cut: true });
    ink(shirt, 'cloth');
    for (const part of collarParts(r, torso.field, neckOf(m, base))) {
      const g = own(part.geo), f = g.attributes.aFollow, free = new Float32Array(f.count * 2);
      for (let i = 0; i < f.count; i++) free[i * 2 + 1] = f.getX(i);
      g.setAttribute('aFree', new THREE.BufferAttribute(free, 2));
      add(g, cloth({ color: part.colour === 2 ? colours.wear2 : colours.wear, roughness: 0.88, sheen: 0.25, sheenRoughness: 0.7, side: THREE.DoubleSide }, 'collar'));
      ink(g, 'collar');
    }
  }
  const eye = joints[2];
  for (const part of props(r, { field, skull, mid: MID, eyes: [Math.abs(eye[0]) + 0.001, eye[1] - 0.003, eye[2]], ties: grown.ties, cover: grown.cover, natural: true, big: r.bigGlasses || 1 })) {
    const g = own(part.geo), n = g.attributes.position.count, free = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) free[i * 2 + 1] = 1;
    g.setAttribute('aFree', new THREE.BufferAttribute(free, 2));
    const colour = new THREE.Color(part.colour);
    add(g, own(rigged(part.glass ? new THREE.MeshPhysicalMaterial({ color: colour, roughness: 0.05, transparent: true, opacity: part.glass, depthWrite: false, side: THREE.DoubleSide })
      : drawn ? drawn.stuff({ color: colour, side: THREE.DoubleSide, rig: true }) : new THREE.MeshPhysicalMaterial({ color: colour, roughness: part.dull ? 0.8 : 0.32, clearcoat: part.dull ? 0 : 0.5, clearcoatRoughness: 0.2, side: THREE.DoubleSide }), uni, 'worn')), { still: !!part.glass });
  }

  const swing = createSwing();
  return {
    root, cap: grown.cap, simple,
    // Skin that the clothes hide, some way in from their edge.
    hides: (x, y, z) => !hideTop && clothAt(r.top, x, y, z) > 7 && (r.top !== 'turtleneck' || y < 0.145),
    under: (x, y, z) => { const h = [x - MID[0], y - MID[1] + 0.004, z - MID[2]], l = Math.hypot(...h); return Math.asin(h[1] / l) * 180 / Math.PI - hairline(Math.atan2(h[0], h[2]) * 180 / Math.PI, true) - 60 * smooth(0.003, 0.007, skull(x, y, z)); },
    move(st, turn, now) {
      uni.vxTurn.value.copy(turn);
      uni.vxTime.value = now % 1000;
      uni.vxSwing.value.copy(swing.push(st.q, st.over ? 0 : st.t[0] / 250, st.over ? 0 : st.t[1] / 250, 0, now));
    },
    dispose() { trash.forEach((x) => x.dispose()); },
  };
}
