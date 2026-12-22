// Finer skin and hair for the 3D head (PROTOTYPE, off by default; see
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
    float h = mix(0.00005 * fine * vxSeen(px * 3700.0) + 0.000035 * pore + 0.00012 * slow, 0.00009 * crease, lip);
    normal = vxBump(normal, -vViewPosition, h);
    roughnessFactor = clamp(roughnessFactor - 0.06 * oily - 0.10 * lip + 0.07 * slow + 0.05 * fine, 0.38, 1.0);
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
    vxGloss = (0.65 + 0.7 * smoothstep(-0.5, 0.6, s)) * (vxBuzz > 0.5 ? 0.8 : 1.0) * (vxBrow > 0.5 ? 0.3 : 1.0);
    normal = vxBump(normal, -vViewPosition, 0.00028 * clump + 0.00016 * strand);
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

function patch(material, kind, uniforms) {
  material.onBeforeCompile = (shader) => {
    const skin = kind === 'skin';
    let light = THREE.ShaderChunk.lights_physical_pars_fragment;
    light = edit(light, skin
      ? [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [DIFFUSE, SKIN_LIGHT]]
      : [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, ''], [DIFFUSE, HAIR_LIGHT]]);
    const pars = NOISE + (skin
      ? 'varying vec2 vVxMask;\nvec3 vxSmoothN; float vxThin;\n'
      : 'varying vec3 vVxRestN;\nuniform mat4 vxHead; uniform vec3 vxPole, vxAxis, vxPart; uniform float vxBuzz, vxBrow;\nvec3 vxTangent; float vxShift, vxGloss;\n');
    const frag = light && edit(shader.fragmentShader, [
      ['#include <lights_physical_pars_fragment>', pars + light],
      ['#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + (skin ? SKIN_DETAIL : HAIR_DETAIL)],
    ]);
    const vert = edit(shader.vertexShader, [
      ['#include <common>', '#include <common>\nattribute vec3 vxRest;\nvarying vec3 vVxRest;\n' + (skin ? 'attribute vec2 vxMask;\nvarying vec2 vVxMask;\n' : 'attribute vec3 vxRestN;\nvarying vec3 vVxRestN;\n')],
      ['#include <begin_vertex>', '#include <begin_vertex>\nvVxRest = vxRest;\n' + (skin ? 'vVxMask = vxMask;' : 'vVxRestN = vxRestN;')],
    ]);
    if (!frag || !vert) { console.warn('[Avatar] this Three.js cannot take the finer shading'); return; }
    shader.fragmentShader = frag;
    shader.vertexShader = vert;
    Object.assign(shader.uniforms, uniforms);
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

// → { skin, hair, brows, attributes(geometry, rest, restNormals, lip, blush), turn(matrix4) }
export function fineMaterials(style) {
  const f = FLOW[style], head = { value: new THREE.Matrix4() };
  const vec = (v) => ({ value: v.isVector3 ? v : new THREE.Vector3(...v) });
  const flow = (brow) => ({ vxHead: head, vxPole: vec(f.pole), vxAxis: vec(f.axis), vxPart: vec(f.part), vxBuzz: { value: f.buzz || 0 }, vxBrow: { value: brow } });
  return {
    skin: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.5, specularIntensity: 0.8 }), 'skin', {}),
    hair: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }), 'hair', flow(0)),
    brows: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }), 'hair', flow(1)),
    attributes(geo, rest, restN, mask) {
      geo.setAttribute('vxRest', new THREE.BufferAttribute(rest, 3));
      geo.setAttribute('vxRestN', new THREE.BufferAttribute(restN, 3));
      geo.setAttribute('vxMask', new THREE.BufferAttribute(mask, 2, true));
    },
    turn(m) { head.value.copy(m); },
  };
}
