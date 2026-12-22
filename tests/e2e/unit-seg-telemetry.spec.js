import { test, expect } from './fixtures.js';
import { patchBundle } from '../../scripts/seg-patch.mjs';
import fs from 'node:fs';

// MediaPipe's bundle POSTs usage metrics to Google while a task is alive.
// scripts/seg-patch.mjs takes that out as seg-assets.sh stages the runtime.
//
// These run the REAL runtime, straight from node_modules: the staged copy is
// gitignored and absent on CI. The first test is the control, and the reason
// the others mean something: the package's own bundle, driven the same way, is
// caught sending. If a MediaPipe bump makes only that one fail, the logger has
// changed and this file must learn how it reports now.

const PKG = 'node_modules/@mediapipe/tasks-vision/';
const HOST = 'odml.pa.googleapis.com';
const original = fs.readFileSync(PKG + 'vision_bundle.mjs', 'utf8');

// Serves the runtime with `bundle`, records what goes to the logging host (and
// answers it here, so no test ever reaches Google), and turns the logger's
// 60 s timer into a 300 ms one.
async function setUp(page, bundle, prefs) {
  const sent = [];
  await page.context().route((url) => url.hostname === HOST, (route) => {
    sent.push(route.request().method() + ' ' + route.request().url());
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '' });
  });
  await page.route('**/assets/seg/vision_bundle.mjs*', (r) => r.fulfill({ contentType: 'text/javascript', body: bundle }));
  await page.route('**/assets/seg/vision_wasm_internal.js*', (r) => r.fulfill({ contentType: 'text/javascript', path: PKG + 'wasm/vision_wasm_internal.js' }));
  await page.route('**/assets/seg/vision_wasm_internal.wasm*', (r) => r.fulfill({ contentType: 'application/wasm', path: PKG + 'wasm/vision_wasm_internal.wasm' }));
  await page.addInitScript((stored) => {
    Object.entries(stored).forEach(([k, v]) => localStorage.setItem(k, v));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => every(fn, ms === 60000 ? 300 : ms, ...rest);
  }, prefs);
  await page.goto('/');
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const c = document.createElement('canvas');
      c.width = 320; c.height = 240;
      const g = c.getContext('2d');
      let n = 0;
      const timer = setInterval(() => { g.fillStyle = n++ % 2 ? '#456' : '#457'; g.fillRect(0, 0, 320, 240); }, 50);
      const stream = c.captureStream(20);
      stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer));
      return stream;
    };
  });
  return sent;
}

// The camera preview behind a blurred background, until MediaPipe has returned
// masks; then the preview is closed, which is the logger's other send.
async function blurredPreview(page) {
  await page.evaluate(() => startCameraPreview());
  await expect.poll(() => page.evaluate(() => {
    const p = _cameraPreviewStream && _cameraPreviewStream._effectsProcessor;
    return p ? p.engine + ':' + p.maskPrimed : 'no effect';
  }), { timeout: 60_000 }).toBe('mediapipe:true');
  await page.waitForTimeout(1000);
  await page.evaluate(() => stopCameraPreview());
  await page.waitForTimeout(500);
}

const BLUR = { 'segmentation-engine': 'mediapipe', 'video-background': 'blur' };

test.describe('MediaPipe usage logging', () => {
  test.setTimeout(90_000);

  test('control: the unpatched bundle is seen sending', async ({ page }) => {
    const sent = await setUp(page, original, BLUR);
    await blurredPreview(page);
    expect(sent).toContain(`POST https://${HOST}/v1/log`);
  });

  test('a camera background sends nothing, and still finds the person mask', async ({ page }) => {
    const sent = await setUp(page, patchBundle(original), BLUR);
    await blurredPreview(page);
    expect(sent).toEqual([]);
  });

  test('the avatar camera sends nothing, and still tracks', async ({ page }) => {
    // The model is not committed: `make face-assets`. Without it (CI) the tests
    // above still cover the logger, which every MediaPipe task shares.
    test.skip(!fs.existsSync('src/assets/seg/face_landmarker.task'), 'Face Landmarker model not staged');
    const sent = await setUp(page, patchBundle(original), { 'avatar-mode': '1' });
    const out = await page.evaluate(async () => {
      let frames = 0;
      const raw = await navigator.mediaDevices.getUserMedia({ video: true });
      const t = FaceAvatar.startTracker(raw, () => { frames++; });
      await t.ready;
      const until = performance.now() + 30_000;
      while ((!frames || !t.stats().detectMs) && performance.now() < until) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 1000));
      const detected = t.stats().detectMs > 0;
      t.stop();
      raw.getTracks().forEach((x) => x.stop());
      return { frames, detected };
    });
    await page.waitForTimeout(500);
    expect(out.detected).toBe(true);
    expect(out.frames).toBeGreaterThan(0);
    expect(sent).toEqual([]);
  });

  test('the patch refuses a bundle it does not recognise', () => {
    expect(patchBundle(original)).not.toContain(HOST);
    expect(() => patchBundle(original.replace('6e4', '3e4'))).toThrow(/logger starts stopped/);
    expect(() => patchBundle(original.replace('/v1/log', '/v2/log'))).toThrow(/logging address/);
    expect(() => patchBundle(original + `\n// ${HOST}`)).toThrow(/still in the patched bundle/);
  });

  test('seg-assets.sh stages the runtime through the patch', () => {
    const sh = fs.readFileSync('seg-assets.sh', 'utf8');
    expect(sh).toMatch(/^node scripts\/seg-patch\.mjs "\$SRC\/vision_bundle\.mjs" "\$DST\/vision_bundle\.mjs"$/m);
    expect(sh).not.toMatch(/^cp .*vision_bundle/m);
  });
});
