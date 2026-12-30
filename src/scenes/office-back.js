// office-back.js — the back of the "Office", for whoever walks round an avatar
// (docs/avatar-camera.md): a call never sees any of it.
//
// Behind you the flat goes on. In the back wall stands a pair of panelled doors, one leaf
// open on the next room and its sunny window; beside them coats on a peg rail, then a
// chest of plan drawers with a card model on it under a large print. A drawing desk stands
// against the window wall, its drawings pinned up over it, and a daybed along the other
// wall. A plaster rose and frame on the ceiling, a round rug underfoot.
//
// The front pays nothing for it, and its picture is the same to the last bit:
//   * nothing here exists before a camera leaves its place, and nothing is drawn while
//     a camera stands there (office.js, onBeforeRender);
//   * its light is not a Three light, which would reach the whole room: it is a sum in the
//     room's own shader (BACK_LIGHT), switched off by `uBack` at the front;
//   * it is drawn with the front's one material, so a first look compiles nothing.

import { THREE } from './engine.js';

const XL = -3.0, XR = 2.0, ZF = 1.6, CEIL = 2.95;   // the room (office.js)
// The doors: the opening, where its two leaves meet, and how thick the wall is.
const D0 = 0.42, D1 = 1.72, DM = 1.07, DTOP = 2.26, WALLT = 0.2;
// The next room: its walls, and how far along the street its window is from ours. The same
// sun comes in there, so its light is ours, asked about a point that far back.
const NX0 = -2.2, NZ0 = ZF + WALLT, NZ1 = 6.4, NEXT = 6.9;
// Where the light changes from one room's to the other's: in the closed leaf.
const SPLIT = NZ0 - 0.024;
// The furniture.
const CHEST = { x: -1.62, w: 1.42, d: 0.70, h: 0.84 };
const DESK = { x0: 1.30, z0: -0.62, z1: 1.04, y: 0.74 };
const BED = { z0: -1.32, z1: 0.62, d: 0.84, h: 0.30 };
const LAMP = new THREE.Vector3(-2.66, 1.52, 1.24);
const TASK = new THREE.Vector3(1.60, 1.17, 0.52);
const PENDANT = new THREE.Vector3(0.55, 1.62, 4.3);

// What stands on the floor or hangs on a wall darkens it: [centre, half size, reach, how much].
const SHADES = [
  [[CHEST.x, 0.42, ZF - 0.36], [CHEST.w / 2, 0.42, 0.34], 0.13, 0.62],
  [[CHEST.x, 1.68, ZF], [0.66, 0.46, 0.02], 0.05, 0.42],
  [[-0.32, 1.22, ZF - 0.06], [0.30, 0.40, 0.03], 0.11, 0.5],
  [[-0.32, 0.22, ZF - 0.17], [0.44, 0.2, 0.13], 0.10, 0.5],
  [[(DESK.x0 + XR) / 2, 0.70, (DESK.z0 + DESK.z1) / 2], [0.33, 0.02, 0.82], 0.22, 0.5],
  [[1.62, 0.02, 0.78], [0.3, 0.02, 0.22], 0.12, 0.5],
  [[XR, 1.50, 0.20], [0.02, 0.42, 0.66], 0.05, 0.42],
  [[0.94, 0.02, 0.22], [0.20, 0.02, 0.20], 0.14, 0.5],
  [[XL + BED.d / 2, 0.24, (BED.z0 + BED.z1) / 2], [BED.d / 2, 0.16, (BED.z1 - BED.z0) / 2], 0.15, 0.66],
  [[LAMP.x, 0.0, LAMP.z], [0.10, 0.02, 0.10], 0.07, 0.6],
  [[XL, 1.52, -0.35], [0.02, 0.36, 0.86], 0.05, 0.3]
];

const f3 = (v) => 'vec3(' + v.map((x) => x.toFixed(3)).join(', ') + ')';
const F = (x) => x.toFixed(3);
export const BACK_LIGHT_HEAD = `
uniform float uBack;       // 0 at the camera's usual place: none of this is worked out
uniform vec3 uBkAmb;       // what the walls behind throw back
uniform vec3 uBkDoor;      // the open door's mean radiance
uniform vec3 uBkLamp;      // the standard lamp
uniform vec3 uBkTask;      // the lamp on the desk
uniform vec3 uBkNext;      // the next room's own bounce
uniform vec3 uBkPend;      // ... and the lamp over its table
uniform vec3 uBkSky;       // ... and its window
const vec3 BK_AT[${SHADES.length}] = vec3[](${SHADES.map((s) => f3(s[0])).join(', ')});
const vec3 BK_HALF[${SHADES.length}] = vec3[](${SHADES.map((s) => f3(s[1])).join(', ')});
const vec2 BK_HOW[${SHADES.length}] = vec2[](${SHADES.map((s) => `vec2(${F(s[2])}, ${F(s[3])})`).join(', ')});
// The next room's points, as if they stood in this one.
vec3 bkHere(vec3 P) { return P.z > ${F(SPLIT)} ? P - vec3(0.0, 0.0, ${F(NEXT)}) : P; }
`;
// After winLight() and roomAO(), whose tools these use.
export const BACK_LIGHT_FN = `
// Our window seen from beside it: the wall hides the glass's near end.
float bkWindow(vec3 P) {
  if (P.z < uWinZY.y || P.x > uWinX.x) return 1.0;
  float t = (uWinX.x - P.x) / (uWinX.y - P.x);
  float z = P.z + (uWinZY.y - P.z) / max(t, 1e-3);
  return mix(1.0, clamp((z - uWinZY.x) / (uWinZY.y - uWinZY.x), 0.0, 1.0), uBack);
}
// The environment is this room seen from its middle: from beside the window, a floor
// would mirror the glass where there is only wall.
float bkGloss(vec3 P, vec3 R) {
  if (R.x <= 0.0 || P.x > uWinX.x) return 1.0;
  vec3 q = P + R * (uWinX.x - P.x) / max(R.x, 1e-3);
  return mix(1.0, 0.15, uBack * sstep(uWinZY.y - 0.2, uWinZY.y + 0.3, q.z) * sstep(4.5, 2.8, q.y));
}
float bkShade(vec3 P) {
  float a = 1.0;
  for (int i = 0; i < ${SHADES.length}; i++) {
    float d = length(max(abs(P - BK_AT[i]) - BK_HALF[i], 0.0));
    a *= 1.0 - BK_HOW[i].y * exp(-d / BK_HOW[i].x);
  }
  a *= 1.0 - 0.26 * exp(-abs(${F(ZF)} - P.z) / 0.3);
  a *= 1.0 - 0.26 * exp(-max(P.x - ${F(XL)}, 0.0) / 0.3) * sstep(-2.2, -1.0, P.z);
  return mix(1.0, a, uBack);
}
float bkDoor(vec3 P, vec3 N) {
  vec3 a = normalize(${f3([D1, 0, ZF])} - P), b = normalize(${f3([D1, DTOP, ZF])} - P);
  vec3 c = normalize(${f3([DM, DTOP, ZF])} - P), d = normalize(${f3([DM, 0, ZF])} - P);
  // (its own frame is in the leaf's shade)
  return max(dot(eV(a, b) + eV(b, c) + eV(c, d) + eV(d, a), N), 0.0) * 0.5 * sstep(0.03, 0.4, ${F(ZF)} - P.z);
}
float bkLamp(vec3 at, vec3 P, vec3 N, float soft) {
  vec3 l = at - P;
  float r2 = dot(l, l);
  return max((dot(N, l) * inversesqrt(r2) + 0.1) / 1.1, 0.0) / (r2 + soft);
}
vec3 bkLight(vec3 P, vec3 N) {
  if (P.z > ${F(SPLIT)}) return uBkNext * (0.9 - 0.2 * N.y) + uBkPend * bkLamp(${f3(PENDANT.toArray())}, P, N, 0.12);
  vec3 e = uBkAmb * (0.85 - 0.15 * N.y) * sstep(-2.6, -0.4, P.z);
  if (P.z < ${F(ZF - 0.002)}) e += uBkDoor * bkDoor(P, N);
  else if (P.z > ${F(ZF + 0.003)} && P.x > ${F(DM)} && P.x < ${F(D1 - 0.002)} && P.y < ${F(DTOP - 0.002)}) e += uBkDoor;   // in the doorway
  // the shade lets light out at both ends, and some through the cloth
  vec3 l = ${f3(LAMP.toArray())} - P;
  e += uBkLamp * bkLamp(${f3(LAMP.toArray())}, P, N, 0.05) * mix(0.35, 1.0, sstep(0.45, 0.85, abs(l.y) * inversesqrt(dot(l, l))));
  // the desk's shines down and to the wall
  l = ${f3(TASK.toArray())} - P;
  e += uBkTask * bkLamp(${f3(TASK.toArray())}, P, N, 0.03) * sstep(0.35, 0.80, dot(l * inversesqrt(dot(l, l)), ${f3([-0.35, 0.93, 0.1])}));
  return e;
}
`;

// --- shapes ------------------------------------------------------------------------------

const PLAIN = 0, LIME = 1, FLOOR = 2, OAKK = 3, RUG = 5, CORDK = 6, STEELK = 10, GLAZE = 11, OPAL = 13;
export const K_LIT = 14;      // lit from behind: a pane (aSway.w 0), a lamp's shade (1)
const lin = (hex, s = 1) => { const c = new THREE.Color(hex); return [c.r * s, c.g * s, c.b * s]; };
const mul = (a, s) => a.map((v) => v * s);
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

// A closed skin over rings of points, as a coat or a cushion is.
function skin(rings) {
  const n = rings[0].length, P = [], I = [];
  for (const r of rings) for (const p of r) P.push(...p);
  for (let j = 0; j < rings.length - 1; j++) for (let i = 0; i < n; i++) {
    const a = j * n + i, b = j * n + (i + 1) % n;
    I.push(a, b, a + n, b, b + n, a + n);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setIndex(I);
  g.computeVertexNormals();
  return g;
}
const tube = (pts, r, n = 16, sides = 8) => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p))), n, r, sides, false);
const cyl = (r0, r1, h, x, y, z, n = 20) => new THREE.CylinderGeometry(r1, r0, h, n).translate(x, y, z);

// The back, in steps: the caller runs as many as it has time for.
// M: office.js's own tools { k, Buf, material, box, boxMM, rbox, lathe, window, pal }
export function* roomBehind(M) {
  const { k, box, boxMM, rbox, lathe } = M;
  const { WALL, OAK, OAK_D, BRASS, SAGE, TERRA, LINEN, WOOL, STEEL } = M.pal;
  const rng = k.rng(0x0ff1b4);
  const group = new THREE.Group();
  const TRIM = mul(WALL, 1.04), trim = [PLAIN, 0.45, 0, 0.9], wall = [LIME, 0.92, 0, 0.95];
  const oak = [OAKK, 0.5, 0, 0.8], cloth = [RUG, 0.95, 0, 0.7], card = [PLAIN, 0.9, 0, 0.8], brass = [PLAIN, 0.3, 1, 0.7];
  const X = [0, 0, 0, 0], Y = [0, 0, 0, 1], Z = [0, 0, 0, 2];
  const INK = lin(0x2f3338), RUST = lin(0xb5603a), OCHRE = lin(0xc99a4a), NAVY = lin(0x34425c), CREAM = lin(0xe9e1d0), WHITE = lin(0xf3efe6);
  let B = new M.Buf();
  // One mesh per corner of the room, so that Three's culling drops the rest.
  const done = () => {
    const o = new THREE.Mesh(B.geometry(), M.material);
    o.receiveShadow = true;
    o.castShadow = false;
    group.add(o);
    B = new M.Buf();
  };
  // Things on a wall are made facing you (x right, y up, z towards you), then hung.
  const on = (turn, x, y, z) => { const m = new THREE.Matrix4().makeRotationY(turn).setPosition(x, y, z); return (g, c, mat, way) => B.add(g.applyMatrix4(m), c, mat, way); };
  const BACK = Math.PI, RIGHT = -Math.PI / 2, LEFT = Math.PI / 2;
  // A frame w x h round a picture, its mount in it.
  const framed = (put, w, h, c, m, mount = CREAM, t = 0.024) => {
    put(box(w + 2 * t, t, 0.03, 0, h / 2 + t / 2, 0.015), c, m, X); put(box(w + 2 * t, t, 0.03, 0, -h / 2 - t / 2, 0.015), c, m, X);
    put(box(t, h, 0.03, -w / 2 - t / 2, 0, 0.015), c, m, Y); put(box(t, h, 0.03, w / 2 + t / 2, 0, 0.015), c, m, Y);
    put(box(w, h, 0.012, 0, 0, 0.006), mount, card);
  };
  // Flat shapes, each a little in front of the last.
  const flat = (put, z0) => {
    let z = z0;
    const next = () => (z += 0.0007);
    return {
      rect: (x0, y0, x1, y1, c) => put(new THREE.PlaneGeometry(x1 - x0, y1 - y0).translate((x0 + x1) / 2, (y0 + y1) / 2, next()), c, card),
      disc: (x, y, r, c, from = 0, len = 2 * Math.PI) => put(new THREE.CircleGeometry(r, 40, from, len).translate(x, y, next()), c, card),
      ring: (x, y, r0, r1, c, from = 0, len = 2 * Math.PI) => put(new THREE.RingGeometry(r0, r1, 40, 1, from, len).translate(x, y, next()), c, card),
      poly: (pts, c) => put(new THREE.ShapeGeometry(new THREE.Shape(pts.map((p) => new THREE.Vector2(...p)))).translate(0, 0, next()), c, card)
    };
  };

  // --- the back wall, round the doors, with the skirting and the cornice of the others
  B.add(boxMM(XL - 0.2, -0.1, ZF, D0, CEIL + 0.1, NZ0), WALL, wall);
  B.add(boxMM(D1, -0.1, ZF, XR + 0.2, CEIL + 0.1, NZ0), WALL, wall);
  B.add(boxMM(D0, DTOP, ZF, D1, CEIL + 0.1, NZ0), WALL, wall);
  for (const [a, b] of [[XL, D0 - 0.13], [D1 + 0.13, XR]]) B.add(boxMM(a, 0, ZF - 0.011, b, 0.13, ZF), TRIM, trim);
  for (const [o, h] of [[0.05, 0.02], [0.09, 0.045], [0.12, 0.10], [0.15, 0.14]]) B.add(boxMM(XL, CEIL - h, ZF - o, XR, CEIL, ZF), mul(WALL, 1.08), [PLAIN, 0.9, 0, 0.9]);
  {
    // the architrave: three steps, on plinth blocks, under a small cornice; then the lining
    for (const [w0, w1, d] of [[0.0, 0.13, 0.018], [0.02, 0.105, 0.03], [0.085, 0.13, 0.042]]) {
      B.add(boxMM(D0 - w1, 0, ZF - d, D0 - w0, DTOP + w1, ZF), TRIM, trim);
      B.add(boxMM(D1 + w0, 0, ZF - d, D1 + w1, DTOP + w1, ZF), TRIM, trim);
      B.add(boxMM(D0 - w1, DTOP + w0, ZF - d, D1 + w1, DTOP + w1, ZF), TRIM, trim);
    }
    for (const x of [D0 - 0.07, D1 + 0.07]) B.add(box(0.15, 0.2, 0.052, x, 0.1, ZF - 0.026), TRIM, trim);
    for (const [y, d, o] of [[0.13, 0.05, 0.15], [0.155, 0.075, 0.175], [0.18, 0.095, 0.195]]) B.add(boxMM(D0 - o, DTOP + y, ZF - d, D1 + o, DTOP + y + 0.028, ZF), TRIM, trim);
    B.add(boxMM(D0, 0, ZF, D0 + 0.012, DTOP, NZ0), TRIM, trim); B.add(boxMM(D1 - 0.012, 0, ZF, D1, DTOP, NZ0), TRIM, trim);
    B.add(boxMM(D0, DTOP - 0.012, ZF, D1, DTOP, NZ0), TRIM, trim); B.add(boxMM(D0, -0.02, ZF - 0.01, D1, 0.008, NZ0 + 0.01), mul(OAK, 0.8), oak, X);
    // the leaves: stiles and rails round three sunk panels, each with a raised field
    const w = DM - D0 - 0.012, h = DTOP - 0.014;
    const leaf = (hinge, turn, side) => {
      const m = new THREE.Matrix4().makeRotationY(turn).setPosition(hinge, 0.002, NZ0 - 0.024);
      const put = (g, c, mat, way) => B.add(g.applyMatrix4(m), c, mat, way), s = 0.095;
      const bar = (x0, y0, x1, y1, d) => put(boxMM(Math.min(side * x0, side * x1), y0, -d, Math.max(side * x0, side * x1), y1, d), TRIM, trim);
      bar(0, 0, s, h, 0.021); bar(w - s, 0, w, h, 0.021);
      const rails = [0, 0.22, 0.86, 0.98, 1.62, 1.72, h - 0.10, h];
      for (let i = 0; i < 8; i += 2) bar(s, rails[i], w - s, rails[i + 1], 0.021);
      for (let i = 1; i < 7; i += 2) {
        bar(s, rails[i], w - s, rails[i + 1], 0.006);
        bar(s + 0.018, rails[i] + 0.018, w - s - 0.018, rails[i + 1] - 0.018, 0.011);
        bar(s + 0.05, rails[i] + 0.05, w - s - 0.05, rails[i + 1] - 0.05, 0.016);
      }
      // the handle: a plate, a rose and a lever, on both faces
      for (const f of [-1, 1]) {
        put(box(0.036, 0.2, 0.004, side * (w - 0.048), 0.98, f * 0.023), BRASS, brass);
        put(cyl(0.011, 0.011, 0.045, 0, 0, 0, 12).rotateX(Math.PI / 2).translate(side * (w - 0.048), 1.01, f * 0.045), BRASS, brass);
        put(rbox(0.12, 0.018, 0.016, side * (w - 0.10), 1.01, f * 0.066, 0.007, 3), BRASS, brass);
      }
    };
    leaf(D0 + 0.006, 0, 1);
    leaf(D1 - 0.03, 1.30, -1);
  }
  done();
  yield;

  // --- the next room: grey-green, a table by the window
  {
    const GREEN = lin(0x9aa894), wx = XR + 0.2, h = CEIL + 0.1;
    const [w0, w1, y0, y1] = [M.win[0] + NEXT, M.win[1] + NEXT, M.win[2], M.win[3]];
    B.add(boxMM(NX0, -0.1, NZ0, XR, 0, NZ1), OAK, [FLOOR, 0.45, 0, 0.62]);
    B.add(boxMM(NX0, CEIL, NZ0, XR, h, NZ1), mul(WALL, 1.06), [PLAIN, 0.95, 0, 0.9]);
    B.add(boxMM(NX0 - 0.1, -0.1, NZ0, NX0, h, NZ1), GREEN, wall); B.add(boxMM(NX0, -0.1, NZ1, XR, h, NZ1 + 0.1), GREEN, wall);
    B.add(boxMM(XR, -0.1, NZ0, wx, h, w0), GREEN, wall); B.add(boxMM(XR, -0.1, w1, wx, h, NZ1), GREEN, wall);
    B.add(boxMM(XR, -0.1, w0, wx, y0, w1), GREEN, wall); B.add(boxMM(XR, y1, w0, wx, h, w1), GREEN, wall);
    B.add(boxMM(XR - 0.014, 0, NZ0, XR, 0.16, NZ1), TRIM, trim); B.add(boxMM(NX0, 0, NZ1 - 0.014, XR, 0.16, NZ1), TRIM, trim);
    B.add(boxMM(NX0, CEIL - 0.1, NZ1 - 0.1, XR, CEIL, NZ1), TRIM, trim); B.add(boxMM(XR - 0.1, CEIL - 0.1, NZ0, XR, CEIL, NZ1), TRIM, trim);
    // its window, too bright to look through, between linen curtains
    M.window(B, NEXT);
    B.add(new THREE.PlaneGeometry(w1 - w0, y1 - y0, 6, 10).rotateY(-Math.PI / 2).translate(wx - 0.05, (y0 + y1) / 2, (w0 + w1) / 2),
      (x, y, z) => mix(lin(0xe6cfa4, 0.75), lin(0xf2f6ff), Math.min(1, Math.max(0, (y - 1.5 + 0.12 * Math.sin(z * 9)) / 0.7))), [K_LIT, 1, 0, 0]);
    for (const [z, s] of [[w0 - 0.10, 1], [w1 + 0.10, -1]]) {
      const rings = [];
      for (let j = 0; j <= 10; j++) {
        const y = 0.03 + (y1 + 0.13) * j / 10, r = [];
        for (let i = 0; i < 28; i++) {
          const a = i / 28 * 2 * Math.PI;
          r.push([XR - 0.09 + (0.028 + 0.016 * Math.cos(a * 7)) * Math.sin(a), y, z + s * 0.02 + (0.19 - 0.03 * j / 10) * Math.cos(a)]);
        }
        rings.push(r);
      }
      B.add(skin(rings), LINEN, cloth);
    }
    B.add(cyl(0.012, 0.012, w1 - w0 + 0.75, 0, 0, 0, 10).rotateX(Math.PI / 2).translate(XR - 0.09, y1 + 0.17, (w0 + w1) / 2), BRASS, brass);
    // the table, a vase on it, two chairs, the lamp over it
    const [tx, tz] = [PENDANT.x, PENDANT.z];
    B.add(lathe([[0, 0.70], [0.5, 0.70], [0.53, 0.712], [0.53, 0.725], [0, 0.73]], tx, 0, tz, 40), OAK, oak, X);
    for (const a of [0.6, 2.2, 3.8, 5.3]) B.add(tube([[tx + 0.26 * Math.cos(a), 0.70, tz + 0.26 * Math.sin(a)], [tx + 0.40 * Math.cos(a), 0, tz + 0.40 * Math.sin(a)]], 0.018, 4), OAK_D, oak, Y);
    B.add(lathe([[0, 0], [0.05, 0], [0.075, 0.08], [0.06, 0.17], [0.03, 0.22], [0.036, 0.24], [0, 0.23]], tx + 0.12, 0.73, tz - 0.1, 28), lin(0x5d6b72), [GLAZE, 0.22, 0, 0.7]);
    for (let i = 0; i < 9; i++) {
      const a = i * 2.4, o = 0.10 + 0.13 * rng(), y = 1.22 + 0.22 * rng(), x = tx + 0.12 + o * Math.cos(a), z = tz - 0.1 + o * Math.sin(a);
      B.add(tube([[tx + 0.12, 0.95, tz - 0.1], [tx + 0.12 + o * 0.4 * Math.cos(a), (0.95 + y) / 2 + 0.05, tz - 0.1 + o * 0.4 * Math.sin(a)], [x, y, z]], 0.003, 6, 4), lin(0x5b4a34), card);
      for (let j = 0; j < 3; j++) B.add(new THREE.IcosahedronGeometry(0.03 + 0.02 * rng(), 1).scale(1, 0.7, 1).translate(x + rng.range(-0.05, 0.05), y + rng.range(-0.10, 0.04), z + rng.range(-0.05, 0.05)), mix(OCHRE, lin(0x8a8b45), rng()), card);
    }
    stool(tx + 0.78, tz - 0.42, 2.7); stool(tx - 0.5, tz - 0.66, 4.1);
    B.add(lathe([[0.04, 0.13], [0.09, 0.115], [0.2, 0.02], [0.215, 0], [0.205, 0], [0.19, 0.018], [0.08, 0.105]], tx, PENDANT.y, tz, 36), INK, [PLAIN, 0.4, 0, 0.7]);
    B.add(new THREE.SphereGeometry(0.05, 20, 12).translate(tx, PENDANT.y + 0.045, tz), WHITE, [OPAL, 0.3, 0, 0.7]);
    B.add(box(0.006, CEIL - PENDANT.y - 0.12, 0.006, tx, (CEIL + PENDANT.y + 0.12) / 2, tz), INK, card);
    // a print on its far wall
    const put = on(BACK, 1.05, 1.62, NZ1);
    framed(put, 0.7, 0.95, OAK, oak, WHITE);
    const p = flat(put, 0.0122);
    p.disc(0, 0.12, 0.2, OCHRE); p.rect(-0.25, -0.34, 0.25, -0.04, NAVY); p.disc(0, -0.04, 0.12, WHITE, Math.PI, Math.PI);
  }
  done();
  yield;

  // An oak chair with a bent back and a cord seat, facing `turn` (0: -z).
  function stool(x, z, turn) {
    const m = new THREE.Matrix4().makeRotationY(turn).setPosition(x, 0, z);
    const put = (g, c, mat, way) => B.add(g.applyMatrix4(m), c, mat, way);
    for (const s of [-1, 1]) {
      put(tube([[s * 0.19, 0.44, -0.17], [s * 0.215, 0, -0.20]], 0.016, 3), OAK, oak, Y);
      put(tube([[s * 0.215, 0, 0.21], [s * 0.19, 0.44, 0.18], [s * 0.205, 0.74, 0.235]], 0.016, 8), OAK, oak, Y);
      put(box(0.022, 0.022, 0.36, s * 0.20, 0.28, 0), OAK, oak, Z);
    }
    put(rbox(0.42, 0.035, 0.40, 0, 0.445, 0, 0.015, 3), mix(LINEN, lin(0xc2ab7e), 0.55), [CORDK, 0.9, 0, 0.6]);
    const back = [];
    for (let i = 0; i <= 14; i++) {
      const a = (i / 14 - 0.5) * 2, bx = a * 0.235, bz = 0.26 - 0.085 * a * a;
      back.push([[bx, 0.66, bz - 0.011], [bx, 0.66, bz + 0.011], [bx, 0.79, bz + 0.024], [bx, 0.79, bz + 0.002]]);
    }
    put(skin(back), OAK, oak, X);
  }

  // --- the peg rail and what hangs on it; a bench under it
  {
    const cx = -0.32, put = on(BACK, cx, 0, ZF);
    put(rbox(0.94, 0.09, 0.022, 0, 1.70, 0.011, 0.006, 2), OAK, oak, X);
    for (let i = 0; i < 5; i++) put(cyl(0.013, 0.010, 0.085, 0, 0, 0, 14).rotateX(Math.PI / 2 - 0.15).translate(-0.38 + i * 0.19, 1.705, 0.06), OAK_D, oak, Z);
    // a coat by its loop: what is hung there falls into folds from one point
    const coat = (x, top, len, w, c, seed) => {
      const rings = [], N = 44, S = 22;
      for (let j = 0; j <= S; j++) {
        const t = j / S, sh = Math.min(1, t / 0.20), y = top - len * t - 0.03 * Math.sin(Math.PI * sh);
        const hw = (0.035 + (w - 0.035) * Math.pow(Math.sin(sh * Math.PI / 2), 1.2)) * (1 + 0.16 * t), hd = 0.03 + 0.055 * sh + 0.012 * t, r = [];
        for (let i = 0; i < N; i++) {
          const a = i / N * 2 * Math.PI, fold = 0.018 * t * Math.sin(a * 9 + seed) + 0.012 * sh * Math.sin(a * 5 + seed * 2 + t * 2);
          r.push([x + (hw + fold * 0.4) * Math.cos(a), y + (j === S ? 0 : 0.006 * Math.sin(a * 3 + seed)), 0.075 + (hd + fold) * Math.sin(a)]);
        }
        rings.push(r);
      }
      // (closed underneath, or it is seen through from below)
      rings.push(rings[S].map(([px, py, pz]) => [x + (px - x) * 0.3, py + 0.03, 0.075 + (pz - 0.075) * 0.3]));
      put(skin(rings), c, cloth);
    };
    const wool = lin(0x3d4a5c), camel = lin(0xb48a5a);
    coat(-0.19, 1.71, 0.98, 0.155, camel, 1.3);
    for (const s of [-1, 1]) put(tube([[-0.19 + s * 0.13, 1.50, 0.09], [-0.19 + s * 0.185, 1.25, 0.12], [-0.19 + s * 0.17, 0.98, 0.135]], 0.044, 14, 12), mul(camel, 0.94), cloth);
    // its collar, open, and the edge where it closes
    put(tube([[-0.255, 1.59, 0.10], [-0.215, 1.645, 0.135], [-0.165, 1.645, 0.135], [-0.125, 1.59, 0.10]], 0.022, 14, 10), mul(camel, 1.06), cloth);
    put(tube([[-0.18, 1.56, 0.165], [-0.172, 1.2, 0.18], [-0.165, 0.78, 0.182]], 0.006, 14, 6), mul(camel, 0.6), cloth);
    for (const y of [1.42, 1.24, 1.06]) put(cyl(0.012, 0.012, 0.008, 0, 0, 0, 12).rotateX(Math.PI / 2).translate(-0.215, y, 0.178), lin(0x3a2a1c), card);
    // a jacket, a scarf over the next peg, a straw hat
    coat(0.19, 1.71, 0.70, 0.15, wool, 4.1);
    for (const s of [-1, 1]) put(tube([[0.19 + s * 0.12, 1.50, 0.085], [0.19 + s * 0.17, 1.28, 0.11], [0.19 + s * 0.155, 1.05, 0.125]], 0.042, 14, 12), mul(wool, 0.9), cloth);
    for (const [dx, y0] of [[-0.02, 0.98], [0.035, 1.12]]) {
      const r = [];
      for (let j = 0; j <= 12; j++) {
        const t = j / 12, y = 1.735 - (1.735 - y0) * t, w = 0.026 + 0.022 * t, q = [];
        for (let i = 0; i < 20; i++) { const a = i / 20 * 2 * Math.PI; q.push([0.0 + dx * (0.3 + t) + w * Math.cos(a), y, 0.092 + (0.017 + 0.007 * Math.sin(a * 4)) * Math.sin(a)]); }
        r.push(q);
      }
      put(skin(r), (x, y) => (y < 1.2 && Math.sin(y * 60) > 0.2 ? lin(0xcfc3a8) : lin(0x8f8a80)), cloth);
    }
    put(lathe([[0, 0.10], [0.06, 0.105], [0.085, 0.08], [0.09, 0.01], [0.16, 0], [0.165, -0.004], [0.09, 0.0]], 0, 0, 0, 32).rotateX(1.25).translate(0.385, 1.66, 0.035), lin(0xcdb083), [CORDK, 0.9, 0, 0.6]);
    put(cyl(0.0915, 0.0905, 0.026, 0, 0.022, 0, 32).rotateX(1.25).translate(0.385, 1.66, 0.035), INK, cloth);
    // the bench: a cord top on an oak frame; shoes under it
    put(rbox(0.86, 0.03, 0.27, 0, 0.42, 0.165, 0.01, 2), mix(LINEN, lin(0xc2ab7e), 0.55), [CORDK, 0.9, 0, 0.6]);
    for (const s of [-1, 1]) {
      for (const z of [0.045, 0.285]) { put(rbox(0.035, 0.42, 0.035, s * 0.41, 0.21, z, 0.01, 2), OAK, oak, Y); }
      put(rbox(0.03, 0.03, 0.22, s * 0.41, 0.14, 0.165, 0.008, 2), OAK, oak, Z);
    }
    for (const z of [0.035, 0.295]) put(rbox(0.86, 0.035, 0.022, 0, 0.405, z, 0.008, 2), OAK, oak, X);
    for (const [x, c] of [[-0.24, lin(0x4a2f20)], [-0.13, lin(0x4a2f20)], [0.13, lin(0xd9d2c4)], [0.235, lin(0xd9d2c4)]]) {
      const rings = [];
      for (let j = 0; j <= 12; j++) {
        const t = j / 12, w = 0.040 * Math.pow(Math.sin(Math.PI * Math.min(0.96, 0.08 + 0.9 * t)), 0.45), h = t < 0.42 ? 0.085 : 0.085 - 0.048 * Math.sin(Math.PI / 2 * (t - 0.42) / 0.58), q = [];
        for (let i = 0; i < 16; i++) { const a = i / 16 * 2 * Math.PI; q.push([x + w * Math.cos(a), Math.max(0.002, h * (0.5 + 0.5 * Math.sin(a))), 0.05 + 0.25 * t]); }
        rings.push(q);
      }
      put(skin(rings), c, [PLAIN, 0.5, 0, 0.6]);
    }
  }
  done();
  yield;

  // --- the plan chest, the card model on it, the print over it
  {
    const { x, w, d, h } = CHEST, put = on(BACK, x, 0, ZF);
    put(box(w - 0.08, 0.08, d - 0.08, 0, 0.04, d / 2), mul(OAK_D, 0.55), oak, X);
    put(boxMM(-w / 2, 0.08, 0.004, w / 2, h - 0.028, d - 0.022), mul(OAK, 0.72), oak, X);
    put(rbox(w + 0.03, 0.03, d + 0.02, 0, h - 0.015, d / 2 + 0.006, 0.008, 2), OAK, oak, X);
    for (const s of [-1, 1]) put(boxMM(s < 0 ? -w / 2 - 0.001 : w / 2 - 0.022, 0.08, 0.004, s < 0 ? -w / 2 + 0.022 : w / 2 + 0.001, h - 0.03, d), OAK, oak, Y);
    const n = 6, dh = (h - 0.03 - 0.10) / n;
    for (let i = 0; i < n; i++) {
      const y = 0.095 + dh * (i + 0.5);
      put(rbox(w - 0.058, dh - 0.012, 0.022, 0, y, d - 0.011, 0.004, 2), mul(OAK, 0.96 + 0.08 * rng()), oak, X);
      for (const s of [-1, 1]) {
        put(rbox(0.10, 0.022, 0.024, s * 0.40, y - 0.004, d + 0.010, 0.008, 3), BRASS, brass);
        put(box(0.075, 0.026, 0.002, s * 0.40, y + 0.028, d + 0.001), CREAM, card);
      }
    }
    // the model: white card houses round a court, on a board, with little trees
    const top = h, C = lin(0xf1ece1), mz = 0.36;
    put(box(0.62, 0.018, 0.42, -0.24, top + 0.009, mz), mul(OAK, 1.05), oak, X);
    put(box(0.58, 0.006, 0.38, -0.24, top + 0.021, mz), mul(C, 0.86), card);
    const house = (hx, hz, a, b, wall_, roof, along) => {
      put(box(a, wall_, b, hx, top + 0.024 + wall_ / 2, hz), C, card);
      const half = (along ? b : a) / 2 + 0.004, l = along ? a : b;
      const g = new THREE.ExtrudeGeometry(new THREE.Shape([new THREE.Vector2(-half, 0), new THREE.Vector2(half, 0), new THREE.Vector2(0, roof)]), { depth: l, bevelEnabled: false }).translate(0, 0, -l / 2);
      if (along) g.rotateY(Math.PI / 2);
      put(g.translate(hx, top + 0.024 + wall_, hz), mul(C, 0.95), card);
    };
    house(-0.24, mz - 0.13, 0.46, 0.09, 0.10, 0.055, true); house(-0.44, mz + 0.04, 0.09, 0.22, 0.08, 0.05, false);
    house(-0.05, mz + 0.03, 0.09, 0.20, 0.13, 0.05, false); put(box(0.055, 0.21, 0.055, -0.10, top + 0.129, mz - 0.13), C, card);
    for (const [a, b, r] of [[-0.31, 0.03, 0.026], [-0.24, 0.08, 0.032], [-0.17, 0.02, 0.022], [-0.27, 0.13, 0.024], [0.0, 0.16, 0.02]]) {
      put(cyl(0.002, 0.002, 0.035, a, top + 0.041, mz + b, 5), lin(0x6f6252), card);
      put(new THREE.IcosahedronGeometry(r, 2).translate(a, top + 0.052 + r, mz + b), mix(SAGE, C, 0.25), card);
    }
    // rolled drawings, a tray of books, a tall jug
    for (const [y, z, r, c] of [[0.034, 0.20, 0.034, WHITE], [0.032, 0.272, 0.032, CREAM], [0.092, 0.237, 0.03, lin(0xb9c6cf)]]) {
      put(cyl(r, r, 0.52, 0, 0, 0, 22).rotateZ(Math.PI / 2).rotateY(0.04).translate(0.36, top + y, z), c, card);
      put(cyl(r + 0.002, r + 0.002, 0.02, 0, 0, 0, 22).rotateZ(Math.PI / 2).rotateY(0.04).translate(0.36, top + y, z), RUST, card);
    }
    let by = top;
    for (const [a, b, t, c] of [[0.27, 0.20, 0.034, NAVY], [0.25, 0.185, 0.026, OCHRE], [0.21, 0.16, 0.03, CREAM]]) {
      put(box(a, t, b, 0.40, by + t / 2, 0.50), c, [4, 0.7, 0, 0.8], [0, 0, 0, 3.7 + t * 50]);
      by += t;
    }
    // the print, in the shapes of the island's old churches
    const pic = on(BACK, x, 1.68, ZF);
    framed(pic, 1.26, 0.86, OAK, oak, CREAM);
    const p = flat(pic, 0.0122);
    p.rect(-0.54, -0.34, 0.54, 0.34, lin(0xe2d3b4));
    p.disc(0.27, 0.10, 0.17, RUST);
    p.rect(-0.54, -0.34, 0.54, -0.12, lin(0x6f8076)); p.disc(-0.02, -0.12, 0.17, lin(0xb9b79c), 0, Math.PI);
    p.rect(-0.42, -0.34, -0.12, 0.08, NAVY); p.disc(-0.27, 0.08, 0.15, NAVY, 0, Math.PI);
    p.rect(-0.34, -0.34, -0.20, 0.0, OCHRE); p.disc(-0.27, 0.0, 0.07, OCHRE, 0, Math.PI);
    p.rect(0.16, -0.34, 0.40, -0.10, CREAM); p.poly([[0.13, -0.10], [0.43, -0.10], [0.28, 0.06]], lin(0x8c4a30));
    p.rect(0.25, -0.34, 0.31, -0.20, INK);
  }
  done();
  yield;

  // --- the standard lamp in the corner: a brass stem, a linen shade
  {
    const { x, y, z } = LAMP;
    B.add(lathe([[0, 0], [0.13, 0], [0.135, 0.008], [0.12, 0.02], [0.012, 0.028], [0.0085, 0.05], [0.0085, y + 0.15], [0, y + 0.15]], x, 0, z, 32), BRASS, brass);
    B.add(new THREE.CylinderGeometry(0.15, 0.21, 0.27, 40, 4, true).translate(x, y, z), lin(0xf0e2c6), [K_LIT, 0.95, 0, 0.7], Y);
    for (const [r, h] of [[0.151, 0.135], [0.211, -0.135]]) B.add(new THREE.TorusGeometry(r, 0.0035, 6, 40).rotateX(Math.PI / 2).translate(x, y + h, z), OAK_D, card);
    B.add(new THREE.SphereGeometry(0.04, 20, 12).translate(x, y - 0.02, z), WHITE, [OPAL, 0.3, 0, 0.7]);
  }
  // --- the daybed, its cushions, and three prints over it
  {
    const { z0, z1, d, h } = BED, len = z1 - z0, mid = (z0 + z1) / 2, put = on(LEFT, XL, 0, mid);
    for (const s of [-1, 1]) for (const z of [0.07, d - 0.05]) put(cyl(0.017, 0.022, h - 0.06, s * (len / 2 - 0.10), (h - 0.06) / 2, z, 14), OAK_D, oak, Y);
    put(rbox(len, 0.07, 0.03, 0, h - 0.045, d - 0.015, 0.01, 2), OAK, oak, X); put(rbox(len, 0.07, 0.03, 0, h - 0.045, 0.045, 0.01, 2), OAK, oak, X);
    for (const s of [-1, 1]) put(rbox(0.03, 0.07, d - 0.04, s * (len / 2 - 0.015), h - 0.045, d / 2 + 0.01, 0.01, 2), OAK, oak, Z);
    const GREY = lin(0x7d8a7c);
    put(rbox(len - 0.05, 0.15, d - 0.07, 0, h + 0.06, d / 2 + 0.012, 0.045, 5), GREY, cloth);
    // piping along the mattress's edges
    for (const y of [h + 0.002, h + 0.118]) put(tube([[-len / 2 + 0.06, y, d - 0.031], [0, y, d - 0.029], [len / 2 - 0.06, y, d - 0.031]], 0.005, 12, 6), mul(GREY, 0.7), cloth);
    // a bolster, three cushions against the wall, a folded blanket
    put(cyl(0.085, 0.085, d - 0.16, 0, 0, 0, 28).rotateX(Math.PI / 2).translate(len / 2 - 0.13, h + 0.215, d / 2 + 0.01), mul(GREY, 0.86), cloth);
    const cushion = (x, s, c, lean, turn) => {
      const g = new THREE.SphereGeometry(1, 36, 24), p = g.getAttribute('position');
      // a pillow: square seen from the front, plump in the middle, pinched at its corners
      for (let i = 0; i < p.count; i++) {
        const [a, b, e] = [p.getX(i), p.getY(i), p.getZ(i)], q = (v) => Math.sign(v) * Math.pow(Math.abs(v), 0.55);
        const l = Math.pow(Math.pow(Math.abs(a), 4) + Math.pow(Math.abs(b), 4), 0.25) || 1, r = Math.hypot(a, b) / l;
        p.setXYZ(i, a * r * s, b * r * s, 0.30 * s * q(e) * (1 - 0.75 * Math.pow(Math.min(1, Math.hypot(a, b)), 3)));
      }
      g.computeVertexNormals();
      put(g.rotateZ(turn).rotateX(-lean).translate(x, h + 0.135 + s * Math.cos(lean), 0.13 + s * Math.sin(lean) * 0.75), c, cloth);
    };
    cushion(0.47, 0.22, RUST, 0.30, 0.05); cushion(0.10, 0.235, LINEN, 0.26, -0.03); cushion(-0.62, 0.21, OCHRE, 0.32, 0.06);
    put(rbox(0.30, 0.035, d + 0.005, -0.55, h + 0.148, d / 2 + 0.02, 0.014, 3), CREAM, cloth); put(rbox(0.30, 0.20, 0.02, -0.55, h + 0.055, d + 0.012, 0.009, 3), CREAM, cloth);
    for (const y of [0.0, 0.05]) put(box(0.302, 0.018, 0.004, -0.55, h - 0.02 + y, d + 0.022), NAVY, cloth);

    const at = (i) => on(LEFT, XL, 1.52, -0.35 - i * 0.60);
    for (const i of [-1, 0, 1]) framed(at(i), 0.44, 0.62, i ? OAK : INK, i ? oak : [PLAIN, 0.5, 0, 0.8], WHITE, 0.018);
    // a street of gables
    const a = flat(at(-1), 0.0122);
    [[-0.17, 0.10, 0.20, RUST], [-0.065, 0.10, 0.28, OCHRE], [0.04, 0.11, 0.17, lin(0x7d8a7c)], [0.155, 0.10, 0.24, NAVY]].forEach(([x, w, t, c]) => {
      a.rect(x - w / 2, -0.17, x + w / 2, -0.17 + t, c); a.poly([[x - w / 2, -0.17 + t], [x + w / 2, -0.17 + t], [x, -0.17 + t + 0.075]], mul(c, 0.8));
      for (let y = -0.13; y < -0.17 + t - 0.03; y += 0.065) for (const s of [-1, 1]) a.rect(x + s * 0.02 - 0.009, y, x + s * 0.02 + 0.009, y + 0.032, CREAM);
    });
    // a round plan
    const b = flat(at(0), 0.0122);
    b.ring(0, 0.03, 0.135, 0.15, INK); b.ring(0, 0.03, 0.075, 0.084, INK); b.disc(0, 0.03, 0.03, RUST);
    for (let i = 0; i < 12; i++) { const t = i * Math.PI / 6; b.disc(0.11 * Math.cos(t), 0.03 + 0.11 * Math.sin(t), 0.009, INK); }
    b.rect(-0.03, -0.20, 0.03, -0.115, WHITE); for (let i = 0; i < 4; i++) b.rect(-0.05 - i * 0.012, -0.135 - i * 0.02, 0.05 + i * 0.012, -0.127 - i * 0.02, INK);
    // a stair, going up into the light
    const c = flat(at(1), 0.0122);
    c.rect(-0.16, -0.23, 0.16, 0.23, lin(0xd9b98a));
    for (let i = 0; i < 6; i++) c.rect(-0.16 + i * 0.05, -0.23, -0.11 + i * 0.05 + (i === 5 ? 0.02 : 0), -0.18 + i * 0.045, mix(NAVY, lin(0x9fb0b8), i / 6));
    c.disc(-0.07, 0.13, 0.045, WHITE);
  }
  done();
  yield;

  // --- the drawing desk against the window wall
  {
    const { x0, z0, z1, y } = DESK, mid = (z0 + z1) / 2, len = z1 - z0, deep = XR - x0 - 0.02, put = on(RIGHT, XR, 0, mid);
    // (x along the wall towards the back, z out of it)
    put(rbox(len, 0.028, deep, 0, y - 0.014, 0.02 + deep / 2, 0.006, 2), OAK, oak, X);
    put(box(len - 0.03, 0.003, deep - 0.03, 0, y + 0.0015, 0.02 + deep / 2), lin(0x5f6f62), [PLAIN, 0.55, 0, 0.8]);
    for (const s of [-1, 1]) {
      const x = s * (len / 2 - 0.22);
      put(rbox(0.05, 0.04, deep - 0.08, x, y - 0.048, 0.02 + deep / 2, 0.008, 2), OAK, oak, Z);
      for (const z of [0.09, deep - 0.05]) for (const e of [-1, 1]) put(tube([[x + e * 0.015, y - 0.06, z], [x + e * 0.15, 0, z]], 0.0155, 3), OAK, oak, Y);
      put(rbox(0.022, 0.03, deep - 0.14, x, 0.30, 0.02 + deep / 2, 0.006, 2), OAK, oak, Z);
      for (const z of [0.09, deep - 0.05]) put(box(0.19, 0.022, 0.018, x, 0.30, z), OAK, oak, X);
    }
    // the drawing in hand: a plan, a scale rule across it, tracing paper
    const lay = (x, z, a) => { const m = new THREE.Matrix4().makeRotationY(a).setPosition(x, y + 0.0045, z).multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2)); return (g, c, mat, way) => put(g.applyMatrix4(m), c, mat, way); };
    const sheet = lay(0.06, 0.36, 0.05);
    sheet(box(0.62, 0.42, 0.001, 0, 0, 0), WHITE, card);
    plan(flat(sheet, 0.0012), 0, 0, 0.9);
    lay(0.52, 0.34, -0.22)(box(0.24, 0.32, 0.001, 0, 0, 0.001), CREAM, card);
    lay(0.18, 0.47, 0.3)(box(0.32, 0.026, 0.006, 0, 0, 0.005), mul(OAK, 1.1), oak, X);
    // a cup of pencils, a mug, books at the far end
    const pot = [-0.62, 0.17];
    put(lathe([[0, 0], [0.038, 0], [0.04, 0.10], [0.035, 0.10], [0.033, 0.01], [0, 0.01]], pot[0], y, pot[1], 24), lin(0xe9e4da), [GLAZE, 0.25, 0, 0.7]);
    [RUST, OCHRE, INK, NAVY, lin(0x7d8a7c), OAK].forEach((c, i) => { const a = i * 1.05; put(tube([[pot[0] - 0.015 * Math.cos(a), y + 0.02, pot[1] - 0.015 * Math.sin(a)], [pot[0] + 0.036 * Math.cos(a), y + 0.165 + 0.012 * (i % 3), pot[1] + 0.036 * Math.sin(a)]], 0.0038, 2, 6), c, card); });
    put(lathe([[0, 0], [0.034, 0], [0.04, 0.02], [0.04, 0.085], [0.036, 0.085], [0.035, 0.02], [0, 0.015]], -0.42, y, 0.44, 24), TERRA, [GLAZE, 0.3, 0, 0.7]);
    put(new THREE.TorusGeometry(0.024, 0.006, 8, 18).translate(-0.466, y + 0.046, 0.44), TERRA, [GLAZE, 0.3, 0, 0.7]);
    let by = y + 0.003;
    for (const [a, b, t, c] of [[0.30, 0.22, 0.032, lin(0x9a4a2e)], [0.27, 0.21, 0.024, CREAM], [0.24, 0.18, 0.03, lin(0x6e7d58)]]) { put(box(a, t, b, 0.60, by + t / 2, 0.17), c, [4, 0.7, 0, 0.8], [0, 0, 0, t * 90]); by += t; }
    // the lamp: a weight, two arms with their springs, a shade over the paper
    const black = [STEELK, 0.4, 0.2, 0.7], lz = XR - TASK.x, lx = TASK.z - mid, foot = [0.50, 0.40];
    put(lathe([[0, 0], [0.075, 0], [0.078, 0.01], [0.07, 0.028], [0.014, 0.034], [0.012, 0.07], [0, 0.07]], foot[0], y, foot[1], 28), INK, [PLAIN, 0.4, 0, 0.7]);
    const elbow = [0.62, y + 0.40, 0.33], head = [lx + 0.02, TASK.y + 0.115, lz - 0.01];
    for (const s of [-0.012, 0.012]) { put(tube([[foot[0], y + 0.06, foot[1] + s], [elbow[0], elbow[1], elbow[2] + s]], 0.0045, 2), STEEL, black); put(tube([[elbow[0], elbow[1], elbow[2] + s], [head[0], head[1], head[2] + s]], 0.0045, 2), STEEL, black); }
    put(new THREE.SphereGeometry(0.017, 14, 10).translate(...elbow), BRASS, brass);
    put(lathe([[0, 0.10], [0.022, 0.10], [0.03, 0.075], [0.055, 0.055], [0.092, -0.03], [0.087, -0.03], [0.05, 0.05], [0, 0.07]], 0, 0, 0, 32).rotateX(0.28).translate(lx, TASK.y + 0.02, lz), mul(RUST, 0.85), [PLAIN, 0.4, 0, 0.7]);
    put(new THREE.SphereGeometry(0.032, 18, 12).translate(lx, TASK.y + 0.022, lz), WHITE, [OPAL, 0.3, 0, 0.7]);
    // a basket of rolled drawings in the corner
    const bx = len / 2 + 0.24;
    put(lathe([[0, 0], [0.11, 0], [0.135, 0.34], [0.127, 0.34], [0.105, 0.02], [0, 0.02]], bx, 0, 0.20, 28), lin(0xb7935f), [CORDK, 0.9, 0, 0.6]);
    for (let i = 0; i < 6; i++) { const a = i * 1.1, h = 0.55 + 0.05 * ((i * 5) % 4); put(tube([[bx + 0.04 * Math.cos(a), 0.03, 0.20 + 0.04 * Math.sin(a)], [bx + 0.085 * Math.cos(a), h, 0.20 + 0.085 * Math.sin(a)]], 0.021, 2, 12), i % 3 === 1 ? lin(0xb9c6cf) : i % 3 ? CREAM : WHITE, card); }

    // the pinboard: linen, an oak edge, what the studio is working on
    const wallAt = on(RIGHT, XR, 1.50, mid - 0.01);
    framed(wallAt, 1.28, 0.80, OAK, oak, mul(LINEN, 0.72), 0.02);
    const sheets = [[-0.36, 0.13, 0.42, 0.30, 0.02], [0.13, 0.12, 0.36, 0.46, -0.012], [-0.44, -0.21, 0.26, 0.28, -0.03], [-0.13, -0.215, 0.24, 0.17, 0.02], [0.47, 0.20, 0.21, 0.28, 0.03], [0.46, -0.17, 0.24, 0.32, -0.02], [0.13, -0.27, 0.30, 0.16, 0.01]];
    const pin = sheets.map(([x, yy, w, h, a], i) => {
      const m = new THREE.Matrix4().makeRotationZ(a).setPosition(x, yy, 0.013 + 0.0006 * i);
      const p = (g, c, mat, way) => wallAt(g.applyMatrix4(m), c, mat, way);
      p(box(w, h, 0.001, 0, 0, 0), i === 4 ? lin(0x9fb0b8) : i === 5 ? lin(0xe2d3b4) : WHITE, card);
      p(new THREE.SphereGeometry(0.007, 10, 8).translate(0, h / 2 - 0.016, 0.004), i % 2 ? RUST : BRASS, card);
      return flat(p, 0.0008);
    });
    plan(pin[0], 0, -0.01, 0.62);
    {   // a tall house, its street front
      const e = pin[1];
      e.rect(-0.12, -0.19, 0.12, 0.09, lin(0xd3b98c)); e.poly([[-0.135, 0.09], [0.135, 0.09], [0.09, 0.16], [-0.09, 0.16]], lin(0x6b4a3c)); e.rect(-0.16, -0.198, 0.16, -0.19, INK);
      for (let r = 0; r < 4; r++) for (let i = 0; i < 4; i++) e.rect(-0.098 + i * 0.056, -0.10 + r * 0.047 - (r ? 0 : 0.005), -0.070 + i * 0.056, -0.068 + r * 0.047, r === 0 && i === 1 ? RUST : NAVY);
    }
    { const e = pin[2]; for (let i = 0; i < 4; i++) e.rect(-0.10, 0.07 - i * 0.055, -0.10 + 0.045 * (4 - i) + 0.02, 0.105 - i * 0.055, [RUST, OCHRE, lin(0x7d8a7c), NAVY][i]); }
    { const e = pin[3]; e.rect(-0.105, -0.07, 0.105, 0.06, lin(0xb7c4c6)); e.poly([[-0.105, -0.07], [0.105, -0.07], [0.105, -0.01], [0.03, 0.02], [-0.04, -0.03]], lin(0x5f6f52)); }
    { const e = pin[4]; e.rect(-0.07, -0.10, 0.07, -0.02, WHITE); e.poly([[-0.085, -0.02], [0.085, -0.02], [0, 0.06]], WHITE); e.rect(-0.015, -0.10, 0.015, -0.05, NAVY); }
    { const e = pin[5]; e.ring(0, 0, 0.055, 0.075, RUST); e.disc(0, 0, 0.03, INK); }
    { const e = pin[6]; e.rect(-0.13, -0.05, 0.13, -0.043, INK); e.poly([[-0.09, -0.043], [-0.02, -0.043], [-0.02, 0.02], [-0.055, 0.045], [-0.09, 0.02]], lin(0xa8ac88)); e.rect(0.0, -0.043, 0.1, 0.0, OCHRE); }
    // a shelf over it: books standing, a pot, a trailing plant
    const sh = on(RIGHT, XR, 2.12, mid - 0.01);
    sh(rbox(1.30, 0.026, 0.20, 0, 0, 0.10, 0.006, 2), OAK, oak, X);
    for (const s of [-1, 1]) sh(box(0.014, 0.05, 0.15, s * 0.48, -0.036, 0.075), BRASS, brass);
    let x = -0.60;
    const tones = [NAVY, lin(0x4a5a70), lin(0x5d6b7c), lin(0x9aa07a), SAGE, CREAM, lin(0xd6cbb2), OCHRE, RUST, lin(0x8c5a3a)];
    for (let i = 0; i < 17; i++) { const t = rng.range(0.02, 0.04), h = rng.range(0.19, 0.27); sh(box(t, h, 0.15, x + t / 2, 0.013 + h / 2, 0.09), tones[Math.floor(i * 10 / 17)], [4, 0.75, 0, 0.8], [0, 0, 0, i * 1.3]); x += t + 0.001; }
    sh(lathe([[0, 0], [0.045, 0], [0.085, 0.03], [0.09, 0.07], [0.06, 0.12], [0.05, 0.125], [0, 0.10]], 0.18, 0.013, 0.10, 28), lin(0x5d6b72), [GLAZE, 0.22, 0, 0.7]);
    sh(lathe([[0, 0], [0.05, 0], [0.065, 0.10], [0.06, 0.10], [0.055, 0.085], [0, 0.085]], 0.46, 0.013, 0.10, 26), TERRA, [PLAIN, 0.85, 0, 0.7]);
    for (let i = 0; i < 9; i++) {
      const a = 0.25 + i * 0.33, out = 0.075 + 0.02 * (i % 3), down = 0.10 + 0.085 * ((i * 4) % 5), px = (t) => 0.46 + out * Math.cos(a) * Math.min(1, t * 1.8), pz = (t) => 0.10 + out * Math.sin(a) * Math.min(1, t * 1.8);
      const py = (t) => 0.10 + 0.05 * Math.sin(Math.min(1, t * 2.2) * Math.PI / 2) - down * Math.pow(Math.max(0, t - 0.3) / 0.7, 1.3) - (t > 0.3 ? 0.03 : 0.1 * t);
      for (let j = 1; j <= 8; j++) {
        const t = j / 8, s = 0.021 - 0.006 * t;
        const g = new THREE.CircleGeometry(1, 7).scale(s, s * 1.35, 1).rotateX(-0.5).rotateZ((j % 2 ? 0.7 : -0.7)).rotateY(Math.PI / 2 - a).translate(px(t) + (j % 2 ? 0.012 : -0.012), py(t), pz(t) + 0.006);
        sh(g, mix(lin(0x4f7a45), lin(0x86a35c), rng()), [PLAIN, 0.5, 0, 0.7]);
      }
    }
    stool(0.93, 0.22, -Math.PI / 2 + 0.28);
  }
  done();
  yield;

  // A little house's plan, drawn with thick walls.
  function plan(d, x, y, s) {
    const W = (a, b, c, e) => d.rect(x + a * s, y + b * s, x + c * s, y + e * s, INK), t = 0.012;
    W(-0.26, -0.16, -0.26 + t, 0.16); W(0.26 - t, -0.16, 0.26, 0.16); W(-0.26, 0.16 - t, 0.02, 0.16); W(0.10, 0.16 - t, 0.26, 0.16);
    W(-0.26, -0.16, -0.12, -0.16 + t); W(-0.04, -0.16, 0.26, -0.16 + t); W(-0.05, -0.02, -0.05 + t, 0.16); W(-0.05, -0.16, -0.05 + t, -0.09);
    W(0.09, -0.02, 0.26, -0.02 + t); W(0.09, -0.02, 0.09 + t, 0.05); W(-0.26, 0.02, -0.14, 0.02 + t);
    d.rect(x + 0.13 * s, y - 0.12 * s, x + 0.21 * s, y - 0.06 * s, lin(0xc98a5e)); d.disc(x - 0.16 * s, y - 0.07 * s, 0.032 * s, lin(0x9aa894)); d.rect(x + 0.14 * s, y + 0.05 * s, x + 0.23 * s, y + 0.13 * s, lin(0x9fb0b8));
  }

  // --- the ceiling's plaster: a rose in the middle of the room, a frame round it; and the rug
  {
    const c = mul(WALL, 1.1), m = [PLAIN, 0.9, 0, 0.9], rx = -0.5, rz = -0.75;
    B.add(lathe([[0, -0.055], [0.035, -0.052], [0.05, -0.03], [0.085, -0.022], [0.10, -0.034], [0.12, -0.034], [0.135, -0.018], [0.27, -0.014], [0.29, -0.032], [0.325, -0.032], [0.345, -0.012], [0.40, -0.010], [0.41, 0]], rx, CEIL, rz, 56), c, m);
    // leaves round it
    for (let i = 0; i < 16; i++) {
      const a = i * Math.PI / 8;
      B.add(new THREE.SphereGeometry(1, 12, 8).scale(0.062, 0.018, 0.021).translate(0.203, 0, 0).rotateY(a).translate(rx, CEIL - 0.015, rz), c, m);
      B.add(new THREE.SphereGeometry(1, 10, 6).scale(0.018, 0.014, 0.018).translate(0.375, 0, 0).rotateY(a + 0.2).translate(rx, CEIL - 0.012, rz), c, m);
    }
    const [x0, x1, z0, z1] = [XL + 0.42, XR - 0.42, -2.0, ZF - 0.42];
    for (const [o, w, h] of [[0, 0.07, 0.05], [0.13, 0.032, 0.034]]) {
      const bar = (a, b, c0, c1) => B.add(rbox(b - a, h, c1 - c0, (a + b) / 2, CEIL, (c0 + c1) / 2, h * 0.45, 3), c, m);
      bar(x0 + o, x1 - o, z0 + o, z0 + o + w); bar(x0 + o, x1 - o, z1 - o - w, z1 - o);
      bar(x0 + o, x0 + o + w, z0 + o, z1 - o); bar(x1 - o - w, x1 - o, z0 + o, z1 - o);
    }
    // the rug: a round one, plaited in rings
    const R = 0.78, tones = [mul(WOOL, 1.0), mul(WOOL, 0.9), lin(0x9a8a6c), mul(WOOL, 1.0), mul(TERRA, 0.8), mul(WOOL, 0.95), mul(WOOL, 0.86), mul(WOOL, 1.0), lin(0x7d8a7c), mul(WOOL, 0.95)];
    for (let i = 0; i < 10; i++) {
      const r0 = R * i / 10, r1 = R * (i + 1) / 10, q = (r1 - r0) * 0.2;
      B.add(lathe([[r0, 0.004], [r0 + q, 0.012], [r1 - q, 0.012], [r1, i === 9 ? 0 : 0.004]], -0.55, 0, 0.04, 56), tones[i], cloth);
    }
  }
  done();
  return group;
}
