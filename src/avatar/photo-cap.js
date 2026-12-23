// The hair of a photo head all around it: how far it stands off the skull, measured on
// its outline in every picture, and what it looks like there, painted from all of them.
// The one of the bowed head gives the top. photo-hair.js says how it is laid out, on a
// disc round the crown; photo-worker.js calls this. docs/avatar-lookalike.md. No DOM.
import { MID, LOW, CELLS, THICK, skullOn, onDisc, discAt, toDisc, capGrid, distance } from './photo-hair.js';
import { blur, blurOne, streak } from './photo-bake.js';

// From the front the outline is the picture's own (photo-bake.js), strand by strand, so
// there the cap ends a little before it.
const INSET = 0.004;
const SIDE_AZ = 1.9;                               // radians from the front: as far back as a picture sees
const RAYS = 90, STEP = 0.0015, REACH = 0.125;    // a turn, metres, metres
const N = 96;                                     // cells of the disc while measuring
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const luma = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
const middle = (v) => v.sort((a, b) => a - b)[v.length >> 1];

// One picture and the pose it was taken in, for points of the head's own space.
export function lensOf(view, st, pivot) {
  const { crop: C, size: W, hairSize: H, pixels: px, hair } = view.wide, R = st.R, T = st.t, k = W / C.side, hk = H / C.side;
  const x0 = Math.max(0, C.x) + 2, y0 = Math.max(0, C.y) + 2, x1 = Math.min(view.w, C.x + C.side) - 2, y1 = Math.min(view.h, C.y + C.side) - 2;
  const at = [0, 0], calm = blurOne(hair instanceof Float32Array ? hair : Float32Array.from(hair), H, Math.max(1, Math.round(0.010 * st.f / Math.hypot(...T) * hk)));
  return {
    // 0-1: hair all round it, so whatever its colour it is hair.
    deep([u, v]) { return smooth(0.90, 0.99, calm[clamp(Math.round((v - C.y) * hk - 0.5), 0, H - 1) * H + clamp(Math.round((u - C.x) * hk - 0.5), 0, H - 1)]); },
    right: [R[0], R[1], R[2]], up: [R[3], R[4], R[5]], toward: [R[6], R[7], R[8]], far: Math.hypot(...T),
    eye: [0, 1, 2].map((i) => pivot[i] - (R[i] * T[0] + R[3 + i] * T[1] + R[6 + i] * T[2])),
    // Where a point is in the picture, px.
    place(x, y, z) {
      x -= pivot[0]; y -= pivot[1]; z -= pivot[2];
      const d = -(R[6] * x + R[7] * y + R[8] * z + T[2]);
      at[0] = view.w / 2 + st.f * (R[0] * x + R[1] * y + R[2] * z + T[0]) / d; at[1] = view.h / 2 - st.f * (R[3] * x + R[4] * y + R[5] * z + T[1]) / d;
      return at;
    },
    // How much of it is hair, 0-1; under 0: outside the picture.
    hair([u, v]) {
      if (u < x0 || v < y0 || u > x1 || v > y1) return -1;
      const x = clamp((u - C.x) * hk - 0.5, 0, H - 1.001), y = clamp((v - C.y) * hk - 0.5, 0, H - 1.001), i = x | 0, j = y | 0, a = x - i, b = y - j, o = j * H + i;
      return (hair[o] * (1 - a) + hair[o + 1] * a) * (1 - b) + (hair[o + H] * (1 - a) + hair[o + H + 1] * a) * b;
    },
    colour([u, v], c) {
      const x = clamp((u - C.x) * k - 0.5, 0, W - 1.001), y = clamp((v - C.y) * k - 0.5, 0, W - 1.001), i = x | 0, j = y | 0, a = x - i, b = y - j, o = 4 * (j * W + i);
      for (let n = 0; n < 3; n++) c[n] = (px[o + n] * (1 - a) + px[o + 4 + n] * a) * (1 - b) + (px[o + 4 * W + n] * (1 - a) + px[o + 4 * W + 4 + n] * a) * b;
      return c;
    },
  };
}

// The Hair Segmenter knows faces that look at it: of a bowed head it may see half the
// hair. What has the colour of the front picture's hair, on the skull or close to it, is
// hair as well. ref: usual()'s, from the front; most: metres, the thickest hair elsewhere.
function complete(view, lens, ref, most) {
  const { hair, hairSize: H, crop: C } = view.wide, out = Float32Array.from(hair), c = [0, 0, 0], q = C.side / H, [mx, my] = lens.place(...MID).slice();
  const edge = lens.place(MID[0] + lens.up[0] * 0.11, MID[1] + lens.up[1] * 0.11, MID[2] + lens.up[2] * 0.11), r = Math.hypot(edge[0] - mx, edge[1] - my), top = Math.atan2(my - edge[1], edge[0] - mx), end = (0.115 + most) / 0.11;
  for (let j = 0; j < H; j++) for (let i = 0; i < H; i++) {
    const o = j * H + i, u = C.x + (i + 0.5) * q, v = C.y + (j + 0.5) * q, far = Math.hypot(u - mx, v - my) / r;
    if (out[o] > 0.9 || far > end + 0.2 || lens.hair([u, v]) < 0) continue;
    // Not below the forehead: brows, eyes and beards may have its colour.
    const p = Math.atan2(my - v, u - mx) - top;
    if (Math.cos(p) * far < view.hairFrom) continue;
    lens.colour([u, v], c);
    const like = near(c, ref) * (1 - smooth(end, end + 0.2, far));
    if (like > out[o]) out[o] = like;
  }
  return out;
}
const logs = (c) => { const g = Math.log(c[1] + 8); return [Math.log(luma(...c) + 8), Math.log(c[0] + 8) - g, Math.log(c[2] + 8) - g]; };
// Not the wall between two curls.
const trust = (L, at, c, ref) => { const k = L.deep(at); return k === 1 ? 1 : k + (1 - k) * near(c, ref); };
function near(c, { mean, sd }) {           // 0-1: is it a colour of this hair
  const l = logs(c);
  let e = 0;
  for (let i = 0; i < 3; i++) e += ((l[i] - mean[i]) / sd[i]) ** 2;
  return 1 - smooth(4, 9, e);
}
function usual(colours) {
  if (colours.length < 200) return null;
  const all = colours.map(logs), mean = [0, 1, 2].map((i) => middle(all.map((l) => l[i])));
  return { mean, sd: [0, 1, 2].map((i) => clamp(1.5 * middle(all.map((l) => Math.abs(l[i] - mean[i]))), [0.22, 0.07, 0.07][i], [0.6, 0.2, 0.2][i])) };
}

// A bowed face is seen from above, and the landmarks say less of a turn than there is:
// 0.45 for 0.55 rad, 0.61 for 0.75. The face stays where it is, the head turns on.
const FACE = [0, 0.285, 0.085], MORE = 0.2;
function bowedOn(st, pivot) {
  const { R, t } = st, a = MORE * Math.asin(clamp(-R[5], -1, 1)), s = Math.sin(a), c = Math.cos(a), Q = [0, 1, 2].map((j) => R[j]);
  for (let j = 0; j < 3; j++) { Q[3 + j] = R[3 + j] * c - R[6 + j] * s; Q[6 + j] = R[3 + j] * s + R[6 + j] * c; }
  return { ...st, R: Q, t: [0, 1, 2].map((i) => t[i] + FACE.reduce((sum, x, j) => sum + (R[3 * i + j] - Q[3 * i + j]) * (x - pivot[j]), 0)) };
}

// v: the head at rest with this person's shape; views: each with `st` (its pose, see
// photo-fit.js) and `wide`, the first from the front; gain: what brings the first one's
// colours to the skin's; S: the size of the picture to paint.
// → { thick: Uint8Array(CELLS x CELLS), pixels: RGBA (S x S, alpha: how much is hair),
//     alpha: the same alone, 0-1, rough: metres, how uneven its outline is, views } or null for a bald head
export function capOf(v, tris, pivot, views, S, gain = [1, 1, 1]) {
  const skull = skullOn(v, tris, 0, tris.length), lenses = views.filter((w) => !w.top).map((w) => lensOf(w, w.st, pivot)), bowed = views.filter((w) => w.top);
  // What the hair looks like, from the front.
  const front = views[0].wide, sure = [], c = [0, 0, 0];
  for (let o = 0; o < front.hair.length; o += 23) if (front.hair[o] > 0.9) { const u = front.crop.x + (o % front.hairSize + 0.5) / front.hairSize * front.crop.side, w = front.crop.y + (Math.floor(o / front.hairSize) + 0.5) / front.hairSize * front.crop.side; if (lenses[0].hair([u, w]) > 0.9) sure.push(lenses[0].colour([u, w], c).slice()); }
  const ref = usual(sure);
  if (!ref) return null;

  // --- How thick: along each picture's outline of the head ---------------------------
  const seen = [], outlines = [], rough = [];
  // top: { thick } for the picture of a bowed head: its hair is known in patches, and a ray
  // that finds much less than the others say has met a hole.
  const measure = (L, top = null) => {
    const lean = Math.asin(Math.min(0.5, 0.1 / L.far)), [mx, my] = L.place(...MID).slice(), round = new Float32Array(RAYS), gap = top ? 0.014 : 0.006;
    const line = Array.from({ length: RAYS }, (_, i) => {
      const p = i / RAYS * 2 * Math.PI, a = Math.cos(p) * Math.cos(lean), b = Math.sin(p) * Math.cos(lean), e = Math.sin(lean), d = [0, 1, 2].map((n) => L.right[n] * a + L.up[n] * b + L.toward[n] * e), [x, y] = toDisc(...d);
      if (Math.hypot(x, y) > 1 || (d[1] < 0.25 && d[2] > 0.55)) return null;      // the neck, the face
      const r0 = onDisc(skull, N0(skull), x, y);
      let begun = false, last = 0;
      for (let r = r0 - 0.014; r < r0 + REACH; r += STEP) {
        const m = L.hair(L.place(MID[0] + d[0] * r, MID[1] + d[1] * r, MID[2] + d[2] * r));
        if (m < 0) { last = begun && r > r0 + 0.02 ? r : -1; break; }           // cut off by the picture
        if (m > 0.5) { begun = true; last = r; } else if (begun ? r - last > gap : r > r0 + 0.012) break;
      }
      return begun && last > 0 ? { d, r0, t: Math.max(0, last - r0) } : null;
    });
    if (top) { const most = line.map((_, i) => Math.max(...[-2, -1, 0, 1, 2].map((k) => { const q = line[(i + k + RAYS) % RAYS]; return q ? q.t : 0; }))); line.forEach((q, i) => { if (q && q.t < 0.6 * Math.max(most[i], onDisc(top.thick, CELLS, ...toDisc(...q.d)))) line[i] = null; }); }
    line.forEach((q, i) => {
      if (!q) return;
      const r = q.r0 + q.t, [u, v] = L.place(MID[0] + q.d[0] * r, MID[1] + q.d[1] * r, MID[2] + q.d[2] * r), way = Math.atan2(my - v, u - mx) / (2 * Math.PI) * RAYS;
      round[(Math.round(way) + RAYS) % RAYS] = Math.hypot(u - mx, v - my);
      const a = line[(i + 1) % RAYS], b = line[(i + RAYS - 1) % RAYS];
      if (a && b && !top) rough.push(Math.abs(q.t - (a.t + b.t) / 2));
    });
    // What a millimetre is in it, and how far its outline may be wrong.
    outlines.push({ L, mx, my, round, spare: (top ? 0.007 : outlines.length ? 0.001 : -INSET) * Math.hypot(...[0, 1].map((n) => L.place(MID[0] + L.up[0], MID[1] + L.up[1], MID[2] + L.up[2])[n] - [mx, my][n])) });
    seen.push(...line.filter(Boolean));
    return line.filter(Boolean);
  };
  const [first] = lenses.map((L) => measure(L));
  if (seen.length < 12) return null;
  // Between the places measured: the nearest ones', by distance. No picture sees the back
  // of the head below its top: there it is as at the sides, at the same height.
  const thickOn = new Float32Array(CELLS * CELLS);
  const spread = () => {
    const usualT = middle(seen.map((s) => s.t)), near = (d) => { let s = usualT * 0.4, w = 0.4; for (const q of seen) { const k = 1 / (2 - 2 * (q.d[0] * d[0] + q.d[1] * d[1] + q.d[2] * d[2]) + 0.012) ** 1.5 * 0.002; s += q.t * k; w += k; } return s / w; };
    for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) {
      const d = discAt(2 * i / (CELLS - 1) - 1, 2 * j / (CELLS - 1) - 1), az = Math.atan2(d[0], d[2]), flat = Math.hypot(d[0], d[2]), k = smooth(SIDE_AZ, SIDE_AZ + 0.5, Math.abs(az)) * smooth(0.5, 1.0, Math.acos(clamp(d[1], -1, 1)));
      let t = near(d);
      if (k) { const x = Math.sin(SIDE_AZ) * flat, z = Math.cos(SIDE_AZ) * flat, w = 0.5 + 0.5 * Math.sin(az) / Math.sin(SIDE_AZ) * (Math.abs(az) > SIDE_AZ ? 1 : 0); t = t * (1 - k) + k * (near([x, d[1], z]) * w + near([-x, d[1], z]) * (1 - w)); }
      thickOn[j * CELLS + i] = t;
    }
    // Nothing of it stands out of the outline of any picture.
    const was = thickOn.slice();
    for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) {
      const x = 2 * i / (CELLS - 1) - 1, y = 2 * j / (CELLS - 1) - 1, d = discAt(x, y), r = onDisc(skull, N0(skull), x, y);
      let t = was[j * CELLS + i];
      for (const o of outlines) for (; t > 0; t -= STEP) { const [u, v] = o.L.place(MID[0] + d[0] * (r + t), MID[1] + d[1] * (r + t), MID[2] + d[2] * (r + t)), a = (Math.atan2(o.my - v, u - o.mx) / (2 * Math.PI) + 1) * RAYS, k = a % 1, p = o.round[(a | 0) % RAYS], q = o.round[((a | 0) + 1) % RAYS]; if (!p || !q || Math.hypot(u - o.mx, v - o.my) <= p + (q - p) * k + o.spare) break; }
      was[j * CELLS + i] = Math.max(0, t);
    }
    for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) { let s = 0, n = 0; for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) if (i + a >= 0 && j + b >= 0 && i + a < CELLS && j + b < CELLS) { const w = (2 - Math.abs(a)) * (2 - Math.abs(b)); s += w * was[(j + b) * CELLS + i + a]; n += w; } thickOn[j * CELLS + i] = s / n; }
    // The picture from the front is the one most seen: its outline is kept.
    for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) {
      const d = discAt(2 * i / (CELLS - 1) - 1, 2 * j / (CELLS - 1) - 1);
      let near = null, most = 0;
      for (const q of first) { const c = q.d[0] * d[0] + q.d[1] * d[1] + q.d[2] * d[2]; if (c > most) { most = c; near = q; } }
      if (near) { const o = j * CELLS + i, k = 1 - smooth(0.05, 0.28, Math.acos(Math.min(1, most))); thickOn[o] += k * Math.max(0, near.t - INSET - thickOn[o]); }
    }
  };
  spread();
  bowed.forEach((w) => {
    const st = bowedOn(w.st, pivot);
    w.hairFrom = 0.15;
    const L = lensOf({ ...w, wide: { ...w.wide, hair: complete(w, lensOf(w, st, pivot), ref, Math.max(...thickOn)) } }, st, pivot);
    lenses.push(L); measure(L, { thick: thickOn });
  });
  if (bowed.length) spread();

  // --- Where there is hair: every picture's word, by how straight it saw the place ------
  const M = N * N, cover = new Float32Array(M), known = new Float32Array(M);
  const spot = (g, o) => [g.pos[3 * o], g.pos[3 * o + 1], g.pos[3 * o + 2]];
  const facing = (L, g, o) => { const p = spot(g, o), e = [L.eye[0] - p[0], L.eye[1] - p[1], L.eye[2] - p[2]]; return (g.nor[3 * o] * e[0] + g.nor[3 * o + 1] * e[1] + g.nor[3 * o + 2] * e[2]) / Math.hypot(...e); };
  const look = (g) => {
    cover.fill(0); known.fill(0);
    for (let o = 0; o < M; o++) for (const L of lenses) {
      const f = facing(L, g, o);
      if (f < 0.10) continue;
      const m = L.hair(L.place(...spot(g, o)));
      if (m < 0) continue;
      const w = f * f;
      cover[o] += m * w; known[o] += w;
    }
    for (let o = 0; o < M; o++) if (known[o]) cover[o] /= known[o];
  };
  look(capGrid(skull, thickOn, N));
  // What nobody saw, at the back: as the sides are, down to the nape.
  const place = (o) => [2 * (o % N) / (N - 1) - 1, 2 * Math.floor(o / N) / (N - 1) - 1], sides = [];
  for (let o = 0; o < M; o++) { const [x, y] = place(o), r = Math.hypot(x, y); if (known[o] > 0.05 && r > 0.25 && r < 0.62 && Math.abs(x) > 0.2) sides.push(cover[o]); }
  const usualCover = sides.length ? middle(sides) : 1, full = Float32Array.from(cover);
  const guess = (x, y) => { const az = Math.abs(Math.atan2(x, y)) * 180 / Math.PI, low = az < 85 ? 0.62 : 0.62 + 0.38 * smooth(85, 150, az); return usualCover * (1 - smooth(low - 0.02, low + 0.02, Math.hypot(x, y))); };
  for (let o = 0; o < M; o++) { const k = smooth(0.01, 0.09, known[o]), [x, y] = place(o); full[o] = k < 1 ? cover[o] * k + guess(x, y) * (1 - k) : cover[o]; }
  // Small holes over the ears and between locks are none, and none in the middle of it
  // (a parting's end) is.
  const holes = 2.2, wide = distance(full, N).map((x) => (x ? 1 : 0)), away = distance(wide.map((x) => 1 - x), N), more = distance(away.map((x) => (x <= holes ? 1 : 0)), N), closed = more.map((x) => (x > holes + 1 ? 1 : 0));
  const open = new Uint8Array(M), todo = [0], shut = new Float32Array(M);
  open[0] = 1;                           // the disc's corner, outside it
  while (todo.length) { const o = todo.pop(), x = o % N; for (const q of [x ? o - 1 : o, x < N - 1 ? o + 1 : o, o - N, o + N]) if (q >= 0 && q < M && !open[q] && (!wide[q] || Math.hypot(...place(q)) > 1)) { open[q] = 1; todo.push(q); } }
  // Hair between it and the forehead, cells: a gap at the hairline is no hole.
  const below = (o) => { const [x, y] = place(o), r = Math.hypot(x, y) || 1; let n = 0; for (let s = 0; r + s < 1; s += 2 / (N - 1)) n += wide[Math.round((y * (1 + s / r) + 1) / 2 * (N - 1)) * N + Math.round((x * (1 + s / r) + 1) / 2 * (N - 1))]; return n; };
  for (let o = 0; o < M; o++) {
    const back = smooth(1.0, 1.35, Math.abs(Math.atan2(...place(o))));
    if (more[o] > holes && back > 0.5) full[o] = Math.max(full[o], 0.9);
    shut[o] = Math.max(shut[o], closed[o] * back);
    if (open[o] || wide[o] || below(o) < 5) continue;
    full[o] = 0.9;
    for (const q of [o, o - 1, o + 1, o - N, o + N, o - N - 1, o - N + 1, o + N - 1, o + N + 1]) if (q >= 0 && q < M) shut[q] = 1;
  }
  // Toward its edge the hair comes down to the skin, in a round.
  const edge = distance(full, N), turn = 2 * LOW / (N - 1);
  const thick = new Uint8Array(CELLS * CELLS);
  for (let j = 0; j < CELLS; j++) for (let i = 0; i < CELLS; i++) {
    const x = 2 * i / (CELLS - 1) - 1, y = 2 * j / (CELLS - 1) - 1, k = Math.min(1, onDisc(edge, N, x, y) * turn / 0.42);
    thick[j * CELLS + i] = clamp(Math.round(thickOn[j * CELLS + i] * Math.sqrt(1 - (1 - k) ** 2) / THICK * 255), 0, 255);
  }
  const grid = capGrid(skull, Float32Array.from(thick, (b) => b / 255 * THICK), N);

  // --- What it looks like ---------------------------------------------------------------
  // The other pictures are brought to the light of the first, where both saw the same.
  const tones = new Float32Array(M * 3), by = new Float32Array(M), gains = lenses.map((L, i) => {
    const mine = new Float32Array(M * 3), w = new Float32Array(M), ratio = [[], [], []];
    for (let o = 0; o < M; o++) {
      const f = facing(L, grid, o);
      if (f < 0.25) continue;
      const at = L.place(...spot(grid, o));
      if (L.hair(at) < 0.8) continue;
      L.colour(at, c); w[o] = f;
      for (let n = 0; n < 3; n++) { mine[3 * o + n] = c[n]; if (by[o] > 0.1) ratio[n].push((tones[3 * o + n] / by[o] + 6) / (c[n] + 6)); }
    }
    const g = i && ratio[0].length > 60 ? ratio.map((r) => clamp(middle(r), 0.45, 2.2)) : [1, 1, 1];
    for (let o = 0; o < M; o++) if (w[o]) { by[o] += w[o]; for (let n = 0; n < 3; n++) tones[3 * o + n] += mine[3 * o + n] * g[n] * w[o]; }
    return g.map((x, n) => x * gain[n]);
  });
  const P = S * S, colour = new Float32Array(P * 3), weight = new Float32Array(P), detail = new Float32Array(P * 3), detailW = new Float32Array(P), hair = new Float32Array(P), had = new Float32Array(P), p = [0, 0, 0], n1 = [0, 0, 0];
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) {
    const x = 2 * (i + 0.5) / S - 1, y = 2 * (j + 0.5) / S - 1, o = j * S + i;
    if (Math.hypot(x, y) > 1.02) continue;
    lay(grid.pos, x, y, p); lay(grid.nor, x, y, n1);
    lenses.forEach((L, q) => {
      const ex = L.eye[0] - p[0], ey = L.eye[1] - p[1], ez = L.eye[2] - p[2], f = (n1[0] * ex + n1[1] * ey + n1[2] * ez) / Math.hypot(ex, ey, ez) / Math.max(0.5, Math.hypot(...n1));
      if (f < 0.10) return;
      const at = L.place(p[0], p[1], p[2]), m = L.hair(at);
      if (m < 0) return;
      hair[o] += m * f * f; had[o] += f * f;
      let w = smooth(0.10, 0.85, f) * smooth(0.6, 0.9, m) * (q ? 0.9 : 1);
      if (w < 0.004) return;
      L.colour(at, c);
      w *= 0.03 + 0.97 * trust(L, at, c, ref);
      if (w < 0.004) return;
      const heavy = w * w, one = w ** 9;
      for (let k = 0; k < 3; k++) { const l = Math.min(255, c[k] * gains[q][k]); colour[3 * o + k] += l * heavy; detail[3 * o + k] += l * one; }
      weight[o] += heavy; detailW[o] += one;
    });
  }
  const there = new Uint8Array(P);
  for (let o = 0; o < P; o++) if (weight[o] > 0.0004 && detailW[o] > 0) { there[o] = 1; for (let k = 0; k < 3; k++) { colour[3 * o + k] /= weight[o]; detail[3 * o + k] /= detailW[o]; } }
  if (lenses.length > 1) {
    const r = Math.round(S / 40), even = blur(colour, there, S, r), own = blur(detail, there, S, r);
    for (let o = 0; o < P; o++) if (there[o]) for (let k = 0; k < 3; k++) colour[3 * o + k] = clamp(even[3 * o + k] + detail[3 * o + k] - own[3 * o + k], 0, 255);
  }
  weave(colour, there, S);
  const pixels = new Uint8ClampedArray(P * 4), alpha = new Float32Array(P);
  for (let o = 0; o < P; o++) {
    const x = 2 * (o % S + 0.5) / S - 1, y = 2 * (Math.floor(o / S) + 0.5) / S - 1, k = smooth(0.01, 0.09, had[o]), m = (had[o] ? hair[o] / had[o] * k : 0) + guess(x, y) * (1 - k);
    for (let i = 0; i < 3; i++) pixels[4 * o + i] = colour[3 * o + i];
    pixels[4 * o + 3] = 255 * (alpha[o] = smooth(0.28, 0.72, Math.max(m, Math.hypot(x, y) < 1 ? onDisc(shut, N, x, y) : 0)));
  }
  return { thick, pixels, alpha, rough: rough.length ? middle(rough) : 0, sure: (at, c) => trust(lenses[0], at, c, ref), views: lenses.length };
}

const N0 = (map) => Math.round(Math.sqrt(map.length));

// Three numbers of a grid of the disc at a place of it.
function lay(f, x, y, out) {
  const u = clamp((x + 1) / 2 * (N - 1), 0, N - 1.001), v = clamp((y + 1) / 2 * (N - 1), 0, N - 1.001), i = u | 0, j = v | 0, a = u - i, b = v - j, o = 3 * (j * N + i);
  for (let k = 0; k < 3; k++) out[k] = (f[o + k] * (1 - a) + f[o + 3 + k] * a) * (1 - b) + (f[o + 3 * N + k] * (1 - a) + f[o + 3 * N + 3 + k] * a) * b;
  return out;
}

// Where no picture shows the hair (the back of the head): the colour of what is around,
// and the strands of the best piece there is, back and forth. Strands run down from the
// crown, so on the disc a piece is a part of a ring, and stays at an angle to it.
const PIECES = [[0.2, 0.5, 0.7], [0.3, 0.6, 0.7], [0.4, 0.62, 0.7], [0.46, 0.64, 0.5], [0.5, 0.64, 0.35]];      // from, to: of the disc's half; radians round the crown
function weave(colour, there, S) {
  const P = S * S, R = S / 2, even = new Float32Array(colour), own = blur(colour, there, S, Math.round(S / 40));
  let have = there;
  for (const r of [3, 9, 27, 81, 200]) {
    const wide = blur(even, have, S, Math.max(1, Math.round(r * S / 512)), true), next = have.slice();
    for (let o = 0; o < P; o++) if (!have[o] && wide.some[o]) { next[o] = 1; for (let k = 0; k < 3; k++) even[3 * o + k] = wide.mean[3 * o + k]; }
    have = next;
  }
  const calm = blur(even, have, S, Math.round(S / 26)), low = blur(calm, have, S, Math.round(S / 26));
  // The piece: with few holes, and nothing in it that would be seen again and again (a
  // parting, a clip, a lamp's shine).
  const at = (r, az) => Math.min(S - 1, Math.round(R - 0.5 + r * R * Math.cos(az))) * S + Math.min(S - 1, Math.round(R - 0.5 + r * R * Math.sin(az)));
  const strand = (q) => (luma(colour[3 * q], colour[3 * q + 1], colour[3 * q + 2]) + 6) / (luma(own[3 * q], own[3 * q + 1], own[3 * q + 2]) + 6);
  let best = null;
  for (const [r0, r1, wide] of PIECES) for (let a = -Math.PI; a < Math.PI; a += 0.12) {
    let n = 0, all = 0, odd = 0;
    for (let r = r0; r <= r1; r += 0.012) for (let b = 0; b <= wide; b += 0.03) { const q = at(r, a + b); all++; if (!there[q]) continue; n++; if (Math.abs(Math.log(strand(q))) > 0.45) odd++; }
    const good = n / all - 1.5 * odd / Math.max(1, n) + 0.25 * (r1 - r0) * wide / 0.21;
    if (n / all > 0.8 && (!best || good > best.good)) best = { good, a, r0, r1, wide };
  }
  const inside = distance(Float32Array.from(there), S), wave = (v, n) => { v = ((v % (2 * n)) + 2 * n) % (2 * n); return v < n ? v : 2 * n - v; };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const o = y * S + x, k = Math.min(1, inside[o] / (S / 64));
    if (k === 1) continue;
    const dx = (x + 0.5) / R - 1, dy = (y + 0.5) / R - 1, r = Math.hypot(dx, dy), az = Math.atan2(dx, dy);
    // Not in straight lines, or its mirror images make a flower.
    const r2 = r + 0.035 * Math.sin(3 * az + 1) + 0.02 * Math.sin(7 * az), a2 = az + 0.10 * Math.sin(11 * r + 2) + 0.05 * Math.sin(5 * az + 9 * r);
    const q = best ? at(best.r0 + wave(r2 - best.r0, best.r1 - best.r0), best.a + wave(a2 - best.a, best.wide)) : -1;
    const g = q < 0 ? 0.84 + 0.32 * streak((a2 + Math.PI) / (2 * Math.PI) * S * 1.5, r * S * 0.3, S) : there[q] ? clamp(strand(q), 0.55, 1.6) : 1;
    for (let c = 0; c < 3; c++) even[3 * o + c] = (there[o] ? colour[3 * o + c] * k : 0) + clamp(low[3 * o + c] * g, 0, 255) * (1 - (there[o] ? k : 0));
  }
  for (let o = 0; o < P; o++) if (inside[o] < S / 64) for (let c = 0; c < 3; c++) colour[3 * o + c] = even[3 * o + c];
}
