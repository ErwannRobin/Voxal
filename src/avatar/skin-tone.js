// The colour of skin, place by place, from what is in it: melanin above, blood
// under it. A red wash over the cheeks looks like make-up, and on dark skin like
// paint; here the same amount of blood shows less the more melanin lies over it.
// Worked out once per head, on the vertices: nothing of it costs a frame.
//
// The two-layer model, its constants and the first version of the table of places
// follow src/cizici/renk.ts of "Nobody" (https://github.com/EddizEge/nobody):
//   MIT License. Copyright (c) 2026 Ediz Ege Mercan. The whole text is in
//   src/assets/avatar/LICENSE-nobody.
// Absorption of blood and melanin: Scott Prahl and Steven Jacques, omlc.org.
// Observer and daylight: CIE.
import { smooth } from './shape.js';

// Every 20 nm from 400 to 700: half of the original's, which is plenty for ratios.
const HBO2 = [266232, 480360, 102580, 44480, 26629.2, 20932.8, 24202.4, 53236, 32613.2, 50104, 3200, 942, 442, 319.6, 277.6, 290];
const HB = [223296, 407560, 413280, 23388.8, 14550, 20862, 31589.6, 46592, 53788, 37020, 14677.2, 6509.6, 4345.2, 3226.56, 2407.92, 1794.28];
const X = [0.01431, 0.13438, 0.34828, 0.2908, 0.09564, 0.0049, 0.06327, 0.2904, 0.5945, 0.9163, 1.0622, 0.85445, 0.4479, 0.1649, 0.04677, 0.01136];
const Y = [0.000396, 0.004, 0.023, 0.06, 0.13902, 0.323, 0.71, 0.954, 0.995, 0.87, 0.631, 0.381, 0.175, 0.061, 0.017, 0.0041];
const Z = [0.06785, 0.6456, 1.74706, 1.6692, 0.81295, 0.272, 0.07825, 0.0203, 0.0039, 0.00165, 0.0008, 0.00019, 0.00002, 0, 0, 0];
const D65 = [82.7549, 93.4318, 104.865, 117.812, 115.923, 109.354, 104.79, 104.405, 100, 95.788, 90.0062, 87.6987, 83.6992, 80.2146, 78.2842, 71.6091];
const LAYERS = D65.map((_, i) => { const l = 400 + 20 * i; return { melanin: 6.6e10 * l ** -3.33, rest: 7.84e7 * l ** -3.255, scatter: 2.3 * (l / 500) ** -1.421 }; });

// Daylight reflected by a spectrum r(i) → linear sRGB.
function toRgb(r) {
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < D65.length; i++) { const v = r(i) * D65[i]; x += v * X[i]; y += v * Y[i]; z += v * Z[i]; }
  return [3.2404542 * x - 1.5371385 * y - 0.4985314 * z, -0.969266 * x + 1.8760108 * y + 0.041556 * z, 0.0556434 * x - 0.2040259 * y + 1.0572252 * z];
}
const WHITE = toRgb(() => 1);

// melanin, blood: shares of the volume, oxygen: 0-1 → linear sRGB
export function skinColour(melanin, blood, oxygen) {
  return toRgb((i) => {
    const o = LAYERS[i], S = o.scatter, upper = 1.6 * (melanin * o.melanin + (1 - melanin) * o.rest), lower = 1.6 * (blood * 5.356e-4 * (oxygen * HBO2[i] + (1 - oxygen) * HB[i]) + (1 - blood) * o.rest);
    // Kubelka and Munk: a deep layer, and 0.6 mm of another one over it.
    const f = 1 + lower / S, deep = f - Math.sqrt(f * f - 1), a = 1 + upper / S, b = Math.sqrt(a * a - 1), t = b * S * 0.06, d = a * Math.sinh(t) + b * Math.cosh(t), back = Math.sinh(t) / d, through = b / d;
    const R = back + through * through * deep / (1 - back * deep);
    return 0.47 * R / (1 - 0.53 * R);                       // light turned back at the surface, from inside
  }).map((v, k) => Math.max(0, v / WHITE[k]));
}

const BLOOD = 0.023, OXYGEN = 0.75;
const light = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

// How much melanin a skin of this colour has, by its brightness. A light skin on a
// screen is brighter than any measured one (exposure), a dark one is as measured.
export function melaninOf(rgb) {
  const seen = light(rgb), want = seen / (1 + 1.6 * seen);
  let lo = Math.log(0.002), hi = Math.log(0.6);
  for (let i = 0; i < 18; i++) { const m = (lo + hi) / 2; if (light(skinColour(Math.exp(m), BLOOD, OXYGEN)) > want) lo = m; else hi = m; }
  return Math.exp((lo + hi) / 2);
}

const bump = (x, y, X0, Y0, rx, ry) => Math.exp(-(((x - X0) / rx) ** 2) - ((y - Y0) / ry) ** 2);

// What a place on the template head has, against a cheek: times the melanin, times the
// blood, and the blood's oxygen (little of it is what makes the skin under an eye blue).
export function placeOf(x, y, z) {
  const ax = Math.abs(x), front = smooth(0.045, 0.085, z);
  const ear = smooth(0.066, 0.076, ax) * smooth(0.235, 0.25, y) * (1 - smooth(0.33, 0.342, y)) * (1 - smooth(0.008, 0.024, z));
  const nose = front * Math.max(bump(ax, y, 0, 0.272, 0.013, 0.012), bump(ax, y, 0.014, 0.265, 0.007, 0.008)), ridge = front * bump(ax, y, 0, 0.292, 0.009, 0.014);
  const cheek = front * bump(ax, y, 0.043, 0.268, 0.018, 0.017), under = front * bump(ax, y, 0.030, 0.289, 0.015, 0.0055), lid = front * bump(ax, y, 0.031, 0.311, 0.015, 0.006);
  const chin = front * bump(ax, y, 0, 0.212, 0.018, 0.012), forehead = front * smooth(0.332, 0.352, y), neck = 1 - smooth(0.185, 0.212, y - 0.12 * Math.max(0, 0.05 - z));
  return [
    (1 - 0.30 * ear) * (1 - 0.06 * nose) * (1 + 0.22 * under) * (1 + 0.18 * lid) * (1 + 0.08 * forehead) * (1 + 0.10 * neck),
    1 + 0.85 * ear + 0.95 * nose + 0.25 * ridge + 0.55 * cheek + 0.20 * under + 0.30 * lid + 0.10 * chin - 0.05 * forehead,
    OXYGEN - 0.28 * under - 0.22 * lid - 0.05 * neck,
  ];
}

// skin: { r, g, b }, linear, the colour that was chosen or seen: a cheek's without its
// flush. much: how far from one even colour, 0-1.
// → (x, y, z of a point of the template head) → [r, g, b]: that colour times this
export function skinTones(skin, much = 1) {
  const m = melaninOf([skin.r, skin.g, skin.b]), usual = skinColour(m, BLOOD, OXYGEN), known = new Map();
  return (x, y, z) => {
    const [a, b, o] = placeOf(x, y, z), i = Math.round(a * 40), j = Math.round(b * 40), k = Math.round(o * 50), key = i * 1e6 + j * 1e3 + k;
    let t = known.get(key);
    if (!t) known.set(key, t = skinColour(m * i / 40, BLOOD * j / 40, k / 50).map((v, c) => Math.min(1.3, Math.max(0.7, 1 + (v / Math.max(1e-4, usual[c]) - 1) * much))));
    return t;
  };
}
