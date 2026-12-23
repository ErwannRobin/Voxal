// Draws a photo head's picture (photo.js) over in a style: comic, manga, painting...
// It is done on the sender's device, before anything is sent: others get the drawing,
// never the skin it was made from. How each is then lit is photo-look.js's.
// docs/avatar-lookalike.md. No imports, no DOM.

const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const mix = (a, b, k) => a + (b - a) * k;
const lum = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
const EYES = [0.0308, 0.3032];                            // the plain head's, metres

// One channel, blurred by three boxes: nearly a bell.
export function soft(f, S, r) {
  let a = f;
  for (let t = 0; t < 3; t++) for (const [step, across] of [[1, S], [S, 1]]) {
    const to = new Float32Array(S * S), w = 2 * r + 1;
    for (let l = 0; l < S; l++) {
      const s = l * across, at = (i) => a[s + clamp(i, 0, S - 1) * step];
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += at(i);
      for (let i = 0; i < S; i++) { to[s + i * step] = sum / w; sum += at(i + r + 1) - at(i - r); }
    }
    a = to;
  }
  return a;
}

// Kuwahara's filter: each point takes the mean of the calmest of the four squares it is
// a corner of. Flat patches with hard edges, like strokes of a brush.
export function strokes(px, S, r) {
  const N = S + 1, sums = [0, 1, 2, 3].map(() => new Float64Array(N * N));
  for (let y = 0; y < S; y++) {
    const row = [0, 0, 0, 0];
    for (let x = 0; x < S; x++) {
      const o = 4 * (y * S + x), l = lum(px[o], px[o + 1], px[o + 2]);
      row[0] += px[o]; row[1] += px[o + 1]; row[2] += px[o + 2]; row[3] += l * l;
      for (let c = 0; c < 4; c++) sums[c][(y + 1) * N + x + 1] = sums[c][y * N + x + 1] + row[c];
    }
  }
  const out = new Uint8ClampedArray(px.length), box = (s, x0, y0, x1, y1) => s[y1 * N + x1] - s[y0 * N + x1] - s[y1 * N + x0] + s[y0 * N + x0];
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let best = Infinity, r0 = 0, g0 = 0, b0 = 0;
    for (let q = 0; q < 4; q++) {
      const x0 = Math.max(0, q & 1 ? x : x - r), x1 = Math.min(S, (q & 1 ? x + r : x) + 1), y0 = Math.max(0, q & 2 ? y : y - r), y1 = Math.min(S, (q & 2 ? y + r : y) + 1), n = (x1 - x0) * (y1 - y0);
      const R = box(sums[0], x0, y0, x1, y1) / n, Gr = box(sums[1], x0, y0, x1, y1) / n, B = box(sums[2], x0, y0, x1, y1) / n, l = lum(R, Gr, B), v = box(sums[3], x0, y0, x1, y1) / n - l * l;
      if (v < best) { best = v; r0 = R; g0 = Gr; b0 = B; }
    }
    const o = 4 * (y * S + x);
    out[o] = r0; out[o + 1] = g0; out[o + 2] = b0; out[o + 3] = px[o + 3];
  }
  return out;
}

const lightness = (px, S) => { const f = new Float32Array(S * S); for (let o = 0; o < S * S; o++) f[o] = lum(px[4 * o], px[4 * o + 1], px[4 * o + 2]); return f; };

// Where a pen would draw: thin dark places, darker than what is round them by a share
// of the light there. → 0-1 a point
export function lines(l, S, { wide = 2, from = 0.05, to = 0.12 } = {}) {
  const a = soft(l, S, Math.max(1, Math.round(wide * S / 1024 / 2))), b = soft(l, S, Math.max(2, Math.round(wide * 2.2 * S / 1024))), out = new Float32Array(S * S);
  for (let o = 0; o < S * S; o++) out[o] = smooth(from, to, (b[o] - a[o]) / (b[o] + 12));
  return out;
}

const hash = (x, y, z) => { const v = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453; return v - Math.floor(v); };
function noise(x, y, z) {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), e = (t) => t * t * (3 - 2 * t), a = e(x - i), b = e(y - j), c = e(z - k), at = (u, v, w) => hash(i + u, j + v, k + w);
  return mix(mix(mix(at(0, 0, 0), at(1, 0, 0), a), mix(at(0, 1, 0), at(1, 1, 0), a), b), mix(mix(at(0, 0, 1), at(1, 0, 1), a), mix(at(0, 1, 1), at(1, 1, 1), a), b), c);
}

// More or less colour, about its own grey.
const vivid = (c, k) => { const g = lum(...c); return c.map((v) => clamp(g + (v - g) * k, 0, 255)); };

export const YELLOW = [255, 214, 46], BLUE = [58, 118, 186];
const PAPER = [250, 246, 236];

// skin: RGBA, S x S; hair: { pixels: RGBA (alpha: how much is hair), size, around: the same
// of the hair all around, or none } or null;
// rest: where on the plain head each point of the skin is (3 numbers a point, metres;
// y 0: nowhere); lip: 0-1 a point. → { skin: RGBA, hair, around: RGBA | null }, new ones.
// glasses: true when the person wears some: a simple drawing has its own, and leaves out
// what the picture shows of them.
export function drawOver(style, skin, S, hair, rest, lip, glasses = false) {
  const how = HOW[style];
  if (!how) return { skin, hair: hair && hair.pixels, around: hair && hair.around || null };
  // The skin's own usual colour: the cheeks and the forehead.
  const some = [[], [], []];
  for (let o = 0; o < S * S; o += 7) { const y = rest[3 * o + 1], x = Math.abs(rest[3 * o]); if (y > 0.24 && y < 0.285 && x > 0.022 && x < 0.055) for (let c = 0; c < 3; c++) some[c].push(skin[4 * o + c]); }
  const tone = some.map((v) => v.sort((a, b) => a - b)[v.length >> 1] || 160);
  const out = new Uint8ClampedArray(skin.length);
  how.skin(skin, S, { tone, light: lum(...tone), rest, lip, out, glasses });
  for (let o = 3; o < out.length; o += 4) out[o] = 255;
  let locks = null, around = null;
  if (hair) {
    const n = hair.size, sums = [0, 0, 0, 0];
    for (let o = 0; o < n * n; o++) if (hair.pixels[4 * o + 3] > 200) { for (let c = 0; c < 3; c++) sums[c] += hair.pixels[4 * o + c]; sums[3]++; }
    const usual = sums.slice(0, 3).map((v) => v / Math.max(1, sums[3]));
    const over = (pixels) => {
      // How far inside the hair each point is, from 0 at its edge.
      const a = new Float32Array(n * n), to = new Uint8ClampedArray(pixels.length);
      for (let o = 0; o < n * n; o++) a[o] = pixels[4 * o + 3] / 255;
      how.hair(pixels, n, { tone: usual, light: lum(...usual), inside: soft(a, n, 2), out: to });
      for (let o = 3; o < to.length; o += 4) to[o] = pixels[o];
      return to;
    };
    locks = over(hair.pixels);
    around = hair.around ? over(hair.around) : null;
  }
  return { skin: out, hair: locks, around };
}

// --- The styles -----------------------------------------------------------------------

// Light in a few flat steps about the skin's own. steps: [[how light, against it, up to here], [its colour's share], ...]
const step = (v, edges, values, w = 0.02) => { let out = values[0]; edges.forEach((e, i) => { out = mix(out, values[i + 1], smooth(e - w, e + w, v)); }); return out; };

function flatSkin(px, S, { light, out }, { brush, edges, values, rich, ink, pen, warm = 0 }) {
  const flat = strokes(strokes(px, S, brush), S, brush), l = lightness(px, S), black = lines(l, S, pen);
  // A dark skin made as rich as a fair one turns red.
  rich = rich && mix(0.95, rich, smooth(70, 160, light));
  for (let o = 0; o < S * S; o++) {
    const q = 4 * o, c = [flat[q], flat[q + 1], flat[q + 2]], L = lum(...c), to = step(L / light, edges, values), d = vivid(c.map((v) => v * to * light / Math.max(8, L)), rich);
    // Shadows on skin go to red, not to grey.
    const s = warm * (1 - smooth(0.6, 0.95, to));
    d[0] *= 1 + 0.10 * s; d[2] *= 1 - 0.10 * s;
    for (let k = 0; k < 3; k++) out[q + k] = mix(d[k], ink[k], black[o]);
  }
}
function flatHair(px, n, { light, inside, out }, { brush, edges, values, rich, ink, pen, rim = 0.62 }) {
  const flat = strokes(px, n, brush), black = lines(lightness(px, n), n, pen);
  for (let o = 0; o < n * n; o++) {
    const q = 4 * o, c = [flat[q], flat[q + 1], flat[q + 2]], L = lum(...c), to = step(L / Math.max(10, light), edges, values), base = Math.max(light, 26), d = vivid(c.map((v) => v * to * base / Math.max(6, L)), rich), k = Math.max(black[o] * 0.8, 1 - smooth(rim, rim + 0.14, inside[o]));
    for (let j = 0; j < 3; j++) out[q + j] = mix(d[j], ink[j], k);
  }
}

// What a simple cartoon keeps of a face: brows, the nose's shadow, the mouth, a beard.
function simpleSkin(px, S, { light, rest, lip, out, glasses }, { base, ink, lipColour, hairy }) {
  const l = lightness(px, S), calm = soft(l, S, 3), wide = soft(l, S, 14), pen = lines(l, S, { wide: 5, from: 0.05, to: 0.13 });
  // A moustache is a shape of its own, whole or not at all: a lamp on one side must not
  // take half of it.
  const under = (o) => { const x = Math.abs(rest[3 * o]), y = rest[3 * o + 1]; return smooth(0.0006, -0.0006, y - 0.2548 + 5 * x * x) * smooth(0.240, 0.242, y) * smooth(0.031, 0.027, x) * (1 - lip[o]) * smooth(0.0, 0.02, rest[3 * o + 2]); };
  let dark = 0, all = 0;
  for (let o = 0; o < S * S; o++) if (rest[3 * o + 1] > 0) { const w = under(o); if (w > 0.5) { all++; if (calm[o] < 0.62 * light) dark++; } }
  const grown = smooth(0.18, 0.32, dark / Math.max(1, all));
  for (let o = 0; o < S * S; o++) {
    const q = 4 * o, x = Math.abs(rest[3 * o]), y = rest[3 * o + 1], z = rest[3 * o + 2], v = calm[o] / light;
    let c = base, k = 0;
    if (y > 0 && z > 0) {
      const brow = smooth(glasses ? 0.015 : 0.010, glasses ? 0.018 : 0.014, y - EYES[1] - 0.10 * Math.max(0, 0.02 - x)) * smooth(0.040, 0.034, y - EYES[1]) * smooth(0.007, 0.010, x) * smooth(0.060, 0.056, x);
      k = Math.max(k, brow * (1 - smooth(0.60, 0.74, v)));
      const nose = smooth(0.256, 0.259, y) * smooth(0.272, 0.266, y) * smooth(0.019, 0.016, x) * smooth(0.085, 0.092, z);
      k = Math.max(k, nose * smooth(0.5, 0.9, pen[o]) * 0.85);
      const mouth = lip[o] * smooth(0.3, 0.8, pen[o]) * smooth(0.034, 0.028, x);
      // A beard: dark all over, below the nose and beside the mouth.
      const low = smooth(0.256, 0.250, y) * (1 - lip[o]) * (1 - smooth(0.50, 0.66, Math.max(v, wide[o] / light))) * smooth(0.195, 0.205, y) * smooth(0.0, 0.02, z);
      const beard = smooth(0.35, 0.65, Math.max(low, under(o) * grown));
      if (lip[o] > 0) c = base.map((b, i) => mix(b, lipColour[i], lip[o]));
      if (beard > 0) c = c.map((b, i) => mix(b, hairy[i], beard));
      k = Math.max(k, mouth);
    }
    for (let i = 0; i < 3; i++) out[q + i] = mix(c[i], ink[i], k);
  }
}
function simpleHair(px, n, { tone, light, inside, out }, { ink, rich, lift, line = 0.35, rim = 0.60 }) {
  const c = vivid(tone.map((v) => Math.min(235, v * lift + 14)), rich), d = c.map((v) => v * 0.78), flat = lightness(strokes(px, n, 6), n), pen = lines(lightness(px, n), n, { wide: 7, from: 0.10, to: 0.22 });
  for (let o = 0; o < n * n; o++) {
    const dark = 1 - smooth(0.62, 0.70, flat[o] / Math.max(10, light)), k = Math.max(line * pen[o], 1 - smooth(rim, rim + 0.12, inside[o]));
    for (let j = 0; j < 3; j++) out[4 * o + j] = mix(mix(c[j], d[j], dark), ink[j], k);
  }
}

const INK = [24, 18, 26];
const HOW = {
  // An animated film's: even, clean and a little warmer; no pores, no blotches.
  film: {
    skin(px, S, t) {
      const flat = strokes(px, S, 5), l = lightness(flat, S), even = soft(l, S, 10);
      for (let o = 0; o < S * S; o++) {
        const q = 4 * o, L = l[o], to = mix(even[o], L, smooth(0.04, 0.22, Math.abs(L - even[o]) / t.light) * 0.9 + 0.1), d = vivid([0, 1, 2].map((k) => flat[q + k] * to / Math.max(6, L)), 1.16);
        t.out[q] = d[0] * 1.05 + 6; t.out[q + 1] = d[1] * 1.03 + 4; t.out[q + 2] = d[2] * 1.02 + 4;
      }
    },
    hair(px, n, t) {
      const flat = strokes(px, n, 3);
      for (let o = 0; o < n * n; o++) { const q = 4 * o, d = vivid([flat[q], flat[q + 1], flat[q + 2]], 1.25); for (let k = 0; k < 3; k++) t.out[q + k] = d[k] * 1.12 + 8; }
    },
  },
  comic: {
    skin: (px, S, t) => flatSkin(px, S, t, { brush: 7, edges: [0.28, 0.52, 0.80, 1.10], values: [0.20, 0.60, 0.92, 1.22, 1.38], rich: 1.35, ink: INK, pen: { wide: 4, from: 0.05, to: 0.11 }, warm: 0.5 }),
    hair: (px, n, t) => flatHair(px, n, t, { brush: 4, edges: [0.7, 1.35, 2.1], values: [0.35, 1.0, 1.9, 3.0], rich: 1.5, ink: INK, pen: { wide: 8, from: 0.10, to: 0.20 } }),
  },
  manga: {
    skin(px, S, t) {
      flatSkin(px, S, t, { brush: 7, edges: [0.32, 0.52, 0.70], values: [0.0, 0.42, 0.72, 1], rich: 0, ink: [12, 10, 14], pen: { wide: 4, from: 0.045, to: 0.10 } });
      // Paper is the skin, whoever's; a dark one gets the lightest of the tones.
      const paper = mix(196, 255, smooth(70, 130, t.light));
      for (let o = 0; o < S * S; o++) { const q = 4 * o, v = t.out[q] / t.light * paper; t.out[q] = t.out[q + 1] = t.out[q + 2] = v; }
    },
    hair(px, n, t) {
      // Dark hair is ink with a shine, fair hair paper with strands.
      const fair = smooth(80, 150, t.light);
      flatHair(px, n, t, { brush: 4, edges: [1.25, 2.0], values: [1, 1, 1], rich: 0, ink: [12, 10, 14], pen: { wide: 6, from: 0.08, to: 0.18 } });
      const flat = lightness(strokes(px, n, 4), n);
      for (let o = 0; o < n * n; o++) { const q = 4 * o, was = t.out[q] / Math.max(26, t.light), v = flat[o] / Math.max(10, t.light), dark = mix(12, 150, smooth(1.5, 1.8, v)) + 100 * smooth(2.4, 2.8, v), light = mix(190, 255, smooth(0.8, 0.9, v)); t.out[q] = t.out[q + 1] = t.out[q + 2] = mix(12, mix(dark, light, fair), clamp(was, 0, 1)); }
    },
  },
  clear: {
    // A little lighter than the camera saw it, and a dark skin stays a dark one.
    skin: (px, S, t) => simpleSkin(px, S, t, { base: vivid(t.tone.map((v) => Math.min(255, v * clamp(216 / t.light, 1, mix(1.14, 1.4, smooth(80, 130, t.light))))), 0.86), ink: INK, lipColour: vivid(t.tone.map((v, i) => v * [1.02, 0.74, 0.74][i] * clamp(205 / t.light, 1, 1.3)), 1.1), hairy: t.tone.map((v) => v * 0.34) }),
    hair: (px, n, t) => simpleHair(px, n, t, { ink: INK, rich: 1.4, lift: 1.5 }),
  },
  yellow: {
    skin: (px, S, t) => simpleSkin(px, S, t, { base: YELLOW, ink: INK, lipColour: [236, 172, 60], hairy: [206, 172, 104] }),
    hair: (px, n, t) => simpleHair(px, n, t, { ink: INK, rich: 1.7, lift: 1.7, line: 0 }),
  },
  // People of a blue moon: their own faces, striped.
  blue: {
    skin(px, S, { light, rest, lip, out }) {
      const flat = strokes(px, S, 2);
      for (let o = 0; o < S * S; o++) {
        const q = 4 * o, x = rest[3 * o], ax = Math.abs(x), y = rest[3 * o + 1], z = rest[3 * o + 2], L = lum(px[q], px[q + 1], px[q + 2]) / light, m = lum(flat[q], flat[q + 1], flat[q + 2]) / light, v = clamp(0.55 * L + 0.45 * m, 0.08, 1.6);
        let c = BLUE.map((b, i) => (v < 1 ? b * v ** [1.25, 1.05, 0.85][i] : b + (255 - b) * (v - 1) * 0.55));
        if (y > 0) {
          // Bands that run back from the middle of the face, alike on both sides.
          const w = noise(ax * 55, y * 55, z * 30 + 3) * 1.7, run = (y - 0.29) * 150 - ax * 70 * Math.sign(y - 0.262) + w * 2.6, band = smooth(0.42, 0.86, Math.sin(run)) * smooth(0.012, 0.034, ax + Math.max(0, y - 0.335) * 0.9) * smooth(0.30, 0.55, noise(ax * 32 + 7, y * 26, 1));
          const eye = 1 - smooth(0.016, 0.026, Math.hypot((ax - EYES[0]) * 0.8, y - EYES[1]));
          c = c.map((b, i) => b * mix(1, [0.45, 0.55, 0.68][i], band * (1 - lip[o]) * (1 - eye)));
          c = c.map((b, i) => mix(b, [96, 92, 158][i] * v, lip[o] * 0.75));
          // Small lights under the skin.
          for (const [cx, cy, r] of LIGHTS) { const d = Math.hypot(ax - cx, y - cy); if (d < r * 2.2) c = c.map((b, i) => mix(b, [206, 246, 255][i], 1 - smooth(r * 0.35, r * 1.5, d))); }
        }
        for (let i = 0; i < 3; i++) out[q + i] = c[i];
      }
    },
    hair(px, n, { light, out }) {
      for (let o = 0; o < n * n; o++) { const q = 4 * o, v = clamp(lum(px[q], px[q + 1], px[q + 2]) / Math.max(12, light), 0.2, 2.6); out[q] = 30 * v; out[q + 1] = 30 * v; out[q + 2] = 40 * v; }
    },
  },
  paint: {
    skin(px, S, t) { oils(px, S, t.out, 6, t.light); },
    hair(px, n, t) { oils(px, n, t.out, 4, Math.max(40, t.light)); },
  },
  sketch: {
    skin(px, S, t) { pencil(px, S, t.out, t.light, 5); },
    hair(px, n, t) { pencil(px, n, t.out, Math.max(t.light * 1.5, 80), 4, 0.86); },
  },
  pop: {
    skin(px, S, { light, lip, out }) {
      const flat = strokes(strokes(px, S, 7), S, 5), pen = lines(lightness(px, S), S, { wide: 5, from: 0.06, to: 0.12 }), colours = [[40, 16, 92], [226, 40, 128], [255, 142, 176], [255, 226, 210]];
      for (let o = 0; o < S * S; o++) {
        const q = 4 * o, v = lum(flat[q], flat[q + 1], flat[q + 2]) / light, k = v < 0.42 ? 0 : v < 0.74 ? 1 : v < 1.03 ? 2 : 3;
        for (let i = 0; i < 3; i++) out[q + i] = mix(mix(colours[k][i], [232, 24, 56][i], k ? lip[o] : 0), colours[0][i], pen[o]);
      }
    },
    hair(px, n, { light, inside, out }) {
      const flat = lightness(strokes(px, n, 5), n), colours = [[40, 16, 92], [255, 208, 0], [255, 244, 150]];
      for (let o = 0; o < n * n; o++) { const v = flat[o] / Math.max(10, light), k = v < 0.72 || inside[o] < 0.66 ? 0 : v < 1.7 ? 1 : 2; for (let i = 0; i < 3; i++) out[4 * o + i] = colours[k][i]; }
    },
  },
  statue: {
    skin(px, S, { light, rest, out }) {
      const l = soft(lightness(px, S), S, 1), wide = soft(l, S, 24);
      for (let o = 0; o < S * S; o++) {
        // Only what is small stays: brows and lips are cut into the stone, not coloured.
        const d = clamp((l[o] - wide[o]) / light, -0.5, 0.3), x = rest[3 * o], y = rest[3 * o + 1], z = rest[3 * o + 2], vein = Math.abs(noise(x * 38 + 3 * noise(y * 30, z * 30, 2), y * 38, z * 38) - 0.5), v = 0.90 + 0.46 * d - 0.05 * (1 - smooth(0, 0.10, vein));
        out[4 * o] = 238 * v; out[4 * o + 1] = 234 * v; out[4 * o + 2] = 226 * v;
      }
    },
    hair(px, n, { light, out }) {
      const l = lightness(px, n), wide = soft(l, n, 9);
      for (let o = 0; o < n * n; o++) { const v = clamp(0.76 + 0.42 * (l[o] - wide[o]) / Math.max(18, wide[o]) + 0.10 * clamp(l[o] / Math.max(12, light) - 1, -1, 1), 0.32, 1.02); out[4 * o] = 236 * v; out[4 * o + 1] = 231 * v; out[4 * o + 2] = 222 * v; }
    },
  },
};
export const DRAWN = Object.keys(HOW);

const LIGHTS = [[0.004, 0.350, 0.0011], [0.011, 0.356, 0.0009], [0.020, 0.352, 0.0012], [0.030, 0.346, 0.0010], [0.042, 0.338, 0.0011], [0.052, 0.326, 0.0012], [0.047, 0.283, 0.0010], [0.041, 0.276, 0.0012], [0.049, 0.268, 0.0009],
  [0.036, 0.266, 0.0010], [0.056, 0.258, 0.0011], [0.007, 0.300, 0.0008], [0.009, 0.289, 0.0009], [0.030, 0.243, 0.0009], [0.041, 0.236, 0.0010], [0.016, 0.212, 0.0009]];

// Oil paint: large strokes, fine ones only at the edges, richer colours, a canvas.
function oils(px, S, out, r, light) {
  const big = strokes(strokes(px, S, r + 3), S, r), fine = strokes(px, S, Math.max(2, r - 3)), l = lightness(px, S), edge = soft(lines(l, S, { wide: 4, from: 0.03, to: 0.10 }), S, 2);
  for (let o = 0; o < S * S; o++) {
    const q = 4 * o, x = o % S, y = Math.floor(o / S), k = clamp(edge[o] * 1.6, 0, 1), c = [0, 1, 2].map((i) => mix(big[q + i], fine[q + i], k)), v = lum(...c) / light;
    // Shadows cool, lights warm, and the brush's own ridges.
    const ridge = 0.05 * (noise(x * 0.10 + 3 * noise(x * 0.012, y * 0.012, 4), y * 0.022, 1) - 0.5) * 2, d = vivid(c, 1.2), t = smooth(0.5, 1.2, v);
    out[q] = d[0] * mix(1.04, 1.18, t) * (1 + ridge); out[q + 1] = d[1] * mix(1.05, 1.18, t) * (1 + ridge); out[q + 2] = d[2] * mix(1.24, 1.12, t) * (1 + ridge);
  }
}

// Pencil on paper: lines, and a grey that photo-look.js hatches where it is drawn (hatching
// here would neither stay sharp nor fit in the picture's bytes).
function pencil(px, S, out, light, wide, dense = 0.45) {
  const l = lightness(strokes(px, S, 4), S), pen = lines(lightness(px, S), S, { wide, from: 0.03, to: 0.14 }), lead = [58, 54, 62];
  for (let o = 0; o < S * S; o++) {
    const k = Math.max(pen[o] * 0.92, dense * (1 - smooth(0.15, 0.95, l[o] / light)));
    for (let i = 0; i < 3; i++) out[4 * o + i] = mix(PAPER[i], lead[i], k);
  }
}
