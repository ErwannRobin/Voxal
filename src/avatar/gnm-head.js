// The avatar camera's 3D head (PROTOTYPE; see docs/avatar-camera.md).
//
// Google's GNM head (Apache-2.0), baked by scripts/gnm-convert.py into
// src/assets/avatar/gnm-head.bin, drawn with the app's vendored Three.js.
// An ES module, loaded with import() by face-avatar.js the first time an avatar
// is drawn in the `3d` style; until it is ready, or if anything here fails, the
// caller draws its cartoon head instead.
//
// It shares the one WebGL context of all avatars (stage.js). What it wears, hair
// included, is made by gnm-wear.js and moved by the GPU.
//
// Expressions are added up on the CPU, not as GPU morph targets: they are
// sparse (7% of the vertices), so a frame is a few tens of thousands of
// additions, where 64 dense targets would be a texture of tens of megabytes.
import * as THREE from '../assets/three/three.min.js';
import { coarseNet } from './coarse.js';
import { curved, fineMaterials, lidEdges, prepare, roundness, scalpOver } from './gnm-shading.js';
import { createHands, loadHand } from './hands.js';
import { dress } from './traits-head.js';
import { takeStage, dropStage, live, frameHead, handsFrom, walkRound, paint, KEY_DIR } from './stage.js';
import { dressGnm } from './gnm-wear.js';
import { whole } from './recipe.js';
import { putOn } from './haircut.js';
import { traitsOf, recipeFromTraits, recipeFromSeed, fitTo } from './likeness.js';
import { film } from './film.js';
import { lookOf, drawnStuff, moonShape, ballEyes } from './photo-look.js';
import { ARKIT_TO_GNM, parse } from './gnm-file.js';
import { skinTones } from './skin-tone.js';
import { browsAndLashes } from './brow-lash.js';
import { lipsOf, createSeal, shutness } from './lips.js';
import { createTongue } from './gnm-tongue.js';
import { decodePhoto, restingShapes, takeOut, thicknessOf, SIDE, HAIR as WIDE } from './photo.js';
export { ARKIT_TO_GNM, parse };
export { decodeTraits } from './traits.js';

// A photo off the wire (photo.js), ready for createHead(), or null.
export async function openPhoto(bytes) {
  const p = decodePhoto(bytes, restingShapes(await load()));
  if (!p) return null;
  const all = await createImageBitmap(new Blob([p.jpeg], { type: 'image/jpeg' }));
  const c = document.createElement('canvas');
  c.width = SIDE; c.height = 2 * WIDE;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(all, 0, -SIDE);
  const [hair, around] = takeOut(g.getImageData(0, 0, SIDE, 2 * WIDE).data);
  const picture = await createImageBitmap(all, 0, 0, SIDE, SIDE);
  all.close();
  return { identity: p.identity, habit: p.habit, style: p.style, picture, hair: { size: WIDE, pixels: hair.pixels, some: hair.some, cap: around.some ? { pixels: around.pixels, thick: thicknessOf(p.thick), rough: p.rough } : null } };
}

const SKIN = 0, SOCK = 1, GUM = 2, TEETH = 3, TONGUE = 4, SCLERA = 5, IRIS = 6, PUPIL = 7, LASH = 8, HAIR = 9, BROW = 10, CLOTH = 11;
const CUTS = 4;         // kinds of haircut a face from a seed may have (likeness.js)
const EYES_APART = 0.0617;
const EYE_COLORS = ['#6b4a2f', '#3f2a1c', '#4f7596', '#5f7f55', '#7d6a3f', '#5b6b78'];

let model = null;       // Promise of the parsed file
let photoModel = null;  // and of what a photo head needs besides

function get(file, magic) {
  return fetch(new URL('../assets/avatar/' + file, import.meta.url)).then((r) => {
    if (!r.ok) throw new Error(file + ': HTTP ' + r.status);
    return r.arrayBuffer();
  }).then((b) => parse(b, magic));
}

export function load() {
  if (!model) {
    model = get('gnm-head.bin', 'VXGH');
    model.catch(() => { model = null; });
  }
  return model;
}

export function loadPhoto() {
  if (!photoModel) {
    photoModel = get('gnm-photo.bin', 'VXGP');
    photoModel.catch(() => { photoModel = null; });
  }
  return photoModel;
}

// --- One head ---------------------------------------------------------------

function rng(seed) {
  let h = seed >>> 0;
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Everything that makes one peer look unlike the next, from the peer id's hash.
export function lookFor(seed) {
  const r = rng(seed);
  const identity = [];
  // Well inside the model's ±3 range: a face, not a caricature.
  for (let i = 0; i < 8; i++) identity.push((r() + r() + r() - 1.5) * 1.5);
  return { identity, hair: Math.floor(r() * CUTS), eyes: EYE_COLORS[Math.floor(r() * EYE_COLORS.length)] };
}

// A camera's colours. Lit, a colour comes out darker than it was painted: PAINT,
// measured on grey heads, brings a face back to what the camera saw.
const PAINT = 1.45;
function ownColours(traits) {
  const out = {};
  for (const k of ['skin', 'hair', 'brow', 'iris', 'lips', 'shirt', 'frame']) out[k] = new THREE.Color().setRGB(...traits[k].map((v) => v / 255), THREE.SRGBColorSpace);
  return out;
}

// A mole, a scar, make-up: a recipe's marks, vertex by vertex. (Freckles are smaller
// than its triangles: gnm-shading.js.)
// → (i, colour): changes the colour of vertex i, or null
function markSkin(r, base, joints, { skin, flush }) {
  const on = (k) => r.marks.includes(k);
  if (!r.marks.length) return null;
  const E = joints[2], red = flush.clone().lerp(new THREE.Color('#e0504c').multiplyScalar(0.4 + skin.r * 0.7), 0.45), dark = skin.clone().multiply(new THREE.Color(0.42, 0.28, 0.24)), pale = skin.clone().lerp(new THREE.Color('#ffd9d2'), 0.5), shadow = new THREE.Color(r.frame).lerp(skin, 0.35);
  const spot = (x, y, X, Y, rx, ry) => Math.exp(-(((x - X) / rx) ** 2) - ((y - Y) / ry) ** 2);
  return (i, c) => {
    const x = base[i * 3], y = base[i * 3 + 1], z = base[i * 3 + 2], ax = Math.abs(x);
    if (z < 0.04) return;
    if (on('blush') || on('makeup')) c.lerp(red, spot(ax, y, E[0] * 1.25, E[1] - 0.038, 0.017, 0.012) * (on('blush') ? 0.75 : 0.4));
    if (on('makeup')) c.lerp(shadow, spot(ax, y, E[0] * 1.05, E[1] + 0.013, 0.020, 0.0065) * 0.55);
    if (on('mole')) c.lerp(dark, spot(x, y, 0.026, 0.247, 0.0016, 0.0016));
    if (on('scar')) { const t = (y - 0.262) / 0.03, X = -0.050 + 0.010 * t; if (t > 0 && t < 1) c.lerp(pale, Math.exp(-(((x - X) / 0.0016) ** 2))); }
  };
}

const smooth = (a, b, x) => { const k = Math.min(1, Math.max(0, (x - a) / (b - a))); return k * k * (3 - 2 * k); };

// What of the traits a photo head still wears: its face is fitted, not guessed, and
// glasses are in the photo if they are there.
// `keep`: some drawn faces have none left on them, and get theirs back.
const forPhoto = (t, keep) => ({ ...t, face: t.face.map(() => 0), glasses: keep ? t.glasses : [0] });

// The head's shape: the points of the skin by their own numbers, hair and clothes
// with the skin under them.
function wearShape(pm, identity, base, joints) {
  const n = pm.base, B = pm.a.identity, moved = new Float32Array(n * 3);
  identity.forEach((w, k) => {
    const g = w * pm.identityScale[k], o = k * n * 3;
    for (let i = 0; i < n * 3; i++) moved[i] += B[o + i] * g;
    joints.forEach((j, ji) => { for (let x = 0; x < 3; x++) j[x] += pm.jointIdentity[k][ji][x] * w; });
  });
  for (let i = 0; i < n * 3; i++) base[i] += moved[i];
  pm.a.host.forEach((h, i) => { for (let x = 0; x < 3; x++) base[3 * (n + i) + x] += moved[3 * h + x]; });
}

// What a photo is drawn as: partly its own light, since it already has the small
// shadows of a face in it. The stage's tone curve takes the darkest channel down, which
// on dark skin is most of it; a photo has been through a camera's curve already.
const OWN_CURVE = ['#include <tonemapping_fragment>', 'vec3 lit = gl_FragColor.rgb * toneMappingExposure; gl_FragColor.rgb = mix(lit, 1.0 - 0.25 * exp(-(lit - 0.75) / 0.25), step(0.75, lit));'];
function photoStuff(map, look) {
  const o = { transparent: true, alphaTest: 0.04, side: THREE.DoubleSide }, glow = look.glow + 0.12;
  if (look.stone) return new THREE.MeshPhysicalMaterial({ map, roughness: 0.55, specularIntensity: 0.6, ...o });
  const mat = new THREE.MeshPhysicalMaterial({ map, roughness: 1, specularIntensity: 0, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: glow, ...o });
  mat.color.setScalar(PAINT * (1 - glow));
  mat.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace(...OWN_CURVE); };
  mat.userData.kind = 'photo';
  return mat;
}

// The usual colour of a drawn skin: its cheek's.
function toneOf(pm, picture) {
  const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true }), v = pm.a.skinVertex.indexOf(pm.a.mediapipe[50]), S = 16;
  c.width = c.height = S;
  g.drawImage(picture, pm.a.skinUv[2 * v] / 65535 * picture.width - S / 2, (1 - pm.a.skinUv[2 * v + 1] / 65535) * picture.height - S / 2, S, S, 0, 0, S, S);
  const px = g.getImageData(0, 0, S, S).data, s = [0, 0, 0];
  for (let o = 0; o < px.length; o += 4) for (let k = 0; k < 3; k++) s[k] += px[o + k] / (S * S) / 255;
  return new THREE.Color().setRGB(...s, THREE.SRGBColorSpace);
}

// Haircuts of which short hairs are most.
const SHAVEN = ['buzz', 'mohawk', 'undercut'];

// Skin with a picture on it. Its points are the head's, those on the seam at the
// back twice. By the head's own points: hidden(a, b, c): is that triangle under the
// clothes, rest(i): coordinate i of the template, cap: how far above the hairline.
// scalp: how much of it shows as hair, hair: in which colour, as it is to be lit,
// deep: how light it is there: between locks it lies in their shade, bare: no hair of
// a photo is drawn over it.
function photoSkin(pm, picture, { hidden, rest, cap, scalp, hair, deep, bare, shadows, look, drawn }) {
  const at = pm.a.skinVertex, n = at.length, geo = new THREE.BufferGeometry();
  const p = new Float32Array(n * 3), q = new Float32Array(n * 3);
  geo.setAttribute('position', new THREE.BufferAttribute(p, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('normal', new THREE.BufferAttribute(q, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('uv', new THREE.BufferAttribute(pm.a.skinUv, 2, true));
  geo.setAttribute('vxRest', new THREE.BufferAttribute(Float32Array.from({ length: n * 3 }, (_, i) => rest(3 * at[Math.floor(i / 3)] + i % 3)), 3));
  geo.setAttribute('vxOver', new THREE.BufferAttribute(Float32Array.from(at, (i) => cap[i]), 1));
  const index = pm.a.skinIndex.slice();
  for (let i = 0; i < index.length; i += 3) if (hidden(at[index[i]], at[index[i + 1]], at[index[i + 2]])) index[i + 1] = index[i + 2] = index[i];
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  const map = new THREE.Texture(picture);
  map.colorSpace = THREE.SRGBColorSpace;
  map.flipY = false;                 // an ImageBitmap cannot be turned on its way up
  map.anisotropy = 4;
  map.repeat.set(1, -1); map.offset.set(0, 1);
  map.needsUpdate = true;
  // Partly its own light: a photo already has the small shadows of a face in it.
  const mat = drawn ? drawn.stuff({ map, scalp: bare && scalp ? { hair, cap: scalp } : null }) : look.stone ? new THREE.MeshPhysicalMaterial({ map, roughness: 0.42, sheen: 0, clearcoat: 0.25, clearcoatRoughness: 0.35 })
    : new THREE.MeshPhysicalMaterial({ map, roughness: look.film ? 0.48 : 0.6, sheen: 0.15, sheenRoughness: 0.5, emissive: '#ffffff', emissiveMap: map, emissiveIntensity: look.glow });
  if (!drawn && !look.stone) mat.color.setScalar(PAINT * (1 - look.glow));
  // The stage's tone curve takes the darkest channel down, which on dark skin is
  // most of it. A photo has been through a camera's curve already.
  if (!drawn && !look.stone) mat.onBeforeCompile = (sh) => {
    scalpOver(sh, hair, scalp, deep);
    sh.fragmentShader = sh.fragmentShader.replace(...OWN_CURVE);
  };
  // It casts, on the neck of its clothes and into its mouth, and takes none: a
  // photo has a face's own shadows. The lit side does it, as in gnm-shading.js.
  mat.shadowSide = THREE.FrontSide;
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.castShadow = shadows;
  const line = drawn && drawn.hull ? new THREE.Mesh(geo, drawn.hull()) : null;
  if (line) { line.frustumCulled = false; mesh.add(line); }
  return {
    mesh,
    follow(pos, nor) {
      for (let i = 0; i < n; i++) for (let x = 0, v = 3 * at[i]; x < 3; x++) { p[3 * i + x] = pos[v + x]; q[3 * i + x] = nor[v + x]; }
      geo.attributes.position.needsUpdate = geo.attributes.normal.needsUpdate = true;
    },
    dispose() { geo.dispose(); map.dispose(); mat.dispose(); if (line) line.material.dispose(); picture.close(); },
  };
}

// Adds each triangle's normal, weighted by its area, to its corners.
function addNormals(pos, nor, index, s, k) {
  for (let i = s; i < s + k; i += 3) {
    const A = index[i] * 3, B = index[i + 1] * 3, C = index[i + 2] * 3;
    const ux = pos[B] - pos[A], uy = pos[B + 1] - pos[A + 1], uz = pos[B + 2] - pos[A + 2];
    const wx = pos[C] - pos[A], wy = pos[C + 1] - pos[A + 1], wz = pos[C + 2] - pos[A + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    nor[A] += nx; nor[A + 1] += ny; nor[A + 2] += nz;
    nor[B] += nx; nor[B + 1] += ny; nor[B + 2] += nz;
    nor[C] += nx; nor[C + 1] += ny; nor[C + 2] += nz;
  }
}

// The wireframe's own geometry: two nets (face, clothes), made once per file, on
// the head's live positions. Each is a fill, which hides the lines behind it,
// and the lines.
function wireNets(m, geo, headOnly) {
  if (!m.nets) {
    const rest = new Float32Array(m.vertices * 3), eyes = m.joints.slice(2, 4), mouth = [0, eyes[0][1] - 0.066, eyes[0][2]];
    for (let i = 0; i < rest.length; i++) rest[i] = m.a.position[i] * m.positionScale;
    // Close together round the eyes and the mouth, where the expression is.
    const spread = (x, y, z) => {
      const d = Math.min(...[...eyes, mouth].map((p) => Math.hypot(x - p[0], y - p[1], z - p[2])));
      return 0.0045 + 0.0085 * Math.min(1, Math.max(0, (d - 0.02) / 0.05));
    };
    m.nets = [coarseNet(rest, m.a.index, m.groups.skin, spread), coarseNet(rest, m.a.index, m.groups.shirt, () => 0.022)];
  }
  const fill = new THREE.MeshBasicMaterial({ color: WIRE.fill, transparent: true, opacity: WIRE.fillAlpha, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1.5, polygonOffsetUnits: 2 });
  const line = new THREE.LineBasicMaterial({ color: WIRE.line, transparent: true, opacity: 0.85 });
  const meshes = [], geos = [];
  for (const net of headOnly ? m.nets.slice(0, 1) : m.nets) {
    for (const [index, Kind, mat] of [[net.faces, THREE.Mesh, fill], [net.lines, THREE.LineSegments, line]]) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', geo.attributes.position);
      g.setIndex(new THREE.BufferAttribute(index, 1));
      const x = new Kind(g, mat);
      x.frustumCulled = false;
      x.renderOrder = Kind === THREE.Mesh ? 1 : 2;
      geos.push(g); meshes.push(x);
    }
  }
  return { meshes, dispose() { geos.forEach((g) => g.dispose()); fill.dispose(); line.dispose(); } };
}

// The avatars that are not a person: no hair, no brows, one colour.
//   clay: the bare head in one smooth colour, eyes and mouth still readable;
//   wire: a net of lines over a dark, see-through head.
const WIRE = { line: '#5fe3ff', fill: '#06121f', fillAlpha: 0.72 };

// Measured once on the head at rest, for the finer shading: kept with the file.
const MEASURED = [
  (m) => {
    if (m.rest) return;
    m.rest = Float32Array.from(m.a.position, (v) => v * m.positionScale); m.restN = new Float32Array(m.vertices * 3);
    addNormals(m.rest, m.restN, m.a.index, 0, m.a.index.length);
  },
  (m) => { m.lids ||= lidEdges(m.rest, m.a.index, m.a.cls, m.groups.skin, m.joints); },
  (m) => { m.round ||= roundness(m.rest, m.restN, m.a.index, m.groups.skin); },
];

// What to draw, in one of these ways:
//   opts.recipe: a recipe (recipe.js), 'natural' or 'film';
//   opts.traits: the looks of a real person (traits.js), and with them, or not,
//   opts.style: how that photo is drawn, one of photo-look.js's, and
//   opts.photo: { identity, habit: their head's shape and resting face
//   (photo-fit.js), picture: ImageBitmap of its skin, closed with the head }; hair,
//   eyes and clothes are still drawn from the traits;
//   opts.cut: a haircut (haircut.js) in place of theirs;
//   opts.material: 'clay' or 'wire', nobody (skin, shirt: its colours);
//   else a face from a seed: opts.seed, skin, hair, shirt: '#rrggbb', look:
//   overrides of lookFor(seed).
// And opts.headOnly: no shoulders, fine: false = without the finer skin, eyes
// and shadows of gnm-shading.js, full: never simpler on a slow computer,
// shapeNames.
// → { draw(ctx, w, h, state) → boolean, dispose() }
export async function createHead(opts) {
  const photo = opts.traits && opts.photo || null;
  const [m, pm] = await Promise.all([load(), photo && loadPhoto()]);
  if (opts.fine !== false && !opts.material) await (m.ready ||= prepare(MEASURED.map((step) => () => step(m))));
  const mine = takeStage();
  try { return build(m, mine, opts, photo, pm); } catch (e) { dropStage(); throw e; }
}

function build(m, mine, opts, photo, pm) {
  const clay = opts.material === 'clay', wire = opts.material === 'wire', bare = clay || wire;
  const a = m.a, n = m.vertices;
  const own = opts.traits || null, manner = photo ? lookOf(opts.style) : null, shown = photo ? forPhoto(own, manner.glasses) : own, given = !own && opts.recipe ? whole(opts.recipe) : null;
  const look = Object.assign(lookFor(given ? given.seed * 7919 : opts.seed), opts.look, own && { identity: [] });
  // A made avatar has a face of its own under its sliders, a mild one.
  if (given) look.identity = look.identity.map((w) => w * (given.style === 'film' ? 0.35 : 0.6));
  const cut = own && opts.cut || null;
  const r = bare ? null : given || (own ? putOn(recipeFromTraits(shown, 'natural'), cut) : recipeFromSeed(opts.seed, look, opts));
  const cartoon = !!r && r.style === 'film';
  // A photo head in a drawn style (photo-look.js).
  const dot = { value: 8 }, drawing = manner && manner.flat ? drawnStuff(manner, dot) : null, ball = !!manner && manner.eye === 'ball';
  if (ball) r.bigGlasses = 1.12;

  // The face at rest: the template plus this peer's identity.
  const base = new Float32Array(n * 3);
  for (let i = 0; i < base.length; i++) base[i] = a.position[i] * m.positionScale;
  const joints = m.joints.map((j) => j.slice());
  look.identity.forEach((w, c) => {
    const k = w * m.identityScale[c], off = c * n * 3;
    for (let i = 0; i < base.length; i++) base[i] += a.identity[off + i] * k;
    joints.forEach((j, ji) => { for (let x = 0; x < 3; x++) j[x] += m.jointIdentity[c][ji][x] * w; });
  });

  if (photo) wearShape(pm, photo.identity.map((w) => w * (manner.more || 1)), base, joints);
  if (manner && manner.ears) moonShape(base, a.cls, SKIN);
  const traits = shown || (r ? traitsOf(r) : null);
  const worn = traits ? dress(m, base, joints, traits, { SKIN, HAIR, BROW, CLOTH }) : null;
  const drawnUp = cartoon ? film(m, base, joints, r, { SKIN, LASH, BROW }) : manner && manner.film ? film(m, base, joints, { ...r, eyeSize: manner.eyes, chin: 0.5, jaw: 0.9, cheeks: 0.2 }, { SKIN, LASH, BROW }, manner.film) : null;

  // --- Colour ---
  const col = (hex) => new THREE.Color(hex);
  const calm = (c, k) => { const g = c.r * 0.3 + c.g * 0.59 + c.b * 0.11; return c.lerp(new THREE.Color(g, g, g), k); };
  const seen = own && ownColours(own), vivid = given ? (cartoon ? 0.06 : 0.12) : 0.22;
  if (own) { calm(seen.skin, 0.2).multiplyScalar(1.1); seen.lips.lerp(seen.skin, 0.12); calm(seen.shirt, 0.15); }
  const skin = own ? seen.skin : calm(col(r ? r.skin : opts.skin), vivid), hair = own && !(cut && cut.hair) ? calm(seen.hair, 0.12) : calm(col(r ? r.hair : opts.hair), vivid);
  const iris = own ? seen.iris : col(r ? r.eyes : look.eyes), shirt = own ? seen.shirt : calm(col(r ? r.wear : opts.shirt), vivid), brow = own ? seen.brow : r ? calm(col(r.brow), vivid) : hair;
  const lip = own ? seen.lips : given ? col(r.lips).lerp(skin, cartoon ? 0.25 : 0.35) : skin.clone().lerp(col('#a8323c').multiplyScalar(0.4 + skin.r), 0.42).multiplyScalar(0.85);
  if (manner) {
    if (manner.skin) skin.copy(col(manner.skin));
    if (manner.iris) iris.copy(col(manner.iris));
    if (manner.cloth && manner.cloth[0] === '#') shirt.copy(col(manner.cloth));
    else if (manner.cloth) { const g = Math.max(0.12, shirt.r * 0.3 + shirt.g * 0.59 + shirt.b * 0.11); if (manner.cloth === 'paper') shirt.copy(col('#f3eee2')); else shirt.setRGB(g, g, g); }
  }
  const flush = skin.clone().lerp(col('#e0453c').multiplyScalar(0.35 + skin.r), own ? 0.08 : cartoon ? 0.34 : 0.24);
  const flat = {
    [SOCK]: col('#7a2a2c'), [GUM]: col('#c4606a'), [TEETH]: col('#f3eee2'), [TONGUE]: calm(col('#b0545c'), 0.2),
    [SCLERA]: col('#f1eeea'), [IRIS]: iris, [PUPIL]: col('#050505'),
  };
  if (photo) flat[SCLERA] = col(manner.white || (drawing ? '#fbf8f4' : '#c9c3bd'));
  const real = !!photo && !drawing;
  if (real) { flat[SOCK] = col('#564644'); flat[TEETH] = col('#e6dfd1'); flat[TONGUE] = col('#a5787a'); flat[GUM] = col('#b98684'); }      // nearly grey: the picture's curve takes the grey out of what is dark, and leaves a red lamp
  if (drawing) { flat[SOCK] = col('#3a1218'); flat[GUM] = col('#a8434c'); if (manner.eye === 'dot') { flat[SCLERA] = toneOf(pm, photo.picture); flat[IRIS] = flat[PUPIL] = col('#17121a'); } }
  if (manner && manner.stone) { const s = col(manner.skin); for (const k of [GUM, TEETH, TONGUE, SCLERA]) flat[k] = s.clone().multiplyScalar(0.86); flat[SOCK] = s.clone().multiplyScalar(0.12); flat[IRIS] = s.clone().multiplyScalar(0.62); flat[PUPIL] = s.clone().multiplyScalar(0.30); }
  if (manner && manner.flat === 'manga') for (const k of [GUM, TONGUE]) flat[k] = col('#8a8a8a');
  if (clay) {
    skin.copy(col(opts.skin)); shirt.copy(skin).multiplyScalar(0.55);
    lip.copy(skin).multiplyScalar(0.72); flush.copy(skin);
    flat[SOCK] = flat[GUM] = col(opts.skin).multiplyScalar(0.3);
    flat[TONGUE] = col(opts.skin).multiplyScalar(0.6);
    flat[SCLERA] = col('#eef4ff'); flat[IRIS] = col(opts.skin).multiplyScalar(0.35);
  } else if (wire) {
    const line = col(WIRE.line);
    flat[SOCK] = flat[GUM] = col(WIRE.fill);
    flat[TEETH] = line.clone().multiplyScalar(0.35); flat[TONGUE] = line.clone().multiplyScalar(0.5);
    flat[SCLERA] = line.clone().multiplyScalar(0.1); flat[IRIS] = line; flat[PUPIL] = col(WIRE.fill);
    skin.copy(line).multiplyScalar(0.5); shirt.copy(line).multiplyScalar(0.3); flush.copy(skin);
  }

  // --- What it wears: hair, clothes, glasses ---
  const fine = !bare && opts.fine !== false && !drawing, deepEyes = fine && !(manner && manner.stone);
  const tone = (x) => own ? x.clone().multiplyScalar(PAINT) : x;
  // A colour that was chosen is none a camera saw, and a statue's hair is stone.
  const stone = !!manner && !!manner.stone, strands = cut && stone ? col(manner.skin).multiplyScalar(0.8) : cut && cut.hair ? hair : tone(hair);
  let outfit = null;
  if (r) {
    const reach = own && !cut ? fitTo(own) : null;
    outfit = dressGnm(m, base, joints, reach ? Object.assign({}, r, { fit: reach }) : r, {
      SKIN, hideTop: !!opts.headOnly, shadows: fine, paint: own ? PAINT : 1, matte: stone, plain: !!photo || !fine, drawn: drawing, photoHair: photo && !cut && { ...photo.hair, fine: !drawing, material: (map) => (drawing ? drawing.stuff({ map, transparent: true, alphaTest: 0.35, side: THREE.DoubleSide, shade: 0, rig: true }) : photoStuff(map, manner)),
        gloss: manner && manner.stone ? 0.08 : 0.45,
        // Colour is the room's as much as the hair's, and its shine is drawn on top.
        colour: ([r, g, b]) => { const l = 0.3 * r + 0.59 * g + 0.11 * b; return drawing ? new THREE.Color(r, g, b) : new THREE.Color(...[r, g, b].map((v) => 1.55 * (l + (v - l) * 0.55))); } },
      colours: { hair: strands, tips: own && (stone || !(cut && cut.tips)) ? strands : calm(col(r.tips), vivid), wear: tone(shirt), wear2: tone(calm(col(r.wear2), vivid)) },
    });
  }

  const color = new Uint8Array(n * 3);
  const c = new THREE.Color();
  // Single hairs, where a person's brows and lashes are drawn at all.
  const person = fine && !photo;
  const flatN = person ? new Float32Array(n * 3) : null;
  let lashes = null;
  if (person) {
    addNormals(base, flatN, a.index, ...m.groups.skin);
    lashes = browsAndLashes(m, base, flatN, joints, { SKIN, BROW, LASH }, { brow: tone(brow), lash: tone(brow.clone().multiplyScalar(0.08)), long: given ? r.lash : 0.4, film: cartoon, shadows: true });
  }
  // Red where there is blood, and not the same red on every skin.
  const blood = person ? skinTones(skin, own ? 0.5 : 0.85) : null;
  // Not in the mouth of somebody's photo, next to real lips.
  const inMouth = real ? [1, 1.05, 1.05] : [0.75, 1.15, 1.2];
  const makeup = r ? markSkin(r, base, joints, { skin, flush }) : null;
  for (let i = 0; i < n; i++) {
    const k = a.cls[i], ao = a.ao[i] / 255;
    if (k === SKIN) {
      c.copy(skin).lerp(flush, a.blush[i] / 255 * (blood ? (cartoon ? 0.6 : 0.15) : 1));
      if (blood) { const t = blood(a.position[i * 3] * m.positionScale, a.position[i * 3 + 1] * m.positionScale, a.position[i * 3 + 2] * m.positionScale); c.r *= t[0]; c.g *= t[1]; c.b *= t[2]; }
      c.lerp(lip, a.aux[i] / 255);
      if (lashes) c.lerp(brow, 0.42 * lashes.shade(i));
    }
    else if (k === LASH) c.copy(skin).multiplyScalar(cartoon ? 0.05 : 0.16);
    else if (k >= CLOTH) c.copy(shirt);
    else if (k >= HAIR) c.copy(brow);
    else c.copy(flat[k]);
    if (k === SKIN && makeup) makeup(i, c);
    if (worn && k === SKIN && worn.beard[i]) c.lerp(brow, worn.beard[i]);
    // Light that reaches a crease has bounced off skin: it goes red before it
    // goes dark.
    const by = k >= SOCK && k <= TONGUE ? inMouth : [0.75, 1.15, 1.2];
    color[i * 3] = 255 * Math.min(1, c.r * ao ** by[0]);
    color[i * 3 + 1] = 255 * Math.min(1, c.g * ao ** by[1]);
    color[i * 3 + 2] = 255 * Math.min(1, c.b * ao ** by[2]);
  }

  // --- Geometry: one vertex buffer, one draw per material ---
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage);
  const norAttr = new THREE.BufferAttribute(nor, 3).setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('normal', norAttr);
  const colAttr = new THREE.BufferAttribute(color, 3, true);
  geo.setAttribute('color', colAttr);
  // Skin under the clothes is left out: it would show through them.
  let index = a.index;
  const under = (i) => outfit.hides(base[i * 3], base[i * 3 + 1], base[i * 3 + 2]);
  const hidden = (A, B, C) => !!outfit && !opts.headOnly && base[A * 3 + 1] < 0.17 && under(A) && under(B) && under(C);
  if (outfit && !opts.headOnly) {
    const [s, k] = m.groups.skin;
    index = a.index.slice();
    for (let i = s; i < s + k; i += 3) if (hidden(index[i], index[i + 1], index[i + 2])) index[i + 1] = index[i + 2] = index[i];
  }
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  const materials = {
    skin: new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.52, sheen: 0.35, sheenRoughness: 0.5, sheenColor: flush }),
    mouth: new THREE.MeshLambertMaterial({ vertexColors: true }),
    eyes: new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.25, clearcoat: 1, clearcoatRoughness: 0.06 }),
    hair: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, side: THREE.DoubleSide }),
    top: new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }),
  };
  if (own) for (const k of ['skin', 'hair', 'top']) materials[k].color.setScalar(PAINT);
  // How far above the hairline each point of the skin is, in degrees: the scalp
  // under the hair, and all there is of a buzz cut.
  const cap = new Float32Array(n).fill(-90);
  if (outfit && outfit.cap > 0) for (let i = 0; i < n; i++) if (a.cls[i] === SKIN && base[i * 3 + 1] > 0.2) cap[i] = outfit.under(base[i * 3], base[i * 3 + 1], base[i * 3 + 2]);
  const scalp = outfit ? outfit.cap : 0;
  let shaded = null;
  if (fine) {
    // The template at rest, not this peer's face: the detail sits at the same
    // places (nose, ears, lips) whatever the identity.
    const mask = new Uint8Array(n * 2);
    for (const step of MEASURED) step(m);
    const { rest, restN } = m;
    shaded = fineMaterials({ iris: given ? iris : iris.clone(), pure: !!given, key: KEY_DIR, eyes: m.joints.slice(2, 4), lids: m.lids, hair: strands, cap: scalp, film: cartoon || !!(manner && manner.film), freckles: !!r && r.marks.includes('freckles'), big: drawnUp ? drawnUp.eyes : 1, dim: photo ? 0.8 : 1, wideIris: photo && !manner.film ? 1.1 : 1 });
    for (const k of ['skin', 'hair']) materials[k].dispose();
    Object.assign(materials, { skin: shaded.skin, hair: shaded.fur, brows: shaded.brows });
    if (deepEyes) { materials.eyes.dispose(); materials.eyes = shaded.eyes; } else shaded.eyes.dispose();
    if (own) for (const k of ['skin', 'hair', 'brows']) materials[k].color.setScalar(PAINT);
    for (let i = 0; i < n; i++) { mask[i * 2] = a.cls[i] === SKIN ? a.aux[i] : 0; mask[i * 2 + 1] = a.blush[i]; }
    // Stone neither blushes nor folds.
    shaded.attributes(geo, rest, restN, mask, cap, m.round, !stone && flatN);
  } else if (scalp) for (let i = 0; i < n; i++) if (cap[i] > -3) {
    c.setRGB(color[i * 3] / 255, color[i * 3 + 1] / 255, color[i * 3 + 2] / 255).lerp(hair, smooth(-3, 4, cap[i]) * Math.min(1, scalp + 0.2));
    color[i * 3] = c.r * 255; color[i * 3 + 1] = c.g * 255; color[i * 3 + 2] = c.b * 255;
  }
  if (drawing) for (const [k, o] of [['mouth', { shade: 0 }], ['eyes', { shade: 0, shine: manner.eye === 'dot' ? 0 : 1 }]]) { materials[k].dispose(); materials[k] = drawing.stuff({ vertexColors: true, ...o }); }
  if (manner && manner.stone) Object.assign(materials.eyes, { roughness: 0.5, clearcoat: 0.2 });
  if (clay) { materials.skin.roughness = 0.42; materials.skin.sheen = 0; }
  if (wire) for (const k of ['mouth', 'eyes']) { materials[k].dispose(); materials[k] = new THREE.MeshBasicMaterial({ vertexColors: true }); }
  const drawn = wire ? [['mouth', 'mouth'], ['eyes', 'eyes']]
    : clay ? [['skin', 'skin'], ['mouth', 'mouth'], ['eyes', 'eyes'], ['shirt', 'top']]
      : [['skin', 'skin'], ['mouth', 'mouth'], ['eyes', 'eyes'], ...(lashes ? [] : [['brows', shaded ? 'brows' : 'hair']])];
  // A photo has its own brows, and its skin is a mesh of its own (below).
  if (photo) drawn.splice(0, drawn.length, ...drawn.filter(([group]) => group !== 'skin' && group !== 'brows'));
  if (ball) drawn.splice(0, drawn.length, ...drawn.filter(([group]) => group !== 'eyes'));
  // Over the camera's picture the shoulders are the person's own.
  if (opts.headOnly) drawn.splice(0, drawn.length, ...drawn.filter(([group]) => group !== 'shirt'));
  const mats = [];
  drawn.forEach(([group, mat], i) => { const [s, k] = m.groups[group]; geo.addGroup(s, k, i); mats.push(materials[mat]); });
  // Only what is drawn is worked out: the file's own hair and, for a person,
  // its shirt are not.
  const used = new Uint8Array(n);
  for (const group of wire ? ['skin', 'mouth', 'eyes', 'shirt'] : photo ? [...drawn.map((d) => d[0]), 'skin'] : drawn.map((d) => d[0])) { const [s, k] = m.groups[group]; for (let i = s; i < s + k; i++) used[a.index[i]] = 1; }
  const live3 = Uint16Array.from({ length: n }, (_, i) => i).filter((i) => used[i]);
  const mesh = new THREE.Mesh(geo, mats);
  mesh.frustumCulled = false;
  mesh.castShadow = mesh.receiveShadow = fine;
  const root = new THREE.Group();
  root.add(mesh);
  const face = photo ? photoSkin(pm, photo.picture, { hidden, cap, scalp, hair: strands, bare: !!cut, deep: cut && SHAVEN.includes(r.hairStyle) ? 1 : 0.3, rest: (i) => a.position[i] * m.positionScale, shadows: fine, look: manner, drawn: drawing }) : null;
  if (face) root.add(face.mesh);
  if (outfit) root.add(outfit.root);
  if (lashes) root.add(lashes.mesh);
  // How far forward the face goes at a place: where round eyes stand.
  const ahead = (x, y) => { let z = 0; for (let i = 0; i < n; i++) if (a.cls[i] === SKIN && Math.hypot(base[3 * i] - x, base[3 * i + 1] - y) < 0.010) z = Math.max(z, base[3 * i + 2]); return z; };
  const balls = ball ? ballEyes(joints.slice(2, 4), ahead, drawing, toneOf(pm, photo.picture)) : null;
  if (balls) root.add(balls.root);
  const nets = wire ? wireNets(m, geo, opts.headOnly) : null;
  if (nets) root.add(...nets.meshes);

  // The beard follows the skin under it, vertex by vertex.
  const fur = !photo && worn && worn.fur, furGeo = fur ? new THREE.BufferGeometry() : null;
  if (fur) {
    furGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(fur.ids.length * 3), 3).setUsage(THREE.DynamicDrawUsage));
    furGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(fur.ids.length * 3), 3).setUsage(THREE.DynamicDrawUsage));
    furGeo.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(fur.ids.flatMap((id, j) => { const k = 0.8 + 0.5 * ((j * 0.618) % 1); return [brow.r * k, brow.g * k, brow.b * k]; })), 3));
    furGeo.setIndex(fur.index);
    for (const [name, from] of shaded ? [['vxRest', geo.attributes.vxRest], ['vxRestN', geo.attributes.vxRestN]] : []) furGeo.setAttribute(name, new THREE.BufferAttribute(Float32Array.from(Array.from(fur.ids).flatMap((id) => [from.getX(id), from.getY(id), from.getZ(id)])), 3));
    if (shaded) furGeo.setAttribute('vxEdge', new THREE.BufferAttribute(Float32Array.from(fur.lift, (l) => Math.max(0, Math.min(1, l / 0.0042))), 1));
    const x = new THREE.Mesh(furGeo, materials.hair);
    x.receiveShadow = fine;
    x.frustumCulled = false;
    root.add(x);
  }

  // --- Animation ---
  const targets = opts.shapeNames.map((name) => (name === 'tongueOut' ? [] : ARKIT_TO_GNM[name] || []).map(([t, g]) => [m.shapeByName.get(t), g]).filter((t) => t[0]));
  const blinks = ['eyeBlinkLeft', 'eyeBlinkRight'].map((k) => opts.shapeNames.indexOf(k));
  const weights = new Map();
  const R = new THREE.Matrix4(), qh = new THREE.Quaternion(), qe = new THREE.Quaternion(), e = new THREE.Euler();
  const v = new THREE.Vector3();

  const gain = drawnUp ? drawnUp.gain : null, turn = new THREE.Matrix4();

  const habit = photo ? Object.entries(photo.habit || {}).filter(([k, w]) => m.shapeByName.has(k) && Math.abs(w) > 0.01) : [];
  const nudge = (name, w) => { const s = m.shapeByName.get(name); weights.set(s, (weights.get(s) || 0) + w); };

  // The file's own tongue is the one at rest in the mouth. One that is out is
  // another (gnm-tongue.js), and that one makes room for it.
  const resting = [];
  for (let i = 0; i < n; i++) if (a.cls[i] === TONGUE) resting.push(i);
  const colourOut = manner && (manner.stone || manner.flat === 'manga') ? flat[TONGUE] : wire ? col('#5a2036') : calm(col('#d0606b'), real ? 0.16 : 0.06);
  const tongue = createTongue(m, SKIN, Math.hypot(...joints[2].map((x, i) => x - joints[3][i])) / EYES_APART, colourOut, { shadows: fine, drawn: drawing, line: wire ? '#ff7f98' : null, stone: !!(manner && manner.stone) });
  root.add(tongue.root);

  const seal = photo ? createSeal(lipsOf(m, base, n)) : null;
  // Its lower teeth stand on the lip like beads: a little further down, behind it.
  if (photo) { const [, s, k, scale] = m.shapeByName.get('jaw_drop'); for (let i = s; i < s + k; i++) if (a.cls[a.shapeIndex[i]] === TEETH && a.shapeDelta[3 * i + 1] * scale < -0.004) base[3 * a.shapeIndex[i] + 1] -= 0.0018; }
  function deform(st) {
    weights.clear();
    // Some open eyes read as half shut: that much is this person's, not a blink.
    const blink = (side, w) => worn && !photo ? Math.max(0, w - worn.lids[side]) / (1 - worn.lids[side]) : w;
    for (let i = 0; i < targets.length; i++) {
      const w = i === blinks[0] || i === blinks[1] ? blink(i === blinks[0] ? 0 : 1, st.shapes[i]) : st.shapes[i];
      if (w > 0.004) for (const [s, g] of targets[i]) weights.set(s, (weights.get(s) || 0) + w * g);
    }
    // GNM's neutral lids sit low and its mouth is slack: at rest, open one and
    // lift the other a touch, or everyone looks bored. Gone in a blink.
    // A photo's owner has a resting face of their own, measured.
    if (photo) for (const [name, w] of habit) {
      const lid = name.startsWith('eyes_closed') || name.startsWith('upper_lid') || name.startsWith('lid_') ? st.shape(name.endsWith('_l') ? 'eyeBlinkLeft' : 'eyeBlinkRight') : 0;
      nudge(name, w * (1 - Math.min(1, lid * 1.35)));
    }
    else for (const side of ['Left', 'Right']) {
      const l = side === 'Left' ? '_l' : '_r';
      nudge('upper_lid_raiser' + l, (cartoon ? 0.85 : 0.45) * (1 - Math.min(1, blink(side === 'Left' ? 0 : 1, st.shape('eyeBlink' + side)) * 1.5)));
      nudge('lip_corner_puller' + l, 0.1 * (1 - Math.min(1, st.shape('mouthFrown' + side) * 3)));
    }
    // A tongue needs the lips apart, whatever the jaw was measured at.
    const out = st.shape('tongueOut') || 0;
    if (out > 0.01) nudge('jaw_drop', Math.max(0, 0.45 * Math.min(1, out * 2) - (st.shape('jawOpen') || 0)));
    pos.set(base);
    for (const [s, w0] of weights) {
      const k = Math.min(1, w0) * s[3];
      for (let i = s[1], end = s[1] + s[2]; i < end; i++) {
        const p = a.shapeIndex[i] * 3, d = i * 3;
        const g = gain ? k * gain[p / 3] : k;
        pos[p] += a.shapeDelta[d] * g; pos[p + 1] += a.shapeDelta[d + 1] * g; pos[p + 2] += a.shapeDelta[d + 2] * g;
      }
    }
    if (seal) seal(pos, shutness(st.shape));
    if (out > 0.01) for (const i of resting) { pos[i * 3 + 1] -= 0.007 * Math.min(1, out * 3); pos[i * 3 + 2] -= 0.010 * Math.min(1, out * 3); }
    // Eyes turn in their sockets, then the head turns on the neck.
    const S = st.shape;
    const eyes = [1, 2].map((k) => {
      const side = k === 1 ? 'Left' : 'Right', sgn = k === 1 ? 1 : -1;
      const yaw = sgn * (S('eyeLookOut' + side) - S('eyeLookIn' + side)) * 0.6;
      const pitch = (S('eyeLookDown' + side) - S('eyeLookUp' + side)) * 0.5;
      return new THREE.Matrix4().makeRotationFromQuaternion(qe.setFromEuler(e.set(pitch, yaw, 0, 'YXZ'))).elements;
    });
    qh.set(st.q[0], st.q[1], st.q[2], st.q[3]);
    const M = R.makeRotationFromQuaternion(qh).elements, J = joints[1];
    turn.copy(R).setPosition(v.set(-J[0], -J[1], -J[2]).applyQuaternion(qh).add(eye.set(...J)));
    if (outfit) outfit.move(st, turn, (st.time === undefined ? performance.now() : st.time) / 1000);
    if (balls) balls.move(st, turn);
    tongue.move(pos, turn, out, st.tongueSide || 0, st.tongueUp || 0);
    if (shaded) { shaded.turn(R); shaded.look(pos, joints, eyes); if (!stone) shaded.fold(st.shape); }
    for (let q = 0; q < live3.length; q++) {
      const i = live3[q], p = i * 3;
      let x = pos[p], y = pos[p + 1], z = pos[p + 2];
      const ek = a.eye[i];
      if (ek) {
        const E = eyes[ek - 1], O = joints[ek + 1];
        const dx = x - O[0], dy = y - O[1], dz = z - O[2];
        x = O[0] + E[0] * dx + E[4] * dy + E[8] * dz;
        y = O[1] + E[1] * dx + E[5] * dy + E[9] * dz;
        z = O[2] + E[2] * dx + E[6] * dy + E[10] * dz;
      }
      const w = a.headWeight[i] / 255;
      if (w > 0) {
        const dx = x - J[0], dy = y - J[1], dz = z - J[2];
        x += (J[0] + M[0] * dx + M[4] * dy + M[8] * dz - x) * w;
        y += (J[1] + M[1] * dx + M[5] * dy + M[9] * dz - y) * w;
        z += (J[2] + M[2] * dx + M[6] * dy + M[10] * dz - z) * w;
      }
      pos[p] = x; pos[p + 1] = y; pos[p + 2] = z;
    }
    // Normals from the deformed surface, only for what is drawn.
    nor.fill(0);
    for (const group of face ? [...drawn.map((d) => d[0]), 'skin'] : drawn.map((d) => d[0])) {
      const [s, k] = m.groups[group];
      addNormals(pos, nor, index, s, k);
    }
    if (face) face.follow(pos, nor);
    if (lashes) lashes.move(pos, nor, M, st.tall || 480);
    if (fur) {
      const p = furGeo.attributes.position.array, q = furGeo.attributes.normal.array;
      fur.ids.forEach((id, j) => {
        const l = fur.lift[j] / (Math.hypot(nor[3 * id], nor[3 * id + 1], nor[3 * id + 2]) || 1);
        for (let x = 0; x < 3; x++) p[3 * j + x] = pos[3 * id + x] + nor[3 * id + x] * l;
      });
      q.fill(0);
      addNormals(p, q, fur.index, 0, fur.index.length);
      furGeo.attributes.position.needsUpdate = furGeo.attributes.normal.needsUpdate = true;
    }
    // Left at whatever length they are: the shader normalises.
    posAttr.needsUpdate = true;
    norAttr.needsUpdate = true;
  }

  // --- Hands: made the first time this avatar shows one ---
  let hands = null, handsAsked = false, disposed = false;
  // The point the tracker's head translation speaks of: between the eyes and
  // a little under them (the origin of MediaPipe's canonical face).
  const anchor = m.joints[2].map((x, i) => (x + m.joints[3][i]) / 2);
  anchor[1] -= 0.027;
  // That origin lies deeper than the eyeballs.
  const origin = [anchor[0], anchor[1], anchor[2] - 0.025], neck = joints[1];
  const eye = new THREE.Vector3();

  function placeHands(st, scale, dist) {
    if (hands) hands.root.visible = false;
    if (!st.hands || !st.hands.length) return;
    if (!hands) {
      if (!handsAsked) {
        handsAsked = true;
        loadHand().then((shape) => { if (!disposed) hands = createHands(shape, { skin: tone(skin), flush: tone(flush), shirt: tone(shirt), shadows: fine, wire: wire ? WIRE.line : null, curve: shaded && !photo ? curved : null }); })
          .catch((err) => console.warn('[Avatar] 3D hands unavailable:', err && err.message ? err.message : err));
      }
      return;
    }
    hands.place(st.hands, { head: handsFrom(root, scale, { neck, anchor, turn: qh }), t: st.t, dist, scale, camera: mine.camera.position });
    hands.root.visible = true;
  }

  return {
    look,
    deform,
    // st: { shapes, shape(name), q, t (cm, camera space), tongueSide: -1 to 1, tongueUp: 0-1, hands: [{ right, a, p,
    // pts }] (see FaceAvatar), room: 0-1, how far the picture opens, light:
    // { exposure, tint } of the scene behind, or null, around: see walkRound() in stage.js,
    // or null, time: ms (now), over: draw it where the
    // tracker saw it in the picture instead of framing it: { tan (of half the
    // camera's vertical field of view), scale, view: [picture width, height, and
    // the x, y, width, height of the part this canvas shows] } }. False = nothing was
    // drawn (the context is gone): the caller falls back.
    draw(ctx, w, h, st) {
      if (disposed || !live(mine)) return false;
      st.tall = h;
      deform(st);
      dot.value = Math.max(3, h / 92);
      const { scale, dist } = frameHead(mine, root, st, w, h, { neck, origin, turn: qh });
      placeHands(st, scale, dist);
      if (st.around) walkRound(mine, st.around);
      const simple = !opts.full && (opts.light || mine.slow);
      if (outfit) { outfit.simple(simple); outfit.size(st.over ? h * st.over.view[1] / st.over.view[5] : h, mine.camera.fov); }
      paint(mine, ctx, w, h, { root, others: hands ? [hands.root] : [], scale, shadows: fine && !simple, light: st.light });
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      geo.dispose();
      if (nets) nets.dispose();
      if (furGeo) furGeo.dispose();
      if (face) face.dispose();
      if (outfit) outfit.dispose();
      if (balls) balls.dispose();
      if (lashes) lashes.dispose();
      tongue.dispose();
      if (hands) hands.dispose();
      Object.values(materials).forEach((x) => x.dispose());
      if (shaded) shaded.dispose();
      dropStage();
    },
  };
}
