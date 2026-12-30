// cybercafe-back.js — the back of the "Cyber café", for whoever walks round an avatar
// (docs/avatar-camera.md): a call never sees any of it.
//
// Behind you is the way in. An arched street door, one leaf open on a little square of
// patterned paving with an orange tree and a lantern, lets the low sun across the tiles.
// Along the rest of the wall runs a buttoned leather bench with two marble tables, posters
// over it and globes between them. To the left an arcade machine under a neon @; to the
// right a low bookcase, a notice board and a clock. Two pendants hang over the ends of the
// table, bulbs and paper flags cross the vault, and the table is seen to be walnut.
//
// The front pays nothing for it, and its picture is the same to the last bit:
//   * nothing here exists before a camera leaves its place, and nothing is drawn while
//     a camera stands there (cybercafe.js, onBeforeRender);
//   * its light is not a Three light, which would reach the whole room: it is a sum in the
//     shader, brought up by `uBack` as the viewer sets out;
//   * that shader is a second program (backPatch()), which the whole room wears only while
//     somebody walks: at the front the first one is as short as it was.
//
// The table is a mesh of its own then, which thins out as the camera sinks to its height:
// under it, it would be half of the picture.

import { THREE } from './engine.js';

const D2R = Math.PI / 180;
const XL = -2.8, XR = 2.8, ZF = 2.2, VYC = -1.01, WAIN = 0.75;      // the room (cybercafe.js)
const PLAIN = 0, LIME = 1, TILE = 3, WOOD = 5, GLOW = 9;            // its kinds
const FEST = 2, LAMP = 4;                                           // its glow colours
// Kinds of this file's: the square outside (aMat.w: 0 paving, 1 facades, 2 sky, 3 plain,
// 4 the lantern), what is lit from inside (w: which of uBkE), the arcade's screen, marble.
const SQUARE = 16, LIT = 17, ARCADE = 18, MARBLE = 19;

// The door: jambs, springing, crown a half circle.
const DX0 = 0.8, DX1 = 2.1, DYS = 1.98, DCX = (DX0 + DX1) / 2, DR = (DX1 - DX0) / 2, DWT = 0.34;
const PANEL = 0.78;                                  // glass from here up
const SUN = new THREE.Vector3(0.24, 0.60, 0.76).normalize();
const CUP = { x: 0.54, y: 0.76, z: -0.95 };          // the front's
const LANTERN = new THREE.Vector3(3.35, 2.75, 6.6);
const HANG = [new THREE.Vector3(-1.5, 1.93, -0.79), new THREE.Vector3(1.5, 1.93, -0.79)];
const GLOBE = [new THREE.Vector3(-1.72, 1.92, ZF - 0.17), new THREE.Vector3(-0.72, 1.92, ZF - 0.17)];
const AT = { z: -0.12, y: 1.98, r: 0.25 };
const CAB = { z: 0.78, w: 0.62, x: XL + 0.03 };
const BENCH = { x0: -2.78, x1: 0.34, d: 0.60 };
const ROUND = [[-2.0, 1.22], [-0.66, 1.22]];
const CASE = { z0: 0.0, z1: 1.22, d: 0.30, h: 0.98 };

// The lamps, as the shader adds them up: where, and whether a shade sends it down (w 1).
const LAMPS = [
  [...HANG[0].toArray(), 1], [...HANG[1].toArray(), 1],
  [GLOBE[0].x, GLOBE[0].y, GLOBE[0].z - 0.03, 0], [GLOBE[1].x, GLOBE[1].y, GLOBE[1].z - 0.03, 0],
  [-1.3, 2.62, 0.5, 0], [1.3, 2.62, 0.5, 0],
  [XL + 0.14, AT.y, AT.z, 0], [CAB.x + 0.80, 1.22, CAB.z, 0]
];

// What stands on the floor or against a wall darkens it: [centre, half size, reach, how much].
const SHADES = [
  [[(BENCH.x0 + BENCH.x1) / 2, 0.2, ZF - 0.3], [(BENCH.x1 - BENCH.x0) / 2, 0.24, 0.27], 0.16, 0.6],
  [[ROUND[0][0], 0.0, ROUND[0][1]], [0.10, 0.05, 0.10], 0.14, 0.5],
  [[ROUND[1][0], 0.0, ROUND[1][1]], [0.10, 0.05, 0.10], 0.14, 0.5],
  [[CAB.x + 0.36, 0.7, CAB.z], [0.33, 0.8, 0.28], 0.14, 0.6],
  [[XR - 0.15, 0.4, (CASE.z0 + CASE.z1) / 2], [0.13, 0.5, 0.6], 0.13, 0.55],
  [[0.0, 0.70, -0.79], [2.55, 0.04, 0.33], 0.30, 0.45]
];

const F = (x) => x.toFixed(4);
const v3 = (a) => 'vec3(' + a.map(F).join(', ') + ')';

const BACK_HEAD = `
uniform float uBack;       // 0 at the camera's usual place, 1 once a viewer is on their way
uniform float uTop;        // this is the table
uniform vec3 uBkAmb;       // what the walls behind throw back
uniform vec3 uBkSun;       // the sun on the square, and through the door
uniform vec3 uBkC[${LAMPS.length}];
uniform vec3 uBkE[5];      // lit things: the neon @, the globes, the bulbs, the arcade's sign, its screen
const vec4 BK_P[${LAMPS.length}] = vec4[](${LAMPS.map((l) => 'vec4(' + l.map(F).join(', ') + ')').join(', ')});
const vec3 BK_AT[${SHADES.length}] = vec3[](${SHADES.map((s) => v3(s[0])).join(', ')});
const vec3 BK_HALF[${SHADES.length}] = vec3[](${SHADES.map((s) => v3(s[1])).join(', ')});
const vec2 BK_HOW[${SHADES.length}] = vec2[](${SHADES.map((s) => `vec2(${F(s[2])}, ${F(s[3])})`).join(', ')});
const vec3 BK_SUN = ${v3(SUN.toArray())};

float bkShade(vec3 P) {
  float a = 1.0;
  for (int i = 0; i < ${SHADES.length}; i++) {
    float d = length(max(abs(P - BK_AT[i]) - BK_HALF[i], 0.0));
    a *= 1.0 - BK_HOW[i].y * exp(-d / BK_HOW[i].x);
  }
  return a;
}
// How much of the sun gets in to P: through the arch, past the shut leaf's panel and
// the glazing bars; softer the further it has come.
float bkSunIn(vec3 P) {
  float t = (${F(ZF + 0.1)} - P.z) / BK_SUN.z;
  if (t < 0.0) return 0.0;
  vec2 q = P.xy + BK_SUN.xy * t;
  float w = 0.012 + 0.011 * t;
  float arch = q.y < ${F(DYS)} ? boxF(q.x, ${F(DX0)}, ${F(DX1)}, w) : 1.0 - smoothstep(-w, w, length(q - vec2(${F(DCX)}, ${F(DYS)})) - ${F(DR)});
  float shut = 1.0 - smoothstep(-w, w, q.x - ${F(DCX)});
  float pane = boxF(q.x, ${F(DX0 + 0.1)}, ${F(DCX - 0.1)}, w) * (boxF(q.y, ${F(PANEL)}, 1.36, w) + boxF(q.y, 1.40, 1.88, w));
  arch *= q.y < ${F(DYS)} ? mix(1.0, pane, shut) : 1.0 - boxF(abs(q.x - ${F(DCX)}), -0.02, 0.02, w);
  return arch * (1.0 - boxF(q.y, ${F(DYS - 0.05)}, ${F(DYS + 0.02)}, w));
}
// The lamps behind: what they give a surface, and what it mirrors of them.
void bkLamps(vec3 P, vec3 N, vec3 V, float rough, out vec3 E, out vec3 S) {
  E = vec3(0.0); S = vec3(0.0);
  float n = 2.0 / max(rough * rough * rough * rough, 0.002);
  for (int i = 0; i < ${LAMPS.length}; i++) {
    vec3 l = BK_P[i].xyz - P;
    float q = dot(l, l);
    l *= inversesqrt(q);
    float nl = dot(N, l), on = mix(1.0, sstep(0.42, 0.80, l.y), BK_P[i].w);
    if (nl < -0.08 || on == 0.0) continue;
    vec3 c = uBkC[i] * on / (q + 0.06);
    E += c * max((nl + 0.08) / 1.08, 0.0);
    S += c * max(nl, 0.0) * pow(max(dot(N, normalize(l + V)), 0.0), n) * (n + 2.0) * 0.04;
  }
}
// A little creature of the arcade's: a grid of 11 x 8, the same left and right.
float bkBeast(vec2 f, float id) {
  vec2 c = floor(f * vec2(11.0, 8.0));
  c.x = min(c.x, 10.0 - c.x);
  float body = step(length((vec2(c.x, c.y) - vec2(5.0, 4.0)) / vec2(4.6, 3.4)), 1.0);
  return body * step(0.30, hash12(c + id * 17.0)) * step(0.0, f.x) * step(f.x, 1.0) * step(0.0, f.y) * step(f.y, 1.0);
}
`;

// After the room's own kinds.
const BACK_COLOR = `
bool OUTB = KIND > ${F(SQUARE - 0.5)} && KIND < ${F(SQUARE + 0.5)};
if (uTop > 0.5 && KIND > 4.5 && KIND < 5.5) {
  // the table, in the light: five walnut boards, their grain, an oiled shine
  float bz = (P.z + 1.16) / 0.148;
  float bw = bufPx(bz), id = floor(bz);
  vec2 g = vec2(P.x * 1.5 + id * 7.3, bz * 1.0);
  float wav = fbm2(vec2(P.x * 1.1 + id * 3.1, P.z * 5.0), 2);
  float lines = 0.5 + 0.5 * sin((P.z * 95.0 + wav * 13.0 + sin(P.x * 1.7 + id) * 2.0));
  lines = mix(lines, 0.5, smoothstep(0.25, 0.8, bufPx(P.z * 15.0)));
  float pores = vnoise(vec2(P.x * 14.0, P.z * 380.0)) - 0.5;
  pores *= 1.0 - smoothstep(0.3, 0.9, bufPx(P.z * 380.0));
  vec3 oak = mix(vec3(0.120, 0.062, 0.034), vec3(0.232, 0.128, 0.070), 0.40 * lines + 0.60 * vnoise(g * vec2(1.0, 3.0)));
  oak *= (0.80 + 0.40 * hash11(id + 4.0)) * (1.0 + 0.35 * pores);
  float joint = nW0.y > 0.5 ? 1.0 - pulse(bz, 0.02, 0.98, bw) : 0.0;
  oak *= 1.0 - 0.75 * joint;
  diffuseColor.rgb = mix(diffuseColor.rgb, oak, uBack);
  ROUGH = mix(ROUGH, 0.36 + 0.10 * lines + 0.3 * joint, uBack);
} else if (uTop > 0.5 && KIND < 0.5 && P.y > ${F(CUP.y + 0.0665)} && nW0.y > 0.9 && length(P.xz - vec2(${F(CUP.x)}, ${F(CUP.z)})) < 0.0345) {
  // from above, the front's cup is seen to be full
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.023, 0.008, 0.004), uBack);
}
if (OUTB) {
  ROUGH = 0.85;
  if (PAR < 0.5) {
    // the square's paving: black waves in white stone
    float k = P.x * 1.15 + 0.16 * sin(P.z * 4.2);
    float fw = max(fwidth(k) * 1.2, 1e-3);
    float wave = mix(pulse(k, 0.0, 0.46, fw), 0.46, smoothstep(0.4, 1.2, fw));
    vec2 sq = P.xz / 0.07;
    float sett = mix(0.86 + 0.28 * hash12(floor(sq)), 1.0, smoothstep(0.3, 0.8, max(bufPx(sq.x), bufPx(sq.y))));
    diffuseColor.rgb = mix(vec3(0.60, 0.58, 0.52), vec3(0.085, 0.09, 0.10), wave) * sett;
  } else if (PAR < 1.5) {
    float gl, lit, tile;
    vec2 q = vec2(P.x + 5.1, P.y + 0.55);
    diffuseColor.rgb = facadeAt(q, gl, lit, tile);
    ROUGH = mix(0.85, 0.08, gl);
    EMIT = mix(vec3(1.0, 0.5, 0.22), vec3(1.0, 0.66, 0.36), hash12(floor(q / vec2(2.2, 3.3)) + 3.0)) * lit * gl * uFacLit;
  } else if (PAR < 2.5) {
    EMIT = mix(uSkyLo, uSkyHi, sstep(0.05, 0.6, normalize(P - cameraPosition).y));
    diffuseColor.rgb = vec3(0.0);
  } else if (PAR > 3.5) {
    EMIT = uGlowC[${LAMP}];
  }
} else if (KIND > ${F(LIT - 0.5)} && KIND < ${F(LIT + 0.5)}) {
  EMIT = diffuseColor.rgb * uBkE[int(PAR + 0.5)] * uBack;
  diffuseColor.rgb *= 0.4;
} else if (KIND > ${F(ARCADE - 0.5)} && KIND < ${F(ARCADE + 0.5)}) {
  // rows of creatures shuffling along, and somebody's ship
  float beat = floor(uTime * 1.5);
  vec2 g = vec2(Q.x * 7.0 - 0.5 + 0.18 * (abs(mod(beat, 6.0) - 3.0) - 1.5), (Q.y - 0.34) * 8.6);
  vec2 cell = floor(g), f = (fract(g) - vec2(0.14, 0.16)) / vec2(0.72, 0.62);
  float on = bkBeast(f, cell.y + 2.0) * step(0.0, cell.x) * step(cell.x, 5.0) * step(0.0, cell.y) * step(cell.y, 4.0);
  vec3 ink = cell.y < 1.5 ? vec3(0.35, 1.0, 0.45) : cell.y < 3.5 ? vec3(0.30, 0.75, 1.0) : vec3(1.0, 0.35, 0.65);
  float ship = boxF(Q.x, 0.40, 0.52, 0.01) * boxF(Q.y, 0.10, 0.135, 0.01) + boxF(Q.x, 0.45, 0.47, 0.01) * boxF(Q.y, 0.13, 0.16, 0.01);
  float wall = boxF(fract(Q.x * 4.0), 0.25, 0.75, 0.04) * boxF(Q.y, 0.20, 0.26, 0.01);
  vec2 c = Q * 2.0 - 1.0;
  EMIT = (vec3(0.02, 0.03, 0.06) + ink * on + vec3(1.0, 0.85, 0.4) * ship + vec3(0.9, 0.45, 0.2) * wall) * uBkE[4] * uBack * (1.0 - 0.35 * dot(c, c) * 0.5);
  diffuseColor.rgb = vec3(0.01);
} else if (KIND > ${F(MARBLE - 0.5)} && KIND < ${F(MARBLE + 0.5)}) {
  float v = abs(fbm2(P.xz * 5.0 + 3.0 * fbm2(P.xz * 3.0 + 9.0, 2), 3) - 0.5);
  diffuseColor.rgb *= mix(0.62, 1.0, smoothstep(0.0, 0.07, v));
}
`;

const BACK_LIGHT = `
if (OUTB) {
  // the square: the sun and the sky by day, its lantern at night
  vec3 nS = inverseTransformDirection(normal, viewMatrix);
  vec3 dl = ${v3([LANTERN.x, LANTERN.y, LANTERN.z - 0.1])} - vWorld;
  float d2 = dot(dl, dl);
  vec3 E = uBkSun * 1.5 * max(dot(nS, BK_SUN), 0.0) + uSkyAmb * (0.75 + 0.35 * nS.y) + uLampC * 0.8 * max(dot(nS, dl * inversesqrt(d2)), 0.0) / max(d2, 0.4);
  reflectedLight.directDiffuse = reflectedLight.directSpecular = vec3(0.0);
  reflectedLight.indirectSpecular = vec3(0.0);
  reflectedLight.indirectDiffuse = material.diffuseContribution * RECIPROCAL_PI * E;
} else if (!OUT && uBack > 0.0) {
  vec3 nB = inverseTransformDirection(normal, viewMatrix), vB = inverseTransformDirection(geometryViewDir, viewMatrix);
  float ao = roomAo * (1.0 - 0.28 * exp(-abs(${F(ZF)} - vWorld.z) / 0.25)) * (uTop > 0.5 || vWorld.z < -2.4 || vWorld.y > 2.1 ? 1.0 : bkShade(vWorld));
  vec3 E, S;
  bkLamps(vWorld, nB, vB, max(ROUGH, 0.12), E, S);
  E += uBkAmb * (0.85 - 0.15 * nB.y) * sstep(-2.6, -0.6, vWorld.z);
  E *= mix(1.0, ao, 0.85);
  if (uBkSun.r > 0.0 && dot(nB, BK_SUN) > 0.0 && vWorld.z > -1.6) E += uBkSun * dot(nB, BK_SUN) * bkSunIn(vWorld);
  reflectedLight.indirectDiffuse += material.diffuseContribution * RECIPROCAL_PI * E * uBack;
  reflectedLight.indirectSpecular += material.specularColor * S * uBack * ao;
}
`;

// The room's own patch with the back's light and kinds in it: `front` is WORLD_PATCH(uniforms).
export function backPatch(front, uniforms) {
  return Object.assign({}, front, {
    key: 'cafe-back',
    uniforms,
    fragmentHead: front.fragmentHead + BACK_HEAD,
    fragment: Object.assign({}, front.fragment, {
      color_fragment: front.fragment.color_fragment + BACK_COLOR,
      // (what the front has worked out of the room's corners is used again)
      lights_fragment_end: 'float roomAo = 1.0;\n' + front.fragment.lights_fragment_end.replace(/(float ao = [^;]+;)/, '$1 roomAo = ao;') + BACK_LIGHT
    })
  });
}

export function backUniforms() {
  const C = () => new THREE.Color();
  return { uBack: { value: 0 }, uBkAmb: { value: C() }, uBkSun: { value: C() }, uBkC: { value: LAMPS.map(C) }, uBkE: { value: [0, 1, 2, 3, 4].map(C) } };
}

// The evening's lights are designed at a dark room's exposure (`comp`), as the front's are.
export function lightBack(U, day, night, comp, hard, on) {
  const set = (c, rgb, s) => c.setRGB(rgb[0], rgb[1], rgb[2]).multiplyScalar(s);
  const lamp = 0.85 * day + comp * night;
  set(U.uBkAmb.value, [1.0, 0.86, 0.72], 0.75 * day + 0.26 * comp * night);
  set(U.uBkSun.value, [1.0, 0.80, 0.55], (3.0 + 6.0 * hard) * day);
  const C = U.uBkC.value, E = U.uBkE.value, warm = [1.0, 0.70, 0.40];
  for (const i of [0, 1]) set(C[i], warm, 5.2 * lamp);
  for (const i of [2, 3]) set(C[i], [1.0, 0.74, 0.46], 1.25 * lamp);
  for (const i of [4, 5]) set(C[i], [1.0, 0.68, 0.38], 2.2 * lamp);
  set(C[6], [0.16, 0.55, 1.0], 0.50 * lamp);
  set(C[7], [0.45, 0.75, 1.0], 0.22 * lamp);
  set(E[0], [0.30, 0.75, 1.0], 4.2 + 1.2 * on);
  set(E[1], [1.0, 0.80, 0.55], 2.3 + 0.8 * on);
  set(E[3], [1.0, 0.72, 0.42], 1.3 + 0.5 * on);
  set(E[4], [1.0, 1.0, 1.0], 1.5 + 0.5 * on);
}

// --- shapes ------------------------------------------------------------------------------

const lin = (hex, s = 1) => { const c = new THREE.Color(hex); return [c.r * s, c.g * s, c.b * s]; };
const mul = (a, s) => a.map((v) => v * s);
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const tube = (pts, r, n = 16, sides = 8, closed = false) => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p)), closed), n, r, sides, closed);

// The back, in steps: the caller runs as many as it has time for. Ends with { group, table }.
// M: cybercafe.js's own tools
//   { k, Buf, material, top, glass, box, boxMM, rbox, lathe, cyl, ring, pendant, tableTop, vaultY, pal }
export function* roomBehind(M) {
  const { k, box, boxMM, rbox, lathe, cyl, vaultY } = M;
  const { WALNUT, PORCELAIN, BEIGE, STONE, LIME: LIMEW, AZ_W, AZ_B, TERRA, PAINT, RIB_R } = M.pal;
  const rng = k.rng(0xcafe90);
  const group = new THREE.Group();
  const BRASS = lin(0xc8a050), IRON = lin(0x17181a), INK = lin(0x26221f), OXBLOOD = lin(0x7e2620), RED = lin(0xb23a28), OCHRE = lin(0xd9982f), TEAL = lin(0x2f6f6c), NAVY = lin(0x28406b), PAPER = lin(0xefe4cc), GREEN = lin(0x3d6b3a);
  const OAK = lin(0x80553a), brass = [PLAIN, 0.28, 1, 0], iron = [PLAIN, 0.42, 0.6, 0], card = [PLAIN, 0.85, 0, 0], wood = (a) => [WOOD, 0.45, 0, a], paint = [PLAIN, 0.4, 0, 0], china = [PLAIN, 0.18, 0, 0];
  let B = new M.Buf();
  // One mesh per part of the room, so that Three's culling drops what is not looked at.
  const done = (mat = M.material) => { const o = new THREE.Mesh(B.geometry(), mat); group.add(o); B = new M.Buf(); return o; };
  // Things on a wall are made facing you (x right, y up, z towards you), then hung.
  const on = (turn, x, y, z) => { const m = new THREE.Matrix4().makeRotationY(turn).setPosition(x, y, z); return (g, c, mat, uv) => B.add(g, c, mat, uv, m); };
  const BACK = Math.PI, LEFT = Math.PI / 2, RIGHT = -Math.PI / 2;
  const framed = (put, w, h, c = WALNUT, m = wood(0), t = 0.026) => {
    put(rbox(w + 2 * t, t, 0.028, 0, h / 2 + t / 2, 0.014, 0.006, 2), c, m); put(rbox(w + 2 * t, t, 0.028, 0, -h / 2 - t / 2, 0.014, 0.006, 2), c, m);
    put(rbox(t, h, 0.028, -w / 2 - t / 2, 0, 0.014, 0.006, 2), c, m); put(rbox(t, h, 0.028, w / 2 + t / 2, 0, 0.014, 0.006, 2), c, m);
    put(box(w, h, 0.012, 0, 0, 0.006), PAPER, card);
  };
  // Flat shapes, each a little in front of the last.
  const flat = (put, z0) => {
    let z = z0;
    const next = () => (z += 0.0008);
    return {
      rect: (x0, y0, x1, y1, c) => put(new THREE.PlaneGeometry(x1 - x0, y1 - y0).translate((x0 + x1) / 2, (y0 + y1) / 2, next()), c, card),
      disc: (x, y, r, c, from = 0, len = 2 * Math.PI, ry = 1) => put(new THREE.CircleGeometry(r, 36, from, len).scale(1, ry, 1).translate(x, y, next()), c, card),
      hoop: (x, y, r0, r1, c, from = 0, len = 2 * Math.PI) => put(new THREE.RingGeometry(r0, r1, 36, 1, from, len).translate(x, y, next()), c, card),
      poly: (pts, c) => put(new THREE.ShapeGeometry(new THREE.Shape(pts.map((p) => new THREE.Vector2(...p)))).translate(0, 0, next()), c, card)
    };
  };
  const cup = (put, x, y, z) => {
    put(lathe([[0, 0], [0.05, 0], [0.075, 0.006], [0.078, 0.012], [0, 0.012]], x, y, z, 28), PORCELAIN, china);
    put(lathe([[0, 0], [0.024, 0], [0.036, 0.02], [0.038, 0.052], [0.034, 0.052], [0, 0.046]], x, y + 0.012, z, 24), PORCELAIN, china);
    put(cyl(0.033, 0.033, 0.003, x, y + 0.055, z, 20), lin(0x2a160c), china);
  };
  const plain = (g, c, m, uv) => B.add(g, c, m, uv);

  // --- the wall round the door, its tiles, the arch over it
  {
    const s = new THREE.Shape(), R0 = Math.hypot(XR + 0.3, vaultY(XR) - 0.02 - VYC), a0 = Math.atan2(vaultY(XR) - 0.02 - VYC, XR + 0.3);
    s.moveTo(XL - 0.3, -0.1); s.lineTo(DX0, -0.1); s.lineTo(DX0, DYS);
    s.absarc(DCX, DYS, DR, Math.PI, 0, true);
    s.lineTo(DX1, -0.1); s.lineTo(XR + 0.3, -0.1); s.lineTo(XR + 0.3, vaultY(XR) - 0.02);
    s.absarc(0, VYC, R0 + 0.04, a0, Math.PI - a0, false);
    s.lineTo(XL - 0.3, -0.1);
    B.add(new THREE.ExtrudeGeometry(s, { depth: DWT, bevelEnabled: false, curveSegments: 36 }).translate(0, 0, ZF), LIMEW, [LIME, 0.92, 0, 0], 'planar');
    M.ring(B, ZF - 0.16, 0.18);
    for (const [x0, x1] of [[XL, DX0 - 0.13], [DX1 + 0.13, XR]]) {
      B.add(boxMM(x0, 0, ZF - 0.012, x1, WAIN, ZF), AZ_W, [TILE, 0.16, 0, 0], 'planar');
      B.add(rbox(x1 - x0, 0.028, 0.03, (x0 + x1) / 2, WAIN + 0.01, ZF - 0.012, 0.012, 3), mul(AZ_B, 0.8), china);
    }
    // the stone round the opening, a keystone, the sill
    const st = new THREE.Shape(), W = 0.13;
    st.moveTo(DX0 - W, 0); st.lineTo(DX0, 0); st.lineTo(DX0, DYS); st.absarc(DCX, DYS, DR, Math.PI, 0, true); st.lineTo(DX1, 0); st.lineTo(DX1 + W, 0); st.lineTo(DX1 + W, DYS);
    st.absarc(DCX, DYS, DR + W, 0, Math.PI, false); st.lineTo(DX0 - W, 0);
    B.add(new THREE.ExtrudeGeometry(st, { depth: 0.045, bevelEnabled: true, bevelSize: 0.008, bevelThickness: 0.008, bevelSegments: 2, curveSegments: 32 }).translate(0, 0, ZF - 0.038), mul(STONE, 0.8), [PLAIN, 0.6, 0, 0]);
    B.add(rbox(0.13, 0.2, 0.09, DCX, DYS + DR + 0.07, ZF - 0.03, 0.012, 2), mul(STONE, 0.86), [PLAIN, 0.6, 0, 0]);
    B.add(rbox(DX1 - DX0 + 0.2, 0.05, DWT + 0.12, DCX, 0.01, ZF + DWT / 2 - 0.02, 0.012, 2), mul(STONE, 0.75), [PLAIN, 0.5, 0, 0]);
  }
  done();
  yield;

  // --- the door: a transom, a fanlight, one leaf shut, one open into the room
  {
    const Z = ZF + 0.10, P2 = mul(PAINT, 1.5), T = 0.022, panes = [];
    B.add(boxMM(DX0, DYS - 0.05, Z - 0.04, DX1, DYS + 0.02, Z + 0.04), P2, paint);
    const s = new THREE.Shape();
    s.absarc(DCX, DYS, DR, 0, Math.PI, false); s.absarc(DCX, DYS, DR - 0.05, Math.PI, 0, true);
    B.add(new THREE.ExtrudeGeometry(s, { depth: 0.08, bevelEnabled: false, curveSegments: 28 }).translate(0, 0, Z - 0.04), P2, paint);
    for (const a of [45, 90, 135]) B.add(box(0.026, DR - 0.05, 0.05, 0, (DR - 0.05) / 2, 0).rotateZ((a - 90) * D2R).translate(DCX, DYS, Z), P2, paint);
    B.add(cyl(0.09, 0.09, 0.05, 0, -0.025, 0, 20).rotateX(Math.PI / 2).translate(DCX, DYS + 0.02, Z), P2, paint);
    panes.push(new THREE.CircleGeometry(DR - 0.05, 28, 0, Math.PI).translate(DCX, DYS, Z));
    const w = DR - 0.006, h = DYS - 0.055;
    const leaf = (hinge, turn, side) => {
      const m = new THREE.Matrix4().makeRotationY(turn).setPosition(hinge, 0.035, Z);
      const put = (g, c, mat, uv) => B.add(g, c, mat, uv, m);
      const bar = (x0, y0, x1, y1, d, c = P2) => put(rbox(x1 - x0, y1 - y0, 2 * d, side * (x0 + x1) / 2, (y0 + y1) / 2, 0, 0.006, 2), c, paint);
      const y = h - 0.035;
      bar(0, 0, 0.09, y, T); bar(w - 0.09, 0, w, y, T);
      for (const [a, b] of [[0, 0.16], [PANEL - 0.11, PANEL - 0.03], [y - 0.09, y]]) bar(0.08, a, w - 0.08, b, T);
      bar(0.08, 1.32, w - 0.08, 1.35, 0.014);
      bar(0.08, 0.14, w - 0.08, PANEL - 0.1, 0.008); bar(0.13, 0.2, w - 0.13, PANEL - 0.16, 0.016, mul(P2, 1.15));
      put(box(w - 0.2, 0.1, 0.002, side * w / 2, 0.08, T + 0.001), BRASS, brass); put(box(w - 0.2, 0.1, 0.002, side * w / 2, 0.08, -T - 0.001), BRASS, brass);
      // a long brass pull on both faces
      for (const f of [-1, 1]) {
        put(new THREE.CylinderGeometry(0.011, 0.011, 0.42, 12).translate(side * (w - 0.045), 1.08, f * 0.065), BRASS, brass);
        for (const yy of [0.93, 1.23]) put(new THREE.CylinderGeometry(0.008, 0.008, 0.05, 10).rotateX(Math.PI / 2).translate(side * (w - 0.045), yy, f * 0.042), BRASS, brass);
      }
      panes.push(new THREE.PlaneGeometry(w - 0.16, y - PANEL - 0.04).translate(side * w / 2, (PANEL + y) / 2 - 0.05, 0).applyMatrix4(m));
      return put;
    };
    // the sign on the shut leaf: a cup, for whoever is outside, its card back to you
    const put = leaf(DX0 + 0.004, 0, 1);
    put(box(0.26, 0.17, 0.004, w / 2, 1.18, -0.02), PAPER, card); put(box(0.22, 0.13, 0.002, w / 2, 1.18, -0.0235), RED, card);
    put(new THREE.CircleGeometry(0.04, 24, Math.PI, Math.PI).rotateY(Math.PI).translate(w / 2, 1.195, -0.026), PAPER, card);
    put(tube([[w / 2 - 0.09, 1.262, -0.02], [w / 2, 1.33, -0.024], [w / 2 + 0.09, 1.262, -0.02]], 0.002, 8, 4), INK, card);
    leaf(DX1 - 0.03, 1.22, -1);
    done();
    for (const g of panes) { const m = new THREE.Mesh(g, M.glass); m.renderOrder = 20; group.add(m); }
  }
  yield;

  // --- the square outside
  {
    const Y = -0.02, FZ = ZF + 9.6, o = (p) => [SQUARE, 0.85, 0, p];
    B.add(new THREE.PlaneGeometry(44, FZ - ZF - DWT + 0.1, 8, 4).rotateX(-Math.PI / 2).translate(4, Y, (FZ + ZF + DWT) / 2), [0.5, 0.5, 0.5], o(0));
    B.add(new THREE.PlaneGeometry(44, 20).rotateY(Math.PI).translate(4, 9, FZ), [0.5, 0.5, 0.5], o(1));
    B.add(new THREE.PlaneGeometry(260, 120).rotateY(Math.PI).translate(0, 40, 90), [0, 0, 0], o(2));
    // an orange tree in its iron collar
    const [tx, tz] = [1.55, 6.4];
    B.add(lathe([[0.42, 0], [0.42, 0.05], [0.36, 0.05], [0.36, 0.02], [0, 0.02]], tx, Y, tz, 28), mul(STONE, 0.7), o(3));
    B.add(tube([[tx, Y, tz], [tx + 0.03, 0.8, tz], [tx - 0.02, 1.55, tz]], 0.055, 10, 10), lin(0x5b4636), o(3));
    for (const a of [0.3, 2.4, 4.4]) B.add(tube([[tx - 0.02, 1.4, tz], [tx + 0.25 * Math.cos(a), 1.75, tz + 0.25 * Math.sin(a)], [tx + 0.45 * Math.cos(a), 2.15, tz + 0.45 * Math.sin(a)]], 0.028, 6, 6), lin(0x5b4636), o(3));
    for (let i = 0; i < 420; i++) {
      if (i % 140 === 0) yield;
      const u = 2 * rng() - 1, a = rng() * 2 * Math.PI, r = 0.92 * Math.cbrt(0.35 + 0.65 * rng()), q = Math.sqrt(1 - u * u);
      const g = new THREE.CircleGeometry(0.10 + 0.05 * rng(), 5).scale(0.62, 1.1, 1).rotateX(rng.range(-1.2, 1.2)).rotateY(rng() * 6.3);
      const lit = 0.55 + 0.45 * (u * 0.5 + 0.5) + 0.3 * rng();
      B.add(g.translate(tx + r * q * Math.cos(a), 2.3 + r * u * 0.86, tz + r * q * Math.sin(a)), mul(mix(lin(0x35602a), lin(0x7c9a3c), rng() * 0.8), lit), o(3));
    }
    for (let i = 0; i < 26; i++) {
      const u = 1.5 * rng() - 0.95, a = rng() * 2 * Math.PI, q = Math.sqrt(Math.max(0, 1 - u * u));
      B.add(new THREE.SphereGeometry(0.048, 10, 8).translate(tx + 0.90 * q * Math.cos(a), 2.3 + 0.76 * u, tz + 0.90 * q * Math.sin(a)), lin(0xf08a1c), o(3));
    }
    // a lantern on its post, a bench
    const L = LANTERN;
    B.add(lathe([[0.13, 0], [0.13, 0.08], [0.07, 0.14], [0.05, 0.6], [0.035, 0.66], [0.03, L.y - 0.1], [0.06, L.y - 0.06], [0, L.y - 0.05]], L.x, Y, L.z, 14), IRON, o(3));
    B.add(lathe([[0, 0], [0.09, 0.02], [0.15, 0.3], [0, 0.3]], L.x, L.y - 0.06, L.z, 6), [1, 1, 1], o(4));
    B.add(lathe([[0.17, 0], [0.12, 0.08], [0.04, 0.16], [0, 0.2]], L.x, L.y + 0.24, L.z, 6), IRON, o(3));
    for (let i = 0; i < 4; i++) B.add(box(1.3, 0.03, 0.08, -0.35, 0.43, 6.2 + i * 0.095), lin(0x9a5a34), o(3));
    for (let i = 0; i < 3; i++) B.add(box(1.3, 0.08, 0.03, -0.35, 0.56 + i * 0.11, 6.56 + i * 0.03), lin(0x9a5a34), o(3));
    for (const x of [-0.9, 0.2]) B.add(boxMM(x - 0.03, Y, 6.2, x + 0.03, 0.42, 6.55), IRON, o(3));
  }
  done();
  yield;

  // --- the leather bench along the wall
  {
    const { x0, x1, d } = BENCH, cx = (x0 + x1) / 2, L = x1 - x0, hide = [PLAIN, 0.36, 0, 0];
    B.add(boxMM(x0, 0, ZF - d + 0.08, x1, 0.12, ZF), lin(0x1a1410), card);
    B.add(boxMM(x0, 0.10, ZF - d + 0.02, x1, 0.34, ZF), mul(OAK, 0.8), wood(0));
    for (let i = 0; i < 6; i++) B.add(rbox(L / 6 - 0.09, 0.15, 0.014, x0 + L * (i + 0.5) / 6, 0.22, ZF - d + 0.018, 0.005, 2), OAK, wood(0));
    // the seat in four cushions, piped; the back in upright rolls
    for (let i = 0; i < 4; i++) {
      const w = L / 4, x = x0 + w * (i + 0.5);
      B.add(rbox(w - 0.008, 0.14, d - 0.10, x, 0.41, ZF - d / 2 - 0.05, 0.05, 5), mul(OXBLOOD, 0.95 + 0.1 * rng()), hide);
      B.add(tube([[x - w / 2 + 0.03, 0.462, ZF - d + 0.018], [x + w / 2 - 0.03, 0.462, ZF - d + 0.018]], 0.007, 2, 6), mul(OXBLOOD, 1.35), hide);
    }
    const n = 24;
    for (let i = 0; i < n; i++) B.add(rbox(L / n - 0.002, 0.46, 0.13, x0 + L * (i + 0.5) / n, 0.70, ZF - 0.085, 0.052, 4), mul(OXBLOOD, 0.92 + 0.14 * rng()), hide);
    B.add(rbox(L, 0.035, 0.16, cx, 0.945, ZF - 0.08, 0.01, 2), OAK, wood(0));
    B.add(rbox(0.045, 0.94, d - 0.04, x1 + 0.022, 0.47, ZF - d / 2 + 0.02, 0.012, 2), OAK, wood(1));
    B.add(tube([[x0, 0.972, ZF - 0.15], [x1 + 0.04, 0.972, ZF - 0.15]], 0.009, 2, 8), BRASS, brass);
  }
  done();
  yield;

  // A bentwood chair, facing `turn` (0: +z).
  function chair(x, z, turn, seat = mul(OXBLOOD, 0.9)) {
    const m = new THREE.Matrix4().makeRotationY(turn).setPosition(x, 0, z), BW = lin(0x2a1a12), w = [PLAIN, 0.35, 0, 0];
    const put = (g, c, mat) => B.add(g, c, mat, null, m);
    put(lathe([[0, 0], [0.185, 0], [0.198, 0.012], [0.19, 0.03], [0, 0.036]], 0, 0.435, 0, 32), BW, w);
    put(lathe([[0.165, 0], [0.15, 0.018], [0, 0.026]], 0, 0.462, 0, 32), seat, [PLAIN, 0.4, 0, 0]);
    for (const s of [-1, 1]) {
      put(tube([[s * 0.15, 0.44, 0.11], [s * 0.17, 0.2, 0.145], [s * 0.185, 0, 0.17]], 0.013, 8), BW, w);
    }
    put(tube([[-0.19, 0, -0.21], [-0.165, 0.44, -0.13], [-0.19, 0.72, -0.19], [-0.12, 0.88, -0.225], [0, 0.915, -0.235], [0.12, 0.88, -0.225], [0.19, 0.72, -0.19], [0.165, 0.44, -0.13], [0.19, 0, -0.21]], 0.0135, 56), BW, w);
    put(tube([[-0.10, 0.45, -0.15], [-0.115, 0.68, -0.185], [-0.06, 0.785, -0.205], [0, 0.805, -0.21], [0.06, 0.785, -0.205], [0.115, 0.68, -0.185], [0.10, 0.45, -0.15]], 0.010, 36), BW, w);
    put(new THREE.TorusGeometry(0.145, 0.008, 6, 32).rotateX(Math.PI / 2).translate(0, 0.21, 0), BW, w);
  }
  // --- two marble tables before it, chairs
  for (const [i, [x, z]] of ROUND.entries()) {
    B.add(lathe([[0, 0], [0.29, 0], [0.30, 0.006], [0.30, 0.020], [0.292, 0.026], [0, 0.026]], x, 0.72, z, 44), [0.80, 0.78, 0.74], [MARBLE, 0.16, 0, 0]);
    B.add(new THREE.TorusGeometry(0.301, 0.008, 8, 44).rotateX(Math.PI / 2).translate(x, 0.731, z), BRASS, brass);
    B.add(lathe([[0.14, 0], [0.13, 0.02], [0.05, 0.05], [0.028, 0.10], [0.024, 0.34], [0.034, 0.36], [0.034, 0.40], [0.024, 0.42], [0.024, 0.66], [0.09, 0.72]], x, 0.02, z, 20), IRON, iron);
    for (let j = 0; j < 3; j++) { const a = j * 2.094 + 0.5; B.add(tube([[x, 0.09, z], [x + 0.13 * Math.cos(a), 0.05, z + 0.13 * Math.sin(a)], [x + 0.22 * Math.cos(a), 0.012, z + 0.22 * Math.sin(a)]], 0.014, 6), IRON, iron); }
    chair(x + 0.06, z - 0.52, i ? 0.25 : -0.12);
    cup(plain, x + (i ? 0.12 : -0.13), 0.746, z - 0.10);
  }
  {
    // on one a grey portable of the time, on the other a flower and the paper
    const [x, z] = ROUND[0], m = new THREE.Matrix4().makeRotationY(-0.2).setPosition(x + 0.05, 0.746, z + 0.02), G = lin(0x6d6a64), put = (g, c, mat, uv) => B.add(g, c, mat, uv, m);
    put(rbox(0.29, 0.035, 0.22, 0, 0.018, 0, 0.008, 2), G, card);
    for (let r = 0; r < 4; r++) put(box(0.25, 0.006, 0.02, 0, 0.037, 0.05 - r * 0.025), mul(G, 0.5), card);
    const lid = new THREE.Matrix4().multiplyMatrices(m, new THREE.Matrix4().makeRotationX(-0.25).setPosition(0, 0.035, -0.105));
    B.add(rbox(0.29, 0.21, 0.02, 0, 0.105, 0, 0.008, 2), G, card, null, lid);
    B.add(new THREE.PlaneGeometry(0.22, 0.155).translate(0, 0.108, 0.0108), [0.35, 0.75, 1.0], [LIT, 0.2, 0, 4], null, lid);
    const [u, v] = ROUND[1];
    B.add(lathe([[0, 0], [0.028, 0], [0.034, 0.05], [0.014, 0.10], [0.017, 0.12], [0, 0.11]], u - 0.08, 0.746, v + 0.10, 20), TEAL, china);
    for (const [a, h] of [[0.4, 0.26], [2.6, 0.22], [4.6, 0.29]]) {
      const px = u - 0.08 + 0.05 * Math.cos(a), pz = v + 0.10 + 0.05 * Math.sin(a);
      B.add(tube([[u - 0.08, 0.84, v + 0.10], [px, 0.746 + h, pz]], 0.002, 3, 4), GREEN, card);
      for (let j = 0; j < 7; j++) B.add(new THREE.SphereGeometry(0.014, 7, 5).scale(1, 0.4, 0.6).rotateY(j * 0.898).translate(px + 0.014 * Math.cos(j * 0.898), 0.748 + h, pz - 0.014 * Math.sin(j * 0.898)), RED, card);
    }
    const nm = new THREE.Matrix4().makeRotationY(0.5).setPosition(u - 0.05, 0.747, v - 0.13);
    B.add(rbox(0.22, 0.010, 0.13, 0, 0.005, 0, 0.004, 2), PAPER, card, null, nm);
  }
  done();
  yield;

  // --- on the wall: three posters, the globes between them, a slate by the door
  {
    const pic = (x) => { const put = on(BACK, x, 1.63, ZF); framed(put, 0.60, 0.82); return flat(put, 0.0122); };
    let p = pic(-0.22);
    // a cup against the sun
    p.rect(-0.27, -0.38, 0.27, 0.38, OCHRE); p.disc(0, 0.10, 0.19, lin(0xf3cf7a)); p.rect(-0.27, -0.38, 0.27, -0.24, RED);
    p.disc(0, -0.235, 0.19, PAPER, 0, 2 * Math.PI, 0.16); p.disc(0, -0.02, 0.14, PAPER, Math.PI, Math.PI, 1.35); p.hoop(0.145, -0.085, 0.032, 0.052, PAPER); p.disc(0, -0.02, 0.14, INK, 0, 2 * Math.PI, 0.12);
    for (const s of [-0.05, 0.04]) for (let i = 0; i < 4; i++) p.hoop(s, 0.06 + i * 0.05, 0.021, 0.031, PAPER, i % 2 ? Math.PI / 2 : -Math.PI / 2, Math.PI);
    p.rect(-0.17, -0.335, 0.17, -0.295, PAPER);
    // a tram coming up the hill
    p = pic(-1.22);
    p.rect(-0.27, -0.38, 0.27, 0.38, lin(0x7fb0b4)); p.disc(0.15, 0.25, 0.075, lin(0xf6e6b4));
    p.poly([[-0.27, -0.10], [-0.27, 0.20], [-0.13, 0.24], [-0.13, -0.1]], lin(0xd98f6a)); p.poly([[-0.13, -0.1], [-0.13, 0.12], [0.02, 0.12], [0.02, -0.1]], PAPER); p.poly([[0.16, -0.1], [0.16, 0.10], [0.27, 0.06], [0.27, -0.1]], lin(0xc0634a));
    p.poly([[-0.27, -0.38], [-0.27, -0.10], [0.27, -0.10], [0.27, -0.38]], NAVY); p.poly([[-0.16, -0.38], [-0.02, -0.1], [0.0, -0.1], [-0.11, -0.38]], PAPER); p.poly([[0.12, -0.38], [0.05, -0.1], [0.07, -0.1], [0.17, -0.38]], PAPER);
    p.rect(-0.14, -0.25, 0.16, 0.12, OCHRE); p.rect(-0.12, 0.12, 0.14, 0.145, INK); p.rect(-0.12, -0.03, -0.035, 0.09, INK); p.rect(-0.025, -0.03, 0.045, 0.09, INK); p.rect(0.055, -0.03, 0.14, 0.09, INK);
    p.rect(-0.14, -0.075, 0.16, -0.055, PAPER); p.disc(0.01, -0.13, 0.034, PAPER); p.rect(-0.14, -0.28, 0.16, -0.25, INK);
    // three sardines
    p = pic(-2.2);
    p.rect(-0.27, -0.38, 0.27, 0.38, TEAL); p.disc(0, 0.02, 0.23, PAPER, 0, 2 * Math.PI, 1.25);
    for (const [y, c] of [[0.13, NAVY], [0.01, RED], [-0.11, NAVY]]) {
      p.disc(-0.01, y, 0.15, c, 0, 2 * Math.PI, 0.26); p.poly([[0.12, y], [0.19, y + 0.045], [0.175, y], [0.19, y - 0.045]], c);
      p.disc(-0.115, y + 0.007, 0.011, PAPER); for (let i = 0; i < 4; i++) p.hoop(-0.055 + i * 0.045, y, 0.017, 0.022, PAPER, -Math.PI / 2, Math.PI);
    }
    p.rect(-0.12, 0.32, 0.12, 0.345, PAPER);
    for (const g of GLOBE) {
      const put = on(BACK, g.x, g.y, ZF);
      put(cyl(0.05, 0.045, 0.018, 0, 0, 0, 24).rotateX(Math.PI / 2).translate(0, -0.10, 0), BRASS, brass);
      put(tube([[0, -0.10, 0.01], [0, -0.13, 0.10], [0, -0.115, 0.165], [0, -0.075, 0.17]], 0.009, 14), BRASS, brass);
      put(cyl(0.034, 0.045, 0.03, 0, -0.085, 0.17, 20), BRASS, brass);
      put(new THREE.SphereGeometry(0.078, 26, 18).translate(0, 0.01, 0.17), [1, 1, 1], [LIT, 0.3, 0, 1]);
    }
    // the slate: what there is today, in chalk nobody can read
    const put = on(BACK, 0.50, 1.55, ZF);
    framed(put, 0.24, 0.52, OAK, wood(1), 0.02);
    p = flat(put, 0.0122);
    p.rect(-0.12, -0.26, 0.12, 0.26, lin(0x20262a));
    p.rect(-0.07, 0.195, 0.07, 0.215, OCHRE);
    for (let i = 0; i < 8; i++) { const y = 0.145 - i * 0.045; p.rect(-0.095, y, -0.095 + 0.07 + 0.05 * rng(), y + 0.010, mul(PAPER, 0.7)); p.rect(0.06, y, 0.092, y + 0.010, mul(PAPER, 0.7)); }
    p.disc(0, -0.225, 0.022, lin(0xd98f6a), Math.PI, Math.PI);
  }
  done();
  yield;

  // --- the left wall: an arcade machine, the neon @ over the table's end, a map
  {
    const { x, z, w } = CAB, side = new THREE.Shape(), D = lin(0x1d2a4a), put = (g, c, mat, uv) => B.add(g, c, mat, uv);
    // its side, out from the wall (x) and up (y)
    for (const [i, q] of [[0, 0], [0.66, 0], [0.68, 0.10], [0.68, 0.80], [0.74, 0.90], [0.72, 0.97], [0.50, 1.04], [0.40, 1.44], [0.60, 1.50], [0.60, 1.72], [0.52, 1.76], [0, 1.76]].entries()) side[i ? 'lineTo' : 'moveTo'](...q);
    for (const s of [-1, 1]) put(new THREE.ExtrudeGeometry(side, { depth: 0.024, bevelEnabled: false }).translate(x, 0, z + s * w / 2 - 0.012), D, [PLAIN, 0.35, 0, 0]);
    // stripes on its sides
    for (const s of [-1, 1]) for (const [y0, c] of [[0.30, RED], [0.37, OCHRE], [0.44, TEAL]]) {
      const st = new THREE.Shape([[0.02, y0], [0.66, y0 + 0.24], [0.66, y0 + 0.29], [0.02, y0 + 0.05]].map((q) => new THREE.Vector2(...q)));
      put(new THREE.ShapeGeometry(st).translate(x, 0, z + s * (w / 2 + 0.0135)), c, [PLAIN, 0.4, 0, 0]);
    }
    put(boxMM(x, 0.02, z - w / 2, x + 0.64, 0.80, z + w / 2), INK, card);
    put(boxMM(x, 0.8, z - w / 2, x + 0.36, 1.75, z + w / 2), INK, card);
    // the coin door
    put(rbox(0.012, 0.28, 0.22, x + 0.643, 0.40, z, 0.004, 2), lin(0x3a3c40), iron);
    for (const s of [-1, 1]) put(box(0.006, 0.05, 0.03, x + 0.652, 0.46, z + s * 0.05), [1, 0.35, 0.2], [LIT, 0.3, 0, 3]);
    // the shelf with its stick and buttons
    const sh = new THREE.Matrix4().makeRotationZ(-0.28).setPosition(x + 0.60, 0.985, z);
    B.add(box(0.26, 0.02, w - 0.03, 0, 0, 0), lin(0x23262c), [PLAIN, 0.4, 0, 0], null, sh);
    for (const s of [-1, 1]) {
      B.add(cyl(0.006, 0.006, 0.06, 0.02, 0.01, s * 0.15 + 0.05, 8), lin(0x909090), iron, null, sh);
      B.add(new THREE.SphereGeometry(0.019, 14, 10).translate(0.02, 0.08, s * 0.15 + 0.05), RED, china, null, sh);
      for (let i = 0; i < 3; i++) B.add(cyl(0.013, 0.013, 0.012, 0.01 + (i % 2) * 0.03, 0.01, s * 0.15 - 0.02 - i * 0.036, 14), i === 1 ? OCHRE : RED, china, null, sh);
    }
    // the screen, leaning back; the lit sign over it
    const sm = new THREE.Matrix4().makeRotationY(LEFT).setPosition(x + 0.445, 1.235, z).multiply(new THREE.Matrix4().makeRotationX(-0.245));
    B.add(box(w - 0.05, 0.42, 0.02, 0, 0, -0.012), lin(0x0a0a0c), [PLAIN, 0.25, 0, 0], null, sm);
    B.add(new THREE.PlaneGeometry(0.44, 0.35).translate(0, 0, 0.001), [0.01, 0.01, 0.01], [ARCADE, 0.08, 0, 0], (a, b) => [a / 0.44 + 0.5, b / 0.35 + 0.5], sm);
    put(boxMM(x + 0.36, 1.46, z - w / 2, x + 0.585, 1.74, z + w / 2), INK, card);
    const sg = on(LEFT, x + 0.588, 1.61, z);
    sg(new THREE.PlaneGeometry(w - 0.05, 0.2), [0.9, 0.16, 0.10], [LIT, 0.3, 0, 3]);
    for (let i = 0; i < 9; i++) sg(new THREE.CircleGeometry(0.075, 3, 0.52 + (i % 2) * Math.PI).scale(0.6, 0.8, 1).translate(-0.24 + i * 0.06, 0, 0.002), i % 2 ? [1.0, 0.75, 0.25] : [0.25, 0.8, 0.9], [LIT, 0.3, 0, 3]);
    // the @: its ring open at the lower right, a small a in it
    const pts = [], C = on(LEFT, XL + 0.045, AT.y, AT.z), r = AT.r, neon = [LIT, 0.3, 0, 0];
    for (let i = 0; i <= 14; i++) { const a = i / 14 * 2 * Math.PI; pts.push([0.42 * r * Math.cos(a), 0.42 * r * Math.sin(a), 0]); }
    C(tube(pts.slice(0, -1), 0.0085, 40, 8, true), [1, 1, 1], neon);
    const tail = [[0.44 * r, 0.42 * r, 0], [0.44 * r, 0, 0], [0.46 * r, -0.26 * r, 0], [0.62 * r, -0.42 * r, 0], [0.82 * r, -0.30 * r, 0]];
    for (let i = 0; i <= 18; i++) { const a = (-4 + i * 17.1) * D2R; tail.push([r * Math.cos(a), r * Math.sin(a), 0]); }
    C(tube(tail, 0.0085, 90, 8), [1, 1, 1], neon);
    for (const a of [80, 200, 285]) C(cyl(0.004, 0.004, 0.045, 0, -0.045, 0, 6).rotateX(Math.PI / 2).translate(r * Math.cos(a * D2R), r * Math.sin(a * D2R), 0), IRON, card);
    // an old map of the river and its hills
    const mp = on(LEFT, XL, 1.62, -1.72);
    framed(mp, 0.86, 0.60, BRASS, brass, 0.018);
    const p = flat(mp, 0.0122);
    p.rect(-0.40, -0.27, 0.40, 0.27, lin(0xe2d2a8));
    p.poly([[-0.40, -0.27], [-0.40, -0.12], [-0.22, -0.15], [-0.05, -0.08], [0.08, -0.10], [0.2, 0.0], [0.4, 0.05], [0.40, -0.27]], lin(0x7fa3a4));
    for (let i = 0; i < 46; i++) { const a = -0.37 + 0.72 * rng(), b = 0.02 + a * 0.12 + 0.2 * rng(), s = 0.012 + 0.018 * rng(); p.rect(a, b, a + s * 1.3, b + s, mix(lin(0xb5744a), lin(0x8a9a68), rng())); }
    p.poly([[-0.4, 0.06], [-0.1, 0.03], [0.15, 0.1], [0.4, 0.13], [0.4, 0.138], [0.15, 0.108], [-0.1, 0.038], [-0.4, 0.068]], RED);
    p.hoop(0.29, -0.17, 0.045, 0.05, INK); p.poly([[0.29, -0.115], [0.30, -0.17], [0.29, -0.225], [0.28, -0.17]], INK);
  }
  done();
  yield;

  // --- the right wall: a low bookcase, the notice board, a clock
  {
    const { z0, z1, d, h } = CASE, W = z1 - z0, put = on(RIGHT, XR, 0, (z0 + z1) / 2), T = 0.026;
    put(boxMM(-W / 2, 0, 0, W / 2, h, 0.014), mul(OAK, 0.6), wood(0));
    for (const x of [-W / 2 + T / 2, 0, W / 2 - T / 2]) put(boxMM(x - T / 2, 0, 0, x + T / 2, h, d), OAK, wood(1));
    for (const y of [0.05, 0.36, 0.66]) put(boxMM(-W / 2, y, 0, W / 2, y + 0.022, d - 0.004), OAK, wood(0));
    put(rbox(W + 0.05, 0.032, d + 0.02, 0, h + 0.008, d / 2 + 0.005, 0.008, 2), mul(OAK, 1.1), wood(0));
    put(boxMM(-W / 2, 0, 0.02, W / 2, 0.05, d - 0.02), INK, card);
    const TONES = [RED, OCHRE, TEAL, NAVY, PAPER, OXBLOOD, GREEN, lin(0xc7b79a), lin(0x6b4a6a), INK];
    for (const y of [0.072, 0.382, 0.682]) for (const s of [-1, 1]) {
      let x = s < 0 ? -W / 2 + 0.035 : 0.022;
      const end = x + W / 2 - 0.07 - (rng() < 0.6 ? 0.14 * rng() : 0);
      while (x < end) {
        const t = 0.012 + 0.024 * rng(), hh = 0.17 + 0.075 * rng(), dd = 0.16 + 0.05 * rng();
        put(box(t - 0.0015, hh, dd, x + t / 2, y + hh / 2, dd / 2 + 0.05), mul(TONES[Math.floor(rng() * TONES.length)], 0.75 + 0.4 * rng()), card);
        if (rng() < 0.45) put(box(t - 0.001, 0.012, 0.002, x + t / 2, y + hh * 0.8, dd + 0.051), BRASS, card);
        x += t;
      }
    }
    // on it: a wireless, a trailing plant, two boxes of disks
    const y = h + 0.024;
    put(rbox(0.36, 0.2, 0.13, 0.30, y + 0.1, 0.15, 0.03, 4), OAK, wood(0)); put(rbox(0.2, 0.15, 0.01, 0.245, y + 0.1, 0.216, 0.004, 2), lin(0xb59a6a), [PLAIN, 0.95, 0, 0]);
    for (let i = 0; i < 7; i++) put(box(0.19, 0.003, 0.004, 0.245, y + 0.04 + i * 0.02, 0.222), mul(OAK, 0.5), card);
    put(cyl(0.032, 0.032, 0.012, 0, 0, 0, 24).rotateX(Math.PI / 2).translate(0.41, y + 0.125, 0.214), [1.0, 0.8, 0.5], [LIT, 0.3, 0, 3]);
    for (const x of [0.385, 0.435]) put(cyl(0.012, 0.012, 0.016, 0, 0, 0, 14).rotateX(Math.PI / 2).translate(x, y + 0.05, 0.214), BRASS, brass);
    for (const [i, c] of [NAVY, lin(0xb9b1a0)].entries()) {
      put(boxMM(-0.13 + i * 0.12, y, 0.09, -0.03 + i * 0.12, y + 0.055, 0.22), mul(BEIGE, 1.3), card);
      for (let j = 0; j < 6; j++) put(box(0.088, 0.09, 0.004, -0.08 + i * 0.12, y + 0.05, 0.105 + j * 0.019), j % 3 ? c : INK, card);
    }
    put(lathe([[0, 0], [0.055, 0], [0.075, 0.11], [0.082, 0.11], [0.082, 0.13], [0.07, 0.13], [0.066, 0.11], [0, 0.11]], -0.40, y, 0.15, 28), TERRA, card);
    for (let i = 0; i < 15; i++) {
      const a = 0.1 + i * 0.42, o = 0.10 + 0.05 * rng(), fall = i % 3 === 0 ? 0.34 + 0.2 * rng() : -0.12 * rng(), side = Math.sin(a) > -0.1;
      const f = (t) => [-0.40 + o * Math.cos(a) * Math.min(1.25, t * 1.7), y + 0.12 + 0.14 * Math.sin(Math.min(1, t * 1.6) * Math.PI / 2) - (side ? Math.max(0, fall) : 0) * Math.pow(t, 2.2), 0.15 + o * Math.sin(a) * Math.min(1.45, t * 2.0) * (side ? 1.25 : 0.6)];
      put(tube([f(0), f(0.35), f(0.7), f(1)], 0.0025, 10, 4), mul(GREEN, 0.8), card);
      for (let j = 2; j <= 9; j++) {
        const q = f(j / 9), s = 0.026 + 0.008 * rng();
        put(new THREE.CircleGeometry(1, 8).scale(s, s * 1.4, 1).rotateX(-0.7 + 0.6 * rng()).rotateZ(j % 2 ? 0.8 : -0.8).rotateY(Math.PI / 2 - a).translate(q[0] + (j % 2 ? 0.014 : -0.014), q[1], q[2] + 0.004), mix(lin(0x3f6d38), lin(0x86a35c), rng()), [PLAIN, 0.5, 0, 0]);
      }
    }
    // the notice board, its papers a little askew
    const cork = on(RIGHT, XR, 1.62, 0.50);
    framed(cork, 0.92, 0.58, OAK, wood(0), 0.028);
    cork(box(0.92, 0.58, 0.004, 0, 0, 0.0135), lin(0xa87445), [PLAIN, 0.98, 0, 0]);
    for (const [a, b, w, hh, c, t] of [[-0.34, 0.10, 0.17, 0.24, PAPER, 0.05], [-0.13, 0.14, 0.15, 0.20, OCHRE, -0.06], [0.09, 0.09, 0.19, 0.27, lin(0x9fc0c4), 0.03], [0.32, 0.13, 0.16, 0.22, PAPER, -0.04], [-0.31, -0.17, 0.20, 0.14, lin(0xd98f6a), -0.03], [-0.06, -0.17, 0.14, 0.15, PAPER, 0.08], [0.13, -0.19, 0.11, 0.11, OCHRE, 0.0], [0.32, -0.14, 0.18, 0.21, lin(0xc7d0b0), 0.05]]) {
      const m = (g, z) => g.rotateZ(t).translate(a, b, z);
      cork(m(new THREE.PlaneGeometry(w, hh), 0.0165 + 0.001 * rng()), c, card);
      cork(m(new THREE.PlaneGeometry(w * 0.7, hh * 0.32).translate(0, hh * 0.2, 0), 0.0182), mul(TONES[Math.floor(rng() * 4)], 1), card);
      for (let i = 0; i < 4; i++) cork(m(new THREE.PlaneGeometry(w * (0.4 + 0.35 * rng()), 0.005).translate(-w * 0.06, -hh * (0.08 + i * 0.09), 0), 0.0182), mul(INK, 2.5), card);
      cork(new THREE.SphereGeometry(0.008, 8, 6).translate(a, b + hh / 2 - 0.018, 0.022), RED, china);
    }
    // the clock
    const ck = on(RIGHT, XR, 1.98, -0.62);
    ck(lathe([[0, 0], [0.17, 0], [0.185, 0.02], [0.18, 0.045], [0.16, 0.05], [0.155, 0.03], [0, 0.03]], 0, 0, 0, 44).rotateX(Math.PI / 2), BRASS, brass);
    ck(new THREE.CircleGeometry(0.157, 40).translate(0, 0, 0.032), PAPER, card);
    for (let i = 0; i < 12; i++) ck(new THREE.PlaneGeometry(i % 3 ? 0.006 : 0.012, 0.024).translate(0, 0.132, 0.033).rotateZ(i * Math.PI / 6), INK, card);
    for (const [a, l, w] of [[-255, 0.082, 0.011], [-180, 0.122, 0.007]]) ck(new THREE.PlaneGeometry(w, l).translate(0, l / 2 - 0.012, 0.035).rotateZ(a * D2R), INK, card);
    ck(new THREE.CircleGeometry(0.011, 14).translate(0, 0, 0.0365), BRASS, brass);
    // a poster by the terminals: the disk that held it all
    const fl = on(RIGHT, XR, 1.62, -1.66);
    framed(fl, 0.56, 0.76);
    const p = flat(fl, 0.0122);
    p.rect(-0.25, -0.35, 0.25, 0.35, RED); p.poly([[-0.17, -0.20], [-0.17, 0.18], [0.13, 0.18], [0.17, 0.14], [0.17, -0.20]], INK);
    p.rect(-0.09, 0.05, 0.10, 0.18, lin(0xb8bcc0)); p.rect(0.03, 0.07, 0.07, 0.165, INK); p.rect(-0.13, -0.19, 0.13, 0.01, PAPER);
    for (let i = 0; i < 4; i++) p.rect(-0.11, -0.03 - i * 0.04, 0.11, -0.027 - i * 0.04, NAVY);
    p.rect(-0.17, -0.29, 0.17, -0.265, PAPER); p.rect(-0.11, -0.32, 0.11, -0.305, PAPER);
  }
  done();
  yield;

  // --- under the vault: bulbs along both arches, paper flags from side to side
  {
    const garland = (z, rr) => {
      const N = 6, a0 = Math.asin(2.62 / rr), wire = [], hook = (i) => { const a = -a0 + 2 * a0 * i / N; return new THREE.Vector3(rr * Math.sin(a), VYC + rr * Math.cos(a), z); };
      for (let i = 0; i < N; i++) {
        const a = hook(i), b = hook(i + 1), at = (t) => { const p = a.clone().lerp(b, t); p.y -= 0.64 * t * (1 - t); return p; };
        for (let j = 0; j < 12; j++) wire.push(at(j / 12).toArray());
        for (const t of [1 / 3, 2 / 3]) {
          const p = at(t);
          B.add(box(0.006, 0.05, 0.006, p.x, p.y - 0.02, z), INK, card);
          B.add(new THREE.SphereGeometry(0.024, 12, 8).translate(p.x, p.y - 0.06, z), [1, 1, 1], [GLOW, 0, 0, FEST]);
        }
      }
      wire.push(hook(N).toArray());
      B.add(tube(wire, 0.004, 120, 4), INK, card);
    };
    garland(-1.0, RIB_R - 0.03);
    garland(ZF - 0.2, RIB_R - 0.04);
    const FLAGS = [RED, OCHRE, TEAL, PAPER, NAVY, lin(0xd98f6a)];
    let n = 0;
    for (const [za, zb] of [[-0.55, 0.35], [0.65, 0.05], [1.0, 1.65]]) {
      const pts = [], at = (t) => { const x = -2.7 + 5.4 * t; return [x, vaultY(x) - 0.05 - 0.16 * Math.abs(Math.sin(t * 3 * Math.PI)), za + (zb - za) * t]; };
      for (let i = 0; i <= 48; i++) pts.push(at(i / 48));
      B.add(tube(pts, 0.0025, 96, 4), INK, card);
      for (let i = 1; i < 34; i++) {
        const [x, y, z] = at(i / 34), g = new THREE.ShapeGeometry(new THREE.Shape([[-0.055, 0], [0.055, 0], [0.055, -0.13], [0, -0.095], [-0.055, -0.13]].map((q) => new THREE.Vector2(...q))));
        B.add(g.rotateX(rng.range(-0.25, 0.25)).rotateY(-Math.atan2(zb - za, 5.4) + rng.range(-0.2, 0.2)).translate(x, y - 0.004, z), mul(FLAGS[n++ % FLAGS.length], 1.1), card);
      }
    }
  }
  done();
  yield;

  // --- over the table and beside it: the pendants, chairs
  for (const p of HANG) M.pendant(B, p);
  chair(-1.42, -0.02, Math.PI + 0.15); chair(1.36, 0.0, Math.PI - 0.22); chair(2.05, -0.05, Math.PI + 0.1);
  done();

  // --- the table: the front's own, on legs, with somebody's afternoon on it (all of it
  // nearer than the front's camera sees)
  M.tableTop(B);
  {
    const Y = M.pal.TAB.y, W = mul(WALNUT, 1.1), leg = [WOOD, 0.6, 0, 1];
    for (const z of [-1.08, -0.50]) B.add(boxMM(-2.5, 0.63, z - 0.013, 2.5, Y - 0.044, z + 0.013), W, [WOOD, 0.6, 0, 0]);
    for (const x of [-2.45, -0.82, 0.82, 2.45]) {
      B.add(boxMM(x - 0.013, 0.63, -1.08, x + 0.013, Y - 0.044, -0.5), W, leg);
      for (const z of [-1.07, -0.51]) B.add(lathe([[0.022, 0], [0.026, 0.02], [0.022, 0.05], [0.038, 0.44], [0.030, 0.47], [0.041, 0.50], [0.041, 0.715]], x, 0, z, 16), W, leg);
    }
    // custard tarts on a blue-rimmed plate
    const [px, pz] = [-0.46, -0.62];
    B.add(lathe([[0, 0.003], [0.055, 0], [0.085, 0.010], [0.105, 0.014], [0.105, 0.018], [0.083, 0.015], [0.055, 0.007], [0, 0.007]], px, Y, pz, 40), PORCELAIN, china);
    B.add(new THREE.TorusGeometry(0.099, 0.0022, 6, 48).rotateX(Math.PI / 2).translate(px, Y + 0.0165, pz), mul(AZ_B, 1.2), china);
    for (const [a, b] of [[-0.030, -0.012], [0.036, 0.018]]) {
      B.add(lathe([[0, 0], [0.024, 0], [0.036, 0.024], [0.033, 0.026], [0, 0.021]], px + a, Y + 0.007, pz + b, 22), (u, v) => (v > Y + 0.026 && Math.hypot(u - px - a) < 0.03 ? lin(0xe9b23a) : lin(0xb87a35)), [PLAIN, 0.45, 0, 0]);
      for (let i = 0; i < 4; i++) B.add(cyl(0.004 + 0.005 * rng(), 0.003, 0.0015, px + a + rng.range(-0.018, 0.018), Y + 0.030, pz + b + rng.range(-0.018, 0.018), 10), lin(0x5a2a12), card);
    }
    // a notebook and its pencil, the paper, three disks, sugar
    const lay = (x, z, turn) => { const m = new THREE.Matrix4().makeRotationY(turn).setPosition(x, Y, z); return (g, c, mat) => B.add(g, c, mat, null, m); };
    let put = lay(-0.86, -0.60, 0.22);
    put(rbox(0.15, 0.014, 0.21, 0, 0.007, 0, 0.004, 2), NAVY, card); put(box(0.146, 0.008, 0.206, 0.003, 0.007, 0), PAPER, card); put(box(0.012, 0.0145, 0.211, 0.05, 0.0073, 0), RED, card);
    put(new THREE.CylinderGeometry(0.0038, 0.0038, 0.17, 6).rotateX(Math.PI / 2).rotateY(0.5).translate(0.0, 0.018, 0), OCHRE, card);
    put = lay(0.74, -0.61, -0.16);
    put(rbox(0.30, 0.012, 0.20, 0, 0.006, 0, 0.004, 2), mul(PAPER, 0.92), card); put(box(0.27, 0.0006, 0.022, 0, 0.0125, -0.075), INK, card); put(box(0.12, 0.0006, 0.09, -0.075, 0.0125, 0.0), lin(0x8b8578), card);
    for (let i = 0; i < 9; i++) put(box(0.11, 0.0006, 0.003, 0.07, 0.0125, -0.045 + i * 0.013), lin(0x6b665c), card);
    for (let i = 0; i < 3; i++) {
      put = lay(0.20 + i * 0.012, -0.56 + i * 0.006, 0.3 - i * 0.35);
      const y = 0.0017 + i * 0.0036;
      put(box(0.09, 0.0033, 0.094, 0, y, 0), [NAVY, lin(0xb9b1a0), RED][i], card); put(box(0.045, 0.0038, 0.03, 0.004, y, -0.031), lin(0xb8bcc0), brass); put(box(0.07, 0.0037, 0.045, 0, y, 0.022), PAPER, card);
    }
    B.add(lathe([[0, 0], [0.034, 0], [0.036, 0.075], [0.030, 0.085], [0, 0.085]], 1.24, Y, -0.63, 24), [0.75, 0.72, 0.66], china);
    B.add(lathe([[0.031, 0], [0.026, 0.018], [0.007, 0.024], [0.006, 0.04], [0, 0.04]], 1.24, Y + 0.085, -0.63, 24), lin(0xb8bcc0), brass);
  }
  const table = done(M.top);
  table.renderOrder = 5;      // after everything it may let through
  return { group, table };
}
