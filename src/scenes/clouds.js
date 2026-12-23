// clouds.js — cumulus with volume, for the scenes under an open sky.
//
// A heap of cloud is marched through ONCE, when the scene is built, and kept
// as a small picture: how much sun and how much sky each point of it hands on,
// and how much it hides. A redraw then only reads that picture, which costs
// less than the noise the old analytic clouds were drawn with, and lights it
// with the colours of the hour. Nothing is loaded: the picture is made here,
// from a seed, the same on every device.
//
//   const cu = cumulusAtlas(k, { clouds: [{ seed, aspect, az }], sun, sunN });
//   uniforms: Object.assign({...}, cu.uniforms), head: cu.glsl
//   vec4 s = cumulusAt(i, l, texelsPerPixel)   // sun, sky, evening sun, cover
//
// `l` is the cloud's own frame: x across in half-widths (-1..1), y up in
// heights (0..1). sun / sunN: where the light is by day and in the evening.

import { THREE } from './engine.js';

const LOBES = 16;
const X0 = 1.3, Y0 = -0.16, Y1 = 1.2;      // what a tile shows of that frame

const BAKE_VERT = `
varying vec2 vP;
void main() { vP = position.xy; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// The tile's frame is metres-like: y in cloud heights, x and z in the same
// unit (so x runs to +-aspect). Lobes are the turrets; two scales of billows
// are cut into them, and a finer one wears the edge.
const BAKE_FRAG = `
precision highp float;
precision highp sampler3D;
varying vec2 vP;
uniform sampler3D uVol;
uniform vec4 uLobe[${LOBES}];
uniform float uAspect; uniform float uSeed;
uniform vec3 uSunA; uniform vec3 uSunB;
uniform int uSteps;
float n3(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  // textureLod, not texture: Direct3D unrolls a loop that needs a gradient
  return textureLod(uVol, (i + f * f * (3.0 - 2.0 * f) + 0.5) / 32.0, 0.0).r;
}
// rounded heads with creases between them, as a cauliflower has
float billow(vec3 p) { float n = n3(p); return 1.0 - abs(2.0 * n - 1.0); }
float body(vec3 p) {
  float d = 1e3;
  for (int i = 0; i < ${LOBES}; i++) {
    vec4 L = uLobe[i];
    if (L.w <= 0.0) continue;
    float s = length(p - L.xyz) - L.w;
    float h = max(0.10 - abs(d - s), 0.0) / 0.10;
    d = min(d, s) - h * h * 0.025;
  }
  return d;
}
float dens(vec3 p, bool fine) {
  float d = body(p);
  if (d > 0.22) return 0.0;
  vec3 q = p + uSeed * vec3(3.1, 1.7, 2.3);
  float b = 0.60 * billow(q * 3.1) + 0.28 * billow(q * 6.7 + 5.0);
  if (fine) b += 0.15 * billow(q * 14.0 + 9.0) + 0.09 * n3(q * 29.0) ; else b += 0.10;
  float s = -d + 0.21 * (b - 0.62);
  // the flat base, where the air starts to condense
  s = min(s, (p.y - 0.015 + 0.05 * (n3(q * 4.0) - 0.5)) * 0.9);
  return clamp(s / 0.055, 0.0, 1.0);
}
float reach(vec3 p, vec3 L) {
  float od = 0.0, t = 0.03;
  for (int i = 0; i < 6; i++) {
    od += dens(p + L * t, false) * (0.03 + 0.028 * float(i));
    t += 0.035 + 0.03 * float(i);
  }
  return od;
}
void main() {
  vec2 l = vec2(vP.x * ${X0.toFixed(2)}, mix(${Y0.toFixed(2)}, ${Y1.toFixed(2)}, vP.y * 0.5 + 0.5));
  vec3 p = vec3(l.x * uAspect, l.y, 0.0);
  float D = 0.75 * min(uAspect, 1.3) + 0.25;
  float ds = 2.0 * D / float(uSteps);
  float T = 1.0, sA = 0.0, sB = 0.0, am = 0.0;
  for (int i = 0; i < uSteps; i++) {
    if (T < 0.01) break;
    vec3 q = vec3(p.xy, D - (float(i) + 0.5) * ds);
    float r = dens(q, true);
    if (r <= 0.0) continue;
    float a = 1.0 - exp(-r * ds * 26.0);
    float oa = reach(q, uSunA), ob = reach(q, uSunB);
    // light scattered on, more than once: a second, slower decay under the first
    float la = 0.72 * exp(-oa * 15.0) + 0.28 * exp(-oa * 3.2);
    float lb = 0.72 * exp(-ob * 15.0) + 0.28 * exp(-ob * 3.2);
    // the sky from above, less of it low down and in the creases
    float up = reach(q, vec3(0.0, 1.0, 0.0));
    float sky = (0.35 + 0.65 * exp(-up * 5.0)) * (0.62 + 0.38 * smoothstep(0.0, 0.55, q.y));
    sA += T * a * la; sB += T * a * lb; am += T * a * sky;
    T *= 1.0 - a;
  }
  float A = 1.0 - T;
  // empty at the tile's rim, so a neighbour never leaks in through the mips
  vec2 e = smoothstep(vec2(1.0), vec2(0.93), abs(vP));
  gl_FragColor = vec4(sA, am, sB, A) * e.x * e.y;
}`;

function noiseVolume(k) {
  const r = k.rng(0x3c10d), N = 32, d = new Uint8Array(N * N * N);
  for (let i = 0; i < d.length; i++) d[i] = Math.floor(r() * 256);
  const t = new THREE.Data3DTexture(d, N, N, N);
  t.format = THREE.RedFormat;
  t.type = THREE.UnsignedByteType;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

// The turrets of one cloud: wide shoulders along the base, one or two towers
// standing on them, smaller heads around the towers.
function lobes(rng, aspect) {
  const out = [];
  const lean = rng.range(-0.35, 0.35);
  const main = lean * aspect;
  const nBase = Math.min(7, Math.max(3, Math.round(aspect * 3.2)));
  for (let i = 0; i < nBase; i++) {
    const u = nBase < 2 ? 0 : i / (nBase - 1) * 2 - 1;
    const fall = 1 - 0.62 * Math.abs(u);
    const r = (0.2 + 0.16 * rng()) * (0.55 + 0.45 * fall);
    out.push([u * (aspect - r * 0.9) + rng.range(-0.05, 0.05), r * rng.range(0.55, 0.85), rng.range(-0.12, 0.12), r]);
  }
  const R = Math.min(0.34, 0.25 + 0.06 * aspect);
  out.push([main, 0.42, 0, R]);
  out.push([main + rng.range(-0.12, 0.12), 1 - R * 0.72 - 0.06, rng.range(-0.05, 0.05), R * 0.72]);
  while (out.length < LOBES) {
    const s = rng() < 0.5 ? -1 : 1;
    const off = s * rng.range(0.15, 0.72) * Math.min(aspect, 1.6);
    const x = Math.max(-aspect * 0.8, Math.min(aspect * 0.8, main + off));
    const top = 0.86 * Math.max(0.25, 1 - Math.pow(Math.abs(x - main) / (aspect * 1.05), 0.9));
    const r = rng.range(0.11, 0.21);
    out.push([x, Math.max(r, top * rng.range(0.6, 0.95) - r * 0.4), rng.range(-0.18, 0.22), r]);
  }
  return out.map((v) => new THREE.Vector4(...v));
}

export function cumulusAtlas(k, { clouds, sun, sunN = null, seed = 0x51c0 }) {
  const n = clouds.length, cols = 2, rows = Math.ceil(n / cols);
  const W = k.quality.clouds || 512, H = Math.round(W / 2);
  const gl = k.renderer;
  const fl = !!(gl.extensions.has('EXT_color_buffer_float') || gl.extensions.has('EXT_color_buffer_half_float'));
  const rt = k.track(new THREE.WebGLRenderTarget(W * cols, H * rows, {
    type: fl ? THREE.HalfFloatType : THREE.UnsignedByteType, depthBuffer: false,
    generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter
  }));
  const vol = noiseVolume(k);
  const U = {
    uVol: { value: vol }, uLobe: { value: [] }, uAspect: { value: 1 }, uSeed: { value: 0 },
    uSunA: { value: new THREE.Vector3() }, uSunB: { value: new THREE.Vector3() }, uSteps: { value: k.quality.cloudSteps || 48 }
  };
  const mat = new THREE.ShaderMaterial({ uniforms: U, vertexShader: BAKE_VERT, fragmentShader: BAKE_FRAG,
    depthTest: false, depthWrite: false, blending: THREE.NoBlending });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const scene = new THREE.Scene(), cam = new THREE.Camera();
  scene.add(quad);
  // the light in the cloud's own frame: x across the picture, z toward us
  const local = (v, az, out) => {
    const c = Math.cos(az), s = Math.sin(az);
    return out.set(v.x * c + v.z * s, v.y, v.z * c - v.x * s).normalize();
  };
  const was = gl.getRenderTarget(), auto = gl.autoClear;
  gl.autoClear = false;
  rt.scissorTest = true;
  clouds.forEach((c, i) => {
    const aspect = Math.max(0.6, c.aspect);
    U.uLobe.value = lobes(k.rng(seed + Math.round(c.seed * 977)), aspect);
    U.uAspect.value = aspect;
    U.uSeed.value = c.seed;
    local(sun, c.az || 0, U.uSunA.value);
    local(sunN || sun, c.az || 0, U.uSunB.value);
    const x = (i % cols) * W, y = Math.floor(i / cols) * H;
    rt.viewport.set(x, y, W, H);
    rt.scissor.set(x, y, W, H);
    // the mips are made once, after the last tile
    rt.texture.generateMipmaps = i === n - 1;
    gl.setRenderTarget(rt);
    gl.render(scene, cam);
  });
  rt.texture.generateMipmaps = true;
  gl.setRenderTarget(was);
  gl.autoClear = auto;
  quad.geometry.dispose(); mat.dispose(); vol.dispose();
  return {
    target: rt,
    uniforms: { uCuTex: { value: rt.texture } },
    glsl: `
uniform sampler2D uCuTex;
// Cloud i of the atlas at l (see clouds.js): r the day's sun on it, g the sky's
// light, b the evening sun, a how much it hides. px: how much of l.y one pixel
// covers, for the level to read.
vec4 cumulusAt(int i, vec2 l, float px) {
  vec2 t = vec2(l.x / ${(2 * X0).toFixed(2)} + 0.5, (l.y - ${Y0.toFixed(2)}) / ${(Y1 - Y0).toFixed(2)});
  if (t.x <= 0.0 || t.x >= 1.0 || t.y <= 0.0 || t.y >= 1.0) return vec4(0.0);
  vec2 cell = vec2(float(i % ${cols}), float(i / ${cols}));
  float lod = max(log2(max(px * ${(H / (Y1 - Y0)).toFixed(1)}, 1e-3)), 0.0);
  vec4 c = textureLod(uCuTex, (cell + t) / vec2(${cols}.0, ${rows}.0), min(lod, 5.0));
  return vec4(c.rgb / max(c.a, 1e-3), c.a);
}
`
  };
}
