// Single hairs over the locks of a natural head: thousands of them, each following
// one lock of hair.js on a path of its own. The locks stay underneath and fill what is
// between them, so a head has the body of the first and the fineness of the second.
//
// The graphics card draws one hair many times (instancing) and reads from a small
// picture of numbers where its lock goes: a hair costs eight numbers in memory and
// nothing on the processor. Hairs are drawn in no order, so any first part of them is
// the same hair, only thinner: a small picture draws fewer (`size`).
import * as THREE from '../assets/three/three.min.js';
import { clamp, mix, smooth, gradient } from './shape.js';
import { rng, lightIn } from './hair.js';
import { hairMaterial } from './gnm-shading.js';

const MOST = 9000, LEAST = 1200, CORNERS = 420000;   // hairs a head, and points of them all together
const HALF = 0.00025;                                 // metres: half as wide as one is drawn, some six real ones
const TEXELS = 4;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b, k) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// A curve through a lock's points, at t (0 to their number - 1), for any row of numbers.
function through(row, t) {
  const n = row.length, i = Math.min(n - 2, Math.floor(t)), f = t - i, a = row[Math.max(0, i - 1)], b = row[i], c = row[i + 1], d = row[Math.min(n - 1, i + 2)];
  return b.map((_, k) => 0.5 * (2 * b[k] + (c[k] - a[k]) * f + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * f * f + (3 * b[k] - a[k] - 3 * c[k] + d[k]) * f * f * f));
}

// The locks as a picture of numbers, a row each: per point its place and how much light
// gets there, its two sides (as long as the lock is wide and thick) with how far it swings
// and how much of the head's turn it takes, and its colour. → { texture, points }
function guides(locks, { skull, mid, loose }) {
  const most = locks.reduce((q, l) => Math.max(q, l.c.length), 0), P = Math.max(14, Math.min(52, Math.round(most * 1.3))), data = new Float32Array(P * TEXELS * locks.length * 4), lit = lightIn(locks, mid);
  locks.forEach((l, row) => {
    const n = l.c.length, wide = Math.max(...l.w), thick = Math.max(...l.h), path = Array.from({ length: P }, (_, i) => through(l.c, i / (P - 1) * (n - 1)));
    let N = null, run = 0;
    for (let i = 0; i < P; i++) {
      const c = path[i], T = unit(sub(path[Math.min(P - 1, i + 1)], path[Math.max(0, i - 1)])), t = i / (P - 1) * (n - 1), k = Math.min(n - 2, Math.floor(t)), f = t - k;
      if (i) run += len(sub(c, path[i - 1]));
      const D = skull(...c), g = l.flat && l.tie ? unit(sub(c, l.tie)) : D < 0.05 && c[1] > 0.2 ? gradient(skull, ...c) : unit([c[0], (c[1] - 0.25) * 0.2, c[2] + 0.012]);
      const want = add(g, T, -dot(g, T)), sure = len(want) > 0.15;
      if (!N) N = sure ? unit(want) : unit(cross(T, [1, 0.1, 0]));
      else { const kept = unit(add(N, T, -dot(N, T))); N = sure ? unit([0, 1, 2].map((q) => mix(kept[q], unit(want)[q], 0.45))) : kept; }
      const B = cross(T, N);
      // As in hairGeometry() (hair.js), or a hair would leave its lock.
      const free = l.tie ? Math.max(0.02, len(sub(c, l.tie))) : Math.max(0, D - 0.008) * 1.6 + Math.max(0, run - 0.05) * 0.35;
      const swing = Math.min(1, l.sway * free / 0.13), follow = l.tie ? 1 - 0.4 * smooth(0.22, 0.08, c[1]) : 1 - 0.55 * smooth(0.235, 0.09, c[1]);
      // A lock ends in a point; its hairs only lean together.
      const w = mix(mix(l.w[k], l.w[k + 1], f), wide, loose), h = mix(mix(l.h[k], l.h[k + 1], f), thick, loose), tint = l.tint ? [0, 1, 2].map((q) => mix(l.tint[k][q], l.tint[k + 1][q], f)) : [1, 1, 1];
      const light = lit(c) * mix(0.62, 1, smooth(0, 0.028, run));
      data.set([...c, light, ...B.map((v) => v * w), swing, ...N.map((v) => v * h), follow, ...tint, l.tone], (row * P + i) * TEXELS * 4);
    }
  });
  const texture = new THREE.DataTexture(data, P * TEXELS, locks.length, THREE.RGBAFormat, THREE.FloatType);
  texture.needsUpdate = true;
  return { texture, points: P };
}

const PARS = /* glsl */`
attribute vec4 aHair, aOwn;
uniform sampler2D vxGuides; uniform mat4 vxTurn; uniform vec3 vxSwing, vxA, vxB; uniform float vxTime, vxPoints, vxPx, vxMix;
varying vec4 vVxHue; varying vec3 vVxT; varying float vVxRand;
vec4 vxGuide(float t, int k) {
  float i = min(floor(t), vxPoints - 2.0);
  ivec2 at = ivec2(int(i) * ${TEXELS} + k, int(aHair.x));
  return mix(texelFetch(vxGuides, at, 0), texelFetch(vxGuides, at + ivec2(${TEXELS}, 0), 0), t - i);
}
`;
// position: which side of the hair (-1, 1), how far along it (0-1).
// aHair: its lock, where in the lock (across, out), a number of its own (0-1).
// aOwn: how much of the lock's length it has, how far it strays (metres at its end),
//   which way, how thick (1 = as most).
const NORMAL = /* glsl */`
  float vxS = position.y * aOwn.x, vxAt = vxS * (vxPoints - 1.0);
  vec4 vxG0 = vxGuide(vxAt, 0), vxG1 = vxGuide(vxAt, 1), vxG2 = vxGuide(vxAt, 2), vxG3 = vxGuide(vxAt, 3);
  vec3 vxB1 = normalize(vxG1.xyz), vxN1 = normalize(vxG2.xyz), vxT1 = cross(vxN1, vxB1);
  mat3 vxHeadTurn = mat3(vxTurn);
  // Shaded by its place in the lock, a little.
  objectNormal = normalize(vxN1 + vxB1 * 0.30 * clamp(aHair.y, -1.0, 1.0));
  objectNormal = mix(objectNormal, vxHeadTurn * objectNormal, vxG2.w);
`;
const POINT = /* glsl */`
  float vxStray = aOwn.y * position.y * sqrt(position.y);
  transformed = vxG0.xyz + vxG1.xyz * aHair.y + vxG2.xyz * aHair.z
    + vxB1 * (vxStray * cos(aOwn.z) + 0.0005 * sin(vxS * 19.0 + aHair.w * 40.0) * smoothstep(0.0, 0.2, vxS))
    + vxN1 * (vxStray * (0.55 + sin(aOwn.z)) * 0.6);
  transformed += vxSwing * vxG1.w * (0.8 + 0.4 * aHair.w) + vec3(sin(vxTime * 1.3 + aHair.w * 9.0 + transformed.y * 22.0), 0.0, cos(vxTime * 1.05 + aHair.w * 7.0 + transformed.y * 18.0)) * 0.0016 * vxG1.w;
  transformed = mix(transformed, (vxTurn * vec4(transformed, 1.0)).xyz, vxG2.w);
  vec3 vxAlong = mix(vxT1, vxHeadTurn * vxT1, vxG2.w);
  vVxRand = aHair.w;
  float vxTip = smoothstep(1.0 - vxMix * 1.15, 1.25 - vxMix * 0.9, vxS + (aHair.w - 0.5) * 0.22) * step(0.01, vxMix);
  vVxHue.rgb = mix(vxA, vxB, vxTip) * vxG3.rgb * vxG3.w;
  // As the locks (STRAND_DETAIL in gnm-shading.js).
  vVxHue.rgb *= pow(vec3(vxG0.w), 1.0 - 0.55 * sqrt(min(vVxHue.rgb, 1.0)));
`;
// Turned to the camera, and never thinner than a pixel: fainter instead.
const PROJECT = /* glsl */`
#include <project_vertex>
  vVxT = normalize(normalMatrix * vxAlong);
  float vxHalf = ${HALF} * length(modelMatrix[0].xyz) * aOwn.w * max(0.05, 1.0 - pow(position.y, 6.0)), vxLeast = 0.62 * vxPx * -mvPosition.z;
  // It comes out of the skin little by little, or a hairline is a row of teeth.
  vVxHue.a = min(1.0, vxHalf / vxLeast) * mix(0.15, 1.0, smoothstep(0.0, 0.10, vxS));
  mvPosition.xyz += normalize(cross(vVxT, mvPosition.xyz)) * position.x * max(vxHalf, vxLeast);
  gl_Position = projectionMatrix * mvPosition;
  // In front of the locks they belong to.
  vec4 vxNear = projectionMatrix * vec4(mvPosition.xy, mvPosition.z + 0.003, 1.0);
  gl_Position.z = vxNear.z / vxNear.w * gl_Position.w;
`;
const DETAIL = /* glsl */`
  {
    // Its own shade: no two hairs of a head are the same.
    float own = fract(vVxRand * 57.31);
    diffuseColor.rgb = vVxHue.rgb * mix(0.72, 1.30, own);
    diffuseColor.a = vVxHue.a;
    vxTangent = normalize(vVxT);
    vxShift = 0.20 * (vVxRand - 0.5);
    vxGloss = vxShine * mix(0.55, 1.75, fract(vVxRand * 113.7));
  }`;

// locks: growHair()'s, for a natural head
// o: { skull, mid, uniforms: the rig's (gnm-wear.js), a, b, mix, gloss: as
//   strandMaterial()'s, tight: 0-1, how much a lock's hairs keep together, fuzz: 0-1,
//   how far they stray, seed }
// → { mesh, count, size(the picture's height, the camera's field of view: how much of it
//     a pixel is), dispose() }
export function singleHairs(locks, o) {
  const rand = rng((o.seed || 1) * 104729 + 7), r2 = () => rand() * 2 - 1, tight = o.tight || 0, fuzz = o.fuzz || 0;
  const { texture, points } = guides(locks, { skull: o.skull, mid: o.mid, loose: 0.55 * (1 - tight) });
  const long = locks.map((l) => l.c.reduce((q, p, i) => q + (i ? len(sub(p, l.c[i - 1])) : 0), 0)), wide = locks.map((l) => Math.max(...l.w));
  // As many as cover the hair some three times over, or as a computer can take.
  const share = locks.map((l, i) => long[i] ** 0.4 * wide[i] * (l.edge < 0.9 ? 1.7 : 1) * l.dense), all = share.reduce((a, b) => a + b, 0);
  const area = long.reduce((q, l, i) => q + l * 2 * wide[i], 0), mean = long.reduce((a, b) => a + b, 0) / locks.length;
  const total = Math.round(Math.max(LEAST, Math.min(MOST, CORNERS / (2 * points), 3 * area / (mean * 2 * HALF))));
  const hairs = [];
  let owed = 0;
  locks.forEach((l, i) => {
    const blunt = clamp(l.w[l.w.length - 1] / (wide[i] || 1) * 5);
    for (owed += share[i] / all * total; owed >= 1; owed--) {
      const short = l.edge < 0.9 && rand() < 0.45, astray = rand() < 0.05, L = long[i];
      hairs.push([i, (r2() + r2() * 0.6) * mix(1, 0.62, tight), mix(-0.2, 1.15, rand()), rand(),
        short ? mix(0.12, 0.5, rand()) : 1 - mix(0.42, 0.05, blunt) * rand() ** 2, Math.min(0.016, L * (astray ? 0.16 : 0.028 + 0.22 * fuzz)) * mix(1, 0.35, tight) * rand(), rand() * 6.283, (short || astray ? 0.62 : 1) * mix(0.7, 1.3, rand())]);
    }
  });
  for (let i = hairs.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)), t = hairs[i]; hairs[i] = hairs[j]; hairs[j] = t; }
  const geo = new THREE.InstancedBufferGeometry(), line = new Float32Array(points * 6), index = [], own = (from) => new THREE.InstancedBufferAttribute(Float32Array.from({ length: hairs.length * 4 }, (_, k) => hairs[k >> 2][from + (k & 3)]), 4);
  for (let i = 0; i < points; i++) {
    line.set([-1, i / (points - 1), 0, 1, i / (points - 1), 0], i * 6);
    if (i) index.push(2 * i - 2, 2 * i - 1, 2 * i, 2 * i, 2 * i - 1, 2 * i + 1);
  }
  geo.setAttribute('position', new THREE.BufferAttribute(line, 3));
  geo.setAttribute('aHair', own(0)); geo.setAttribute('aOwn', own(4));
  geo.setIndex(index);
  geo.instanceCount = hairs.length;
  const px = { value: 0.0008 }, material = hairMaterial('single', { ...o.uniforms, vxGuides: { value: texture }, vxPoints: { value: points }, vxPx: px, vxA: { value: o.a }, vxB: { value: o.b }, vxMix: { value: o.mix }, vxShine: { value: o.gloss } }, {
    pars: 'varying vec4 vVxHue; varying vec3 vVxT; varying float vVxRand; uniform float vxShine;\n', detail: DETAIL, curve: o.curve,
    vertex: [['#include <common>', '#include <common>\n' + PARS], ['#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n' + NORMAL], ['#include <begin_vertex>', '#include <begin_vertex>\n' + POINT], ['#include <project_vertex>', PROJECT]],
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  return {
    mesh, count: hairs.length,
    size(tall, fov) {
      px.value = 2 * Math.tan(fov * Math.PI / 360) / tall;
      geo.instanceCount = Math.round(hairs.length * clamp(0.15 + 0.85 * tall / 720));
    },
    dispose() { geo.dispose(); material.dispose(); texture.dispose(); },
  };
}
