// A coarse net over a dense mesh, for the wireframe avatar (gnm-head.js).
//
// The head has 17,000 vertices: drawn as lines, all of them, it is a solid
// blob. This picks a few hundred of them, spread evenly (closer together where
// the face is busy), gives every other vertex to its nearest pick along the
// surface, and joins two picks wherever their areas touch. The result indexes
// the SAME vertices, so it moves with every expression for free.

// pos: rest positions (xyz), index: triangles, [start, count]: the part to
// cover, radius(x, y, z): how far apart the picks are there (same unit as pos).
// → { faces: Uint16Array (triangles), lines: Uint16Array (pairs) }
export function coarseNet(pos, index, [start, count], radius) {
  const n = pos.length / 3, end = start + count;
  // Copies of one point (a seam) count as one, or the net would tear there.
  const weld = new Int32Array(n).fill(-1), at = new Map(), used = [];
  for (let i = start; i < end; i++) {
    const v = index[i];
    if (weld[v] >= 0) continue;
    const key = pos[v * 3] + ',' + pos[v * 3 + 1] + ',' + pos[v * 3 + 2];
    if (!at.has(key)) { at.set(key, v); used.push(v); }
    weld[v] = at.get(key);
  }
  const near = new Map(used.map((v) => [v, new Set()]));
  for (let i = start; i < end; i += 3) {
    const t = [weld[index[i]], weld[index[i + 1]], weld[index[i + 2]]];
    for (let k = 0; k < 3; k++) if (t[k] !== t[(k + 1) % 3]) { near.get(t[k]).add(t[(k + 1) % 3]); near.get(t[(k + 1) % 3]).add(t[k]); }
  }
  const dist = new Float32Array(n).fill(Infinity), owner = new Int32Array(n).fill(-1);
  const gap = (a, b) => Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2]);
  // Each pick claims what is nearer to it than to the picks before it.
  function claim(seed) {
    dist[seed] = 0; owner[seed] = seed;
    const queue = [seed];
    for (let q = 0; q < queue.length; q++) {
      const v = queue[q];
      if (owner[v] !== seed) continue;
      for (const w of near.get(v)) {
        const d = dist[v] + gap(v, w);
        if (d < dist[w] - 1e-7) { dist[w] = d; owner[w] = seed; queue.push(w); }
      }
    }
  }
  for (const v of used) if (dist[v] > radius(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2])) claim(v);

  const faces = [], lines = [], seen = new Set();
  for (let i = start; i < end; i += 3) {
    const a = owner[weld[index[i]]], b = owner[weld[index[i + 1]]], c = owner[weld[index[i + 2]]];
    if (a !== b && b !== c && a !== c) faces.push(a, b, c);
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      const key = p < q ? p * n + q : q * n + p;
      if (p !== q && !seen.has(key)) { seen.add(key); lines.push(p, q); }
    }
  }
  return { faces: Uint16Array.from(faces), lines: Uint16Array.from(lines) };
}
