// Runs GLR-small (src/avatar/tongue.js) away from the page's thread: on a
// computer's processor one picture is a tenth of a second.
//
// In:  { type: 'load', base, backend? ('webgpu' | 'wasm': only that one) }
//      { type: 'read', id, picture: ImageBitmap 448 x 448, points?: true }
// Out: { type: 'ready', backend, ms } | { type: 'failed', error }
//      { type: 'reading', id, ms, spread, side, corners, points? }
import { readPoints, SIZE } from './tongue.js';

let ort = null, session = null;
const canvas = new OffscreenCanvas(SIZE, SIZE);
const ctx = canvas.getContext('2d', { willReadFrequently: true });
const input = new Float32Array(SIZE * SIZE * 3);

async function run() {
  const picture = new ort.Tensor('float32', input, [1, SIZE, SIZE, 3]);
  const out = await session.run({ [session.inputNames[0]]: picture });
  return [out.points.data, out.variances.data];
}

async function load({ base, backend }) {
  ort = await import(new URL('ort.all.min.mjs', base).href);
  ort.env.logLevel = 'error';
  ort.env.wasm.wasmPaths = base;
  // Threads need cross-origin isolation; without it ONNX Runtime uses one.
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) >> 1)) : 1;
  const res = await fetch(new URL('glr-small.onnx', base));
  if (!res.ok) throw new Error('glr-small.onnx: HTTP ' + res.status);
  const model = new Uint8Array(await res.arrayBuffer());
  const wanted = backend ? [backend] : ['webgpu', 'wasm'];
  let error = null;
  for (const name of wanted) {
    try {
      if (name === 'webgpu') {
        const adapter = navigator.gpu && await navigator.gpu.requestAdapter();
        // A software "graphics card" is slower than the processor path.
        if (!adapter || (!backend && adapter.info && adapter.info.isFallbackAdapter)) throw new Error('no graphics card');
      }
      session = await ort.InferenceSession.create(model, { executionProviders: [name] });
      // The first pictures compile the programs: they say nothing about speed.
      await run(); await run();
      const times = [];
      for (let i = 0; i < 3; i++) { const t = performance.now(); await run(); times.push(performance.now() - t); }
      return { backend: name, ms: times.sort((a, b) => a - b)[1] };
    } catch (e) {
      error = e;
      session = null;
    }
  }
  throw error;
}

async function read({ id, picture, points }) {
  const t = performance.now();
  ctx.drawImage(picture, 0, 0);
  picture.close();
  const d = ctx.getImageData(0, 0, SIZE, SIZE).data;
  for (let i = 0, j = 0; i < d.length; i += 4) { input[j++] = d[i]; input[j++] = d[i + 1]; input[j++] = d[i + 2]; }
  const [xy, variances] = await run();
  const reading = readPoints(xy, variances);
  self.postMessage({ type: 'reading', id, ms: performance.now() - t, ...reading, points: points ? Array.from(xy) : undefined });
}

const failed = (e) => self.postMessage({ type: 'failed', error: String((e && e.message) || e) });
self.onmessage = ({ data }) => {
  if (data.type === 'load') load(data).then((r) => self.postMessage({ type: 'ready', ...r }), failed);
  else if (data.type === 'read') read(data).catch(failed);
};
