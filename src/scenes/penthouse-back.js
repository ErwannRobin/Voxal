// penthouse-back.js — the back of the "Neon rain" penthouse, for whoever walks round
// an avatar (docs/avatar-camera.md): a call never sees any of it.
//
// Behind you the room goes on for a few metres more: a bar with a lit cabinet of
// bottles, three opal globes over its counter, a door of reeded glass with a corridor's
// light behind it, slatted walnut and a tall plant. On the wall under the cyan strip hangs
// a picture; along the other stands a bookcase. A round rug lies underfoot.
//
// The front pays nothing for it, and its picture is the same to the last bit:
//   * nothing here exists before a camera leaves its place, and nothing is drawn while
//     a camera stands there (penthouse.js, onBeforeRender);
//   * its light is not a Three light, which would reach the whole room: it is a sum in the
//     room's own shader (BACK_LIGHT), switched off by `uBack` at the front;
//   * it uses the front's materials' programs, so a first look compiles nothing.
//
// What glows or is painted in many colours (books, bottles, the picture, the rug) carries
// its light baked in its vertices and goes through the front's emissive program.

import { THREE } from './engine.js';
import * as K from './kit.js';

// Where the room ends when the back is there (the front's own wall stands nearer).
const END = 2.6;
// Nothing of the back stands further forward than this: past the edge of a picture
// that a phone has turned by 20 degrees.
const FROM = -1.75;
// The panels' cloth, and what makes the front's plain wall next to them look like it
// once the light is on.
const CLOTH = 0x3d2a3c;
export const LIKE_CLOTH = [4.2, 2.3, 2.8];

// --- its light -------------------------------------------------------------------------
//
// Lamps as [x, y, z, reach], [r, g, b, 1 = shines down only].
const LAMPS = [
  [[-0.40, 0.55, 1.42, 5.0], [2.6, 1.75, 1.05, 0]],     // the globes over the counter
  [[-0.45, 0.45, 2.15, 3.4], [1.5, 0.92, 0.46, 0]],     // the cabinet of bottles
  [[1.95, 0.05, 2.05, 3.0], [1.25, 0.66, 0.34, 0]],     // the glass door
  [[-2.35, 1.00, -0.60, 5.2], [2.1, 1.45, 0.95, 0]],    // over the picture
  [[2.20, 0.60, -0.50, 5.2], [1.9, 1.22, 0.70, 0]],      // the bookcase
  [[0.00, 2.20, -0.40, 6.0], [4.6, 3.9, 3.4, 1]],       // the ceiling's spot on the rug
  [[-2.35, -0.95, 1.70, 2.6], [1.0, 0.95, 0.55, 0]]     // at the foot of the plant
];
const vec = (v) => 'vec4(' + v.map((x) => x.toFixed(3)).join(', ') + ')';
export const BACK_LIGHT_HEAD = `
uniform float uBack; uniform vec3 uBackGain;
const vec4 BACK_AT[${LAMPS.length}] = vec4[](${LAMPS.map((l) => vec(l[0])).join(', ')});
const vec4 BACK_RGB[${LAMPS.length}] = vec4[](${LAMPS.map((l) => vec(l[1])).join(', ')});
`;
// Goes in where a material sums what it emits: the engine scales that for the exposure.
export const BACK_LIGHT = `
if (uBack > 0.0) {
  vec3 bkN = inverseTransformDirection(normal, viewMatrix), bkV = normalize(cameraPosition - vWorld);
  // what the room throws back, so that nothing in it is a black hole
  vec3 bkD = vec3(0.56, 0.44, 0.42) * (0.75 - 0.25 * bkN.y) * sstep(-5.2, -2.2, vWorld.z), bkS = vec3(0.0);
  float bkE = mix(160.0, 6.0, roughnessFactor);
  for (int i = 0; i < ${LAMPS.length}; i++) {
    vec3 d = BACK_AT[i].xyz - vWorld;
    float r2 = dot(d, d);
    if (r2 > sq(BACK_AT[i].w)) continue;
    vec3 l = d * inversesqrt(r2);
    float at = sq(1.0 - r2 / sq(BACK_AT[i].w)) / (r2 + 0.2);
    at *= mix(1.0, sstep(0.55, 0.95, l.y), BACK_RGB[i].w);
    bkD += BACK_RGB[i].rgb * at * max((dot(bkN, l) + 0.15) / 1.15, 0.0);
    // (Schlick's cheap stand-in for h to the power bkE: this loop is most of what the back costs)
    float h = max(dot(bkN, normalize(l + bkV)), 0.0);
    bkS += BACK_RGB[i].rgb * at * h / (bkE - bkE * h + h);
  }
  totalEmissiveRadiance += uBack * (diffuseColor.rgb * uBackGain * (1.0 - metalnessFactor) * bkD
    + mix(vec3(0.04), diffuseColor.rgb, metalnessFactor) * (bkS * (bkE + 8.0) / 25.0 + bkD * 0.35 * metalnessFactor));
}`;

// --- what cameras see --------------------------------------------------------------------

// The four sides of a camera's picture and what is in front of it: does any of these
// corners' convex hull reach into it? (Never says no wrongly.)
export function inView(cam) {
  const planes = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)).planes.slice(0, 4);
  const eye = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
  planes.push(new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld), eye));
  return (corners) => planes.every((p) => corners.some((c) => p.distanceToPoint(c) > 0));
}
export function corners(x0, x1, y0, y1, z0, z1) {
  const out = [];
  for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) out.push(new THREE.Vector3(x, y, z));
  return out;
}
// Where the back is, in pieces: the two walls, the end, the rug, the ceiling over it. (One
// box round all of it would hold the camera, and be in every picture.)
export const BEHIND = [
  corners(-3.1, -2.7, -1.25, 2.3, FROM, END), corners(2.7, 3.1, -1.25, 2.3, FROM, END), corners(-3.1, 3.1, -1.25, 2.3, 1.1, END),
  corners(-1.2, 1.2, -1.25, -1.23, -1.7, 0.7), corners(-1.4, 1.4, 2.2, 2.3, -0.8, END)
];

// --- shapes ------------------------------------------------------------------------------

// (without uv and index, so that any two can be merged)
const plain = (g) => { const o = g.index ? g.toNonIndexed() : g; o.deleteAttribute('uv'); return o; };
const box = (w, h, d, x, y, z) => plain(new THREE.BoxGeometry(w, h, d).translate(x, y, z));
const soft = (w, h, d, x, y, z, r) => plain(new THREE.RoundedBoxGeometry(w, h, d, 2, r).translate(x, y, z));
const rod = (r, h, x, y, z, n = 8, r2 = r) => plain(new THREE.CylinderGeometry(r2, r, h, n).translate(x, y, z));
const turned = (pts, x, y, z, n = 10) => plain(new THREE.LatheGeometry(pts.map((p) => new THREE.Vector2(p[0], p[1])), n).translate(x, y, z));
const ball = (r, x, y, z) => plain(new THREE.SphereGeometry(r, 16, 10).translate(x, y, z));
const lin = (hex, s = 1) => { const c = new THREE.Color(hex); return [c.r * s, c.g * s, c.b * s]; };
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const mul = (a, s) => a.map((v) => v * s);
const clamp = (x) => Math.min(1, Math.max(0, x));

// The back, in steps: the caller runs as many as it has time for.
// M: { k, FLOOR, CEIL, SIDE, BACKZ, EmBuf, finish, mats, emOpaque, emAdd, floorGeo }
export function* roomBehind(M) {
  const { k, FLOOR, CEIL, SIDE, BACKZ, EmBuf, mats } = M;
  const H = CEIL - FLOOR, rng = k.rng(0x319ba2);
  const group = new THREE.Group();
  const walnut = M.finish({ color: 0x4e3a2b, roughness: 0.55, metalness: 0 });
  const slate = M.finish({ color: 0x23222a, roughness: 0.25, metalness: 0 });
  const cloth = M.finish({ color: CLOTH, roughness: 0.95, metalness: 0 });
  const paper = M.finish({ color: 0x94866f, roughness: 0.9, metalness: 0 });
  const leaf = M.finish({ color: 0x2c5a3a, roughness: 0.5, metalness: 0 });
  // One mesh per finish and corner of the room, so that Three's culling drops the rest.
  const add = (geoms, m) => { const o = new THREE.Mesh(K.merge(geoms), m); group.add(o); return o; };
  const lit = (buf, additive) => {
    const o = new THREE.Mesh(buf.geometry(), additive ? M.emAdd : M.emOpaque);
    if (additive) o.renderOrder = 30;
    group.add(o);
    return o;
  };
  // Coloured per vertex, its light baked: colour(point, normal) -> radiance.
  const paint = (buf, g, colour, mode = 0) => {
    const P = g.getAttribute('position'), N = g.getAttribute('normal');
    for (let i = 0; i < P.count; i++) {
      const p = [P.getX(i), P.getY(i), P.getZ(i)], n = [N.getX(i), N.getY(i), N.getZ(i)];
      buf.v(p, n, [0, 0], [...(typeof colour === 'function' ? colour(p, n) : colour), 0], [0, 0, 0, mode], [0, 0, 0, 1]);
    }
    g.dispose();
  };
  const AMBER = 0xffb267;

  // --- the shell: the side walls, the ceiling and the back wall, from where the front's end
  const CX = -0.45, CW = 3.0, C0 = CX - CW / 2, C1 = CX + CW / 2;      // the cabinet, across
  const CY0 = -0.24, CY1 = 1.32, DEEP = 0.34;                          // ... up, and into the wall
  const DX = 1.95, DW = 0.98, DTOP = 1.02;                             // the door
  const ext = END - BACKZ;
  add([
    box(0.2, H, ext, -SIDE - 0.1, FLOOR + H / 2, BACKZ + ext / 2 + 0.2), box(0.2, H, ext, SIDE + 0.1, FLOOR + H / 2, BACKZ + ext / 2 + 0.2),
    // round the cabinet and the door
    box(C0 + SIDE, H, 0.2, (C0 - SIDE) / 2, FLOOR + H / 2, END + 0.1),
    box(DX - DW / 2 - C1, H, 0.2, (DX - DW / 2 + C1) / 2, FLOOR + H / 2, END + 0.1),
    box(SIDE - DX - DW / 2, H, 0.2, (SIDE + DX + DW / 2) / 2, FLOOR + H / 2, END + 0.1),
    box(CW, CY0 - FLOOR, 0.2, CX, (CY0 + FLOOR) / 2, END + 0.1), box(CW, CEIL - CY1, 0.2, CX, (CEIL + CY1) / 2, END + 0.1),
    box(DW, CEIL - DTOP, 0.2, DX, (CEIL + DTOP) / 2, END + 0.1)
  ], mats.plaster);
  const cof = [box(2 * SIDE, 0.2, ext, 0, CEIL + 0.1, BACKZ + ext / 2)];
  for (let x = -SIDE + 1.2; x < SIDE - 0.2; x += 1.24) cof.push(box(0.14, 0.26, ext, x, CEIL - 0.13, BACKZ + ext / 2));
  for (const z of [1.16, 2.40]) cof.push(box(2 * SIDE, 0.26, 0.14, 0, CEIL - 0.13, z));
  add(cof, mats.concrete);
  // cloth panels on the side walls, in brass
  {
    const len = END - FROM, mid = (END + FROM) / 2, cl = [], br = [];
    for (const s of [-1, 1]) {
      cl.push(box(0.03, H, len, s * (SIDE - 0.015), FLOOR + H / 2, mid));
      for (let i = 0; i <= 4; i++) br.push(box(0.036, H, 0.014, s * (SIDE - 0.018), FLOOR + H / 2, FROM + 0.007 + i * (len - 0.014) / 4));
      br.push(box(0.05, 0.10, len, s * (SIDE - 0.025), FLOOR + 0.05, mid));
    }
    add(cl, cloth);
    add(br, mats.bronze);
  }
  yield;

  // --- walnut slats on the back wall
  {
    const s = [];
    for (let x = -SIDE + 0.07; x < SIDE - 0.05; x += 0.088) {
      const over = (a, b) => x > a - 0.045 && x < b + 0.045;
      let y0 = FLOOR;
      if (over(C0, C1)) y0 = CY1 + 0.05; else if (over(DX - DW / 2, DX + DW / 2)) y0 = DTOP + 0.06;
      s.push(box(0.046, CEIL - y0, 0.034, x, (CEIL + y0) / 2, END - 0.017));
    }
    add(s, walnut);
  }
  yield;

  // --- the bar's cabinet
  const LEVELS = [CY0, CY0 + 0.52, CY0 + 1.04], BAYS = 3, bay = CW / BAYS;
  {
    const zb = END + DEEP;
    add([
      box(CW, CY1 - CY0, 0.02, CX, (CY0 + CY1) / 2, zb + 0.01),
      box(0.02, CY1 - CY0, DEEP, C0 - 0.01, (CY0 + CY1) / 2, END + DEEP / 2), box(0.02, CY1 - CY0, DEEP, C1 + 0.01, (CY0 + CY1) / 2, END + DEEP / 2),
      box(CW, 0.02, DEEP, CX, CY0 - 0.01, END + DEEP / 2), box(CW, 0.02, DEEP, CX, CY1 + 0.01, END + DEEP / 2)
    ], walnut);
    // its brass: a frame, the uprights, the shelves' edges; and pulls on the doors below
    const br = [
      box(CW + 0.08, 0.035, 0.07, CX, CY1 + 0.018, END - 0.03), box(0.035, CY1 - CY0, 0.07, C0 - 0.018, (CY0 + CY1) / 2, END - 0.03),
      box(0.035, CY1 - CY0, 0.07, C1 + 0.018, (CY0 + CY1) / 2, END - 0.03)
    ];
    for (let i = 1; i < BAYS; i++) br.push(box(0.016, CY1 - CY0, 0.03, C0 + i * bay, (CY0 + CY1) / 2, END + 0.02));
    for (const y of LEVELS.slice(1)) br.push(box(CW, 0.018, 0.012, CX, y - 0.009, END + 0.02));
    for (let i = 0; i < 6; i++) br.push(box(0.012, 0.2, 0.012, C0 + (i + (i % 2 ? 0.12 : 0.88)) * CW / 6, CY0 - 0.26, END - 0.462));
    add(br, mats.brass);
    const low = CY0 - 0.06 - FLOOR - 0.08, cup = [];
    for (let i = 0; i < 6; i++) cup.push(box(CW / 6 - 0.012, low, 0.44, C0 + (i + 0.5) * CW / 6, FLOOR + 0.08 + low / 2, END - 0.23));
    add(cup, walnut);
    add([box(CW + 0.06, 0.05, 0.50, CX, CY0 - 0.035, END - 0.23), ...LEVELS.slice(1).map((y) => box(CW, 0.014, DEEP - 0.03, CX, y - 0.007, END + DEEP / 2 + 0.01))], slate);
  }
  yield;

  // The bottles: lathed glass with something in it, lit from behind.
  {
    const E = new EmBuf(), W = new EmBuf(), caps = [], labels = [];
    const LIQUID = [[0xff9a2e, 0.55], [0xffb347, 0.5], [0xc8501a, 0.5], [0x2f8f5a, 0.32], [0xb5203a, 0.45], [0x5fb4e8, 0.28], [0xf0e2c0, 0.32], [0x7a3fd0, 0.28]];
    const SHAPES = [                                // [radius, shoulder's height, neck's radius, height]
      [0.036, 0.20, 0.013, 0.31], [0.042, 0.17, 0.015, 0.27], [0.030, 0.22, 0.012, 0.34], [0.050, 0.13, 0.016, 0.23], [0.038, 0.24, 0.014, 0.33]
    ];
    for (let l = 0; l < LEVELS.length; l++) {
      const y = LEVELS[l];
      for (let b = 0; b < BAYS; b++) {
        const x0 = C0 + b * bay + 0.075, x1 = C0 + (b + 1) * bay - 0.06;
        // tumblers and stemmed glasses in one bay, bottles in the others
        const glasses = (l === 1 && b === 2) || (l === 2 && b === 0);
        for (let x = x0, kind = 0, same = 0; x < x1;) {
          if (glasses) {
            const g = l === 1 ? [[0.004, 0], [0.032, 0.003], [0.004, 0.012], [0.004, 0.085], [0.036, 0.12], [0.040, 0.165], [0.030, 0.20]] : [[0.001, 0], [0.033, 0.002], [0.038, 0.095]];
            for (const z of [0.10, 0.21]) paint(E, turned(g, x + (z > 0.15 ? 0.05 : 0), y, END + z, 10), (p) => lin(0xffd9a8, 0.10 + 0.5 * (p[1] - y)), 5);
            x += 0.115;
            continue;
          }
          if (same-- <= 0) { kind = rng.int(0, 63); same = rng.int(0, 2); }   // a few of a kind side by side
          const [r, sh, nr, h] = SHAPES[kind % 5], [hex, s] = LIQUID[(kind * 5 + (kind >> 3)) % 8], z = END + rng.range(0.10, 0.18), fill = sh * rng.range(0.45, 1.0);
          const g = turned([[0.001, 0], [r, 0.004], [r, sh * 0.5], [r, sh], [nr * 1.5, sh + (h - sh) * 0.35], [nr, sh + (h - sh) * 0.5], [nr, h]], x, y, z, 10);
          // full to `fill`, dark glass above it; brighter low down, where the shelf's light is
          const full = lin(hex, s), empty = mix(mul(full, 0.16), lin(0xffc890, 0.05), 0.5);
          paint(E, g, (p) => mul(p[1] - y < fill ? full : empty, 1.15 - 1.2 * (p[1] - y)), 5);
          caps.push(rod(nr * 1.25, 0.035, x, y + h + 0.012, z, 8));
          if (rng() < 0.7) labels.push(plain(new THREE.CylinderGeometry(r * 1.03, r * 1.03, sh * 0.42, 6, 1, true, Math.PI - 0.9, 1.8).translate(x, y + sh * 0.42, z)));
          x += r * 2 + rng.range(0.012, 0.03) + (rng() < 0.12 ? 0.09 : 0) + 0.02;
        }
        yield;
        // the shelf's light: a strip at the back of each, washing up the wood
        const xb = C0 + b * bay + 0.03, w = bay - 0.06;
        paint(E, box(w, 0.008, 0.012, xb + w / 2, y + 0.006, END + DEEP - 0.03), lin(AMBER, 1.5));
        W.quad([xb + w, y, END + DEEP - 0.004], [-w, 0, 0], [0, 0.52, 0], [...lin(0xffa552, 0.34), 0], [0, 0, 0, 3]);
      }
    }
    lit(E);
    lit(W, true);
    add(caps, mats.brass);
    add(labels, paper);
  }
  yield;

  // --- the counter, its stools and the globes over it
  {
    const X = -0.40, W2 = 1.38, Z0 = 1.30, Z1 = 1.80, TOP = -0.15;
    const ribs = [box(2 * W2 - 0.06, TOP - 0.05 - FLOOR, Z1 - Z0 - 0.06, X, (TOP - 0.05 + FLOOR) / 2, (Z0 + Z1) / 2 + 0.02)];
    for (let x = X - W2 + 0.045; x < X + W2 - 0.03; x += 0.072) ribs.push(plain(new THREE.CylinderGeometry(0.034, 0.034, TOP - 0.06 - FLOOR - 0.10, 8, 1, true).translate(x, (TOP - 0.06 + FLOOR + 0.10) / 2, Z0 + 0.03)));
    add(ribs, walnut);
    add([soft(2 * W2 + 0.10, 0.055, Z1 - Z0 + 0.20, X, TOP - 0.0275, (Z0 + Z1) / 2 - 0.05, 0.02)], slate);
    const br = [
      box(2 * W2 + 0.06, 0.012, 0.012, X, TOP - 0.062, Z0 - 0.125),
      box(2 * W2 - 0.04, 0.10, 0.02, X, FLOOR + 0.05, Z0 + 0.0),
      plain(new THREE.CylinderGeometry(0.016, 0.016, 2 * W2 - 0.1, 10).rotateZ(Math.PI / 2).translate(X, FLOOR + 0.20, Z0 - 0.13))
    ];
    for (const x of [-W2 + 0.12, -0.42, 0.42, W2 - 0.12]) br.push(box(0.016, 0.016, 0.14, X + x, FLOOR + 0.20, Z0 - 0.06));
    // the stools
    const seats = [];
    for (const x of [X - 0.86, X, X + 0.86]) {
      const z = Z0 - 0.45, y = FLOOR + 0.72;
      seats.push(turned([[0.001, 0], [0.16, 0], [0.19, 0.02], [0.195, 0.05], [0.17, 0.085], [0.001, 0.095]], x, y, z, 20));
      // a low back, open to the counter
      seats.push(plain(new THREE.TorusGeometry(0.185, 0.028, 8, 16, Math.PI * 0.9).rotateX(-Math.PI / 2).rotateY(Math.PI * 1.05).translate(x, y + 0.20, z)));
      for (const a of [-0.9, 0, 0.9]) br.push(rod(0.007, 0.16, x + 0.185 * Math.sin(a), y + 0.11, z - 0.185 * Math.cos(a), 6));
      br.push(rod(0.016, 0.72, x, FLOOR + 0.36, z, 10), turned([[0.001, 0.028], [0.17, 0.012], [0.18, 0]].reverse(), x, FLOOR, z, 24));
      br.push(plain(new THREE.TorusGeometry(0.13, 0.009, 6, 24).rotateX(Math.PI / 2).translate(x, FLOOR + 0.26, z)));
    }
    add(seats, mats.velvet);
    // on the counter: a shaker, a tray, a bowl, two glasses
    br.push(turned([[0.032, 0], [0.043, 0.13], [0.040, 0.16], [0.024, 0.20], [0.022, 0.23], [0.001, 0.235]], X - 0.62, TOP, 1.52, 16));
    br.push(turned([[0.001, 0.004], [0.15, 0.004], [0.158, 0.02]], X - 0.70, TOP, 1.50, 28));
    br.push(turned([[0.045, 0], [0.05, 0.01], [0.12, 0.055], [0.135, 0.085], [0.125, 0.08], [0.001, 0.02]], X + 0.55, TOP, 1.50, 24));
    const E = new EmBuf(), W = new EmBuf();
    for (const [x, z] of [[-0.05, 0.01], [0.055, -0.02], [0.0, 0.06], [0.0, -0.01]]) paint(E, ball(0.036, X + 0.55 + x, TOP + (x ? 0.085 : 0.115), 1.50 + z), (p, n) => lin(0xff8a1e, 0.05 + 0.13 * clamp(0.5 + 0.5 * n[1])));
    for (const [x, hex] of [[-0.76, 0xff9a2e], [-0.18, 0xd8304a]]) paint(E, turned([[0.036, 0], [0.004, 0.006], [0.004, 0.08], [0.03, 0.10], [0.052, 0.135], [0.054, 0.15], [0.001, 0.132]], X + x, TOP + (x < -0.5 ? 0.006 : 0), 1.47, 14), (p) => (p[1] > TOP + 0.09 ? lin(hex, 0.35) : lin(0xffe0c0, 0.12)), 5);
    // the globes, like the one on the front's lamp, on brass rods
    for (const x of [X - 0.86, X, X + 0.86]) {
      const y = 0.66, z = 1.46;
      paint(E, ball(0.082, x, y, z), lin(0xffdcb4, 1.35), 5);
      br.push(rod(0.006, CEIL - y - 0.09, x, (CEIL + y + 0.09) / 2, z, 6), rod(0.02, 0.05, x, y + 0.095, z, 10));
      W.halo([x, y, z], 0.34, lin(0xffd9a8, 0.22), 4, 0.1 + x);
      W.quad([x + 0.34, TOP + 0.002, z - 0.30], [-0.68, 0, 0], [0, 0, 0.60], [...lin(0xffc890, 0.10), 0], [0, 0, 0, 4]);
    }
    // violet under the top, as under the front's sofa
    paint(E, box(2 * W2 - 0.1, 0.012, 0.012, X, TOP - 0.066, Z0 - 0.055), lin(0x9b5cff, 1.6));
    W.quad([X - W2 + 0.02, TOP - 0.06, Z0 - 0.012], [2 * W2 - 0.04, 0, 0], [0, -0.85, 0], [...lin(0x9b5cff, 0.42), 0], [0, 0, 0, 3]);
    add(br, mats.brass);
    lit(E);
    lit(W, true);
  }
  yield;

  // --- the door, the wall lights beside it, the plant
  {
    const E = new EmBuf(), W = new EmBuf(), br = [], z = END + 0.05, h = DTOP - FLOOR;
    add([
      box(0.11, h, 0.05, DX - DW / 2 + 0.055, FLOOR + h / 2, z), box(0.11, h, 0.05, DX + DW / 2 - 0.055, FLOOR + h / 2, z),
      box(DW, 0.12, 0.05, DX, DTOP - 0.06, z), box(DW, 0.30, 0.05, DX, FLOOR + 0.15, z)
    ], mats.bronze);
    br.push(box(0.03, h + 0.03, 0.07, DX - DW / 2 - 0.015, FLOOR + h / 2, END - 0.02), box(0.03, h + 0.03, 0.07, DX + DW / 2 + 0.015, FLOOR + h / 2, END - 0.02),
      box(DW + 0.06, 0.03, 0.07, DX, DTOP + 0.015, END - 0.02), rod(0.013, 0.72, DX - DW / 2 + 0.055, -0.15, END - 0.035, 10),
      rod(0.008, 0.05, DX - DW / 2 + 0.055, -0.15, END - 0.03, 6));
    // reeded glass: each rib shows the corridor's lamps bent its own way
    const gw = DW - 0.22, y0 = FLOOR + 0.30, y1 = DTOP - 0.12, ribs = 19;
    for (let i = 0; i < ribs; i++) {
      const w = gw / ribs, x = DX - gw / 2 + (i + 0.5) * w, across = Math.exp(-(((x - DX - 0.12) / 0.27) ** 2));
      paint(E, plain(new THREE.CylinderGeometry(w * 0.52, w * 0.52, y1 - y0, 6, 6, true, Math.PI / 2, Math.PI).translate(x, (y0 + y1) / 2, z + 0.01)), (p, n) => {
        const up = (p[1] - y0) / (y1 - y0), glow = 0.10 + 0.50 * across * Math.exp(-(((up - 0.70) / 0.34) ** 2)) + 0.10 * Math.exp(-up * 5);
        return mul(mix(lin(0xff8a3c), lin(0xffd2a0), clamp(glow * 1.6)), glow * (0.55 + 0.45 * n[0]));
      });
    }
    W.quad([DX - 0.75, FLOOR + 0.004, END - 1.5], [0, 0, 1.6], [1.5, 0, 0], [...lin(0xff9c50, 0.07), 0], [0, 0, 0, 4]);
    // the wall lights: a brass tube open above and below
    for (const x of [1.255, 2.72]) {
      const y = 0.36, f = END - 0.036;
      br.push(plain(new THREE.CylinderGeometry(0.036, 0.036, 0.20, 14, 1, true).translate(x, y, f - 0.05)), box(0.03, 0.05, 0.05, x, y, f - 0.01));
      paint(E, rod(0.031, 0.17, x, y, f - 0.05, 12), lin(AMBER, 2.2));
      for (const s of [-1, 1]) W.quad([x + 0.24, y + s * 0.62 - 0.62, f], [-0.48, 0, 0], [0, 1.24, 0], [...lin(0xffa860, 0.34), 0], [0, 0, 0, 4]);
    }
    // the plant: long bent leaves on their stalks, in a brass pot, lit from its foot
    const PX = -2.50, PZ = 2.02, leaves = [];
    br.push(turned([[0.15, 0], [0.20, 0.03], [0.225, 0.40], [0.205, 0.40], [0.19, 0.34], [0.001, 0.34]], PX, FLOOR, PZ, 28));
    for (let i = 0; i < 17; i++) {
      const a = i * 2.39996 + rng.range(-0.2, 0.2), up = 0.45 + 1.25 * Math.pow(i / 16, 0.8), out = 0.14 + 0.22 * (1 - i / 16) + rng.range(-0.04, 0.04), len = rng.range(0.50, 0.68);
      leaves.push(frond(PX, FLOOR + 0.36, PZ, a, up, out, len, SIDE - 0.05, END - 0.05));
    }
    add(leaves.map((g) => plain(g)), leaf);
    W.quad([PX - 0.7, FLOOR + 0.35, END - 0.037], [1.3, 0, 0], [0, 1.9, 0], [...lin(0xffb070, 0.10), 0], [0, 0, 0, 3]);
    add(br, mats.brass);
    lit(E);
    lit(W, true);
  }
  yield;

  // --- the wall under the cyan strip: a picture over a low cabinet
  {
    const Z = 0.0, Y = 0.28, PW = 2.1, PH = 1.30, X = -SIDE + 0.03;
    const E = new EmBuf(), W = new EmBuf();
    // The rain on a moon, in flat shapes. (s, t: across and up, from its middle.) Lit from above.
    const light = (t) => 0.42 + 0.95 * Math.pow(clamp(0.5 + t / PH), 1.6);
    const put = (shape, depth, colour) => {
      const g = plain(shape).rotateY(Math.PI / 2).translate(X + 0.035 + depth, Y, Z);
      paint(E, g, (p) => { const t = p[1] - Y; return mul(typeof colour === 'function' ? colour(Z - p[2], t) : colour, light(t)); });
    };
    const flat = (w, h, s, t) => new THREE.PlaneGeometry(w, h, 1, 6).translate(s, t, 0);
    put(flat(PW, PH, 0, 0), 0, (s, t) => mix(lin(0x1c2350, 0.6), lin(0x5a2350, 0.6), clamp(0.5 - t / PH)));
    const disc = (r, s, t, a0 = 0, a1 = 2 * Math.PI) => new THREE.RingGeometry(0.0001, r, 56, 5, a0, a1).translate(s, t, 0);
    put(disc(0.43, -0.32, 0.10), 0.002, (s, t) => mix(lin(0xe0683c, 0.62), lin(0xffc27a, 0.7), clamp((t + 0.33) / 0.8)));
    put(disc(0.27, 0.42, 0.24), 0.003, (s, t) => mix(lin(0x8a2a62, 0.6), lin(0xd84a7c, 0.6), clamp((t + 0.05) / 0.5)));
    // hills, one before the other
    [[0x2a5a68, 0.62, 0.72, -0.72], [0x1d3a52, -0.55, 0.86, -0.98], [0x141a34, 0.25, 0.98, -1.22]].forEach(([hex, s, r, t], i) => {
      const sh = new THREE.Shape(), lo = -PH / 2, n = 40, pts = [];
      for (let j = 0; j <= n; j++) { const x = -PW / 2 + PW * j / n, d = r * r - (x - s) ** 2 * 0.72; pts.push([x, Math.max(lo, d > 0 ? t + Math.sqrt(d) : lo)]); }
      sh.moveTo(-PW / 2, lo - 0.0001);
      pts.forEach((p) => sh.lineTo(p[0], p[1]));
      sh.lineTo(PW / 2, lo - 0.0001);
      put(new THREE.ShapeGeometry(sh), 0.004 + i * 0.001, lin(hex, 0.6));
    });
    for (let i = 0; i < 15; i++) {
      const s = -PW / 2 + 0.10 + (i + rng.range(-0.25, 0.25)) * (PW - 0.2) / 14, h = rng.range(0.25, 0.85), t = PH / 2 - h / 2 - rng() * 0.25;
      put(flat(0.009, h, s, t), 0.008, lin(0xffd9a0, 0.55));
    }
    // its frame and its lamp
    const br = [];
    for (const s of [-1, 1]) br.push(box(0.05, PH + 0.05, 0.025, X + 0.025, Y, Z + s * (PW / 2 + 0.0125)), box(0.05, 0.025, PW + 0.05, X + 0.025, Y + s * (PH / 2 + 0.0125), Z));
    br.push(plain(new THREE.CylinderGeometry(0.02, 0.02, 0.9, 12).rotateX(Math.PI / 2).translate(X + 0.20, Y + PH / 2 + 0.13, Z)), box(0.17, 0.012, 0.012, X + 0.11, Y + PH / 2 + 0.13, Z));
    paint(E, box(0.02, 0.006, 0.84, X + 0.195, Y + PH / 2 + 0.109, Z), lin(0xffd2a0, 2.4));
    W.quad([X + 0.002, Y + PH / 2 + 0.55, Z + 1.5], [0, 0, -3.0], [0, -2.2, 0], [...lin(0xffb878, 0.075), 0], [0, 0, 0, 4]);
    // the cabinet: walnut on brass legs, four doors
    const CZ = 2.0, ch = 0.46, cy = FLOOR + 0.17, cd = 0.38;
    const wood = [box(cd, 0.025, CZ, X + cd / 2, cy + ch, Z)];
    for (let i = 0; i < 4; i++) {
      wood.push(box(cd - 0.02, ch - 0.02, CZ / 4 - 0.01, X + cd / 2 - 0.01, cy + ch / 2, Z + (i - 1.5) * CZ / 4));
      br.push(box(0.012, 0.14, 0.012, X + cd - 0.006, cy + ch / 2, Z + (i - 1.5) * CZ / 4 + (i % 2 ? -0.2 : 0.2)));
    }
    for (const a of [-1, 1]) for (const b of [0.05, cd - 0.05]) br.push(rod(0.012, 0.17, X + b, FLOOR + 0.085, Z + a * (CZ / 2 - 0.08), 8));
    add(wood, walnut);
    const top = cy + ch + 0.0125;
    // on it: a lamp like the front's globe, two vases, some books
    br.push(rod(0.055, 0.02, X + 0.19, top + 0.01, Z + 0.72, 20));
    paint(E, ball(0.10, X + 0.19, top + 0.115, Z + 0.72), lin(0xffdcb4, 0.95), 5);
    W.halo([X + 0.19, top + 0.115, Z + 0.72], 0.40, lin(0xffd9a8, 0.18), 4, 0.6);
    add([turned([[0.04, 0], [0.085, 0.08], [0.08, 0.16], [0.03, 0.25], [0.035, 0.30], [0.025, 0.30], [0.001, 0.2]], X + 0.18, top, Z - 0.62, 20),
      turned([[0.05, 0], [0.075, 0.05], [0.05, 0.12], [0.055, 0.14], [0.001, 0.1]], X + 0.24, top, Z - 0.40, 20)], paper);
    let by = top;
    [[0x7a2f3a, 0.035], [0x2a4a5a, 0.028], [0xb08a4a, 0.022]].forEach(([hex, t], i) => {
      paint(E, box(0.19 - i * 0.02, t, 0.27 - i * 0.03, X + 0.18, by + t / 2, Z + 0.24), (p, n) => lin(hex, 0.16 + 0.24 * clamp(n[1]) + 0.12 * clamp(n[0])));
      by += t;
    });
    add(br, mats.brass);
    lit(E);
    lit(W, true);
  }
  yield;

  // --- the wall under the magenta strip: a bookcase, lit shelf by shelf
  {
    const X1 = SIDE - 0.03, D = 0.34, X0 = X1 - D, Z0 = -1.55, COLS = 5, cw = 0.66, ROWS = [FLOOR + 0.10, FLOOR + 0.66, FLOOR + 1.12, FLOOR + 1.54, FLOOR + 1.96], TOP = FLOOR + 2.38;
    const Z1 = Z0 + COLS * cw, zm = (Z0 + Z1) / 2;
    const wood = [box(0.02, TOP - FLOOR, Z1 - Z0, X1 - 0.01, (TOP + FLOOR) / 2, zm), box(D, 0.10, Z1 - Z0, X1 - D / 2 + 0.02, FLOOR + 0.05, zm)];
    for (let i = 0; i <= COLS; i++) wood.push(box(D, TOP - FLOOR, 0.026, X1 - D / 2, (TOP + FLOOR) / 2, Z0 + i * cw));
    for (const y of [...ROWS, TOP]) wood.push(box(D, 0.026, Z1 - Z0, X1 - D / 2, y - 0.013, zm));
    add(wood, walnut);
    const E = new EmBuf(), W = new EmBuf(), br = [], pots = [];
    const SPINES = [0x7a2f3a, 0x24485a, 0xb08a4a, 0x3a3a48, 0x8a5a3a, 0xc8b48c, 0x4a2a52, 0x2f5a46, 0xa8452e, 0x20243a];
    for (let r = 0; r < ROWS.length; r++) {
      const y = ROWS[r], h = (ROWS[r + 1] || TOP) - y - 0.026;
      for (let c = 0; c < COLS; c++) {
        const z0 = Z0 + c * cw + 0.02, z1 = z0 + cw - 0.04, mid = (z0 + z1) / 2;
        // lit from a strip under the shelf above, near the front
        paint(E, box(0.014, 0.012, cw - 0.06, X0 + 0.05, y + h - 0.007, mid), lin(AMBER, 1.2));
        W.quad([X1 - 0.024, y + h, z0 - 0.006], [0, 0, cw - 0.03], [0, -h, 0], [...lin(0xffa552, 0.15), 0], [0, 0, 0, 3]);
        const glow = (p) => 0.22 + 0.42 * clamp((p[1] - y) / h);
        const what = (r * 3 + c * 2 + (r >> 1)) % 5;
        const book = (z, t, bh, d, hex) => paint(E, box(d, bh, t, X0 + 0.07 + d / 2, y + bh / 2, z + t / 2), (p, n) => lin(hex, glow(p) * (n[0] < -0.5 ? 1 : n[1] > 0.5 ? 0.8 : 0.35)));
        let z = z0 + 0.01;
        const row = (to) => {
          while (z < to - 0.03) {
            const t = rng.range(0.018, 0.045), hex = rng.pick(SPINES), bh = Math.min(h - 0.05, rng.range(0.22, 0.33));
            book(z, t, bh, rng.range(0.17, 0.21), hex);
            // a band on some of the spines
            if (t > 0.028 && rng() < 0.5) paint(E, box(0.003, 0.018, t * 0.98, X0 + 0.068, y + bh * 0.78, z + t / 2), (p) => lin(0xe8c88a, glow(p)));
            z += t + 0.0015;
          }
        };
        if (what === 0 || what === 3) row(z1);
        else if (what === 1) { row(mid); pots.push(turned([[0.045, 0], [0.09, 0.07], [0.085, 0.13], [0.04, 0.20], [0.045, 0.23], [0.001, 0.2]], X0 + 0.17, y, mid + 0.17, 20)); }
        else if (what === 2) {
          // a pile lying flat, and a brass ball on it
          let yy = y;
          for (let i = 0; i < 4; i++) { const t = rng.range(0.025, 0.04), hex = rng.pick(SPINES), yb = yy; paint(E, box(0.2, t, 0.27 - i * 0.015, X0 + 0.17, yb + t / 2, z0 + 0.18), (p, n) => lin(hex, glow(p) * (n[1] > 0.5 ? 1 : 0.7))); yy += t + 0.001; }
          br.push(ball(0.05, X0 + 0.17, yy + 0.05, z0 + 0.18));
          z = mid + 0.08; row(z1);
        } else {
          br.push(plain(new THREE.TorusGeometry(0.095, 0.016, 10, 32).rotateY(Math.PI / 2).translate(X0 + 0.17, y + 0.135, mid - 0.08)), box(0.07, 0.024, 0.12, X0 + 0.17, y + 0.012, mid - 0.08));
          pots.push(turned([[0.04, 0], [0.06, 0.03], [0.045, 0.10], [0.05, 0.12], [0.001, 0.1]], X0 + 0.15, y, mid + 0.18, 20));
        }
      }
      yield;
    }
    add(br, mats.brass);
    add(pots, paper);
    lit(E);
    lit(W, true);
  }
  yield;

  // --- the rug, in the ceiling's spot: petals round a dark heart
  {
    const E = new EmBuf(), R = 1.18, CZ = -0.50, y = FLOOR + 0.014, N = 192;
    const plum = lin(0x4a2448), dusk = lin(0x7a4a58), sand = lin(0xb59a78), night = lin(0x1e1a34), teal = lin(0x2c5a66);
    const jit = k.rng(0x319b06);
    const at = (r, a) => [r * Math.sin(a), y, CZ + r * Math.cos(a)];
    // one knot: a flat piece of one colour, a shade off its neighbours
    const knot = (a, b, c, d, rgb) => {
      const v = mul(rgb, 0.92 + 0.16 * jit());
      const lamp = (p) => mul(v, 0.42 * Math.exp(-((p[0] ** 2 + (p[2] + 0.4) ** 2) / 1.5)) + 0.07);
      for (const p of [a, b, c, a, c, d]) E.v(p, [0, 1, 0], [0, 0], [...lamp(p), 0], [0, 0, 0, 0], [0, 0, 0, 1]);
    };
    const step = 2 * Math.PI / N;
    // rings from the middle out: [to radius, how many knots deep, colour at (petal's phase -1..1, depth 0..1)]
    const petal = (inside, line, outside, grow) => (u, t) => { const w = Math.sqrt(Math.max(0, grow ? 1 - t * t : 1 - (1 - t) ** 2)) * 0.98, d = w - Math.abs(u); return d > 0.17 ? inside : d > 0 ? line : outside; };
    let r0 = 0.0001;
    for (const [to, deep, colour] of [
      [0.16, 2, () => night], [0.18, 1, () => sand],
      [0.50, 14, petal(dusk, sand, plum, true)], [0.525, 1, () => sand], [0.60, 2, () => night],
      [0.98, 18, petal(plum, sand, teal, true)], [1.005, 1, () => sand], [1.13, 3, () => plum], [R, 1, () => night]
    ]) {
      const fold = to < 0.55 ? 24 : 12;          // knots across a petal: 8 of them near the middle, 16 outside
      for (let i = 0; i < deep; i++) {
        const a = r0 + (to - r0) * i / deep, b = r0 + (to - r0) * (i + 1) / deep;
        // (neighbours of one colour in one piece, short enough for the ring to stay round)
        const is = (j) => colour((((j + 0.5) / fold) % 1) * 2 - 1, (i + 0.5) / deep);
        for (let j = 0, e; j < N; j = e) {
          const c = is(j);
          for (e = j + 1; e < N && e - j < 4 && is(e) === c;) e++;
          knot(at(a, j * step), at(b, j * step), at(b, e * step), at(a, e * step), c);
        }
        if (i % 4 === 3) yield;
      }
      r0 = to;
    }
    lit(E);
    add([plain(new THREE.CylinderGeometry(R, R + 0.004, 0.014, 64, 1, true).translate(0, FLOOR + 0.007, CZ))], cloth);
    // the lamps that light it, set flush in the coffers over it and further back
    const D = new EmBuf();
    for (const x of [-1.28, 0, 1.28]) for (const z of [-0.70, 0.54]) {
      paint(D, rod(0.045, 0.012, x, CEIL - 0.002, z, 20), lin(0xffe2c0, x ? 0.7 : 1.6));
    }
    lit(D);
    // warm light along the top of the slats, as the cyan one is over the glass
    const L = new EmBuf(), C = new EmBuf();
    paint(L, box(2 * SIDE - 0.1, 0.02, 0.03, 0, CEIL - 0.09, END - 0.06), lin(AMBER, 1.6));
    C.quad([SIDE, CEIL - 0.004, END - 0.05], [-2 * SIDE, 0, 0], [0, 0, -1.4], [...lin(0xffa860, 0.11), 0], [0, 0, 0, 3]);
    lit(L);
    lit(C, true);
  }
  yield;

  // The floor, from the glass to the new wall: the front's plane, longer. (Its middle stays
  // where it was, for the reflection.)
  const floor = M.floorGeo(END);
  return { group, floor };
}

// One leaf on its stalk: up from (x, y, z), out along `a`, then a long blade that bends over.
// Seen from both sides, so it is drawn twice.
function frond(x, y, z, a, up, out, len, wallX, wallZ) {
  const S = Math.sin(a), C = Math.cos(a), P = [], N = [];
  const at = (t) => {                              // 0..1 the stalk, 1..2 the blade
    const s = Math.min(t, 1), b = Math.max(0, t - 1);
    const d = out * s * s + len * (0.55 * b + 0.30 * b * b), h = up * s + len * (0.62 * b - 0.78 * b * b);
    return [Math.max(-wallX + 0.02, x + S * d), y + h, Math.min(wallZ - 0.02, z + C * d)];
  };
  const quad = (p, q, r, s, n) => { for (const v of [p, q, r, p, r, s]) P.push(...v); for (let i = 0; i < 6; i++) N.push(...n); };
  const steps = 14;
  for (let i = 0; i < steps; i++) {
    const t0 = 2 * i / steps, t1 = 2 * (i + 1) / steps, p = at(t0), q = at(t1);
    const wide = (t) => (t <= 1 ? 0.007 : 0.006 + 0.10 * Math.sin(Math.PI * Math.pow(t - 1, 0.7)));
    const w0 = wide(t0), w1 = wide(t1), dy = q[1] - p[1], dd = Math.hypot(q[0] - p[0], q[2] - p[2]) || 1e-4, l = Math.hypot(dy, dd);
    const n = [-S * dy / l, dd / l, -C * dy / l];
    for (const s of [-1, 1]) {
      // each half folded up a little along the rib
      const e0 = [p[0] + s * C * w0, p[1] + w0 * 0.3, p[2] - s * S * w0], e1 = [q[0] + s * C * w1, q[1] + w1 * 0.3, q[2] - s * S * w1];
      const m = [n[0] - s * C * 0.3, n[1], n[2] + s * S * 0.3], o = m.map((v) => -v);
      if (s > 0) { quad(p, e0, e1, q, m); quad(p, q, e1, e0, o); } else { quad(p, q, e1, e0, m); quad(p, e0, e1, q, o); }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  return g;
}
