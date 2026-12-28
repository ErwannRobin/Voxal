// The drawn avatars: anime, manga, comic, hand-painted, sketch. A head and a
// bust made of smooth solids (shape.js), hair as locks (hair.js) and a face
// painted for each picture (toon-face.js), with a cartoonist's light instead of
// a real one: a hard shadow, a coloured one, ink round every shape.
//
// Nothing is deformed on the CPU: the head's turn, the jaw and the swing of the
// hair are done by the vertex shaders, so a drawn head costs less than the
// natural one (gnm-head.js) it shares its WebGL context with (stage.js).
import * as THREE from '../assets/three/three.min.js';
import { clamp, mix, smooth, gradient, outside, headField, bodyField, HEAD_MID } from './shape.js';
import { growHair, hairGeometry, hairline, createSwing } from './hair.js';
import { createFace, FACE_R, FACE_BOX } from './toon-face.js';
import { takeStage, dropStage, live, frameHead, handsFrom, walkRound, paint, seenKey, KEY_DIR } from './stage.js';
import { createHands, loadHand } from './hands.js';
import { dressBody, collarParts, clothAt } from './wear.js';
import { props } from './props.js';

const NECK = [0, 0.2099, 0.0176];      // the head turns on it
const ANCHOR = [0, 0.262, 0.090];      // between the eyes and a little under them

const RIG = `
uniform mat4 uTurn; uniform vec3 uSwing; uniform float uTime; uniform vec4 uJaw; uniform vec2 uPuff;
// The chin follows the jaw; cheeks fill with air.
vec3 speak(vec3 p, vec3 n) {
  float j = smoothstep(0.243, 0.212, p.y) * smoothstep(-0.03, 0.04, p.z);
  p.y -= uJaw.x * 0.0115 * j; p.z -= uJaw.x * 0.0035 * j; p.x += uJaw.y * 0.006 * j; p.z += uJaw.z * 0.004 * j;
  vec3 c = vec3((abs(p.x) - 0.048) / 0.026, (p.y - 0.246) / 0.024, (p.z - 0.055) / 0.040);
  return p + n * (p.x > 0. ? uPuff.x : uPuff.y) * 0.009 * exp(-dot(c, c));
}
`;
const NDC = `
uniform vec2 uPixel;    // one pixel, in clip space
vec4 inked(vec4 clip, vec3 nv, float px) {
  vec2 d = nv.xy; float l = length(d);
  clip.xy += (l > 1e-4 ? d / l : vec2(0.)) * px * uPixel * clip.w;
  return clip;
}
`;
// Everything the styles share about light: how lit a point is, 0 (shadow) to 1.
const LIGHT = `
uniform vec3 uKey; uniform vec4 uRamp; uniform vec3 uTint; uniform float uDot; uniform vec3 uInk; uniform float uExpose; uniform vec2 uOrigin;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f); return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
float soft(float e, float x) { float w = max(fwidth(x), 1e-4) * .75 + uRamp.y; return smoothstep(e - w, e + w, x); }
// A dot screen: how big its dots are follows how much of it is wanted.
float dots(vec2 at, float amount) {
  vec2 q = mat2(.7071, -.7071, .7071, .7071) * at / uDot; q = fract(q) - .5;
  float r = sqrt(amount) * .62; return 1. - smoothstep(r - .7 / uDot, r + .7 / uDot, length(q));
}
float hatch(vec2 at, float amount, float angle) {
  float c = cos(angle), s = sin(angle); vec2 q = mat2(c, -s, s, c) * at / uDot;
  q.y += (noise(q * vec2(.18, .9)) - .5) * .7;
  float w = amount * .55 * (.55 + .8 * noise(q * vec2(.35, 1.) + 7.)); float d = abs(fract(q.y) - .5);
  return smoothstep(w + .8 / uDot, w - .8 / uDot, d) * smoothstep(.02, .16, amount);
}
`;

const col = (hex) => { const n = parseInt(hex.slice(1), 16); return new THREE.Vector3((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255); };
const lum = (v) => v.x * 0.3 + v.y * 0.59 + v.z * 0.11;
const grey = (v, k = 1) => { const l = lum(v); return new THREE.Vector3(mix(v.x, l, k), mix(v.y, l, k), mix(v.z, l, k)); };
const toward = (v, x, y, z, k) => v.clone().lerp(new THREE.Vector3(x, y, z), k);
const times = (v, x, y, z) => new THREE.Vector3(v.x * x, v.y * y, v.z * z);

// ramp: [where light turns to shadow, how soft, a second darker step (0: none), rim]
// ink: line width at 480 px tall; shade: what a colour is multiplied by in shadow.
const LOOK = {
  anime: { ramp: [0.10, 0.012, 0, 0.55], ink: 1.15, mode: 0 },
  manga: { ramp: [0.05, 0.004, 0, 0], ink: 1.7, mode: 1 },
  comic: { ramp: [0.16, 0.006, -0.42, 0.35], ink: 2.1, mode: 2 },
  paint: { ramp: [0.06, 0.085, 0, 0.25], ink: 0.95, mode: 3 },
  sketch: { ramp: [0.14, 0.03, 0, 0], ink: 1.25, mode: 4 },
};

const MODE_LIGHT = `
// k: lit 0-1 before the ramp; base: the colour; dark: that colour in shadow.
vec3 drawn(vec3 base, vec3 dark, float k, float deep) {
  vec2 at = gl_FragCoord.xy - uOrigin;
#if MODE == 0
  return mix(dark, base, soft(uRamp.x, k));
#elif MODE == 1
  float s = 1. - soft(uRamp.x, k);
  float g = dot(base, vec3(.3, .59, .11));
  float tone = max(s * .42, clamp((.86 - g) * 1.15, 0., .82) * step(g, .84));
  vec3 paper = vec3(1.);
  vec3 c = g < .24 ? vec3(.075, .07, .085) + vec3(.0) : mix(paper, uInk, dots(at, tone) * step(.02, tone));
  return c;
#elif MODE == 2
  float lit = soft(uRamp.x, k), half_ = smoothstep(uRamp.x + .55, uRamp.x - .05, k);
  vec3 c = mix(dark, base, lit);
  c = mix(c, mix(base, dark, .85), lit * dots(at, clamp(half_ * .62, 0., .6)));
  return mix(c, dark * .52, 1. - soft(uRamp.z, k + deep * .0));
#elif MODE == 3
  float n = noise(at / uDot * .55) * .5 + noise(at / uDot * 1.7) * .3 + noise(at / uDot * .16) * .55;
  vec3 c = mix(dark, base, smoothstep(uRamp.x - uRamp.y, uRamp.x + uRamp.y, k + (n - .65) * .16));
  // Pigment settles: paler and darker pools, and the grain of the paper.
  c *= 1. + (n - .66) * .10; return c + (noise(at / uDot * 5.) - .5) * .018;
#else
  vec3 paper = vec3(.972, .958, .925);
  float s = 1. - smoothstep(uRamp.x - .12, uRamp.x + .34, k), g = dot(base, vec3(.3, .59, .11));
  float want = clamp(s * s * .56 + (1. - g) * .66 - .17, 0., 1.);
  vec3 wash = mix(paper, base, .34) * (1. - .07 * noise(at / uDot * .4));
  float h = hatch(at, clamp(want * 1.15, 0., 1.), .72), h2 = hatch(at + 31., clamp(want * 1.7 - .85, 0., 1.), -.55);
  return mix(wash, uInk, max(h, h2) * (.62 + .25 * noise(at * .9)));
#endif
}
`;

// flat: how far the face's own bumps are left out of its shading, 0-1. A drawing
// shades a face as one smooth shape.
function headMesh(field, flat, U = 132, V = 96) {
  const pos = [], nor = [], uv = [], cap = [], index = [];
  for (let j = 0; j <= V; j++) for (let i = 0; i <= U; i++) {
    // More points in front, where the outline of the face is read.
    const a0 = (i / U * 2 - 1), az = Math.PI * (a0 + 0.13 * Math.sin(a0 * Math.PI) * -1), el = Math.PI * (j / V - 0.5);
    const d = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)], r = outside(field.head, HEAD_MID, d, 0.19);
    const p = [HEAD_MID[0] + d[0] * r, HEAD_MID[1] + d[1] * r, HEAD_MID[2] + d[2] * r];
    const n = gradient(field.head, ...p, 0.0009), even = [p[0] / 0.0052, (p[1] - 0.285) / 0.0125, (p[2] - 0.004) / 0.0062], l = Math.hypot(...even), f = flat * smooth(0.02, 0.055, p[2]) * smooth(0.198, 0.215, p[1]);
    pos.push(...p); nor.push(...n.map((x, q) => mix(x, even[q] / l, f)));
    uv.push((Math.atan2(p[0], p[2] + 0.004) * FACE_R * 1000 - FACE_BOX.x) / FACE_BOX.size, 1 - (FACE_BOX.y - (p[1] - 0.279) * 1000) / FACE_BOX.size);
    // How far inside the hairline.
    const h = [p[0], p[1] - 0.284, p[2]], hl = Math.hypot(...h);
    cap.push(Math.asin(h[1] / hl) * 180 / Math.PI - hairline(Math.atan2(h[0], h[2]) * 180 / Math.PI));
  }
  for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) { const a = j * (U + 1) + i, b = a + 1, c = a + U + 1, d = c + 1; index.push(a, b, d, a, d, c); }
  return build(pos, nor, index, { uv: [uv, 2], aCap: [cap, 1] });
}

export function build(pos, nor, index, more = {}) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nor), 3));
  for (const k of Object.keys(more)) g.setAttribute(k, new THREE.BufferAttribute(new Float32Array(more[k][0]), more[k][1]));
  g.setIndex(index);
  return g;
}

// The bust, seen from a point in the chest: denser toward the neck.
function bodyMesh(field, top, U = 112, V = 84) {
  const mid = [0, -0.02, -0.008], pos = [], nor = [], follow = [], cloth = [], index = [];
  for (let j = 0; j <= V; j++) for (let i = 0; i <= U; i++) {
    const az = (i / U * 2 - 1) * Math.PI, k = j / V, el = (-35 + 121 * Math.pow(k, 0.62)) * Math.PI / 180;
    const d = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)], r = outside(field, mid, d, 0.42);
    const p = [mid[0] + d[0] * r, mid[1] + d[1] * r, mid[2] + d[2] * r];
    pos.push(...p); nor.push(...gradient(field, ...p, 0.0012)); follow.push(smooth(0.150, 0.225, p[1])); cloth.push(clothAt(top, ...p));
  }
  for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) { const a = j * (U + 1) + i, b = a + 1, c = a + U + 1, d = c + 1; index.push(a, b, d, a, d, c); }
  return build(pos, nor, index, { aFollow: [follow, 1], aCloth: [cloth, 1] });
}

// An ear: a shell, thicker at its rim, hollow in the middle.
function earMesh(U = 22, V = 14) {
  const pos = [], nor = [], index = [], hollow = [];
  for (const s of [1, -1]) {
    const base = pos.length / 3;
    const at = (i, j) => {
      const a = i / U * 2 * Math.PI, q = j / V, y = Math.sin(a), z = Math.cos(a), R = Math.sin(q * Math.PI);
      const long = y > 0 ? 0.0205 : 0.0175, wide = mix(0.0128, 0.0088, smooth(0.3, -1, y));
      const dish = q < 0.5 ? -0.0042 * smooth(0.62, 0.15, R) : 0;
      const o = Math.cos(q * Math.PI) * 0.0052 + dish;             // outward
      return [0.0775 + o + R * z * -0.004 - y * -0.002, 0.2745 + y * R * long, -0.004 - z * R * wide - o * 0.35, R];
    };
    for (let j = 0; j <= V; j++) for (let i = 0; i <= U; i++) {
      const p = at(i, j), A = at(i + 0.01, j), B = at(i, Math.min(V, j + 0.01)), C = at(i, Math.max(0, j - 0.01));
      const u = [A[0] - p[0], A[1] - p[1], A[2] - p[2]], v = [B[0] - C[0], B[1] - C[1], B[2] - C[2]];
      let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const l = Math.hypot(...n), up = j < V / 2 ? 1 : -1;
      n = l < 1e-12 ? [up, 0, 0] : n.map((x) => x / l);
      if (n[0] * up < 0 && Math.abs(n[0]) > 0.5) n = n.map((x) => -x);
      pos.push(p[0] * s, p[1], p[2]); nor.push(n[0] * s, n[1], n[2]); hollow.push(j < V / 2 ? smooth(0.75, 0.35, p[3]) : 0);
    }
    for (let j = 0; j < V; j++) for (let i = 0; i < U; i++) { const a = base + j * (U + 1) + i, b = a + 1, c = a + U + 1, d = c + 1; if (s > 0) index.push(a, c, b, b, c, d); else index.push(a, b, c, b, d, c); }
  }
  return build(pos, nor, index, { aHollow: [hollow, 1] });
}

// r: a whole recipe (recipe.js) of one of the drawn styles; opts: { shapeNames,
// headOnly } → the same object as createHead() of gnm-head.js
export function createToonHead(r, opts) {
  const mine = takeStage();
  const look = LOOK[r.style] || LOOK.anime, mono = r.style === 'manga', pencil = r.style === 'sketch', soft = r.style === 'paint';
  const trash = [], own = (x) => { trash.push(x); return x; };

  const field = headField(Object.assign({}, r, { adult: r.age })), body = bodyField({ shoulders: r.shoulders, neck: r.neck });
  const root = new THREE.Group();
  const uni = {
    uTurn: { value: new THREE.Matrix4() }, uSwing: { value: new THREE.Vector3() }, uTime: { value: 0 }, uJaw: { value: new THREE.Vector4() }, uPuff: { value: new THREE.Vector2() },
    uPixel: { value: new THREE.Vector2() }, uKey: { value: seenKey }, uRamp: { value: new THREE.Vector4(...look.ramp) }, uTint: { value: new THREE.Vector3(1, 1, 1) }, uDot: { value: 5 }, uExpose: { value: 1 }, uOrigin: { value: new THREE.Vector2() }, uLine: { value: 1 }, uShift: { value: new THREE.Vector3() },
  };

  // --- Colours, and each one in shadow ---
  const skin = col(r.skin), hair = col(r.hair), tips = col(r.tips), wear = col(r.wear), wear2 = col(r.wear2);
  const L = lum(skin);
  const skinDark = mono || pencil ? skin : soft ? times(skin, 0.90, 0.76, 0.74) : r.style === 'comic' ? times(skin, 0.80, 0.60, 0.58) : times(skin, mix(0.80, 0.93, L), mix(0.62, 0.74, L), mix(0.66, 0.78, L));
  const shadeOf = (v) => (r.style === 'comic' ? times(v, 0.56, 0.50, 0.62) : soft ? times(v, 0.74, 0.70, 0.78) : times(v, 0.66, 0.58, 0.74));
  const hairOf = (v) => (mono ? grey(v) : v);
  const ink = mono ? new THREE.Vector3(0.06, 0.055, 0.075) : pencil ? new THREE.Vector3(0.24, 0.22, 0.26) : r.style === 'comic' ? new THREE.Vector3(0.075, 0.05, 0.085) : null;
  const inkOf = (v) => ink || (soft ? toward(times(v, 0.42, 0.34, 0.36), 0.22, 0.14, 0.14, 0.35) : toward(times(v, 0.36, 0.26, 0.34), 0.13, 0.06, 0.14, 0.45));
  uni.uInk = { value: ink || new THREE.Vector3(0.13, 0.06, 0.14) };

  const defines = { MODE: look.mode };
  const shader = (vert, frag, more, extra = {}) => own(new THREE.ShaderMaterial(Object.assign({ defines, uniforms: Object.assign({}, uni, more), vertexShader: RIG + NDC + vert, fragmentShader: LIGHT + MODE_LIGHT + frag, toneMapped: false }, extra)));
  const end = 'gl_FragColor = vec4(clamp(c * uTint * uExpose, 0., 1.), 1.);';
  const mesh = (geo, mat, order) => { const m = new THREE.Mesh(geo, mat); m.frustumCulled = false; m.renderOrder = order; root.add(m); return m; };
  const write = (ref) => ({ stencilWrite: true, stencilRef: ref, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp });

  // --- The head ---
  const face = createFace(r);
  const tex = own(new THREE.CanvasTexture(face.canvas));
  tex.premultiplyAlpha = true; tex.colorSpace = THREE.NoColorSpace; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.anisotropy = 4;
  const grown = growHair({ skull: field.skull, body: opts.headOnly ? null : body, mid: HEAD_MID }, { style: r.hairStyle, length: r.length, volume: r.volume, curl: r.curl, fringe: r.fringe, seed: r.seed });
  const headGeo = own(headMesh(field, r.style === 'comic' ? 0.45 : 0.88));
  const headVert = 'attribute float aCap; varying vec3 vN; varying vec2 vUv; varying float vCap; varying vec3 vP; varying vec3 vV;\n#ifndef PUSH\n#define PUSH 0.\n#endif\nuniform vec3 uShift; uniform float uLine;\nvoid main() { vec3 p = speak(position, normal); vP = position; vUv = uv; vCap = aCap; vec4 w = modelViewMatrix * (uTurn * vec4(p, 1.)); vN = normalize(mat3(modelViewMatrix) * mat3(uTurn) * normal); vV = normalize(-w.xyz); gl_Position = projectionMatrix * w; }';
  const skinU = { uSkin: { value: skin }, uSkinDark: { value: skinDark }, uHair: { value: hairOf(shadeOf(hair).lerp(hair, 0.72)) }, uHairDark: { value: hairOf(shadeOf(hair)) }, uCapOn: { value: grown.cap }, uFace: { value: tex } };
  mesh(headGeo, shader(headVert, `
    uniform vec3 uSkin, uSkinDark, uHair, uHairDark; uniform float uCapOn; uniform sampler2D uFace;
    varying vec3 vN; varying vec2 vUv; varying float vCap; varying vec3 vP; varying vec3 vV;
    void main() {
      vec3 n = normalize(vN); float k = dot(n, uKey);
      // The face proper stays lit: a cartoonist keeps the light's edge off it.
      float front = smoothstep(.055, .085, vP.z) * smoothstep(.215, .235, vP.y);
      k = mix(k, k * .55 + .38, front * .8);
      vec3 c = drawn(uSkin, uSkinDark, k, 0.);
      #if MODE == 0 || MODE == 3
      c = mix(c, c * vec3(1.03, .93, .92), .5 * (1. - abs(dot(n, vV))));
      c += vec3(.10, .09, .10) * smoothstep(.62, .95, 1. - abs(dot(n, vV))) * smoothstep(.0, .5, -n.x + .2) * uRamp.w;
      #endif
      if (vUv.x > 0. && vUv.x < 1. && vUv.y > 0. && vUv.y < 1. && vP.z > .0) {
        vec4 f = texture2D(uFace, vUv);
        #if MODE == 0 || MODE == 2 || MODE == 3
        f.rgb *= mix(vec3(.86, .80, .88), vec3(1.), smoothstep(uRamp.x - .1, uRamp.x + .1, k));
        #endif
        c = c * (1. - f.a) + f.rgb;
      }
      float lined = (noise(vec2(atan(vP.x, vP.z) * 34., 3.)) - .5) * 5.;
      c = mix(c, drawn(uHair, uHairDark, dot(n, uKey) - .05, 0.), smoothstep(-.6, .9, vCap + lined) * uCapOn);
      ${end}
    }`, skinU, write(1)), 3);
  const earGeo = own(earMesh());
  mesh(earGeo, shader('attribute float aHollow; varying vec3 vN; varying float vH; void main() { vH = aHollow; vec4 w = modelViewMatrix * (uTurn * vec4(position, 1.)); vN = normalize(mat3(modelViewMatrix) * mat3(uTurn) * normal); gl_Position = projectionMatrix * w; }',
    `uniform vec3 uSkin, uSkinDark; varying vec3 vN; varying float vH; void main() { float k = dot(normalize(vN), uKey); vec3 c = drawn(uSkin, uSkinDark, k * .7 + .12 - vH * .55, 0.); ${end} }`, skinU, write(1)), 3);

  // --- Ink: the same shapes, a little larger, seen from behind ---
  const thick = look.ink;
  const HAIR_MOVE = `
    p += uSwing * aFree.x * (.8 + .4 * aLock.w) + vec3(sin(uTime * 1.3 + aLock.w * 9. + p.y * 22.), 0., cos(uTime * 1.05 + aLock.w * 7. + p.y * 18.)) * .0016 * aFree.x;`;

  const inkOn = (geo, kind, colour, width, order) => mesh(geo, inkShader(kind, colour, width), order);
  function inkShader(kind, colour, width) {
    const attrs = { body: 'attribute float aFollow;', hair: 'attribute vec2 aFree; attribute vec4 aLock;' }[kind] || '';
    return shader(`${attrs}
    uniform float uLine, uWide; uniform vec3 uKeyV;
    float h1(float x) { return fract(sin(x * 127.1) * 43758.5453); }
    void main() {
      vec3 p = position; float w = uWide * uLine;
      ${kind === 'head' ? 'p = speak(p, normal);' : ''}
      ${kind === 'hair' ? HAIR_MOVE + ' w *= mix(1.1, .30, aLock.y * aLock.y) * mix(.75, 1.15, aLock.w);' : ''}
      vec3 q = (uTurn * vec4(p, 1.)).xyz; vec3 n = mat3(uTurn) * normal;
      ${kind === 'body' ? 'q = mix(p, q, aFollow); n = mix(normal, n, aFollow);' : ''}
      ${kind === 'hair' ? 'q = mix(p, q, aFree.y);' : ''}
      vec4 clip = projectionMatrix * modelViewMatrix * vec4(q, 1.); vec3 nv = normalize(mat3(modelViewMatrix) * n);
      // Thicker away from the light, as a pen presses.
      w *= mix(.7, 1.3, smoothstep(.7, -.7, dot(nv, uKeyV)));
      ${pencil ? 'float f = floor(uTime * 4.); w *= .6 + .9 * h1(floor(position.y * 240.) + f * 3.); nv.xy += (vec2(h1(floor(position.x * 91.) + f), h1(floor(position.y * 87.) + f)) - .5) * .7;' : ''}
      gl_Position = inked(clip, nv, w);
    }`, `uniform vec3 uColour; void main() { vec3 c = uColour; ${end} }`, { uColour: { value: colour }, uWide: { value: width }, uKeyV: { value: KEY_DIR.clone().normalize() } }, { side: THREE.BackSide });
  }
  inkOn(headGeo, 'head', inkOf(skin), thick, 4);
  inkOn(earGeo, 'plain', inkOf(skin), thick * 0.8, 4);

  // --- The bust ---
  if (!opts.headOnly) {
    const bodyGeo = own(bodyMesh(body, r.top));
    const cloth = dressBody(r, { ink: uni.uInk.value });
    const ct = own(new THREE.CanvasTexture(cloth.canvas));
    ct.colorSpace = THREE.NoColorSpace; ct.minFilter = THREE.LinearMipmapLinearFilter; ct.anisotropy = 4;
    const bodyVert = 'attribute float aFollow; attribute float aCloth; varying float vCloth; varying vec3 vN; varying vec3 vP; void main() { vP = position; vCloth = aCloth; vec3 q = mix(position, (uTurn * vec4(position, 1.)).xyz, aFollow); vec4 w = modelViewMatrix * vec4(q, 1.); vN = normalize(mat3(modelViewMatrix) * mix(normal, mat3(uTurn) * normal, aFollow)); gl_Position = projectionMatrix * w; }';
    const wearU = { uSkin: { value: skin }, uSkinDark: { value: skinDark }, uCloth: { value: ct }, uShade: { value: mono || pencil ? new THREE.Vector3(1, 1, 1) : shadeOf(new THREE.Vector3(1, 1, 1)) } };
    mesh(bodyGeo, shader(bodyVert, `
      uniform vec3 uSkin, uSkinDark, uShade; uniform sampler2D uCloth; varying float vCloth; varying vec3 vN; varying vec3 vP;
      void main() {
        vec3 n = normalize(vN); float k = dot(n, uKey);
        vec3 t = texture2D(uCloth, vec2(vP.x / .5 + .5, (vP.y + .2) / .5)).rgb;
        if (vP.z < -.01) t = texture2D(uCloth, vec2(.93, .5)).rgb;
        vec3 a = drawn(uSkin, uSkinDark, k - .1, 0.), b = drawn(t, t * uShade, k, 0.);
        vec3 c = mix(a, b, smoothstep(-.4, .4, vCloth));
        ${end}
      }`, wearU, write(2)), 0);
    inkOn(bodyGeo, 'body', mono || ink ? inkOf(skin) : inkOf(wear), thick, 1);
    // Collars, hoods: solids of their own.
    for (const part of collarParts(r, body)) {
      const g = own(part.geo), base = part.colour === 2 ? wear2 : wear;
      mesh(g, shader(bodyVert, `uniform vec3 uBase, uDark; varying vec3 vN; varying vec3 vP; void main() { float k = dot(normalize(vN) * (gl_FrontFacing ? 1. : -1.), uKey); vec3 c = drawn(uBase, uDark, gl_FrontFacing ? k : -.3, 0.); ${end} }`, { uBase: { value: base }, uDark: { value: shadeOf(base) } }, { side: THREE.DoubleSide, ...write(3) }), 0);
      inkOn(g, 'body', inkOf(base), thick, 1);
    }
    // The head's shadow on the neck and the clothes: the head again, lower and
    // to the side away from the light, kept to them by the stencil.
    const cast = (ref) => mesh(headGeo, shader(headVert.replace('vec4 w = modelViewMatrix * (uTurn * vec4(p, 1.));', 'vec4 w = modelViewMatrix * (uTurn * vec4(p, 1.)); w.xyz += vec3(.010, -.030, .06);'),
      `uniform vec3 uCast; void main() { ${mono ? `vec3 c = mix(vec3(1.), uInk, dots(gl_FragCoord.xy - uOrigin, .45));` : 'vec3 c = uCast;'} gl_FragColor = vec4(c, 1.); }`, { uCast: { value: ref === 2 ? new THREE.Vector3(skinDark.x / skin.x, skinDark.y / skin.y, skinDark.z / skin.z).multiplyScalar(pencil ? 0.8 : 1) : shadeOf(new THREE.Vector3(1, 1, 1)) } },
      { depthWrite: false, depthTest: false, blending: THREE.CustomBlending, blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor, stencilWrite: true, stencilRef: ref, stencilFunc: THREE.EqualStencilFunc, stencilZPass: THREE.ZeroStencilOp }), 2);
    cast(2); cast(3);
  }

  // --- Hair ---
  const swing = createSwing();
  if (grown.locks.length) {
    const hairGeo = own(hairGeometry(grown.locks, { ring: 8, skull: field.skull, mould: soft ? 0.66 : 0.58 }));
    const hairVert = (shift) => `attribute vec3 aTangent; attribute vec4 aLock; attribute vec2 aFree; varying vec3 vN; varying vec3 vT; varying vec4 vLock; varying vec3 vP; varying vec3 vV; varying vec3 vRest;
      void main() { vec3 p = position; vLock = aLock; vP = position; vRest = normalize(position - vec3(0., .300, -.012)); ${HAIR_MOVE}
        vec3 q = mix(p, (uTurn * vec4(p, 1.)).xyz, aFree.y); vec4 w = modelViewMatrix * vec4(q, 1.); mat3 m = mat3(modelViewMatrix) * mat3(uTurn);
        vN = normalize(m * normal); vT = normalize(m * aTangent); vV = normalize(-w.xyz); ${shift} gl_Position = projectionMatrix * w; }`;
    const hd = hairOf(hair), td = hairOf(tips), li = lum(hd);
    const shine = mono ? new THREE.Vector3(1, 1, 1) : toward(toward(hd, 1, 1, 1, mix(0.34, 0.62, li)), 1, 0.92, 0.86, 0.18);
    const hairU = { uA: { value: hd }, uB: { value: td }, uAd: { value: shadeOf(hd) }, uBd: { value: shadeOf(td) }, uShine: { value: shine }, uMix: { value: r.tipsMix }, uGloss: { value: ({ afro: 0, locs: 0.35, ringlets: 0.45, curls: 0.35 }[r.hairStyle] ?? 1) * (soft ? 0.5 : 1) } };
    mesh(hairGeo, shader(hairVert(''), `
      uniform vec3 uA, uB, uAd, uBd, uShine; uniform float uMix, uGloss; varying vec3 vN; varying vec3 vT; varying vec4 vLock; varying vec3 vP; varying vec3 vV; varying vec3 vRest;
      void main() {
        vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n;
        float k = dot(n, uKey);
        float t = smoothstep(1. - uMix * 1.15, 1.25 - uMix * .9, vLock.y + (vLock.w - .5) * .22) * step(.01, uMix);
        vec3 base = mix(uA, uB, t) * vLock.z, dark = mix(uAd, uBd, t) * vLock.z;
        float strand = noise(vec2(vLock.x * 5. + vLock.w * 40., vLock.y * 2.));
        vec3 c;
        #if MODE == 1
          float g = dot(base, vec3(.3, .59, .11));
          // Black hair is ink with light combed out of it; fair hair is paper with a few lines.
          float along = dot(normalize(vRest), normalize(vec3(-.35, .72, .62)));
          float band = smoothstep(.030, .0, abs(along - .845 - (strand - .5) * .10 - (vLock.w - .5) * .05) - .012 * uGloss) * uGloss;
          if (g < .34) { c = vec3(.07, .065, .085); c = mix(c, vec3(1.), band * smoothstep(-.1, .25, k)); c = mix(c, vec3(.42), .0); }
          else c = drawn(vec3(g), vec3(g), k + .05, 0.);
        #else
          c = drawn(base, dark, k + (strand - .5) * .16 - .02, 0.);
          // The ring of light round the head, broken by the locks.
          float along = dot(normalize(vRest), normalize(vec3(-.30, .74, .60)));
          float edge = abs(along - .835 - (strand - .5) * .075 - (vLock.w - .5) * .07);
          #if MODE == 0
          float band = smoothstep(.004, -.004, edge - .030 * (1. - .6 * abs(vLock.x))) * smoothstep(-.05, .1, k);
          c = mix(c, uShine * vLock.z, band * uGloss * .88);
          c = mix(c, mix(base, uShine, .28), smoothstep(.35, .8, k) * .5);
          float rim = smoothstep(.55, .80, 1. - abs(dot(n, vV))) * smoothstep(.1, .5, n.x * .8 + n.y * .5);
          c = mix(c, mix(base, vec3(.86, .92, 1.), .5), rim * uRamp.w * .75);
          #elif MODE == 2
          float band = smoothstep(.004, -.004, edge - .026 * (1. - .7 * abs(vLock.x))) * smoothstep(-.02, .1, k);
          c = mix(c, uShine, band * uGloss);
          #elif MODE == 3
          c = mix(c, mix(base, uShine, .55), smoothstep(.07, .0, edge) * uGloss * .6 * smoothstep(-.1, .3, k));
          c *= 1. + (strand - .5) * .10;
          #else
          c = mix(c, vec3(.972, .958, .925), smoothstep(.05, .01, edge) * uGloss * .75);
          #endif
        #endif
        ${end}
      }`, hairU, { side: THREE.DoubleSide }), 6);
    // Its shadow on the face.
    mesh(hairGeo, shader(hairVert('w.xyz += vec3(.0045, -.0085, .004);'), `uniform vec3 uCast; varying vec4 vLock; void main() { ${mono ? 'vec3 c = mix(vec3(1.), uInk, dots(gl_FragCoord.xy - uOrigin, .40));' : 'vec3 c = uCast;'} gl_FragColor = vec4(c, 1.); }`,
      { uCast: { value: pencil ? new THREE.Vector3(0.80, 0.80, 0.82) : new THREE.Vector3(skinDark.x / skin.x, skinDark.y / skin.y, skinDark.z / skin.z).lerp(new THREE.Vector3(1, 1, 1), soft ? 0.3 : 0.1) } },
      { side: THREE.DoubleSide, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor, stencilWrite: true, stencilRef: 1, stencilFunc: THREE.EqualStencilFunc, stencilZPass: THREE.ZeroStencilOp }), 5);
    inkOn(hairGeo, 'hair', mono && li < 0.34 ? new THREE.Vector3(0.34, 0.33, 0.36) : inkOf(hd), thick * (mono && li < 0.34 ? 0.55 : 0.85), 7);
    // Eyes and brows are seen through a fringe: a drawing never hides them.
    if (!pencil) mesh(headGeo, shader(headVert, 'uniform sampler2D uFace; varying vec2 vUv; varying vec3 vP; void main() { if (vP.z < .02 || vP.y < .262) discard; vec4 f = texture2D(uFace, vUv); gl_FragColor = vec4(f.rgb, f.a) * .42; }', { uFace: { value: tex } },
      { depthFunc: THREE.GreaterDepth, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor }), 8);
  }

  // --- What it wears on its head: glasses, a headset, ears... ---
  const wornVert = 'varying vec3 vN; varying vec3 vP; varying vec3 vV; void main() { vP = position; vec4 w = modelViewMatrix * (uTurn * vec4(position, 1.)); vN = normalize(mat3(modelViewMatrix) * mat3(uTurn) * normal); vV = normalize(-w.xyz); gl_Position = projectionMatrix * w; }';
  for (const part of props(r, { field: field.head, skull: field.skull, eyes: [0.034 + (r.eyeGap - 0.5) * 0.007, 0.2765, 0.0905], mid: HEAD_MID, ties: grown.ties, cover: grown.cover })) {
    const g = own(part.geo), base = col(part.colour);
    if (part.glass) {
      mesh(g, shader(wornVert, `uniform vec3 uBase; uniform float uAlpha; varying vec3 vP; varying vec3 vN; void main() { float s = smoothstep(.0035, .0025, abs(fract((vP.x * .8 + vP.y) * 16.) - .5) * .06 - .008); vec3 c = mix(uBase, vec3(1.), s * .55); float a = max(uAlpha, s * .30); gl_FragColor = vec4(c * uTint * uExpose * a, a); }`, { uBase: { value: base }, uAlpha: { value: part.glass } },
        { side: THREE.DoubleSide, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor }), 9);
      continue;
    }
    mesh(g, shader(wornVert, `uniform vec3 uBase, uDark; varying vec3 vN; varying vec3 vV; void main() { vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n; float k = dot(n, uKey); vec3 c = drawn(uBase, uDark, k, 0.);
      #if MODE == 0 || MODE == 2
      c = mix(c, mix(uBase, vec3(1.), .55), smoothstep(.93, .96, dot(normalize(reflect(-uKey, n)), vV)) * ${part.dull ? '0.' : '1.'});
      #endif
      ${end} }`, { uBase: { value: base }, uDark: { value: shadeOf(base) } }, { side: THREE.DoubleSide }), 8);
    if (!part.bare) inkOn(g, 'plain', inkOf(base), thick * 0.8, 8);
  }

  // --- Drawing ---
  const turn = new THREE.Quaternion(), J = new THREE.Vector3(...NECK), v = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1);
  let hands = null, handsAsked = false, disposed = false;

  function pose(st) {
    turn.set(st.q[0], st.q[1], st.q[2], st.q[3]);
    uni.uTurn.value.compose(v.copy(J).negate().applyQuaternion(turn).add(J), turn, one);
    const s = st.shape, out = clamp(s('tongueOut') || 0);
    uni.uJaw.value.set(Math.max(clamp(s('jawOpen') * 1.15) * (1 - 0.7 * s('mouthClose')), 0.3 * out), s('jawLeft') - s('jawRight'), s('jawForward'), 0);
    uni.uPuff.value.set(s('cheekPuff') + 0.18 * s('mouthSmileLeft'), s('cheekPuff') + 0.18 * s('mouthSmileRight'));
    const now = (st.time === undefined ? performance.now() : st.time) / 1000;
    uni.uTime.value = now % 1000;
    uni.uSwing.value.copy(swing.push(st.q, st.over ? 0 : st.t[0] / 250, st.over ? 0 : st.t[1] / 250, 0, now));
    face.draw(st);
    tex.needsUpdate = true;
  }

  return {
    look: { style: r.style, hair: r.hairStyle },
    draw(ctx, w, h, st) {
      if (disposed || mine.lost || !live(mine)) return false;
      pose(st);
      // Over a real head it is drawn larger: a drawn chin is higher and narrower.
      const framed = st.over ? { ...st, over: { ...st.over, scale: st.over.scale * 1.15 } } : st;
      const { scale, dist } = frameHead(mine, root, framed, w, h, { neck: NECK, origin: [ANCHOR[0], ANCHOR[1], ANCHOR[2] - 0.025], turn });
      // Lines and dots are the picture's, not the head's: as thick on a small
      // tile as they look on a large one.
      const tall = st.over ? st.over.view[1] * (h / st.over.view[5]) * 0.6 : h;
      uni.uPixel.value.set(2 / w, 2 / h);
      uni.uLine.value = clamp(tall / 460, 0.55, 4);
      uni.uDot.value = Math.max(2.6, tall / 105);
      const L2 = st.light;
      uni.uExpose.value = L2 ? clamp(L2.exposure ** 0.4, 0.5, 1.15) : 1;
      uni.uTint.value.set(1, 1, 1);
      if (L2) uni.uTint.value.lerp(v.set(...L2.tint), 0.55);
      const others = [];
      if (st.hands && st.hands.length) {
        if (hands) {
          hands.place(st.hands, { head: handsFrom(root, scale, { neck: NECK, anchor: ANCHOR, turn }), t: st.t, dist, scale, camera: mine.camera.position });
          hands.root.visible = true;
          others.push(hands.root);
        } else if (!handsAsked) {
          handsAsked = true;
          loadHand().then((shape) => {
            if (disposed) return;
            const tone = (x) => new THREE.Color().setRGB(x.x, x.y, x.z, THREE.SRGBColorSpace);
            hands = createHands(shape, { skin: tone(skin), flush: tone(skin), shirt: tone(wear), toon: { shader, end, skin, skinDark, wear, wearDark: shadeOf(wear), ink: inkOf(skin), inkWear: inkOf(wear), width: thick } });
          }).catch((err) => console.warn('[Avatar] 3D hands unavailable:', err && err.message ? err.message : err));
        }
      }
      if (st.around) walkRound(mine, st.around);
      paint(mine, ctx, w, h, { root, others, scale, shadows: false, light: null });
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (hands) hands.dispose();
      trash.forEach((x) => x.dispose());
      dropStage();
    },
  };
}
