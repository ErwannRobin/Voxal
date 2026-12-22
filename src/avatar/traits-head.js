// Dresses the plain 3D head (gnm-head.js) with someone's traits (traits.js): the
// face's proportions, hair and beard grown out of the head's own skin, glasses.
// Everything is worked out once, when the head is made; expressions then move it
// like any other head.
import * as THREE from '../assets/three/three.min.js';
import { MIDDLE, SIDES, EYE, EYE_Y, RAYS, COLUMNS, NO_HAIR } from './traits.js';

const smooth = (a, b, x) => { const k = Math.min(1, Math.max(0, (x - a) / (b - a))); return k * k * (3 - 2 * k); };
const mix = (a, b, k) => a + (b - a) * k;
// y at x on a line through the points (xs[i], ys[i]).
function on(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return mix(ys[i - 1], ys[i], (x - xs[i - 1]) / (xs[i] - xs[i - 1]));
  return ys[ys.length - 1];
}

// Where hair ends going round the head, by angle from the front: short hair (over
// the ears, down to the nape), long hair.
const AROUND = [38, 54, 66, 75, 84, 93, 112, 124, 140, 180];
const SHORT = [0.353, 0.340, 0.318, 0.289, 0.289, 0.309, 0.309, 0.262, 0.232, 0.222];
const LONG = [0.343, 0.325, 0.295, 0.272, 0.264, 0.256, 0.241, 0.234, 0.222, 0.200];

// How the face's proportions move the head: smooth over the picture plane, right
// at the landmarks, nothing at the crown and the neck. → (x, y) => [dx, dy]
function faceField(face) {
  const at = [], move = [], KEEP = 0.85;
  // Landmarks are read to a millimetre or two: what is left is not all the face's.
  const put = (x, y, dx, dy, most) => { const lim = (v) => Math.max(-most, Math.min(most, v * EYE * KEEP)); at.push([x, y]); move.push([lim(dx), lim(dy)]); };
  MIDDLE.forEach(([id, x, y], i) => put(x, y, 0, face[i], id === 10 ? 0.008 : 0.014));
  SIDES.forEach(([id, , x, y], i) => {
    const [dx, dy] = [face[MIDDLE.length + 2 * i], face[MIDDLE.length + 2 * i + 1]];
    // The lids stay on an eyeball that does not change its size.
    const most = [159, 145].includes(id) ? 0.0016 : [33, 133].includes(id) ? 0.003 : 0.012;
    put(x, y, dx, dy, most); put(-x, y, -dx, dy, most);
  });
  for (const [x, y] of [[0, 0.41], [0.05, 0.39], [-0.05, 0.39], [0.06, 0.15], [-0.06, 0.15], [0, 0.15], [0.12, 0.13], [-0.12, 0.13]]) { at.push([x, y]); move.push([0, 0]); }
  const n = at.length, S = 0.03, near = (a, x, y) => Math.exp(-((a[0] - x) ** 2 + (a[1] - y) ** 2) / (2 * S * S));
  // Weights by elimination; the small term on the diagonal keeps it calm.
  const A = at.map((p, i) => [...at.map((o, j) => near(o, p[0], p[1]) + (i === j ? 0.08 : 0)), ...move[i]]);
  for (let i = 0; i < n; i++) {
    let best = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(A[j][i]) > Math.abs(A[best][i])) best = j;
    [A[i], A[best]] = [A[best], A[i]];
    for (let j = 0; j < n; j++) if (j !== i) { const k = A[j][i] / A[i][i]; if (k) for (let c = i; c < n + 2; c++) A[j][c] -= k * A[i][c]; }
  }
  const w = A.map((r, i) => [r[n] / r[i], r[n + 1] / r[i]]);
  return (x, y) => { let dx = 0, dy = 0; for (let i = 0; i < n; i++) { const k = near(at[i], x, y); dx += w[i][0] * k; dy += w[i][1] * k; } return [dx, dy]; };
}

// Lumps of curls: 0 in the gaps, 1 on top.
const lumps = (x, y, z) => 0.5 + 0.5 * (Math.sin(x * 430 + 2 * Math.sin(y * 210)) * Math.sin(y * 460 + 2 * Math.sin(z * 190)) * 0.6 + Math.sin(z * 420 + 2 * Math.sin(x * 230)) * Math.sin(x * 260 + y * 240) * 0.6);

// Changes `base` (rest positions, metres; the hair patch lying ON the skin) and
// `joints` in place. ids: { SKIN, HAIR, BROW, CLOTH }: the classes of m.a.cls.
// → { long: draw the curtain of long hair, tint(i) → how much of vertex i is
//     beard (0-1), shade(i) → its hair's light and dark, glasses: geometry | null }
export function dress(m, base, joints, traits, ids) {
  const a = m.a, n = m.vertices, H = m.hair, cls = a.cls, move = faceField(traits.face);
  const eyeBy = joints.slice(2, 4).map((j) => move(j[0], j[1]));
  for (let i = 0; i < n; i++) {
    if (cls[i] >= ids.CLOTH) continue;
    const e = a.eye[i], [dx, dy] = e ? eyeBy[e - 1] : move(base[3 * i], base[3 * i + 1]);
    base[3 * i] += dx; base[3 * i + 1] += dy;
  }
  joints.slice(2, 4).forEach((j, k) => { j[0] += eyeBy[k][0]; j[1] += eyeBy[k][1]; });

  // --- Hair -----------------------------------------------------------------
  const px = (i) => base[3 * i], py = (i) => base[3 * i + 1], pz = (i) => base[3 * i + 2];
  // The bare head's outline from the front, at the measured angles.
  const bare = RAYS.map(() => 0), angle = (x, y) => { const d = Math.atan2(y - EYE_Y, x) * 180 / Math.PI; return d < -90 ? d + 360 : d; };
  for (let i = H.first; i < H.first + H.count; i++) {
    const d = angle(px(i), py(i)), r = Math.hypot(px(i), py(i) - EYE_Y);
    RAYS.forEach((ray, k) => { if (Math.abs(ray - d) < 8) bare[k] = Math.max(bare[k], r); });
  }
  const long = traits.long.some((v) => v > 0);
  const thick = RAYS.map((ray, k) => {
    const r = traits.reach[k];
    if (r < 0.7) return 0;
    // A camera near the face makes the head behind it smaller: 0.1.
    const t = (r + 0.1) * EYE - bare[k];
    // Beside the face, long hair is the curtain's.
    return Math.min(long && (ray < 40 || ray > 140) ? 0.014 : 0.075, Math.max(0.006, t));
  });
  const some = thick.filter((t) => t > 0), usual = some.length ? some.reduce((s, t) => s + t, 0) / some.length : 0;
  const curl = traits.curl[0], columns = COLUMNS.map((x) => x * EYE);
  // A missing column between two others is a slip; at the front of a bare head it is not.
  const front = traits.line.map((y) => EYE_Y + (y > NO_HAIR - 0.06 ? 1.4 : Math.max(y, 0.12)) * EYE);
  const around = long ? LONG : SHORT, noseY = EYE_Y + traits.face[2] * EYE * 0.85 - 0.045, mouth = [0.2315, traits.face[MIDDLE.length + 2 * (SIDES.length - 1) + 1]];
  const mouthY = mouth[0] + mouth[1] * EYE * 0.85, chinY = 0.1907 + traits.face[MIDDLE.length - 1] * EYE * 0.85, B = traits.beard.map((v) => smooth(0.2, 0.75, v));
  const beardAt = (x, y, z) => {
    const ax = Math.abs(x), side = Math.atan2(ax, z - 0.02) * 180 / Math.PI;
    if (side > 88 || y > noseY + 0.045) return 0;
    const lips = Math.hypot(ax / 0.031, (y - mouthY) / 0.0125), open = smooth(0.95, 1.2, lips);
    const moustache = B[0] * smooth(0.036, 0.029, ax) * smooth(noseY + 0.004, noseY - 0.003, y) * smooth(mouthY + 0.002, mouthY + 0.007, y + 0.12 * ax) * smooth(0, 0.004, noseY + 0.001 - 0.22 * ax - y);
    const chin = B[1] * smooth(0.034, 0.024, ax) * smooth(mouthY - 0.008, mouthY - 0.014, y);
    // Along the jaw, up to the ear: its upper edge climbs outward.
    const edge = mix(mouthY - 0.004, noseY + 0.012, smooth(0.03, 0.068, ax));
    const jaw = B[2] * smooth(0.02, 0.032, ax) * smooth(edge + 0.006, edge - 0.004, y);
    const cheek = B[3] * smooth(58, 70, side) * smooth(noseY + 0.05, noseY + 0.03, y);
    return Math.max(moustache, chin, jaw, cheek) * open * smooth(-0.01, 0, y - chinY - on([0, 0.03, 0.042, 0.06, 0.073], [0, 0.004, 0.0125, 0.027, 0.057], ax));
  };
  const beard = new Float32Array(n), shade = new Float32Array(n).fill(1);
  for (let j = 0; j < H.count; j++) {
    const i = H.first + j, x = px(i), y = py(i), z = pz(i), nx = a.hairNormal[3 * j] / 127, ny = a.hairNormal[3 * j + 1] / 127, nz = a.hairNormal[3 * j + 2] / 127;
    const side = Math.atan2(Math.abs(x), z - 0.02) * 180 / Math.PI, d = angle(x, y);
    // How thick: as seen from the front at its outline, the average behind.
    const flat = 1 - Math.hypot(nx, ny), t = mix(on(RAYS, thick, d), usual, z < 0 ? flat : 0) * (z > 0.04 ? 1 - 0.35 * flat : 1);
    // Where it ends. An uneven edge: a ruler-straight one reads as a helmet.
    const edge = mix(on(columns, front, x), on(AROUND, around, side) , smooth(40, 60, side)) + 0.0015 * Math.sin(x * 95 + 0.8) + 0.0006 * Math.sin(x * 330 + 1);
    const up = y - edge, bump = lumps(x, y, z);
    let lift = -0.002, dark = 1;
    if (t > 0.001 && up > 0) {
      lift = t * (1 - Math.exp(-up * 0.75 / t));
      const strands = Math.sin(x * 420 + 7 * Math.sin(z * 22 + x * 26)) * 0.65 + Math.sin(x * 760 + z * 50 + 3 * Math.sin(y * 45)) * 0.35;
      const full = smooth(0.003, 0.012, lift);
      lift += full * (curl * Math.min(0.008, t * 0.4) * (bump - 0.4) * 2 + (1 - curl) * 0.001 * strands);
      dark = 1 + full * (curl * 0.55 * (bump - 0.6) + (1 - curl) * 0.16 * strands);
    } else {
      if (up <= 0) lift = Math.max(up * 0.6, -0.002);
    }
    shade[i] = dark;
    base[3 * i] += nx * lift; base[3 * i + 1] += ny * lift; base[3 * i + 2] += nz * lift;
  }
  // Under the beard, and where it is thin, the skin itself is darker. The beard is
  // a second skin over it, which gnm-head.js moves with the first.
  const deep = new Float32Array(n);
  for (let i = 0; i < n; i++) if (cls[i] === ids.SKIN && base[3 * i + 2] > 0.01) {
    const b = beardAt(px(i), py(i), pz(i)) * (1 - a.aux[i] / 255);
    beard[i] = b * 0.8;
    deep[i] = (b - 0.4) * 0.008 * (0.8 + 0.4 * lumps(px(i), py(i), pz(i)));
  }

  // Long hair hangs from the crown to where it was seen to end, as wide as it was.
  if (long) for (let i = 0; i < n; i++) if (cls[i] === ids.HAIR && (i < H.first || i >= H.first + H.count)) {
    const x = px(i), y = py(i), k = x < 0 ? 0 : 1, len = traits.long[k] || Math.max(...traits.long) * 0.6;
    const end = Math.max(0.085, EYE_Y - len * EYE), q = (0.352 - y) / (0.352 - 0.128);
    const out = 1 + Math.max(-0.12, Math.min(0.8, traits.wide[k] * EYE / 0.098 - 1)) * smooth(0.05, 0.6, q);
    const wave = curl * 0.006 * (lumps(x, y * 1.4, pz(i)) - 0.5);
    base[3 * i] = x * out + Math.sign(x) * wave;
    base[3 * i + 1] = 0.352 + (end - 0.352) * q + Math.max(0, usual - 0.012) * (1 - q);
    base[3 * i + 2] = pz(i) * (1 + 0.1 * (out - 1));
    shade[i] = 1 + 0.12 * Math.sin(Math.atan2(x, pz(i)) * 34 + 3 * Math.sin(q * 5));
  }

  // Brows: thicker or thinner about their own middle, column by column.
  const size = 0.55 + 0.45 * traits.browSize[0], mean = new Map(), key = (x) => Math.round(x * 400);
  for (let i = 0; i < n; i++) if (cls[i] === ids.BROW) { const c = mean.get(key(px(i))) || [0, 0]; c[0] += py(i); c[1]++; mean.set(key(px(i)), c); }
  for (let i = 0; i < n; i++) if (cls[i] === ids.BROW) { const c = mean.get(key(px(i))), y = c[0] / c[1]; base[3 * i + 1] = y + (py(i) - y) * size; }

  return { long, beard, shade, fur: furOver(m, deep), lids: traits.lids, glasses: traits.glasses[0] > 0.5 ? glassesFor(traits, joints, noseY) : null };
}

// The triangles of skin a beard grows on: { ids: the skin's vertices, lift: how
// far out each is, index }, or null.
function furOver(m, deep) {
  const [s, k] = m.groups.skin, at = new Map(), ids = [], index = [];
  for (let i = s; i < s + k; i += 3) {
    const t = [m.a.index[i], m.a.index[i + 1], m.a.index[i + 2]];
    if (!t.some((j) => deep[j] > 0)) continue;
    for (const j of t) { if (!at.has(j)) { at.set(j, ids.length); ids.push(j); } index.push(at.get(j)); }
  }
  // Under the skin where there is none, so that its edge is a smooth one.
  return ids.length ? { ids, index, lift: ids.map((j) => deep[j] || -0.0015) } : null;
}

// Two rims, a bridge and the arms, as one geometry in the head's own space.
function glassesFor(traits, joints, noseY) {
  const parts = [], thick = 0.0008 + 0.0011 * traits.rim[0], z = 0.1285, cy = joints[2][1] - 0.002, down = Math.max(0.013, Math.min(0.03, traits.lens[0] * EYE)), up = Math.min(0.018, down * 0.85);
  const tube = (points, r, closed) => parts.push(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p)), closed, 'centripetal'), closed ? 40 : 12, r, 6, closed));
  const half = Math.max(0.02, Math.min(0.0265, Math.abs(joints[2][0]) - 0.0075)), wrap = (x) => z - 9 * Math.max(0, Math.abs(x) - 0.02) ** 2;
  for (const j of joints.slice(2, 4)) {
    const s = Math.sign(j[0]), cx = j[0] + s * 0.001, rim = [];
    // Between a circle and a rounded box.
    for (let k = 0; k < 16; k++) { const t = k / 16 * 2 * Math.PI, c = Math.cos(t), v = Math.sin(t), f = (x) => Math.sign(x) * Math.abs(x) ** 0.78; const x = cx + f(c) * half; rim.push([x, cy + f(v) * (v > 0 ? up : down), wrap(x)]); }
    tube(rim, thick, true);
    const out = cx + s * half;
    tube([[out, cy + up * 0.55, wrap(out)], [s * 0.074, cy + up * 0.5, 0.085], [s * 0.083, cy + 0.006, 0.03], [s * 0.084, cy, -0.005]], thick, false);
  }
  const inner = Math.abs(joints[2][0]) + 0.001 - half;
  tube([[-inner, cy + 0.003, z], [0, Math.max(noseY + 0.045, cy + 0.006), z + 0.004], [inner, cy + 0.003, z]], thick, false);
  const total = parts.reduce((s, p) => s + p.index.count, 0), pos = [], nor = [], index = new Uint32Array(total);
  let at = 0, first = 0;
  for (const p of parts) {
    pos.push(...p.attributes.position.array); nor.push(...p.attributes.normal.array);
    for (const v of p.index.array) index[at++] = v + first;
    first += p.attributes.position.count;
    p.dispose();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(pos), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(nor), 3));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  return geo;
}
