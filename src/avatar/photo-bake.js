// Paints the fitted head (photo-fit.js) with its owner's skin: every picture is
// projected onto the head in the pose it was taken in, what the camera saw straight
// on counts most, the room's light is taken off, and what no picture shows is filled
// from the skin around it. docs/avatar-lookalike.md. No DOM.
import { BOX, LIFT, depthsOf, onSheet, distance } from './photo-hair.js';
import { lipsOf } from './lips.js';

const TINY = 1e-9;
const SHARPEN = 0.9;
const NECK = 0.205;      // metres: the height of the chin's lower edge
const BROWS = 0.322;                     // metres: above it there is only forehead
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const luma = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
const median = (v) => { v.sort((a, b) => a - b); return v[v.length >> 1]; };

// The mean of a square around every seen point, of what is seen in it: three channels,
// first along the rows, then down. all: around the others too, { mean, some: 1 where
// anything was near }.
export function blur(from, seen, S, r, all) {
  let a = from, any = seen;
  for (const [step, across] of [[1, S], [S, 1]]) {
    const to = new Float32Array(from.length), some = all ? new Uint8Array(S * S) : seen;
    for (let l = 0; l < S; l++) {
      const start = l * across; let n = 0, x = 0, y = 0, z = 0;
      const put = (i, k) => { const o = start + i * step; if (any[o]) { n += k; x += k * a[3 * o]; y += k * a[3 * o + 1]; z += k * a[3 * o + 2]; } };
      for (let i = 0; i < r; i++) put(i, 1);
      for (let i = 0; i < S; i++) {
        if (i + r < S) put(i + r, 1);
        if (i - r - 1 >= 0) put(i - r - 1, -1);
        const o = 3 * (start + i * step);
        if (n > 0 && (all || any[o / 3])) { if (all) some[o / 3] = 1; to[o] = x / n; to[o + 1] = y / n; to[o + 2] = z / n; }
      }
    }
    a = to; any = some;
  }
  return all ? { mean: a, some: any } : a;
}

// Calls put(x, y, a, b, c) for every pixel centre of a triangle.
function scan(ax, ay, bx, by, cx, cy, w, h, put) {
  const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
  if (Math.abs(area) < TINY) return;
  const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)), x1 = Math.min(w - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
  const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)), y1 = Math.min(h - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const px = x + 0.5, py = y + 0.5;
    const b = ((px - ax) * (cy - ay) - (cx - ax) * (py - ay)) / area, c = ((bx - ax) * (py - ay) - (px - ax) * (by - ay)) / area;
    if (b < -1e-6 || c < -1e-6 || b + c > 1 + 1e-6) continue;
    put(x, y, 1 - b - c, b, c);
  }
}

// head, photo: gnm-file.js's parse() of the two files.
export function createBaker(head, photo) {
  const a = head.a, p = photo.a, n = photo.base, K = photo.components;
  const [first, count] = head.groups.skin, tris = a.index.subarray(first, first + count), pivot = head.joints[1], eye = head.joints[2];
  const rest = new Float32Array(n * 3);
  for (let i = 0; i < n * 3; i++) rest[i] = a.position[i] * head.positionScale;
  const uv = Float32Array.from(p.skinUv, (v) => v / 65535), corner = p.skinVertex, faces = p.skinIndex;
  const edges = new Map();
  for (let i = 0; i < tris.length; i += 3) for (const [x, y] of [[0, 1], [1, 2], [2, 0]]) {
    const u = tris[i + x], v = tris[i + y];
    edges.set(Math.min(u, v) * n + Math.max(u, v), 1);
  }
  const link = Uint32Array.from(edges.keys(), (e) => Math.floor(e / n)), other = Uint32Array.from(edges.keys(), (e) => e % n);
  const near = new Map();   // kind of landmark → each vertex's nearest ones

  // Which landmarks speak for a vertex: the NEAR nearest, by distance.
  const NEAR = 6;
  function neighbours(model) {
    if (near.has(model)) return near.get(model);
    const id = new Uint16Array(n * NEAR), w = new Float32Array(n * NEAR), best = new Float64Array(NEAR);
    for (let i = 0; i < n; i++) {
      best.fill(Infinity);
      for (let j = 0; j < model.n; j++) {
        const d = (rest[3 * i] - model.rest[3 * j]) ** 2 + (rest[3 * i + 1] - model.rest[3 * j + 1]) ** 2 + (rest[3 * i + 2] - model.rest[3 * j + 2]) ** 2;
        if (d >= best[NEAR - 1]) continue;
        let k = NEAR - 1;
        for (; k > 0 && best[k - 1] > d; k--) { best[k] = best[k - 1]; id[i * NEAR + k] = id[i * NEAR + k - 1]; }
        best[k] = d; id[i * NEAR + k] = j;
      }
      for (let k = 0; k < NEAR; k++) w[i * NEAR + k] = 1 / (best[k] + 9e-6) ** 1.5;
    }
    near.set(model, { id, w });
    return near.get(model);
  }

  // Where every vertex is in one picture: { x, y (px), d (depth), face (cosine to
  // the camera), nor (in camera space) }.
  function place(model, view, st, identity) {
    const v = Float32Array.from(rest), out = { x: new Float32Array(n), y: new Float32Array(n), d: new Float32Array(n), face: new Float32Array(n), nor: new Float32Array(n * 3) };
    for (let k = 0; k < K; k++) { const w = identity[k] * photo.identityScale[k], o = k * n * 3; for (let i = 0; i < n * 3; i++) v[i] += p.identity[o + i] * w; }
    model.names.forEach((name, k) => {
      const [, s, c, scale] = head.shapeByName.get(name), w = st.e[k] * scale;
      for (let i = s; i < s + c; i++) { const j = a.shapeIndex[i]; if (j < n) for (let x = 0; x < 3; x++) v[3 * j + x] += a.shapeDelta[3 * i + x] * w; }
    });
    const R = st.R;
    for (let i = 0; i < n; i++) {
      const x = v[3 * i] - pivot[0], y = v[3 * i + 1] - pivot[1], z = v[3 * i + 2] - pivot[2];
      const cx = R[0] * x + R[1] * y + R[2] * z + st.t[0], cy = R[3] * x + R[4] * y + R[5] * z + st.t[1], cz = R[6] * x + R[7] * y + R[8] * z + st.t[2];
      v[3 * i] = cx; v[3 * i + 1] = cy; v[3 * i + 2] = cz;
      out.d[i] = -cz;
      out.x[i] = view.w / 2 + st.f * cx / -cz; out.y[i] = view.h / 2 - st.f * cy / -cz;
    }
    const N = out.nor;
    for (let i = 0; i < tris.length; i += 3) {
      const A = 3 * tris[i], B = 3 * tris[i + 1], C = 3 * tris[i + 2];
      const ux = v[B] - v[A], uy = v[B + 1] - v[A + 1], uz = v[B + 2] - v[A + 2], wx = v[C] - v[A], wy = v[C + 1] - v[A + 1], wz = v[C + 2] - v[A + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      for (const o of [A, B, C]) { N[o] += nx; N[o + 1] += ny; N[o + 2] += nz; }
    }
    for (let i = 0; i < n; i++) {
      const l = Math.hypot(N[3 * i], N[3 * i + 1], N[3 * i + 2]) || 1, far = Math.hypot(v[3 * i], v[3 * i + 1], v[3 * i + 2]) || 1;
      for (let x = 0; x < 3; x++) N[3 * i + x] /= l;
      out.face[i] = -(N[3 * i] * v[3 * i] + N[3 * i + 1] * v[3 * i + 1] + N[3 * i + 2] * v[3 * i + 2]) / far;
    }
    // The fit is a millimetre or two off here and there. The landmarks are not:
    // each pulls the skin around it onto where it was seen.
    const { id, w } = neighbours(model), off = new Float32Array(model.n * 2), sure = new Float32Array(model.n);
    const limit = st.f / -st.t[2] * 0.012;
    for (let j = 0; j < model.n; j++) {
      const li = model.ids[j], at = model.at[j], dx = view.points[2 * li] - out.x[at], dy = view.points[2 * li + 1] - out.y[at], far = Math.hypot(dx, dy), k = far > limit ? limit / far : 1;
      off[2 * j] = dx * k; off[2 * j + 1] = dy * k;
      const sd = typeof view.sd === 'number' ? view.sd : view.sd[li];
      sure[j] = (out.face[at] > 0.1 ? 1 : 0.02) / (sd * sd);
    }
    for (let i = 0; i < n; i++) {
      let dx = 0, dy = 0, sum = 0;
      for (let k = i * NEAR; k < (i + 1) * NEAR; k++) { const q = w[k] * sure[id[k]]; dx += off[2 * id[k]] * q; dy += off[2 * id[k] + 1] * q; sum += q; }
      if (sum) { out.x[i] += dx / sum; out.y[i] += dy / sum; }
    }
    return out;
  }

  // The lips' own colour: what a mouth that was open a little showed between them (teeth,
  // the dark inside) was painted on their edges, and is theirs no more than a shadow is.
  const EDGE = 5;                        // px
  const lips = lipsOf(head, rest, n), lipAt = new Map(lips.ids.map((v, j) => [v, j]));
  function cleanLips(colour, seen, strongest, S) {
    const place = [], blank = [], put = new Set();
    for (let i = 0; i < faces.length; i += 3) {
      const F = [faces[i], faces[i + 1], faces[i + 2]], J = F.map((f) => lipAt.get(corner[f]));
      if (J.some((j) => j === undefined)) continue;
      const mix = (f, wa, wb, wc) => f[J[0]] * wa + f[J[1]] * wb + f[J[2]] * wc;
      scan(uv[2 * F[0]] * S, (1 - uv[2 * F[0] + 1]) * S, uv[2 * F[1]] * S, (1 - uv[2 * F[1] + 1]) * S, uv[2 * F[2]] * S, (1 - uv[2 * F[2] + 1]) * S, S, S, (x, y, wa, wb, wc) => {
        const o = y * S + x, lip = mix(lips.lip, wa, wb, wc);
        if (lip < 0.35 || put.has(o)) return;
        put.add(o);
        (seen[o] && strongest[o] >= 0.02 ? place : blank).push({ o, lip, low: mix(lips.low, wa, wb, wc) > 0.5, far: mix(lips.far, wa, wb, wc), along: mix(lips.along, wa, wb, wc), c: [colour[3 * o], colour[3 * o + 1], colour[3 * o + 2]] });
      });
    }
    const tone = ({ c }) => { const g = Math.log(c[1] + 6); return [Math.log(luma(...c) + 6), Math.log(c[0] + 6) - g]; };
    for (const low of [false, true]) {
      const mine = place.filter((t) => t.low === low), good = mine.filter((t) => t.lip > 0.75 && t.far > 0.0028 && t.far < 0.008);
      if (good.length < 60) continue;
      const tones = good.map(tone), usual = [0, 1].map((k) => median(tones.map((t) => t[k])));
      // Teeth: lighter and less red. The inside: far darker. Both only near the middle.
      const wrong = mine.map((t) => { const [l, r] = tone(t), dl = l - usual[0], dr = usual[1] - r; return Math.max((1 - smooth(0.0035, 0.006, t.far)) * Math.max(smooth(0.10, 0.28, dl) * smooth(0.04, 0.14, dr), smooth(0.40, 0.75, -dl), smooth(0.14, 0.26, dr)), (1 - smooth(0.0015, 0.0035, t.far)) * smooth(0.04, 0.16, dl)); });
      // Instead: what the lip is like there, further out. In the corners that is skin
      // already: each place counts for as much as it is a lip's colour.
      const N = 24, sum = Array.from({ length: N }, () => [0, 0, 0, 0]);
      good.forEach((t, i) => { const s = sum[Math.min(N - 1, t.along * N | 0)], w = Math.exp(-(((tones[i][0] - usual[0]) / 0.22) ** 2) - ((Math.min(0, tones[i][1] - usual[1]) / 0.07) ** 2)); for (let k = 0; k < 3; k++) s[k] += t.c[k] * w; s[3] += w; });
      const mean = [0, 1, 2].map((k) => median(good.map((t) => t.c[k]))), like = (u) => {
        const s = [0, 0, 0, 0];
        for (let i = 0; i < N; i++) { const w = Math.exp(-((((i + 0.5) / N - u) / 0.06) ** 2)); for (let k = 0; k < 4; k++) s[k] += sum[i][k] * w; }
        const w = 4; return [0, 1, 2].map((k) => (s[k] + mean[k] * w) / (s[3] + w));
      };
      // Around what is wrong, and where a lip was last seen, is its dark edge.
      const edge = new Map(), spread = (o, k) => {
        for (let y = -EDGE; y <= EDGE; y++) for (let x = -EDGE; x <= EDGE; x++) {
          const q = o + y * S + x, w = k * (1 - smooth(2.5, EDGE + 0.5, Math.hypot(x, y)));
          if (w > (edge.get(q) || 0)) edge.set(q, w);
        }
      };
      const unseen = blank.filter((t) => t.low === low);
      mine.forEach((t, i) => { if (wrong[i] > 0.05) spread(t.o, wrong[i]); });
      unseen.forEach((t) => { if (t.far < 0.006) spread(t.o, 1); });
      unseen.forEach((t) => {
        const c = like(t.along), k = 0.80 + 0.10 * smooth(0.5, 1, t.lip), w = smooth(0.35, 0.7, t.lip);
        for (let j = 0; j < 3; j++) colour[3 * t.o + j] = c[j] * k;
        strongest[t.o] = Math.max(strongest[t.o], 0.5 * w); seen[t.o] = 1;
      });
      mine.forEach((t) => {
        // Toward where they meet, a lip is in the other one's shade.
        // In the corners there is little of it but edges: what was seen counts for more.
        const k = (edge.get(t.o) || 0) * (0.45 + 0.55 * smooth(0, 0.14, Math.min(t.along, 1 - t.along))), fold = 1 - 0.18 * (1 - smooth(0.0005, 0.004, t.far));
        if (k < 0.01) return;
        const c = like(t.along);
        for (let j = 0; j < 3; j++) colour[3 * t.o + j] = t.c[j] * (1 - k) + c[j] * fold * k;
      });
    }
  }

  // The forehead without what the hair leaves on it: its shade, its first thin strands. The
  // hair itself is drawn over the skin as real locks (photo-locks.js), and lies elsewhere
  // when the head turns: then these are stains. What is darker than the forehead around it
  // and reaches in from the hair is taken for unseen, and filled like that. A crease or a
  // mole does not reach the hair.
  const DARKER = 0.07;                   // of the logarithm of its light
  let charted = null;
  function cleanForehead(colour, seen, strongest, S, bare) {
    if (!charted || charted.S !== S) charted = { S, at: chart(S).at };
    const at = charted.at, n = S * S, brow = new Uint8Array(n), good = new Uint8Array(n), light = new Float32Array(3 * n);
    const near = blur(colour, seen, S, Math.max(1, Math.round(S / 512)));
    for (let o = 0; o < n; o++) {
      const x = Math.abs(at[3 * o]), y = at[3 * o + 1], z = at[3 * o + 2];
      // Above the brows, and the temples beside them: but glasses are dark there too.
      if (!y || y > 0.42 || !(bare ? (y > BROWS + 0.004 && z > 0) || (x > 0.053 && y > 0.285 && z > -0.01) : y > BROWS + (x > 0.042 ? 0.014 : 0.004) && z > 0)) continue;
      brow[o] = 1;
      light[3 * o] = Math.log(luma(near[3 * o], near[3 * o + 1], near[3 * o + 2]) + 6);
    }
    const inner = distance(strongest.map((w, o) => (seen[o] && w > 0.15 ? 1 : 0)), S), some = [];
    for (let o = 0; o < n; o++) if (brow[o] && inner[o] > S / 85) some.push(light[3 * o]);
    if (some.length < n / 2000) return;
    const usual = median(some);
    for (let o = 0; o < n; o++) good[o] = brow[o] && inner[o] > S / 170 && Math.abs(light[3 * o] - usual) < 0.22 ? 1 : 0;
    const { mean, some: known } = blur(light, good, S, Math.round(S / 14), true);
    // From the hair's edge inward, as far as it is dark.
    const line = [], stain = new Uint8Array(n);
    for (let o = 0; o < n; o++) if (brow[o] && seen[o] && inner[o] > 0 && inner[o] < S / 340) { stain[o] = 1; line.push(o); }
    for (let i = 0; i < line.length; i++) for (const d of [1, -1, S, -S, S + 1, S - 1, 1 - S, -S - 1]) {
      const o = line[i] + d;
      if (stain[o] || !brow[o] || !seen[o] || !inner[o]) continue;
      if ((known[o] ? mean[3 * o] : usual) - light[3 * o] > DARKER) { stain[o] = 1; line.push(o); }
    }
    const off = distance(stain.map((s) => 1 - s), S);
    for (let o = 0; o < n; o++) if (brow[o]) strongest[o] *= smooth(S / 500, S / 110, off[o]);
  }

  // fit: fitFace()'s; views: the same ones, each with crop: { x, y, side } (px of the
  // picture) and pixels: RGBA, size x size, of that square, hair: Float32Array
  // (hairSize x hairSize, 0-1) or null, white: how much brighter the room should have
  // been, crisp: photo-capture.js's crispness(), glasses: are they on in it, null: not known. The first
  // is the one from the front. → { pixels: RGBA (size x size), seen: 0-1, how much of
  // the face was in a picture, skin: [r, g, b] }
  function bake(model, views, fit, size) {
    const S = size, colour = new Float32Array(S * S * 3), weight = new Float32Array(S * S), strongest = new Float32Array(S * S);
    // Light and colour are every picture's, evened out. What is fine is only one's at
    // each place: pictures never lie on each other exactly, and their mean is a blur.
    const detail = new Float32Array(S * S * 3), detailW = new Float32Array(S * S), crispest = Math.max(1e-6, ...views.map((v) => v.crisp || 0));
    let balance = [1, 1, 1];   // what takes the colour of the room's lamps off
    let ref = null;            // the first picture's skin: the others are brought to it
    const vertex = new Float32Array(n * 3), vertexW = new Float32Array(n);
    let skin = [180, 140, 120];
    views.forEach((view, vi) => {
      const st = fit.views[vi], q = place(model, view, st, fit.identity), C = view.crop, W = view.size, k = W / C.side, px = view.pixels;
      const X = q.x.map((x) => (x - C.x) * k), Y = q.y.map((y) => (y - C.y) * k);
      const depth = new Float32Array(W * W).fill(Infinity);
      for (let i = 0; i < tris.length; i += 3) {
        const A = tris[i], B = tris[i + 1], D = tris[i + 2];
        scan(X[A], Y[A], X[B], Y[B], X[D], Y[D], W, W, (x, y, wa, wb, wc) => { const z = wa * q.d[A] + wb * q.d[B] + wc * q.d[D], o = y * W + x; if (z < depth[o]) depth[o] = z; });
      }
      const c = [0, 0, 0];
      // Above a high forehead only the larger picture goes on.
      const L = view.wide && view.wide.pixels ? view.wide : null, lk = L ? L.size / L.crop.side / k : 0, lx = L ? (C.x - L.crop.x) * k : 0, ly = L ? (C.y - L.crop.y) * k : 0;
      const readWide = (x, y) => { const o = 4 * (clamp(Math.round((y + ly) * lk - 0.5), 0, L.size - 1) * L.size + clamp(Math.round((x + lx) * lk - 0.5), 0, L.size - 1)); for (let i = 0; i < 3; i++) c[i] = L.pixels[o + i]; };
      const beyond = (x, y) => !!L && y <= y0 && y + C.y * k > 2 && x > x0 && x < x1;
      const read = (x, y) => {
        if (y <= y0 && L) { readWide(x, y); return; }
        x = clamp(x - 0.5, 0, W - 1.001); y = clamp(y - 0.5, 0, W - 1.001);
        const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, o = 4 * (yi * W + xi);
        for (let i = 0; i < 3; i++) c[i] = (px[o + i] * (1 - fx) + px[o + 4 + i] * fx) * (1 - fy) + (px[o + 4 * W + i] * (1 - fx) + px[o + 4 * W + 4 + i] * fx) * fy;
      };
      // Part of the square may lie outside the camera's picture, and is black.
      const x0 = Math.max(0, -C.x * k) + 1, y0 = Math.max(0, -C.y * k) + 1, x1 = Math.min(W, (view.w - C.x) * k) - 1, y1 = Math.min(W, (view.h - C.y) * k) - 1;
      const inside = (x, y) => x > x0 && y > y0 && x < x1 && y < y1;
      const visible = (x, y, d) => y < 0 || depth[clamp(y | 0, 0, W - 1) * W + clamp(x | 0, 0, W - 1)] > d - 0.004;
      const H = view.hairSize || W, hk = H / W, best = (view.crisp ? view.crisp / crispest : 1) * (vi ? 0.8 : 1);
      const wideHair = (x, y) => { const q = L.hairSize / L.size * lk; return L.hair ? L.hair[clamp((y + ly) * q | 0, 0, L.hairSize - 1) * L.hairSize + clamp((x + lx) * q | 0, 0, L.hairSize - 1)] : 0; };
      const hairAt = (x, y) => y <= y0 && L ? wideHair(x, y) : view.hair ? view.hair[clamp(y * hk | 0, 0, H - 1) * H + clamp(x * hk | 0, 0, H - 1)] : 0;

      const soft = view.hair ? blurOne(view.hair instanceof Float32Array ? view.hair : Float32Array.from(view.hair), H, Math.max(1, Math.round(H * 0.01))) : null;
      const nearHair = (x, y) => soft && y > y0 ? soft[clamp(y * hk | 0, 0, H - 1) * H + clamp(x * hk | 0, 0, H - 1)] : 0;

      // This picture's typical skin: the middle of the face, without hair.
      const some = [[], [], []], sample = [];
      for (let i = 0; i < n; i++) {
        if (p.zone[i] !== 1 || q.face[i] < 0.4 || !inside(X[i], Y[i]) || !visible(X[i], Y[i], q.d[i]) || rest[3 * i + 1] > 0.30 || rest[3 * i + 1] < 0.235 || hairAt(X[i], Y[i]) > 0.5) continue;
        read(X[i], Y[i]);
        some.forEach((s, j) => s.push(c[j]));
        sample.push([i, Math.log(luma(...c) + 4)]);
      }
      if (sample.length < 50) return;
      const tone = some.map(median);
      if (!ref) { ref = tone; balance = balanceOf(tone); skin = tone.map((v) => Math.min(255, v * (view.white || 1))); }
      const gain = tone.map((v, i) => clamp(ref[i] / Math.max(v, 1), 0.6, 1.7) * (views[0].white || 1) * balance[i]);

      // The room's light, as a slope over the way the skin faces: sideways it is
      // surely light, up and down it may be a beard, so less is taken off.
      const mid = median(sample.map((s) => s[1])), M = new Float64Array(9), r = new Float64Array(3), mean = [0, 0, 0];
      const good = sample.filter((s) => Math.abs(s[1] - mid) < 0.7);
      good.forEach(([i]) => { for (let x = 0; x < 3; x++) mean[x] += q.nor[3 * i + x] / good.length; });
      good.forEach(([i, l]) => {
        const d = [0, 1, 2].map((x) => q.nor[3 * i + x] - mean[x]);
        for (let x = 0; x < 3; x++) { r[x] += d[x] * (l - mid); for (let y = 0; y < 3; y++) M[3 * x + y] += d[x] * d[y]; }
      });
      for (let x = 0; x < 3; x++) M[4 * x] += good.length * 0.02;
      const slope = solve3(M, r);
      slope[0] *= 0.85; slope[1] *= 0.6; slope[2] *= 0.3;

      const toneL = Math.log(luma(...tone) + 4), rg = Math.log((tone[0] + 4) / (tone[1] + 4)), bg = Math.log((tone[2] + 4) / (tone[1] + 4));
      // Is this skin, where cloth, hair or the wall may be?
      const isSkin = (dark) => {
        const l = Math.log(luma(...c) + 4) - toneL, e = Math.hypot(Math.log((c[0] + 4) / (c[1] + 4)) - rg, Math.log((c[2] + 4) / (c[1] + 4)) - bg);
        return smooth(dark - 0.4, dark, l) * (1 - smooth(0.45, 0.75, l)) * (1 - smooth(0.16, 0.32, e));
      };
      // The frame of glasses and what shines in them: not the skin's. Eyes and brows
      // are left alone.
      const isFrame = (x, y) => {
        const ax = Math.abs(x) - Math.abs(eye[0]), ay = y - eye[1];
        if (ay > 0.013 || ay < -0.048 || (ax / 0.0185) ** 2 + (ay / 0.0105) ** 2 < 1) return 0;
        const l = Math.log(luma(...c) + 4) - toneL, e = Math.hypot(Math.log((c[0] + 4) / (c[1] + 4)) - rg, Math.log((c[2] + 4) / (c[1] + 4)) - bg);
        return Math.max(1 - smooth(-0.55, -0.28, l), smooth(0.35, 0.55, l), smooth(0.13, 0.26, e)) * smooth(-0.048, -0.040, ay);
      };
      for (let i = 0; i < faces.length; i += 3) {
        const A = faces[i], B = faces[i + 1], D = faces[i + 2], va = corner[A], vb = corner[B], vd = corner[D];
        if (q.face[va] < 0.12 && q.face[vb] < 0.12 && q.face[vd] < 0.12) continue;
        const outer = [va, vb, vd].some((v) => p.zone[v] !== 1 && p.zone[v] !== 2 && (rest[3 * v + 1] < 0.32 || rest[3 * v + 2] < 0.03));
        const brow = rest[3 * va + 1] > 0.312;
        scan(uv[2 * A] * S, (1 - uv[2 * A + 1]) * S, uv[2 * B] * S, (1 - uv[2 * B + 1]) * S, uv[2 * D] * S, (1 - uv[2 * D + 1]) * S, S, S, (tx, ty, wa, wb, wc) => {
          const x = wa * X[va] + wb * X[vb] + wc * X[vd], y = wa * Y[va] + wb * Y[vb] + wc * Y[vd];
          if (!(inside(x, y) || beyond(x, y)) || !visible(x, y, wa * q.d[va] + wb * q.d[vb] + wc * q.d[vd])) return;
          let w = smooth(0.15, 0.75, wa * q.face[va] + wb * q.face[vb] + wc * q.face[vd]);
          if (w <= 0) return;
          read(x, y);
          // A fringe, the hairline: its first thin hairs stay on the skin, where the
          // picture of the hair (bakeHair) takes over.
          // But not the shade under thicker ones: it would be a line on the forehead
          // of a turned head.
          if (brow) w *= (1 - smooth(0.45, 0.8, hairAt(x, y))) * (1 - smooth(BROWS, BROWS + 0.008, wa * rest[3 * va + 1] + wb * rest[3 * vb + 1] + wc * rest[3 * vd + 1]) * smooth(0.03, 0.2, nearHair(x, y)) * (1 - isSkin(-0.4)));
          if (outer) w *= (1 - smooth(0.08, 0.3, hairAt(x, y))) * isSkin(-0.65);
          if (view.glasses && view.erase && !outer) w *= 1 - isFrame(wa * rest[3 * va] + wb * rest[3 * vb] + wc * rest[3 * vd], wa * rest[3 * va + 1] + wb * rest[3 * vb + 1] + wc * rest[3 * vd + 1]);
          // Under the jaw there are collars and shadows.
          w *= smooth(NECK - 0.008, NECK + 0.006, wa * rest[3 * va + 1] + wb * rest[3 * vb + 1] + wc * rest[3 * vd + 1]);
          if (w < 0.01) return;
          let s = 0;
          for (let j = 0; j < 3; j++) s += slope[j] * (wa * q.nor[3 * va + j] + wb * q.nor[3 * vb + j] + wc * q.nor[3 * vd + j] - mean[j]);
          const undo = Math.exp(-clamp(s, -0.7, 0.7)), o = ty * S + tx, heavy = w * w * w * (view.weight || 1);
          const one = (w * best) ** 10;
          for (let j = 0; j < 3; j++) { const v = Math.min(255, c[j] * gain[j] * undo); colour[3 * o + j] += v * heavy; detail[3 * o + j] += v * one; }
          weight[o] += heavy; detailW[o] += one;
          strongest[o] = Math.max(strongest[o], w);
        });
      }
    });

    const seen = Uint8Array.from(weight, (w, o) => (w > 0 && detailW[o] > 0 ? 1 : 0));
    for (let o = 0; o < S * S; o++) if (weight[o]) for (let j = 0; j < 3; j++) { colour[3 * o + j] /= weight[o]; if (detailW[o]) detail[3 * o + j] /= detailW[o]; }
    if (views.length > 1) {
      const wide = Math.round(S / 90), even = blur(colour, seen, S, wide), own = blur(detail, seen, S, wide);
      for (let o = 0; o < S * S; o++) if (seen[o]) for (let j = 0; j < 3; j++) colour[3 * o + j] = clamp(even[3 * o + j] + detail[3 * o + j] - own[3 * o + j], 0, 255);
    }
    cleanLips(colour, seen, strongest, S);
    // A camera's lens and the way through the texture soften it: that much is put back.
    const near1 = blur(colour, seen, S, Math.max(1, Math.round(S / 512)));
    for (let o = 0; o < S * S; o++) if (seen[o]) {
      const k = SHARPEN * luma(colour[3 * o] - near1[3 * o], colour[3 * o + 1] - near1[3 * o + 1], colour[3 * o + 2] - near1[3 * o + 2]);
      for (let j = 0; j < 3; j++) colour[3 * o + j] = clamp(colour[3 * o + j] + clamp(k, -22, 14), 0, 255);
    }

    cleanForehead(colour, seen, strongest, S, views.every((v) => v.glasses === false));
    // Where the forehead ends under the hair, its last pixels are the hair's shade.
    const inner = distance(strongest.map((w, o) => (seen[o] && w > 0.15 ? 1 : 0)), S), was = strongest.slice();
    for (let i = 0; i < faces.length; i += 3) {
      const F = [faces[i], faces[i + 1], faces[i + 2]];
      if (F.some((f) => rest[3 * corner[f] + 1] < BROWS + 0.004)) continue;
      scan(uv[2 * F[0]] * S, (1 - uv[2 * F[0] + 1]) * S, uv[2 * F[1]] * S, (1 - uv[2 * F[1] + 1]) * S, uv[2 * F[2]] * S, (1 - uv[2 * F[2] + 1]) * S, S, S, (x, y) => { const o = y * S + x; strongest[o] = was[o] * smooth(3, 11, inner[o]); });
    }

    // --- What nobody saw --------------------------------------------------------
    for (let i = 0; i < corner.length; i++) {
      const o = clamp((1 - uv[2 * i + 1]) * S | 0, 0, S - 1) * S + clamp(uv[2 * i] * S | 0, 0, S - 1), v = corner[i];
      if (strongest[o] < 0.35 || vertexW[v]) continue;
      vertexW[v] = 1;
      for (let j = 0; j < 3; j++) vertex[3 * v + j] = colour[3 * o + j];
    }
    let known = 0, all = 0;
    for (let i = 0; i < n; i++) {
      if (p.zone[i] === 1) { all++; known += vertexW[i]; }
    }
    // The inside of the lips is never seen by a closed mouth: it is as the lips are, not
    // as the skin, and darker further in.
    const redOf = (low) => { const some = lips.ids.filter((v, j) => v < n && vertexW[v] && lips.lip[j] > 0.8 && (lips.low[j] > 0.5) === low); return some.length > 8 ? [0, 1, 2].map((j) => median(some.map((v) => vertex[3 * v + j]))) : null; }, reds = [redOf(false), redOf(true)];
    lips.ids.forEach((v, j) => {
      const red = reds[lips.low[j] > 0.5 ? 1 : 0] || reds[0] || reds[1];
      if (v >= n || vertexW[v] || !red || (lips.lip[j] < 0.6 && a.cls[v] === 0)) return;
      vertexW[v] = 1;
      const k = [0.80, 0.68, 0.70];
      for (let x = 0; x < 3; x++) vertex[3 * v + x] = red[x] * k[x];
    });
    // The typical skin as painted, and from it outward: each point starts with the
    // colour of the seen skin nearest to it, more and more the typical one.
    const seenAt = [];
    for (let i = 0; i < n; i++) if (vertexW[i] && p.zone[i] === 1 && rest[3 * i + 1] < 0.30 && rest[3 * i + 1] > 0.235) seenAt.push(i);
    if (seenAt.length > 50) skin = [0, 1, 2].map((j) => median(seenAt.map((i) => vertex[3 * i + j])));
    const reached = Float32Array.from(vertexW);
    for (let ring = 0; ring < 90; ring++) {
      const add = new Map();
      for (let i = 0; i < link.length; i++) {
        const u = link[i], v = other[i];
        if (reached[u] === reached[v]) continue;
        const [from, to] = reached[u] ? [u, v] : [v, u], e = add.get(to) || [0, 0, 0, 0];
        for (let j = 0; j < 3; j++) e[j] += vertex[3 * from + j];
        e[3]++; add.set(to, e);
      }
      if (!add.size) break;
      add.forEach((e, i) => { reached[i] = 1; for (let j = 0; j < 3; j++) vertex[3 * i + j] = e[j] / e[3] + (skin[j] - e[j] / e[3]) * 0.09; });
    }
    for (let i = 0; i < n; i++) if (!reached[i]) for (let j = 0; j < 3; j++) vertex[3 * i + j] = skin[j];
    const sum = new Float32Array(n * 3), deg = new Float32Array(n);
    for (let i = 0; i < link.length; i++) { deg[link[i]]++; deg[other[i]]++; }
    for (let round = 0; round < 120; round++) {
      sum.fill(0);
      for (let i = 0; i < link.length; i++) {
        const u = 3 * link[i], v = 3 * other[i];
        for (let j = 0; j < 3; j++) { sum[u + j] += vertex[v + j]; sum[v + j] += vertex[u + j]; }
      }
      for (let i = 0; i < n; i++) if (!vertexW[i] && deg[i]) for (let j = 0; j < 3; j++) vertex[3 * i + j] = sum[3 * i + j] / deg[i];
    }
    const out = new Uint8ClampedArray(S * S * 4), drawn = new Uint8Array(S * S);
    for (let o = 0; o < S * S; o++) { for (let j = 0; j < 3; j++) out[4 * o + j] = skin[j]; out[4 * o + 3] = 255; }
    for (let i = 0; i < faces.length; i += 3) {
      const A = faces[i], B = faces[i + 1], D = faces[i + 2], va = 3 * corner[A], vb = 3 * corner[B], vd = 3 * corner[D];
      scan(uv[2 * A] * S, (1 - uv[2 * A + 1]) * S, uv[2 * B] * S, (1 - uv[2 * B + 1]) * S, uv[2 * D] * S, (1 - uv[2 * D + 1]) * S, S, S, (tx, ty, wa, wb, wc) => {
        const o = ty * S + tx, k = smooth(0.02, 0.5, strongest[o]);
        drawn[o] = 1;
        for (let j = 0; j < 3; j++) {
          const fill = wa * vertex[va + j] + wb * vertex[vb + j] + wc * vertex[vd + j];
          out[4 * o + j] = k ? fill + (colour[3 * o + j] - fill) * k : fill;
        }
      });
    }
    margins(out, drawn, S);
    return { pixels: out, seen: known / Math.max(1, all), skin, balance };
  }

  // This person's head at rest.
  function shapeOf(identity) {
    const v = Float32Array.from(rest);
    for (let k = 0; k < K; k++) { const w = identity[k] * photo.identityScale[k], o = k * n * 3; for (let i = 0; i < n * 3; i++) v[i] += p.identity[o + i] * w; }
    return v;
  }

  // The hair as the front picture shows it, laid out as photo-hair.js says. v: shapeOf()'s;
  // cap: capMesh()'s, the surface it lies on, or null; st: that view's fit; wide: { pixels: RGBA, size x size, hair: Float32Array (hairSize x
  // hairSize, 0-1), crop } of a square larger than the head. gain: what brings its
  // colours to the skin's. → { pixels: RGBA (S x S; alpha: how much is hair), cut: does
  // the picture end before the hair does } or null for a bald head
  function bakeHair(view, st, v, cap, wide, S, gain = [1, 1, 1], sure = null) {
    const { front, solid } = depthsOf(v, tris, 0, tris.length, cap), over = Float32Array.from(solid), R = st.R, C = wide.crop, W = wide.size, H = wide.hairSize, k = W / C.side, hk = H / C.side;
    const x0 = Math.max(0, C.x), y0 = Math.max(0, C.y), x1 = Math.min(view.w, C.x + C.side), y1 = Math.min(view.h, C.y + C.side), px = wide.pixels;
    const out = new Uint8ClampedArray(S * S * 4), colour = new Float32Array(S * S * 3), known = new Uint8Array(S * S), mask = new Float32Array(S * S), deep = new Float32Array(S * S), kept = new Float32Array(S * S);
    let top = 0, topAll = 0, any = 0;
    for (let ty = 0; ty < S; ty++) for (let tx = 0; tx < S; tx++) {
      const x = BOX.x + (tx + 0.5) / S * BOX.side, y = BOX.y - (ty + 0.5) / S * BOX.side, a1 = x - pivot[0], b1 = y - pivot[1], c1 = onSheet(front, x, y) + LIFT - pivot[2], o = ty * S + tx;
      const cx = R[0] * a1 + R[1] * b1 + R[2] * c1 + st.t[0], cy = R[3] * a1 + R[4] * b1 + R[5] * c1 + st.t[1], cz = R[6] * a1 + R[7] * b1 + R[8] * c1 + st.t[2];
      const u = view.w / 2 + st.f * cx / -cz, w = view.h / 2 - st.f * cy / -cz;
      if (u < x0 + 2 || w < y0 + 2 || u > x1 - 2 || w > y1 - 2) { mask[o] = w < y0 + 2 ? -1 : u < x0 + 2 || u > x1 - 2 ? 0 : -2; continue; }
      const hx = clamp((u - C.x) * hk - 0.5, 0, H - 1.001), hy = clamp((w - C.y) * hk - 0.5, 0, H - 1.001), hi = hx | 0, hj = hy | 0, fa = hx - hi, fb = hy - hj, h = hj * H + hi;
      const m = (wide.hair[h] * (1 - fa) + wide.hair[h + 1] * fa) * (1 - fb) + (wide.hair[h + H] * (1 - fa) + wide.hair[h + H + 1] * fa) * fb;
      mask[o] = m; any += m;
      if (w < y0 + 4 && Math.abs(x) < 0.06) { topAll++; top += m > 0.5; }
      const sx = clamp((u - C.x) * k - 0.5, 0, W - 1.001), sy = clamp((w - C.y) * k - 0.5, 0, W - 1.001), i = sx | 0, j = sy | 0, a2 = sx - i, b2 = sy - j, q = 4 * (j * W + i);
      if (m < 0.3) continue;
      const seen = [0, 1, 2].map((c) => (px[q + c] * (1 - a2) + px[q + 4 + c] * a2) * (1 - b2) + (px[q + 4 * W + c] * (1 - a2) + px[q + 4 * W + 4 + c] * a2) * b2), like = sure ? sure([u, w], seen) : 1;
      deep[o] = smooth(0.7, 0.9, m); kept[o] = deep[o] * like;
      if (m > 0.82 && like > 0.5) { known[o] = 1; for (let c = 0; c < 3; c++) colour[3 * o + c] = clamp(seen[c] * gain[c], 0, 255); }
    }
    if (any < S * S * 0.004) return null;
    // What has not the hair's colour goes. Its edge is mixed with skin or wall anyway: it
    // stays where what is next to it does, or there would be a line round nothing.
    if (sure) {
      const r = Math.max(1, Math.round(S / 100)), all = blurOne(deep, S, r), some = blurOne(kept, S, r);
      for (let o = 0; o < S * S; o++) if (mask[o] >= 0.3 && all[o] > 0.004) { const beside = smooth(0.25, 0.75, some[o] / all[o]); mask[o] *= 0.3 + 0.7 * (deep[o] ? kept[o] + (1 - deep[o]) * beside : beside); }
    }
    // The camera's picture may end before the hair does: over the head it goes on round
    // the skull, and what hangs down fades out.
    const cut = topAll > 0 && top / topAll > 0.4, round = blurOne(over, Math.round(Math.sqrt(over.length)), 2);
    for (let ty = 0; ty < S; ty++) for (let tx = 0; tx < S; tx++) {
      const o = ty * S + tx, x = BOX.x + (tx + 0.5) / S * BOX.side, y = BOX.y - (ty + 0.5) / S * BOX.side;
      if (mask[o] === -1) mask[o] = cut ? smooth(0.05, 0.35, onSheet(round, x, y)) : 0;
      else if (mask[o] === -2) mask[o] = ty ? Math.max(0, mask[o - S] - (1 + 5 * streak(tx * 1.7, 0, S)) / S) : 0;
    }
    // A flake in the air beside the head is no lock.
    const part = new Int32Array(S * S), parts = [0];
    for (let from = 0; from < S * S; from++) {
      if (part[from] || mask[from] < 0.35) continue;
      const todo = [from], id = parts.length;
      parts.push(0); part[from] = id;
      while (todo.length) { const o = todo.pop(), x = o % S; parts[id]++; for (const q of [x ? o - 1 : o, x < S - 1 ? o + 1 : o, o - S, o + S]) if (q >= 0 && q < S * S && !part[q] && mask[q] >= 0.35) { part[q] = id; todo.push(q); } }
    }
    const most = parts.reduce((a, b) => Math.max(a, b), 0);
    for (let o = 0; o < S * S; o++) if (part[o] ? parts[part[o]] < 0.04 * most : mask[o] < 0.35) mask[o] = 0;
    // Every place has a colour, or the wall behind would show at the hair's edge.
    let have = known, from = colour;
    for (const r of [2, 6, 18, 54, 160]) {
      const near = blur(from, have, S, Math.max(1, Math.round(r * S / 512)), true), next = have.slice();
      for (let o = 0; o < S * S; o++) if (!have[o] && near.some[o]) { next[o] = 1; for (let c = 0; c < 3; c++) from[3 * o + c] = near.mean[3 * o + c]; }
      have = next;
    }
    for (let o = 0; o < S * S; o++) {
      // A strand's own unevenness, where there is none to copy.
      const g = known[o] ? 1 : 0.92 + 0.16 * streak(o % S, Math.floor(o / S), S);
      for (let c = 0; c < 3; c++) out[4 * o + c] = from[3 * o + c] * g;
      out[4 * o + 3] = 255 * smooth(0.28, 0.78, mask[o]);
    }
    return { pixels: out, cut };
  }

  // Where on the plain head each point of an S x S picture of the skin is (three numbers,
  // metres; nought where nothing is), and how much of it is lip.
  function chart(S) {
    const at = new Float32Array(S * S * 3), lip = new Float32Array(S * S);
    for (let i = 0; i < faces.length; i += 3) {
      const A = faces[i], B = faces[i + 1], D = faces[i + 2], va = corner[A], vb = corner[B], vd = corner[D];
      scan(uv[2 * A] * S, (1 - uv[2 * A + 1]) * S, uv[2 * B] * S, (1 - uv[2 * B + 1]) * S, uv[2 * D] * S, (1 - uv[2 * D + 1]) * S, S, S, (x, y, wa, wb, wc) => {
        const o = y * S + x;
        for (let j = 0; j < 3; j++) at[3 * o + j] = wa * rest[3 * va + j] + wb * rest[3 * vb + j] + wc * rest[3 * vd + j];
        lip[o] = (wa * a.aux[va] + wb * a.aux[vb] + wc * a.aux[vd]) / 255;
      });
    }
    return { at, lip };
  }
  return { bake, bakeHair, shapeOf, chart, place, tris, pivot };
}

// Skin is between yellow and red in every colour it has: what is further out is the
// light's, a blue screen's or a warm lamp's. That much is taken off all the picture.
export function balanceOf([r, g, b]) {
  const rg = Math.log((r + 4) / (g + 4)), bg = Math.log((b + 4) / (g + 4)), k = [Math.exp((clamp(rg, 0.24, 0.50) - rg) * 0.8), 1, Math.exp((clamp(bg, -0.50, -0.20) - bg) * 0.8)], l = luma(r, g, b) / Math.max(1, luma(r * k[0], g, b * k[2]));
  return k.map((v) => v * l);
}

// Between the pieces of the skin's layout there is nothing, and it bleeds in when the
// picture is made smaller: a pale line where the lips meet. So each piece goes on a bit.
const MARGIN = 10;
function margins(px, drawn, S) {
  let edge = [];
  for (let o = 0; o < S * S; o++) if (drawn[o] && (!drawn[o - 1] || !drawn[o + 1] || !drawn[o - S] || !drawn[o + S])) edge.push(o);
  for (let ring = 0; ring < MARGIN; ring++) {
    const next = new Map();
    for (const o of edge) for (const q of [o - 1, o + 1, o - S, o + S]) {
      if (q < 0 || q >= S * S || drawn[q] || (Math.abs(q - o) === 1 && Math.floor(q / S) !== Math.floor(o / S))) continue;
      const e = next.get(q) || [0, 0, 0, 0];
      for (let j = 0; j < 3; j++) e[j] += px[4 * o + j];
      e[3]++; next.set(q, e);
    }
    next.forEach((e, q) => { for (let j = 0; j < 3; j++) px[4 * q + j] = e[j] / e[3]; });
    edge = [...next.keys()];
    edge.forEach((q) => { drawn[q] = 1; });
  }
}

export function streak(x, y, S) {
  const u = x / S * 180 + 3 * Math.sin(y / S * 9), i = Math.floor(u), f = u - i, r = (k) => { const v = Math.sin(k * 127.1) * 43758.5453; return v - Math.floor(v); };
  return r(i) * (1 - f) + r(i + 1) * f;
}

// A map of one value, the mean of a square around each place, of a N x N one.
export function blurOne(f, N, r) {
  const out = new Float32Array(f.length);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let s = 0, c = 0;
    for (let j = Math.max(0, y - r); j <= Math.min(N - 1, y + r); j++) for (let i = Math.max(0, x - r); i <= Math.min(N - 1, x + r); i++) { s += f[j * N + i]; c++; }
    out[y * N + x] = s / c;
  }
  return out;
}

function solve3(M, r) {
  const d = (a, b, c) => a[0] * (b[1] * c[2] - b[2] * c[1]) - b[0] * (a[1] * c[2] - a[2] * c[1]) + c[0] * (a[1] * b[2] - a[2] * b[1]);
  const c = [0, 1, 2].map((j) => [M[j], M[3 + j], M[6 + j]]), D = d(...c) || 1;
  return [0, 1, 2].map((j) => d(...c.map((v, i) => i === j ? Array.from(r) : v)) / D);
}
