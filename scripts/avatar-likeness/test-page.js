// The real-face test page (make likeness-test). Not part of the app.
// See docs/avatar-likeness.md, "The test page".
/* global window, document, navigator, requestAnimationFrame, fetch, TextDecoder */
import { createHead, load } from '/avatar/gnm-head.js';
import { FaceLandmarker } from '/assets/seg/vision_bundle.mjs';

const $ = (id) => document.getElementById(id);
// The order the maps were fitted in: front, then ±20°, ±35°. Positive = the
// person's own left. `yaw` is what the tracker REPORTS at those angles.
const BINS = [
  { yaw: 0, name: 'front' }, { yaw: 21, name: 'left, a bit' }, { yaw: -21, name: 'right, a bit' },
  { yaw: 36, name: 'left, more' }, { yaw: -36, name: 'right, more' },
];
const SCREEN_ORDER = [3, 1, 0, 2, 4];   // as in a mirror
const NEED = 15, YAW_TOL = 6, PITCH_TOL = 18, SMILE = 0.4, JAW = 0.25;
const W = 640, H = 480;                 // what the maps were fitted on

const st = { scans: [], shown: 0, scanning: null, heads: [], method: 'sharp' };
window.faceTest = st;                   // for the console and check-page.mjs
let fit, landmarker, wake = 0;

// --- Data -------------------------------------------------------------------

const TYPES = { f4: Float32Array, i2: Int16Array };
async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const buf = await r.arrayBuffer(), len = new DataView(buf).getUint32(4, true);
  return { buf, at: 8 + len, head: JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, len))) };
}
async function loadData() {
  const [m, more, model] = await Promise.all([get('/fit-map.bin'), get('/fit-head.bin'), load()]);
  fit = m.head;
  for (const k of Object.keys(fit.arrays)) {
    const [t, off, n] = fit.arrays[k];
    fit[k] = new TYPES[t](m.buf, m.at + off, n);
  }
  // The app's head file has 8 shape components; add the other 24 in memory.
  if (more.head.vertices !== model.vertices) throw new Error('fit-head.bin was made for another gnm-head.bin');
  const own = model.a.identity, extra = new Int8Array(more.buf, more.at), all = new Int8Array(own.length + extra.length);
  all.set(own); all.set(extra, own.length);
  model.a.identity = all;
  model.identityScale = [...model.identityScale, ...more.head.identityScale];
  model.jointIdentity = [...model.jointIdentity, ...more.head.jointIdentity];
}
async function loadTracker() {
  // CPU, one picture at a time: exactly how the maps were fitted.
  landmarker = await FaceLandmarker.createFromOptions(
    { wasmLoaderPath: '/assets/seg/vision_wasm_internal.js', wasmBinaryPath: '/assets/seg/vision_wasm_internal.wasm' },
    { baseOptions: { modelAssetPath: '/assets/seg/face_landmarker.task', delegate: 'CPU' }, runningMode: 'IMAGE', numFaces: 1,
      outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true });
}

// --- Geometry ---------------------------------------------------------------

// Largest eigenvalue and its vector of a symmetric 4x4 (Jacobi).
function topEigen(A) {
  const V = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 4; q++) {
      off += A[p][q] ** 2;
      if (Math.abs(A[p][q]) < 1e-300) continue;
      const th = (A[q][q] - A[p][p]) / (2 * A[p][q]), t = (th < 0 ? -1 : 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 4; k++) { const a = A[k][p], b = A[k][q]; A[k][p] = c * a - s * b; A[k][q] = s * a + c * b; }
      for (let k = 0; k < 4; k++) { const a = A[p][k], b = A[q][k]; A[p][k] = c * a - s * b; A[q][k] = s * a + c * b; }
      for (let k = 0; k < 4; k++) { const a = V[k][p], b = V[k][q]; V[k][p] = c * a - s * b; V[k][q] = s * a + c * b; }
    }
    if (off < 1e-30) break;
  }
  let best = 0;
  for (let k = 1; k < 4; k++) if (A[k][k] > A[best][best]) best = k;
  return [A[best][best], V.map((r) => r[best])];
}
// Moves, turns and scales X onto Y, matching their first n points (Horn 1987).
// Returns every point of X, moved.
function align(X, Y, n) {
  const mx = [0, 0, 0], my = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { mx[k] += X[i * 3 + k] / n; my[k] += Y[i * 3 + k] / n; }
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let xx = 0;
  for (let i = 0; i < n; i++) for (let a = 0; a < 3; a++) {
    const x = X[i * 3 + a] - mx[a];
    xx += x * x;
    for (let b = 0; b < 3; b++) S[a][b] += x * (Y[i * 3 + b] - my[b]);
  }
  const [[a, b, c], [d, e, f], [g, h, i9]] = S;
  const [top, [w, x, y, z]] = topEigen([
    [a + e + i9, f - h, g - c, b - d], [f - h, a - e - i9, b + d, c + g],
    [g - c, b + d, e - a - i9, f + h], [b - d, c + g, f + h, i9 - a - e]]);
  const s = top / xx;
  const R = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]];
  const out = new Float64Array(X.length);
  for (let i = 0; i < X.length; i += 3) for (let k = 0; k < 3; k++) {
    out[i + k] = my[k] + s * (R[k][0] * (X[i] - mx[0]) + R[k][1] * (X[i + 1] - mx[1]) + R[k][2] * (X[i + 2] - mx[2]));
  }
  return out;
}
function faceOf(z) {
  const n = fit.faceV.length, out = Float64Array.from(fit.faceV);
  z.forEach((w, c) => { const k = w * fit.faceScale[c]; for (let i = 0; i < n; i++) out[i] += fit.faceB[c * n + i] * k; });
  return out;
}
// Mean distance between two faces, mm: the study's error.
function mm(za, zb) {
  const B = faceOf(zb), n = B.length / 3, A = align(faceOf(za), B, n);
  let s = 0;
  for (let i = 0; i < n * 3; i += 3) s += Math.hypot(A[i] - B[i], A[i + 1] - B[i + 1], A[i + 2] - B[i + 2]);
  return s / n * 1000;
}
st.mm = mm;
function solve(views, method) {
  const mean = fit[method + 'Mean'], scale = fit[method + 'Scale'], map = fit[method + 'Map'], K = fit.k;
  const z = new Array(K).fill(0);
  let i = 0;
  for (const v of views) for (let j = 0; j < v.length; j++, i++) {
    const x = v[j] - mean[i];
    for (let c = 0; c < K; c++) z[c] += x * map[i * K + c] * scale[c];
  }
  return z.map((x) => Math.max(-4, Math.min(4, x)));
}
const AVERAGE = () => new Array(fit.k).fill(0);

// --- Scanning ---------------------------------------------------------------

const cv = document.createElement('canvas');
cv.width = W; cv.height = H;
const cx = cv.getContext('2d', { willReadFrequently: true });

function look() {
  const v = $('video'), vw = v.videoWidth, vh = v.videoHeight;
  if (!vw) return null;
  // The middle 4:3 of whatever the camera gives.
  const w = Math.min(vw, vh * W / H), h = w * H / W;
  cx.drawImage(v, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, W, H);
  const r = landmarker.detect(cv), L = r.faceLandmarks[0];
  if (!L) return null;
  const m = r.facialTransformationMatrixes[0].data, bs = {};
  for (const c of r.faceBlendshapes[0].categories) bs[c.categoryName] = c.score;
  const len = Math.hypot(m[8], m[9], m[10]);
  let lo = 1, hi = 0;
  for (const p of L) { lo = Math.min(lo, p.x); hi = Math.max(hi, p.x); }
  return {
    yaw: Math.atan2(m[8], m[10]) * 180 / Math.PI, pitch: Math.asin(-m[9] / len) * 180 / Math.PI,
    smile: Math.max(bs.mouthSmileLeft, bs.mouthSmileRight), jaw: bs.jawOpen, width: hi - lo, cut: lo < 0 || hi > 1,
    points: () => align(Float64Array.from(L.flatMap((p) => [p.x * W, -p.y * H, -p.z * W])), fit.ref, 468),
  };
}
function newScan() {
  return { who: $('who').value, bins: BINS.map(() => ({ n: 0, sum: new Float64Array(fit.landmarks * 3), pitch: 0 })), frames: 0, light: 0 };
}
function brightness() {
  const d = cx.getImageData(W * 0.3, H * 0.25, W * 0.4, H * 0.5).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 64) s += d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
  return s / (d.length / 64);
}
function advice(f, scan) {
  if (!f) return 'I cannot see a face.';
  if (f.cut) return 'Move back a little: your face is cut.';
  if (f.width < 0.17 && Math.abs(f.yaw) < 15) return 'Come closer.';
  if (!scan) return 'Ready. Take off glasses if you can, keep a calm face, then start.';
  if (f.jaw > JAW) return 'Close your mouth.';
  if (f.smile > SMILE) return 'No smile, please: a calm face.';
  if (Math.abs(f.pitch) > PITCH_TOL) return f.pitch > 0 ? 'Lift your chin a little.' : 'Lower your chin a little.';
  const k = scan.bins.findIndex((b) => b.n < NEED);
  if (k < 0) return 'Done.';
  const d = BINS[k].yaw - f.yaw;
  if (Math.abs(d) <= YAW_TOL) return 'Good. Hold still…';
  if (k === 0) return 'Look straight at the camera.';
  return `Turn your head slowly to your ${d > 0 ? 'left' : 'right'}. Eyes stay on the screen.`;
}
function paintBins(f, scan) {
  SCREEN_ORDER.forEach((k, i) => {
    const el = $('bins').children[i];
    el.style.setProperty('--f', scan ? Math.min(1, scan.bins[k].n / NEED) : 0);
    el.classList.toggle('here', !!f && Math.abs(f.yaw - BINS[k].yaw) <= YAW_TOL);
  });
}
function tick(mine) {
  if (mine !== wake) return;
  const f = look(), scan = st.scanning;
  if (f && scan && !f.cut && f.jaw <= JAW && f.smile <= SMILE && Math.abs(f.pitch) <= PITCH_TOL) {
    const k = BINS.findIndex((b) => Math.abs(f.yaw - b.yaw) <= YAW_TOL);
    if (k >= 0 && scan.bins[k].n < NEED * 2) {
      const b = scan.bins[k], p = f.points();
      for (let i = 0; i < p.length; i++) b.sum[i] += p[i];
      b.n++; b.pitch += f.pitch; scan.frames++; scan.light += brightness();
    }
  }
  $('say').textContent = advice(f, scan);
  paintBins(f, scan);
  if (scan && scan.bins.every((b) => b.n >= NEED)) finish(scan);
  // Leave the page some air between two pictures.
  window.setTimeout(() => requestAnimationFrame(() => tick(mine)), 15);
}
function finish(scan) {
  st.scanning = null;
  const views = scan.bins.map((b) => b.sum.map((x) => x / b.n));
  const same = st.scans.filter((s) => s.who === scan.who).length + 1;
  st.scans.push({
    who: scan.who, label: `${{ me: 'Me', other: 'Another person', third: 'A third person' }[scan.who]}, scan ${same}`,
    z: { sharp: solve(views, 'sharp'), steady: solve(views, 'steady') },
    light: Math.round(scan.light / scan.frames), pitch: Math.round(scan.bins[0].pitch / scan.bins[0].n), picked: null,
  });
  st.shown = st.scans.length - 1;
  $('scan').textContent = 'Start another scan';
  $('hint').textContent = st.scans.length === 1 ? 'Next, after the blind test: change the light (another lamp, or the window behind you) and scan again.'
    : 'More scans help: another light, or another person.';
  $('look').hidden = false;
  showLineup();
}

// --- Heads ------------------------------------------------------------------

function clearHeads() { st.heads.forEach((h) => h.head.dispose()); st.heads = []; }
async function addHead(box, z, caption, onPick) {
  const fig = document.createElement('figure'), c = document.createElement('canvas'), cap = document.createElement('figcaption');
  c.width = 320; c.height = 360;
  cap.textContent = caption;
  fig.append(c, cap); box.append(fig);
  if (onPick) {
    fig.className = 'pick'; fig.tabIndex = 0; fig.setAttribute('role', 'button');
    fig.onclick = onPick;
    fig.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(); } };
  }
  const head = await createHead({
    seed: 1, fine: false, skin: $('skin').value, hair: $('hairColor').value, shirt: '#3a4a5c', shapeNames: [],
    look: { identity: z, hair: Number($('hair').value), eyes: '#4a3524' },
  });
  return { head, ctx: c.getContext('2d'), w: c.width, h: c.height };
}
function drawHeads() {
  const a = $('yaw').value * Math.PI / 360, q = [0, Math.sin(a), 0, Math.cos(a)];
  for (const h of st.heads) {
    h.ctx.clearRect(0, 0, h.w, h.h);
    h.head.draw(h.ctx, h.w, h.h, { shapes: [], shape: () => 0, q, t: [0, 0, -42] });
  }
}
let building = 0;
// list: [{ z, caption, onPick }]. A newer call wins over one still loading.
async function showHeads(box, list) {
  const mine = ++building;
  clearHeads();
  box.replaceChildren();
  const made = await Promise.all(list.map((x) => addHead(box, x.z, x.caption, x.onPick)));
  if (mine !== building) { made.forEach((h) => h.head.dispose()); return; }
  st.heads = made;
  drawHeads();
}
function showLineup() {
  $('results').hidden = true; $('lineup').hidden = false;
  const scan = st.scans[st.shown];
  if (!scan.lineup) {
    const K = fit.k, all = fit.sharpDecoys, ids = new Set();
    while (ids.size < 5) ids.add(Math.floor(Math.random() * all.length / K));
    const list = [...ids].map((i) => ({ z: Array.from(all.subarray(i * K, i * K + K)) }));
    scan.place = Math.floor(Math.random() * 6);
    list.splice(scan.place, 0, { z: scan.z.sharp });
    scan.lineup = list;
  }
  return showHeads($('lineupHeads'), scan.lineup.map((x, i) => ({ z: x.z, caption: `Head ${i + 1}`, onPick: () => pick(i) })));
}
function pick(i) {
  const scan = st.scans[st.shown];
  scan.picked = i < 0 ? 'cannot tell' : i === scan.place ? 'right' : 'wrong';
  $('lineup').hidden = true;
  showResults();
}
function showResults() {
  $('results').hidden = false;
  numbers();
  const heads = st.scans.map((s) => ({ z: s.z[st.method], caption: s.label }));
  heads.push({ z: AVERAGE(), caption: 'Average face' });
  return showHeads($('resultHeads'), heads);
}

// --- Numbers ----------------------------------------------------------------

function numbers() {
  const rows = [], lines = ['Voxal face test'];
  const add = (what, mmv, mean) => rows.push([what, mmv, mean]);
  st.scans.forEach((s) => lines.push(`${s.label}: blind test ${s.picked}, light ${s.light}/255, chin ${s.pitch}°`));
  for (const m of ['sharp', 'steady']) {
    const pairs = { same: [], other: [] };
    st.scans.forEach((a, i) => st.scans.slice(i + 1).forEach((b) => {
      const d = mm(a.z[m], b.z[m]);
      pairs[a.who === b.who ? 'same' : 'other'].push(d);
      lines.push(`${m}: ${a.label} / ${b.label}: ${d.toFixed(2)} mm`);
    }));
    const avg = st.scans.map((s) => mm(s.z[m], AVERAGE()));
    st.scans.forEach((s, i) => lines.push(`${m}: ${s.label} / average face: ${avg[i].toFixed(2)} mm`));
    if (m !== st.method) continue;
    const mean = (l) => l.length ? (l.reduce((x, y) => x + y) / l.length).toFixed(1) + ' mm' : 'not measured yet';
    add('Same person, two scans', mean(pairs.same), 'should be SMALL');
    add('Two different people', mean(pairs.other), 'should be clearly bigger');
    add('Scan and average face', mean(avg), 'near 0 = nothing personal was found');
    add('Two pretend people, for scale', fit[m].twoFits.toFixed(1) + ' mm', 'measured in the study');
  }
  const t = document.createElement('table');
  t.innerHTML = '<tr><th>Distance between</th><th>mean</th><th>how to read it</th></tr>';
  for (const r of rows) { const tr = t.insertRow(); r.forEach((x) => { tr.insertCell().textContent = x; }); }
  $('numbers').replaceChildren(t);
  const right = st.scans.filter((s) => s.picked === 'right').length;
  const p = document.createElement('p');
  p.textContent = `Blind test: ${right} right of ${st.scans.length}.`;
  $('numbers').append(p);
  $('report').textContent = lines.join('\n');
}

// --- Controls ---------------------------------------------------------------

SCREEN_ORDER.forEach((k) => { const d = document.createElement('div'); d.textContent = BINS[k].name; $('bins').append(d); });
const refresh = () => ($('lineup').hidden ? ($('results').hidden ? null : showResults()) : showLineup());
$('start').onclick = async () => {
  $('start').disabled = true;
  try {
    $('status').textContent = 'Asking for the camera…';
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }, audio: false });
    $('video').srcObject = stream;
    await $('video').play();
    $('status').textContent = 'Loading the face tracker…';
    await Promise.all([fit || loadData(), landmarker || loadTracker()]);
    $('status').textContent = '';
    $('start').hidden = true; $('scanner').hidden = false;
    tick(++wake);
  } catch (e) {
    if ($('video').srcObject) $('video').srcObject.getTracks().forEach((t) => t.stop());
    $('video').srcObject = null;
    $('status').textContent = `It did not start: ${e.message}`;
    $('start').disabled = false;
  }
};
$('scan').onclick = () => {
  st.scanning = st.scanning ? null : newScan();
  $('scan').textContent = st.scanning ? 'Stop this scan' : 'Start a scan';
};
$('skip').onclick = () => pick(-1);
$('yaw').oninput = drawHeads;
for (const id of ['hair', 'hairColor', 'skin']) $(id).onchange = refresh;
$('method').onchange = () => { st.method = $('method').value; showResults(); };
$('copy').onclick = async () => { await navigator.clipboard.writeText($('report').textContent); $('copy').textContent = 'Copied'; };
$('forget').onclick = () => {
  building++; clearHeads();
  st.scans = []; st.scanning = null; st.shown = 0;
  for (const id of ['look', 'lineup', 'results']) $(id).hidden = true;
  $('lineupHeads').replaceChildren(); $('resultHeads').replaceChildren(); $('numbers').replaceChildren();
  $('report').textContent = ''; $('hint').textContent = ''; $('copy').textContent = 'Copy the numbers'; $('scan').textContent = 'Start a scan';
};
