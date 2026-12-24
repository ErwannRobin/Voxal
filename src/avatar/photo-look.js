// How a photo head is drawn in each of its styles: the shape it is given, what lights
// it, its eyes and its ink. The picture itself is drawn over on the sender's device
// (photo-style.js). docs/avatar-lookalike.md
import * as THREE from '../assets/three/three.min.js';
import { KEY_DIR } from './stage.js';
import { smooth } from './shape.js';

// flat: a drawing, lit by nothing but its own rule (see FLAT); ink: the width of its
// outline, metres; film: how far toward an animated film's face, eyes: eyeSize there;
// more: a likeness is what sets a face apart, and a drawing shows more of it; glow: how
// much of the picture shows whatever the light (else lit like stone); glasses: drawn
// ones, where the style's face has none left; iris: a colour of its own
export const LOOKS = {
  natural: { glow: 0.5 },
  film: { glow: 0.42, film: 0.62, eyes: 0.30, more: 1.05 },
  comic: { flat: 'comic', ink: 0.0011, more: 1.15 },
  manga: { flat: 'manga', ink: 0.0010, more: 1.10, film: 0.32, eyes: 0.4, white: '#ffffff', iris: '#1a181d', cloth: 'grey' },
  clear: { flat: 'plain', ink: 0.00085, more: 1.15, eye: 'dot', glasses: true },
  yellow: { flat: 'plain', ink: 0.0013, more: 1.1, eye: 'ball', glasses: true, skin: '#ffd62e' },
  blue: { glow: 0.45, film: 0.45, eyes: 0.15, more: 1.05, iris: '#e8a81c', ears: true, skin: '#3a76ba' },
  paint: { flat: 'soft', ink: 0, more: 1.08 },
  sketch: { flat: 'sketch', ink: 0.0006, line: '#3a363e', more: 1.12, white: '#faf6ec', cloth: 'paper' },
  pop: { flat: 'pop', ink: 0.0012, line: '#28105c', more: 1.12, white: '#fff3df', iris: '#28105c', cloth: '#19b8c9' },
  statue: { stone: true, more: 1.05, cloth: '#aaa59b', skin: '#e6e1d8' },
};
export const lookOf = (style) => LOOKS[style] || LOOKS.natural;

// Each kind of drawing's shade: `c` is the colour, `l` how much it faces the light (-1
// to 1), `at` the place on the screen in units of the picture's own dots.
const FLAT = {
  comic: `float d = 1.0 - smoothstep(-0.02, 0.05, l - 0.02); vec2 g = fract(at) - 0.5; float dots = 1.0 - smoothstep(-0.10, 0.10, length(g) - 0.46 * smoothstep(0.42, 0.02, l));
    c *= mix(vec3(1.0), vec3(0.80, 0.66, 0.70), dots * vxShade); c *= mix(vec3(1.0), vec3(0.72, 0.60, 0.72), d * vxShade * 0.8);`,
  // Greys are printed as dots of ink, black and white are what they are.
  manga: `float v = dot(c, vec3(0.3, 0.59, 0.11)); v = pow(v, 0.4545); v = min(v, mix(1.0, 0.66, (1.0 - smoothstep(-0.12, -0.04, l)) * vxShade)); float r = sqrt(max(0.0, 1.0 - v) * 0.36);
    float dot0 = 1.0 - smoothstep(-0.09, 0.09, length(fract(at * 1.25) - 0.5) - r); c = vec3(v > 0.88 ? 1.0 : v < 0.30 ? pow(v, 2.2) : mix(1.0, 0.012, dot0));`,
  plain: `c *= mix(vec3(1.0), vec3(0.94, 0.86, 0.80), (1.0 - smoothstep(-0.02, 0.02, l + 0.10)) * vxShade);`,
  soft: `c *= mix(vec3(0.62, 0.60, 0.72), vec3(1.10, 1.06, 1.0), smoothstep(-0.5, 0.8, l) * vxShade + 0.75 * (1.0 - vxShade));`,
  // Hatched one way in the half shade, both ways in the dark.
  sketch: `float v = pow(dot(c, vec3(0.3, 0.59, 0.11)), 0.4545) - 0.16 * (1.0 - smoothstep(-0.25, 0.25, l)) * vxShade; vec2 w = at * 1.5 + 0.18 * sin(at.yx * 0.7);
    float a = abs(fract(w.x) - 0.5) * 2.0, b = abs(fract(w.y * 0.9 + w.x * 0.35) - 0.5) * 2.0, k = 0.62 * smoothstep(0.30, 0.80, a) * (1.0 - smoothstep(0.62, 0.92, v)) + 0.55 * smoothstep(0.35, 0.85, b) * (1.0 - smoothstep(0.42, 0.70, v));
    c = mix(mix(c, vec3(0.93, 0.90, 0.82), 0.40 * smoothstep(0.30, 0.60, v)), vec3(0.045, 0.040, 0.052), min(k, 0.9));`,
  pop: `vec2 g = fract(at * 0.85) - 0.5; c = mix(c, c * vec3(0.86, 0.34, 0.62), (1.0 - smoothstep(-0.08, 0.08, length(g) - 0.5 * smoothstep(0.50, -0.10, l))) * vxShade);`,
};

// The materials of a drawing, for whatever the head is made of. size: { value: how many
// of its canvas's pixels one printed dot takes }, set at every draw.
export function drawnStuff(look, size) {
  const key = KEY_DIR.clone().normalize();
  // o: MeshBasicMaterial's own, shade: 0-1, how much of the style's shadows it takes, hair: it
  // swings, scalp: { hair: a colour, cap: 0-1 }: that much of it above the hairline (vxOver)
  function stuff({ shade = 1, rig = false, hair = false, shine = 0, scalp = null, ...o }) {
    const mat = new THREE.MeshBasicMaterial({ toneMapped: false, ...o });
    if (rig) mat.defines = hair ? { VX_RIG: 1, VX_HAIR: 1 } : { VX_RIG: 1 };
    if (scalp) mat.defines = { ...mat.defines, VX_SCALP: 1 };
    mat.userData.kind = 'flat-' + look.flat;
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, { vxKeyDir: { value: key }, vxDot: size, vxShade: { value: shade }, vxShine: { value: shine } }, scalp && { vxHairC: { value: scalp.hair }, vxCap: { value: scalp.cap } });
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vVxN;' + SCALP).replace('#include <begin_vertex>', `#include <begin_vertex>
        ${TURNED} vVxN = normalMatrix * vxNn;
        #ifdef VX_SCALP
          vVxCap = vxOver;
        #endif`);
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vVxN; uniform vec3 vxKeyDir; uniform float vxDot, vxShade, vxShine;' + SCALP.replace(/attribute[^;]*;/, 'uniform vec3 vxHairC; uniform float vxCap;'))
        .replace('#include <opaque_fragment>', `{
          vec3 n = normalize(vVxN) * (gl_FrontFacing ? 1.0 : -1.0), c = outgoingLight; float l = dot(n, vxKeyDir);
          #ifdef VX_SCALP
            c = mix(c, vxHairC, smoothstep(-1.0, 1.0, vVxCap) * min(vxCap, 1.0));
          #endif
          vec2 at = mat2(0.7071, -0.7071, 0.7071, 0.7071) * gl_FragCoord.xy / vxDot;
          ${FLAT[look.flat]}
          c = mix(c, vec3(1.0), vxShine * smoothstep(0.955, 0.965, dot(n, normalize(vxKeyDir + vec3(0.0, 0.0, 1.0)))));
          outgoingLight = c; }
        #include <opaque_fragment>`);
    };
    mat.customProgramCacheKey = () => mat.userData.kind;
    return mat;
  }
  // The outline: the same surface, a little larger, seen from inside.
  function hull({ rig = false, hair = false, wide = 1 } = {}) {
    const mat = new THREE.MeshBasicMaterial({ color: look.line || '#17121a', side: THREE.BackSide, toneMapped: false });
    if (rig) mat.defines = hair ? { VX_RIG: 1, VX_HAIR: 1 } : { VX_RIG: 1 };
    mat.userData.kind = 'hull';
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.vxInk = { value: look.ink * wide };
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nuniform float vxInk;').replace('#include <begin_vertex>', `#include <begin_vertex>
        ${TURNED} transformed += normalize(vxNn + 1e-9) * vxInk;`);
    };
    mat.customProgramCacheKey = () => 'hull';
    return mat;
  }
  return { stuff, hull: look.ink ? hull : null, look };
}
const SCALP = '\n#ifdef VX_SCALP\nattribute float vxOver; varying float vVxCap;\n#endif\n';
const TURNED = `vec3 vxNn = normal;
        #ifdef VX_RIG
          vxNn = mix(normal, mat3(vxTurn) * normal, aFree.y);
        #endif
        `;

// Ears that stand out and end in a point, a broad and low nose: in place.
export function moonShape(base, cls, SKIN) {
  for (let i = 0; i < cls.length; i++) {
    if (cls[i] !== SKIN) continue;
    const p = 3 * i, x = base[p], y = base[p + 1], z = base[p + 2], s = Math.sign(x), out = smooth(0.0715, 0.081, Math.abs(x)) * smooth(0.232, 0.250, y) * smooth(0.345, 0.335, y) * smooth(0.04, 0.02, z);
    if (out) { const up = smooth(0.255, 0.335, y); base[p] += s * out * (0.007 + 0.034 * up * up); base[p + 1] += out * 0.034 * up * up; base[p + 2] -= out * (0.004 + 0.012 * up * up); }
    const nose = Math.exp(-((x / 0.024) ** 2) - ((y - 0.268) / 0.024) ** 2) * smooth(0.080, 0.105, z);
    base[p] *= 1 + 0.16 * nose; base[p + 2] -= 0.22 * nose * Math.max(0, z - 0.104);
    const bridge = Math.exp(-((x / 0.014) ** 2) - ((y - 0.300) / 0.018) ** 2) * smooth(0.080, 0.100, z);
    base[p] *= 1 + 0.35 * bridge;
  }
}

// Two large round eyes in front of the face, with lids of its skin. eyes: the eyes' own
// places, front(x, y): how far forward the face goes there
// → { root, move(st, turn), dispose() }
export function ballEyes(eyes, front, { stuff, hull }, skin) {
  const R = 0.0235, root = new THREE.Group(), trash = [], own = (x) => { trash.push(x); return x; }, sides = [];
  const ball = own(new THREE.SphereGeometry(R, 32, 24)), dot = own(new THREE.CircleGeometry(R * 0.20, 20)), lid = own(new THREE.SphereGeometry(R * 1.045, 32, 12, 0, 2 * Math.PI, 0, Math.PI / 2));
  const white = own(stuff({ color: '#ffffff', shade: 0 })), black = own(stuff({ color: '#17121a', shade: 0 })), cover = own(stuff({ color: skin, shade: 1, side: THREE.DoubleSide })), line = hull ? own(hull()) : null, edge = hull ? own(hull({ wide: 0.8 })) : null;
  eyes.forEach((e, k) => {
    const x = Math.sign(e[0]) * (R * 1.0), y = e[1] - 0.001, g = new THREE.Group(), turner = new THREE.Group(), up = new THREE.Mesh(lid, cover), low = new THREE.Mesh(lid, cover);
    g.position.set(x, y, front(x, y) - R * 0.15);
    const pupil = new THREE.Mesh(dot, black);
    pupil.position.z = R * 1.012;
    turner.add(pupil);
    g.add(new THREE.Mesh(ball, white), turner, up, low);
    if (line) { g.add(new THREE.Mesh(ball, line)); up.add(new THREE.Mesh(lid, edge)); low.add(new THREE.Mesh(lid, edge)); }
    root.add(g); sides.push({ g, turner, up, low, side: k ? 'Right' : 'Left', s: k ? -1 : 1 });
  });
  root.matrixAutoUpdate = false;
  return {
    root,
    move(st, turn) {
      root.matrix.copy(turn); root.matrixWorldNeedsUpdate = true;
      const S = (n) => st.shape(n) || 0;
      for (const { turner, up, low, side, s } of sides) {
        turner.rotation.set((S('eyeLookDown' + side) - S('eyeLookUp' + side)) * 0.6, s * (S('eyeLookOut' + side) - S('eyeLookIn' + side)) * 0.75 - s * 0.10, 0, 'YXZ');
        const shut = Math.min(1, Math.max(0, S('eyeBlink' + side) * 1.5 - 0.35)), wide = S('eyeWide' + side), tight = S('eyeSquint' + side);
        up.rotation.x = -0.72 - 0.4 * wide + (0.72 + 1.62) * shut * 0.98 + 0.25 * tight * (1 - shut);
        low.rotation.x = Math.PI + 0.62 - (0.30 * shut + 0.35 * tight * (1 - shut));
      }
    },
    dispose() { trash.forEach((x) => x.dispose()); },
  };
}
