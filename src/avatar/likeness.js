// Between the two descriptions of a face: what a camera measured of a person
// (traits.js) and what an avatar is made of (recipe.js). "Looks like me" is
// measured once and can be worn in every style.
import { MIDDLE, SIDES, EYE, EYE_Y, RAYS, NO_HAIR } from './traits.js';
import { whole } from './recipe.js';
import { clamp, mix, smooth } from './shape.js';
import { rng } from './hair.js';

const hex = (c) => '#' + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
const at = (list, id) => list.findIndex((p) => p[0] === id);
const mid = (id) => at(MIDDLE, id), dx = (id) => MIDDLE.length + 2 * at(SIDES, id), dy = (id) => dx(id) + 1;

// How a slider moves the landmarks: [slider, its usual value, { landmark: change at +1, in E }].
const MOVES = [
  ['face', 0.5, { [dx(234)]: -0.13, [dx(132)]: -0.11, [dx(172)]: -0.06 }],
  ['jaw', 0.5, { [dx(172)]: -0.12, [dx(150)]: -0.12, [dx(132)]: -0.04, [dy(172)]: -0.03 }],
  ['chin', 0.5, { [mid(152)]: -0.15, [dy(150)]: -0.09 }],
  ['cheeks', 0.4, { [dx(132)]: -0.06 }],
  ['nose', 0.4, { [dx(129)]: -0.07, [mid(2)]: -0.06, [dy(129)]: -0.04 }],
  ['eyeTilt', 0.5, { [dy(33)]: 0.05, [dy(133)]: -0.02 }],
  ['eyeGap', 0.5, { [dx(33)]: -0.03, [dx(133)]: -0.03 }],
  ['browTilt', 0.5, { [dy(70)]: 0.09, [dy(107)]: -0.05 }],
  ['mouth', 0.5, { [dx(61)]: -0.10 }],
  ['lipsFull', 0.35, { [mid(0)]: 0.05, [mid(17)]: -0.05 }],
];
const BEARDS = { none: [0, 0, 0, 0], stubble: [0.42, 0.42, 0.42, 0.36], moustache: [1, 0, 0, 0], goatee: [1, 1, 0, 0], short: [0.72, 0.72, 0.70, 0.62], full: [1, 1, 1, 1] };

// A recipe → what traits-head.js needs to shape the natural head.
export function traitsOf(r) {
  const face = new Array(MIDDLE.length + SIDES.length * 2).fill(0);
  for (const [name, usual, by] of MOVES) for (const i of Object.keys(by)) face[i] += (r[name] - usual) * by[i];
  return { face, beard: BEARDS[r.beard] || BEARDS.none, browSize: [mix(0.55, 1.75, r.browSize)], lids: [0, 0], curl: [r.curl] };
}

// The bare natural head's outline at RAYS, in metres from the eyes' middle.
const BARE = [0.0792, 0.0781, 0.0866, 0.0972, 0.1040, 0.1061, 0.1065, 0.1061, 0.1040, 0.0972, 0.0866, 0.0782, 0.0793];

// How thick the hair stands at each of RAYS, metres.
const thickness = (t) => RAYS.map((_, k) => (t.reach[k] < 0.7 ? 0 : Math.max(0.002, (t.reach[k] + 0.1) * EYE - BARE[k])));

const lum = (c) => (c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11) / 255;
// A camera's colour, under a room's light, as a painter would mix it: brighter
// and cleaner.
function painted(c, light, rich) {
  const g = lum(c) * 255, k = 1 + light;
  return c.map((v) => Math.min(250, (g + (v - g) * (1 + rich)) * k));
}

// Someone's measured traits, worn in a style.
export function recipeFromTraits(t, style) {
  const thick = thickness(t), top = thick.slice(4, 9).reduce((s, v) => s + v, 0) / 5, bald = thick.slice(3, 10).filter((v) => !v).length;
  const curl = t.curl[0], longest = Math.max(...t.long), end = EYE_Y - longest * EYE, drawn = style !== 'natural';
  const front = t.line.slice(2, 5).map((y) => (y > NO_HAIR - 0.06 ? 1 : y)), low = Math.min(...front), part = (t.line[4] + t.line[5]) - (t.line[1] + t.line[2]);
  let hairStyle, length = 0.5, volume = clamp((top - 0.006) / 0.030), fringe = 0;
  if (longest > 0) {
    hairStyle = curl > 0.62 ? 'ringlets' : curl > 0.30 ? 'wavy' : end > 0.185 ? 'lob' : 'long';
    length = hairStyle === 'lob' ? clamp((0.232 - end) / 0.044) : hairStyle === 'ringlets' ? clamp((0.19 - end) / 0.12) : clamp((0.17 - end) / 0.125);
    volume = clamp((top - 0.004) / 0.028);
    if (low < 0.38) fringe = clamp((0.52 - low) / 0.45, 0.35, 1);
  } else if (bald >= 5) hairStyle = 'none';
  else if (top < 0.0065) { hairStyle = 'buzz'; length = clamp(top / 0.0065, 0.35, 1); }
  else if (curl > 0.55) { hairStyle = top > 0.030 ? 'afro' : 'curls'; length = clamp((top - 0.008) / 0.03, 0.2, 1); volume = clamp((top - 0.010) / 0.04); }
  else if (low < 0.40) { hairStyle = 'messy'; length = clamp((0.62 - low) / 0.5); }
  else if (top > 0.040) { hairStyle = 'quiff'; length = clamp((top - 0.030) / 0.03); }
  else if (Math.abs(part) > 0.22) { hairStyle = 'sidepart'; length = 0.4; }
  else if (top > 0.014) { hairStyle = 'short'; length = clamp((top - 0.012) / 0.024); }
  else { hairStyle = 'crop'; length = clamp((top - 0.006) / 0.010); }

  const sum = (ids) => ids.reduce((s, [i, k]) => s + t.face[i] * k, 0), B = t.beard, all = (B[0] + B[1] + B[2] + B[3]) / 4;
  const beard = B[1] > 0.62 && B[2] > 0.55 ? 'full' : B[1] > 0.42 && B[2] > 0.35 ? 'short' : B[1] > 0.5 ? 'goatee' : B[0] > 0.55 ? 'moustache' : all > 0.24 ? 'stubble' : 'none';
  // Film is lit like the natural head: its colours stay nearer the camera's.
  const rich = !drawn ? 0 : style === 'film' ? 0.3 : 1, paint = (c, light, more) => (drawn ? painted(c, light * (rich < 1 ? 0.7 : 1), more * rich) : c);
  const skin = paint(t.skin, mix(0.10, clamp(0.80 / Math.max(0.3, lum(t.skin)) - 1, 0, 0.45), smooth(0.35, 0.65, lum(t.skin))), 0.10);
  const hair = paint(t.hair, 0.22, 0.30), shirt = paint(t.shirt, 0.15, 0.25);
  return whole({
    style, skin: hex(skin), hair: hex(hair), tips: hex(hair), brow: hex(paint(t.brow, -0.1, 0.1)), eyes: hex(paint(t.iris, 0.50, 0.25)), lips: hex(paint(t.lips, 0.12, 0.2)),
    wear: hex(shirt), wear2: hex(shirt.map((v) => (lum(shirt) > 0.5 ? v * 0.72 : v + (255 - v) * 0.55))), frame: hex(t.frame), back: hex(painted(t.shirt, 0, 0.4).map((v, i) => mix(v, [126, 164, 226][i], 0.72))),
    face: clamp(0.5 + sum([[dx(234), -3.2], [dx(132), -1.8]])), jaw: clamp(0.42 + sum([[dx(172), -3.4], [dx(150), -2.4]])), chin: clamp(0.5 + sum([[mid(152), -4]])), cheeks: clamp(0.4 + sum([[dx(132), -3]])),
    nose: clamp(0.4 + sum([[dx(129), -5], [mid(2), -3]])), eyeTilt: clamp(0.5 + sum([[dy(33), 7], [dy(133), -5]])), eyeGap: clamp(0.5 + sum([[dx(133), -6]])), browTilt: clamp(0.5 + sum([[dy(70), 5], [dy(107), -4]])),
    mouth: clamp(0.5 + sum([[dx(61), -5]])), lipsFull: clamp(0.4 + sum([[mid(0), 5], [mid(17), -5]])), browSize: clamp((t.browSize[0] - 0.4) / 1.5),
    age: 0.42, eyeSize: 0.5, lash: longest > 0 ? 0.62 : 0.32, neck: longest > 0 ? 0.35 : 0.55, shoulders: longest > 0 ? 0.35 : 0.6,
    hairStyle, length, volume, curl, fringe, beard, top: 'tee',
    glasses: t.glasses[0] > 0.5 ? (t.lens[0] > 0.42 ? 'big' : t.lens[0] > 0.31 ? 'round' : 'square') : 'none', seed: 21,
  });
}

// The hair as thick, seen from the front, as it was measured: a last change to
// each lock (growHair's shape).
export function fitTo(t) {
  const want = thickness(t), some = want.filter((v) => v > 0), usual = some.length ? some.reduce((s, v) => s + v, 0) / some.length : 0;
  return (locks, skull, gradient) => {
    const have = RAYS.map(() => 0.004), ray = (p) => { const d = Math.atan2(p[1] - EYE_Y, p[0]) * 180 / Math.PI; return d < -90 ? d + 360 : d; };
    for (const l of locks) l.c.forEach((p, i) => { if (p[1] < 0.27) return; const d = ray(p), D = skull(...p) + l.h[i]; RAYS.forEach((r, k) => { if (Math.abs(r - d) < 9) have[k] = Math.max(have[k], D); }); });
    const factor = RAYS.map((_, k) => clamp((want[k] || usual * 0.5 || 0.004) / have[k], 0.55, 2.2));
    for (const l of locks) for (const p of l.c) {
      if (p[1] < 0.25) continue;
      const d = clamp((ray(p) + 20) / 20, 0, 11), D = Math.max(0, skull(...p));
      let k = 0;
      while (k < RAYS.length - 2 && RAYS[k + 1] < d * 20 - 20) k++;
      const f = mix(1, mix(factor[k], factor[k + 1], clamp((d * 20 - 20 - RAYS[k]) / (RAYS[k + 1] - RAYS[k]))), smooth(0.25, 0.29, p[1])), g = gradient(skull, ...p);
      for (let q = 0; q < 3; q++) p[q] += g[q] * D * (f - 1);
    }
  };
}

// The faces that came before recipes (face1-4, and a random one from its seed)
// keep their face, colours and cut; the cuts are drawn better.
const CUTS = [
  [{ hairStyle: 'slick', length: 0.4, volume: 0.45 }, { hairStyle: 'quiff', length: 0.45, volume: 0.45 }, { hairStyle: 'undercut', length: 0.45, volume: 0.4 }, { hairStyle: 'bun', volume: 0.5 }],
  [{ hairStyle: 'sidepart', length: 0.45, volume: 0.45 }, { hairStyle: 'pixie', length: 0.5, volume: 0.4 }, { hairStyle: 'messy', length: 0.4, volume: 0.4 }, { hairStyle: 'curls', length: 0.5, volume: 0.5, curl: 0.5 }],
  [{ hairStyle: 'crop', length: 0.35, volume: 0.3 }, { hairStyle: 'buzz', length: 0.7 }, { hairStyle: 'afro', length: 0.3, volume: 0.3 }, { hairStyle: 'crop', length: 0.8, volume: 0.5 }],
  [{ hairStyle: 'long', length: 0.55, volume: 0.35 }, { hairStyle: 'wavy', length: 0.7, volume: 0.45, curl: 0.4 }, { hairStyle: 'lob', length: 0.5, volume: 0.35 }, { hairStyle: 'ringlets', length: 0.6, volume: 0.4, curl: 0.6 }, { hairStyle: 'ponytail', length: 0.6, volume: 0.35 }, { hairStyle: 'long', length: 0.8, volume: 0.3, fringe: 0.6 }],
];
const TOPS = ['tee', 'vneck', 'shirt', 'hoodie', 'turtleneck', 'jacket'];
export function recipeFromSeed(seed, look, { skin, hair, shirt }) {
  const r = rng(seed ^ 0x5bd1), cuts = CUTS[look.hair] || CUTS[0], long = look.hair === 3;
  const cut = cuts[look.cut === undefined ? Math.floor(r() * cuts.length) : look.cut], top = look.top || TOPS[Math.floor(r() * TOPS.length)];
  return whole(Object.assign({ style: 'natural', skin, hair, tips: hair, brow: hair, eyes: look.eyes, lips: '#c0605c', wear: shirt, wear2: '#f0ece4', frame: '#26262c', back: shirt,
    face: 0.5, jaw: 0.5, chin: 0.5, cheeks: 0.4, nose: 0.4, lipsFull: 0.35, browSize: 0.4, shoulders: long ? 0.25 : 0.55, neck: long ? 0.2 : 0.5, lash: long ? 0.6 : 0.2, seed: (seed % 997) + 1, top }, cut));
}
