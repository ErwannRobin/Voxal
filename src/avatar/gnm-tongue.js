// The tongue that is out, on the 3D heads (gnm-head.js). GNM's own lies in the
// mouth and its shape for "out" points at the camera, where neither its length nor
// its movement shows, and it has the dull surface of the mouth's inside. This one is
// a body of its own: laid from the back of the mouth over a lip and down, up or to a
// side, rounded, with a groove in the middle, and wet.
//
// Everything is in metres, in the head's own space, on a head of average size.
import * as THREE from '../assets/three/three.min.js';

const ROWS = 30, AROUND = 30;            // of its surface
const JUST = 0.45;                       // tongueOut of a tongue that is just out
const SHORT = 0.017, LONG = 0.043;       // how much of it is past the lip then, and all the way out
const LONG_UP = 0.031;                   // upward: the nose is in the way
const WIDE = 0.0165, SNUG = 0.68;        // half its width, and at most this much of half the mouth
const TOP = 0.0040, UNDER = 0.0044;      // its thickness above and below its middle line
const BEND = 0.0115, HANG = 1.30, HANG_UP = 1.12;   // the curve over a lip, and how far it turns there (radians)
const LIFT = 0.28;                       // how much of that the tip takes back
const LEAN = 1.0, TURN = 0.55;           // fully to a side: the angle of its tip, and how far it is turned there in the mouth
const INSIDE = 0.034;                    // how far behind the lips it begins
const PRINT = 0.060;                     // the length its picture covers
const PX = 256;

const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const mix = (a, b, k) => a + (b - a) * k;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const bell = (x, w) => Math.exp(-(x * x) / (w * w));
const super2 = (v) => Math.sign(v) * Math.abs(v) ** 0.82;     // a cross-section a little fuller than an ellipse

// The vertices of the mouth it needs, on the template: the lower lip's highest and
// foremost ones in the middle, the upper lip's lowest and foremost, and the corners.
function findMouth(m, skin) {
  const a = m.a, jaw = new Float32Array(m.vertices), [, from, count] = m.shapeByName.get('jaw_drop');
  for (let i = from; i < from + count; i++) jaw[a.shapeIndex[i]] = a.shapeDelta[i * 3 + 1];
  const least = jaw.reduce((q, v) => Math.min(q, v), 0);
  const P = (i, x) => a.position[i * 3 + x], lower = [], upper = [], red = [];
  for (let i = 0; i < m.vertices; i++) {
    if (a.cls[i] !== skin || a.aux[i] <= 100) continue;
    red.push(i);
    if (Math.abs(P(i, 0) * m.positionScale) < 0.004) (jaw[i] < least * 0.4 ? lower : upper).push(i);
  }
  const most = (list, f) => list.reduce((q, i) => f(i) > f(q) ? i : q);
  return {
    lowerTop: most(lower, (i) => P(i, 1)), lowerFront: most(lower, (i) => P(i, 2)),
    upperLow: most(upper, (i) => -P(i, 1)), upperFront: most(upper, (i) => P(i, 2)),
    left: most(red, (i) => P(i, 0)), right: most(red, (i) => -P(i, 0)),
  };
}

// What is printed on it: how much of its colour each point keeps, and how high it
// stands. Across: once around, the middle of the top in the middle; down: from the tip.
let prints = null;
function printed() {
  if (prints) return prints;
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const high = new Float32Array(PX * PX), colour = new Uint8ClampedArray(PX * PX * 4), relief = new Uint8ClampedArray(PX * PX * 4), red = new Float32Array(PX * PX);
  const dot = (u, v, r, put) => {
    for (let y = Math.max(0, Math.floor(v - r * 2)); y < Math.min(PX, v + r * 2); y++) for (let x = Math.floor(u - r * 2); x < u + r * 2; x++) put(y * PX + ((x + PX) % PX), bell(Math.hypot(x - u, y - v), r));
  };
  // Close, fine grain all over the top; larger red buds, more of them near the tip and the edges.
  for (let i = 0; i < 5200; i++) dot(PX * (0.27 + 0.46 * random()), PX * random(), 1.1 + 0.7 * random(), (at, k) => { high[at] = Math.max(high[at], 0.45 * k); });
  for (let i = 0; i < 230; i++) {
    const u = 0.27 + 0.46 * random(), v = random() ** 1.7, edge = Math.abs(u - 0.5) / 0.23;
    if (random() < 0.25 + 0.75 * Math.max(edge ** 2, 1 - v * 2.2)) dot(PX * u, PX * v, 1.9 + 0.9 * random(), (at, k) => { high[at] = Math.max(high[at], 0.9 * k); red[at] = Math.max(red[at], k); });
  }
  for (let y = 0; y < PX; y++) for (let x = 0; x < PX; x++) {
    const at = y * PX + x, u = (x + 0.5) / PX, v = (y + 0.5) / PX, across = Math.sin((u - 0.5) * 2 * Math.PI), top = smooth(-0.15, 0.25, Math.cos((u - 0.5) * 2 * Math.PI));
    const groove = top * bell(across, 0.09) * smooth(0.10, 0.26, v), coat = top * bell(across, 0.62) * smooth(0.12, 0.55, v);
    // Underneath: smooth, redder, two veins and the fold between them.
    const vein = (1 - top) * (bell(Math.abs(across) - 0.40 + 0.22 * (1 - v) + 0.04 * Math.sin(v * 17), 0.10) * 0.45 * smooth(0.10, 0.3, v)), fold = (1 - top) * bell(across, 0.07) * smooth(0.2, 0.4, v);
    const shade = 0.90 + 0.06 * (1 - top) + 0.05 * coat - 0.24 * groove + 0.05 * fold;
    colour[at * 4] = 255 * (shade + 0.05 * red[at] - 0.16 * vein);
    colour[at * 4 + 1] = 255 * (shade + 0.05 * coat - 0.10 * red[at] * top - 0.03 * (1 - top) - 0.16 * vein + 0.10 * fold);
    colour[at * 4 + 2] = 255 * (shade + 0.03 * coat - 0.08 * red[at] * top - 0.02 * (1 - top) - 0.04 * vein + 0.08 * fold);
    relief[at * 4] = relief[at * 4 + 1] = relief[at * 4 + 2] = 255 * clamp(0.45 + 0.42 * high[at] * top - 0.40 * groove + 0.25 * vein, 0, 1);
    colour[at * 4 + 3] = relief[at * 4 + 3] = 255;
  }
  const canvasOf = (data) => { const c = document.createElement('canvas'); c.width = c.height = PX; c.getContext('2d').putImageData(new ImageData(data, PX, PX), 0, 0); return c; };
  return (prints = { colour: canvasOf(colour), relief: canvasOf(relief) });
}

// m: the parsed head; skin: its class of skin; size: this head's, 1 = average;
// colour: of the tongue; o: { shadows, drawn: a drawing's materials (photo-look.js) or
// null, line: the wireframe's colour or null, stone: colour only }
// → { root, move(pos, turn, out, side, up), dispose() }
export function createTongue(m, skin, size, colour, o) {
  const mouth = m.mouth || (m.mouth = findMouth(m, skin));
  const root = new THREE.Group(), trash = [], own = (x) => { trash.push(x); return x; };
  root.matrixAutoUpdate = false; root.visible = false;

  // Its surface: rows from the back to the tip, each once around (the last column
  // stands on the first: the picture's seam, underneath).
  const across = AROUND + 1, n = (ROWS + 1) * across;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), uv = new Float32Array(n * 2), tint = new Float32Array(n * 3), index = [];
  for (let i = 0; i < ROWS; i++) for (let j = 0; j < AROUND; j++) {
    const a = i * across + j, b = a + across;
    index.push(a, b, a + 1, a + 1, b, b + 1);
  }
  const round = Array.from({ length: across }, (_, j) => { const w = (j / AROUND) * 2 * Math.PI; return [-super2(Math.sin(w)), -super2(Math.cos(w)), j / AROUND]; });
  const geo = own(new THREE.BufferGeometry());
  const live = (name, data, k) => { const at = new THREE.BufferAttribute(data, k).setUsage(THREE.DynamicDrawUsage); geo.setAttribute(name, at); return at; };
  const attrs = [live('position', pos, 3), live('normal', nor, 3), live('uv', uv, 2), live('color', tint, 3)];
  geo.setIndex(index);
  const base = new THREE.Color(colour);
  let stuff;
  if (o.line) stuff = new THREE.MeshBasicMaterial({ color: base });
  else if (o.drawn) stuff = o.drawn.stuff({ color: base, vertexColors: true, shade: 0.6 });
  else {
    const { colour: print, relief } = printed(), texture = (c, srgb) => { const t = own(new THREE.CanvasTexture(c)); if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.wrapS = THREE.RepeatWrapping; t.flipY = false; t.anisotropy = 4; return t; };
    stuff = new THREE.MeshPhysicalMaterial({
      color: base, vertexColors: true, roughness: o.stone ? 0.55 : 0.40, clearcoat: o.stone ? 0 : 0.42, clearcoatRoughness: 0.32,
      ...(o.stone ? {} : { map: texture(print, false), bumpMap: texture(relief, false), bumpScale: 0.9 }),
    });
  }
  // No lamp glints on it in the dark of the mouth.
  if (stuff.isMeshPhysicalMaterial) stuff.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n{ float wet = smoothstep(0.45, 1.0, vColor.r); reflectedLight.directSpecular *= wet; reflectedLight.indirectSpecular *= wet;\n#ifdef USE_CLEARCOAT\nclearcoatSpecularDirect *= wet; clearcoatSpecularIndirect *= wet;\n#endif\n}'); };
  const mesh = new THREE.Mesh(geo, own(stuff));
  mesh.frustumCulled = false;
  mesh.castShadow = mesh.receiveShadow = !!o.shadows;
  root.add(mesh);
  if (o.drawn && o.drawn.hull) { const edge = new THREE.Mesh(geo, own(o.drawn.hull({ wide: 0.8 }))); edge.frustumCulled = false; root.add(edge); }
  if (o.line) { const net = new THREE.Mesh(geo, own(new THREE.MeshBasicMaterial({ color: o.line, wireframe: true, transparent: true, opacity: 0.55 }))); net.frustumCulled = false; net.scale.setScalar(1.0005); root.add(net); }

  return {
    root,
    // pos0: the head's vertices with this expression, before the head turns; turn: that turn.
    // out: 0-1; side: -1 to 1, the subject's left is 1; up: 0 it hangs, 0.5 straight at you, 1 upward
    move(pos0, turn, out, side, up) {
      root.visible = out > 0.02;
      if (!root.visible) return;
      root.matrix.copy(turn); root.matrixWorldNeedsUpdate = true;
      const Y = (i) => pos0[i * 3 + 1], Z = (i) => pos0[i * 3 + 2];
      const open = Math.max(0, Y(mouth.upperLow) - Y(mouth.lowerTop));
      const half = Math.min(WIDE * size, SNUG * Math.abs(pos0[mouth.left * 3] - pos0[mouth.right * 3]) / 2);
      const far = Math.min(1, Math.max(0, out - JUST) / (1 - JUST)), started = Math.min(1, out / JUST);
      const length = size * mix(-0.012, mix(SHORT, mix(LONG, LONG_UP, up), far), started);
      // Where it leaves the mouth: on the lower lip, or under the upper one.
      const low = Y(mouth.lowerTop) + Math.min(UNDER * size, open * 0.5), high = Y(mouth.upperLow) - Math.min(TOP * size, open * 0.5);
      const bend = BEND * size, exit = [side * 0.005 * size, mix(low, high, up), mix(Z(mouth.lowerFront) + UNDER * size * 0.8, Z(mouth.upperFront) + TOP * size, up) - bend];
      const back = INSIDE * size, total = back + length;
      // Which way it bends, across the picture, and how far. It also rolls, so that
      // its top is what is seen when it hangs to a side, and its underside when it is up.
      const lean = side * LEAN, dx = Math.sin(lean), dy = -Math.cos(lean) * (1 - 2 * up), strong = Math.min(1, Math.hypot(dx, dy)), ex = strong > 1e-4 ? dx / Math.hypot(dx, dy) : 0, ey = strong > 1e-4 ? dy / Math.hypot(dx, dy) : -1;
      const most = strong * mix(HANG, HANG_UP, up), roll = 0.72 * lean * (1 - 2 * up);
      const tipLong = Math.min(half * mix(1.5, 1.75, up), total * 0.6);
      // One to a side comes out past that corner of the mouth, already turned.
      const yaw = (d) => side * TURN * (1 - smooth(0, 0.016 * size, d)), facing = ([a, b, c], r) => [a * Math.cos(r) + c * Math.sin(r), b, c * Math.cos(r) - a * Math.sin(r)];
      let x = 0, y = 0, z = 0, reached = 0;
      const bodyRows = Math.round(ROWS * 0.62);
      for (let i = 0; i <= ROWS; i++) {
        // Even steps, then closer and closer to the tip, which is a dome.
        const cap = i <= bodyRows ? 0 : (i - bodyRows) / (ROWS - bodyRows), to = i <= bodyRows ? (total - tipLong) * i / bodyRows : total - tipLong * (1 - Math.sin(cap * Math.PI / 2));
        const e = to - back, turnAt = (d) => d <= 0 ? 0 : most * (Math.min(1, d / (bend * HANG)) - LIFT * smooth(bend * HANG, bend * HANG + 0.03 * size, d));
        if (e <= 0) {
          // In the mouth: from the back up to the lips.
          const f = to / back;
          x = exit[0] - 0.6 * Math.sin(side * TURN) * back * (1 - f); y = exit[1] - 0.006 * size * (1 - f) * (1 - f); z = exit[2] + e;
        } else {
          if (reached === 0) { x = exit[0]; y = exit[1]; z = exit[2]; }
          const steps = 3, d = (e - reached) / steps;
          for (let q = 0; q < steps; q++) { const at = reached + (q + 0.5) * d, t = turnAt(at), r = yaw(at), a = Math.sin(t) * ex, b = Math.cos(t); x += (a * Math.cos(r) + b * Math.sin(r)) * d; y += Math.sin(t) * ey * d; z += (b * Math.cos(r) - a * Math.sin(r)) * d; }
          reached = e;
        }
        const t = turnAt(e), c = Math.cos(t), v = Math.sin(t), tau = most > 1e-4 ? roll * t / most * strong : 0, ct = Math.cos(tau), st = Math.sin(tau);
        // Its width and its thickness there: the axes at the lips, carried along the bend, then rolled.
        const wx = [ex * ex * c + ey * ey, ex * ey * c - ex * ey, -ex * v], hx = [ex * ey * c - ex * ey, ey * ey * c + ex * ex, -ey * v];
        const W = facing([0, 1, 2].map((k) => wx[k] * ct + hx[k] * st), yaw(e)), H = facing([0, 1, 2].map((k) => hx[k] * ct - wx[k] * st), yaw(e));
        const left = total - to, dome = left < tipLong ? Math.sqrt(Math.max(0, 1 - (1 - left / tipLong) ** 2)) : 1;
        const swell = mix(0.86, 1.04, smooth(-0.002 * size, 0.012 * size, e)) - 0.12 * smooth(0.012 * size, 0.045 * size, e) - 0.08 * up * smooth(0, 0.02 * size, e), width = half * swell * (1 - 0.14 * Math.abs(side)) * dome ** 0.92;
        const thin = mix(0.72, 1, smooth(0, 0.03 * size, left)) * dome ** 0.8, sag = -0.0046 * size * smooth(-0.010 * size, 0, e) * (1 - smooth(0.004 * size, 0.018 * size, e)), spoon = 0.0014 * size * smooth(0, 0.01 * size, left) * smooth(0.006 * size, 0.02 * size, e), groove = 0.0011 * size * smooth(0.006 * size, 0.018 * size, left);
        // On the lip its edges give way (sag), further out they curl up a little (spoon).
        // Dark at the back of the mouth, in the light past the lips.
        const lit = mix(0.24, 1, smooth(-0.016 * size, 0.004 * size, e));
        for (let j = 0; j < across; j++) {
          const at = i * across + j, [a, b, u] = round[j], w = a * width;
          const h = (b > 0 ? b * TOP : b * UNDER) * size * thin + spoon * a * a + (up > 0.5 ? -1 : 1) * sag * Math.abs(a) ** 3 * Math.abs(1 - 2 * up) - (b > 0 ? groove * bell(a, 0.22) : 0);
          for (let k = 0; k < 3; k++) pos[at * 3 + k] = [x, y, z][k] + W[k] * w + H[k] * h;
          uv[at * 2] = u; uv[at * 2 + 1] = Math.min(1, left / (PRINT * size));
          const deep = o.drawn || o.line ? 1 - 0.35 * (b > 0 ? bell(a, 0.13) * smooth(0.007 * size, 0.014 * size, left) : 0) : 1;
          const glow = lit * deep * (b < 0 ? 1 + 0.25 * up : 1);     // its underside looks away from the lamp
          tint[at * 3] = glow; tint[at * 3 + 1] = tint[at * 3 + 2] = glow * lit ** 0.3;
        }
      }
      nor.fill(0);
      for (let q = 0; q < index.length; q += 3) {
        const A = index[q] * 3, B = index[q + 1] * 3, C = index[q + 2] * 3;
        const ax = pos[B] - pos[A], ay = pos[B + 1] - pos[A + 1], az = pos[B + 2] - pos[A + 2], bx = pos[C] - pos[A], by = pos[C + 1] - pos[A + 1], bz = pos[C + 2] - pos[A + 2];
        const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
        for (const p of [A, B, C]) { nor[p] += nx; nor[p + 1] += ny; nor[p + 2] += nz; }
      }
      for (let i = 0; i <= ROWS; i++) for (let k = 0; k < 3; k++) { const a = (i * across) * 3 + k, b = a + AROUND * 3; nor[a] = nor[b] = nor[a] + nor[b]; }
      // The very tip is one point: it looks where the tongue goes.
      for (let k = 0; k < 3; k++) { let sum = 0; for (let j = 0; j < AROUND; j++) sum += nor[((ROWS - 1) * across + j) * 3 + k]; for (let j = 0; j < across; j++) nor[(ROWS * across + j) * 3 + k] = sum; }
      for (let i = 0; i < n * 3; i += 3) { const l = Math.hypot(nor[i], nor[i + 1], nor[i + 2]) || 1; nor[i] /= l; nor[i + 1] /= l; nor[i + 2] /= l; }
      attrs.forEach((x2) => { x2.needsUpdate = true; });
    },
    dispose() { trash.forEach((x2) => x2.dispose()); },
  };
}
