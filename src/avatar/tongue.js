// Is the tongue out, how far, and to which side: the avatar camera's own small
// network (docs/avatar-camera.md, Tongue). It looks at 64 x 64 pixels around the
// mouth, on the processor, in the same task as the face: no worker, no WebGL, no
// runtime to download. The weights are src/assets/avatar/tongue.bin, trained by
// scripts/tongue-train/.
//
// Everything is measured in the MOUTH FRAME: origin between the corners of the
// mouth, x along the line of the eyes (to the picture's right), y down the face,
// and a unit S that is the size of the face. scripts/tongue-train/ builds the
// same frame; the two must not drift apart.

export const SIZE = 64;      // px, the network's picture
export const SPAN = 1.15;    // its side, in S
export const DOWN = 0.18;    // its centre, in S below the corners: a tongue hangs

// lm: MediaPipe's landmarks (0-1), of a picture of w x h px.
// → { x, y: the crop's centre, side, px; ax: the eyes' direction; s: S, px } or null
export function mouthFrame(lm, w, h) {
  const p = (i) => [lm[i].x * w, lm[i].y * h];
  const e0 = p(33), e1 = p(263), l = p(78), r = p(308), up = p(13);
  const dx = e1[0] - e0[0], dy = e1[1] - e0[1], eyes = Math.hypot(dx, dy);
  if (!(eyes > 1)) return null;
  const ax = [dx / eyes, dy / eyes];
  // A head seen from the side has its eyes close together, not a small mouth:
  // the way from the eyes down to the lips then says how big it is.
  const fall = (up[1] - (e0[1] + e1[1]) / 2) * ax[0] - (up[0] - (e0[0] + e1[0]) / 2) * ax[1];
  const s = Math.max(eyes, 1.15 * Math.abs(fall));
  return { x: (l[0] + r[0]) / 2 - ax[1] * DOWN * s, y: (l[1] + r[1]) / 2 + ax[0] * DOWN * s, ax, s, side: SPAN * s };
}

// The crop's pixels → the network's input: three planes, without their mean and
// spread, so that neither the skin's nor the room's brightness counts for much.
export function normalize(rgba, out) {
  const n = SIZE * SIZE;
  let sq = 0;
  for (let c = 0; c < 3; c++) {
    let m = 0;
    for (let i = 0; i < n; i++) m += rgba[i * 4 + c];
    m /= n;
    for (let i = 0; i < n; i++) { const v = rgba[i * 4 + c] - m; out[c * n + i] = v; sq += v * v; }
  }
  const k = 1 / (Math.sqrt(sq / (3 * n)) + 6);
  for (let i = 0; i < 3 * n; i++) out[i] *= k;
  return out;
}

// --- The network -----------------------------------------------------------------
//
// tongue.bin: a little-endian uint32, the length of a JSON header padded to a
// multiple of 4, that header, then int16 weights. Header: { layers: [...],
// scales: [...] }; a layer is ['conv' | 'dw' | 'pw' | 'fc', in, out, stride, keep]
// and owns two tensors, weights and biases, each with its scale. Batch norm is
// folded in. 'keep' on a 'pw': add what entered the 'dw' before it.

export function parseNet(buffer) {
  const len = new DataView(buffer).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, len)));
  const raw = new Int16Array(buffer, 4 + len);
  let at = 0, t = 0;
  const take = (n) => {
    const w = new Float32Array(n), k = head.scales[t++];
    for (let i = 0; i < n; i++) w[i] = raw[at + i] * k;
    at += n;
    return w;
  };
  const layers = head.layers.map(([kind, i, o, stride, keep]) => ({
    kind, i, o, stride, keep: !!keep,
    w: take(kind === 'dw' ? o * 9 : kind === 'conv' ? i * o * 9 : i * o), b: take(o)
  }));
  if (at !== raw.length) throw new Error('tongue.bin: ' + raw.length + ' weights, ' + at + ' expected');
  // Every layer writes into memory of its own, made once.
  let n = SIZE;
  for (const l of layers) {
    if (l.kind === 'fc') { l.y = new Float32Array(l.o); continue; }
    l.n = n;
    n = l.kind === 'pw' ? n : Math.ceil(n / l.stride);
    l.m = n;
    l.y = new Float32Array(l.o * n * n);
    if (l.kind !== 'pw') l.pad = new Float32Array((l.n + 2) * (l.n + 2));
  }
  return { layers, input: new Float32Array(3 * SIZE * SIZE) };
}

// One plane with a border of zeros, so that the filter needs no edge cases.
function bordered(l, x, at) {
  const n = l.n, p = l.pad;
  for (let y = 0; y < n; y++) p.set(x.subarray(at + y * n, at + y * n + n), (y + 1) * (n + 2) + 1);
  return p;
}
function filter(l, p, w, wAt, y, at) {
  const n = l.n + 2, m = l.m, s = l.stride;
  const a = w[wAt], b = w[wAt + 1], c = w[wAt + 2], d = w[wAt + 3], e = w[wAt + 4], f = w[wAt + 5], g = w[wAt + 6], h = w[wAt + 7], k = w[wAt + 8];
  for (let j = 0; j < m; j++) {
    let q = j * s * n;
    for (let i = 0; i < m; i++, q += s) {
      y[at + j * m + i] += a * p[q] + b * p[q + 1] + c * p[q + 2] +
        d * p[q + n] + e * p[q + n + 1] + f * p[q + n + 2] +
        g * p[q + 2 * n] + h * p[q + 2 * n + 1] + k * p[q + 2 * n + 2];
    }
  }
}

const LAYER = {
  conv(l, x) {
    const mm = l.m * l.m;
    for (let o = 0; o < l.o; o++) l.y.fill(l.b[o], o * mm, (o + 1) * mm);
    for (let i = 0; i < l.i; i++) {
      const p = bordered(l, x, i * l.n * l.n);
      for (let o = 0; o < l.o; o++) filter(l, p, l.w, (o * l.i + i) * 9, l.y, o * mm);
    }
  },
  dw(l, x) {
    const mm = l.m * l.m;
    for (let o = 0; o < l.o; o++) {
      l.y.fill(l.b[o], o * mm, (o + 1) * mm);
      filter(l, bordered(l, x, o * l.n * l.n), l.w, o * 9, l.y, o * mm);
    }
  },
  pw(l, x) {
    const mm = l.m * l.m, w = l.w, y = l.y;
    for (let o = 0; o < l.o; o++) {
      const at = o * mm;
      y.fill(l.b[o], at, at + mm);
      // Four planes at a time: a third of the time of one by one.
      for (let i = 0; i < l.i; i += 4) {
        const a = w[o * l.i + i], b = w[o * l.i + i + 1], c = w[o * l.i + i + 2], d = w[o * l.i + i + 3];
        const pa = i * mm, pb = pa + mm, pc = pb + mm, pd = pc + mm;
        for (let k = 0; k < mm; k++) y[at + k] += a * x[pa + k] + b * x[pb + k] + c * x[pc + k] + d * x[pd + k];
      }
    }
  },
  // The mean of the upper half of every plane, then of the lower halves.
  fc(l, x) {
    const planes = l.i / 2, mm = x.length / planes, half = mm / 2;
    for (let o = 0; o < l.o; o++) {
      let v = l.b[o];
      for (let c = 0; c < planes; c++) {
        let a = 0, b = 0;
        for (let k = 0; k < half; k++) { a += x[c * mm + k]; b += x[c * mm + half + k]; }
        v += (l.w[o * l.i + c] * a + l.w[o * l.i + planes + c] * b) / half;
      }
      l.y[o] = v;
    }
  }
};

// → { p: 0-1, how surely the tongue is out; x, y: its tip in the mouth frame,
// in S, which means nothing while it is in }
export function runNet(net, rgba) {
  let x = normalize(rgba, net.input), before = null;
  for (const l of net.layers) {
    LAYER[l.kind](l, x);
    if (l.kind === 'dw') before = x;
    if (l.kind !== 'fc') {
      const y = l.y;
      if (l.keep) for (let i = 0; i < y.length; i++) y[i] = (y[i] > 0 ? y[i] : 0) + before[i];
      else for (let i = 0; i < y.length; i++) if (y[i] < 0) y[i] = 0;
    }
    x = l.y;
  }
  return { p: 1 / (1 + Math.exp(-x[0])), x: x[1], y: x[2] + DOWN };
}

// → { read(source, lm, w, h) → runNet()'s answer, or null without a usable face }
export function createReader(net) {
  // Twice the size first, then pairs of pixels averaged: a face close to the
  // camera is shrunk a lot, and not every browser does that smoothly.
  const canvas = document.createElement('canvas'), big = SIZE * 2;
  canvas.width = canvas.height = big;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  const small = new Float32Array(SIZE * SIZE * 4);
  return {
    read(source, lm, w, h) {
      const f = mouthFrame(lm, w, h);
      if (!f || f.side < 12) return null;
      const k = big / f.side, cos = f.ax[0] * k, sin = f.ax[1] * k;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.fillStyle = '#000';          // outside the picture, as in training
      g.fillRect(0, 0, big, big);
      g.setTransform(cos, -sin, sin, cos, big / 2 - cos * f.x - sin * f.y, big / 2 + sin * f.x - cos * f.y);
      g.drawImage(source, 0, 0, w, h);
      const d = g.getImageData(0, 0, big, big).data, row = big * 4;
      for (let y = 0, o = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++, o += 4) {
        const i = y * 2 * row + x * 8;
        for (let c = 0; c < 3; c++) small[o + c] = (d[i + c] + d[i + c + 4] + d[i + row + c] + d[i + row + c + 4]) / 4;
      }
      return runNet(net, small);
    },
    close() { canvas.width = canvas.height = 0; }
  };
}

export async function loadReader(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('tongue.bin: HTTP ' + res.status);
  return createReader(parseNet(await res.arrayBuffer()));
}
