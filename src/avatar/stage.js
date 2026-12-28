// The one WebGL context every avatar on the page is drawn with. A context per
// head would run into Chromium's 16-context limit, which kills the OLDEST one:
// the user's own camera pipeline. Each head is rendered into this canvas in
// turn, then copied onto its own 2D canvas in the same task (so no
// preserveDrawingBuffer). Made for the first head, released with the last.
import * as THREE from '../assets/three/three.min.js';

export const EXPOSURE = 0.92;
export const KEY_DIR = new THREE.Vector3(-0.6, 0.75, 1.0);   // toward the main light
// The same as the camera sees it, for the drawn heads' own shaders: the light stays
// in the room when the camera walks round the head.
export const seenKey = KEY_DIR.clone().normalize();

const SLOW_MS = 110;

let stage = null, heads = 0;
const v = new THREE.Vector3(), w3 = new THREE.Vector3(), c = new THREE.Color(), quat = new THREE.Quaternion();

function createStage() {
  const canvas = document.createElement('canvas');
  // The stencil keeps the drawn heads' shadows (toon-head.js) where they fall.
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, stencil: true, powerPreference: 'low-power' });
  renderer.setClearColor(0, 0);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = EXPOSURE;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(21, 4 / 3, 0.2, 4);
  const sky = new THREE.HemisphereLight('#e6ecff', '#8a6a5a', 1.15);
  const key = new THREE.DirectionalLight('#fff1e0', 2.1);
  key.position.copy(KEY_DIR);
  const fill = new THREE.DirectionalLight('#cfe0ff', 0.45);
  fill.position.set(1, 0.1, 0.7);
  const rim = new THREE.DirectionalLight('#dbe8ff', 2.4);
  rim.position.set(0.7, 0.6, -1);
  scene.add(sky, key, fill, rim);
  // Shadows are for the finer heads only: draw() turns them on per head.
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.bias = -0.0015;
  key.shadow.normalBias = 0.0012;
  Object.assign(key.shadow.camera, { left: -0.24, right: 0.24, top: 0.24, bottom: -0.24, near: 0.1, far: 1.1 });
  scene.add(key.target);
  const s = { canvas, renderer, scene, camera, key, keyColor: key.color.clone(), lost: false, slow: false, times: [] };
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

// One more head: every take needs its drop.
export function takeStage() {
  if (!stage || stage.lost) {
    if (stage) releaseStage();
    stage = createStage();
  }
  heads++;
  return stage;
}
export function dropStage() { if (--heads === 0) releaseStage(); }
export const live = (s) => s === stage && !!s && !s.lost;

const lim = (x, l) => Math.max(-l, Math.min(l, x));

// Puts the root and the camera where this head's picture wants them.
//   st: see createHead() in gnm-head.js; neck: the point the head turns on, at
//   rest; origin: the point the tracker's translation speaks of, at rest; turn:
//   the head's turn, a quaternion
// → { scale, dist }
export function frameHead(s, root, st, w, h, { neck, origin, turn }) {
  const { camera } = s, dist = Math.min(120, Math.max(25, -st.t[2]));
  let scale = Math.min(1.3, Math.max(0.7, 50 / dist)) * 0.98;
  if (st.over) scale = st.over.scale;
  root.scale.setScalar(scale);
  seenKey.copy(KEY_DIR).normalize();
  if (st.over) {
    const [fw, fh, x, y, vw, vh] = st.over.view;
    v.set(...origin).sub(w3.set(...neck)).applyQuaternion(turn).add(w3).multiplyScalar(scale);
    root.position.set(st.t[0] / 100, st.t[1] / 100, st.t[2] / 100).sub(v);
    camera.position.set(0, 0, 0);
    camera.rotation.set(0, 0, 0);
    camera.fov = Math.atan(st.over.tan) * 360 / Math.PI;
    camera.aspect = fw / fh;
    camera.near = 0.05;
    camera.setViewOffset(fw, fh, x, y, vw, vh);
  } else {
    // Gently: the head stays in frame however the person moves.
    root.position.set(lim(st.t[0] / dist, 0.4) * 0.2, lim(st.t[1] / dist, 0.3) * 0.12 - 0.272 * scale, 0);
    camera.aspect = w / h;
    // With a hand up the picture opens, upward and to the sides: the shoulders
    // stay near its lower edge.
    const half = Math.tan(10.5 * Math.PI / 180), open = 1 + 0.35 * (st.room || 0), lift = half * (open - 1) * 0.85;
    camera.fov = Math.atan(half * open) * 360 / Math.PI;
    camera.position.set(0, 0.02 + lift, 1.0);
    camera.lookAt(v.set(0, lift, 0));
    camera.near = 0.2;
    camera.clearViewOffset();
  }
  camera.updateProjectionMatrix();
  return { scale, dist };
}

// Where hands are placed from: between the eyes and a little under them, the
// head having turned on its neck, in the picture's space.
export function handsFrom(root, scale, { neck, anchor, turn }) {
  return v.set(...anchor).sub(w3.set(...neck)).applyQuaternion(turn).add(w3).multiplyScalar(scale).add(root.position);
}

// Walks the camera round the middle of the head, which stays where it was in the
// picture. around: { yaw, pitch (radians, as VideoScenes.viewMatrix: a positive yaw
// shows the head's side that is on the left of the picture, a positive pitch looks up
// at it), zoom: how far away, 1 = where frameHead() put it }.
// After hands are placed: those are where the front camera sees them.
const PIVOT = 1.0, eul = new THREE.Euler();     // frameHead()'s distance
export function walkRound({ camera }, around) {
  w3.set(0, 0, -PIVOT).applyQuaternion(camera.quaternion).add(camera.position);
  camera.quaternion.multiply(quat.setFromEuler(eul.set(around.pitch, around.yaw, 0, 'YXZ')));
  camera.position.set(0, 0, PIVOT * (around.zoom || 1)).applyQuaternion(camera.quaternion).add(w3);
  // Near the crown, seen from above, the usual one cuts into the hair.
  if (around.zoom < 1 && camera.near > 0.05) { camera.near = 0.05; camera.updateProjectionMatrix(); }
  camera.updateMatrixWorld();
  seenKey.applyQuaternion(quat.copy(camera.quaternion).invert());
}

// Draws what is given and copies it to the head's own canvas. light: { exposure,
// tint } of the scene behind, or null. Everything the heads share is set here,
// at every draw.
export function paint(s, ctx, w, h, { root, others = [], scale, shadows, light }) {
  const { renderer, scene, camera, canvas, key } = s;
  // The stage only grows: heads of two sizes would otherwise resize it at
  // every draw. Each is drawn in its lower left corner.
  if (canvas.width < w || canvas.height < h) renderer.setSize(Math.max(canvas.width, w), Math.max(canvas.height, h), false);
  renderer.setViewport(0, 0, w, h);
  // The light follows the head, so the shadow map is spent on it alone.
  key.castShadow = !!shadows;
  key.target.position.set(root.position.x, root.position.y + 0.29 * scale, root.position.z + 0.03);
  key.position.copy(KEY_DIR).setLength(0.6).add(key.target.position);
  // An evening behind the head is an evening on it, partly: a face must stay
  // readable.
  renderer.toneMappingExposure = EXPOSURE * (light ? light.exposure ** 0.4 : 1);
  key.color.copy(s.keyColor);
  if (light) key.color.multiply(c.setRGB(...light.tint));
  scene.add(root, ...others);
  const t0 = performance.now();
  renderer.render(scene, camera);
  scene.remove(root, ...others);
  ctx.drawImage(canvas, 0, canvas.height - h, w, h, 0, 0, w, h);
  // A computer without a graphics chip draws on its processor: `slow` once
  // that is what the last pictures say (the first ones build shaders). The
  // heads then leave out what costs most.
  if (s.slow) return;
  s.times.push(performance.now() - t0);
  if (s.times.length > 9) s.times.shift();
  s.slow = s.times.length === 9 && s.times.slice().sort((a, b) => a - b)[3] > SLOW_MS;
}
