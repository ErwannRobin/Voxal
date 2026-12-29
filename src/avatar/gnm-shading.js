// The skin, hair, eyes and shadows of the natural 3D head (see
// docs/avatar-camera.md, "Shading").
//
// Everything is computed in the fragment shader from the head AT REST: no
// texture, no download, and the detail stays put on the skin when the face
// moves. Each layer of detail fades out as it gets smaller than a pixel, so a
// small tile does not shimmer.
//
// Three of its rules come from "Nobody" (https://github.com/EddizEge/nobody, MIT,
// src/assets/avatar/LICENSE-nobody), rewritten for WebGL and for a tile's budget: the
// skin's two layers of shine, its down, and the view bent by the cornea.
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
// The same with its slope, worked out rather than measured between pixels: that is
// shared by four of them, and turned fine relief into little blocks. (slope, value)
vec4 vxSlope(vec3 p) {
  const mat3 T = mat3(0.36, 0.48, -0.8, -0.8, 0.6, 0.0, 0.48, 0.64, 0.6);
  p = T * p;
  vec3 i = floor(p), f = fract(p), u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0), du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  float a = vxHash(i), b = vxHash(i + vec3(1, 0, 0)), c = vxHash(i + vec3(0, 1, 0)), d = vxHash(i + vec3(1, 1, 0));
  float e = vxHash(i + vec3(0, 0, 1)), g = vxHash(i + vec3(1, 0, 1)), h = vxHash(i + vec3(0, 1, 1)), k = vxHash(i + vec3(1, 1, 1));
  float kx = b - a, ky = c - a, kz = e - a, xy = a - b - c + d, yz = a - c - e + h, zx = a - b - e + g, all = b + c + e + k - a - d - g - h;
  vec3 s = du * (vec3(kx, ky, kz) + u.yzx * vec3(xy, yz, zx) + u.zxy * vec3(zx, xy, yz) + u.yzx * u.zxy * all);
  return 2.0 * vec4(s * T, a + kx * u.x + ky * u.y + kz * u.z + xy * u.x * u.y + yz * u.y * u.z + zx * u.z * u.x + all * u.x * u.y * u.z - 0.5);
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

const GGX = /* glsl */`
float vxGgx(float nh, float nl, float nv, float a) {
  float a2 = a * a, d = nh * nh * (a2 - 1.0) + 1.0;
  return 0.5 * RECIPROCAL_PI * a2 / (d * d * max(1e-4, nl * sqrt(a2 + (1.0 - a2) * nv * nv) + nv * sqrt(a2 + (1.0 - a2) * nl * nl)));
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

// Skin shines twice: a narrow light on the film of oil over it, and a wide one from its
// rough surface. The lamps are as large as a studio's, not points, so both are wider
// than the skin alone would make them. vxLobe: how wide each is (alpha), the narrow
// one's share, how much is mirrored at all.
const SKIN_SHINE = /* glsl */`
  vec3 vxHalf = normalize(directLight.direction + geometryViewDir);
  float vxNH = saturate(dot(geometryNormal, vxHalf)), vxVH = saturate(dot(geometryViewDir, vxHalf)), vxNV = saturate(dot(geometryNormal, geometryViewDir)) + 1e-3;
  float vxLV = dot(directLight.direction, geometryViewDir);
  float vxGloss = mix(vxGgx(vxNH, dotNL, vxNV, vxLobe.y), vxGgx(vxNH, dotNL, vxNV, vxLobe.x), vxLobe.z);
  // Light from behind skims the down before it reaches the skin: no hard white edge ...
  float vxSkim = smoothstep(0.35, -0.45, vxLV);
  reflectedLight.directSpecular += irradiance * vxGloss * (vxLobe.w + (1.0 - vxLobe.w) * pow(1.0 - vxVH, 5.0)) * (1.0 - 0.72 * vxSkim);
  // ... but a soft glow of the down itself, which passes light on more than back.
  float vxHg = 1.16 + 0.8 * vxLV;
  float vxDown = pow(1.0 - vxNV, 3.0) * 0.0668 / (vxHg * sqrt(vxHg));
  reflectedLight.directDiffuse += vxFuzz * vxDown * saturate(dotNLraw * 0.6 + 0.5) * directLight.color * mix(vec3(1.0, 0.90, 0.80), material.diffuseContribution, 0.5);`;

// The scalp: the hair's colour under the hair, short hairs where that is all.
// p: the point at rest, px: its size on a pixel. Leaves how much is hair in bristle.
const SCALP = /* glsl */`
    if (vVxCap > -9.0) {
    float grain = vxNoise(p * 1500.0) * vxSeen(px * 1500.0), tuft = vxNoise(p * 420.0) * vxSeen(px * 420.0);
    float cap = smoothstep(-5.0, 10.0, vVxCap + 1.4 * tuft + 2.2 * grain + 0.9 * vxNoise(p * 210.0) * vxSeen(px * 210.0)) * step(0.001, vxCap);
    float bristle = cap * clamp(vxCap * (0.92 + 0.35 * grain), 0.0, 1.0);
    diffuseColor.rgb = mix(diffuseColor.rgb, vxHairC * (0.85 + 0.35 * grain + 0.25 * tuft), bristle);
    roughnessFactor = mix(roughnessFactor, 0.85, cap);
    vxHairy = bristle;
    }
`;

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
    // An animated film's skin is smooth.
    slow *= 1.0 - 0.7 * vxFilm; fine *= 1.0 - vxFilm;
    diffuseColor.rgb *= 1.0 + vec3(0.03, 0.06, 0.065) * slow + 0.045 * fine;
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
    // Relief: pores in two sizes, and the vertical folds of the lips. What is too
    // fine for a pixel no longer tilts the skin, and roughens it instead.
    vec3 tilt = vec3(0.0);
    float a = vxSeen(px * 850.0) * (1.0 - lip), b = vxSeen(px * 1900.0) * (1.0 - lip), deep = (1.0 - 0.85 * vxFilm) * (1.0 + 0.5 * nose);
    if (a > 0.0) tilt += a * 0.032 * deep * vxSlope(p * 850.0).xyz;
    if (b > 0.0) tilt += b * 0.040 * deep * vxSlope(p * 1900.0).xyz;
    if (lip > 0.02) tilt += lip * vxSeen(px * 900.0) * 0.085 * vxSlope(vec3(p.x * 900.0, p.y * 130.0, 0.0)).xyz * vec3(1.0, 0.145, 0.0);
    tilt = mat3(viewMatrix) * mat3(vxHead) * tilt;
    normal = normalize(normal - tilt + normal * dot(tilt, normal));
    float vxHairy = 0.0;
    ${SCALP}
    roughnessFactor = clamp(roughnessFactor - 0.06 * oily - 0.10 * lip + 0.07 * slow + 0.025 * fine, 0.40, 1.0);
    // Oily: the forehead and the nose. Dry: the cheeks and the neck.
    float dry = 1.0 - max(oily, 0.8 * lip), neck = 1.0 - smoothstep(0.17, 0.21, p.y);
    vec2 wide = vec2(mix(0.22, 0.31, dry), mix(0.42, 0.52, dry)) + 0.05 * (1.0 - vxFilm) * (2.0 - a - b) * 0.5 + 0.05 * slow + 0.025 * fine + 0.03 * neck;
    wide = sqrt(wide * wide + 0.018);
    vxLobe = vec4(mix(wide, vec2(0.75), vxHairy), mix(0.55, 0.30, dry) + 0.15 * vxFilm, 0.040 * mix(1.35, 0.95, dry) * (1.0 - 0.25 * neck) * (1.0 - 0.7 * vxHairy));
    vxFuzz = (1.0 - lip) * (1.0 - vxHairy) * (1.0 - 0.5 * vxFilm);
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
  // With the light behind it a hair lights up, in its own colour.
  reflectedLight.directSpecular += directLight.color * vxGloss * 0.22 * vxTint * material.diffuseContribution * vxS2 * pow(saturate(-dot(directLight.direction, geometryViewDir)), 3.0);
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
    float r = length(d.xy), px = length(fwidth(d.xy)) + 1e-6;
    float R = 0.00533 * vxBig, P = 0.00186 * vxBig;
    // From the eye's own space to the camera's; what is multiplied from the left goes back.
    mat3 turn = mat3(viewMatrix) * mat3(vxHead) * mat3(vxLook[k]);
    vec3 v = normalize(vViewPosition), key = mat3(viewMatrix) * vxKey, from = key * turn;
    vec3 dome = normalize(d - vec3(0.0, 0.0, 0.0080)), ball = normalize(d);
    // The iris lies behind the cornea, which bends the view of it: from the side it
    // sinks in and turns toward you.
    vec3 bent = refract(-(v * turn), dome, 1.0 / 1.336);
    vec2 on = d.xy + bent.xy / max(-bent.z, 0.35) * 0.0025 * vxBig * max(0.0, 1.0 - r * r / (R * R));
    float ri = length(on);
    vec2 dir = on / max(ri, 1e-5);
    // The iris: fibres from the pupil out, a paler, browner ring round the pupil with
    // a ragged edge, a dark rim.
    float u = clamp((ri - P) / (R - P), 0.0, 1.0), seen = vxSeen(px * 2600.0);
    float fibre = vxNoise(vec3(dir * 9.0, u * 1.6 + float(k) * 9.0)) * 0.50 + (1.0 - 2.0 * abs(vxNoise(vec3(dir * 21.0, u * 2.2)))) * 0.42 * seen;
    float ring = exp(-pow((u - 0.24 - 0.07 * fibre) / 0.13, 2.0));
    vec3 iris = vxIris * (0.78 + 0.62 * fibre + 0.40 * ring) + vec3(0.070, 0.040, 0.012) * ring;
    iris *= 1.0 - 0.78 * smoothstep(0.66, 1.0, u);
    // The cornea is a lens: the lamp's light gathers on the far side of the iris.
    iris *= 0.82 + 0.85 * smoothstep(-0.1, 1.0, dot(dir, -normalize(from.xy + 1e-5))) * smoothstep(0.05, 0.6, u) * saturate(from.z);
    float soft = max(px, 0.00012);
    iris *= smoothstep(P - soft, P + soft, ri);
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
    diffuseColor.rgb = c * shade * vxDim;
    // The wet surface: the cornea's own dome over the iris, the ball elsewhere.
    vec3 n = normalize(turn * mix(dome, ball, smoothstep(R * 0.85, R * 1.15, r)));
    vec3 m = reflect(-v, n);
    // A window for the key light, a small lamp for the fill, a dim room.
    vec3 kx = normalize(cross(vec3(0.0, 1.0, 0.0), key)), ky = cross(key, kx);
    float ahead = dot(m, key), e = 0.02 + fwidth(ahead);
    vec2 w = abs(vec2(dot(m, kx), dot(m, ky))) - vec2(0.17, 0.24);
    float window = step(0.0, ahead) * (1.0 - smoothstep(-e, e, w.x)) * (1.0 - smoothstep(-e, e, w.y));
    float lamp = smoothstep(0.975, 0.99, dot(m, mat3(viewMatrix) * vec3(0.8165, 0.0816, 0.5715)));
    float F = 0.03 + 0.97 * pow(1.0 - saturate(dot(n, v)), 5.0);
    // The tear line along the lower lid.
    float tear = exp(-pow((dLow - 0.0004) / 0.00028, 2.0)) * vxSeen(px * 1800.0);
    vxSpec = (window * mix(0.85, 0.08, limbus) + lamp * 0.05) * smoothstep(0.2, 0.75, shade) + F * (0.25 + 0.35 * saturate(m.y)) * shade + 0.10 * tear;
  }`;

// Hair as locks (hair.js): ribbons of strands that fray at their edges and tips.
// The strands are a picture made here once, noise drawn out along the lock, in
// three finenesses (red, green, blue): its smaller copies fade the finest first.
const STRAND_DETAIL = /* glsl */`
  {
    float s = vVxLock.y, x = vVxLock.x;
    vec3 hair = texture2D(vxStrands, vec2(x * 0.16 + vVxLock.w * 7.3, s * 0.45 + vVxLock.w * 3.1)).rgb * 2.0 - 1.0;
    // Under single hairs a lock only fills them: they are its ragged edge, and they
    // begin the hairline alone.
    float torn = 1.0 - 0.65 * vxUnder;
    float cover = 1.0 - smoothstep(0.35, 1.05, abs(x) + torn * (0.42 * hair.g + 0.20 * hair.b)) * smoothstep(0.02, 0.2, s);
    cover *= 1.0 - smoothstep(0.62, 1.0, s + torn * (0.30 * hair.g + 0.14 * hair.b)) * 0.9;
    cover -= vxUnder * (0.30 * abs(x) + 0.7 * smoothstep(0.55, 1.0, s) + (1.0 - vVxEdge) * 0.9 * (1.0 - smoothstep(0.05, 0.30, s)));
    // Half covered at a strand's edge: smooth, with the picture's own antialiasing.
    diffuseColor.a = clamp((cover - 0.40) / max(fwidth(cover), 0.10) + 0.5, 0.0, 1.0);
    if (diffuseColor.a < 0.04) discard;
    float shade = 0.34 * hair.r + 0.42 * hair.g + 0.30 * hair.b;
    float t = smoothstep(1.0 - vxMix * 1.15, 1.25 - vxMix * 0.9, s + (vVxLock.w - 0.5) * 0.22) * step(0.01, vxMix);
    diffuseColor.rgb = mix(vxA, vxB, t);
    // Fair hair passes light on: deep down it is lighter and warmer than dark hair is.
    diffuseColor.rgb *= pow(vec3(vVxLock.z), 1.0 - 0.55 * sqrt(min(diffuseColor.rgb, 1.0))) * (1.0 + shade) * mix(0.55, 1.0, smoothstep(0.0, 0.30, s)) * mix(0.86, 1.12, vVxLock.w) * mix(1.0, 0.7, vxUnder);
    #ifdef USE_COLOR
    diffuseColor.rgb *= vColor.rgb;
    #endif
    if (!gl_FrontFacing) diffuseColor.rgb *= 0.72;
    vxTangent = normalize(vVxT);
    vxShift = 0.10 * hair.g + 0.16 * (vVxLock.w - 0.5);
    vxGloss = vxShine * (0.75 + 0.7 * smoothstep(-0.4, 0.6, shade)) * (1.0 - 0.6 * vxUnder);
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

// What hair is lit like, whatever it is drawn as. shape: { pars: the fragment shader's
// declarations, detail: its colour, tangent (vxTangent), shift and gloss, vertex: edits }
export function hairMaterial(name, uniforms, { pars, detail, vertex }, more) {
  const material = new THREE.MeshPhysicalMaterial({ color: '#ffffff', roughness: 0.62, side: THREE.DoubleSide, ...more });
  Object.assign(material, { premultipliedAlpha: true, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
  material.onBeforeCompile = (shader) => {
    const light = edit(THREE.ShaderChunk.lights_physical_pars_fragment, [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, ''], [DIFFUSE, HAIR_LIGHT]]);
    const lights = edit(THREE.ShaderChunk.lights_fragment_begin, [[SHADOW_CALL, MY_SHADOW_CALL]]);
    const frag = light && lights && edit(shader.fragmentShader, [
      ['#include <lights_physical_pars_fragment>', SHADOW + pars + 'vec3 vxTangent; float vxShift, vxGloss;\n' + light],
      ['#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + detail],
      ['#include <lights_fragment_begin>', lights],
    ]);
    const vert = edit(shader.vertexShader, vertex);
    Object.assign(shader.uniforms, { vxShade: { value: SHADE.hair } }, uniforms);
    if (!vert) return;
    shader.vertexShader = vert;
    if (frag) shader.fragmentShader = frag; else console.warn('[Avatar] this Three.js cannot take the hair');
  };
  material.customProgramCacheKey = () => 'vx-hair-' + name;
  return material;
}

// o: { a, b: colours at the root and the tip, mix: how much of the tip's, gloss, tinted:
// the locks have colours of their own on top }. userData.under: 1 while single hairs
// (strands.js) lie over it
export function strandMaterial(uniforms, o) {
  const mine = Object.assign({ vxA: { value: o.a }, vxB: { value: o.b }, vxMix: { value: o.mix }, vxShine: { value: o.gloss }, vxStrands: { value: strandPicture() }, vxUnder: { value: 0 } }, uniforms);
  const material = hairMaterial('lock', mine, {
    pars: 'varying vec4 vVxLock; varying vec3 vVxT; varying float vVxEdge; uniform vec3 vxA, vxB; uniform float vxMix, vxShine, vxUnder; uniform sampler2D vxStrands;\n', detail: STRAND_DETAIL,
    vertex: [
      ['#include <common>', '#define VX_HAIR 1\n#include <common>\n' + RIG_PARS + 'attribute vec3 aTangent; attribute float aEdge; varying vec4 vVxLock; varying vec3 vVxT; varying float vVxEdge;\n'],
      ['#include <beginnormal_vertex>', '#include <beginnormal_vertex>' + RIG_NORMAL + 'vVxT = normalMatrix * mat3(vxTurn) * aTangent; vVxLock = aLock; vVxEdge = aEdge;\n'],
      ['#include <begin_vertex>', '#include <begin_vertex>\n' + RIG_POINT],
    ],
  }, { alphaToCoverage: true, vertexColors: !!o.tinted });
  material.addEventListener('dispose', () => mine.vxStrands.value.dispose());
  material.userData.under = mine.vxUnder;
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
const SHADE = { skin: new THREE.Vector4(0.72, 1.0, 1.12, 3.7), hair: new THREE.Vector4(1, 1, 1, 2.7), eye: new THREE.Vector4(0.9, 1, 1, 2.7) };

function patch(material, kind, uniforms) {
  // The lit side casts: the face is a sheet, and a nose has no back to cast with.
  if (material.side === THREE.FrontSide) material.shadowSide = THREE.FrontSide;
  material.onBeforeCompile = (shader) => {
    const skin = kind === 'skin', eye = kind === 'eye';
    let light = THREE.ShaderChunk.lights_physical_pars_fragment;
    if (!eye) light = edit(light, skin
      ? [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, SKIN_SHINE], [DIFFUSE, SKIN_LIGHT]]
      : [[NDOTL, 'float dotNLraw = dot( geometryNormal, directLight.direction );\n\tfloat dotNL = saturate( dotNLraw );'], [SPECULAR, ''], [DIFFUSE, HAIR_LIGHT]]);
    const pars = NOISE + SHADOW + (eye
      ? 'uniform mat4 vxHead; uniform mat4 vxLook[2]; uniform vec3 vxEye[2], vxUp[2], vxLow[2], vxIris, vxKey; uniform float vxBig, vxDim;\n' : skin
      ? 'varying vec2 vVxMask; varying float vVxCap; uniform mat4 vxHead; uniform vec3 vxHairC, vxFreckles; uniform float vxCap, vxFilm;\nvec3 vxSmoothN; vec4 vxLobe; float vxThin, vxFuzz;\n' + GGX
      : 'varying vec3 vVxRestN;\nuniform mat4 vxHead; uniform vec3 vxPole, vxAxis, vxPart; uniform float vxBuzz, vxBrow;\nvec3 vxTangent; float vxShift, vxGloss;\n');
    const lights = edit(THREE.ShaderChunk.lights_fragment_begin, [[SHADOW_CALL, MY_SHADOW_CALL]]);
    const frag = light && lights && edit(shader.fragmentShader, [
      ['#include <lights_physical_pars_fragment>', pars + light],
      ['#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + (eye ? EYE_DETAIL : skin ? SKIN_DETAIL : HAIR_DETAIL)],
      ['#include <lights_fragment_begin>', lights],
      ...(eye ? [['#include <opaque_fragment>', 'outgoingLight += vec3( vxSpec );\n#include <opaque_fragment>']] : []),
    ]);
    const vert = edit(shader.vertexShader, [
      ['#include <common>', '#include <common>\nattribute vec3 vxRest;\nvarying vec3 vVxRest;\n' + (skin ? 'attribute vec2 vxMask; attribute float vxOver;\nvarying vec2 vVxMask; varying float vVxCap;\n' : eye ? '' : 'attribute vec3 vxRestN;\nvarying vec3 vVxRestN;\n')],
      ['#include <begin_vertex>', '#include <begin_vertex>\nvVxRest = vxRest;\n' + (skin ? 'vVxMask = vxMask; vVxCap = vxOver;' : eye ? '' : 'vVxRestN = vxRestN;')],
    ]);
    if (!frag || !vert) { console.warn('[Avatar] this Three.js cannot take the finer shading'); return; }
    shader.fragmentShader = frag;
    shader.vertexShader = vert;
    Object.assign(shader.uniforms, uniforms, { vxShade: { value: SHADE[kind] } });
  };
  material.customProgramCacheKey = () => 'vx-' + kind;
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
    float px = length(fwidth(p)), vxHairy = 0.0;
    ${SCALP}
    totalEmissiveRadiance *= 1.0 - vxHairy;
    vxUnder = mix(1.0, vxDeep, vxHairy);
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
  const flow = (brow) => ({ vxHead: head, vxPole: { value: new THREE.Vector3(0, 0.33, 0.04) }, vxAxis: { value: down }, vxPart: { value: new THREE.Vector3() }, vxBuzz: { value: 0 }, vxBrow: { value: brow } });
  const looks = [new THREE.Matrix4(), new THREE.Matrix4()], up = [new THREE.Vector3(), new THREE.Vector3()], low = [new THREE.Vector3(), new THREE.Vector3()];
  return {
    skin: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: opts.film ? 0.46 : 0.5, specularIntensity: opts.film ? 0.65 : 0.8 }), 'skin', { vxHead: head, vxHairC: { value: opts.hair }, vxCap: { value: opts.cap }, vxFilm: { value: opts.film ? 1 : 0 }, vxFreckles: { value: new THREE.Vector3(opts.eyes[0][0], opts.eyes[0][1], opts.freckles ? 1 : 0) } }),
    fur: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.75, side: THREE.DoubleSide }), 'hair', flow(0)),
    brows: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }), 'hair', flow(1)),
    eyes: patch(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.6, specularIntensity: 0 }), 'eye', {
      vxHead: head, vxLook: { value: looks }, vxEye: { value: opts.eyes.map((j) => new THREE.Vector3(...j)) },
      vxUp: { value: up }, vxLow: { value: low }, vxIris: { value: opts.pure ? opts.iris.clone() : grey(opts.iris, 0.3) }, vxKey: { value: opts.key.clone().normalize() }, vxBig: { value: opts.film ? 1.36 : opts.wideIris || 1 }, vxDim: { value: opts.dim || 1 },
    }),
    look(pos, joints, eyes) {
      for (let k = 0; k < 2; k++) {
        looks[k].fromArray(eyes[k]);
        arc(up[k], opts.lids[k].up, pos, joints[k + 2], big);
        arc(low[k], opts.lids[k].low, pos, joints[k + 2], big);
      }
    },
    attributes(geo, rest, restN, mask, cap) {
      geo.setAttribute('vxRest', new THREE.BufferAttribute(rest, 3));
      geo.setAttribute('vxRestN', new THREE.BufferAttribute(restN, 3));
      geo.setAttribute('vxMask', new THREE.BufferAttribute(mask, 2, true));
      geo.setAttribute('vxOver', new THREE.BufferAttribute(cap, 1));
    },
    turn(m) { head.value.copy(m); },
  };
}
