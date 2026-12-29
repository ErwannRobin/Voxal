// The skin, hair, eyes and shadows of the natural 3D head (see
// docs/avatar-camera.md, "Shading").
//
// Everything is computed in the fragment shader from the head AT REST: no
// texture, no download, and the detail stays put on the skin when the face
// moves. Each layer of detail fades out as it gets smaller than a pixel, so a
// small tile does not shimmer.
//
// It edits Three's own physical shader by text. A Three version whose text no
// longer matches gets the plain material, never a broken one.
import * as THREE from '../assets/three/three.min.js';

const NOISE = /* glsl */`
varying vec3 vVxRest;
float vxHash(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}
float vxNoise(vec3 p) {
  // Turned off the axes, or its cells show as little squares.
  p = mat3(0.36, 0.48, -0.8, -0.8, 0.6, 0.0, 0.48, 0.64, 0.6) * p;
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(vxHash(i), vxHash(i + vec3(1, 0, 0)), f.x), mix(vxHash(i + vec3(0, 1, 0)), vxHash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(vxHash(i + vec3(0, 0, 1)), vxHash(i + vec3(1, 0, 1)), f.x), mix(vxHash(i + vec3(0, 1, 1)), vxHash(i + vec3(1, 1, 1)), f.x), f.y),
    f.z) * 2.0 - 1.0;
}
// 1 while a pattern of this many cells a pixel can still be drawn, 0 once it cannot.
float vxSeen(float cells) { return 1.0 - smoothstep(0.35, 0.9, cells); }
vec3 vxBump(vec3 n, vec3 pos, float h) {
  vec3 sx = dFdx(pos), sy = dFdy(pos);
  vec3 r1 = cross(sy, n), r2 = cross(n, sx);
  float det = dot(sx, r1);
  vec3 g = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
  return normalize(abs(det) * n - g);
}
`;

// The key light's shadow, in place of Three's (whose five samples and dither show
// as grain on skin): ten steady samples. The edge is warm, like the rest of
// the skin's shading, and a surface that already faces away is left to the
// soft light of its own material instead of being cut off by its own shadow.
const SHADOW = /* glsl */`
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
uniform vec4 vxShade;
vec3 vxShadow(sampler2DShadow map, vec2 size, float bias, vec4 at, float facing) {
  float k = 0.9 * smoothstep(-0.05, 0.3, facing), s = 0.0, near = 0.0;
  if (k <= 0.0) return vec3(1.0);
  for (int i = 0; i < 10; i++) {
    float r = sqrt((float(i) + 0.5) / 10.0) * vxShade.w, a = float(i) * 2.399963;
    s += texture(map, vec3(at.xy + vec2(cos(a), sin(a)) * r / size, at.z + bias));
    if (i == 4) near = s;
  }
  #ifdef VX_SKIN
    // Red goes furthest under the skin: its edge is the widest.
    return pow(mix(vec3(1.0), mix(vec3(s * 0.1), vec3(near * 0.2), vec3(0.0, 0.25, 0.35)), k), vxShade.rgb);
  #else
    s = mix(1.0, s / 10.0, k);
    return pow(vec3(s), vxShade.rgb);
  #endif
}
#endif
`;
const SHADOW_CALL = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
const MY_SHADOW_CALL = 'if ( receiveShadow ) directLight.color *= vxShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowBias, vDirectionalShadowCoord[ i ], dot( nonPerturbedNormal, directLight.direction ) );';

// Light that enters skin comes out a little further on, red furthest: worked out
// beforehand for every angle of the light and every roundness of the surface
// (scatterPicture()), on the smooth normal for red and the detailed one for the rest.
const SKIN_LIGHT = /* glsl */`
  float vxBend = mix(0.30, 0.98, vVxBend), vxSoftL = dot(vxSmoothN, directLight.direction);
  vec3 vxD = vec3(texture2D(vxScatter, vec2(vxSoftL * 0.5 + 0.5, vxBend)).r, texture2D(vxScatter, vec2(dotNLraw * 0.5 + 0.5, vxBend)).gb);
  // Squared: it is stored as roots. The rest is the depth a studio light gives a face.
  vxD *= vxD * mix(vec3(1.0), vxD, 0.55) * vec3(1.12, 1.05, 1.02);
  // An ear lit from behind glows.
  vxD += vec3(0.28, 0.06, 0.03) * vxThin * saturate(-vxSoftL);
  reflectedLight.directDiffuse += vxD * directLight.color * BRDF_Lambert(material.diffuseContribution) * (1.0 - F);`;
// Skin shines twice: a wide lobe, and under it the narrow one of its oil.
// Without shadows, that is on a slow computer (`light` in stage.js), one lobe does.
const SKIN_SHINE = /* glsl */`
#ifdef USE_SHADOWMAP
  vec3 vxH = normalize(directLight.direction + geometryViewDir);
  float vxVH = max(dot(geometryViewDir, vxH), 0.3);
  specularBRDF = specularBRDF * 0.88 + vxOil * F_Schlick(material.specularColorBlended, material.specularF90, vxVH) * D_GGX(0.13, saturate(dot(geometryNormal, vxH))) * 0.25 / (vxVH * vxVH);
#endif
  reflectedLight.directSpecular += irradiance * specularBRDF * material.multiScatteringCompensation;`;

// Pre-integrated skin (Penner 2011) with the skin profile of d'Eon and Luebke (GPU
// Gems 3): how bright a ball of skin is, by the light's angle (across) and by how round
// it is (up, 1/radius to ROUNDEST). Square roots, so that eight bits do.
const ROUNDEST = 160;      // 1/m: a radius of 6 mm
const DEEPER = 1.5;        // than real skin: a small picture shows it only then
const PROFILE = [[0.0064, 0.233, 0.455, 0.649], [0.0484, 0.100, 0.336, 0.344], [0.187, 0.118, 0.198, 0], [0.567, 0.113, 0.007, 0.007], [1.99, 0.358, 0.004, 0], [7.41, 0.078, 0, 0]];
let scatter = null;
function scatterPicture() {
  const W = 128, H = 16;
  if (!scatter) {
    scatter = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      const radius = 1000 / (ROUNDEST * Math.max(0.03, (y + 0.5) / H)), reach = Math.min(Math.PI, 8 * DEEPER / radius), N = 160, w = [];
      for (let i = 0; i <= N; i++) {
        const a = (i / N * 2 - 1) * reach, d = 2 * radius * Math.sin(Math.abs(a) / 2) / DEEPER;
        w.push([a, ...[1, 2, 3].map((c) => PROFILE.reduce((t, g) => t + g[c] * Math.exp(-d * d / (2 * g[0])) / g[0], 0))]);
      }
      for (let x = 0; x < W; x++) {
        const at = Math.acos((x + 0.5) / W * 2 - 1);
        for (let c = 0; c < 3; c++) { let s = 0, t = 0; for (const q of w) { s += Math.max(0, Math.cos(at + q[0])) * q[c + 1]; t += q[c + 1]; } scatter[(y * W + x) * 4 + c] = 255 * Math.sqrt(s / t); }
        scatter[(y * W + x) * 4 + 3] = 255;
      }
    }
  }
  const t = new THREE.DataTexture(scatter, W, H);
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

// How far in from the edge of a patch each of its points is, 0 at the edge and 1 from
// `deep` metres on. index: its triangles, [first, count].
export function inward(rest, index, [first, count], deep) {
  const n = rest.length / 3, seen = new Map(), out = new Float32Array(n), rim = new Set(), all = new Set();
  for (let i = first; i < first + count; i += 3) for (let j = 0; j < 3; j++) { const a = index[i + j], b = index[i + (j + 1) % 3], k = Math.min(a, b) * n + Math.max(a, b); seen.set(k, (seen.get(k) || 0) + 1); all.add(a); }
  for (const [k, times] of seen) if (times === 1) { rim.add(Math.floor(k / n)); rim.add(k % n); }
  for (const a of all) { let d = deep; for (const b of rim) d = Math.min(d, Math.hypot(rest[3 * a] - rest[3 * b], rest[3 * a + 1] - rest[3 * b + 1], rest[3 * a + 2] - rest[3 * b + 2])); out[a] = d / deep; }
  return out;
}

// How round the skin is at each point of the head at rest, 0 to 1 of ROUNDEST: by how
// much the normals of two neighbours differ. index: its triangles, [first, count].
export function roundness(rest, restN, index, [first, count]) {
  const n = rest.length / 3, sum = new Float32Array(n), much = new Float32Array(n), N = new Float32Array(restN);
  for (let i = 0; i < n; i++) { const l = Math.hypot(N[3 * i], N[3 * i + 1], N[3 * i + 2]) || 1; for (let x = 0; x < 3; x++) N[3 * i + x] /= l; }
  const edges = (f) => { for (let i = first; i < first + count; i += 3) for (let j = 0; j < 3; j++) f(index[i + j], index[i + (j + 1) % 3]); };
  edges((a, b) => {
    let up = 0, d = 0;
    for (let x = 0; x < 3; x++) { const e = rest[3 * b + x] - rest[3 * a + x]; up += e * (N[3 * b + x] - N[3 * a + x]); d += e * e; }
    if (d > 1e-12) for (const v of [a, b]) { sum[v] += Math.abs(up) / Math.sqrt(d); much[v] += Math.sqrt(d); }
  });
  let out = sum.map((s, i) => (much[i] ? Math.min(1, s / much[i] / ROUNDEST) : 0));
  // Eased: the triangles of the mesh are not to be seen in it.
  for (let k = 0; k < 12; k++) {
    sum.fill(0); much.fill(0);
    edges((a, b) => { sum[a] += out[b]; sum[b] += out[a]; much[a]++; much[b]++; });
    out = out.map((v, i) => (much[i] ? 0.4 * v + 0.6 * sum[i] / much[i] : v));
  }
  return out;
}

// The scalp: the hair's colour under the hair, short hairs where that is all.
// p: the point at rest, px: its size on a pixel. Leaves how much is hair in bristle.
const SCALP = /* glsl */`
    float grain = vxNoise(p * 1500.0) * vxSeen(px * 1500.0), tuft = vxNoise(p * 420.0) * vxSeen(px * 420.0);
    float cap = smoothstep(-4.0, 8.0, vVxCap + 1.0 * tuft + 1.6 * grain + 2.4 * vxNoise(p * 210.0) * vxSeen(px * 210.0)) * step(0.001, vxCap);
    float bristle = cap * clamp(vxCap * (0.92 + 0.35 * grain), 0.0, 1.0);
    diffuseColor.rgb = mix(diffuseColor.rgb, vxHairC * (0.85 + 0.35 * grain + 0.25 * tuft), bristle);
    roughnessFactor = mix(roughnessFactor, 0.85, cap);
`;

const SKIN_DETAIL = /* glsl */`
  vxSmoothN = normal;
  {
    vec3 p = vVxRest;
    float px = length(fwidth(p));
    float lip = vVxMask.x, nose = exp(-dot(p.xy - vec2(0.0, 0.272), p.xy - vec2(0.0, 0.272)) / 0.0009);
    float oily = max(nose, exp(-pow(p.x / 0.03, 2.0) - pow((p.y - 0.345) / 0.018, 2.0)));
    vxThin = smoothstep(0.066, 0.076, abs(p.x)) * smoothstep(0.24, 0.255, p.y) * (1.0 - smoothstep(0.325, 0.335, p.y));
    // The skin's own map, wrapped round the head: close, and again five times as large.
    // Its level by hand, or the place where it meets itself at the back is a line.
    vec2 at = vec2(atan(p.x, p.z) / 6.2831853 * 30.0, p.y / 0.023);
    float level = log2(px * 0.42 * 256.0 / 0.023);
    #ifdef USE_SHADOWMAP
      vec4 close = textureLod(vxSkinMap, at, level) * 2.0 - 1.0;
    #else
      vec4 close = vec4(0.0);
    #endif
    vec4 wide = textureLod(vxSkinMap, at * 0.2, level - 2.3) * 2.0 - 1.0;
    // Blood and pigment: slow patches of colour, finer freckling.
    float slow = wide.a, fine = 0.7 * close.b + 0.7 * wide.b;
    // An animated film's skin is smooth.
    slow *= 1.0 - 0.7 * vxFilm; fine *= 1.0 - vxFilm;
    diffuseColor.rgb *= 1.0 + vec3(0.035, 0.085, 0.09) * slow + vec3(0.05, 0.09, 0.09) * fine;
    // Freckles: round spots on the cheeks and the nose, one to a cell at most, each
    // of its own size and strength.
    if (vxFreckles.z > 0.0) {
      vec2 q = p.xy * 270.0, cell = floor(q);
      float spots = 0.0, at = exp(-pow((abs(p.x) - vxFreckles.x * 0.95) / 0.026, 2.0) - pow((p.y - vxFreckles.y + 0.026) / 0.015, 2.0));
      at = max(at, 0.8 * exp(-pow(p.x / 0.014, 2.0) - pow((p.y - vxFreckles.y + 0.020) / 0.012, 2.0)));
      for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
        vec2 c = cell + vec2(i, j);
        float a = vxHash(vec3(c, 3.0)), b = vxHash(vec3(c, 11.0)), w = vxHash(vec3(c, 23.0));
        float r = mix(0.16, 0.34, b * b), edge = max(px * 270.0, 0.10);
        spots = max(spots, (1.0 - smoothstep(r - edge, r + edge, length(q - c - 0.2 - 0.6 * vec2(a, b)))) * step(w, 0.75 * at) * mix(0.45, 1.0, a));
      }
      diffuseColor.rgb *= mix(vec3(1.0), vec3(0.70, 0.52, 0.42), spots * vxSeen(px * 270.0) * vxFreckles.z);
    }
    // Relief: pores, largest beside the nose, and the folds the face is making. The map
    // holds slopes, so its smaller copies are flat by themselves.
    vec2 slope = (close.rg * mix(0.50, 0.66, nose) + wide.rg * 0.12) * (1.0 - vxFilm) * (1.0 - lip);
    vec3 over = normalize(cross((viewMatrix * vec4(vxHead[1].xyz, 0.0)).xyz, normal)), along = cross(normal, over);
    if (vVxFold.w > 0.004) {
      vec4 fold = texture2D(vxFolds, vec2(abs(p.x) / 0.08, (p.y - 0.29) / 0.1)) * 2.0 - 1.0;
      float much = dot(vVxFold.xyz, vec3(1.0));
      fold.x *= sign(p.x);
      slope += fold.xy * much;
      // All its colours follow a fold, or it is a red line beside a green one.
      vxSmoothN = normalize(vxSmoothN - 0.75 * much * (fold.x * over + fold.y * along));
      diffuseColor.rgb *= 1.0 - vec3(0.13, 0.19, 0.20) * much * max(0.0, fold.z);
    }
    normal = normalize(normal - slope.x * over - slope.y * along);
    if (lip > 0.02) normal = vxBump(normal, -vViewPosition, 0.00009 * lip * vxNoise(vec3(p.x * 900.0, p.y * 130.0, 0.0)) * vxSeen(px * 900.0));
    roughnessFactor = clamp(roughnessFactor - 0.06 * oily - 0.10 * lip + 0.05 * slow + 0.04 * fine, 0.40, 1.0);
    vxOil = 0.03 + 0.13 * oily + 0.20 * lip;
    if (vxCap > 0.0 && vVxCap > -9.0) {
      ${SCALP}
      vxOil *= 1.0 - bristle;
    }
  }`;

// Where a face folds, by what it does: the forehead (x), between the brows (y), beside
// the eyes (z), and any of them (w). vxFold: how much of each, per side of the face.
const FOLD_PLACES = /* glsl */`
  {
    vec3 p = vxRest; float x = abs(p.x), front = smoothstep(0.04, 0.07, p.z);
    vec3 much = mix(vxFoldR, vxFoldL, smoothstep(-0.012, 0.012, p.x));
    vVxFold.x = much.x * smoothstep(0.333, 0.341, p.y) * (1.0 - smoothstep(0.366, 0.374, p.y)) * (1.0 - smoothstep(0.030, 0.052, x));
    vVxFold.y = much.y * (1.0 - smoothstep(0.012, 0.018, x)) * smoothstep(0.306, 0.312, p.y) * (1.0 - smoothstep(0.334, 0.342, p.y));
    vVxFold.z = much.z * smoothstep(0.044, 0.050, x) * (1.0 - smoothstep(0.064, 0.072, x)) * smoothstep(0.288, 0.292, p.y) * (1.0 - smoothstep(0.318, 0.324, p.y));
    vVxFold.xyz *= front * (1.0 - 0.7 * vxFilm);
    vVxFold.w = vVxFold.x + vVxFold.y + vVxFold.z;
  }
`;

// Pictures drawn here once, for all heads: the same numbers on every device.
const drawn = {};
function picture(name, W, H, repeat, draw) {
  const data = drawn[name] || (drawn[name] = draw(W, H)), t = new THREE.DataTexture(data, W, H);
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}
const chance = (h) => () => { h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; h ^= h >>> 12; return (h >>> 0) / 4294967296; };
// Heights (row by row, `size` metres wide) → their slopes in red and green, 0.5 = flat.
function slopes(data, height, W, H, size, wrap) {
  const at = (x, y) => height[(wrap ? (y + H) % H : Math.min(H - 1, Math.max(0, y))) * W + (wrap ? (x + W) % W : Math.min(W - 1, Math.max(0, x)))], byte = (v) => Math.round(255 * Math.min(1, Math.max(0, 0.5 + v / 2)));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = 4 * (y * W + x), k = W / size / 2;
    data[o] = byte((at(x + 1, y) - at(x - 1, y)) * k); data[o + 1] = byte((at(x, y + 1) - at(x, y - 1)) * k);
  }
  return data;
}

// Skin 23 mm across: pores in the corners of the little fields its lines draw. Red and
// green: slopes, blue: how light it is there, alpha: slow patches.
function skinPicture(W, H) {
  const N = 26, rand = chance(11), px = [], py = [], deep = [], tall = new Float32Array(W * H), data = new Uint8Array(W * H * 4);
  for (let i = 0; i < N * N; i++) { px.push(0.12 + 0.76 * rand()); py.push(0.12 + 0.76 * rand()); deep.push(rand()); }
  const layer = (n) => { const net = Array.from({ length: n * n }, rand), q = (t) => t * t * (3 - 2 * t); return (u, v) => { const x = u * n, y = v * n, i = Math.floor(x), j = Math.floor(y), a = q(x - i), b = q(y - j), g = (c, d) => net[(d % n) * n + c % n]; return (g(i, j) * (1 - a) + g(i + 1, j) * a) * (1 - b) + (g(i, j + 1) * (1 - a) + g(i + 1, j + 1) * a) * b; }; };
  const L = [layer(5), layer(11), layer(23)];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = x / W * N, v = y / H * N, i = Math.floor(u), j = Math.floor(v);
    let one = 9, two = 9, who = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) { const c = ((j + b + N) % N) * N + (i + a + N) % N, d = Math.hypot(i + a + px[c] - u, j + b + py[c] - v); if (d < one) { two = one; one = d; who = c; } else if (d < two) two = d; }
    const pit = Math.exp(-((one / (0.16 + 0.12 * deep[who])) ** 2)) * (0.35 + 0.65 * deep[who]), line = Math.exp(-(two - one) / 0.10), o = y * W + x;
    tall[o] = -0.00007 * pit - 0.00003 * line;
    const patch = L[0](x / W, y / H) * 0.5 + L[1](x / W, y / H) * 0.3 + L[2](x / W, y / H) * 0.2;
    data[4 * o + 2] = 255 * Math.min(1, Math.max(0, 0.58 + 0.35 * (patch - 0.5) - 0.30 * pit - 0.10 * line));
    data[4 * o + 3] = 255 * Math.min(1, Math.max(0, 0.5 + 1.5 * (patch - 0.5)));
  }
  return slopes(data, tall, W, H, 0.023, true);
}

// The folds of half a face, 80 x 100 mm from between the eyes: slopes, and in blue how
// deep. Each is a groove that swells and fades along its way.
function foldPicture(W, H) {
  const tall = new Float32Array(W * H), rand = chance(5), S = 0.08 / W;
  const groove = (points, wide, deep) => {
    // Only where it can reach: all of the picture for each took a quarter of a second.
    const [x0, x1, y0, y1] = [0, 1].flatMap((c) => { const v = points.map((p) => p[c]); return [Math.min(...v) - 4 * wide, Math.max(...v) + 4 * wide]; });
    for (let y = Math.max(0, Math.floor((y0 - 0.29) * H / 0.1)); y < H && 0.29 + y * 0.1 / H <= y1; y++) for (let x = Math.max(0, Math.floor(x0 / S)); x < W && x * S <= x1; x++) {
      const X = x * S, Y = 0.29 + y * 0.1 / H;
      let best = 1, along = 0;
      for (let i = 0; i + 1 < points.length; i++) {
        const [ax, ay] = points[i], [bx, by] = points[i + 1], k = Math.min(1, Math.max(0, ((X - ax) * (bx - ax) + (Y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2))), d = Math.hypot(X - ax - k * (bx - ax), Y - ay - k * (by - ay));
        if (d < best) { best = d; along = (i + k) / (points.length - 1); }
      }
      if (best > 4 * wide) continue;
      const t = best / wide, ends = Math.min(1, Math.max(0, (1 - along) * 3)) * deep;
      // Skin pushed out of the groove stands up beside it.
      tall[y * W + x] += ends * (0.45 * Math.exp(-(((t - 1.9) / 1.0) ** 2)) - Math.exp(-t * t));
    }
  };
  const line = (n, f) => Array.from({ length: n + 1 }, (_, i) => f(i / n));
  // Along the forehead, over the brows a little higher than in the middle.
  [0.3435, 0.3510, 0.3585, 0.3655].forEach((y, i) => { const a = rand() * 6, c = 0.6 + 0.4 * rand(); groove(line(16, (k) => [k * (0.050 - 0.005 * i), y + 0.0026 * Math.sin(k * 2.6) - 0.0010 * k * k + 0.0006 * Math.sin(k * 9 + a)]), 0.0011, 0.00040 * c); });
  groove(line(8, (k) => [0.0072 - 0.0012 * Math.sin(k * 3), 0.313 + 0.021 * k]), 0.0011, 0.00050);
  // From the outer corner of the eye.
  [[-0.62, 0.008, 0.6], [-0.20, 0.014, 1], [0.12, 0.010, 0.55], [0.50, 0.012, 0.8]].forEach(([a, l, d]) => groove(line(8, (k) => [0.0495 + l * k * Math.cos(a), 0.3015 + 0.004 * a + l * k * Math.sin(a) - 0.0015 * k * k]), 0.0010, 0.00024 * d));
  const data = slopes(new Uint8Array(W * H * 4).fill(255), tall, W, H, 0.08, false);
  for (let i = 0; i < W * H; i++) data[4 * i + 2] = Math.round(255 * Math.min(1, Math.max(0, 0.5 - tall[i] / 0.0005 / 2)));
  return data;
}

// Kajiya-Kay: a hair is a thin cylinder, so it shines in a band ACROSS the
// strands. Two bands: a sharp one the colour of the light, nearer the root, and a wide
// one that has been through the hair and taken its colour.
const HAIR_LIGHT = /* glsl */`
  vec3 vxH = normalize(directLight.direction + geometryViewDir);
  vec3 vxT1 = normalize(vxTangent + geometryNormal * (vxShift - 0.10)), vxT2 = normalize(vxTangent + geometryNormal * (vxShift + 0.14));
  float vxS1 = sqrt(max(0.0, 1.0 - pow2(dot(vxT1, vxH)))), vxS2 = sqrt(max(0.0, 1.0 - pow2(dot(vxT2, vxH))));
  float vxLit = saturate(dotNLraw * 1.4 + 0.25);
  vec3 vxTint = material.diffuseContribution / (0.05 + max3(material.diffuseContribution));
  reflectedLight.directSpecular += vxLit * directLight.color * vxGloss * (0.035 * pow(vxS1, 90.0) + 0.10 * vxTint * pow(vxS2, 16.0) * (0.25 + max3(material.diffuseContribution)));
  // Strands scatter: the dark side of a head of hair is never as dark as a ball's.
  float vxDiff = mix(saturate(dotNLraw), saturate((dotNLraw + 0.35) / 1.35), 0.7);
  reflectedLight.directDiffuse += vxDiff * directLight.color * BRDF_Lambert(material.diffuseContribution);`;

// Strands follow a flow over the head: \`vxAxis\` is the line they fan out from
// (the hairline for hair combed back, the crown for hair that hangs). What is
// constant along a strand is the angle round that line.
const HAIR_DETAIL = /* glsl */`
  {
    vec3 p = vVxRest, across, along, n = normalize(vVxRestN);
    float strand, fineStrand, clump;
    if (vxBrow > 0.5) {
      // A brow: short hairs leaning outward and up.
      along = normalize(vec3(sign(p.x), 0.55, -0.3));
      across = normalize(vec3(-0.55 * sign(p.x), 1.0, 0.0));
      float s = dot(p, across), l = dot(p, along);
      strand = vxNoise(vec3(s * 1500.0, l * 150.0, 1.0)) * vxSeen(length(fwidth(p)) * 900.0);
      fineStrand = strand; clump = vxNoise(vec3(s * 500.0, l * 90.0, 5.0));
    } else {
      vec3 o = p - vxPole;
      o -= vxPart * clamp(dot(o, vxPart), -0.07, 0.03);
      float l = dot(o, vxAxis);
      vec3 e = o - vxAxis * l;
      float r = max(length(e), 1e-4);
      e /= r;
      along = vxAxis * 0.9 + e * 0.6;
      // A little wander, or it is a combed wig.
      vec3 c = e * 0.09 + vxPart * dot(p, vxPart) + 0.0022 * vec3(vxNoise(p * 55.0), vxNoise(p * 55.0 + 9.0), 0.0);
      float px = length(fwidth(c));
      clump = vxNoise(c * 230.0);
      strand = vxNoise(c * 700.0 + l * 6.0) * vxSeen(px * 700.0);
      fineStrand = vxNoise(c * 1700.0 + l * 9.0) * vxSeen(px * 1700.0);
      if (vxBuzz > 0.5) {
        float q = length(fwidth(p));
        clump = vxNoise(p * 260.0) * 0.5; strand = vxNoise(p * 900.0) * vxSeen(q * 900.0); fineStrand = vxNoise(p * 1900.0) * vxSeen(q * 1900.0);
      }
    }
    // Its rim comes apart into hairs.
    float wild = vxBrow > 0.5 ? 0.55 * strand + 0.25 * clump : 0.50 * strand + 0.30 * fineStrand + 0.25 * clump, cover = vVxEdge + wild - 0.42;
    diffuseColor.a = clamp(cover / max(fwidth(cover), 0.45) + 0.5, 0.0, 1.0);
    if (diffuseColor.a < 0.04) discard;
    vec3 t = mat3(vxHead) * (along - n * dot(along, n));
    vxTangent = normalize(t - normal * dot(t, normal) + 1e-5);
    float s = 0.45 * clump + 0.35 * strand + 0.20 * fineStrand;
    diffuseColor.rgb *= 1.0 + 0.75 * s;
    vxShift = 0.10 * strand + 0.06 * clump;
    vxGloss = (0.65 + 0.7 * smoothstep(-0.5, 0.6, vxBuzz > 0.5 ? 0.3 * s : s)) * (vxBuzz > 0.5 ? 0.8 : 1.0) * (vxBrow > 0.5 ? 0.3 : 1.0);
    normal = vxBump(normal, -vViewPosition, (vxBuzz > 0.5 ? 0.4 : 1.0) * (0.00028 * clump + 0.00016 * strand * vxSeen(length(fwidth(p)) * (vxBuzz > 0.5 ? 6000.0 : 700.0))));
  }`;

// An eye, drawn from the distance to its axis: the model's own iris is one flat
// colour a vertex. `d` is the point on the eye at rest, in metres from its
// centre (the eye looks along z); `q` the same with the eye turned, as the
// lids see it.
const EYE_DETAIL = /* glsl */`
  float vxSpec;
  {
    int k = vVxRest.x > 0.0 ? 0 : 1;
    vec3 d = vVxRest - vxEye[k];
    vec3 q = mat3(vxLook[k]) * d;
    float px = length(fwidth(d.xy)) + 1e-6, R = 0.00533 * vxBig, P = 0.00178 * vxBig, rim = length(d.xy);
    mat3 M = mat3(vxHead) * mat3(vxLook[k]);
    #ifdef VX_DEEP
      // The iris lies behind the cornea, and water bends what is seen of it: from the
      // side it comes toward you.
      M = mat3(viewMatrix) * M;
      vec3 from = normalize(vViewPosition) * M;
      d.xy -= from.xy / max(from.z, 0.45) * 0.0019 * vxBig * max(0.0, 1.0 - rim * rim / (R * R));
    #endif
    float r = length(d.xy);
    vec2 dir = d.xy / max(r, 1e-5);
    // The iris: fibres from the pupil out, a paler ring round the pupil, a dark rim.
    float u = clamp((r - P) / (R - P), 0.0, 1.0), seen = vxSeen(px * 2600.0);
    float fibre = vxNoise(vec3(dir * 9.0, u * 1.6 + float(k) * 9.0)) * 0.55 + vxNoise(vec3(dir * 24.0, u * 2.5)) * 0.45 * seen;
    #ifdef VX_DEEP
      fibre += 0.35 * vxNoise(vec3(dir * 15.0, u * 1.2 + 4.0));
    #endif
    float ring = exp(-pow((u - 0.24 - 0.05 * fibre) / 0.13, 2.0));
    vec3 iris = vxIris * (0.72 + 0.55 * fibre + 0.45 * ring) + vec3(0.05, 0.030, 0.012) * ring;
    iris *= 1.0 - 0.72 * smoothstep(0.70, 1.0, u);
    // Light through the cornea gathers on the far side from the lamp.
    iris *= 1.0 + 0.45 * dot(dir, -vxKey.xy) * u;
    float soft = max(px, 0.00012);
    iris *= smoothstep(P - soft, P + soft, r);
    // The white is not white: pinker and darker toward the corners.
    float side = smoothstep(0.004, 0.0125, abs(q.x));
    float vein = pow(1.0 - abs(vxNoise(vec3(d.xy * 620.0 + 1.6 * vxNoise(d * 500.0), 2.0))), 9.0) * vxSeen(px * 900.0) * side;
    vec3 white = mix(vec3(0.74, 0.71, 0.68), vec3(0.62, 0.43, 0.38), 0.55 * side);
    white = mix(white, vec3(0.55, 0.16, 0.13), 0.35 * vein);
    #ifdef VX_DEEP
      float limbus = smoothstep(R - 0.0010 - px, R + 0.0006 + px, rim);
      iris = mix(iris, vec3(dot(iris, vec3(0.3, 0.59, 0.11))), 0.22 * step(vxBig, 1.2)) * 0.94;
      white *= 0.90;
    #else
      float limbus = smoothstep(R - 0.0007 - px, R + 0.0004 + px, r);
    #endif
    vec3 c = mix(iris, white, limbus);
    // The lids stand over the eye and keep the sky off it; the upper one more.
    vec3 up = vxUp[k], low = vxLow[k];
    float x = q.x, dUp = up.x + up.y * x + up.z * x * x - q.y, dLow = q.y - (low.x + low.y * x + low.z * x * x);
    float shade = mix(0.30, 1.0, smoothstep(-0.0004, 0.0042, dUp)) * mix(0.55, 1.0, smoothstep(-0.0002, 0.0018, dLow));
    diffuseColor.rgb = c * shade * vxDim;
    // The wet surface: the cornea's own dome over the iris, the ball elsewhere.
    d = vVxRest - vxEye[k];
    vec3 dome = normalize(d - vec3(0.0, 0.0, 0.0080)), ball = normalize(d);
    vec3 n = normalize(M * mix(dome, ball, smoothstep(R * 0.85, R * 1.15, rim)));
    vec3 v = normalize(vViewPosition), m = reflect(-v, n);
    // A window for the key light, a small lamp for the fill, a dim room.
    vec3 kx = normalize(cross(vec3(0.0, 1.0, 0.0), vxKey)), ky = cross(vxKey, kx);
    float ahead = dot(m, vxKey), e = 0.02 + fwidth(ahead);
    vec2 w = abs(vec2(dot(m, kx), dot(m, ky))) - vec2(0.17, 0.24);
    float window = step(0.0, ahead) * (1.0 - smoothstep(-e, e, w.x)) * (1.0 - smoothstep(-e, e, w.y));
    float lamp = smoothstep(0.975, 0.99, dot(m, normalize(vec3(1.0, 0.1, 0.7))));
    float F = 0.03 + 0.97 * pow(1.0 - saturate(dot(n, v)), 5.0);
    // The tear line along the lower lid.
    #ifdef VX_DEEP
      // Never thinner than a pixel, only fainter: it is there at the size of a tile too.
      float thick = max(0.00030, px * 0.55), tear = 1.5 * exp(-pow((dLow - 0.0004) / thick, 2.0)) * (0.00030 / thick) * (0.6 + 0.4 * vxNoise(vec3(q.x * 700.0, 0.0, 3.0)));
      lamp = 0.0;
    #else
      float tear = exp(-pow((dLow - 0.0004) / 0.00028, 2.0)) * vxSeen(px * 1800.0);
    #endif
    vxSpec = (window * mix(0.85, 0.08, limbus) + lamp * 0.05) * smoothstep(0.2, 0.75, shade) + F * (0.25 + 0.35 * saturate(m.y)) * shade + 0.10 * tear;
  }`;

// Hair as locks (hair.js): ribbons of strands that fray at their edges and tips.
// The strands are a picture made here once, noise drawn out along the lock, in
// three finenesses (red, green, blue): its smaller copies fade the finest first.
const STRAND_DETAIL = /* glsl */`
  {
    float s = vVxLock.y, x = vVxLock.x;
    #ifdef VX_DEEP
      // Twice as many strands, which come apart at the sides, at the tip and where they
      // leave the skin.
      vec3 hair = texture2D(vxStrands, vec2(x * 0.32 + vVxLock.w * 7.3, s * 0.45 + vVxLock.w * 3.1)).rgb * 2.0 - 1.0;
      float loose = 0.55 * hair.g + 0.55 * hair.b;
      float cover = 1.0 - smoothstep(0.32, 1.12, abs(x) + loose) * smoothstep(0.0, 0.12, s);
      cover *= 1.0 - smoothstep(0.50, 1.0, s + 0.45 * hair.g + 0.35 * hair.b) * 0.9;
      cover *= smoothstep(-0.01, 0.02, s - 0.03 * (hair.g + hair.b));
      hair = vec3(0.65 * hair.r, hair.g, 1.45 * hair.b);
    #else
    vec3 hair = texture2D(vxStrands, vec2(x * 0.16 + vVxLock.w * 7.3, s * 0.45 + vVxLock.w * 3.1)).rgb * 2.0 - 1.0;
    float cover = 1.0 - smoothstep(0.35, 1.05, abs(x) + 0.42 * hair.g + 0.20 * hair.b) * smoothstep(0.02, 0.2, s);
    cover *= 1.0 - smoothstep(0.62, 1.0, s + 0.30 * hair.g + 0.14 * hair.b) * 0.9;
    #endif
    // Half covered at a strand's edge: smooth, with the picture's own antialiasing.
    diffuseColor.a = clamp((cover - 0.40) / max(fwidth(cover), 0.10) + 0.5, 0.0, 1.0);
    if (diffuseColor.a < 0.04) discard;
    float shade = 0.34 * hair.r + 0.42 * hair.g + 0.30 * hair.b;
    float t = smoothstep(1.0 - vxMix * 1.15, 1.25 - vxMix * 0.9, s + (vVxLock.w - 0.5) * 0.22) * step(0.01, vxMix);
    diffuseColor.rgb = mix(vxA, vxB, t) * vVxLock.z * (1.0 + shade) * mix(0.55, 1.0, smoothstep(0.0, 0.30, s)) * mix(0.86, 1.12, vVxLock.w);
    #ifdef USE_COLOR
    diffuseColor.rgb *= vColor.rgb;
    #endif
    if (!gl_FrontFacing) diffuseColor.rgb *= 0.72;
    vxTangent = normalize(vVxT);
    vxShift = 0.10 * hair.g + 0.16 * (vVxLock.w - 0.5);
    vxGloss = vxShine * (0.75 + 0.7 * smoothstep(-0.4, 0.6, shade));
  }`;

function strandPicture() {
  const W = 256, H = 64, data = new Uint8Array(W * H * 4);
  let h = 7;
  const rand = () => { h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0; h ^= h >>> 12; return (h >>> 0) / 4294967296; };
  // Smooth between the points of a cols x rows net that closes on itself.
  const layer = (cols, rows) => { const net = Array.from({ length: cols * rows }, rand), q = (t) => t * t * (3 - 2 * t); return (u, v) => { const x = u * cols, y = v * rows, i = Math.floor(x), j = Math.floor(y), a = q(x - i), b = q(y - j), g = (m, n) => net[(n % rows) * cols + m % cols]; return (g(i, j) * (1 - a) + g(i + 1, j) * a) * (1 - b) + (g(i, j + 1) * (1 - a) + g(i + 1, j + 1) * a) * b; }; };
  const L = [layer(14, 4), layer(52, 5), layer(128, 8)];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let k = 0; k < 4; k++) data[(y * W + x) * 4 + k] = k === 3 ? 255 : 255 * L[k](x / W, y / H);
  const t = new THREE.DataTexture(data, W, H);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true; t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

// The head's turn, for what is worn on it: the vertex shader does it, so that
// nothing here is moved on the CPU. aFree: how far a point swings, how much of the
// head's turn it takes.
const RIG_PARS = 'attribute vec2 aFree; uniform mat4 vxTurn; uniform vec3 vxSwing; uniform float vxTime;\n#ifdef VX_HAIR\nattribute vec4 aLock;\n#endif\n';
const RIG_NORMAL = '\nobjectNormal = mix(objectNormal, mat3(vxTurn) * objectNormal, aFree.y);\n';
const RIG_POINT = `
#ifdef VX_HAIR
  transformed += vxSwing * aFree.x * (0.8 + 0.4 * aLock.w) + vec3(sin(vxTime * 1.3 + aLock.w * 9.0 + position.y * 22.0), 0.0, cos(vxTime * 1.05 + aLock.w * 7.0 + position.y * 18.0)) * 0.0016 * aFree.x;
#endif
  transformed = mix(transformed, (vxTurn * vec4(transformed, 1.0)).xyz, aFree.y);
`;

// kind: 'depth' (its shadow), 'cloth' (cut where the skin shows: aCloth), 'cut'
// (that one's shadow), else as it is.
export function rigged(material, uniforms, kind) {
  const own = material.onBeforeCompile;
  material.onBeforeCompile = (shader) => {
    own.call(material, shader);
    Object.assign(shader.uniforms, uniforms);
    const cloth = kind === 'cloth', cut = cloth || kind === 'cut';
    const vert = edit(shader.vertexShader, [
      ['#include <common>', '#include <common>\n' + RIG_PARS + (cut ? 'attribute float aCloth; varying float vCloth; varying vec3 vVxRest;\n' : '')],
      ['#include <begin_vertex>', '#include <begin_vertex>\n' + RIG_POINT + (cut ? 'vCloth = aCloth; vVxRest = position;\n' : '')],
      ...(kind === 'depth' || kind === 'cut' ? [] : [['#include <beginnormal_vertex>', '#include <beginnormal_vertex>' + RIG_NORMAL]]),
    ]);
    if (!vert) return;
    shader.vertexShader = vert;
    if (kind === 'cut') shader.fragmentShader = edit(shader.fragmentShader, [['#include <common>', '#include <common>\nvarying float vCloth;'], ['#include <map_fragment>', 'if (vCloth < 0.0) discard;\n#include <map_fragment>']]) || shader.fragmentShader;
    if (!cloth) return;
    const frag = edit(shader.fragmentShader, [
      ['#include <common>', '#include <common>\nvarying float vCloth;\n' + NOISE],
      ['#include <map_fragment>', `if (vCloth < 0.0) discard;
        #include <map_fragment>
        { float k = length(fwidth(vVxRest)); diffuseColor.rgb *= 1.0 + 0.05 * vxNoise(vVxRest * vec3(900.0, 1500.0, 900.0)) * vxSeen(k * 1500.0) + 0.05 * vxNoise(vVxRest * 28.0); }`],
    ]);
    if (frag) shader.fragmentShader = frag;
  };
  material.customProgramCacheKey = () => 'vx-rig-' + kind + (material.userData.kind || '');
  return material;
}

// The stage's curve (Khronos' neutral one) takes the darkest channel down by up to
// 0.04, to give a product its exact colour back. Dark skin has little more than that in
// blue: it went orange, and black in the shade. Here half of it is taken.
const CURVE = ['#include <tonemapping_fragment>', `#if defined( TONE_MAPPING )
  {
    vec3 c = gl_FragColor.rgb * toneMappingExposure;
    float low = min(c.r, min(c.g, c.b));
    c -= 0.5 * (low < 0.08 ? low - 6.25 * low * low : 0.04);
    float peak = max(c.r, max(c.g, c.b));
    if (peak > 0.76) {
      float top = 1.0 - 0.0576 / (peak - 0.52);
      c = mix(c * top / peak, vec3(top), 1.0 - 1.0 / (0.15 * (peak - top) + 1.0));
    }
    gl_FragColor.rgb = c;
  }
#endif`];

// The same on the skin of the hands, which are drawn with an ordinary material.
export function skinCurve(material) {
  material.onBeforeCompile = (shader) => { shader.fragmentShader = shader.fragmentShader.replace(...CURVE); };
  material.customProgramCacheKey = () => 'vx-curve';
}

const THIN = { alphaToCoverage: true, premultipliedAlpha: true, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor };

// o: { a, b: colours at the root and the tip, mix: how much of the tip's, gloss, tinted:
// the locks have colours of their own on top, photo: see patch() }
export function strandMaterial(uniforms, o) {
  const material = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.62, side: THREE.DoubleSide, vertexColors: !!o.tinted });
  Object.assign(material, THIN);
  const mine = Object.assign({ vxA: { value: o.a }, vxB: { value: o.b }, vxMix: { value: o.mix }, vxShine: { value: o.gloss }, vxShade: { value: SHADE.hair }, vxStrands: { value: strandPicture() } }, uniforms);
  material.addEventListener('dispose', () => mine.vxStrands.value.dispose());
  material.onBeforeCompile = (shader) => {
    const light = edit(THREE.ShaderChunk.lights_physical_pars_fragment, [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, ''], [DIFFUSE, HAIR_LIGHT]]);
    const lights = edit(THREE.ShaderChunk.lights_fragment_begin, [[SHADOW_CALL, MY_SHADOW_CALL]]);
    const frag = light && lights && edit(shader.fragmentShader, [
      ['#include <lights_physical_pars_fragment>', (o.photo ? '' : '#ifdef USE_SHADOWMAP\n#define VX_DEEP 1\n#endif\n') + SHADOW + 'varying vec4 vVxLock; varying vec3 vVxT; uniform vec3 vxA, vxB; uniform float vxMix, vxShine; uniform sampler2D vxStrands;\nvec3 vxTangent; float vxShift, vxGloss;\n' + light],
      ['#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + STRAND_DETAIL],
      ['#include <lights_fragment_begin>', lights],
      ...(o.photo ? [] : [CURVE]),
    ]);
    const vert = edit(shader.vertexShader, [
      ['#include <common>', '#define VX_HAIR 1\n#include <common>\n' + RIG_PARS + 'attribute vec3 aTangent; varying vec4 vVxLock; varying vec3 vVxT;\n'],
      ['#include <beginnormal_vertex>', '#include <beginnormal_vertex>' + RIG_NORMAL + 'vVxT = normalMatrix * mat3(vxTurn) * aTangent; vVxLock = aLock;\n'],
      ['#include <begin_vertex>', '#include <begin_vertex>\n' + RIG_POINT],
    ]);
    Object.assign(shader.uniforms, mine);
    if (!vert) return;
    shader.vertexShader = vert;
    if (frag) shader.fragmentShader = frag; else console.warn('[Avatar] this Three.js cannot take the hair');
  };
  material.customProgramCacheKey = () => 'vx-strand' + (o.photo ? '-photo' : '');
  return material;
}

function edit(src, pairs) {
  for (const [from, to] of pairs) {
    if (!src.includes(from)) return null;
    src = src.replace(from, () => to);
  }
  return src;
}

const DIFFUSE = 'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseContribution ) * ( 1.0 - F );';
const SPECULAR = 'reflectedLight.directSpecular += irradiance * specularBRDF * material.multiScatteringCompensation;';
const NDOTL = 'float dotNL = saturate( dot( geometryNormal, directLight.direction ) );';

// How each colour of light fades into a shadow, and how wide the edge is, in
// texels of the shadow map.
const SHADE = { skin: new THREE.Vector4(0.70, 1.0, 1.10, 5.6), hair: new THREE.Vector4(1, 1, 1, 2.7), eye: new THREE.Vector4(0.9, 1, 1, 2.7) };

// photo: on a head with somebody's picture, which is judged by its likeness: it keeps
// the plainer eyes and hair that were judged so.
function patch(material, kind, uniforms, photo) {
  // The lit side casts: the face is a sheet, and a nose has no back to cast with.
  if (material.side === THREE.FrontSide) material.shadowSide = THREE.FrontSide;
  material.onBeforeCompile = (shader) => {
    const skin = kind === 'skin', eye = kind === 'eye';
    let light = THREE.ShaderChunk.lights_physical_pars_fragment;
    if (!eye) light = edit(light, skin
      ? [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, SKIN_SHINE], [DIFFUSE, SKIN_LIGHT]]
      : [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, ''], [DIFFUSE, HAIR_LIGHT]]);
    const pars = (skin ? '#define VX_SKIN 1\n' : kind === 'eye' && !photo ? '#define VX_DEEP 1\n' : '') + NOISE + SHADOW + (eye
      ? 'uniform mat4 vxHead; uniform mat4 vxLook[2]; uniform vec3 vxEye[2], vxUp[2], vxLow[2], vxIris, vxKey; uniform float vxBig, vxDim;\n' : skin
      ? 'varying vec2 vVxMask; varying float vVxCap, vVxBend; varying vec4 vVxFold; uniform mat4 vxHead; uniform sampler2D vxScatter, vxSkinMap, vxFolds; uniform vec3 vxHairC, vxFreckles; uniform float vxCap, vxFilm;\nvec3 vxSmoothN; float vxThin, vxOil;\n'
      : 'varying vec3 vVxRestN; varying float vVxEdge;\nuniform mat4 vxHead; uniform vec3 vxPole, vxAxis, vxPart; uniform float vxBuzz, vxBrow;\nvec3 vxTangent; float vxShift, vxGloss;\n');
    const lights = edit(THREE.ShaderChunk.lights_fragment_begin, [[SHADOW_CALL, MY_SHADOW_CALL]]);
    const frag = light && lights && edit(shader.fragmentShader, [
      ['#include <lights_physical_pars_fragment>', pars + light],
      ['#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + (eye ? EYE_DETAIL : skin ? SKIN_DETAIL : HAIR_DETAIL)],
      ['#include <lights_fragment_begin>', lights],
      ...(photo || eye ? [] : [CURVE]),
      ...(eye ? [['#include <opaque_fragment>', 'outgoingLight += vec3( vxSpec );\n#include <opaque_fragment>']] : []),
    ]);
    const vert = edit(shader.vertexShader, [
      ['#include <common>', '#include <common>\nattribute vec3 vxRest;\nvarying vec3 vVxRest;\n' + (skin ? 'attribute vec2 vxMask; attribute float vxOver, vxBend; uniform vec3 vxFoldL, vxFoldR; uniform float vxFilm;\nvarying vec2 vVxMask; varying float vVxCap, vVxBend; varying vec4 vVxFold;\n' : eye ? '' : 'attribute vec3 vxRestN; attribute float vxEdge;\nvarying vec3 vVxRestN; varying float vVxEdge;\n')],
      ['#include <begin_vertex>', '#include <begin_vertex>\nvVxRest = vxRest;\n' + (skin ? 'vVxMask = vxMask; vVxCap = vxOver; vVxBend = vxBend;' + FOLD_PLACES : eye ? '' : 'vVxRestN = vxRestN; vVxEdge = vxEdge;')],
    ]);
    if (!frag || !vert) { console.warn('[Avatar] this Three.js cannot take the finer shading'); return; }
    shader.fragmentShader = frag;
    shader.vertexShader = vert;
    Object.assign(shader.uniforms, uniforms, { vxShade: { value: SHADE[kind] } });
  };
  material.customProgramCacheKey = () => 'vx-' + kind + (photo ? '-photo' : '');
  return material;
}

// The same scalp on another skin, one with a picture and a light of its own
// (photoSkin() in gnm-head.js): edits its shader. Attributes: vxRest, vxOver.
// deep: how much of the light gets down to it, between locks.
export function scalpOver(shader, hair, cap, deep) {
  const vert = edit(shader.vertexShader, [
    ['#include <common>', '#include <common>\nattribute vec3 vxRest; attribute float vxOver;\nvarying vec3 vVxRest; varying float vVxCap;\n'],
    ['#include <begin_vertex>', '#include <begin_vertex>\nvVxRest = vxRest; vVxCap = vxOver;'],
  ]);
  const frag = edit(shader.fragmentShader, [
    ['#include <common>', '#include <common>\nvarying float vVxCap; uniform vec3 vxHairC; uniform float vxCap, vxDeep; float vxUnder = 1.0;\n' + NOISE],
    ['#include <opaque_fragment>', 'outgoingLight *= vxUnder;\n#include <opaque_fragment>'],
    ['#include <emissivemap_fragment>', `#include <emissivemap_fragment>
  {
    vec3 p = vVxRest;
    float px = length(fwidth(p));
    ${SCALP}
    totalEmissiveRadiance *= 1.0 - bristle;
    vxUnder = mix(1.0, vxDeep, bristle);
  }`],
  ]);
  if (!vert || !frag) { console.warn('[Avatar] this Three.js cannot take the scalp'); return; }
  shader.vertexShader = vert;
  shader.fragmentShader = frag;
  Object.assign(shader.uniforms, { vxHairC: { value: hair }, vxCap: { value: cap }, vxDeep: { value: deep } });
}

// The lids' edges, found once in a head file: per eye, the skin vertex at the
// edge of the upper and the lower lid in three columns across the eye. Found by
// looking at the head at rest from the front, down each column.
export function lidEdges(rest, index, cls, skinRange, joints) {
  return [1, 2].map((k) => {
    const J = joints[k + 1], near = [];
    for (let i = skinRange[0]; i < skinRange[0] + skinRange[1]; i += 3) {
      const t = [index[i], index[i + 1], index[i + 2]];
      if (t.every((v) => cls[v] === 0 && Math.abs(rest[v * 3] - J[0]) < 0.014 && Math.abs(rest[v * 3 + 1] - J[1]) < 0.016 && rest[v * 3 + 2] > J[2])) near.push(t);
    }
    const front = (x, y) => {
      let z = -1, best = -1;
      for (const [A, B, C] of near) {
        const ax = rest[A * 3], ay = rest[A * 3 + 1], bx = rest[B * 3] - ax, by = rest[B * 3 + 1] - ay, cx = rest[C * 3] - ax, cy = rest[C * 3 + 1] - ay;
        const det = bx * cy - by * cx;
        if (Math.abs(det) < 1e-14) continue;
        const u = ((x - ax) * cy - (y - ay) * cx) / det, v = (bx * (y - ay) - by * (x - ax)) / det;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const d = rest[A * 3 + 2] * (1 - u - v) + rest[B * 3 + 2] * u + rest[C * 3 + 2] * v;
        // Behind the front of the eyeball: the lid's inside, not its edge.
        if (d - J[2] > Math.sqrt(Math.max(0, 0.0142 ** 2 - (x - J[0]) ** 2 - (y - J[1]) ** 2)) && d > z) { z = d; best = 1 - u - v > Math.max(u, v) ? A : u > v ? B : C; }
      }
      return best;
    };
    const edge = (x, dir) => {
      let last = -1;
      for (let y = 0.011; y > -0.004; y -= 0.0003) {
        const v = front(J[0] + x, J[1] + y * dir - 0.001);
        if (v >= 0) last = v; else if (last >= 0) break;
      }
      return last;
    };
    return { up: [-0.007, 0, 0.007].map((x) => edge(x, 1)), low: [-0.007, 0, 0.007].map((x) => edge(x, -1)) };
  });
}

// The parabola y(x) through three points, as (c, b, a) of c + bx + ax², in the
// eye's own size (`big` times the file's).
function arc(out, ids, pos, J, big) {
  const [p, q, r] = ids.map((v) => [(pos[v * 3] - J[0]) / big, (pos[v * 3 + 1] - J[1]) / big]);
  const s1 = (q[1] - p[1]) / (q[0] - p[0]), s2 = (r[1] - q[1]) / (r[0] - q[0]);
  const a = (s2 - s1) / (r[0] - p[0]), b = s1 - a * (p[0] + q[0]);
  out.set(p[1] - b * p[0] - a * p[0] * p[0], b, a);
}

const skinMap = () => picture('skin', 256, 256, true, skinPicture), foldMap = () => picture('folds', 256, 256, false, foldPicture);

// What every finer head needs once, in steps the page can breathe between: together
// with the first draw it would hold a call up (a phone's tilt then starts afresh).
export async function prepare(steps) {
  for (const step of [scatterPicture, skinMap, foldMap, ...steps]) {
    step();
    await new Promise((done) => { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { port1.close(); done(); }; port2.postMessage(0); });
  }
}

// opts: { iris: Color, pure: as given, or greyed like a camera sees it, key:
//   Vector3 toward the key light, eyes: the rest centres, lids: lidEdges(), hair:
//   Color, cap: how much of the scalp's hair is seen (0-1), film: an animated
//   film's, big: how much larger its eyes are, dim: how dark the eyes' own light
//   is, wideIris: how much wider the coloured ring is }
// → { skin, fur (a beard), brows, eyes, attributes(geometry, rest, restNormals, mask, cap),
//     look(positions before the head turns, joints, eye matrices), turn(matrix4) }
export function fineMaterials(opts) {
  const grey = (c, k) => { const g = c.r * 0.3 + c.g * 0.59 + c.b * 0.11; return c.clone().lerp(new THREE.Color(g, g, g), k); };
  const head = { value: new THREE.Matrix4() }, big = opts.big || 1;
  const down = new THREE.Vector3(0, -0.9, 0.25).normalize();
  // Half covered at the edge of a strand, like the locks.
  const frayed = (o) => Object.assign(new THREE.MeshPhysicalMaterial({ vertexColors: true, side: THREE.DoubleSide, ...o }), THIN);
  const flow = (brow) => ({ vxHead: head, vxPole: { value: new THREE.Vector3(0, 0.33, 0.04) }, vxAxis: { value: down }, vxPart: { value: new THREE.Vector3() }, vxBuzz: { value: 0 }, vxBrow: { value: brow } });
  const pictures = [scatterPicture(), skinMap(), foldMap()], folds = [new THREE.Vector3(), new THREE.Vector3()];
  const looks = [new THREE.Matrix4(), new THREE.Matrix4()], up = [new THREE.Vector3(), new THREE.Vector3()], low = [new THREE.Vector3(), new THREE.Vector3()];
  return {
    skin: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: opts.film ? 0.46 : 0.5, specularIntensity: opts.film ? 0.65 : 0.8 }), 'skin', { vxHairC: { value: opts.hair }, vxHead: head, vxScatter: { value: pictures[0] }, vxSkinMap: { value: pictures[1] }, vxFolds: { value: pictures[2] }, vxFoldL: { value: folds[0] }, vxFoldR: { value: folds[1] }, vxCap: { value: opts.cap }, vxFilm: { value: opts.film ? 1 : 0 }, vxFreckles: { value: new THREE.Vector3(opts.eyes[0][0], opts.eyes[0][1], opts.freckles ? 1 : 0) } }),
    fur: patch(frayed({ roughness: 0.75 }), 'hair', flow(0)),
    brows: patch(frayed({ roughness: 0.7 }), 'hair', flow(1)),
    eyes: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.6, specularIntensity: 0 }), 'eye', {
      vxHead: head, vxLook: { value: looks }, vxEye: { value: opts.eyes.map((j) => new THREE.Vector3(...j)) },
      vxUp: { value: up }, vxLow: { value: low }, vxIris: { value: opts.pure ? opts.iris.clone() : grey(opts.iris, 0.3) }, vxKey: { value: opts.key.clone().normalize() }, vxBig: { value: opts.film ? 1.36 : opts.wideIris || 1 }, vxDim: { value: opts.dim || 1 },
    }, opts.photo),
    look(pos, joints, eyes) {
      for (let k = 0; k < 2; k++) {
        looks[k].fromArray(eyes[k]);
        arc(up[k], opts.lids[k].up, pos, joints[k + 2], big);
        arc(low[k], opts.lids[k].low, pos, joints[k + 2], big);
      }
    },
    attributes(geo, rest, restN, mask, cap, bend, edge) {
      geo.setAttribute('vxEdge', new THREE.BufferAttribute(edge, 1));
      geo.setAttribute('vxRest', new THREE.BufferAttribute(rest, 3));
      geo.setAttribute('vxRestN', new THREE.BufferAttribute(restN, 3));
      geo.setAttribute('vxMask', new THREE.BufferAttribute(mask, 2, true));
      geo.setAttribute('vxOver', new THREE.BufferAttribute(cap, 1));
      geo.setAttribute('vxBend', new THREE.BufferAttribute(bend, 1));
    },
    dispose() { pictures.forEach((t) => t.dispose()); },
    turn(m) { head.value.copy(m); },
    // shape(name): what the face does. Folds come late: a little of a smile has none.
    fold(shape) {
      ['Left', 'Right'].forEach((side, k) => {
        const late = (v) => Math.min(1, Math.max(0, (v - 0.12) / 0.7)), at = (n) => shape(n) || 0;
        folds[k].set(late(Math.max(at('browInnerUp'), 0.8 * at('browOuterUp' + side))), late(at('browDown' + side)), late(Math.max(0.55 * at('mouthSmile' + side), at('cheekSquint' + side), at('eyeSquint' + side))));
      });
    },
  };
}
