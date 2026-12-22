// The avatar camera's 3D head (PROTOTYPE; see docs/avatar-camera.md).
//
// Google's GNM head (Apache-2.0), baked by scripts/gnm-convert.py into
// src/assets/avatar/gnm-head.bin, drawn with the app's vendored Three.js.
// An ES module, loaded with import() by face-avatar.js the first time an avatar
// is drawn in the `3d` style; until it is ready, or if anything here fails, the
// caller draws its cartoon head instead.
//
// ONE WebGL context for every avatar on the page. Each head is rendered into
// the same canvas in turn and copied onto its own 2D canvas by the caller, in
// the same task (so no preserveDrawingBuffer). A context per head would run
// into Chromium's 16-context limit, which kills the OLDEST one — the user's own
// camera pipeline.
//
// Expressions are added up on the CPU, not as GPU morph targets: they are
// sparse (7% of the vertices), so a frame is a few tens of thousands of
// additions, where 64 dense targets would be a texture of tens of megabytes.
import * as THREE from '../assets/three/three.min.js';
import { coarseNet } from './coarse.js';
import { fineMaterials, lidEdges } from './gnm-shading.js';
import { createHands, loadHand } from './hands.js';
import { dress } from './traits-head.js';
export { decodeTraits } from './traits.js';

const SKIN = 0, SOCK = 1, GUM = 2, TEETH = 3, TONGUE = 4, SCLERA = 5, IRIS = 6, PUPIL = 7, LASH = 8, HAIR = 9, BROW = 10, CLOTH = 11;
const TYPES = { i2: Int16Array, u2: Uint16Array, u1: Uint8Array, i1: Int8Array };
const HAIR_LONG = 3;    // the style that also wears the 'curtain' group
const HAIR_STYLES = 4;
const TONGUE_UP = 0.011, TONGUE_DROOP = 0.004, TONGUE_REACH = 0.006, TONGUE_SIDE = 0.014;   // metres
const EYE_COLORS = ['#6b4a2f', '#3f2a1c', '#4f7596', '#5f7f55', '#7d6a3f', '#5b6b78'];

// ARKit blendshape (what the tracker reports and the wire carries) → GNM's
// named expressions, which follow the Android OpenXR face-tracking set. The two
// describe the same muscles; where OpenXR splits a shape in quarters, one ARKit
// shape drives them all. [target, gain]
const both = (n, g = 1) => [[n + '_l', g], [n + '_r', g]];
const lr = (arkit, n, g = 1) => ({ [arkit + 'Left']: [[n + '_l', g]], [arkit + 'Right']: [[n + '_r', g]] });
export const ARKIT_TO_GNM = {
  ...lr('browDown', 'brow_lowerer'),
  browInnerUp: both('inner_brow_raiser'),
  ...lr('browOuterUp', 'outer_brow_raiser'),
  cheekPuff: both('cheek_puff'),
  ...lr('cheekSquint', 'cheek_raiser'),
  // The tracker reports about 0.6 for a lid that is fully shut.
  ...lr('eyeBlink', 'eyes_closed', 1.35),
  ...lr('eyeSquint', 'lid_tightener'),
  ...lr('eyeWide', 'upper_lid_raiser'),
  ...lr('eyeLookDown', 'eyes_look_down'),
  ...lr('eyeLookUp', 'eyes_look_up'),
  // "In" is toward the nose: the subject's left eye looking in looks right.
  eyeLookInLeft: [['eyes_look_right_l', 1]], eyeLookOutLeft: [['eyes_look_left_l', 1]],
  eyeLookInRight: [['eyes_look_left_r', 1]], eyeLookOutRight: [['eyes_look_right_r', 1]],
  jawOpen: [['jaw_drop', 1]],
  jawForward: [['jaw_thrust', 1]],
  jawLeft: [['jaw_sideways_left', 1]], jawRight: [['jaw_sideways_right', 1]],
  mouthClose: [['lips_toward', 1]],
  mouthFunnel: [['lip_funneler_lb', 1], ['lip_funneler_lt', 1], ['lip_funneler_rb', 1], ['lip_funneler_rt', 1]],
  mouthPucker: both('lip_pucker'),
  mouthLeft: [['mouth_left', 1]], mouthRight: [['mouth_right', 1]],
  ...lr('mouthSmile', 'lip_corner_puller'),
  ...lr('mouthFrown', 'lip_corner_depressor'),
  ...lr('mouthDimple', 'dimpler'),
  ...lr('mouthStretch', 'lip_stretcher'),
  ...lr('mouthPress', 'lip_pressor'),
  mouthRollLower: [['lip_suck_lb', 1], ['lip_suck_rb', 1]],
  mouthRollUpper: [['lip_suck_lt', 1], ['lip_suck_rt', 1]],
  mouthShrugLower: [['chin_raiser_b', 1]], mouthShrugUpper: [['chin_raiser_t', 1]],
  ...lr('mouthUpperUp', 'upper_lip_raiser'),
  ...lr('mouthLowerDown', 'lower_lip_depressor'),
  ...lr('noseSneer', 'nose_wrinkler'),
  tongueOut: [['tongue_out', 1]],
};

const EXPOSURE = 0.92;
const KEY_DIR = new THREE.Vector3(-0.6, 0.75, 1.0);   // toward the main light

let model = null;       // Promise of the parsed file
let stage = null;       // the shared renderer, while any head is alive
let heads = 0;

export function parse(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, false) !== 0x56584748) throw new Error('not a VXGH file');
  const len = dv.getUint32(4, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, len)));
  const at = 8 + len;
  const a = {};
  for (const k of Object.keys(head.arrays)) {
    const [type, off, n] = head.arrays[k];
    a[k] = new TYPES[type](buf, at + off, n);
  }
  head.a = a;
  head.shapeByName = new Map(head.shapes.map((s) => [s[0], s]));
  return head;
}

export function load() {
  if (!model) {
    const url = new URL('../assets/avatar/gnm-head.bin', import.meta.url);
    model = fetch(url).then((r) => {
      if (!r.ok) throw new Error('gnm-head.bin: HTTP ' + r.status);
      return r.arrayBuffer();
    }).then(parse);
    model.catch(() => { model = null; });
  }
  return model;
}

// --- The shared stage -------------------------------------------------------

function createStage() {
  const canvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setClearColor(0, 0);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = EXPOSURE;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(21, 4 / 3, 0.2, 4);
  scene.add(new THREE.HemisphereLight('#e6ecff', '#8a6a5a', 1.15));
  const key = new THREE.DirectionalLight('#fff1e0', 2.1);
  key.position.copy(KEY_DIR);
  const fill = new THREE.DirectionalLight('#cfe0ff', 0.45);
  fill.position.set(1, 0.1, 0.7);
  const rim = new THREE.DirectionalLight('#dbe8ff', 2.4);
  rim.position.set(0.7, 0.6, -1);
  scene.add(key, fill, rim);
  // Shadows are for the finer heads only: draw() turns them on per head.
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  key.shadow.mapSize.set(512, 512);
  key.shadow.bias = -0.0015;
  key.shadow.normalBias = 0.0012;
  Object.assign(key.shadow.camera, { left: -0.24, right: 0.24, top: 0.24, bottom: -0.24, near: 0.1, far: 1.1 });
  scene.add(key.target);
  const s = { canvas, renderer, scene, camera, key, keyColor: key.color.clone(), lost: false };
  s.onLost = (e) => { e.preventDefault(); s.lost = true; };
  canvas.addEventListener('webglcontextlost', s.onLost);
  return s;
}

function releaseStage() {
  const s = stage;
  stage = null;
  if (!s) return;
  s.canvas.removeEventListener('webglcontextlost', s.onLost);
  s.key.dispose();
  s.renderer.dispose();
  s.renderer.forceContextLoss();
  s.canvas.width = s.canvas.height = 0;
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
  return { identity, hair: Math.floor(r() * HAIR_STYLES), eyes: EYE_COLORS[Math.floor(r() * EYE_COLORS.length)] };
}

// A camera's colours. Lit, a colour comes out darker than it was painted: PAINT,
// measured on grey heads, brings a face back to what the camera saw.
const PAINT = 1.45;
function ownColours(traits) {
  const out = {};
  for (const k of ['skin', 'hair', 'brow', 'iris', 'lips', 'shirt', 'frame']) out[k] = new THREE.Color().setRGB(...traits[k].map((v) => v / 255), THREE.SRGBColorSpace);
  return out;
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

// opts: { seed: uint32, skin, hair, shirt: '#rrggbb', material: 'clay' or
// 'wire' (else a person), headOnly: no shirt, look: overrides of lookFor(seed), fine: the finer
// skin, hair, eyes and shadows of gnm-shading.js (a person's only), traits: the
// looks of a real person (traits.js), instead of seed, colours and look }
// → { draw(ctx, w, h, state) → boolean, dispose() }
export async function createHead(opts) {
  const m = await load();
  if (!stage || stage.lost) {
    if (stage) releaseStage();
    stage = createStage();
  }
  heads++;
  const mine = stage;
  const clay = opts.material === 'clay', wire = opts.material === 'wire', bare = clay || wire;
  const a = m.a, n = m.vertices;
  const own = opts.traits || null;
  const look = Object.assign(lookFor(opts.seed), opts.look, own && { identity: [], hair: 0 });
  if (bare) look.hair = 0;

  // The face at rest: the template plus this peer's identity.
  const base = new Float32Array(n * 3);
  for (let i = 0; i < base.length; i++) base[i] = a.position[i] * m.positionScale;
  const H = m.hair;
  for (let i = 0; !own && i < H.count * 3; i++) {
    base[H.first * 3 + i] += a.hairNormal[i] / 127 * a.hairLift[look.hair * H.count + (i / 3 | 0)] * 1e-6;
  }
  const joints = m.joints.map((j) => j.slice());
  look.identity.forEach((w, c) => {
    const k = w * m.identityScale[c], off = c * n * 3;
    for (let i = 0; i < base.length; i++) base[i] += a.identity[off + i] * k;
    joints.forEach((j, ji) => { for (let x = 0; x < 3; x++) j[x] += m.jointIdentity[c][ji][x] * w; });
  });

  const worn = own ? dress(m, base, joints, own, { SKIN, HAIR, BROW, CLOTH }) : null;

  // --- Colour ---
  const col = (hex) => new THREE.Color(hex);
  const calm = (c, k) => { const g = c.r * 0.3 + c.g * 0.59 + c.b * 0.11; return c.lerp(new THREE.Color(g, g, g), k); };
  const seen = own && ownColours(own);
  if (own) { calm(seen.skin, 0.2).multiplyScalar(1.1); seen.lips.lerp(seen.skin, 0.12); calm(seen.shirt, 0.15); }
  const skin = own ? seen.skin : calm(col(opts.skin), 0.22), hair = own ? seen.hair : calm(col(opts.hair), 0.25), iris = own ? seen.iris : col(look.eyes);
  const shirt = own ? seen.shirt : calm(col(opts.shirt), 0.3), brow = own ? seen.brow : hair;
  const lip = own ? seen.lips : skin.clone().lerp(col('#a8323c').multiplyScalar(0.4 + skin.r), 0.42).multiplyScalar(0.85);
  const flush = skin.clone().lerp(col('#e0453c').multiplyScalar(0.35 + skin.r), own ? 0.08 : 0.24);
  const flat = {
    [SOCK]: col('#7a2a2c'), [GUM]: col('#c4606a'), [TEETH]: col('#f3eee2'), [TONGUE]: calm(col('#b0545c'), 0.2),
    [SCLERA]: col('#f1eeea'), [IRIS]: iris, [PUPIL]: col('#050505'),
  };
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
  const color = new Uint8Array(n * 3);
  const c = new THREE.Color();
  // The tongue's vertices, each with how near the tip it is (0-1).
  const tongue = [];
  for (let i = 0; i < n; i++) if (a.cls[i] === TONGUE) tongue.push(i);
  const zs = tongue.map((i) => base[i * 3 + 2]), z0 = Math.min(...zs), z1 = Math.max(...zs);
  const tip = zs.map((z) => (z - z0) / (z1 - z0));
  for (let i = 0; i < n; i++) {
    const k = a.cls[i], ao = a.ao[i] / 255;
    if (k === SKIN) c.copy(skin).lerp(flush, a.blush[i] / 255).lerp(lip, a.aux[i] / 255);
    else if (k === LASH) c.copy(skin).multiplyScalar(0.16);
    else if (k >= CLOTH) c.copy(shirt);
    else if (worn && k >= HAIR) c.copy(k === BROW ? brow : hair).multiplyScalar(k === HAIR ? worn.shade[i] : 1);
    else if (k >= HAIR) c.copy(hair).multiplyScalar(k === HAIR ? 0.72 + 0.4 * a.aux[i] / 255 : 0.8);
    else c.copy(flat[k]);
    if (worn && k === SKIN && worn.beard[i]) c.lerp(brow, worn.beard[i]);
    // Light that reaches a crease has bounced off skin: it goes red before it
    // goes dark.
    color[i * 3] = 255 * Math.min(1, c.r * ao ** 0.75);
    color[i * 3 + 1] = 255 * Math.min(1, c.g * ao ** 1.15);
    color[i * 3 + 2] = 255 * Math.min(1, c.b * ao ** 1.2);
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
  geo.setIndex(new THREE.BufferAttribute(a.index, 1));
  const materials = {
    skin: new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.52, sheen: 0.35, sheenRoughness: 0.5, sheenColor: flush }),
    mouth: new THREE.MeshLambertMaterial({ vertexColors: true }),
    eyes: new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.25, clearcoat: 1, clearcoatRoughness: 0.06 }),
    hair: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, side: THREE.DoubleSide }),
    top: new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }),
  };
  if (own) for (const k of ['skin', 'hair', 'top']) materials[k].color.setScalar(PAINT);
  let fine = null;
  if (opts.fine && !bare && !own) {
    // The template at rest, not this peer's face: the detail sits at the same
    // places (nose, ears, lips) whatever the identity.
    const rest = new Float32Array(n * 3), restN = new Float32Array(n * 3), mask = new Uint8Array(n * 2);
    for (let i = 0; i < rest.length; i++) rest[i] = a.position[i] * m.positionScale;
    addNormals(rest, restN, a.index, 0, a.index.length);
    if (!m.lids) m.lids = lidEdges(rest, a.index, a.cls, m.groups.skin, m.joints);
    fine = fineMaterials(look.hair, { iris, key: KEY_DIR, eyes: m.joints.slice(2, 4), lids: m.lids });
    for (const k of ['skin', 'hair', 'eyes']) materials[k].dispose();
    Object.assign(materials, { skin: fine.skin, hair: fine.hair, brows: fine.brows, eyes: fine.eyes });
    for (let i = 0; i < n; i++) { mask[i * 2] = a.cls[i] === SKIN ? a.aux[i] : 0; mask[i * 2 + 1] = a.blush[i]; }
    fine.attributes(geo, rest, restN, mask);
  }
  if (clay) { materials.skin.roughness = 0.42; materials.skin.sheen = 0; }
  if (wire) for (const k of ['mouth', 'eyes']) { materials[k].dispose(); materials[k] = new THREE.MeshBasicMaterial({ vertexColors: true }); }
  const drawn = wire ? [['mouth', 'mouth'], ['eyes', 'eyes']]
    : clay ? [['skin', 'skin'], ['mouth', 'mouth'], ['eyes', 'eyes'], ['shirt', 'top']]
      : [['skin', 'skin'], ['mouth', 'mouth'], ['eyes', 'eyes'], ['brows', fine ? 'brows' : 'hair'], ['hair', 'hair'], ['shirt', 'top']];
  // Over the camera's picture the shoulders are the person's own.
  if (opts.headOnly) drawn.splice(0, drawn.length, ...drawn.filter(([group]) => group !== 'shirt'));
  if (worn ? worn.long : !bare && look.hair === HAIR_LONG) drawn.push(['curtain', 'hair']);
  const mats = [];
  drawn.forEach(([group, mat], i) => { const [s, k] = m.groups[group]; geo.addGroup(s, k, i); mats.push(materials[mat]); });
  const mesh = new THREE.Mesh(geo, mats);
  mesh.frustumCulled = false;
  mesh.castShadow = mesh.receiveShadow = !!fine;
  const root = new THREE.Group();
  root.add(mesh);
  const nets = wire ? wireNets(m, geo, opts.headOnly) : null;
  if (nets) root.add(...nets.meshes);
  const glasses = worn && worn.glasses ? new THREE.Mesh(worn.glasses, new THREE.MeshStandardMaterial({ color: seen.frame, roughness: 0.35 })) : null;
  if (glasses) { glasses.frustumCulled = false; glasses.matrixAutoUpdate = false; root.add(glasses); }

  // The beard follows the skin under it, vertex by vertex.
  const fur = worn && worn.fur, furGeo = fur ? new THREE.BufferGeometry() : null;
  if (fur) {
    furGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(fur.ids.length * 3), 3).setUsage(THREE.DynamicDrawUsage));
    furGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(fur.ids.length * 3), 3).setUsage(THREE.DynamicDrawUsage));
    furGeo.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(fur.ids.flatMap((id, j) => { const k = 0.8 + 0.5 * ((j * 0.618) % 1); return [brow.r * k, brow.g * k, brow.b * k]; })), 3));
    furGeo.setIndex(fur.index);
    const x = new THREE.Mesh(furGeo, materials.hair);
    x.frustumCulled = false;
    root.add(x);
  }

  // --- Animation ---
  const targets = opts.shapeNames.map((name) => (ARKIT_TO_GNM[name] || []).map(([t, g]) => [m.shapeByName.get(t), g]).filter((t) => t[0]));
  const blinks = ['eyeBlinkLeft', 'eyeBlinkRight'].map((k) => opts.shapeNames.indexOf(k));
  const weights = new Map();
  const R = new THREE.Matrix4(), qh = new THREE.Quaternion(), qe = new THREE.Quaternion(), e = new THREE.Euler();
  const v = new THREE.Vector3();
  const index = a.index;

  const nudge = (name, w) => { const s = m.shapeByName.get(name); weights.set(s, (weights.get(s) || 0) + w); };

  // The baked shade of the tongue is that of a shut mouth: out in the light, it
  // has its own colour.
  let litTongue = 0;
  function lightTongue(out) {
    if (Math.abs(out - litTongue) < 0.02) return;
    litTongue = out;
    const pink = col('#c9626c');
    tongue.forEach((i, j) => {
      const ao = a.ao[i] / 255, k = out * Math.min(1, tip[j] * 1.6);
      c.copy(flat[TONGUE]).lerp(pink, k);
      [0.75, 1.15, 1.2].forEach((e2, x) => { color[i * 3 + x] = 255 * Math.min(1, [c.r, c.g, c.b][x] * (ao ** e2 * (1 - k) + 0.95 * k)); });
    });
    colAttr.needsUpdate = true;
  }

  function deform(st) {
    weights.clear();
    // Some open eyes read as half shut: that much is this person's, not a blink.
    const blink = (side, w) => worn ? Math.max(0, w - worn.lids[side]) / (1 - worn.lids[side]) : w;
    for (let i = 0; i < targets.length; i++) {
      const w = i === blinks[0] || i === blinks[1] ? blink(i === blinks[0] ? 0 : 1, st.shapes[i]) : st.shapes[i];
      if (w > 0.004) for (const [s, g] of targets[i]) weights.set(s, (weights.get(s) || 0) + w * g);
    }
    // GNM's neutral lids sit low and its mouth is slack: at rest, open one and
    // lift the other a touch, or everyone looks bored. Gone in a blink.
    for (const side of ['Left', 'Right']) {
      const l = side === 'Left' ? '_l' : '_r';
      nudge('upper_lid_raiser' + l, 0.45 * (1 - Math.min(1, blink(side === 'Left' ? 0 : 1, st.shape('eyeBlink' + side)) * 1.5)));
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
        pos[p] += a.shapeDelta[d] * k; pos[p + 1] += a.shapeDelta[d + 1] * k; pos[p + 2] += a.shapeDelta[d + 2] * k;
      }
    }
    if (out > 0.01) {
      // The baked file sets the tongue back and down so that it does not hide
      // the teeth; coming out it must clear them and the lip, and hangs a little.
      const o = Math.min(1, out * 2);   // clear of the lip before it is far out
      tongue.forEach((i, j) => {
        const f = tip[j];
        pos[i * 3] += o * (st.tongueSide || 0) * TONGUE_SIDE * f * f;   // the tip swings, the root stays
        pos[i * 3 + 1] += o * (TONGUE_UP - TONGUE_DROOP * f * f * f);
        pos[i * 3 + 2] += o * (0.009 + TONGUE_REACH * f);
      });
    }
    lightTongue(Math.min(1, out));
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
    if (glasses) glasses.matrix.copy(R).setPosition(v.set(-J[0], -J[1], -J[2]).applyQuaternion(qh).add(eye.set(...J)));
    if (fine) { fine.turn(R); fine.look(pos, joints, eyes); }
    for (let i = 0; i < n; i++) {
      const p = i * 3;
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
    for (const [group] of drawn) {
      const [s, k] = m.groups[group];
      addNormals(pos, nor, index, s, k);
    }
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
  let hands = null, handsAsked = false;
  const tone = (x) => own ? x.clone().multiplyScalar(PAINT) : x;
  // The point the tracker's head translation speaks of: between the eyes and
  // a little under them (the origin of MediaPipe's canonical face).
  const anchor = joints[2].map((x, i) => (x + joints[3][i]) / 2);
  anchor[1] -= 0.027;
  const eye = new THREE.Vector3();

  function placeHands(st, s, dist) {
    if (hands) hands.root.visible = false;
    if (!st.hands || !st.hands.length) return;
    if (!hands) {
      if (!handsAsked) {
        handsAsked = true;
        loadHand().then((shape) => { if (!disposed) hands = createHands(shape, { skin: tone(skin), flush: tone(flush), shirt: tone(shirt), shadows: !!fine, wire: wire ? WIRE.line : null }); })
          .catch((err) => console.warn('[Avatar] 3D hands unavailable:', err && err.message ? err.message : err));
      }
      return;
    }
    // Where that point is drawn, the head having turned on its neck.
    v.set(...anchor).sub(eye.set(...joints[1])).applyQuaternion(qh).add(eye).multiplyScalar(s).add(root.position);
    hands.place(st.hands, { head: v, t: st.t, dist, scale: s, camera: mine.camera.position });
    hands.root.visible = true;
  }

  // The origin of MediaPipe's canonical face lies deeper than the eyeballs.
  const origin = anchor.slice();
  origin[2] -= 0.025;

  function placeOver(st, s) {
    const { camera } = mine, [fw, fh, x, y, w, h] = st.over.view;
    v.set(...origin).sub(eye.set(...joints[1])).applyQuaternion(qh).add(eye).multiplyScalar(s);
    root.position.set(st.t[0] / 100, st.t[1] / 100, st.t[2] / 100).sub(v);
    camera.position.set(0, 0, 0);
    camera.rotation.set(0, 0, 0);
    camera.fov = Math.atan(st.over.tan) * 360 / Math.PI;
    camera.aspect = fw / fh;
    camera.near = 0.05;
    camera.setViewOffset(fw, fh, x, y, w, h);
    camera.updateProjectionMatrix();
  }

  let disposed = false;
  return {
    look,
    deform,
    // st: { shapes, shape(name), q, t (cm, camera space), tongueSide: -1 to 1, hands: [{ right, a, p,
    // pts }] (see FaceAvatar), room: 0-1, how far the picture opens, light:
    // { exposure, tint } of the scene behind, or null, over: draw it where the
    // tracker saw it in the picture instead of framing it: { tan (of half the
    // camera's vertical field of view), scale, view: [picture width, height, and
    // the x, y, width, height of the part this canvas shows] } }. False = nothing was
    // drawn (the context is gone): the caller falls back.
    draw(ctx, w, h, st) {
      if (disposed || mine.lost || mine !== stage) return false;
      const { renderer, scene, camera, canvas, key } = mine;
      // The stage only grows: heads of two sizes would otherwise resize it at
      // every draw. Each is drawn in its lower left corner.
      if (canvas.width < w || canvas.height < h) renderer.setSize(Math.max(canvas.width, w), Math.max(canvas.height, h), false);
      renderer.setViewport(0, 0, w, h);
      deform(st);
      // Where the head is, gently: it stays in frame however the person moves.
      const dist = Math.min(120, Math.max(25, -st.t[2]));
      const lim = (x, l) => Math.max(-l, Math.min(l, x));
      let s = Math.min(1.3, Math.max(0.7, 50 / dist)) * 0.98;
      if (st.over) s = st.over.scale;
      root.scale.setScalar(s);
      if (st.over) placeOver(st, s);
      else {
        root.position.set(lim(st.t[0] / dist, 0.4) * 0.2, lim(st.t[1] / dist, 0.3) * 0.12 - 0.272 * s, 0);
        camera.aspect = w / h;
        // With a hand up the picture opens, upward and to the sides: the shoulders
        // stay near its lower edge.
        const half = Math.tan(10.5 * Math.PI / 180), open = 1 + 0.35 * (st.room || 0);
        const lift = half * (open - 1) * 0.85;
        camera.fov = Math.atan(half * open) * 360 / Math.PI;
        camera.position.set(0, 0.02 + lift, 1.0);
        camera.lookAt(v.set(0, lift, 0));
        camera.near = 0.2;
        camera.clearViewOffset();
        camera.updateProjectionMatrix();
      }
      // The light follows the head, so the shadow map is spent on it alone.
      key.castShadow = !!fine;
      key.target.position.set(root.position.x, root.position.y + 0.29 * s, root.position.z + 0.03);
      key.position.copy(KEY_DIR).setLength(0.6).add(key.target.position);
      // An evening behind the head is an evening on it, partly: a face must stay
      // readable. Set at every draw, since all heads share the stage.
      const L = st.light;
      renderer.toneMappingExposure = EXPOSURE * (L ? L.exposure ** 0.4 : 1);
      key.color.copy(mine.keyColor);
      if (L) key.color.multiply(c.setRGB(...L.tint));
      placeHands(st, s, dist);
      scene.add(root);
      if (hands) scene.add(hands.root);
      renderer.render(scene, camera);
      scene.remove(root);
      if (hands) scene.remove(hands.root);
      ctx.drawImage(canvas, 0, canvas.height - h, w, h, 0, 0, w, h);
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      geo.dispose();
      if (nets) nets.dispose();
      if (furGeo) furGeo.dispose();
      if (glasses) { glasses.geometry.dispose(); glasses.material.dispose(); }
      if (hands) hands.dispose();
      Object.values(materials).forEach((x) => x.dispose());
      if (--heads === 0) releaseStage();
    },
  };
}
