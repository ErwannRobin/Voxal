// Brows and upper lashes as single hairs, in place of the model's brows (two solid
// bars). Each hair is a ribbon turned to the camera by the vertex shader. One that is
// thinner than a pixel is drawn a pixel wide and that much fainter, so that brows look
// as dense in a small tile as from close up, and do not sparkle (the idea is from
// "Nobody", https://github.com/EddizEge/nobody, which does it for every hair).
//
// A root lies on a triangle of the skin (a brow) or on the rim of the lid (a lash) and
// moves with it; the CPU works out those few points a frame.
import * as THREE from '../assets/three/three.min.js';
import { curved } from './gnm-shading.js';
import { mix, smooth } from './shape.js';
import { rng } from './hair.js';

const BROW_HAIRS = 380, LASHES = 62, POINTS = 5;       // a side

const VERTEX = /* glsl */`
  vec4 mvPosition = modelViewMatrix * vec4( transformed, 1.0 );
  {
    vec3 side = normalize(cross(normalMatrix * aAlong, normalize(mvPosition.xyz)) + 1e-9);
    float w = abs(aHalf) * length(modelMatrix[0].xyz), px = -mvPosition.z / (projectionMatrix[1][1] * vxTall);
    float W = max(w, 1.1 * px);
    vVxCover = w / W;
    mvPosition.xyz += side * sign(aHalf) * W;
  }
  gl_Position = projectionMatrix * mvPosition;`;

function material(tall) {
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.vxTall = tall;
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute vec3 aAlong; attribute float aHalf; uniform float vxTall; varying float vVxCover;').replace('#include <project_vertex>', VERTEX);
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vVxCover;')
      // Lit as the skin it lies on, from whichever side the ribbon is seen.
      .replace('#include <normal_fragment_begin>', 'float faceDirection = 1.0; vec3 normal = normalize( vNormal ); vec3 nonPerturbedNormal = normal;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.a *= vVxCover;');
    sh.fragmentShader = curved(sh.fragmentShader);
  };
  mat.customProgramCacheKey = () => 'vx-brow-lash';
  return mat;
}

// The outline of one brow, seen from the front: its lowest and highest point by
// millimetres from the middle of the face.
function outline(m, base, BROW, s) {
  const at = new Map();
  let from = 1, to = 0;
  for (let i = 0; i < m.vertices; i++) {
    const x = base[3 * i] * s, y = base[3 * i + 1];
    if (m.a.cls[i] !== BROW || x <= 0) continue;
    from = Math.min(from, x); to = Math.max(to, x);
    const k = Math.round(x * 400), c = at.get(k) || [1, 0];
    at.set(k, [Math.min(c[0], y), Math.max(c[1], y)]);
  }
  const keys = [...at.keys()].sort((a, b) => a - b);
  return { from, to, span(x) {
    const k = x * 400, j = Math.max(1, keys.findIndex((q) => q >= k)), A = keys[j - 1], B = keys[j], t = Math.min(1, Math.max(0, (k - A) / (B - A || 1)));
    return [0, 1].map((e) => mix(at.get(A)[e], at.get(B)[e], t));
  } };
}

// The front of the skin at a place: its triangle and where in it, or null.
function skinAt(tris, base, x, y) {
  let best = null, z = -1;
  for (const t of tris) {
    const [A, B, C] = t, ax = base[3 * A], ay = base[3 * A + 1], bx = base[3 * B] - ax, by = base[3 * B + 1] - ay, cx = base[3 * C] - ax, cy = base[3 * C + 1] - ay, det = bx * cy - by * cx;
    if (Math.abs(det) < 1e-14) continue;
    const u = ((x - ax) * cy - (y - ay) * cx) / det, v = (bx * (y - ay) - by * (x - ax)) / det;
    if (u < 0 || v < 0 || u + v > 1) continue;
    const d = base[3 * A + 2] * (1 - u - v) + base[3 * B + 2] * u + base[3 * C + 2] * v;
    if (d > z) { z = d; best = { ids: t, w: [1 - u - v, u, v] }; }
  }
  return best;
}

const unit = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };

// m, base, joints: the head at rest, normals: its skin's; ids: { SKIN, BROW, LASH }
// o: { brow, lash: colours, long: 0-1, how long the lashes, film: an animated film's, shadows }
// → { mesh, shade(i): 0-1, how much brow lies over the skin's vertex i,
//     move(pos, nor, M: the head's turn, a 3x3 in a matrix4's elements, tall: the picture's height), dispose() }
export function browsAndLashes(m, base, normals, joints, { SKIN, BROW, LASH }, o) {
  const rand = rng(4211), hairs = [], [s0, k0] = m.groups.skin, ix = m.a.index, thick = o.film ? 1.5 : 1, lines = [1, -1].map((s) => outline(m, base, BROW, s));
  const near = [];
  for (let i = s0; i < s0 + k0; i += 3) {
    const t = [ix[i], ix[i + 1], ix[i + 2]];
    if (t.every((v) => m.a.cls[v] === SKIN && base[3 * v + 2] > 0.05 && base[3 * v + 1] > joints[2][1] + 0.002 && base[3 * v + 1] < joints[2][1] + 0.065)) near.push(t);
  }
  lines.forEach((line, side) => {
    const s = side ? -1 : 1, wide = line.to - line.from;
    for (let i = 0; i < BROW_HAIRS; i++) {
      // Thin at the inner end and at the tail, dense between.
      let k = rand();
      if (k < 0.12 && rand() > 0.35 + k * 5) k = 0.12 + 0.8 * rand();
      // The tail closes to a point.
      const v = mix(rand(), 0.45, 0.75 * smooth(0.72, 1, k)), x = line.from + wide * (0.005 + 0.985 * k), [lo, hi] = line.span(x), y = mix(lo - 0.0004, hi - 0.0006, v) + 0.0012 * (rand() - 0.5), on = skinAt(near, base, s * x, y);
      if (!on) continue;
      // Up at the inner end, outward along the arch, a little down at the tail; the
      // upper row leans down and the lower one up, so they meet in a ridge.
      const lean = mix(1.35, 0.30, smooth(0, 0.30, k)) - 0.55 * smooth(0.55, 1, k) + (0.5 - v) * 0.75 * smooth(0.04, 0.3, k) + 0.34 * (rand() - 0.5) * (1 - 0.6 * smooth(0.7, 1, k));
      const N = unit([0, 1, 2].map((c) => on.ids.reduce((q, id, j) => q + normals[3 * id + c] * on.w[j], 0)));
      let d = [s * Math.cos(lean), Math.sin(lean), 0];
      const into = d[0] * N[0] + d[1] * N[1];
      d = unit(d.map((q, c) => q - into * N[c]));
      const long = (0.0052 + 0.0042 * rand()) * mix(0.75, 1, smooth(0, 0.2, k)) * mix(1, 0.6, smooth(0.6, 1, k)), up = 0.10 + 0.12 * rand(), path = [];
      for (let p = 0; p < POINTS; p++) { const t = p / (POINTS - 1) * long; path.push(d.map((q, c) => q * t + N[c] * (0.0002 + up * t * (1 - 0.75 * t / long)) + (c === 1 ? -14 * t * t * Math.max(0, Math.cos(lean)) : 0))); }
      hairs.push({ ...on, path, half: 0.000075 * thick * (0.8 + 0.5 * rand()), colour: o.brow, tone: 0.62 + 0.5 * rand(), eye: -1 });
    }
  });
  // The rim of the upper lid, from its front: one point a millimetre.
  joints.slice(2, 4).forEach((E, side) => {
    const s = side ? -1 : 1, rim = new Map();
    for (let i = 0; i < m.vertices; i++) if (m.a.cls[i] === LASH && base[3 * i] * s > 0) { const k = Math.round(base[3 * i] * s * 700), b = rim.get(k); if (b === undefined || base[3 * i + 2] > base[3 * b + 2]) rim.set(k, i); }
    const row = [...rim.values()].sort((a, b) => s * (base[3 * a] - base[3 * b]));
    for (let i = 0; i < LASHES; i++) {
      const at = (i + 0.7 * rand()) / LASHES * (row.length - 1.001), j = Math.floor(at), f = at - j, k = at / (row.length - 1), A = row[j], B = row[j + 1];
      const fan = mix(-0.35, 0.75, k) + 0.18 * (rand() - 0.5), long = (0.0050 + 0.0045 * o.long) * mix(0.55, 1, smooth(0, 0.55, k)) * (0.75 + 0.35 * rand()) * (o.film ? 1.05 : 1), d = unit([s * fan, -0.10, 1]), path = [];
      for (let p = 0; p < POINTS; p++) { const t = p / (POINTS - 1); path.push([d[0] * t * long, (d[1] * t + 0.62 * t * t) * long, (d[2] * t - 0.18 * t * t) * long]); }
      hairs.push({ ids: [A, B, B], w: [1 - f, f, 0], path, half: 0.00006 * thick * (0.9 + 0.4 * o.long), colour: o.lash, tone: 1, eye: side, from: Math.atan2(mix(base[3 * A + 1], base[3 * B + 1], f) - E[1], mix(base[3 * A + 2], base[3 * B + 2], f) - E[2]) });
    }
  });

  const n = hairs.length * POINTS * 2, pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), along = new Float32Array(n * 3), half = new Float32Array(n), colour = new Float32Array(n * 3), index = [];
  hairs.forEach((h, i) => {
    for (let p = 0; p < POINTS; p++) for (let e = 0; e < 2; e++) {
      const v = (i * POINTS + p) * 2 + e, t = p / (POINTS - 1);
      half[v] = (e ? -1 : 1) * h.half * Math.max(0.04, 1 - t ** 2.2);
      [h.colour.r, h.colour.g, h.colour.b].forEach((c, k) => { colour[3 * v + k] = c * h.tone; });
      if (p && e) index.push(v - 3, v - 2, v - 1, v - 1, v - 2, v);
    }
  });
  const geo = new THREE.BufferGeometry(), live = (a) => new THREE.BufferAttribute(a, 3).setUsage(THREE.DynamicDrawUsage), tall = { value: 480 };
  geo.setAttribute('position', live(pos)); geo.setAttribute('normal', live(nor)); geo.setAttribute('aAlong', live(along));
  geo.setAttribute('aHalf', new THREE.BufferAttribute(half, 1)); geo.setAttribute('color', new THREE.BufferAttribute(colour, 3));
  geo.setIndex(index);
  const mesh = new THREE.Mesh(geo, material(tall));
  mesh.frustumCulled = false;
  mesh.receiveShadow = !!o.shadows;

  const c = [0, 0, 0], N = [0, 0, 0], P = new Float32Array(POINTS * 3);
  return {
    mesh,
    shade(i) {
      const x = base[3 * i], y = base[3 * i + 1], line = lines[x > 0 ? 0 : 1], ax = Math.abs(x);
      if (base[3 * i + 2] < 0.05 || ax < line.from || ax > line.to) return 0;
      const [lo, hi] = line.span(ax);
      return smooth(lo - 0.002, lo + 0.002, y) * (1 - smooth(hi - 0.002, hi + 0.002, y)) * smooth(0, 0.012, ax - line.from) * smooth(0, 0.012, line.to - ax);
    },
    move(at, normal, M, height) {
      tall.value = height;
      const J = joints[1];
      const eyes = [2, 3].map((k) => { const d = joints[k].map((v, i) => v - J[i]); return [0, 1, 2].map((i) => J[i] + M[i] * d[0] + M[4 + i] * d[1] + M[8 + i] * d[2]); });
      hairs.forEach((h, i) => {
        for (let k = 0; k < 3; k++) { c[k] = N[k] = 0; for (let j = 0; j < 3; j++) { c[k] += at[3 * h.ids[j] + k] * h.w[j]; N[k] += normal[3 * h.ids[j] + k] * h.w[j]; } }
        // A lid turns about the eyeball, and its lashes with it.
        let cos = 1, sin = 0;
        if (h.eye >= 0) {
          const E = eyes[h.eye], dx = c[0] - E[0], dy = c[1] - E[1], dz = c[2] - E[2], y = M[4] * dx + M[5] * dy + M[6] * dz, z = M[8] * dx + M[9] * dy + M[10] * dz, a = Math.atan2(y, z) - h.from;
          cos = Math.cos(a); sin = Math.sin(a);
        }
        for (let p = 0; p < POINTS; p++) {
          const q = h.path[p], x = q[0], y = q[1] * cos + q[2] * sin, z = q[2] * cos - q[1] * sin;
          for (let k = 0; k < 3; k++) P[3 * p + k] = c[k] + M[k] * x + M[4 + k] * y + M[8 + k] * z;
        }
        for (let p = 0; p < POINTS; p++) {
          const A = 3 * Math.max(0, p - 1), B = 3 * Math.min(POINTS - 1, p + 1), o1 = (i * POINTS + p) * 6;
          for (let k = 0; k < 3; k++) { pos[o1 + k] = pos[o1 + 3 + k] = P[3 * p + k]; nor[o1 + k] = nor[o1 + 3 + k] = N[k]; along[o1 + k] = along[o1 + 3 + k] = P[B + k] - P[A + k]; }
        }
      });
      for (const k of ['position', 'normal', 'aAlong']) geo.attributes[k].needsUpdate = true;
    },
    dispose() { geo.dispose(); mesh.material.dispose(); },
  };
}
