// What an avatar wears: the cloth painted on the bust, where the skin shows at
// the neck, and the collars, hoods and lapels that stand off it. Shared by the
// drawn heads (toon-head.js) and the natural ones (gnm-head.js): both give the
// bust as a distance field.
import * as THREE from '../assets/three/three.min.js';
import { mix, smooth, clamp, outside, gradient } from './shape.js';

const CHEST = [0, 0.070, -0.012];       // necklines are drawn on the bust as seen from here
const DEG = Math.PI / 180;

// How high the cloth comes, in degrees above the chest's level, by the angle
// from the front.
const NECKLINE = {
  tee: (a) => mix(35, 57, smooth(0, 95, a)),
  vneck: (a) => mix(2, 57, Math.pow(smooth(-34, 84, a) * 1.19 - 0.19, 0.9) || 0),
  hoodie: (a) => mix(37, 58, smooth(0, 80, a)),
  shirt: (a) => mix(24, 62, clamp(a / 34)),
  suit: (a) => mix(30, 62, clamp(a / 34)),
  turtleneck: () => 90,
  sailor: (a) => mix(4, 57, clamp(a / 66)),
  kimono: (a) => mix(-2, 58, clamp(a / 70)),
  jacket: (a) => mix(32, 60, clamp(a / 40)),
};

// Above 0: under the cloth.
export function clothAt(top, x, y, z) {
  const d = [x - CHEST[0], y - CHEST[1], z - CHEST[2]], l = Math.hypot(...d) || 1;
  return (NECKLINE[top] || NECKLINE.tee)(Math.abs(Math.atan2(d[0], d[2])) / DEG) - Math.asin(d[1] / l) / DEG;
}

const loopAt = (body, az, el, off) => {
  const d = [Math.sin(az * DEG) * Math.cos(el * DEG), Math.sin(el * DEG), Math.cos(az * DEG) * Math.cos(el * DEG)];
  const r = outside((x, y, z) => body(x, y, z) - off, CHEST, d, 0.3);
  return [CHEST[0] + d[0] * r, CHEST[1] + d[1] * r, CHEST[2] + d[2] * r];
};

// A strip of rows, each a list of points as long as the others.
export function sheet(rows, closed, flip) {
  const n = rows[0].length, pos = rows.flat(2), index = [];
  for (let j = 0; j < rows.length - 1; j++) for (let i = 0; i < n - (closed ? 0 : 1); i++) {
    const a = j * n + i, b = j * n + (i + 1) % n, c = a + n, d = b + n;
    if (flip) index.push(a, d, b, a, c, d); else index.push(a, b, d, a, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

// A tube along a loop round the neck, `r(az)` thick, `flat`: how flat.
function piping(body, el, r, off = 0, n = 72, m = 9) {
  const rows = Array.from({ length: m }, () => []);
  for (let i = 0; i < n; i++) {
    const az = i / n * 360 - 180, R = r(az), p = loopAt(body, az, el(az), off), N = gradient(body, ...p), q = loopAt(body, az + 1, el(az + 1), off), T = [q[0] - p[0], q[1] - p[1], q[2] - p[2]], l = Math.hypot(...T);
    const B = [(T[1] * N[2] - T[2] * N[1]) / l, (T[2] * N[0] - T[0] * N[2]) / l, (T[0] * N[1] - T[1] * N[0]) / l];
    for (let j = 0; j < m; j++) { const a = j / m * 2 * Math.PI, c = Math.cos(a) * R, s = Math.sin(a) * R; rows[j].push([p[0] + N[0] * c + B[0] * s, p[1] + N[1] * c + B[1] * s, p[2] + N[2] * c + B[2] * s]); }
  }
  rows.push(rows[0]);
  return sheet(rows, true, true);
}

// Solids on the bust → [{ geo, colour: 1 or 2 (wear or wear2), cloth: true }]
// round(az, y): how far the neck's skin is from its middle, where that is known
// better than from `body`.
export function collarParts(r, body, round) {
  const out = [], line = NECKLINE[r.top] || NECKLINE.tee, el = (az) => line(Math.abs(((az + 540) % 360) - 180));
  const add = (geo, colour = 1) => { const p = geo.attributes.position; const f = new Float32Array(p.count); for (let i = 0; i < p.count; i++) f[i] = smooth(0.165, 0.235, p.getY(i)); geo.setAttribute('aFollow', new THREE.BufferAttribute(f, 1)); out.push({ geo, colour }); };
  // Round the neck at a height: [x, y, z], `off` away from the skin.
  const neck = (az, y, off) => {
    const d = [Math.sin(az * DEG), 0, Math.cos(az * DEG)], o = [0, y, -0.004 - (0.2 - y) * 0.05], skin = (x, yy, z) => body(x, yy, z) - off;
    const q = round ? Math.min(round(az, y), round(az, 0.162) + (0.162 - y) * 0.42) + off : Math.min(outside(skin, o, d, 0.11), outside(skin, [0, 0.162, -0.006], d, 0.11) + 0.004 + (0.162 - y) * 0.42);
    return [d[0] * q, y, o[2] + d[2] * q];
  };
  if (r.top === 'tee') add(piping(body, el, () => 0.0036, 0.0008), 2);
  if (r.top === 'vneck') add(piping(body, el, () => 0.0030, 0.0005));
  if (r.top === 'hoodie') {
    // The hood lies on the back and comes round to the front.
    const n = 64, rows = [];
    for (let j = 0; j <= 14; j++) {
      const t = j / 14, a = mix(-2.5, 2.1, t), row = [];
      for (let i = 0; i <= n; i++) {
        const az = i / n * 344 - 172 + 180, k = Math.cos(az * DEG) * 0.5 + 0.5, back = 1 - k;          // k: 1 at the front
        const R = mix(0.0085, 0.030, Math.pow(back, 0.8)), base = loopAt(body, az, mix(41, 47, back), R * 0.55), N = gradient(body, ...base), up = [0, 1, 0];
        const c = Math.cos(a) * R * mix(1, 1.05, back), s = Math.sin(a) * R * mix(1.0, 1.15, back);
        row.push([base[0] + N[0] * c + up[0] * s, base[1] + N[1] * c + s, base[2] + N[2] * c]);
      }
      rows.push(row);
    }
    add(sheet(rows));
    for (const s of [-1, 1]) {
      const a = loopAt(body, s * 15, 34, 0.0075), pts = [0, 1, 2, 3, 4].map((i) => { const y = a[1] - 0.012 * i, q = outside((x, yy, z) => body(x, yy, z) - 0.0035, [a[0] * 1.05 + s * i * 0.0008, y, -0.01], [0, 0, 1], 0.2); return new THREE.Vector3(a[0] * 1.05 + s * i * 0.0008, y, -0.01 + q); });
      pts[0].z = a[2];
      add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 16, 0.0019, 6), 2);
    }
  }
  if (r.top === 'turtleneck') {
    const rows = [...(round ? [[0.112, -0.012], [0.126, -0.004], [0.140, 0.0040]] : [[0.128, 0.0105], [0.140, 0.0080]]), [0.152, 0.0070], [0.166, 0.0068], [0.176, 0.0066], [0.1805, 0.0052], [0.1800, 0.0030], [0.172, 0.0018]].map(([y, off]) => Array.from({ length: 64 }, (_, i) => { const az = i / 64 * 360; const p = neck(az, y + 0.004 * -Math.cos(az * DEG), off); return p; }));
    add(sheet(rows, true));
  }
  if (r.top === 'shirt' || r.top === 'suit') {
    // Stand, fold, and two points.
    const n = 60, white = r.top === 'suit' ? 2 : 1, rows = [[], [], [], [], [], []];
    for (let i = 0; i <= n; i++) {
      const t = i / n, az = 9 + t * 342, side = Math.min(t, 1 - t) * 342, point = smooth(34, 2, side), y = 0.158 + 0.010 * smooth(20, 120, side), low = mix(0.030, 0.046, point);
      const hi = neck(az, y, 0.004), fold = neck(az, y + 0.0035, 0.0068), a = az < 180 ? 1 : -1;
      rows[0].push(neck(az, y - 0.022, 0.0022)); rows[1].push(hi); rows[2].push(fold);
      for (const [k, q] of [[3, 0.35], [4, 0.70], [5, 1]]) {
        const yy = y - low * q, p = neck(az + a * point * q * 9, yy, 0.0080 + (round ? 0.009 : 0.004) * q);
        rows[k].push(p);
      }
    }
    add(sheet(rows, false, true), white);
  }
  if (r.top === 'jacket') {
    const n = 60, rows = [[], [], [], [], []];
    for (let i = 0; i <= n; i++) { const t = i / n, az = 13 + t * 334, side = Math.min(t, 1 - t) * 334, y = 0.166 + 0.006 * smooth(20, 120, side) - 0.012 * smooth(16, 0, side); [[round ? 0.040 : 0.050, round ? 0.017 : 0.013], [0.026, round ? 0.0145 : 0.0125], [0.004, 0.0145], [0, 0.0120], [0.012, 0.0075]].forEach(([d, off], k) => rows[k].push(neck(az, y - d, off))); }
    add(sheet(rows), 2);
  }
  if (r.top === 'kimono' || r.top === 'sailor') {
    const wide = r.top === 'kimono' ? 0.013 : 0.004;
    for (const s of r.top === 'kimono' ? [0, 1] : [0]) add(piping(body, (az) => el(az) - s * 3, () => (s ? 0.0025 : r.top === 'kimono' ? 0.0052 : 0.0026), s ? wide * 0.2 : 0.001), 2);
  }
  return out;
}

const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const css = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const times = (c, k) => c.map((x) => Math.min(255, x * k));

// The cloth seen from the front, 500 mm a side from (-250, 300) down.
// ink: the lines' colour, 0-1 each.
export function dressBody(r, { ink, size = 768 }) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d'), k = size / 500, mono = r.style === 'manga', drawn = r.style !== 'natural' && r.style !== 'film';
  g.setTransform(k, 0, 0, -k, 250 * k, 300 * k);
  const grey = (c) => { const l = c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11; return [l, l, l]; };
  let a = rgb(r.wear), b = rgb(r.wear2);
  if (mono) { a = grey(a); b = grey(b); }
  const pen = [ink.x * 255, ink.y * 255, ink.z * 255], soft = times(a, 0.78), W = drawn ? 1.5 : 0.8;
  const fill = (c) => { g.fillStyle = Array.isArray(c) ? css(c) : c; g.fill(); };
  const line = (pts, w = W, c = drawn ? css(pen, 0.85) : css(soft)) => { g.strokeStyle = c; g.lineWidth = w; g.lineCap = g.lineJoin = 'round'; g.beginPath(); pts.forEach((p, i) => (i ? (p.length === 4 ? g.quadraticCurveTo(...p) : g.lineTo(...p)) : g.moveTo(...p))); g.stroke(); };
  const shape = (pts, c) => { g.beginPath(); pts.forEach((p, i) => (i ? (p.length === 4 ? g.quadraticCurveTo(...p) : g.lineTo(...p)) : g.moveTo(...p))); g.closePath(); fill(c); };
  g.fillStyle = css(a); g.fillRect(-250, -200, 500, 500);
  const both = (f) => { f(1); f(-1); };
  switch (r.top) {
    case 'tee':
      // A voice, on the chest.
      [6, 14, 26, 17, 30, 12, 7].forEach((h, i) => { g.beginPath(); g.roundRect((i - 3) * 9 - 2.6, 38 - h / 2, 5.2, h, 2.6); fill(b); });
      break;
    case 'hoodie':
      line([[0, 60], [0, -160]], 0.1);
      both((s) => line([[s * 48, -40], [s * 62, -80]], W));
      shape([[-60, -48], [60, -48], [72, -110], [-72, -110]], times(a, 0.94));
      line([[-60, -48], [60, -48]]); both((s) => line([[s * 60, -48], [s * 74, -110]]));
      break;
    case 'shirt':
      line([[-7, 128], [-7, -160]]); line([[9, 124], [9, -160]], W * 0.6);
      for (let y = 100; y > -160; y -= 34) { g.beginPath(); g.arc(1, y, 2.7, 0, 7); fill(b); if (drawn) line([[3.7, y], [1, y - 2.7, 1, y - 2.7]], 0.7); }
      both((s) => line([[s * 118, 95], [s * 100, 40, s * 104, -20]], W * 0.7));
      break;
    case 'suit':
      shape([[-30, 160], [30, 160], [26, 120], [0, -20], [-26, 120]], b);
      shape([[-7.5, 122], [7.5, 122], [5, 109], [12, 10], [0, -8], [-12, 10], [-5, 109]], css(rgb(r.frame)));
      line([[-5, 109], [5, 109]], W * 0.7);
      both((s) => { shape([[s * 28, 150], [s * 62, 104], [s * 70, 74], [s * 54, 66], [s * 62, 56], [s * 2, -26], [s * 22, 118]], times(a, 1.14)); line([[s * 28, 150], [s * 62, 104], [s * 70, 74], [s * 54, 66], [s * 62, 56], [s * 2, -26]]); line([[s * 28, 132], [s * 1, -24]]); });
      line([[2, -26], [4, -170]]);
      break;
    case 'jacket':
      both((s) => { shape([[s * 90, 140], [s * 108, 140], [s * 150, 60], [s * 150, 20], [s * 132, 20], [s * 128, 60]], b); });
      line([[0, 130], [0, -160]], 5, css(b)); line([[0, 130], [0, -160]], 1.4, css(pen));
      both((s) => line([[s * 60, 0], [s * 76, -46]]));
      break;
    case 'sailor': {
      const flap = [[0, 48], [30, 96], [70, 134], [128, 104], [104, 52], [52, 34]];
      both((s) => { shape(flap.map(([x, y]) => [s * x, y]), b); line([[s * 0, 44], [s * 52, 31], [s * 107, 48], [s * 132, 104]], W); line([[s * 8, 50], [s * 50, 42], [s * 98, 57], [s * 118, 100]], 2.2, css(a)); });
      shape([[0, 50], [-34, 34], [-42, 6], [-20, 16], [0, 34], [20, 16], [42, 6], [34, 34]], css(rgb(r.frame)));
      shape([[-5, 34], [-20, -44], [-4, -34], [0, 10], [4, -34], [20, -44], [5, 34]], css(rgb(r.frame)));
      line([[0, 50], [-34, 34], [-42, 6], [-20, 16], [0, 34], [20, 16], [42, 6], [34, 34], [0, 50]]); g.beginPath(); g.ellipse(0, 40, 8, 9, 0, 0, 7); fill(css(rgb(r.frame))); g.lineWidth = W; g.stroke();
      break;
    }
    case 'kimono':
      shape([[70, 150], [48, 150], [-34, -40], [-4, -40]], b); shape([[-70, 150], [-46, 150], [30, -34], [4, -40]], b);
      line([[48, 150], [-34, -40]]); line([[72, 150], [-4, -40]]); line([[-46, 150], [22, 6]]); line([[-70, 150], [2, 0]]);
      for (let i = 0; i < 26; i++) { const x = Math.sin(i * 12.9) * 150, y = Math.sin(i * 7.7) * 110 - 10; if (Math.abs(x) < 62 - y * 0.2) continue; for (let p = 0; p < 5; p++) { g.beginPath(); g.ellipse(x + Math.sin(p * 1.257) * 4.6, y + Math.cos(p * 1.257) * 4.6, 3.4, 3.4, 0, 0, 7); fill(css(b, 0.85)); } }
      shape([[-140, -66], [140, -66], [140, -150], [-140, -150]], css(rgb(r.frame))); line([[-140, -66], [140, -66]]);
      break;
    default:
  }
  // Folds, where the arm meets the chest.
  both((s) => { line([[s * 112, 36], [s * 96, 10, s * 100, -26]], W * 0.9); line([[s * 118, 20], [s * 108, 4, s * 112, -12]], W * 0.7); });
  return { canvas };
}
