// Somebody made up, for the tests of the avatar that looks like its sender
// (docs/avatar-lookalike.md): drawn on a canvas, with the landmarks a tracker
// would give and a hair mask, so no tracker, model or photo is needed.
//
// A page function: page.evaluate(lookalikeHelpers). Then, in the page:
//   lookalike.traits(over) → traits;  lookalike.text(over) → as on the wire
//   lookalike.shoot(ctx, who, dx) → landmarks    draws `who` on 640x480
//     who: { seed, skin, hair, long, glasses, beard }
//   lookalike.segment(canvas) → what createHairSegmenter().segment() gives
export async function lookalikeHelpers() {
  const wire = await import('/avatar/traits.js');
  const { MIDDLE, SIDES, EYE, EYE_Y } = wire;
  const traits = (over = {}) => ({
    skin: [214, 164, 136], hair: [92, 48, 26], brow: [70, 40, 26], iris: [84, 110, 84], lips: [176, 92, 86], shirt: [60, 90, 160], frame: [32, 34, 44],
    face: Array(MIDDLE.length + 2 * SIDES.length).fill(0), reach: [0, 1.05, 1.15, 1.35, 1.45, 1.5, 1.5, 1.5, 1.45, 1.35, 1.15, 1.05, 0], line: [0.35, 0.65, 0.72, 0.78, 0.82, 0.7, 0.35],
    long: [0, 0], wide: [1, 1], curl: [0], beard: [0, 0, 0, 0], browSize: [1], glasses: [0], lens: [0.33], rim: [0.5], lids: [0.1, 0.1], ...over
  });

  const E = 100, X = 320, Y = 200;     // px between the outer eye corners, and where their middle is
  // Everyone's points: the known ones where the plain 3D head has them, the
  // others anywhere on the face, always the same.
  const points = Array.from({ length: 478 }, (_, i) => { const a = i * 2.4, r = Math.sqrt((i % 97) / 97); return [Math.cos(a) * r * 0.75, 0.1 - Math.sin(a) * r * 0.85, -0.3 * (1 - r * r)]; });
  MIDDLE.forEach(([i, , y]) => { points[i] = [0, (EYE_Y - y) / EYE, -0.35]; });
  SIDES.forEach(([l, r, x, y]) => { points[l] = [x / EYE, (EYE_Y - y) / EYE, -0.1]; points[r] = [-x / EYE, (EYE_Y - y) / EYE, -0.1]; });
  Object.entries({ 50: [-0.48, 0.45], 280: [0.48, 0.45], 205: [-0.4, 0.5], 425: [0.4, 0.5], 151: [0, -0.42], 9: [0, -0.2], 98: [-0.15, 0.45], 327: [0.15, 0.45], 40: [-0.12, 0.66], 270: [0.12, 0.66],
    468: [-0.345, 0], 469: [-0.285, 0], 473: [0.345, 0], 474: [0.405, 0] }).forEach(([i, p]) => { points[i] = [...p, -0.2]; });

  function shoot(g, who, dx = 0) {
    const css = (c) => `rgb(${c})`, at = (x, y) => [X + dx + x * E, Y + y * E], skin = who.skin || [214, 164, 136], dark = who.hair || [70, 40, 30];
    const oval = (x, y, rx, ry, c) => { g.fillStyle = css(c); g.beginPath(); g.ellipse(...at(x, y), rx * E, ry * E, 0, 0, 7); g.fill(); };
    const box = (x, y, w, h, c) => { g.fillStyle = css(c); g.fillRect(...at(x, y), w * E, h * E); };
    g.fillStyle = '#00ff00'; g.fillRect(0, 0, 640, 480);
    g.fillStyle = '#fff'; g.fillRect(0, 0, 640, 60);       // something white, as in most rooms
    if (who.long) box(-1.15, -0.3, 2.3, 2.3, dark);
    box(-1.4, 1.9, 2.8, 2, [60, 90, 160]);
    box(-0.4, 0.5, 0.8, 1.6, skin);
    oval(0, -0.35, 1.1, 1.05, dark);
    oval(0, 0.25, 0.85, 1.02, skin);
    // A face of one's own, for the check of who it is.
    for (let i = 0; i < 8; i++) oval(0.62 * Math.cos(i * 2.1 + who.seed * 1.3), 0.25 + 0.62 * Math.sin(i * 1.7 + who.seed * 2.9), 0.13, 0.13, skin.map((v) => v * 0.6));
    oval(-0.48, 0.45, 0.13, 0.13, skin); oval(0.48, 0.45, 0.13, 0.13, skin);
    if (who.beard) { oval(0, 0.95, 0.68, 0.42, dark.map((v) => v * 0.98 + 3)); box(-0.3, 0.52, 0.6, 0.12, dark.map((v) => v * 0.98 + 3)); }
    oval(0, 0.76, 0.28, 0.08, [176, 92, 86]);
    for (const s of [-1, 1]) {
      oval(s * 0.345, 0, 0.15, 0.06, [240, 240, 240]); oval(s * 0.345, 0, 0.06, 0.06, [84, 110, 84]);
      box(s * 0.4 - 0.22, -0.34, 0.44, 0.06, dark.map((v) => v * 0.98 + 3));
    }
    if (who.glasses) {
      g.strokeStyle = '#101010'; g.lineWidth = 3; g.beginPath();
      for (const s of [-1, 1]) { const [x, y] = at(s * 0.36, 0.05); g.moveTo(x + 0.27 * E, y); g.ellipse(x, y, 0.27 * E, 0.24 * E, 0, 0, 7); g.moveTo(...at(s * 0.63, 0)); g.lineTo(...at(s * 0.85, 0)); }
      g.moveTo(...at(-0.1, -0.02)); g.lineTo(...at(0.1, -0.02)); g.stroke();
    }
    return points.map(([x, y, z]) => { const p = at(x, y); return { x: p[0] / 640, y: p[1] / 480, z: z * E / 640 }; });
  }

  // Hair is what is exactly the colour of somebody's hair.
  async function segment(canvas) {
    const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data, c = window.lookalike.hair;
    return Float32Array.from({ length: px.length / 4 }, (_, i) => Math.abs(px[4 * i] - c[0]) + Math.abs(px[4 * i + 1] - c[1]) + Math.abs(px[4 * i + 2] - c[2]) < 4 ? 1 : 0);
  }
  window.lookalike = { wire, traits, text: (over) => wire.encodeTraits(traits(over)), shoot, segment, hair: [70, 40, 30] };
}
