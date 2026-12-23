// Fits Google's GNM head to someone's face landmarks: whose head it is (shared by
// all the pictures), and in each picture its pose and expression. The same problem
// as Google's own fitter (GNM Prediction, Python), small enough for a worker: 32
// identity components, least squares with the model's prior. docs/avatar-lookalike.md.
//
// Lengths are metres, camera space is x right, y up, z toward the camera; pictures
// are in pixels, y down. No imports, no DOM.

const NONE = 65535;
const FOCAL = 0.75, FOCAL_SD = 0.18;   // of the picture's longer side, and how unsure (of its logarithm)
const EXPR_SD = 0.22;                  // of an expression's weight around what the tracker said
const ROUNDS = 9;

// The part of the two files the fit needs, for one kind of landmark ('glr' or
// 'mediapipe'). head, photo: gnm-file.js's parse() of gnm-head.bin and gnm-photo.bin.
export function fitModel(head, photo, kind) {
  const table = photo.a[kind], a = head.a, K = photo.components;
  const ids = [], at = [];
  for (let i = 0; i < table.length; i++) {
    const v = table[i];
    // The neck bends: only what turns with the head.
    if (v !== NONE && a.headWeight[v] > 240) { ids.push(i); at.push(v); }
  }
  const n = ids.length, rest = new Float64Array(n * 3), id = new Float64Array(K * n * 3);
  at.forEach((v, i) => {
    for (let x = 0; x < 3; x++) {
      rest[3 * i + x] = a.position[3 * v + x] * head.positionScale;
      for (let k = 0; k < K; k++) id[(k * n + i) * 3 + x] = photo.a.identity[(k * photo.base + v) * 3 + x] * photo.identityScale[k];
    }
  });
  const names = [], ex = [], where = new Map(at.map((v, i) => [v, i]));
  // A vertex may carry two landmarks.
  const twins = at.map((v, i) => [i, where.get(v)]).filter(([i, j]) => i !== j);
  for (const [name, start, count, scale] of head.shapes) {
    if (name.startsWith('tongue')) continue;
    const d = new Float64Array(n * 3);
    let any = false;
    for (let i = start; i < start + count; i++) {
      const j = where.get(a.shapeIndex[i]);
      if (j === undefined) continue;
      any = true;
      for (let x = 0; x < 3; x++) d[3 * j + x] = a.shapeDelta[3 * i + x] * scale;
    }
    twins.forEach(([i, j]) => { for (let x = 0; x < 3; x++) d[3 * i + x] = d[3 * j + x]; });
    if (any) { names.push(name); ex.push(d); }
  }
  return { ids, at, n, K, rest, id, names, ex, pivot: head.joints[1].slice() };
}

const fromQuat = ([x, y, z, w]) => [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
const times = (A, B) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => A[3 * i] * B[j] + A[3 * i + 1] * B[3 + j] + A[3 * i + 2] * B[6 + j]));
function turn([x, y, z]) {
  const a = Math.hypot(x, y, z), s = a > 1e-9 ? Math.sin(a / 2) / a : 0.5;
  return fromQuat([x * s, y * s, z * s, Math.cos(a / 2)]);
}

// Solves A X = B in place for a symmetric positive A (n x n), B (n x m).
function solve(A, B, n, m) {
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j];
    for (let k = 0; k < j; k++) d -= A[j * n + k] * A[j * n + k];
    d = Math.sqrt(Math.max(d, 1e-12));
    A[j * n + j] = d;
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = s / d;
    }
  }
  for (let c = 0; c < m; c++) {
    for (let i = 0; i < n; i++) { let s = B[i * m + c]; for (let k = 0; k < i; k++) s -= A[i * n + k] * B[k * m + c]; B[i * m + c] = s / A[i * n + i]; }
    for (let i = n - 1; i >= 0; i--) { let s = B[i * m + c]; for (let k = i + 1; k < n; k++) s -= A[k * n + i] * B[k * m + c]; B[i * m + c] = s / A[i * n + i]; }
  }
}

const middle = (v) => v.sort((p, q) => p - q)[v.length >> 1] || 0;

// views: [{ w, h (of the picture), points: Float32Array (x, y in it, one pair per
// landmark of the model's kind), sd: Float32Array (px) or one number, q (the tracker's
// rotation), weights: { GNM expression: weight } }]
// opts: { trust: how many pixels of error count as one: landmarks err together, known:
// an earlier result: its shape and lens are taken as they are, still: how unsure the
// expression is, instead of EXPR_SD }
// → { identity: Float64Array(K), habit: { GNM expression: how much more of it this face
// shows than the tracker says }, focal, views: [{ R, t, e, f (px), off:
// the middle distance to its landmarks, px }], error: px, median }
export function fitFace(model, views, opts = {}) {
  const { n, K, rest, id, ex, names, pivot } = model, N = ex.length, L = 6 + N, Gn = K + 1, trust = opts.trust || 3, EXPR = opts.still || EXPR_SD;
  const identity = new Float64Array(K);
  let logF = Math.log(opts.known ? opts.known.focal : FOCAL);
  if (opts.known) identity.set(opts.known.identity);
  const mean = views.map((v) => Float64Array.from(names, (name) => Math.min(1, (v.weights && v.weights[name]) || 0)));
  const state = views.map((v, i) => {
    const R = fromQuat(v.q), f = Math.exp(logF) * Math.max(v.w, v.h);
    // Size and place as if seen from afar.
    let sx = 0, sy = 0, su = 0, sv = 0;
    const P = [];
    for (let j = 0; j < n; j++) {
      const a = rest[3 * j] - pivot[0], b = rest[3 * j + 1] - pivot[1], c = rest[3 * j + 2] - pivot[2];
      const x = R[0] * a + R[1] * b + R[2] * c, y = R[3] * a + R[4] * b + R[5] * c;
      const u = v.points[2 * model.ids[j]] - v.w / 2, w = v.h / 2 - v.points[2 * model.ids[j] + 1];
      P.push([x, y, u, w]); sx += x / n; sy += y / n; su += u / n; sv += w / n;
    }
    let top = 0, low = 0;
    for (const [x, y, u, w] of P) { top += (x - sx) * (u - su) + (y - sy) * (w - sv); low += (x - sx) ** 2 + (y - sy) ** 2; }
    const s = Math.max(1, top / low), z = -f / s - 0.08;
    return { R, t: [su / s - sx, sv / s - sy, z], e: mean[i].slice() };
  });
  const v3 = new Float64Array(n * 3), J = new Float64Array(2 * (L + Gn));
  let error = 0, median = 0, off = [];
  for (let round = 0; round < ROUNDS; round++) {
    const S = new Float64Array(Gn * Gn), b = new Float64Array(Gn), kept = [], all = [];
    for (let k = 0; k < K; k++) { S[k * Gn + k] = 1; b[k] = -identity[k]; }
    S[K * Gn + K] = 1 / FOCAL_SD ** 2; b[K] = -(logF - Math.log(FOCAL)) / FOCAL_SD ** 2;
    error = 0; off = [];
    views.forEach((view, vi) => {
      const st = state[vi], R = st.R, f = Math.exp(logF) * Math.max(view.w, view.h), mine = [];
      v3.set(rest);
      for (let k = 0; k < K; k++) { const w = identity[k], o = k * n * 3; if (w) for (let i = 0; i < n * 3; i++) v3[i] += id[o + i] * w; }
      for (let k = 0; k < N; k++) { const w = st.e[k], d = ex[k]; if (w) for (let i = 0; i < n * 3; i++) v3[i] += d[i] * w; }
      const M = L + Gn, H = new Float64Array(M * M), g = new Float64Array(M);
      for (let j = 0; j < n; j++) {
        const li = model.ids[j];
        const a = v3[3 * j] - pivot[0], b1 = v3[3 * j + 1] - pivot[1], c = v3[3 * j + 2] - pivot[2];
        const rx = R[0] * a + R[1] * b1 + R[2] * c, ry = R[3] * a + R[4] * b1 + R[5] * c, rz = R[6] * a + R[7] * b1 + R[8] * c;
        const x = rx + st.t[0], y = ry + st.t[1], d = -(rz + st.t[2]);
        if (d < 0.05) continue;
        const u = f * x / d, w = f * y / d;
        const eu = view.points[2 * li] - view.w / 2 - u, ew = view.h / 2 - view.points[2 * li + 1] - w;
        const sd = (typeof view.sd === 'number' ? view.sd : view.sd[li]) * trust, e = Math.hypot(eu, ew);
        all.push(e); mine.push(e);
        // Points that are far off count less and less (a hand, a hat).
        const q = 1 / (sd * (1 + (e / (3 * sd)) ** 2));
        error += e / n / views.length;
        const fd = f / d;
        // One column a parameter: how it moves the point in space, then in the picture.
        const put = (p, dx, dy, dz) => { J[2 * p] = (fd * dx + u / d * dz) * q; J[2 * p + 1] = (fd * dy + w / d * dz) * q; };
        put(0, 0, -rz, ry); put(1, rz, 0, -rx); put(2, -ry, rx, 0);
        put(3, 1, 0, 0); put(4, 0, 1, 0); put(5, 0, 0, 1);
        const spin = (p, dx, dy, dz) => put(p, R[0] * dx + R[1] * dy + R[2] * dz, R[3] * dx + R[4] * dy + R[5] * dz, R[6] * dx + R[7] * dy + R[8] * dz);
        for (let k = 0; k < N; k++) spin(6 + k, ex[k][3 * j], ex[k][3 * j + 1], ex[k][3 * j + 2]);
        for (let k = 0; k < K; k++) { const o = (k * n + j) * 3; spin(L + k, id[o], id[o + 1], id[o + 2]); }
        J[2 * (L + K)] = u * q; J[2 * (L + K) + 1] = w * q;
        for (let p = 0; p < M; p++) {
          const p0 = J[2 * p], p1 = J[2 * p + 1];
          if (!p0 && !p1) continue;
          g[p] += (p0 * eu + p1 * ew) * q;
          for (let r = 0; r <= p; r++) H[p * M + r] += p0 * J[2 * r] + p1 * J[2 * r + 1];
        }
      }
      for (let k = 0; k < 6; k++) H[k * M + k] += 1e-6;
      for (let k = 0; k < N; k++) { H[(6 + k) * M + 6 + k] += 1 / EXPR ** 2; g[6 + k] += (mean[vi][k] - st.e[k]) / EXPR ** 2; }
      // What is this picture's own is solved in terms of what is shared.
      const A = new Float64Array(L * L), B = new Float64Array(L * (Gn + 1));
      for (let p = 0; p < L; p++) {
        for (let r = 0; r <= p; r++) A[p * L + r] = A[r * L + p] = H[p * M + r];
        for (let r = 0; r < Gn; r++) B[p * (Gn + 1) + r] = H[(L + r) * M + p];
        B[p * (Gn + 1) + Gn] = g[p];
      }
      const C = B.slice();
      solve(A, B, L, Gn + 1);
      for (let p = 0; p < Gn; p++) {
        let gp = g[L + p];
        for (let k = 0; k < L; k++) gp -= C[k * (Gn + 1) + p] * B[k * (Gn + 1) + Gn];
        b[p] += gp;
        for (let r = 0; r <= p; r++) {
          let s = H[(L + p) * M + L + r];
          for (let k = 0; k < L; k++) s -= C[k * (Gn + 1) + p] * B[k * (Gn + 1) + r];
          S[p * Gn + r] += s;
          if (r !== p) S[r * Gn + p] += s;
        }
      }
      kept.push(B); off.push(middle(mine));
    });
    median = middle(all);
    if (opts.known) b.fill(0); else solve(S, b, Gn, 1);
    views.forEach((_, vi) => {
      const B = kept[vi], st = state[vi], step = new Float64Array(L);
      for (let p = 0; p < L; p++) { let s = B[p * (Gn + 1) + Gn]; for (let r = 0; r < Gn; r++) s -= B[p * (Gn + 1) + r] * b[r]; step[p] = s; }
      const big = Math.hypot(step[0], step[1], step[2]), k = big > 0.4 ? 0.4 / big : 1;
      st.R = times(turn([step[0] * k, step[1] * k, step[2] * k]), st.R);
      for (let x = 0; x < 3; x++) st.t[x] += step[3 + x];
      for (let p = 0; p < N; p++) st.e[p] += step[6 + p];
    });
    for (let k = 0; k < K; k++) identity[k] += b[k];
    logF = Math.min(1, Math.max(-1.3, logF + b[K]));
  }
  const habit = {};
  names.forEach((name, k) => { habit[name] = state.reduce((s, st, i) => s + (st.e[k] - mean[i][k]) / state.length, 0); });
  return { identity, habit, focal: Math.exp(logF), error, median, views: state.map((s, i) => ({ ...s, off: off[i], f: Math.exp(logF) * Math.max(views[i].w, views[i].h) })) };
}

// The same, without the pictures that fit badly (a face half hidden, landmarks gone
// astray): one of those shows on the painted skin. Each view also says how many of
// its pixels make one of a face 373 px wide (`unit`), the scale of the limits.
// → fitFace()'s with `kept`: the views it is for, or null when none fits.
const FITS = 4.5, OUTLIER = 1.8;
export function fitWell(model, views, opts) {
  let kept = views.slice();
  while (kept.length) {
    const fit = fitFace(model, kept, opts), off = fit.views.map((v, i) => v.off / kept[i].unit);
    const worst = off.indexOf(Math.max(...off));
    if (off[worst] <= FITS && off[worst] <= Math.max(1.2, OUTLIER * Math.min(...off))) return { ...fit, kept };
    kept = kept.filter((_, i) => i !== worst);
  }
  return null;
}
