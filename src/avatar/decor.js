// What stands behind an avatar when no scene does: a backdrop in the hand of its
// style, in the colour its recipe names. Painted once per size, on 2D canvases.
import { mix, clamp } from './shape.js';
import { rng } from './hair.js';

const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const css = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const blend = (a, b, k) => a.map((x, i) => mix(x, b[i], k));
const WHITE = [255, 255, 255], INK = [18, 14, 26];

const PAINT = {
  anime(g, w, h, c, r) {
    // An evening sky that glows behind the head, with lights out of focus.
    const s = g.createLinearGradient(0, 0, 0, h);
    s.addColorStop(0, css(blend(c, [70, 60, 190], 0.45))); s.addColorStop(0.55, css(c)); s.addColorStop(1, css(blend(c, [255, 236, 214], 0.65)));
    g.fillStyle = s; g.fillRect(0, 0, w, h);
    const q = g.createRadialGradient(w / 2, h * 0.46, 0, w / 2, h * 0.46, h * 0.75);
    q.addColorStop(0, css(WHITE, 0.55)); q.addColorStop(1, css(WHITE, 0));
    g.fillStyle = q; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 26; i++) {
      const x = r() * w, y = r() * h, R = h * mix(0.015, 0.075, r() ** 2), a = mix(0.10, 0.34, r());
      g.beginPath(); g.arc(x, y, R, 0, 7); g.fillStyle = css(WHITE, a * 0.6); g.fill();
      g.lineWidth = Math.max(1, h / 400); g.strokeStyle = css(WHITE, a); g.stroke();
    }
    for (let i = 0; i < 16; i++) { const x = r() * w, y = r() * h * 0.8, R = h * mix(0.008, 0.024, r()); g.fillStyle = css(WHITE, 0.85); g.beginPath(); for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4, l = k % 2 ? R * 0.16 : R; g.lineTo(x + Math.sin(a) * l, y - Math.cos(a) * l); } g.fill(); }
  },
  manga(g, w, h, c, r) {
    // Speed: everything points at the face.
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    const cx = w / 2, cy = h * 0.50, far = Math.hypot(w, h);
    g.fillStyle = css(INK);
    for (let i = 0; i < 230; i++) {
      const a = (i + r() * 0.9) / 230 * 2 * Math.PI, near = h * mix(0.52, 0.80, r()), wide = mix(0.0010, 0.0085, r() ** 2);
      g.beginPath(); g.moveTo(cx + Math.cos(a) * near * 1.18, cy + Math.sin(a) * near); g.lineTo(cx + Math.cos(a - wide) * far, cy + Math.sin(a - wide) * far); g.lineTo(cx + Math.cos(a + wide) * far, cy + Math.sin(a + wide) * far); g.closePath(); g.fill();
    }
  },
  comic(g, w, h, c) {
    // Rays and printer's dots.
    g.fillStyle = css(c); g.fillRect(0, 0, w, h);
    const cx = w / 2, cy = h * 0.55, far = Math.hypot(w, h), pale = blend(c, WHITE, 0.42);
    g.fillStyle = css(pale);
    for (let i = 0; i < 14; i++) { const a = i / 14 * 2 * Math.PI + 0.1; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * far, cy + Math.sin(a) * far); g.lineTo(cx + Math.cos(a + 0.224) * far, cy + Math.sin(a + 0.224) * far); g.closePath(); g.fill(); }
    const step = h / 26;
    g.fillStyle = css(blend(c, INK, 0.30), 0.75);
    for (let y = 0, j = 0; y < h + step; y += step * 0.866, j++) for (let x = (j % 2) * step / 2; x < w + step; x += step) {
      const d = Math.hypot((x - cx) / (h * 1.0), (y - cy) / (h * 0.86)), R = step * 0.48 * clamp((d - 0.42) * 1.35);
      if (R > 0.4) { g.beginPath(); g.arc(x, y, R, 0, 7); g.fill(); }
    }
  },
  paint(g, w, h, c, r) {
    // A summer's day in gouache: a sky, heaped clouds, hills.
    const s = g.createLinearGradient(0, 0, 0, h);
    s.addColorStop(0, css(blend(c, [60, 130, 200], 0.42))); s.addColorStop(0.75, css(blend(c, [250, 246, 226], 0.55)));
    g.fillStyle = s; g.fillRect(0, 0, w, h);
    const puff = (x, y, R, n) => {
      for (const [dy, col, a, k] of [[0.20, blend(c, [150, 165, 200], 0.6), 0.55, 1], [0, WHITE, 0.90, 0.94], [-0.10, WHITE, 1, 0.72]]) for (let i = 0; i < n; i++) {
        const t = i / (n - 1) * 2 - 1, q = R * mix(0.34, 0.62, r()) * (1 - 0.55 * t * t) * k;
        g.fillStyle = css(col, a); g.beginPath(); g.arc(x + t * R * 1.25, y + dy * R - q * 0.55 * r(), q, 0, 7); g.fill();
      }
    };
    puff(w * 0.14, h * 0.44, h * 0.21, 11); puff(w * 0.90, h * 0.36, h * 0.26, 12); puff(w * 0.55, h * 0.14, h * 0.10, 7);
    const hill = (y0, amp, f, col, seed) => { g.fillStyle = css(col); g.beginPath(); g.moveTo(0, h); for (let x = 0; x <= w; x += 4) g.lineTo(x, h * (y0 - amp * Math.sin(x / w * f + seed) - amp * 0.4 * Math.sin(x / w * f * 2.7 + seed * 2))); g.lineTo(w, h); g.fill(); };
    hill(0.74, 0.05, 5, [150, 188, 178], 0.6); hill(0.83, 0.045, 4, [128, 176, 116], 2.2); hill(0.93, 0.03, 6, [98, 150, 82], 4);
    for (let i = 0; i < 260; i++) { const x = r() * w, y = h * mix(0.80, 1, r()), l = h * mix(0.008, 0.02, r()); g.strokeStyle = r() < 0.12 ? css([255, 240, 160], 0.8) : css([70, 124, 62], 0.35); g.lineWidth = h / 260; g.beginPath(); g.moveTo(x, y); g.lineTo(x + l * 0.3, y - l); g.stroke(); }
    // Brush marks.
    g.globalCompositeOperation = 'soft-light';
    for (let i = 0; i < 320; i++) { const x = r() * w, y = r() * h, l = h * mix(0.04, 0.16, r()); g.strokeStyle = r() < 0.5 ? 'rgba(255,255,255,0.10)' : 'rgba(30,40,70,0.09)'; g.lineWidth = h * mix(0.006, 0.022, r()); g.lineCap = 'round'; g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + l * 0.5, y - l * 0.08, x + l, y + l * 0.03 * r()); g.stroke(); }
    g.globalCompositeOperation = 'source-over';
  },
  sketch(g, w, h, c, r) {
    // A page of a sketchbook.
    g.fillStyle = css(blend(c, [248, 244, 234], 0.80)); g.fillRect(0, 0, w, h);
    for (let i = 0; i < 1500; i++) { g.fillStyle = r() < 0.5 ? 'rgba(90,80,70,0.05)' : 'rgba(255,255,255,0.30)'; g.fillRect(r() * w, r() * h, mix(1, 3, r()) * h / 480, mix(1, 2, r()) * h / 480); }
    g.strokeStyle = 'rgba(82,76,84,0.30)'; g.lineWidth = Math.max(0.7, h / 480);
    for (let i = 0; i < 120; i++) { const k = i / 120, x = w * mix(-0.05, 1.02, k), y0 = h * mix(0.10, 0.30, r()), l = h * mix(0.24, 0.52, r()); g.globalAlpha = mix(0.35, 1, r()); g.beginPath(); g.moveTo(x + l * 0.42, y0); g.quadraticCurveTo(x + l * 0.24, y0 + l * 0.55, x, y0 + l); g.stroke(); }
    g.globalAlpha = 1;
  },
  film(g, w, h, c) {
    // A photographer's paper roll, lit from one side.
    const s = g.createRadialGradient(w * 0.36, h * 0.34, 0, w * 0.5, h * 0.5, h * 1.05);
    s.addColorStop(0, css(blend(c, [255, 246, 232], 0.62))); s.addColorStop(0.5, css(c)); s.addColorStop(1, css(blend(c, [22, 18, 48], 0.55)));
    g.fillStyle = s; g.fillRect(0, 0, w, h);
  },
};
PAINT.natural = PAINT.film;
Object.assign(PAINT, {
  // A plain wall and what light comes through a window.
  clear(g, w, h, c) {
    g.fillStyle = css(blend(c, [240, 226, 190], 0.72)); g.fillRect(0, 0, w, h);
    g.fillStyle = css(blend(c, [255, 246, 220], 0.80));
    for (const x of [0.02, 0.21]) for (const y of [0.06, 0.34]) { g.beginPath(); g.moveTo(w * x, h * y); g.lineTo(w * (x + 0.15), h * (y - 0.05)); g.lineTo(w * (x + 0.15), h * (y + 0.19)); g.lineTo(w * x, h * (y + 0.24)); g.fill(); }
    g.fillStyle = css(blend(c, [176, 120, 92], 0.70)); g.fillRect(0, h * 0.86, w, h * 0.14);
    g.fillStyle = css(INK); g.fillRect(0, h * 0.86 - Math.max(1, h / 240), w, Math.max(1.5, h / 160));
  },
  // A summer sky.
  yellow(g, w, h) {
    const s = g.createLinearGradient(0, 0, 0, h);
    s.addColorStop(0, '#5bb7ea'); s.addColorStop(1, '#b5e3f7');
    g.fillStyle = s; g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(255,255,255,0.94)';
    for (const [x, y, k] of [[0.13, 0.24, 1], [0.88, 0.38, 1.25], [0.72, 0.09, 0.6], [0.05, 0.70, 0.8]]) { g.beginPath(); for (const [dx, dy, r] of [[-0.10, 0.02, 0.05], [-0.04, -0.02, 0.07], [0.04, -0.01, 0.065], [0.10, 0.025, 0.045]]) { g.moveTo(w * x + h * k * (dx + r), h * (y + k * dy)); g.arc(w * x + h * k * dx, h * (y + k * dy), h * k * r, 0, 7); } g.fill(); g.fillRect(w * x - h * k * 0.12, h * (y + k * 0.02), h * k * 0.24, h * k * 0.045); }
  },
  // A forest at night that shines by itself.
  blue(g, w, h, c, r) {
    const s = g.createRadialGradient(w * 0.62, h * 0.30, 0, w * 0.5, h * 0.5, h * 1.0);
    s.addColorStop(0, '#2c7f8e'); s.addColorStop(0.45, '#123f5c'); s.addColorStop(1, '#070f26');
    g.fillStyle = s; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 12; i++) { const x = w * r(), b = h * mix(0.008, 0.04, r()); g.fillStyle = 'rgba(4,14,30,0.42)'; g.fillRect(x, 0, b, h); }
    for (let i = 0; i < 70; i++) { const x = w * r(), y = h * r(), R = h * mix(0.003, 0.018, r() ** 3), q = g.createRadialGradient(x, y, 0, x, y, R * 3), p = r() < 0.7 ? '120,240,255' : '210,150,255'; q.addColorStop(0, `rgba(${p},0.9)`); q.addColorStop(0.3, `rgba(${p},0.35)`); q.addColorStop(1, `rgba(${p},0)`); g.fillStyle = q; g.fillRect(x - R * 3, y - R * 3, R * 6, R * 6); }
  },
  // One loud colour beside another.
  pop(g, w, h) {
    g.fillStyle = '#ffd400'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#12b5cb'; g.fillRect(w / 2, 0, w / 2, h);
    const step = h / 22;
    for (const [x0, x1, c] of [[0, w / 2, '#ff8a00'], [w / 2, w, '#0a7fa6']]) { g.save(); g.beginPath(); g.rect(x0, 0, x1 - x0, h); g.clip(); g.fillStyle = c; for (let y = 0, j = 0; y < h + step; y += step * 0.866, j++) for (let x = x0 + (j % 2) * step / 2; x < x1 + step; x += step) { g.beginPath(); g.arc(x, y, step * mix(0.10, 0.44, y / h), 0, 7); g.fill(); } g.restore(); }
  },
  // A museum's wall after closing time.
  statue(g, w, h) {
    const s = g.createRadialGradient(w * 0.34, h * 0.26, 0, w * 0.5, h * 0.5, h * 1.1);
    s.addColorStop(0, '#6b5a4e'); s.addColorStop(0.5, '#3b3230'); s.addColorStop(1, '#15121a');
    g.fillStyle = s; g.fillRect(0, 0, w, h);
  },
});

const kept = new Map();   // the last few: a room is a handful of avatars, each at one size

// → a canvas of w × h
export function decor(style, back, w, h) {
  const key = [style, back, w, h].join(' ');
  let c = kept.get(key);
  if (c) { kept.delete(key); kept.set(key, c); return c; }
  c = document.createElement('canvas');
  c.width = w; c.height = h;
  (PAINT[style] || PAINT.film)(c.getContext('2d'), w, h, rgb(back), rng(7));
  kept.set(key, c);
  if (kept.size > 12) kept.delete(kept.keys().next().value);
  return c;
}
