// Google's GLR-small face landmarks on ONNX Runtime Web, for a worker: the photo of
// the avatar that looks like you (photo-worker.js). Its files are optional:
// `make tongue-assets`.

export const SIZE = 448;           // the model's picture, px
export const EXPAND = 1.2;         // the crop's side, in face sizes (the model's own metadata)

// base: the folder's URL; backend: 'webgpu', 'wasm' (only that one) or none (the best
// there is). → { backend, run(pixels: RGBA of SIZE x SIZE) → [points, variances] }
export async function openGlr(base, backend) {
  const res = await fetch(new URL('glr-small.onnx', base));
  if (!res.ok) throw new Error('glr-small.onnx: HTTP ' + res.status);
  const ort = await import(new URL('ort.all.min.mjs', base).href);
  ort.env.logLevel = 'error';
  ort.env.wasm.wasmPaths = base;
  // Threads need cross-origin isolation; without it ONNX Runtime uses one.
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) >> 1)) : 1;
  const model = new Uint8Array(await res.arrayBuffer()), input = new Float32Array(SIZE * SIZE * 3);
  let error = null;
  for (const name of backend ? [backend] : ['webgpu', 'wasm']) {
    try {
      if (name === 'webgpu') {
        const adapter = navigator.gpu && await navigator.gpu.requestAdapter();
        // A software "graphics card" is slower than the processor path.
        if (!adapter || (!backend && adapter.info && adapter.info.isFallbackAdapter)) throw new Error('no graphics card');
      }
      const session = await ort.InferenceSession.create(model, { executionProviders: [name] });
      const run = async (d) => {
        if (d) for (let i = 0, j = 0; i < d.length; i += 4) { input[j++] = d[i]; input[j++] = d[i + 1]; input[j++] = d[i + 2]; }
        const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, SIZE, SIZE, 3]) });
        return [out.points.data, out.variances.data];
      };
      await run();                     // compiles the programs, or fails here
      return { backend: name, run };
    } catch (e) { error = e; }
  }
  throw error;
}
