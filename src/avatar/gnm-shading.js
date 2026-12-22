// Finer skin, hair, eyes and shadows for the 3D head (PROTOTYPE, off by default; see
// docs/avatar-camera.md, "Finer shading").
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
  float k = 0.9 * smoothstep(-0.05, 0.3, facing), s = 0.0;
  if (k <= 0.0) return vec3(1.0);
  for (int i = 0; i < 10; i++) {
    float r = sqrt((float(i) + 0.5) / 10.0) * vxShade.w, a = float(i) * 2.399963;
    s += texture(map, vec3(at.xy + vec2(cos(a), sin(a)) * r / size, at.z + bias));
  }
  s = mix(1.0, s / 10.0, k);
  return pow(vec3(s), vxShade.rgb);
}
#endif
`;
const SHADOW_CALL = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
const MY_SHADOW_CALL = 'if ( receiveShadow ) directLight.color *= vxShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowBias, vDirectionalShadowCoord[ i ], dot( nonPerturbedNormal, directLight.direction ) );';

// Light that enters skin comes out a little further on, red furthest: the edge
// of a shadow is soft and warm. The classic wrap, per colour, on the smooth
// normal for red and the detailed one for blue.
const SKIN_LIGHT = /* glsl */`
  vec3 vxW = vec3(0.26, 0.15, 0.10);
  vec3 vxN = vec3(dot(vxSmoothN, directLight.direction), dot(normalize(vxSmoothN + geometryNormal), directLight.direction), dotNLraw);
  vec3 vxD = saturate((vxN + vxW) / (1.0 + vxW));
  // An ear lit from behind glows.
  vxD += vec3(0.28, 0.06, 0.03) * vxThin * saturate(-dot(vxSmoothN, directLight.direction));
  reflectedLight.directDiffuse += vxD * vxD * (1.0 + vxW * 0.6) * directLight.color * BRDF_Lambert(material.diffuseContribution) * (1.0 - F);`;

const SKIN_DETAIL = /* glsl */`
  vxSmoothN = normal;
  {
    vec3 p = vVxRest;
    float px = length(fwidth(p));
    float lip = vVxMask.x, nose = exp(-dot(p.xy - vec2(0.0, 0.272), p.xy - vec2(0.0, 0.272)) / 0.0009);
    float oily = max(nose, exp(-pow(p.x / 0.03, 2.0) - pow((p.y - 0.345) / 0.018, 2.0)));
    vxThin = smoothstep(0.066, 0.076, abs(p.x)) * smoothstep(0.24, 0.255, p.y) * (1.0 - smoothstep(0.325, 0.335, p.y));
    // Blood and pigment: slow patches of colour, finer freckling.
    float slow = vxNoise(p * 70.0) * 0.6 + vxNoise(p * 190.0 + 7.0) * 0.4;
    float fine = vxNoise(p * 620.0 + 3.0) * vxSeen(px * 620.0);
    diffuseColor.rgb *= 1.0 + vec3(0.03, 0.06, 0.065) * slow + 0.045 * fine;
    // Relief: pores, and the vertical folds of the lips.
    float pore = vxNoise(p * 1150.0) * vxSeen(px * 6900.0);
    float crease = vxNoise(vec3(p.x * 900.0, p.y * 130.0, 0.0)) * vxSeen(px * 900.0);
    // Relief needs a pattern a few pixels wide, or it turns into 2x2 blocks.
    float h = mix(0.00005 * fine * vxSeen(px * 6900.0) + 0.000035 * pore + 0.00012 * slow, 0.00009 * crease, lip);
    normal = vxBump(normal, -vViewPosition, h);
    roughnessFactor = clamp(roughnessFactor - 0.06 * oily - 0.10 * lip + 0.07 * slow + 0.025 * fine, 0.40, 1.0);
  }`;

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
      strand = vxNoise(vec3(s * 1500.0, l * 170.0, 1.0)) * vxSeen(length(fwidth(p)) * 1100.0);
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
    float r = length(d.xy), px = length(fwidth(d.xy)) + 1e-6, a = atan(d.y, d.x);
    float R = 0.00533, P = 0.00178;
    vec2 dir = d.xy / max(r, 1e-5);
    // The iris: fibres from the pupil out, a paler ring round the pupil, a dark rim.
    float u = clamp((r - P) / (R - P), 0.0, 1.0), seen = vxSeen(px * 2600.0);
    float fibre = vxNoise(vec3(dir * 9.0, u * 1.6 + float(k) * 9.0)) * 0.55 + vxNoise(vec3(dir * 24.0, u * 2.5)) * 0.45 * seen;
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
    float limbus = smoothstep(R - 0.0007 - px, R + 0.0004 + px, r);
    vec3 c = mix(iris, white, limbus);
    // The lids stand over the eye and keep the sky off it; the upper one more.
    vec3 up = vxUp[k], low = vxLow[k];
    float x = q.x, dUp = up.x + up.y * x + up.z * x * x - q.y, dLow = q.y - (low.x + low.y * x + low.z * x * x);
    float shade = mix(0.30, 1.0, smoothstep(-0.0004, 0.0042, dUp)) * mix(0.55, 1.0, smoothstep(-0.0002, 0.0018, dLow));
    diffuseColor.rgb = c * shade;
    // The wet surface: the cornea's own dome over the iris, the ball elsewhere.
    vec3 dome = normalize(d - vec3(0.0, 0.0, 0.0080)), ball = normalize(d);
    vec3 n = normalize(mat3(vxHead) * mat3(vxLook[k]) * mix(dome, ball, smoothstep(R * 0.85, R * 1.15, r)));
    vec3 v = normalize(vViewPosition), m = reflect(-v, n);
    // A window for the key light, a small lamp for the fill, a dim room.
    vec3 kx = normalize(cross(vec3(0.0, 1.0, 0.0), vxKey)), ky = cross(vxKey, kx);
    float ahead = dot(m, vxKey), e = 0.02 + fwidth(ahead);
    vec2 w = abs(vec2(dot(m, kx), dot(m, ky))) - vec2(0.17, 0.24);
    float window = step(0.0, ahead) * (1.0 - smoothstep(-e, e, w.x)) * (1.0 - smoothstep(-e, e, w.y));
    float lamp = smoothstep(0.975, 0.99, dot(m, normalize(vec3(1.0, 0.1, 0.7))));
    float F = 0.03 + 0.97 * pow(1.0 - saturate(dot(n, v)), 5.0);
    // The tear line along the lower lid.
    float tear = exp(-pow((dLow - 0.0004) / 0.00028, 2.0)) * vxSeen(px * 1800.0);
    vxSpec = (window * mix(0.85, 0.08, limbus) + lamp * 0.05) * smoothstep(0.2, 0.75, shade) + F * (0.25 + 0.35 * saturate(m.y)) * shade + 0.10 * tear;
  }`;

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
const SHADE = { skin: new THREE.Vector4(0.72, 1.0, 1.12, 3.7), hair: new THREE.Vector4(1, 1, 1, 2.7), eye: new THREE.Vector4(0.9, 1, 1, 2.7) };

function patch(material, kind, uniforms) {
  // The lit side casts: the face is a sheet, and a nose has no back to cast with.
  if (material.side === THREE.FrontSide) material.shadowSide = THREE.FrontSide;
  material.onBeforeCompile = (shader) => {
    const skin = kind === 'skin', eye = kind === 'eye';
    let light = THREE.ShaderChunk.lights_physical_pars_fragment;
    if (!eye) light = edit(light, skin
      ? [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [DIFFUSE, SKIN_LIGHT]]
      : [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, ''], [DIFFUSE, HAIR_LIGHT]]);
    const pars = NOISE + SHADOW + (eye
      ? 'uniform mat4 vxHead; uniform mat4 vxLook[2]; uniform vec3 vxEye[2], vxUp[2], vxLow[2], vxIris, vxKey;\n' : skin
      ? 'varying vec2 vVxMask;\nvec3 vxSmoothN; float vxThin;\n'
      : 'varying vec3 vVxRestN;\nuniform mat4 vxHead; uniform vec3 vxPole, vxAxis, vxPart; uniform float vxBuzz, vxBrow;\nvec3 vxTangent; float vxShift, vxGloss;\n');
    const lights = edit(THREE.ShaderChunk.lights_fragment_begin, [[SHADOW_CALL, MY_SHADOW_CALL]]);
    const frag = light && lights && edit(shader.fragmentShader, [
      ['#include <lights_physical_pars_fragment>', pars + light],
      ['#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + (eye ? EYE_DETAIL : skin ? SKIN_DETAIL : HAIR_DETAIL)],
      ['#include <lights_fragment_begin>', lights],
      ...(eye ? [['#include <opaque_fragment>', 'outgoingLight += vec3( vxSpec );\n#include <opaque_fragment>']] : []),
    ]);
    const vert = edit(shader.vertexShader, [
      ['#include <common>', '#include <common>\nattribute vec3 vxRest;\nvarying vec3 vVxRest;\n' + (skin ? 'attribute vec2 vxMask;\nvarying vec2 vVxMask;\n' : eye ? '' : 'attribute vec3 vxRestN;\nvarying vec3 vVxRestN;\n')],
      ['#include <begin_vertex>', '#include <begin_vertex>\nvVxRest = vxRest;\n' + (skin ? 'vVxMask = vxMask;' : eye ? '' : 'vVxRestN = vxRestN;')],
    ]);
    if (!frag || !vert) { console.warn('[Avatar] this Three.js cannot take the finer shading'); return; }
    shader.fragmentShader = frag;
    shader.vertexShader = vert;
    Object.assign(shader.uniforms, uniforms, { vxShade: { value: SHADE[kind] } });
  };
  material.customProgramCacheKey = () => 'vx-' + kind;
  return material;
}

// The flow of each hair style: back from the hairline, back from a side
// parting, cropped, and hanging from a centre parting.
const back = new THREE.Vector3(0, -0.12, -1).normalize(), down = new THREE.Vector3(0, -1, 0), z = new THREE.Vector3(0, 0, 1);
const FLOW = [
  { pole: [0, 0.300, 0.17], axis: back, part: [0, 0, 0] },
  { pole: [0.028, 0.300, 0.17], axis: back, part: [0, 0, 0] },
  { pole: [0, 0.300, 0.17], axis: back, part: [0, 0, 0], buzz: 1 },
  { pole: [-0.004, 0.40, 0.03], axis: down, part: z },
];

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

// The parabola y(x) through three points, as (c, b, a) of c + bx + ax².
function arc(out, ids, pos, J) {
  const [p, q, r] = ids.map((v) => [pos[v * 3] - J[0], pos[v * 3 + 1] - J[1]]);
  const s1 = (q[1] - p[1]) / (q[0] - p[0]), s2 = (r[1] - q[1]) / (r[0] - q[0]);
  const a = (s2 - s1) / (r[0] - p[0]), b = s1 - a * (p[0] + q[0]);
  out.set(p[1] - b * p[0] - a * p[0] * p[0], b, a);
}

// opts: { iris: Color, key: Vector3 toward the key light, eyes: the rest centres, lids: lidEdges() }
// → { skin, hair, brows, eyes, attributes(geometry, rest, restNormals, mask),
//     look(positions before the head turns, joints, eye matrices), turn(matrix4) }
export function fineMaterials(style, opts) {
  const grey = (c, k) => { const g = c.r * 0.3 + c.g * 0.59 + c.b * 0.11; return c.clone().lerp(new THREE.Color(g, g, g), k); };
  const f = FLOW[style], head = { value: new THREE.Matrix4() };
  const vec = (v) => ({ value: v.isVector3 ? v : new THREE.Vector3(...v) });
  const flow = (brow) => ({ vxHead: head, vxPole: vec(f.pole), vxAxis: vec(f.axis), vxPart: vec(f.part), vxBuzz: { value: f.buzz || 0 }, vxBrow: { value: brow } });
  const looks = [new THREE.Matrix4(), new THREE.Matrix4()], up = [new THREE.Vector3(), new THREE.Vector3()], low = [new THREE.Vector3(), new THREE.Vector3()];
  return {
    skin: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.5, specularIntensity: 0.8 }), 'skin', {}),
    hair: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }), 'hair', flow(0)),
    brows: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }), 'hair', flow(1)),
    eyes: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.6, specularIntensity: 0 }), 'eye', {
      vxHead: head, vxLook: { value: looks }, vxEye: { value: opts.eyes.map((j) => new THREE.Vector3(...j)) },
      vxUp: { value: up }, vxLow: { value: low }, vxIris: { value: grey(opts.iris, 0.3) }, vxKey: { value: opts.key.clone().normalize() },
    }),
    look(pos, joints, eyes) {
      for (let k = 0; k < 2; k++) {
        looks[k].fromArray(eyes[k]);
        arc(up[k], opts.lids[k].up, pos, joints[k + 2]);
        arc(low[k], opts.lids[k].low, pos, joints[k + 2]);
      }
    },
    attributes(geo, rest, restN, mask) {
      geo.setAttribute('vxRest', new THREE.BufferAttribute(rest, 3));
      geo.setAttribute('vxRestN', new THREE.BufferAttribute(restN, 3));
      geo.setAttribute('vxMask', new THREE.BufferAttribute(mask, 2, true));
    },
    turn(m) { head.value.copy(m); },
  };
}
