// The 3D avatar's hands (PROTOTYPE; see docs/avatar-camera.md, "Hands").
//
// One modelled hand (the WebXR input profiles' generic left hand, MIT) bent to
// the 21 landmarks MediaPipe reports. Only the DIRECTION of each bone is taken
// from the landmarks: lengths stay the model's own, so a noisy or far-off
// landmark bends a finger and never stretches it. A right hand is the left one
// solved and drawn in a mirror.
//
// Loaded by gnm-head.js and toon-head.js; the scene, the camera and the context
// are stage.js's.
import * as THREE from '../assets/three/three.min.js';

// MediaPipe's landmark → the model's joint of the same place.
const F = ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'];
const JOINTS = ['wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip']
  .concat(...F.map((f) => ['proximal', 'intermediate', 'distal'].map((p) => `${f}-phalanx-${p}`).concat(f + '-tip')));
const CHAINS = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];
const PALM = [0, 5, 9, 13, 17];
// How far in front of the face a hand is drawn, metres. The camera's estimate
// of a hand's distance is rough, and a hand drawn inside a face is worse than
// one a few centimetres off; its size and place on screen do not depend on it.
const NEAR = 0.15, FAR = 0.42;
const SLEEVE = 0.3;

let shape = null;   // Promise of the parsed model

export function parseHand(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB file');
  const n = dv.getUint32(12, true);
  const g = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, n)));
  const bin = 28 + n;
  const read = (i) => {
    const a = g.accessors[i], b = g.bufferViews[a.bufferView];
    const T = { 5126: Float32Array, 5123: Uint16Array, 5121: Uint8Array }[a.componentType];
    const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[a.type];
    const at = bin + (b.byteOffset || 0) + (a.byteOffset || 0);
    return new T(buf.slice(at, at + a.count * size * T.BYTES_PER_ELEMENT));
  };
  const prim = g.meshes[0].primitives[0], at = prim.attributes;
  const pos = read(at.POSITION), skinJ = read(at.JOINTS_0), skinW = read(at.WEIGHTS_0), idx = read(prim.indices);
  // One vertex per place: the file splits them along its texture's seams, which
  // would show as creases once the normals are computed again.
  const seen = new Map(), map = [], verts = [];
  for (let i = 0; i < pos.length / 3; i++) {
    const key = [0, 1, 2].map((k) => Math.round(pos[i * 3 + k] * 1e5)).join();
    if (!seen.has(key)) { seen.set(key, verts.length); verts.push(i); }
    map.push(seen.get(key));
  }
  // Which of our 21 joints each bone of the file follows: the metacarpals
  // inside the palm move with the wrist.
  const names = g.skins[0].joints.map((j) => g.nodes[j].name);
  const follow = names.map((name) => { const i = JOINTS.indexOf(name); return i < 0 ? 0 : i; });
  const rest = JOINTS.map((name) => new THREE.Vector3(...g.nodes.find((x) => x.name === name).translation));
  const position = new Float32Array(verts.length * 3), bone = new Uint8Array(verts.length * 4), weight = new Float32Array(verts.length * 4);
  verts.forEach((i, o) => {
    for (let k = 0; k < 3; k++) position[o * 3 + k] = pos[i * 3 + k];
    for (let k = 0; k < 4; k++) { bone[o * 4 + k] = follow[skinJ[i * 4 + k]]; weight[o * 4 + k] = skinW[i * 4 + k]; }
  });
  return { position, bone, weight, rest, index: Uint16Array.from(idx, (i) => map[i]) };
}

export function loadHand() {
  if (!shape) {
    shape = fetch(new URL('../assets/avatar/hand-left.glb', import.meta.url)).then((r) => {
      if (!r.ok) throw new Error('hand-left.glb: HTTP ' + r.status);
      return r.arrayBuffer();
    }).then(parseHand);
    shape.catch(() => { shape = null; });
  }
  return shape;
}

// The palm's own axes: along (wrist → knuckles), across (index → little
// finger), and out of it.
const _y = new THREE.Vector3(), _x = new THREE.Vector3(), _z = new THREE.Vector3(), _m = new THREE.Matrix4();
function palmFrame(p, q) {
  _y.set(0, 0, 0);
  for (const i of [5, 9, 13, 17]) _y.add(p[i]);
  _y.multiplyScalar(0.25).sub(p[0]).normalize();
  _x.copy(p[17]).sub(p[5]);
  _x.addScaledVector(_y, -_x.dot(_y)).normalize();
  _z.crossVectors(_x, _y);
  return q.setFromRotationMatrix(_m.makeBasis(_x, _y, _z));
}

// Landmarks (21 Vector3, a LEFT hand) → a rotation and a position per joint.
export function solveHand(model, p, out) {
  const { rest } = model, d = new THREE.Vector3(), r = new THREE.Vector3(), swing = new THREE.Quaternion();
  const palm = palmFrame(p, out.q[0]).multiply(palmFrame(rest, new THREE.Quaternion()).invert());
  // The palm is laid middle on middle, not wrist on wrist: less lever for noise.
  const mid = new THREE.Vector3(), midRest = new THREE.Vector3();
  for (const i of PALM) { mid.addScaledVector(p[i], 1 / PALM.length); midRest.addScaledVector(rest[i], 1 / PALM.length); }
  const ride = (i) => out.p[i].copy(rest[i]).sub(midRest).applyQuaternion(palm).add(mid);
  ride(0);
  for (const chain of CHAINS) {
    ride(chain[0]);
    let parent = palm;
    for (let k = 0; k < 3; k++) {
      const a = chain[k], b = chain[k + 1];
      r.copy(rest[b]).sub(rest[a]);
      const len = r.length();
      r.applyQuaternion(parent).normalize();
      d.copy(p[b]).sub(p[a]);
      if (d.lengthSq() < 1e-8) d.copy(r); else d.normalize();
      out.q[a].copy(swing.setFromUnitVectors(r, d)).multiply(parent);
      out.p[b].copy(out.p[a]).addScaledVector(d, len);
      parent = out.q[a];
    }
    out.q[chain[3]].copy(parent);
  }
  return out;
}

function createOne(model, right, mats, shadows) {
  const n = model.position.length / 3, { rest, index } = model;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), color = new Float32Array(n * 3);
  const idx = Uint16Array.from(index);
  if (right) for (let i = 0; i < idx.length; i += 3) { const t = idx[i]; idx[i] = idx[i + 1]; idx[i + 1] = t; }
  // Blood shows at the fingertips and the knuckles.
  const c = new THREE.Color(), v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    v.fromArray(model.position, i * 3);
    let red = 0;
    for (const j of [4, 8, 12, 16, 20]) red = Math.max(red, 1 - v.distanceTo(rest[j]) / 0.02);
    for (const j of [3, 5, 6, 9, 10, 13, 14, 17, 18]) red = Math.max(red, 0.55 * (1 - v.distanceTo(rest[j]) / 0.016));
    c.copy(mats.tone).lerp(mats.flush, Math.min(1, Math.max(0, red)) * 0.8).toArray(color, i * 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute('color', new THREE.BufferAttribute(color, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  const group = new THREE.Group(), mesh = new THREE.Mesh(geo, mats.skin), sleeve = new THREE.Mesh(mats.tube, mats.cloth);
  for (const m of [mesh, sleeve]) { m.frustumCulled = false; m.castShadow = m.receiveShadow = shadows; group.add(m); }
  // Drawn hands: the same two shapes again, as the ink round them.
  if (mats.ink) for (const m of [mesh, sleeve]) { const line = new THREE.Mesh(m.geometry, m === mesh ? mats.ink : mats.inkCloth); line.frustumCulled = false; m.renderOrder = 20; line.renderOrder = 21; m.add(line); }
  const marks = JOINTS.map(() => new THREE.Vector3());
  const pose = { p: JOINTS.map(() => new THREE.Vector3()), q: JOINTS.map(() => new THREE.Quaternion()) };
  const mx = JOINTS.map(() => new THREE.Matrix4());
  const flip = right ? -1 : 1, one = new THREE.Vector3(1, 1, 1), back = new THREE.Vector3(), axis = new THREE.Vector3(0, 1, 0);

  return {
    group,
    // pts: 63 numbers, cm around the hand's centre. elbow: where the forearm
    // leads, in the hand's own space (metres).
    set(pts, elbow) {
      for (let i = 0; i < 21; i++) marks[i].set(pts[i * 3] * flip, pts[i * 3 + 1], pts[i * 3 + 2]).multiplyScalar(0.01);
      solveHand(model, marks, pose);
      for (let j = 0; j < 21; j++) {
        v.copy(rest[j]).applyQuaternion(pose.q[j]);
        mx[j].compose(back.copy(pose.p[j]).sub(v), pose.q[j], one);
      }
      const { position, bone, weight } = model;
      for (let i = 0; i < n; i++) {
        const x = position[i * 3], y = position[i * 3 + 1], z = position[i * 3 + 2];
        let X = 0, Y = 0, Z = 0;
        for (let k = i * 4; k < i * 4 + 4; k++) {
          const w = weight[k];
          if (!w) continue;
          const e = mx[bone[k]].elements;
          X += w * (e[0] * x + e[4] * y + e[8] * z + e[12]);
          Y += w * (e[1] * x + e[5] * y + e[9] * z + e[13]);
          Z += w * (e[2] * x + e[6] * y + e[10] * z + e[14]);
        }
        pos[i * 3] = X * flip; pos[i * 3 + 1] = Y; pos[i * 3 + 2] = Z;
      }
      geo.attributes.position.needsUpdate = true;
      geo.computeVertexNormals();
      // The forearm leaves the palm straight and bends toward its elbow.
      const wrist = v.copy(pose.p[0]); wrist.x *= flip;
      back.copy(pose.p[0]);
      for (const i of [5, 9, 13, 17]) back.addScaledVector(pose.p[i], -0.25);
      back.x *= flip;
      back.normalize().multiplyScalar(0.8).add(elbow.sub(wrist).normalize().multiplyScalar(0.6)).normalize();
      // The sleeve starts before the modelled wrist ends, and hides its edge.
      sleeve.quaternion.setFromUnitVectors(axis, back);
      sleeve.position.copy(wrist).addScaledVector(back, 0.016);
    },
    dispose() { geo.dispose(); },
  };
}

// colors: { skin, flush, shirt: THREE.Color, shadows, wire: a colour to draw
// them as lines, or null, toon: toon-head.js's way of drawing, or none, curve:
// gives the skin's fragment shader the face's tone curve, or none }
// → { root, place(hands, where), dispose() }
export function createHands(model, colors) {
  const tube = new THREE.CylinderGeometry(0.052, 0.038, SLEEVE, 20, 1, true);
  tube.translate(0, SLEEVE / 2, 0);
  const mats = {
    tone: colors.skin, flush: colors.flush,
    skin: new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.55, sheen: 0.35, sheenRoughness: 0.5, sheenColor: colors.flush }),
    cloth: new THREE.MeshLambertMaterial({ color: colors.shirt, side: THREE.DoubleSide }),
    tube,
  };
  if (colors.wire) {
    for (const k of ['skin', 'cloth']) { mats[k].dispose(); mats[k] = new THREE.MeshBasicMaterial({ color: colors.wire, wireframe: true, transparent: true, opacity: 0.55 }); }
  }
  // The face's finer skin is a little greyer where it is dark: so is the hand, or it is orange beside it.
  if (colors.curve) { const { r, g, b } = colors.skin, much = 0.22 * Math.max(0, 1 - 2.5 * g), grey = new THREE.Color().setScalar(0.3 * r + 0.59 * g + 0.11 * b); mats.tone = colors.skin.clone().lerp(grey, much); mats.flush = colors.flush.clone().lerp(grey, much); }
  if (colors.curve) { mats.skin.onBeforeCompile = (sh) => { sh.fragmentShader = colors.curve(sh.fragmentShader); }; mats.skin.customProgramCacheKey = () => 'vx-curve'; }
  if (colors.toon) {
    const t = colors.toon, vert = 'varying vec3 vN; void main() { vec4 w = modelViewMatrix * vec4(position, 1.); vN = normalize(mat3(modelViewMatrix) * normal); gl_Position = projectionMatrix * w; }';
    const fill = (base, dark) => t.shader(vert, `uniform vec3 uBase, uDark; varying vec3 vN; void main() { vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n; vec3 c = drawn(uBase, uDark, dot(n, uKey) + .08, 0.); ${t.end} }`, { uBase: { value: base }, uDark: { value: dark } }, { side: THREE.DoubleSide });
    const line = (ink) => t.shader('uniform float uLine, uWide; void main() { gl_Position = inked(projectionMatrix * modelViewMatrix * vec4(position, 1.), normalize(mat3(modelViewMatrix) * normal), uWide * uLine); }',
      `uniform vec3 uColour; void main() { vec3 c = uColour; ${t.end} }`, { uColour: { value: ink }, uWide: { value: t.width } }, { side: THREE.BackSide });
    mats.skin.dispose(); mats.cloth.dispose();
    Object.assign(mats, { skin: fill(t.skin, t.skinDark), cloth: fill(t.wear, t.wearDark), ink: line(t.ink), inkCloth: line(t.inkWear) });
  }
  const root = new THREE.Group(), both = [null, null];
  const at = new THREE.Vector3(), elbow = new THREE.Vector3();
  return {
    root,
    // where: { head: the drawn place of the head's tracked point, t and dist:
    // the head's own translation (cm) and clamped distance, scale: the head's
    // drawn scale, camera: the scene camera's position }. A hand lands where the
    // camera saw it relative to the head, at the size it had there.
    place(hands, where) {
      for (const h of both) if (h) h.group.visible = false;
      for (const h of hands) {
        const i = h.right ? 1 : 0;
        if (!both[i]) { both[i] = createOne(model, h.right, mats, colors.shadows); root.add(both[i].group); }
        const one = both[i], far = Math.min(200, Math.max(12, -h.p[2])), near = where.dist / far;
        const k = where.scale / 100;
        at.set(where.head.x + (h.p[0] * near - where.t[0]) * k, where.head.y + (h.p[1] * near - where.t[1]) * k, 0);
        // Forward along the line of sight, and smaller by as much: same picture.
        const z = Math.min(FAR, Math.max(NEAR, (where.dist - far) * k)), shrink = 1 - z / where.camera.z;
        at.x = where.camera.x + (at.x - where.camera.x) * shrink;
        at.y = where.camera.y + (at.y - where.camera.y) * shrink;
        at.z = z;
        const size = where.scale * near * shrink * Math.max(0.001, h.a);
        elbow.set((h.right ? -1 : 1) * 0.24, -0.42, 0.06).sub(at).divideScalar(size);
        one.set(h.pts, elbow);
        one.group.position.copy(at);
        one.group.scale.setScalar(size);
        one.group.visible = true;
      }
    },
    dispose() {
      for (const h of both) if (h) h.dispose();
      for (const k of ['skin', 'cloth', 'tube', 'ink', 'inkCloth']) if (mats[k]) mats[k].dispose();
    },
  };
}
