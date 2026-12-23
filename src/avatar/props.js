// What an avatar wears on its head: glasses, a headset, cat ears, a bow...
// Solids at rest, in metres, made to the head they sit on. Shared by both
// kinds of head.
import * as THREE from '../assets/three/three.min.js';
import { mix, outside, gradient, smooth } from './shape.js';
import { sheet } from './wear.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

function merge(list) {
  const pos = [], nor = [], index = [];
  for (const g of list) {
    const p = g.attributes.position, n = g.attributes.normal, base = pos.length / 3;
    for (let i = 0; i < p.count; i++) { pos.push(p.getX(i), p.getY(i), p.getZ(i)); nor.push(n.getX(i), n.getY(i), n.getZ(i)); }
    const ix = g.index;
    if (ix) for (let i = 0; i < ix.count; i++) index.push(base + ix.getX(i)); else for (let i = 0; i < p.count; i++) index.push(base + i);
    g.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nor), 3));
  g.setIndex(index);
  return g;
}
const tube = (pts, r, closed = false, seg = 40, round = 8) => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, closed, 'centripetal'), seg, r, round, closed);
const ball = (at, rx, ry = rx, rz = rx, m = null) => { const g = new THREE.SphereGeometry(1, 20, 14); g.scale(rx, ry, rz); if (m) g.applyMatrix4(m); g.translate(...at); return g; };

// Half width and height of a lens, and how square it is.
const LENS = { round: [0.0235, 0.0225, 2], square: [0.0265, 0.0185, 4.2], half: [0.0260, 0.0175, 3.2], big: [0.0300, 0.0265, 2.7], shades: [0.0295, 0.0210, 3.4] };

function glasses(r, { field, eyes, big = 1 }) {
  const [w0, h0, pow] = LENS[r.glasses], w = w0 * big, h = h0 * big, out = [], rim = r.glasses === 'shades' ? 0.0022 : r.glasses === 'big' ? 0.0021 : 0.00155;
  // Clear of the brow and the nose.
  let front = 0;
  for (const x of [0.012, eyes[0] - w * 0.7, eyes[0], eyes[0] + w * 0.6]) for (const y of [-0.6, 0, 0.7]) front = Math.max(front, outside(field, [x, eyes[1] + y * h, 0], [0, 0, 1], 0.16));
  front += 0.0045;
  const bend = (x) => front - Math.pow(Math.max(0, Math.abs(x) - 0.012), 2) * 3.4;
  const ring = (s, k = 1) => Array.from({ length: 28 }, (_, i) => { const a = i / 28 * 2 * Math.PI, c = Math.cos(a), q = Math.sin(a), l = Math.pow(Math.pow(Math.abs(c), pow) + Math.pow(Math.abs(q), pow), -1 / pow), x = s * eyes[0] + c * l * w * k; return V(x, eyes[1] + q * l * h * k - 0.001, bend(x)); });
  const frame = [];
  for (const s of [1, -1]) {
    const loop = ring(s);
    if (r.glasses === 'half') frame.push(tube(loop.slice(27).concat(loop.slice(0, 16)), rim * 1.25, false, 40)); else frame.push(tube(loop, rim, true, 64));
    const x1 = s * (eyes[0] + w), y = eyes[1] + h * 0.42, ear = outside(field, [0, y, -0.004], [s, 0, 0], 0.13) + 0.004;
    frame.push(tube([V(x1 - s * 0.001, y, bend(x1)), V(s * (Math.abs(x1) + 0.0065), y + 0.0006, bend(x1) - 0.004), V(s * Math.max(ear, Math.abs(x1) + 0.006), y, 0.045), V(s * ear, y - 0.001, -0.002), V(s * (ear - 0.001), y - 0.014, -0.018)], rim * 1.1, false, 40));
    const m = ring(s, 0.985), lens = [m, m.map((p) => p.clone().lerp(V(s * eyes[0], eyes[1], bend(eyes[0]) + 0.0016), 0.5)), m.map(() => V(s * eyes[0], eyes[1], bend(eyes[0]) + 0.0022))].map((row) => row.map((p) => [p.x, p.y, p.z]));
    out.push({ geo: sheet(lens, true), colour: r.glasses === 'shades' ? '#17171f' : '#dff1ff', glass: r.glasses === 'shades' ? 0.86 : 0.07 });
  }
  const x0 = eyes[0] - w * 0.96, y0 = eyes[1] + h * 0.30;
  frame.push(tube([V(-x0, y0, bend(x0)), V(-x0 * 0.4, y0 + 0.0035, bend(0) + 0.0012), V(x0 * 0.4, y0 + 0.0035, bend(0) + 0.0012), V(x0, y0, bend(x0))], rim, false, 14));
  out.push({ geo: merge(frame), colour: r.frame, thin: true });
  return out;
}

export function props(r, on) {
  const out = [], { skull, mid } = on;
  if (r.glasses !== 'none') out.push(...glasses(r, on));
  // A place on the hair, in a direction from the middle of the skull.
  const at = (x, y, z, off, over = on.cover) => { const l = Math.hypot(x, y, z), d = [x / l, y / l, z / l], q = outside(skull, mid, d, 0.2) + (over ? over(d) : 0) + off; return [mid[0] + d[0] * q, mid[1] + d[1] * q, mid[2] + d[2] * q]; };
  const place = (g, p, up, ahead = [0, 0, 1]) => { const m = new THREE.Matrix4(), y = V(...up).normalize(), z = V(...ahead); z.addScaledVector(y, -z.dot(y)).normalize(); m.makeBasis(V().crossVectors(y, z), y, z).setPosition(...p); g.applyMatrix4(m); return g; };
  const c = r.frame, c2 = r.wear2;
  switch (r.extra) {
    case 'headset': {
      // It rests on the hair above and presses it down at the sides.
      const band = Array.from({ length: 25 }, (_, i) => { const a = (i / 24 - 0.5) * 2 * 1.72, k = Math.cos(a); return V(...at(Math.sin(a), k, 0.02, 0.0045, (d) => mix(0.009, Math.max(0.009, on.cover(d) * 0.85), smooth(0.15, 0.95, k)))); });
      const arc = band.map((p) => [p.x, p.y, p.z]);
      const rows = [[-0.011, 0], [-0.0105, 0.0042], [0.0105, 0.0042], [0.011, 0], [0.0105, -0.002], [-0.0105, -0.002], [-0.011, 0]].map(([dz, o]) => arc.map(([x, y, z]) => { const l = Math.hypot(x, y - 0.3) || 1; return [x + x / l * o, y + (y - 0.3) / l * o, z + dz]; }));
      out.push({ geo: sheet(rows), colour: c2 });
      const cups = [], pads = [], lamp = [];
      for (const s of [1, -1]) {
        const x = outside(on.field, [0, 0.279, -0.002], [s, 0, 0], 0.14) + 0.010, turn = new THREE.Matrix4().makeRotationZ(Math.PI / 2);
        const pad = new THREE.TorusGeometry(0.0235, 0.0090, 12, 32); pad.applyMatrix4(new THREE.Matrix4().makeRotationY(Math.PI / 2)); pad.scale(1, 1.18, 1); pad.translate(s * x, 0.279, -0.002); pads.push(pad);
        const cup = new THREE.CylinderGeometry(0.0235, 0.0285, 0.017, 32, 1); cup.applyMatrix4(turn); if (s > 0) cup.rotateY(Math.PI); cup.scale(1, 1.18, 1); cup.translate(s * (x + 0.0135), 0.279, -0.002); cups.push(cup);
        const light = new THREE.TorusGeometry(0.0150, 0.0016, 8, 30); light.applyMatrix4(new THREE.Matrix4().makeRotationY(Math.PI / 2)); light.scale(1, 1.18, 1); light.translate(s * (x + 0.0222), 0.279, -0.002); lamp.push(light);
      }
      out.push({ geo: merge(cups), colour: c2 }, { geo: merge(pads), colour: '#24242c', dull: true }, { geo: merge(lamp), colour: c, bare: true });
      // The microphone, on the side away from the light.
      const x = outside(on.field, [0, 0.279, -0.002], [1, 0, 0], 0.14) + 0.016, chin = outside(on.field, [0, 0.232, 0], [0.55, 0, 1].map((q) => q / 1.1413), 0.17) + 0.020;
      const tip = V(0.55 / 1.1413 * chin, 0.231, chin / 1.1413);
      out.push({ geo: merge([tube([V(x + 0.006, 0.268, 0.004), V(x + 0.004, 0.247, 0.026), V(x * 0.90, 0.235, 0.056), tip], 0.0019, false, 30), ball([tip.x, tip.y, tip.z], 0.0066, 0.0056, 0.0056)]), colour: '#24242c' });
      break;
    }
    case 'catears':
      for (const s of [1, -1]) {
        const p = at(s * 0.60, 0.80, 0.12, -0.006), up = [s * 0.42, 1, 0.02];
        const shell = (k, dz) => { const rows = []; for (let j = 0; j <= 10; j++) { const t = j / 10, w = 0.0275 * k * Math.pow(1 - t, 0.72), row = []; for (let i = 0; i <= 14; i++) { const a = i / 14 * Math.PI * 2; row.push([Math.cos(a) * w, t * 0.050 * k, (Math.sin(a) > 0 ? -0.35 : 0.42) * Math.sin(a) * w * (Math.sin(a) > 0 ? 1 : -1) * -1 + dz - t * 0.004]); } rows.push(row); } return sheet(rows); };
        out.push({ geo: place(shell(1, 0), p, up), colour: r.hair, dull: true }, { geo: place(shell(0.68, 0.0085), [p[0], p[1] + 0.003, p[2]], up), colour: '#f3b0b4', dull: true, bare: true });
      }
      break;
    case 'bow': {
      const p = at(-0.66, 0.72, 0.42, 0.005), loops = [];
      for (const s of [1, -1]) { const rows = []; for (let j = 0; j <= 12; j++) { const t = j / 12, w = 0.0035 + 0.0165 * Math.sin(Math.pow(t, 0.8) * Math.PI * 0.62), row = []; for (let i = 0; i <= 16; i++) { const a = i / 16 * 2 * Math.PI; row.push([s * t * 0.034, Math.sin(a) * w, Math.cos(a) * w * 0.42 * Math.sin(Math.min(1, t * 1.1) * Math.PI * 0.9 + 0.1)]); } rows.push(row); } loops.push(sheet(rows)); }
      const knot = ball([0, 0, 0.001], 0.0062, 0.0078, 0.0062);
      out.push({ geo: place(merge([...loops, knot]), p, [-0.42, 1, 0], [-0.40, 0.30, 1]), colour: c });
      break;
    }
    case 'flowers':
      [[-0.80, 0.62, 0.36, 1], [-0.95, 0.34, 0.34, 0.78], [-0.60, 0.88, 0.30, 0.70]].forEach(([x, y, z, k], n) => {
        const p = at(x, y, z, 0.002), N = gradient(skull, ...p), petals = [];
        for (let i = 0; i < 5; i++) { const a = i * 1.2566 + n; petals.push(ball([Math.cos(a) * 0.0105 * k, 0, Math.sin(a) * 0.0105 * k], 0.0088 * k, 0.0030 * k, 0.0088 * k)); }
        out.push({ geo: place(merge(petals), p, N), colour: n === 1 ? c : c2, dull: true }, { geo: place(ball([0, 0.0022 * k, 0], 0.0052 * k, 0.0034 * k, 0.0052 * k), p, N), colour: '#ffc94d', dull: true, bare: true });
      });
      break;
    case 'horns':
      for (const s of [1, -1]) {
        const p = at(s * 0.52, 0.80, 0.42, -0.008), rows = [];
        for (let j = 0; j <= 16; j++) { const t = j / 16, R = 0.0105 * Math.pow(1 - t, 0.7) * (1 + 0.07 * Math.sin(t * 42)), a = t * 1.5, cx = s * (0.012 * Math.sin(a) + 0.018 * t), cy = 0.052 * t, cz = -0.020 * t * t; rows.push(Array.from({ length: 14 }, (_, i) => { const q = i / 14 * 2 * Math.PI; return [cx + Math.cos(q) * R, cy, cz + Math.sin(q) * R]; })); }
        out.push({ geo: place(sheet(rows, true), p, [s * 0.30, 1, 0.05]), colour: '#3a3036' });
      }
      break;
    case 'halo': {
      const g = new THREE.TorusGeometry(0.052, 0.0034, 12, 56);
      g.rotateX(Math.PI / 2 - 0.16); g.translate(0, at(0, 1, 0, 0)[1] + 0.022, -0.012);
      out.push({ geo: g, colour: '#ffd95e', bare: true });
      break;
    }
    case 'headband': {
      const rows = [-0.0085, -0.007, 0.007, 0.0085].map((dy, j) => Array.from({ length: 64 }, (_, i) => { const a = i / 64 * 2 * Math.PI, y = 0.30 + dy * 13; return at(Math.sin(a), y + 0.06 * Math.cos(a) - 0.06, Math.cos(a), 0.0015 + (j % 3 ? 0.0016 : 0), (d) => Math.max(0.005, on.cover(d))); }));
      out.push({ geo: sheet(rows, true), colour: c });
      break;
    }
    default:
  }
  // What ties the hair.
  for (const t of on.ties || []) { const g = new THREE.TorusGeometry(t.r, t.r * 0.36, 10, 24); out.push({ geo: place(g.rotateX(Math.PI / 2), t.at, t.dir, [0.1, 0.2, 1]), colour: c, dull: true, tie: true }); }
  return out;
}
