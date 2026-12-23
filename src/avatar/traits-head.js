// Shapes the plain 3D head (gnm-head.js) after someone's traits (traits.js, or
// those a recipe stands for: likeness.js): the face's proportions, a beard grown
// out of the head's own skin, brows. Hair, glasses and clothes are gnm-wear.js's.
// Everything is worked out once, when the head is made; expressions then move it
// like any other head.
import { MIDDLE, SIDES, EYE, EYE_Y } from './traits.js';

const smooth = (a, b, x) => { const k = Math.min(1, Math.max(0, (x - a) / (b - a))); return k * k * (3 - 2 * k); };
const mix = (a, b, k) => a + (b - a) * k;
// y at x on a line through the points (xs[i], ys[i]).
function on(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return mix(ys[i - 1], ys[i], (x - xs[i - 1]) / (xs[i] - xs[i - 1]));
  return ys[ys.length - 1];
}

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

// Changes `base` (rest positions, metres) and `joints` in place.
// ids: { SKIN, HAIR, BROW, CLOTH }: the classes of m.a.cls.
// → { beard: how much of each vertex of skin is under a beard (0-1), fur: the
//     beard itself | null, lids }
export function dress(m, base, joints, traits, ids) {
  const a = m.a, n = m.vertices, cls = a.cls, move = faceField(traits.face);
  const eyeBy = joints.slice(2, 4).map((j) => move(j[0], j[1]));
  for (let i = 0; i < n; i++) {
    if (cls[i] >= ids.CLOTH) continue;
    const e = a.eye[i], [dx, dy] = e ? eyeBy[e - 1] : move(base[3 * i], base[3 * i + 1]);
    base[3 * i] += dx; base[3 * i + 1] += dy;
  }
  joints.slice(2, 4).forEach((j, k) => { j[0] += eyeBy[k][0]; j[1] += eyeBy[k][1]; });

  const px = (i) => base[3 * i], py = (i) => base[3 * i + 1], pz = (i) => base[3 * i + 2];
  const noseY = EYE_Y + traits.face[2] * EYE * 0.85 - 0.045, mouth = [0.2315, traits.face[MIDDLE.length + 2 * (SIDES.length - 1) + 1]];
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
  const beard = new Float32Array(n);
  // Under the beard, and where it is thin, the skin itself is darker. The beard is
  // a second skin over it, which gnm-head.js moves with the first.
  const deep = new Float32Array(n);
  for (let i = 0; i < n; i++) if (cls[i] === ids.SKIN && base[3 * i + 2] > 0.01) {
    const b = beardAt(px(i), py(i), pz(i)) * (1 - a.aux[i] / 255);
    beard[i] = b * 0.8;
    deep[i] = (b - 0.4) * 0.008 * (0.8 + 0.4 * lumps(px(i), py(i), pz(i)));
  }

  // Brows: thicker or thinner about their own middle, column by column.
  const size = 0.55 + 0.45 * traits.browSize[0], mean = new Map(), key = (x) => Math.round(x * 400);
  for (let i = 0; i < n; i++) if (cls[i] === ids.BROW) { const c = mean.get(key(px(i))) || [0, 0]; c[0] += py(i); c[1]++; mean.set(key(px(i)), c); }
  for (let i = 0; i < n; i++) if (cls[i] === ids.BROW) { const c = mean.get(key(px(i))), y = c[0] / c[1]; base[3 * i + 1] = y + (py(i) - y) * size; }

  return { beard, fur: furOver(m, deep), lids: traits.lids };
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
