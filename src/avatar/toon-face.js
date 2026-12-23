// The drawn avatars' face: eyes, brows, mouth and marks, painted again for each
// picture on a small canvas that toon-head.js lays over the head.
//
// Units are millimetres on the face, x around the head (+ the subject's left),
// y up from the eye line. Every line follows the tracker's blendshapes.
import { clamp, mix, smooth } from './shape.js';

export const FACE_R = 0.083;                     // metres: x = this × the angle around the head
export const FACE_BOX = { x: -80, y: 62, size: 160 };   // the canvas: its left and top edge, its side
const MOUTH_Y = -43.5;

const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
export const css = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
export const blend = (a, b, k) => [mix(a[0], b[0], k), mix(a[1], b[1], k), mix(a[2], b[2], k)];
const lum = (c) => (c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11) / 255;
const grey = (c, k = 1) => { const g = lum(c) * 255; return blend(c, [g, g, g], k); };

// A closed shape from two edges walked left to right.
function band(g, top, bottom) {
  g.beginPath();
  top.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
  for (let i = bottom.length - 1; i >= 0; i--) g.lineTo(bottom[i][0], bottom[i][1]);
  g.closePath();
}
// A brush stroke along points, `w(k)` thick.
function brush(g, pts, w) {
  const L = [], R = [], n = pts.length - 1;
  pts.forEach((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n, i + 1)], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, k = w(i / n) / 2;
    L.push([p[0] - dy / l * k, p[1] + dx / l * k]); R.push([p[0] + dy / l * k, p[1] - dx / l * k]);
  });
  band(g, L, R);
  g.fill();
}
const curve = (n, f) => Array.from({ length: n + 1 }, (_, i) => f(i / n));
const bez = (a, b, c, d) => (t) => { const s = 1 - t; return [0, 1].map((i) => s * s * s * a[i] + 3 * s * s * t * b[i] + 3 * s * t * t * c[i] + t * t * t * d[i]); };

// How each style draws an eye: w, h: its opening; iris: [width, height] of the
// iris in it; line: the lash line's thickness; pop: size of the light in it.
const EYE = {
  anime: { w: 34, h: 32, iris: [0.68, 0.92], line: 3.9, pop: 1, y: -4, gap: 34.5 },
  manga: { w: 34, h: 30, iris: [0.66, 0.90], line: 4.6, pop: 1.15, y: -4, gap: 34.5 },
  comic: { w: 32, h: 20, iris: [0.50, 0.94], line: 3.6, pop: 0.62, y: 0, gap: 32.5 },
  paint: { w: 26, h: 23, iris: [0.66, 0.86], line: 2.5, pop: 0.75, y: -2, gap: 32.5 },
  sketch: { w: 31, h: 27, iris: [0.66, 0.92], line: 2.6, pop: 0.9, y: -2, gap: 33 },
};

// r: the recipe (recipe.js), whole. → { draw(st, time), brows: where the eyes
// and brows are, canvas }
export function createFace(r, size = 640) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d'), S = r.style, E = EYE[S] || EYE.anime, mono = S === 'manga', pencil = S === 'sketch';
  const skin = rgb(r.skin), dark = lum(skin) < 0.42;
  const ink = mono ? [16, 14, 20] : pencil ? [52, 48, 54] : S === 'comic' ? [22, 14, 20] : blend(blend(skin, [58, 20, 26], 0.86), [24, 12, 22], S === 'paint' ? 0.15 : 0.45);
  let iris = rgb(r.eyes), brow = rgb(r.brow), lips = rgb(r.lips);
  if (mono) { iris = grey(iris); brow = blend(grey(brow), ink, 0.75); lips = blend(grey(lips), [120, 120, 126], 0.4); }
  if (pencil) { iris = grey(iris, 0.55); brow = blend(grey(brow), ink, 0.4); lips = grey(lips, 0.5); }
  if (S === 'anime' || S === 'paint') brow = blend(brow, ink, 0.25);
  const has = (m) => r.marks.includes(m);
  const big = mix(0.82, 1.18, r.eyeSize), age = r.age;
  const ew = E.w * mix(0.92, 1.06, r.eyeSize) * mix(1.02, 0.94, age), eh = E.h * big * mix(1.05, 0.80, age), gap = E.gap + mix(-3.5, 3.5, r.eyeGap);
  const tilt = mix(-0.17, 0.17, r.eyeTilt) + (S === 'comic' ? 0.03 : 0), lash = r.lash;

  function eye(side, st) {
    const s = st.shape, L = side > 0 ? 'Left' : 'Right';
    const shut = clamp(s('eyeBlink' + L) * 1.35), wide = s('eyeWide' + L), squint = Math.max(s('eyeSquint' + L), s('cheekSquint' + L)), smile = clamp((s('mouthSmileLeft') + s('mouthSmileRight')) / 2 * 1.2);
    const open = clamp(1 - smooth(0.12, 0.92, shut)) * (1 + 0.16 * wide), low = clamp(squint * 0.5 + smile * 0.30) * open;
    const gx = (s('eyeLookOut' + L) - s('eyeLookIn' + L)) * ew * 0.27, gy = (s('eyeLookUp' + L) - s('eyeLookDown' + L)) * eh * 0.24;
    g.save();
    g.translate(side * gap, E.y);
    g.scale(side, 1);                                  // from here +x is outward
    g.rotate(tilt);
    // The opening: two edges between the corners, each a mix of open and shut.
    const N = 22, cy = (u) => mix(-0.10, 0.02, (u + 1) / 2) * eh, round = S === 'comic' ? 1.7 : 2.3;
    const lidTop = (u) => 0.5 * Math.pow(1 - Math.pow(Math.abs(u * 0.985 - 0.02), round), 0.72) * (1 + 0.10 * u);
    const lidLow = (u) => -0.5 * Math.pow(1 - Math.pow(Math.abs(u * 0.97 - 0.03), S === 'comic' ? 2 : 2.8), 0.8) * (0.96 + 0.04 * u);
    // Shut, a smiling eye is an arch and a calm one a bowl.
    const closed = (u) => mix(-0.26, 0.05, smile) * (1 - u * u) - 0.14 * (1 - smile);
    const top = curve(N, (t) => { const u = t * 2 - 1; return [u * ew / 2, cy(u) + eh * mix(closed(u), lidTop(u), open)]; });
    const bot = curve(N, (t) => { const u = t * 2 - 1; return [u * ew / 2, cy(u) + eh * mix(closed(u), lidLow(u) + low * 0.42 * (1 - u * u), Math.min(1, open * 1.1))]; });
    if (open > 0.04) {
      g.save();
      band(g, top, bot);
      g.fillStyle = mono || pencil ? '#fff' : css(blend([255, 252, 250], skin, 0.10));
      g.fill();
      g.clip();
      // The lid's shadow on the white.
      const shade = g.createLinearGradient(0, eh * 0.5, 0, eh * 0.02);
      shade.addColorStop(0, css(mono ? [150, 150, 158] : blend(skin, [96, 84, 140], 0.72), 0.85)); shade.addColorStop(1, css(mono ? [150, 150, 158] : [120, 110, 170], 0));
      g.fillStyle = shade; g.fillRect(-ew, -eh, ew * 2, eh * 2);
      const ix = gx - ew * 0.015, iy = gy - eh * 0.03 + (S === 'comic' ? eh * 0.05 : 0), rx = Math.min(ew * E.iris[0], eh * 1.02) / 2, ry = eh * E.iris[1] / 2 * (S === 'comic' ? 1 : 1);
      const RX = S === 'comic' ? ry * 0.98 : rx, deep = blend(iris, mono ? [0, 0, 0] : [24, 10, 44], mono ? 0.86 : 0.70), light = blend(iris, mono ? [255, 255, 255] : [255, 250, 225], mono ? 0.35 : 0.42);
      const oval = (x, y, a, b) => { g.beginPath(); g.ellipse(x, y, a, b, 0, 0, 7); };
      // Iris: dark above, lit from below, as if light went through it.
      const grad = g.createLinearGradient(0, iy + ry, 0, iy - ry);
      grad.addColorStop(0, css(deep)); grad.addColorStop(0.42, css(blend(iris, deep, 0.35))); grad.addColorStop(0.72, css(iris)); grad.addColorStop(1, css(light));
      oval(ix, iy, RX, ry); g.fillStyle = css(deep); g.fill();
      oval(ix, iy - ry * 0.02, RX * 0.90, ry * 0.92); g.fillStyle = S === 'paint' ? css(blend(iris, deep, 0.5)) : grad; g.fill();
      if (S === 'anime' || mono) {
        // Rays, then the glow of the far side.
        g.save(); oval(ix, iy, RX * 0.88, ry * 0.90); g.clip();
        g.strokeStyle = css(blend(iris, deep, 0.6), 0.55); g.lineWidth = 0.55;
        for (let i = 0; i < 26; i++) { const a = Math.PI + i / 25 * Math.PI, k = i % 2 ? 0.95 : 0.74; g.beginPath(); g.moveTo(ix + Math.cos(a) * RX * 0.42, iy + Math.sin(a) * ry * 0.42); g.lineTo(ix + Math.cos(a) * RX * k, iy + Math.sin(a) * ry * k); g.stroke(); }
        const glow = g.createRadialGradient(ix, iy - ry * 0.62, 0, ix, iy - ry * 0.62, RX * 0.85);
        glow.addColorStop(0, css(light, 0.95)); glow.addColorStop(1, css(light, 0));
        g.fillStyle = glow; g.fillRect(ix - RX, iy - ry, RX * 2, ry * 1.2);
        g.restore();
      }
      oval(ix, iy + ry * 0.04, RX * (S === 'comic' ? 0.44 : 0.40), ry * (S === 'comic' ? 0.46 : 0.44)); g.fillStyle = css(blend(deep, [6, 2, 14], 0.8)); g.fill();
      if (S === 'anime' || mono || pencil) { const sh = g.createLinearGradient(0, iy + ry, 0, iy + ry * 0.1); sh.addColorStop(0, css([14, 6, 30], 0.62)); sh.addColorStop(1, css([14, 6, 30], 0)); oval(ix, iy, RX, ry); g.fillStyle = sh; g.fill(); }
      // Its lights are on the lamp's side, in both eyes.
      const P = E.pop, q = -side;
      g.fillStyle = '#fff';
      oval(ix + q * RX * 0.38, iy + ry * 0.40, RX * 0.33 * P, ry * 0.27 * P); g.fill();
      oval(ix - q * RX * 0.40, iy - ry * 0.42, RX * 0.17 * P, ry * 0.13 * P); g.fill();
      if (S === 'anime') { oval(ix + q * RX * 0.02, iy - ry * 0.70, RX * 0.09, ry * 0.06); g.globalAlpha = 0.8; g.fill(); g.globalAlpha = 1; }
      g.restore();
    }
    // Colour on the lids.
    if (has('makeup') && !mono) {
      g.fillStyle = css(blend(lips, [150, 60, 150], 0.35), 0.30);
      band(g, top.map((p) => [p[0] * 1.10 + 0.6, p[1] + eh * 0.16 * open + 2]), top); g.fill();
    }
    // The lash line: heavy, tapered, longer outside.
    const heavy = E.line * mix(0.72, 1.25, lash), flick = mix(1.2, 6.5, lash) * (S === 'paint' ? 0.4 : S === 'comic' ? 0.75 : 1);
    g.fillStyle = css(ink);
    const line = top.slice(1).map((p) => [p[0], p[1] + heavy * 0.18]), last = line[line.length - 1];
    line.push([last[0] + flick * 0.45, last[1] + flick * mix(0.10, 0.02, open < 0.3 ? 1 : 0) - (open < 0.3 ? 1 : 0)], [last[0] + flick * 0.95, last[1] + flick * (open < 0.3 ? -0.1 : 0.42)]);
    brush(g, line, (k) => heavy * (0.22 + 0.95 * Math.pow(Math.sin(Math.min(1, k * 0.82 + 0.10) * Math.PI), 0.8)) * mix(0.75, 1, open));
    if (lash > 0.55 && S !== 'paint') for (const [k, l, a] of [[0.93, 5.2, 0.55], [0.82, 4.4, 0.85]]) {
      const p = top[Math.round(k * N)], q = l * (lash - 0.3) * 1.25, up = open < 0.3 ? -0.7 : 1;
      brush(g, curve(5, (t) => [p[0] + q * t * Math.cos(a) * 1.1, p[1] + up * (q * t * Math.sin(a) + 0.8 * t * t)]), (t) => 1.7 * (1 - t) + 0.1);
    }
    // Below: a thin line, and nothing in the middle.
    if (open > 0.1) {
      g.fillStyle = css(ink, S === 'comic' ? 0.9 : 0.75);
      brush(g, bot.slice(Math.round(N * 0.50), N), (k) => 1.15 * Math.sin(k * Math.PI * 0.85 + 0.35) * (S === 'comic' ? 1.3 : 1));
      if (mono || S === 'comic' || S === 'paint') brush(g, bot.slice(1, Math.round(N * 0.32)), (k) => 0.8 * Math.sin(k * Math.PI));
    }
    // The fold over the eye.
    if (open > 0.25 && S !== 'paint') {
      g.fillStyle = css(ink, S === 'comic' || mono ? 0.8 : 0.5);
      brush(g, top.slice(4, N - 1).map((p) => [p[0] * 1.02, p[1] + eh * mix(0.07, 0.115, open) + heavy * 0.55]), (k) => 0.95 * Math.sin(k * Math.PI));
    }
    if (age > 0.75) { g.fillStyle = css(ink, 0.35); brush(g, bot.slice(2, 13).map((p) => [p[0], p[1] - 4.2]), (k) => 0.9 * Math.sin(k * Math.PI)); }
    g.restore();
  }

  function eyebrow(side, st) {
    const s = st.shape, L = side > 0 ? 'Left' : 'Right', up = s('browOuterUp' + L), inner = s('browInnerUp'), down = s('browDown' + L);
    const base = E.y + eh * 0.5 + mix(7.5, 5.5, age) + (S === 'comic' ? 1.5 : 0), w = ew * mix(0.84, 0.96, r.browSize), thick = mix(1.7, S === 'comic' ? 6.8 : 5.6, r.browSize) * (S === 'paint' ? 0.85 : 1);
    const lift = up * 5 - down * 5.5 + s('eyeWide' + L) * 2 - clamp(s('eyeBlink' + L)) * 1.4;
    const a = mix(-0.22, 0.22, r.browTilt);
    g.save();
    g.translate(side * gap, base + lift);
    g.scale(side, 1);
    const x0 = -w * 0.50, x1 = w * 0.58, y0 = inner * 6.5 - down * 3 - a * w * 0.5, y1 = up * 1.5 + a * w * 0.42 - 1.0;
    const pts = curve(16, bez([x0, y0 - 1.2], [mix(x0, x1, 0.3), y0 + 2.2 + up * 1.8], [mix(x0, x1, 0.62), y1 + 4.0 + up * 2], [x1, y1 - 1.5]));
    g.fillStyle = css(brow);
    brush(g, pts, (k) => thick * (S === 'comic' || S === 'anime' || mono ? (0.62 + 0.5 * Math.sin(k * 2.4 + 0.35)) * Math.pow(1 - k, 0.42) + 0.15 : Math.pow(Math.sin(clamp(k * 0.94 + 0.05) * Math.PI), 0.55)));
    if (S === 'comic' || pencil) {
      g.strokeStyle = css(blend(brow, ink, 0.6), 0.6); g.lineWidth = 0.7;
      for (let i = 1; i < 13; i++) { const p = pts[i]; g.beginPath(); g.moveTo(p[0] - 1, p[1] - thick * 0.42); g.lineTo(p[0] + 2.4, p[1] + thick * 0.42 * (1 - i / 16)); g.stroke(); }
    }
    g.restore();
  }

  function mouth(st) {
    const s = st.shape, jaw = clamp(s('jawOpen') * 1.25), shut = s('mouthClose');
    const smL = s('mouthSmileLeft'), smR = s('mouthSmileRight'), frL = s('mouthFrownLeft'), frR = s('mouthFrownRight');
    const pucker = Math.max(s('mouthPucker'), s('mouthFunnel') * 0.85), stretch = (s('mouthStretchLeft') + s('mouthStretchRight')) / 2, up = (s('mouthUpperUpLeft') + s('mouthUpperUpRight')) / 2, low = (s('mouthLowerDownLeft') + s('mouthLowerDownRight')) / 2;
    const out = clamp(s('tongueOut') || 0), roll = Math.max(s('mouthRollLower'), s('mouthRollUpper')), press = (s('mouthPressLeft') + s('mouthPressRight')) / 2;
    const size = mix(0.78, 1.22, r.mouth) * (S === 'comic' ? 1.22 : S === 'paint' ? 1.0 : 0.92) * mix(0.92, 1.10, age);
    let w = 25 * size * (1 + 0.42 * (smL + smR) / 2 + 0.25 * stretch) * (1 - 0.56 * pucker);
    w *= 1 - 0.16 * jaw * (1 - (smL + smR) / 2);
    const open = Math.max(0, jaw * 21 * (1 - 0.8 * shut) + up * 3.2 + low * 4.2 + out * 7 - roll * 3 - press * 1.5) * mix(0.9, 1.1, r.mouth) * (S === 'comic' ? 0.95 : 1);
    const x0 = (s('mouthLeft') - s('mouthRight')) * 6, cL = smL * 6.4 - frL * 5.2, cR = smR * 6.4 - frR * 5.2;   // the corners
    const N = 24, bow = S === 'comic' ? 1.1 : 0.5;
    const cup = (u) => Math.pow(1 - u * u, 0.62), corner = (u) => (u > 0 ? cL : cR) * Math.pow(Math.abs(u), 1.8) * 1.0 + 0.9 * Math.pow(Math.abs(u), 2) ;
    const upY = (u) => MOUTH_Y + corner(u) + open * 0.24 * cup(u) + bow * (Math.cos(u * 6) * 0.35 - 0.35) * (1 - Math.abs(u)) + s('mouthShrugUpper') * 2 * cup(u);
    const loY = (u) => MOUTH_Y + corner(u) - open * 0.76 * Math.pow(1 - u * u, 0.55) - 0.3 + s('mouthShrugLower') * 1.6 * cup(u);
    const T = curve(N, (t) => { const u = t * 2 - 1; return [x0 + u * w / 2, upY(u)]; }), B = curve(N, (t) => { const u = t * 2 - 1; return [x0 + u * w / 2, loY(u)]; });
    const full = mix(S === 'comic' ? 0.8 : 0, S === 'comic' ? 5.2 : 3.2, r.lipsFull), tint = S === 'comic' ? 0.85 : 0.75;
    // Lips.
    if (full > 0.7 && !mono) {
      g.fillStyle = css(lips, tint * smooth(0.7, 2, full));
      band(g, T.map((p, i) => { const u = i / N * 2 - 1; return [p[0], p[1] + full * 0.62 * cup(u) * (1 - 0.35 * Math.exp(-u * u * 40))]; }), T); g.fill();
      band(g, B, B.map((p, i) => { const u = i / N * 2 - 1; return [p[0], p[1] - full * 1.0 * cup(u)]; })); g.fill();
      g.fillStyle = 'rgba(255,255,255,0.45)';
      brush(g, B.slice(8, 14).map((p) => [p[0] - w * 0.03, p[1] - full * 0.45]), (k) => full * 0.26 * Math.sin(k * Math.PI));
    }
    if (open > 0.9) {
      g.save();
      band(g, T, B);
      const deep = mono ? [30, 28, 34] : pencil ? [90, 78, 82] : S === 'comic' ? [96, 16, 26] : [142, 44, 52], gr = g.createLinearGradient(0, MOUTH_Y + 6, 0, MOUTH_Y - open);
      gr.addColorStop(0, css(blend(deep, [20, 4, 16], 0.45))); gr.addColorStop(1, css(deep));
      g.fillStyle = gr; g.fill(); g.clip();
      // Tongue, then the upper teeth, one white shape.
      g.fillStyle = css(mono ? [150, 146, 152] : pencil ? [190, 160, 160] : [232, 116, 118]);
      g.beginPath(); g.ellipse(x0, MOUTH_Y - open * 0.86, w * 0.33, open * 0.42, 0, 0, 7); g.fill();
      const th = Math.min(open * 0.30, 4.6) * (1 + up * 0.5);
      g.fillStyle = '#fffdf8';
      band(g, T.map((p) => [p[0], p[1] + 2]), T.map((p, i) => { const u = i / N * 2 - 1; return [p[0], p[1] - th * Math.pow(1 - Math.pow(Math.abs(u), 5), 0.5)]; })); g.fill();
      if (low > 0.25 || (stretch > 0.3 && jaw < 0.4)) { band(g, B.map((p, i) => { const u = i / N * 2 - 1; return [p[0], p[1] + th * 0.75 * Math.pow(1 - Math.pow(Math.abs(u), 5), 0.5)]; }), B.map((p) => [p[0], p[1] - 2])); g.fill(); }
      g.restore();
    }
    // The line of the mouth: firm at the corners, light in the middle.
    const wt = S === 'comic' ? 2.0 : mono ? 1.6 : 1.5;
    g.fillStyle = css(mono || S === 'comic' || pencil ? ink : blend(ink, lips, 0.18));
    if (open > 0.9) {
      brush(g, T, (k) => wt * (0.55 + 0.55 * Math.pow(Math.abs(k * 2 - 1), 1.5)));
      brush(g, B, (k) => wt * 0.85 * Math.pow(Math.sin(k * Math.PI), 0.5) + 0.12);
    } else brush(g, T, (k) => wt * (0.42 + 0.75 * Math.pow(Math.abs(k * 2 - 1), 1.6)) * (S === 'comic' ? 1.05 : 1));
    if (out > 0.05) {
      // Down over the lower lip, up over the upper one, or, between the two, at you: short.
      const up = st.tongueUp || 0, way = up > 0.5 ? -1 : 1, l = way * (5 + out * (up > 0.5 ? 10 : 15)) * Math.max(0.3, Math.abs(1 - 2 * up)), tw = Math.min(w * 0.33, 8.5), q = (st.tongueSide || 0) * 7, y = MOUTH_Y - open * (up > 0.5 ? 0.30 : 0.45);
      g.fillStyle = css(mono ? [176, 172, 178] : pencil ? [205, 172, 172] : up > 0.5 ? [222, 104, 112] : [236, 120, 124]); g.strokeStyle = css(ink); g.lineWidth = 1;
      g.beginPath(); g.moveTo(x0 - tw, y); g.bezierCurveTo(x0 - tw + q * 0.4, y - l * 0.7, x0 - tw * 0.95 + q, y - l, x0 + q, y - l); g.bezierCurveTo(x0 + tw * 0.95 + q, y - l, x0 + tw + q * 0.4, y - l * 0.7, x0 + tw, y); g.fill(); g.stroke();
      g.strokeStyle = css(ink, 0.35); g.beginPath(); g.moveTo(x0, y - l * 0.1); g.quadraticCurveTo(x0 + q * 0.4, y - l * 0.5, x0 + q * 0.8, y - l * 0.75); g.stroke();
    }
    // A smile folds the cheeks at its corners.
    for (const [sm, sd] of [[smL, 1], [smR, -1]]) if (sm > 0.35) {
      g.fillStyle = css(ink, 0.6 * smooth(0.35, 0.8, sm));
      const x = x0 + sd * w / 2, y = upY(sd);
      brush(g, curve(6, (t) => [x + sd * (1.1 + Math.sin(t * Math.PI) * 0.9), y + 2.6 - 5 * t]), (k) => 1.1 * Math.sin(k * Math.PI));
    }
    // The shadow under the lower lip.
    if (S !== 'paint') { g.fillStyle = css(ink, 0.35); const y = MOUTH_Y - open * 0.76 - full - 4.6; brush(g, curve(6, (t) => [x0 + (t - 0.5) * 7 * size, y - 0.6 * Math.sin(t * Math.PI)]), (k) => 0.9 * Math.sin(k * Math.PI)); }
    if (age > 0.6 || S === 'comic') for (const sd of [-1, 1]) {
      const k = smooth(0.55, 1, age) * 0.4 + 0.45 * clamp(sd > 0 ? smL : smR);
      g.fillStyle = css(ink, k);
      brush(g, curve(8, (t) => bez([sd * 13, -26], [sd * 18, -29], [sd * 21, -34], [sd * 21.5, -41])(t)), (t) => 1.1 * Math.sin(t * Math.PI));
    }
  }

  function nose(st) {
    const s = st.shape, sneer = (s('noseSneerLeft') + s('noseSneerRight')) / 2, y = -24.5 - 4 * age + sneer * 1.5, k = mix(0.75, 1.3, r.nose);
    if (S === 'comic') {
      g.fillStyle = css(ink, 0.9);
      for (const sd of [-1, 1]) brush(g, curve(8, bez([sd * 6.6 * k, y + 2.5], [sd * 8.6 * k, y - 0.5], [sd * 7 * k, y - 3.4], [sd * 3.4 * k, y - 2.6])), (t) => 1.7 * Math.sin(t * Math.PI));
      brush(g, curve(8, bez([4.0 * k, y + 20], [5.4 * k, y + 13], [4.4 * k, y + 8], [6.0 * k, y + 4])), (t) => 1.25 * Math.sin(t * Math.PI));
    } else {
      // A touch of shadow on the side away from the light, and a point.
      g.fillStyle = css(ink, S === 'paint' ? 0.55 : 0.62);
      brush(g, curve(6, bez([2.6 * k, y + 0.8], [2.2 * k, y - 0.8], [0.8 * k, y - 1.4], [-0.9 * k, y - 0.9])), (t) => (S === 'paint' ? 1.5 : 1.25) * Math.sin(t * Math.PI) * k);
      if (age > 0.45) { g.fillStyle = css(ink, 0.35); brush(g, curve(8, bez([3.4 * k, y + 17], [4.2 * k, y + 11], [3.4 * k, y + 7], [4.6 * k, y + 3])), (t) => 1.0 * Math.sin(t * Math.PI)); }
    }
    if (sneer > 0.3) { g.fillStyle = css(ink, 0.5 * sneer); for (const q of [-1, 0, 1]) brush(g, curve(4, (t) => [q * 4 + (t - 0.5) * 1.5, 1 - 6 * t]), (t) => 0.8 * Math.sin(t * Math.PI)); }
  }

  function marks(st) {
    const s = st.shape, warm = mono ? null : blend(blend(skin, [236, 74, 84], dark ? 0.42 : 0.55), [255, 90, 90], 0.1);
    const flush = (has('blush') ? 0.62 : S === 'paint' ? 0.42 : S === 'anime' ? 0.22 : 0.0) + 0.35 * clamp((s('mouthSmileLeft') + s('mouthSmileRight')) / 2) * (S === 'comic' ? 0.3 : 1);
    for (const sd of [-1, 1]) {
      const x = sd * 43, y = -21;
      if (warm && flush > 0.02) {
        g.save(); g.translate(x, y); g.scale(1.35, 1);
        const q = g.createRadialGradient(0, 0, 0, 0, 0, 12.5);
        q.addColorStop(0, css(warm, 0.62 * flush)); q.addColorStop(0.5, css(warm, 0.34 * flush)); q.addColorStop(1, css(warm, 0));
        g.fillStyle = q; g.fillRect(-13, -13, 26, 26); g.restore();
      }
      if (has('blush') && (S === 'anime' || mono || pencil)) {
        g.fillStyle = css(mono ? ink : blend(warm || ink, ink, 0.25), 0.55);
        for (let i = -1; i <= 1; i++) brush(g, curve(4, (t) => [x + i * 4.6 + (t - 0.5) * 3.4, y - 2.4 + t * 5]), (t) => 0.95 * Math.sin(t * Math.PI));
      }
      if (has('freckles')) {
        g.fillStyle = css(mono || pencil ? ink : blend(skin, [130, 60, 30], 0.6), 0.6);
        for (let i = 0; i < 11; i++) { const a = Math.sin(i * 12.9 + sd) * 43758.5, b = Math.sin(i * 78.2 + sd * 3) * 24634.6, fx = a - Math.floor(a), fy = b - Math.floor(b); g.beginPath(); g.ellipse(sd * (13 + fx * 36), -15 - fy * 13, 0.7 + fx * 0.35, 0.65 + fy * 0.3, 0, 0, 7); g.fill(); }
      }
      if (has('stars')) {
        g.fillStyle = mono ? css(ink) : S === 'comic' ? '#ffd23f' : '#ffc845';
        for (const [dx, dy, q] of [[0, 0, 4.2], [8.5, 4.5, 2.4], [7, -4.6, 1.8]]) { g.beginPath(); for (let i = 0; i < 10; i++) { const a = i * Math.PI / 5 + 0.3, l = i % 2 ? q * 0.45 : q; g.lineTo(x + sd * dx + Math.sin(a) * l, y + dy + Math.cos(a) * l); } g.closePath(); g.fill(); }
      }
    }
    if (has('mole')) { g.fillStyle = css(blend(ink, [70, 30, 20], 0.4), 0.9); g.beginPath(); g.ellipse(gap + 5, E.y - eh * 0.5 - 7, 1.25, 1.25, 0, 0, 7); g.fill(); }
    if (has('scar')) {
      g.strokeStyle = css(blend(skin, [170, 50, 50], 0.55)); if (mono || pencil) g.strokeStyle = css(ink);
      g.lineWidth = 1.7; g.lineCap = 'round'; g.beginPath(); g.moveTo(-gap - 7, 27); g.quadraticCurveTo(-gap + 1, 2, -gap - 2, -27); g.stroke();
      g.lineWidth = 0.9; for (const y of [21, -19]) { g.beginPath(); g.moveTo(-gap - 7, y + 1); g.lineTo(-gap + 2, y - 1.5); g.stroke(); }
    }
  }

  // A beard is painted: its strokes are hair, combed down.
  const BEARD = {
    stubble: [0.32, 1.0, 1], moustache: [1, 0, 1], goatee: [1, 0.36, 1], short: [0.82, 1.0, 1], full: [1, 1.0, 1],
  };
  let beard = null;
  function growBeard() {
    const k = BEARD[r.beard];
    if (!k) return null;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const b = c.getContext('2d');
    b.setTransform(size / FACE_BOX.size, 0, 0, -size / FACE_BOX.size, -FACE_BOX.x * size / FACE_BOX.size, FACE_BOX.y * size / FACE_BOX.size);
    const hair = blend(brow, rgb(r.hair), mono ? 0 : 0.5), col = r.beard === 'stubble' ? blend(skin, hair, mono ? 0.45 : 0.5) : hair;
    const reach = 80 * k[1];
    b.fillStyle = css(col, r.beard === 'stubble' ? 0.5 : 1);
    if (k[1]) {
      b.beginPath();
      const top = (x) => (Math.abs(x) < 25 ? mix(-52, -35, smooth(8, 25, Math.abs(x))) : mix(-35, 6, smooth(25, 78, Math.abs(x))));
      for (let x = -reach; x <= reach; x += 2) b.lineTo(x, k[1] < 1 ? mix(-51, -41, smooth(6, 20, Math.abs(x))) : top(x));
      b.lineTo(reach, -100); b.lineTo(-reach, -100); b.closePath(); b.fill();
    }
    // The moustache.
    b.beginPath(); b.moveTo(0, -31.5);
    for (const sd of [1, -1]) { const p = [[sd * 7, -30], [sd * 15, -34], [sd * (k[1] ? 24 : 20), k[1] ? -46 : -42], [sd * 13, -39.6], [sd * 4, -38.8], [0, -38]]; if (sd < 0) p.reverse(); (sd > 0 ? p : p.slice(1).concat([[0, -31.5]])).forEach((q) => b.lineTo(q[0], q[1])); }
    b.closePath(); b.fill();
    b.globalCompositeOperation = 'source-atop';
    b.strokeStyle = css(blend(col, mono ? [255, 255, 255] : [255, 230, 200], 0.22), 0.5); b.lineWidth = 0.7;
    for (let i = 0; i < 230; i++) { const a = Math.sin(i * 12.99) * 43758.5, q = Math.sin(i * 78.2) * 24634.6, x = (a - Math.floor(a) - 0.5) * 150, y = -30 - (q - Math.floor(q)) * 60; b.beginPath(); b.moveTo(x, y); b.quadraticCurveTo(x * 1.0, y - 3, x * 0.95, y - 6.5); b.stroke(); }
    b.strokeStyle = css(blend(col, ink, 0.6), 0.5);
    for (let i = 0; i < 170; i++) { const a = Math.sin(i * 45.1 + 2) * 43758.5, q = Math.sin(i * 17.7) * 24634.6, x = (a - Math.floor(a) - 0.5) * 150, y = -30 - (q - Math.floor(q)) * 60; b.beginPath(); b.moveTo(x, y); b.quadraticCurveTo(x, y - 3, x * 0.95, y - 6); b.stroke(); }
    return c;
  }

  return {
    canvas,
    draw(st) {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, size, size);
      if (beard === null) beard = growBeard() || false;
      const k = size / FACE_BOX.size;
      if (beard) g.drawImage(beard, 0, 0);
      g.setTransform(k, 0, 0, -k, -FACE_BOX.x * k, FACE_BOX.y * k);
      g.lineJoin = 'round';
      marks(st);
      nose(st);
      mouth(st);
      for (const side of [1, -1]) eye(side, st);
      for (const side of [1, -1]) eyebrow(side, st);
    },
  };
}
