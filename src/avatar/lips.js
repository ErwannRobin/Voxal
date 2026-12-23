// The lips of GNM's head: which vertices are the upper one's and which the lower one's,
// how far each is from where they meet, and a mouth that closes. GNM's own is slack: at
// rest its teeth show, and a pressed mouth goes through itself. Used for the photo heads
// (gnm-head.js) and to paint them (photo-bake.js). No imports, no DOM.
const BINS = 17, REACH = 0.013;              // across the mouth; metres over which the skin follows
const PRESSED = -0.0005;                     // lips that touch give way a little
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };

// head: gnm-file.js's parse() of gnm-head.bin; pos: its vertices at rest, metres; n: how
// many of them. → { ids: those near the mouth; low: 0 the upper lip's, 1 the lower one's;
// far: metres to where the lips meet, along the skin's front; along: 0-1 from the
// mouth's one corner to the other; lip: 0-1 }, one entry each
export function lipsOf(head, pos, n) {
  const { a } = head, [, s, c, scale] = head.shapeByName.get('jaw_drop'), jaw = new Float32Array(n);
  let most = 0;
  for (let i = s; i < s + c; i++) if (a.shapeIndex[i] < n) { jaw[a.shapeIndex[i]] = -a.shapeDelta[3 * i + 1] * scale; most = Math.max(most, jaw[a.shapeIndex[i]]); }
  // The lips' own vertices, and how far they reach to the sides.
  const red = [];
  for (let i = 0; i < n; i++) if (a.cls[i] === 0 && a.aux[i] > 200) red.push(i);
  const x0 = Math.min(...red.map((i) => pos[3 * i])), x1 = Math.max(...red.map((i) => pos[3 * i])), lowOf = (i) => smooth(0.3, 0.6, jaw[i] / most), at = (x) => clamp((x - x0) / (x1 - x0), 0, 1);
  // Where they meet, in every part of the mouth: the lowest of one, the highest of the other.
  const up = new Array(BINS).fill(null), down = new Array(BINS).fill(null);
  for (const i of red) {
    const b = Math.round(at(pos[3 * i]) * (BINS - 1)), y = pos[3 * i + 1], low = lowOf(i);
    if (low < 0.5 && (up[b] === null || y < pos[3 * up[b] + 1])) up[b] = i;
    if (low >= 0.5 && (down[b] === null || y > pos[3 * down[b] + 1])) down[b] = i;
  }
  const line = [];
  for (let b = 0; b < BINS; b++) for (const i of [up[b], down[b]]) if (i !== null) line.push(i);
  const out = { ids: [], low: [], far: [], along: [], lip: [], x0, x1 };
  for (let i = 0; i < n; i++) {
    if (a.cls[i] > 1 || Math.abs(pos[3 * i]) > 0.05) continue;
    let d = Infinity;
    for (const j of line) d = Math.min(d, Math.hypot(pos[3 * i] - pos[3 * j], pos[3 * i + 1] - pos[3 * j + 1], pos[3 * i + 2] - pos[3 * j + 2]));
    if (d > REACH) continue;
    out.ids.push(i); out.low.push(lowOf(i)); out.far.push(d); out.along.push(at(pos[3 * i])); out.lip.push(a.cls[i] ? 0 : a.aux[i] / 255);
  }
  return out;
}

// How shut the mouth is meant to be, 0-1. shape: (the tracker's name) → 0-1
export function shutness(shape) {
  const two = (n) => ((shape(n + 'Left') || 0) + (shape(n + 'Right') || 0)) / 2, s = (n) => shape(n) || 0;
  return (1 - smooth(0.05, 0.20, s('jawOpen') - 0.8 * s('mouthClose'))) * (1 - smooth(0.15, 0.5, two('mouthUpperUp'))) * (1 - smooth(0.2, 0.55, two('mouthLowerDown'))) * (1 - smooth(0.15, 0.45, s('mouthFunnel'))) * (1 - smooth(0.05, 0.3, s('tongueOut')));
}

// lips: lipsOf()'s. → shut(pos, k): moves them together by k of what is between them, and
// apart where they went through each other
export function createSeal(lips) {
  const { ids, low, far, along, lip } = lips, n = ids.length, top = new Float32Array(BINS), under = new Float32Array(BINS), gap = new Float32Array(BINS), move = new Float32Array(BINS);
  const pull = far.map((d) => 1 - smooth(0.0015, REACH, d)), edge = ids.map((_, j) => lip[j] > 0.78 && far[j] < 0.006);
  return (pos, k) => {
    top.fill(Infinity); under.fill(-Infinity);
    for (let j = 0; j < n; j++) {
      if (!edge[j]) continue;
      const b = Math.round(along[j] * (BINS - 1)), y = pos[3 * ids[j] + 1];
      if (low[j] < 0.5) { if (y < top[b]) top[b] = y; } else if (y > under[b]) under[b] = y;
    }
    for (let b = 0; b < BINS; b++) { const g = top[b] - under[b]; gap[b] = !Number.isFinite(g) || b === 0 || b === BINS - 1 ? 0 : g > PRESSED ? (g - PRESSED) * k : Math.min(0, g - 2 * PRESSED); }
    // The skin is one piece: no steps from one part of the mouth to the next.
    for (let b = 0; b < BINS; b++) { const l = gap[Math.max(0, b - 1)], r = gap[Math.min(BINS - 1, b + 1)]; move[b] = (l + 2 * gap[b] + r) / 4; }
    for (let j = 0; j < n; j++) {
      const u = along[j] * (BINS - 1), b = Math.min(BINS - 2, u | 0), d = move[b] + (move[b + 1] - move[b]) * (u - b);
      if (d) pos[3 * ids[j] + 1] += (low[j] - 0.5) * d * pull[j];
    }
  };
}
