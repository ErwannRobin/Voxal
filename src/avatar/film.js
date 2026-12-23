// The animated-film face: the GNM head with the proportions of one. Large eyes in
// larger sockets, a small nose, a narrow jaw on a thin neck. It is the same mesh,
// so every expression the tracker knows still works; round the eyes they are as
// much larger as the eyes are. What moves is smoothed over the skin, so that the
// changes run into each other and leave no edge.
import { mix, smooth } from './shape.js';

// Changes the rest positions and the joints in place. much: 0-1, how far (a real
// person's head goes only part of the way, or nobody would know them).
// → { gain: what each vertex's expressions are multiplied by, eyes: how much larger }
export function film(m, base, joints, r, { SKIN, LASH, BROW }, much = 1) {
  const a = m.a, n = m.vertices, gain = new Float32Array(n).fill(1), size = 1 + (mix(1.36, 1.70, r.eyeSize) - 1) * much, eyes = joints.slice(2, 4).map((j) => j.slice());
  const from = base.slice(), apart = 0.0115 * (size - 1), deep = 0.0150 * (size - 1);
  for (let i = 0; i < n; i++) {
    const p = i * 3;
    let x = base[p], y = base[p + 1], z = base[p + 2];
    const k = a.eye[i], E = eyes[k ? k - 1 : x > 0 ? 0 : 1], dx = x - E[0], dy = y - E[1], dz = z - E[2], far = Math.hypot(dx * (Math.abs(x) > Math.abs(E[0]) ? 1.15 : 1), dy * (dy > 0 ? 1.0 : 1.5), dz * 0.5);
    // The eye, its lids and its socket grow about the eye's own middle. Between
    // the two, on the bridge of the nose, one eye's pull hands over to the other's.
    const near = k ? 1 : (1 - smooth(0.013, 0.070, far)) * smooth(0.0, 0.05, z), s = 1 + (size - 1) * near;
    const wide = mix(0.0135, 0.045, smooth(0.024, 0.050, Math.hypot(dx, dy))), share = k ? (k === 1 ? 1 : 0) : smooth(-wide, wide, x), mx = x - share * eyes[0][0] - (1 - share) * eyes[1][0];
    x += mx * (s - 1) + (2 * share - 1) * apart * near; y += dy * (s - 1); z += dz * (s - 1) * (k ? 1 : 0.85) - deep * near;
    gain[i] = s;
    if (!k) {
      const front = smooth(-0.03, 0.05, z), whole = [x, y, z], face = smooth(0.165, 0.195, y);
      // Nose: a smaller one, its tip up.
      const q = Math.exp(-((base[p] / 0.026) ** 2) - ((base[p + 1] - 0.268) / 0.026) ** 2) * smooth(0.070, 0.105, z);
      x *= 1 - 0.14 * q; z -= 0.30 * q * Math.max(0, z - 0.100); y += (0.266 - y) * 0.20 * q + 0.0035 * q;
      // A short face: what is under the nose comes up to it.
      y += (0.007 + 0.008 * (0.5 - r.chin)) * smooth(0.250, 0.195, y) * front * face;
      // Jaw and cheeks.
      const low = smooth(0.258, 0.205, y) * face;
      x *= 1 - mix(0.20, 0.03, r.jaw) * low * front;
      const cheek = Math.exp(-(((Math.abs(x) - 0.044) / 0.026) ** 2) - ((y - 0.248) / 0.022) ** 2) * front;
      z += 0.0055 * cheek * (0.5 + r.cheeks); x += Math.sign(x) * 0.0035 * cheek * (0.5 + r.cheeks);
      // Neck.
      const neck = smooth(0.205, 0.175, y) * smooth(0.120, 0.160, y);
      x *= 1 - 0.22 * neck; z = mix(z, z * 0.82 - 0.002, neck);
      // A larger skull, a higher forehead.
      const top = smooth(0.318, 0.385, y);
      x *= 1 + 0.045 * top; y += 0.010 * top;
      if (much < 1) { x = mix(whole[0], x, much); y = mix(whole[1], y, much); z = mix(whole[2], z, much); }
    }
    if (a.cls[i] === LASH) { z += 0.0018; y += 0.0010; }
    base[p] = x; base[p + 1] = y; base[p + 2] = z;
  }
  ease(m, from, base, eyes, { SKIN, BROW, LASH });
  joints.slice(2, 4).forEach((j, k) => { j[0] += (k ? -1 : 1) * apart; j[2] -= deep; });
  thin(m, base, BROW, 0.80 / size);
  return { gain, eyes: size };
}

// Which vertices of the skin touch which: once per file.
function neighbours(m) {
  if (m.near) return m.near;
  const [s, k] = m.groups.skin, ix = m.a.index, sets = new Map(), put = (a, b) => { if (!sets.has(a)) sets.set(a, new Set()); sets.get(a).add(b); };
  for (let i = s; i < s + k; i += 3) for (let j = 0; j < 3; j++) { const a = ix[i + j], b = ix[i + (j + 1) % 3]; put(a, b); put(b, a); }
  const ids = Uint16Array.from(sets.keys()), start = new Uint32Array(ids.length + 1), list = [];
  ids.forEach((id, j) => { start[j] = list.length; list.push(...sets.get(id)); });
  start[ids.length] = list.length;
  return (m.near = { ids, start, list: Uint16Array.from(list) });
}

// The lids stay on their eyeballs; the rest of the skin follows its neighbours.
// Brows go with the skin they lie on.
function ease(m, from, to, eyes, { SKIN, BROW, LASH }) {
  const { ids, start, list } = neighbours(m), n = m.vertices, D = new Float32Array(n * 3), cls = m.a.cls;
  for (let i = 0; i < D.length; i++) D[i] = to[i] - from[i];
  const free = ids.filter((i) => cls[i] === SKIN && eyes.every((E) => Math.hypot(from[i * 3] - E[0], from[i * 3 + 1] - E[1], from[i * 3 + 2] - E[2]) > 0.0172));
  const at = new Map(); ids.forEach((id, j) => at.set(id, j));
  const slot = Uint32Array.from(free, (i) => at.get(i));
  for (let t = 0; t < 40; t++) for (let j = 0; j < free.length; j++) {
    const i = free[j] * 3, a = start[slot[j]], b = start[slot[j] + 1];
    let x = 0, y = 0, z = 0;
    for (let q = a; q < b; q++) { const w = list[q] * 3; x += D[w]; y += D[w + 1]; z += D[w + 2]; }
    const k = 1 / (b - a);
    D[i] = x * k; D[i + 1] = y * k; D[i + 2] = z * k;
  }
  for (const i of free) for (let x = 0; x < 3; x++) to[i * 3 + x] = from[i * 3 + x] + D[i * 3 + x];
  const under = ids.filter((i) => cls[i] === SKIN && from[i * 3 + 2] > 0.05 && Math.abs(from[i * 3 + 1] - 0.325) < 0.022);
  for (let i = 0; i < n; i++) if (cls[i] === BROW) {
    let X = 0, Y = 0, Z = 0, W = 0;
    for (const j of under) { const d = (from[i * 3] - from[j * 3]) ** 2 + (from[i * 3 + 1] - from[j * 3 + 1]) ** 2, w = 1 / (d * d + 1e-14); X += D[j * 3] * w; Y += D[j * 3 + 1] * w; Z += D[j * 3 + 2] * w; W += w; }
    to[i * 3] = from[i * 3] + X / W; to[i * 3 + 1] = from[i * 3 + 1] + Y / W; to[i * 3 + 2] = from[i * 3 + 2] + Z / W;
  }
}

// Brows as thick as before, and friendlier: their inner ends up.
function thin(m, base, BROW, k) {
  const mean = new Map(), key = (x) => Math.round(x * 350);
  for (let i = 0; i < m.vertices; i++) if (m.a.cls[i] === BROW) { const q = key(base[3 * i]), c = mean.get(q) || [0, 0]; c[0] += base[3 * i + 1]; c[1]++; mean.set(q, c); }
  for (let i = 0; i < m.vertices; i++) if (m.a.cls[i] === BROW) { const c = mean.get(key(base[3 * i])), y = c[0] / c[1]; base[3 * i + 1] = y + (base[3 * i + 1] - y) * k + 0.0055 * smooth(0.055, 0.012, Math.abs(base[3 * i])); base[3 * i + 2] += 0.0006; }
}
