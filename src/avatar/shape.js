// The solid shapes of the drawn avatars (toon-head.js): a head, a bust and the
// skull that hair grows on, each as a distance field, so that they can be
// changed with a few numbers and always stay smooth. Same space as the GNM head
// (gnm-head.js): metres, +x the subject's left, +y up, +z out of the face.

export const clamp = (x, a = 0, b = 1) => x < a ? a : x > b ? b : x;
export const mix = (a, b, k) => a + (b - a) * k;
export const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a)); return k * k * (3 - 2 * k); };

// The smaller of two distances, rounded where they meet over a width k.
export const join = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k / 4; };
export const cut = (a, b, k) => -join(-a, b, k);

export function ellipsoid(x, y, z, rx, ry, rz) {
  const k0 = Math.hypot(x / rx, y / ry, z / rz), k1 = Math.hypot(x / (rx * rx), y / (ry * ry), z / (rz * rz));
  return k1 < 1e-9 ? -Math.min(rx, ry, rz) : k0 * (k0 - 1) / k1;
}
export function capsule(x, y, z, a, b, ra, rb = ra) {
  const bx = b[0] - a[0], by = b[1] - a[1], bz = b[2] - a[2], px = x - a[0], py = y - a[1], pz = z - a[2];
  const h = clamp((px * bx + py * by + pz * bz) / (bx * bx + by * by + bz * bz));
  return Math.hypot(px - bx * h, py - by * h, pz - bz * h) - mix(ra, rb, h);
}

export function gradient(f, x, y, z, e = 0.0006) {
  const a = f(x + e, y, z) - f(x - e, y, z), b = f(x, y + e, z) - f(x, y - e, z), c = f(x, y, z + e) - f(x, y, z - e), l = Math.hypot(a, b, c) || 1;
  return [a / l, b / l, c / l];
}

// The first point of the field's surface coming from outside along a ray that
// leaves `o` in the direction d. Fields here are a little steeper than 1 in
// places: short steps.
export function outside(f, o, d, far) {
  let r = far;
  for (let i = 0; i < 40; i++) {
    const v = f(o[0] + d[0] * r, o[1] + d[1] * r, o[2] + d[2] * r);
    if (v < 0.00005) break;
    r -= v * 0.8;
    if (r < 0.002) return 0.002;
  }
  return r;
}

export const EYES_Y = 0.279;            // the drawn heads' eye line
export const HEAD_MID = [0, 0.284, 0];  // every point of a head is seen from here

// o: all 0-1 with 0.5 the usual: { face: width, jaw: pointed to square, chin:
// length, cheeks, nose: size, adult: a child's round head to a grown-up's }
// → { head(x, y, z): the head's own field, skull(x, y, z): the same without
//     the face's details, chin: [y, z] of its tip }
export function headField(o) {
  const w = mix(0.90, 1.10, o.face), adult = o.adult;
  const chinY = 0.2065 - mix(-0.007, 0.007, o.chin) - 0.012 * adult;
  const chinR = mix(0.0095, 0.0185, o.jaw), jawX = mix(0.012, 0.034, o.jaw) * w, jawY = mix(0.238, 0.229, o.jaw) - 0.008 * adult, jawR = mix(0.020, 0.023, o.jaw);
  const puff = mix(0.0, 0.0065, o.cheeks), noseL = mix(0.0035, 0.0135, o.nose) + 0.0075 * adult, noseY = 0.2545 - 0.004 * adult;
  const skull = (x, y, z) => ellipsoid(x, y - 0.3165, z + 0.0125, 0.0835 * mix(0.97, 1.03, o.face), 0.0885, 0.0985);
  const head = (x, y, z) => {
    const ax = Math.abs(x);
    let d = skull(ax, y, z);
    // The face: full at the cheekbones, narrowing to the jaw.
    d = join(d, ellipsoid(ax, y - 0.271, z - 0.021, (0.0655 + puff * 0.6) * w, 0.050, 0.0650), 0.020);
    d = join(d, ellipsoid(ax - 0.022 * w, y - 0.254, z - 0.037, 0.0295 * w + puff, 0.029 + puff * 0.5, 0.041 + puff * 0.4), 0.020);
    d = join(d, ellipsoid(ax - jawX, y - jawY, z - 0.024, jawR, 0.0185, 0.034), 0.020);
    if (o.jaw > 0.35) d = join(d, capsule(ax, y, z, [0.046 * w, 0.262, 0.030], [jawX + 0.012, jawY + 0.004, 0.030], 0.019 * smooth(0.35, 0.8, o.jaw)), 0.020);
    d = join(d, ellipsoid(ax, y - chinY - chinR, z - 0.0590, chinR * 1.15, chinR, chinR * 1.1), mix(0.036, 0.028, o.jaw));
    // Eye sockets, barely: the light needs something to turn on.
    const ex = ax - 0.034, ey = y - EYES_Y - 0.002, ez = z - 0.1;
    d = cut(d, ellipsoid(ex, ey, ez, 0.024, 0.017, mix(0.011, 0.0165, adult)), 0.022);
    // Brow ridge, lips and nose of a grown-up.
    if (adult > 0.02) {
      d = join(d, capsule(ax, y, z, [0.008, 0.297, 0.0855], [0.040, 0.301, 0.069], 0.006 * adult), 0.016);
      d = join(d, ellipsoid(ax, y - 0.2285, z - 0.081, 0.017, 0.008, 0.0052 * adult + 0.001), 0.013);
      d = join(d, capsule(ax, y, z, [0, 0.289, 0.081], [0, noseY + 0.004, 0.0835 + noseL * 0.75], 0.0052 * adult), 0.010);
    }
    d = join(d, ellipsoid(ax, y - noseY, z - 0.083, mix(0.0058, 0.0095, adult), mix(0.0062, 0.0075, adult), noseL + 0.0045), mix(0.012, 0.009, adult));
    return d;
  };
  return { head, skull, chin: [chinY, 0.0575], noseTip: [noseY, 0.0835 + noseL + 0.0035] };
}

// o: { shoulders: width, neck: width: 0-1, up: how much higher the shoulders are, metres }
export function bodyField(o) {
  const up = o.up || 0, s = mix(0.128, 0.168, o.shoulders), n = mix(0.0225, 0.043, o.neck);
  return (x, y, z) => {
    const ax = Math.abs(x);
    let d = capsule(ax, y, z, [0, 0.25, 0.002], [0, 0.10, -0.014], n * 0.97, n * 1.1);
    d = join(d, capsule(ax, y, z, [0, 0.118 + up, -0.024], [s * 0.88, 0.082 + up, -0.018], 0.030, 0.037), 0.040);
    d = join(d, capsule(ax, y, z, [s, 0.069 + up, -0.014], [s + 0.028, -0.20, 0.0], 0.042, 0.040), 0.026);
    d = join(d, ellipsoid(ax, y + 0.055 - up, z + 0.004, s * 0.93, 0.158, 0.082), 0.050);
    return d;
  };
}
