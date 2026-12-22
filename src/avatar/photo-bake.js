// Paints the fitted head (photo-fit.js) with its owner's skin: every picture is
// projected onto the head in the pose it was taken in, what the camera saw straight
// on counts most, the room's light is taken off, and what no picture shows is filled
// from the skin around it. docs/avatar-lookalike.md. No imports, no DOM.

const TINY = 1e-9;
const NECK = 0.205;      // metres: the height of the chin's lower edge
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const luma = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
const median = (v) => { v.sort((a, b) => a - b); return v[v.length >> 1]; };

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
  const [first, count] = head.groups.skin, tris = a.index.subarray(first, first + count), pivot = head.joints[1];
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

  // fit: fitFace()'s; views: the same ones, each with crop: { x, y, side } (px of the
  // picture) and pixels: RGBA, size x size, of that square, and hair: Float32Array
  // (size x size, 0-1) or null, and white: how much brighter the room should have been. → { pixels: RGBA (size x size), seen: 0-1, how much of
  // the face was in a picture, skin: [r, g, b] }
  function bake(model, views, fit, size) {
    const S = size, colour = new Float32Array(S * S * 3), weight = new Float32Array(S * S), strongest = new Float32Array(S * S);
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
      const read = (x, y) => {
        x = clamp(x - 0.5, 0, W - 1.001); y = clamp(y - 0.5, 0, W - 1.001);
        const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, o = 4 * (yi * W + xi);
        for (let i = 0; i < 3; i++) c[i] = (px[o + i] * (1 - fx) + px[o + 4 + i] * fx) * (1 - fy) + (px[o + 4 * W + i] * (1 - fx) + px[o + 4 * W + 4 + i] * fx) * fy;
      };
      // Part of the square may lie outside the camera's picture, and is black.
      const x0 = Math.max(0, -C.x * k) + 1, y0 = Math.max(0, -C.y * k) + 1, x1 = Math.min(W, (view.w - C.x) * k) - 1, y1 = Math.min(W, (view.h - C.y) * k) - 1;
      const inside = (x, y) => x > x0 && y > y0 && x < x1 && y < y1;
      const visible = (x, y, d) => depth[clamp(y | 0, 0, W - 1) * W + clamp(x | 0, 0, W - 1)] > d - 0.004;
      const hairAt = (x, y) => view.hair ? view.hair[clamp(y | 0, 0, W - 1) * W + clamp(x | 0, 0, W - 1)] : 0;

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
      if (!ref) { ref = tone; skin = tone.map((v) => Math.min(255, v * (view.white || 1))); }
      const gain = tone.map((v, i) => clamp(ref[i] / Math.max(v, 1), 0.6, 1.7) * (views[0].white || 1));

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
      for (let i = 0; i < faces.length; i += 3) {
        const A = faces[i], B = faces[i + 1], D = faces[i + 2], va = corner[A], vb = corner[B], vd = corner[D];
        if (q.face[va] < 0.12 && q.face[vb] < 0.12 && q.face[vd] < 0.12) continue;
        const outer = p.zone[va] !== 1 && p.zone[va] !== 2 ? 1 : 0, high = Math.max(rest[3 * va + 1] - 0.334, Math.abs(rest[3 * va]) - 0.056) > 0;
        const brow = rest[3 * va + 1] > 0.312;
        scan(uv[2 * A] * S, (1 - uv[2 * A + 1]) * S, uv[2 * B] * S, (1 - uv[2 * B + 1]) * S, uv[2 * D] * S, (1 - uv[2 * D + 1]) * S, S, S, (tx, ty, wa, wb, wc) => {
          const x = wa * X[va] + wb * X[vb] + wc * X[vd], y = wa * Y[va] + wb * Y[vb] + wc * Y[vd];
          if (!inside(x, y) || !visible(x, y, wa * q.d[va] + wb * q.d[vb] + wc * q.d[vd])) return;
          let w = smooth(0.15, 0.75, wa * q.face[va] + wb * q.face[vb] + wc * q.face[vd]);
          if (w <= 0) return;
          read(x, y);
          if (brow) w *= 1 - smooth(0.3, 0.6, hairAt(x, y));      // a fringe
          if (outer || high) w *= (1 - smooth(0.08, 0.3, hairAt(x, y))) * isSkin(high ? -0.3 : -0.65);
          // Under the jaw there are collars and shadows.
          w *= smooth(NECK - 0.008, NECK + 0.006, wa * rest[3 * va + 1] + wb * rest[3 * vb + 1] + wc * rest[3 * vd + 1]);
          if (w < 0.01) return;
          let s = 0;
          for (let j = 0; j < 3; j++) s += slope[j] * (wa * q.nor[3 * va + j] + wb * q.nor[3 * vb + j] + wc * q.nor[3 * vd + j] - mean[j]);
          const undo = Math.exp(-clamp(s, -0.7, 0.7)), o = ty * S + tx, heavy = w * w * w * (view.weight || 1);
          for (let j = 0; j < 3; j++) colour[3 * o + j] += Math.min(255, c[j] * gain[j] * undo) * heavy;
          weight[o] += heavy;
          strongest[o] = Math.max(strongest[o], w);
        });
      }
    });

    // --- What nobody saw --------------------------------------------------------
    for (let i = 0; i < corner.length; i++) {
      const o = clamp((1 - uv[2 * i + 1]) * S | 0, 0, S - 1) * S + clamp(uv[2 * i] * S | 0, 0, S - 1), v = corner[i];
      if (strongest[o] < 0.35 || vertexW[v]) continue;
      vertexW[v] = 1;
      for (let j = 0; j < 3; j++) vertex[3 * v + j] = colour[3 * o + j] / weight[o];
    }
    let known = 0, all = 0;
    for (let i = 0; i < n; i++) {
      if (p.zone[i] === 1) { all++; known += vertexW[i]; }
    }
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
    const out = new Uint8ClampedArray(S * S * 4);
    for (let o = 0; o < S * S; o++) { for (let j = 0; j < 3; j++) out[4 * o + j] = skin[j]; out[4 * o + 3] = 255; }
    for (let i = 0; i < faces.length; i += 3) {
      const A = faces[i], B = faces[i + 1], D = faces[i + 2], va = 3 * corner[A], vb = 3 * corner[B], vd = 3 * corner[D];
      scan(uv[2 * A] * S, (1 - uv[2 * A + 1]) * S, uv[2 * B] * S, (1 - uv[2 * B + 1]) * S, uv[2 * D] * S, (1 - uv[2 * D + 1]) * S, S, S, (tx, ty, wa, wb, wc) => {
        const o = ty * S + tx, k = smooth(0.02, 0.5, strongest[o]);
        for (let j = 0; j < 3; j++) {
          const fill = wa * vertex[va + j] + wb * vertex[vb + j] + wc * vertex[vd + j];
          out[4 * o + j] = k ? fill + (colour[3 * o + j] / weight[o] - fill) * k : fill;
        }
      });
    }
    return { pixels: out, seen: known / Math.max(1, all), skin };
  }
  return { bake, place, tris };
}

function solve3(M, r) {
  const d = (a, b, c) => a[0] * (b[1] * c[2] - b[2] * c[1]) - b[0] * (a[1] * c[2] - a[2] * c[1]) + c[0] * (a[1] * b[2] - a[2] * b[1]);
  const c = [0, 1, 2].map((j) => [M[j], M[3 + j], M[6 + j]]), D = d(...c) || 1;
  return [0, 1, 2].map((j) => d(...c.map((v, i) => i === j ? Array.from(r) : v)) / D);
}
