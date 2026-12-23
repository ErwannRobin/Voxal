import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';
import { lookalikeHelpers } from './_lookalike.js';

// The photo of the avatar that looks like its sender (docs/avatar-lookalike.md),
// without a camera, a tracker or anybody's picture: heads of Google's model whose
// shape is known are drawn flat, and fitted, painted, sent and worn. How much it
// looks like real people is judged by eye: scripts/avatar-lookalike/photo.mjs.

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(lookalikeHelpers);
});

// In the page: `sitter`. models(kind) → { head, photo, model }; shoot(who, turns) →
// pictures of a head with that identity, each with the landmarks a tracker would find.
async function sitterHelpers() {
  const [file, fit, bake, codec] = await Promise.all(['gnm-file', 'photo-fit', 'photo-bake', 'photo'].map((f) => import(`/avatar/${f}.js`)));
  const get = async (f, magic) => file.parse(await (await fetch('/assets/avatar/' + f)).arrayBuffer(), magic);
  const [head, photo] = await Promise.all([get('gnm-head.bin', 'VXGH'), get('gnm-photo.bin', 'VXGP')]), baker = bake.createBaker(head, photo);
  const who = (seed) => Array.from({ length: 32 }, (_, k) => Math.sin(seed * 12.9 + k * 78.2) * 1.8);
  // Yaw then nothing: enough to see a head from the sides.
  const quat = (yaw) => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
  const rot = (yaw) => [Math.cos(yaw), 0, Math.sin(yaw), 0, 1, 0, -Math.sin(yaw), 0, Math.cos(yaw)];
  function points(model, identity, yaw, W = 640, H = 480) {
    // place() without landmarks: put where they are, then read back.
    const st = { R: rot(yaw), t: [0, 0, -0.55], e: new Float64Array(model.names.length), f: W * 0.8 };
    const far = { w: W, h: H, sd: 1e6, points: new Float32Array(2 * 2000) }, blind = { ...model, n: 0, ids: [], at: [] };
    const at = baker.place(blind, far, st, identity), n = Math.max(...model.ids) + 1, out = new Float32Array(2 * Math.max(n, 478));
    model.ids.forEach((id, i) => { out[2 * id] = at.x[model.at[i]]; out[2 * id + 1] = at.y[model.at[i]]; });
    return { points: out, at };
  }
  window.sitter = { head, photo, baker, fit, bake, codec, who, quat, points, file };
}

test.describe('wire format', () => {
  test('the skin and the two pictures of hair come back from the one picture; so do the hair\'s thickness and roughness', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { encodePhoto, decodePhoto, layOut, takeOut, thicknessOf, SIDE, HAIR, HIGH } = await import('/avatar/photo.js'), { CELLS, THICK } = await import('/avatar/photo-hair.js');
      const skin = new Uint8ClampedArray(SIDE * SIDE * 4).fill(200), part = (r, x0) => ({ pixels: Uint8ClampedArray.from({ length: HAIR * HAIR * 4 }, (_, i) => (i % 4 === 0 ? r : i % 4 === 3 ? (((i - 3) / 4) % HAIR >= x0 ? 255 : 0) : 20)) });
      const all = layOut(skin, part(90, 100), part(150, 400)), [front, cap] = takeOut(all.subarray(4 * SIDE * SIDE)), at = (q, x) => [q.pixels[4 * (50 * HAIR + x)], q.pixels[4 * (50 * HAIR + x) + 3]];
      const bald = takeOut(layOut(skin, part(90, 0), null).subarray(4 * SIDE * SIDE)).map((q) => q.some);
      const c = document.createElement('canvas'); c.width = SIDE; c.height = HIGH; c.getContext('2d').fillRect(0, 0, 9, 9);
      const jpeg = new Uint8Array(await (await new Promise((r) => c.toBlob(r, 'image/jpeg'))).arrayBuffer()), thick = Uint8Array.from({ length: CELLS * CELLS }, (_, i) => i % 256);
      const back = decodePhoto(encodePhoto({ identity: new Array(32).fill(0), habit: {}, jpeg, thick, rough: 0.0021 }, ['a']), ['a']), most = Math.max(...thicknessOf(back.thick));
      return { front: [at(front, 99), at(front, 100)], cap: [at(cap, 399), at(cap, 400)], bald, thick: back.thick.join() === thick.join(), most: Math.abs(most - THICK) < 1e-6, rough: back.rough };
    });
    expect(out).toEqual({ front: [[90, 0], [90, 255]], cap: [[150, 0], [150, 255]], bald: [true, false], thick: true, most: true, rough: 0.0021 });
  });

  test('survives the round trip; anything else is null before any picture is decoded', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { encodePhoto, decodePhoto, jpegSize, MAX_BYTES } = await import('/avatar/photo.js');
      const jpeg = async (w, h, type = 'image/jpeg') => { const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').fillRect(0, 0, w, h); return new Uint8Array(await (await new Promise((r) => c.toBlob(r, type))).arrayBuffer()); };
      const names = ['a', 'b', 'c'], good = await jpeg(1024, 2048), identity = Array.from({ length: 32 }, (_, i) => (i - 16) / 5);
      const make = (j) => encodePhoto({ identity, habit: { a: 0.5, b: -0.25, c: 9 }, jpeg: j, style: 'comic' }, names), bytes = make(good), back = decodePhoto(bytes, names);
      const other = (f) => { const b = bytes.slice(); f(b); return decodePhoto(b, names); };
      // A few bytes that say they are 60000 x 60000.
      const bomb = make(good), sof = bomb.findIndex((v, i) => v === 0xff && bomb[i + 1] === 0xc0); bomb.set([0xea, 0x60, 0xea, 0x60], sof + 5);
      return { off: Math.max(...identity.map((v, i) => Math.abs(v - back.identity[i]))), habit: back.habit, same: back.jpeg.length === good.length && back.jpeg.every((v, i) => v === good[i]), size: jpegSize(good), style: [back.style, decodePhoto(encodePhoto({ identity, habit: {}, jpeg: good }, names), names).style], limit: [MAX_BYTES, AVATAR_PHOTO_BYTES],
        bad: [null, 'x', [], new Uint8Array(0), bytes.slice(0, 40), decodePhoto(make(await jpeg(1024, 1536)), names), decodePhoto(make(await jpeg(1024, 2048, 'image/png')), names), decodePhoto(bomb, names), other((b) => { b[0] = 9; }), other((b) => { b[1] = 31; }), other((b) => { b[3] = 99; }), decodePhoto(make(new Uint8Array(140000)), names)].map((v) => v && v.identity ? 'taken' : decodePhoto(v, names)),
        otherList: decodePhoto(bytes, ['a']).habit };
    });
    expect(out.off).toBeLessThan(0.02);
    expect(out.habit.a).toBeCloseTo(0.5, 1); expect(out.habit.b).toBeCloseTo(-0.25, 1); expect(out.habit.c).toBeCloseTo(1.5, 1);
    expect(out.same).toBe(true);
    expect(out.size).toEqual([1024, 2048]);
    expect(out.style).toEqual(['comic', 'natural']);
    expect(out.limit[0]).toBe(out.limit[1]);
    expect(out.bad.every((v) => v === null)).toBe(true);
    expect(out.otherList).toEqual({});
  });
});

test.describe('the fitted head', () => {
  test.beforeEach(async ({ page }) => { await page.evaluate(sitterHelpers); });

  for (const kind of ['glr', 'mediapipe']) {
    test(`the shape comes back from ${kind} landmarks, and a picture they do not fit is left out`, async ({ page }) => {
      const out = await page.evaluate((kind) => {
        const { head, photo, fit, who, quat, points } = sitter, model = fit.fitModel(head, photo, kind);
        const shape = (id) => { const v = new Float32Array(model.n * 3); for (let k = 0; k < 32; k++) for (let i = 0; i < v.length; i++) v[i] += model.id[k * v.length + i] * id[k]; return v; };
        const apart = (a, b) => { const p = shape(a), q = shape(b); let s = 0; for (let i = 0; i < p.length; i += 3) s += Math.hypot(p[i] - q[i], p[i + 1] - q[i + 1], p[i + 2] - q[i + 2]); return s / model.n * 1000; };
        let seed = 7; const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
        const view = (id, yaw) => ({ w: 640, h: 480, unit: 0.6, sd: 1, q: quat(yaw + 0.05), weights: {}, points: points(model, id, yaw).points.map((v) => v + noise()) });
        const a = who(1), b = who(4), mine = [0, 0.4, -0.4].map((y) => view(a, y));
        const got = fit.fitWell(model, mine), astray = view(a, 0.2);
        astray.points = astray.points.map((v, i) => v + (i % 14 < 7 ? 14 : -14));
        const mixed = fit.fitWell(model, [...mine, astray]);
        return { landmarks: model.n, off: apart(got.identity, a), others: apart(a, b), kept: got.kept.length, mixed: [mixed.kept.length, mixed.kept.includes(astray)], none: fit.fitWell(model, [astray]) };
      }, kind);
      expect(out.landmarks).toBeGreaterThan(300);
      expect(out.off).toBeLessThan(out.others / 2.5);      // mm, over the whole face
      expect(out.off).toBeLessThan(1.2);
      expect(out.kept).toBe(3);
      expect(out.mixed).toEqual([3, false]);
      expect(out.none).toBe(null);
    });
  }

  test('each side of the face takes its colour from the picture, hair does not, and nothing stays black', async ({ page }) => {
    const out = await page.evaluate(() => {
      const { head, photo, fit, baker, who, quat, points } = sitter, model = fit.fitModel(head, photo, 'glr'), { points: p, at } = points(model, who(1), 0), S = 448;
      const crop = { x: 320 - 180, y: 240 - 180, side: 360 }, pixels = new Uint8ClampedArray(S * S * 4), hair = new Float32Array(S * S);
      for (let i = 0; i < S * S; i++) pixels.set(i % S < S / 2 ? [200, 140, 110, 255] : [180, 150, 125, 255], 4 * i);
      const view = { w: 640, h: 480, unit: 360 / S, sd: 1, q: quat(0), weights: {}, points: p, crop, pixels, size: S, hair, white: 1 }, f = fit.fitWell(model, [view]);
      const read = (made, want) => { const s = [0, 0, 0]; let n = 0; photo.a.skinVertex.forEach((v, i) => { if (photo.a.zone[v] !== 1 || at.face[v] < 0.7 || !want(at.x[v], at.y[v])) return; const o = 4 * (Math.floor((1 - photo.a.skinUv[2 * i + 1] / 65535) * 511) * 512 + Math.floor(photo.a.skinUv[2 * i] / 65535 * 511)); s.forEach((_, j) => { s[j] += made.pixels[o + j]; }); n++; }); return s.map((v) => v / n); };
      const plain = baker.bake(model, [view], f, 512), left = read(plain, (x) => x < 300), right = read(plain, (x) => x > 340);
      let dark = 0; for (let i = 0; i < plain.pixels.length; i += 4) if (plain.pixels[i] < 90) dark++;
      // The top of the forehead is hair, painted green.
      const brow = Array.from({ length: photo.base }, (_, i) => i).filter((i) => photo.a.zone[i] === 1 && Math.abs(head.a.position[3 * i + 1] * head.positionScale - 0.32) < 0.002), top = brow.reduce((s, i) => s + (at.y[i] - crop.y) * S / 360, 0) / brow.length;
      for (let y = 0; y < top; y++) for (let x = 0; x < S; x++) { pixels.set([0, 255, 0, 255], 4 * (y * S + x)); hair[y * S + x] = 1; }
      const fringe = baker.bake(model, [view], f, 512); let green = 0;
      for (let i = 0; i < fringe.pixels.length; i += 4) if (fringe.pixels[i + 1] > fringe.pixels[i] + 20) green++;
      // Half of the square is outside the camera's picture, and black.
      hair.fill(0); for (let i = 0; i < S * S; i++) pixels.set(i % S < S / 2 ? [200, 140, 110, 255] : [0, 0, 0, 255], 4 * i);
      const edge = { ...view, points: p.map((v, i) => i % 2 ? v : v + 320), crop: { ...crop, x: crop.x + 320 } }, st = f.views[0], cut = baker.bake(model, [edge], { ...f, views: [{ ...st, t: [st.t[0] - 320 * st.t[2] / st.f, st.t[1], st.t[2]] }] }, 512); let black = 0;
      for (let i = 0; i < cut.pixels.length; i += 4) if (cut.pixels[i] < 90) black++;
      return { left, right, dark, green, black, seen: plain.seen };
    });
    expect(out.left[0] - out.left[2]).toBeGreaterThan(out.right[0] - out.right[2] + 15);
    expect(out.dark).toBe(0);
    expect(out.black).toBe(0);
    expect(out.green).toBeLessThan(512 * 512 * 0.005);
    expect(out.seen).toBeGreaterThan(0.5);
  });

  test('from the camera to the photo, in the real worker; someone else gets another', async ({ page }) => {
    test.setTimeout(60_000);
    const out = await page.evaluate(async () => {
      const { head, photo, fit, baker, who, quat, points, codec } = sitter, { createPhotoCapture } = await import('/avatar/photo-capture.js'), { openPhoto } = await import('/avatar/gnm-head.js');
      const model = fit.fitModel(head, photo, 'mediapipe'), cam = document.createElement('canvas'), g = cam.getContext('2d', { willReadFrequently: true });
      cam.width = 640; cam.height = 480;
      const shoot = (id, yaw, skin, low = 0) => {
        const { points: p, at } = points(model, id, yaw), t = baker.tris;
        g.fillStyle = '#ffffff'; g.fillRect(0, 0, 640, 480); g.fillStyle = g.strokeStyle = `rgb(${skin})`; g.beginPath();
        for (let i = 0; i < t.length; i += 3) if (at.face[t[i]] > 0) { g.moveTo(at.x[t[i]], at.y[t[i]]); g.lineTo(at.x[t[i + 1]], at.y[t[i + 1]]); g.lineTo(at.x[t[i + 2]], at.y[t[i + 2]]); }
        g.fill(); g.stroke();
        const mid = (a, b) => [(p[2 * a] + p[2 * b]) / 2, (p[2 * a + 1] + p[2 * b + 1]) / 2];
        g.fillStyle = '#181008';
        [[468, 33, 133], [473, 362, 263]].forEach(([i, a, b]) => { const [x, y] = mid(a, b); p[2 * i] = x; p[2 * i + 1] = y; g.beginPath(); g.arc(x, y, 7, 0, 7); g.fill(); });
        return Array.from({ length: 478 }, (_, i) => ({ x: p[2 * i] / 640, y: (p[2 * i + 1] + low) / 480, z: 0 }));
      };
      const made = [], capture = createPhotoCapture({ segment: async (c) => new Float32Array(c.width * c.height), names: FaceAvatar.BLENDSHAPES, glr: false, onPhoto: (b, i) => made.push([b, i]) });
      const still = new Float32Array(52), hold = async (id, yaw, skin, until, low) => { for (let i = 0; i < 300 && !until(); i++) { capture.feed(cam, shoot(id, yaw, skin, low), 640, 480, quat(yaw), still, () => 0); await new Promise((r) => setTimeout(r, 40)); } };
      const count = async () => { while (capture.info().busy) await new Promise((r) => setTimeout(r, 10)); };
      // Landmarks that sit too low are never taken, nor a face half out of the picture.
      let n = 0; await hold(who(1), 0, [205, 150, 125], () => ++n > 25, 40); await hold(who(1), 0, [205, 150, 125], () => ++n > 45, -200); const astray = capture.info().views;
      await hold(who(1), 0, [205, 150, 125], () => made.length); await hold(who(1), 0.45, [205, 150, 125], () => capture.info().views > 1); capture._paint(); await count();
      const first = made[made.length - 1], names = codec.restingShapes(head), skinOf = async (b) => { const p = await openPhoto(b), c = document.createElement('canvas'); c.width = c.height = 512; const x = c.getContext('2d'); x.drawImage(p.picture, 0, 0); return Array.from(x.getImageData(250, 300, 1, 1).data.slice(0, 3)); };
      capture.restart(); const before = made.length; const cleared = capture.info().views;
      await hold(who(3), 0, [120, 80, 60], () => made.length > before);
      const last = made[made.length - 1]; capture.stop(); capture.feed(cam, shoot(who(3), 0, [1, 1, 1]), 640, 480, quat(0), still, () => 0);
      return { astray, views: first[1].views, kind: first[1].kind, bytes: first[0].length, ok: !!codec.decodePhoto(first[0], names), skins: [await skinOf(first[0]), await skinOf(last[0])], cleared, state: capture.info().state };
    });
    expect(out.astray).toBe(0);
    expect([out.views, out.kind, out.ok, out.cleared, out.state]).toEqual([2, 'mediapipe', true, 0, 'stopped']);
    expect(out.bytes).toBeLessThan(30000);
    [[205, 150, 125], [120, 80, 60]].forEach((skin, i) => skin.forEach((v, j) => expect(Math.abs(out.skins[i][j] - v)).toBeLessThan(28)));
  });

  test('every style draws the skin over, keeps where the hair is, and the worker sends a photo that says its style', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { baker, codec, head } = sitter, { drawOver, DRAWN } = await import('/avatar/photo-style.js'), { LOOKS } = await import('/avatar/photo-look.js'), { drawPhoto } = await import('/avatar/photo-styler.js');
      const S = 256, n = 64, map = baker.chart(S), skin = new Uint8ClampedArray(S * S * 4), locks = new Uint8ClampedArray(n * n * 4), said = {};
      for (let i = 0; i < S * S; i++) skin.set([200 + i % 7, 150 + i % 5, 125, 255], 4 * i);
      for (let i = 0; i < n * n; i++) locks.set([60, 40, 30, i % n < n / 2 ? 255 : 0], 4 * i);
      for (const style of DRAWN) {
        const { skin: a, hair: h } = drawOver(style, skin, S, { pixels: locks, size: n }, map.at, map.lip, false);
        let far = 0, seen = 0, solid = true, same = true;
        for (let i = 0; i < S * S; i++) if (map.at[3 * i + 1] > 0) { seen++; far += Math.abs(a[4 * i] - skin[4 * i]) + Math.abs(a[4 * i + 1] - skin[4 * i + 1]) + Math.abs(a[4 * i + 2] - skin[4 * i + 2]); solid = solid && a[4 * i + 3] === 255; }
        for (let i = 3; i < h.length; i += 4) same = same && h[i] === locks[i];
        said[style] = [far / seen > 3, solid, same];
      }
      const c = document.createElement('canvas'); c.width = 1024; c.height = 2048;
      const g = c.getContext('2d'); g.fillStyle = 'rgb(200,150,125)'; g.fillRect(0, 0, 1024, 1024); g.fillStyle = '#000'; g.fillRect(0, 1024, 1024, 1024);
      const names = codec.restingShapes(head), jpeg = new Uint8Array(await (await new Promise((r) => c.toBlob(r, 'image/jpeg'))).arrayBuffer()), bytes = codec.encodePhoto({ identity: sitter.who(2), habit: {}, jpeg }, names);
      const made = await drawPhoto({ id: 'x', bytes }, 'yellow'), back = codec.decodePhoto(made, names), again = await drawPhoto({ id: 'x', bytes }, 'yellow');
      return { said, lists: [['natural', ...DRAWN].sort(), Object.keys(LOOKS).sort(), codec.PHOTO_STYLES.slice().sort()].map((l) => l.join()), style: back.style, who: back.identity.join() === codec.decodePhoto(bytes, names).identity.join(), kept: again === made };
    });
    for (const [style, ok] of Object.entries(out.said)) expect([style, ...ok]).toEqual([style, true, true, true]);
    expect(new Set(out.lists).size).toBe(1);
    expect([out.style, out.who, out.kept]).toEqual(['yellow', true, true]);
  });

  test('the hair goes all round the head, and its top is what the picture of the bowed head shows', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { baker, who, photo } = sitter, { capOf, lensOf } = await import('/avatar/photo-cap.js'), { MID, CELLS, capMesh, locksOn, skullOn, onDisc, toDisc } = await import('/avatar/photo-hair.js'), { thicknessOf } = await import('/avatar/photo.js');
      const v = baker.shapeOf(who(1)), W = 480, S = 256, GROWN = 0.025;
      // Hair 2.5 cm thick on the scalp, lighter at the crown: only the picture from above shows it.
      const view = (pitch, top) => {
        const c = Math.cos(pitch), s = Math.sin(pitch), R = [1, 0, 0, 0, c, -s, 0, s, c], st = { R, t: [0, 0, -0.75], f: 520 };
        const w = { w: W, h: W, top, st, wide: { crop: { x: 0, y: 0, side: W }, size: W, hairSize: W, pixels: null, hair: new Float32Array(W * W) } }, lens = lensOf(w, st, baker.pivot);
        const paint = (draw) => { const e = document.createElement('canvas'); e.width = e.height = W; const g = e.getContext('2d', { willReadFrequently: true }); draw(g); return g.getImageData(0, 0, W, W).data; };
        const dots = (g, want, r, off) => { for (let i = 0; i < photo.base; i++) { const p = [0, 1, 2].map((k) => v[3 * i + k] - MID[k]), l = Math.hypot(...p); if (!want(v[3 * i + 1], v[3 * i + 2])) continue; const [x, y] = lens.place(...p.map((q, k) => MID[k] + q * (1 + off / l))); g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); } };
        const scalp = (y, z) => y > 0.335 || (z < 0 && y > 0.27), hair = (g) => dots(g, scalp, 9, GROWN - 0.008), face = (g) => { if (!top) dots(g, (y, z) => y < 0.335 && z > 0.02, 7, 0); };
        w.wide.pixels = paint((g) => { g.fillStyle = '#d8dce4'; g.fillRect(0, 0, W, W); g.fillStyle = 'rgb(80,52,36)'; hair(g); if (top) { g.fillStyle = 'rgb(118,78,55)'; dots(g, (y) => y > 0.385, 9, GROWN - 0.008); } g.fillStyle = 'rgb(205,150,125)'; face(g); });
        const mask = paint((g) => { g.fillStyle = '#fff'; hair(g); g.fillStyle = '#000'; face(g); });
        for (let i = 0; i < W * W; i++) w.wide.hair[i] = mask[4 * i] / 255;
        return w;
      };
      const front = view(0), above = view(0.95, true), tris = baker.tris;
      const read = (cap) => { const thick = thicknessOf(cap.thick), at = (x, y) => { const o = Math.floor((y + 1) / 2 * S) * S + Math.floor((x + 1) / 2 * S); return [cap.pixels[4 * o], 255 * cap.alpha[o]]; }; return { views: cap.views, crown: at(0, 0), back: at(0, -0.45)[1], forehead: at(...toDisc(0, 0.315 - MID[1], 0.09))[1], high: onDisc(thick, CELLS, 0, 0) }; };
      const one = capOf(v, tris, baker.pivot, [front], S), both = capOf(v, tris, baker.pivot, [front, above], S), skull = skullOn(v, tris, 0, tris.length), thick = thicknessOf(both.thick), on = (x, y) => onDisc(both.alpha, S, x, y);
      const mesh = capMesh(skull, thick, on), locks = locksOn(skull, thick, on, 0.004), nobody = { ...front, wide: { ...front.wide, hair: new Float32Array(W * W) } };
      return { one: read(one), both: read(both), bald: capOf(v, tris, baker.pivot, [nobody], S), mesh: mesh.index.length > 3000 && mesh.pos.every(Number.isFinite), locks: locks.index.length / 9, solid: locks.pos.every(Number.isFinite) };
    });
    expect(out.bald).toBe(null);
    for (const cap of [out.one, out.both]) {
      expect(cap.crown[1]).toBeGreaterThan(200); expect(cap.back).toBeGreaterThan(200); expect(cap.forehead).toBeLessThan(60);
      expect(cap.high).toBeGreaterThan(0.012); expect(cap.high).toBeLessThan(0.04);
    }
    // Brown as from the front, until somebody has seen the top.
    expect(out.both.crown[0]).toBeGreaterThan(out.one.crown[0] + 12);
    expect([out.mesh, out.solid, out.locks > 300]).toEqual([true, true, true]);
  });

  test('a slack mouth closes, lips that went through each other come apart, an open one stays open', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { head, baker, who, photo } = sitter, { lipsOf, createSeal, shutness } = await import('/avatar/lips.js');
      const rest = baker.shapeOf(new Array(32).fill(0)), mine = baker.shapeOf(who(2)), lips = lipsOf(head, rest, photo.base), seal = createSeal(lips);
      // Metres between the upper lip's lowest and the lower lip's highest edge, in the middle.
      const gap = (pos) => { let up = Infinity, down = -Infinity; lips.ids.forEach((v, j) => { if (lips.lip[j] < 0.78 || lips.far[j] > 0.006 || Math.abs(lips.along[j] - 0.5) > 0.06) return; const y = pos[3 * v + 1]; if (lips.low[j] < 0.5) up = Math.min(up, y); else down = Math.max(down, y); }); return up - down; };
      const apart = (d, k) => { const p = mine.slice(); lips.ids.forEach((v, j) => { p[3 * v + 1] += (lips.low[j] < 0.5 ? 0.5 : -0.5) * d; }); const was = gap(p); seal(p, k); return [was * 1000, gap(p) * 1000, p.every(Number.isFinite)]; };
      const say = (o) => shutness((n) => o[n]), chin = [0, 1, 2].map((k) => mine[3 * photo.a.skinVertex[0] + k]);
      return { slack: apart(0.004, 1), crossed: apart(-0.006, 1), open: apart(0.004, 0), chin, shut: [say({}), say({ jawOpen: 0.4 }), say({ jawOpen: 0.4, mouthClose: 0.5 }), say({ mouthUpperUpLeft: 0.6, mouthUpperUpRight: 0.6 })] };
    });
    expect(out.slack[0]).toBeGreaterThan(2);
    expect(Math.abs(out.slack[1])).toBeLessThan(1);
    expect(out.crossed[0]).toBeLessThan(-2);
    expect(out.crossed[1]).toBeGreaterThan(-1.6);
    expect(out.open[1]).toBeCloseTo(out.open[0], 3);
    expect([out.slack[2], out.crossed[2]]).toEqual([true, true]);
    expect(out.shut).toEqual([1, 0, 1, 0]);
  });

  test('long hair closes behind the neck, and hair on the shoulders does not', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { behindOf } = await import('/avatar/photo-hair.js'), S = 420, mask = new Uint8Array(S * S), put = (x0, x1, y0, y1) => { for (let y = y0; y < y1; y++) mask.fill(255, y * S + x0, y * S + x1); };
      put(120, 300, 60, 110); put(120, 150, 110, 300); put(270, 300, 110, 300);      // a cap, and a lock down each side
      put(20, 60, 300, 360); put(360, 400, 300, 360);                                // then out over the shoulders
      const all = behindOf(mask, S), at = (x, y) => all[y * S + x];
      return [at(210, 80), at(210, 200), at(210, 295), at(210, 330), at(40, 330), at(80, 200)];
    });
    expect(out).toEqual([255, 255, 255, 0, 255, 0]);
  });

  test('a head wears it, takes it off, and does without one it cannot read', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { codec, head } = sitter, c = document.createElement('canvas'); c.width = 1024; c.height = 2048;
      const g = c.getContext('2d'); g.fillStyle = '#2060d0'; g.fillRect(0, 0, 1024, 1024);   // and under the skin: no hair
      const jpeg = new Uint8Array(await (await new Promise((r) => c.toBlob(r, 'image/jpeg'))).arrayBuffer()), bytes = codec.encodePhoto({ identity: sitter.who(1), habit: {}, jpeg }, codec.restingShapes(head));
      const broken = bytes.slice(0, 400);
      const r = FaceAvatar.createRenderer({ seed: 'p', style: 'me', width: 320, height: 240 });
      let seq = 0;
      const look = async () => { const three = await r.ready3d(); r.push(FaceAvatar.decodeFrame(FaceAvatar.encodeFrame({ seq: ++seq, present: true, shapes: new Array(52).fill(0), q: [0, 0, 0, 1], t: [0, 0, -50] }))); r._settle(); const px = r.canvas.getContext('2d').getImageData(130, 125, 8, 8).data; return [three, px[2] > px[0] + 40]; };
      const took = [r.setPhoto({ id: 'x', bytes })];      // before the traits: kept for later
      r.setTraits(lookalike.text({})); const on = await look();
      took.push(r.setPhoto({ id: 'x', bytes }), r.setPhoto(null)); const off = await look();
      took.push(r.setPhoto({ id: 'y', bytes: broken })); const bad = await look();
      r.setPhoto({ id: 'x', bytes }); const again = await look();
      r.setStyle('blue'); r.setStyle('me'); const back = await look();
      // The same person in another style: this picture is not that style's.
      r.setStyle('me-comic'); const other = await look(); r.setPhoto({ id: 'z', bytes: codec.encodePhoto({ identity: sitter.who(1), habit: {}, jpeg, style: 'comic' }, codec.restingShapes(head)) }); const comic = await look();
      r.destroy();
      return { took, on, off, bad, again, back, other, comic };
    });
    expect(out).toEqual({ took: [true, false, true, true], on: [true, true], off: [true, false], bad: [true, false], again: [true, true], back: [true, true], other: [true, false], comic: [true, true] });
  });
});

test.describe('in the room', () => {
  const frame = `(seq) => FaceAvatar.encodeFrame({ seq, present: true, shapes: new Array(52).fill(0), q: [0, 0, 0, 1], t: [0, 0, -50] })`;

  test('the host asks once, takes only what it asked for, passes it on and keeps it for who comes later', async ({ page }) => {
    await seedRoom(page, { selfId: 'host-1', isHost: true, connections: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), sent = [], text = lookalike.text({}), d = new Uint8Array(500).fill(7);
      const log = (id) => { connections.get(id).data.send = (m) => { if (/photo/.test(m.type) || m.i) sent.push([id, m.type.slice(7), m.peerId, m.i, m.d ? m.d.length : 0].join(' ')); }; };
      ['p1', 'p2', 'p3'].forEach(log);
      let seq = 0;
      const steps = {}, step = (name, f) => { sent.length = 0; f(); steps[name] = sent.slice(); };
      const say = (i, p = text) => relayAvatarFrameAtHost('p1', make(++seq), undefined, undefined, undefined, 'me', p, undefined, undefined, i);
      step('unasked', () => handleAvatarPhoto('p1', { i: 'abc', d }));
      step('named', () => { say('abc'); say('abc'); });
      step('other', () => { handleAvatarPhoto('p1', { i: 'zzz', d }); handleAvatarPhoto('p2', { i: 'abc', d }); handleAvatarPhoto('p1', { i: 'abc', d: 'text' }); handleAvatarPhoto('p1', { i: 'abc', d: new Uint8Array(AVATAR_PHOTO_BYTES + 1) }); });
      step('came', () => { handleAvatarPhoto('p1', { i: 'abc', d: d.buffer }); handleAvatarPhoto('p1', { i: 'abc', d }); });
      step('later', () => { serveAvatarPhoto('p3', connections.get('p3').data, { peerId: 'p1', i: 'abc' }); serveAvatarPhoto('p3', connections.get('p3').data, { peerId: 'p1', i: 'abc' }); serveAvatarPhoto('p2', connections.get('p2').data, { peerId: 'p1', i: 'old' }); });
      step('junk', () => { say('Not An Id'); say('a'.repeat(17)); say({}); });
      const worn = _avatarReceivers.get('p1').renderer.photo();
      say('abc'); dropAvatarReceiver('p1');
      return { steps, worn, kept: _avatarPhotos.size };
    }, frame);
    expect(out.steps).toEqual({
      unasked: [],
      named: ['p2 frame p1 abc 0', 'p3 frame p1 abc 0', 'p1 photo-need p1 abc 0', 'p2 frame p1 abc 0', 'p3 frame p1 abc 0'],
      other: [],
      came: ['p2 photo p1 abc 500', 'p3 photo p1 abc 500'],
      later: ['p3 photo p1 abc 500'],
      junk: []
    });
    expect(out.worn).toBe('');            // the last name was no name: none
    expect(out.kept).toBe(0);
  });

  test('a guest asks the host, and hands out its own only while it wears that avatar', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }, { id: 'p2' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), sent = [], text = lookalike.text({}), bytes = new Uint8Array(300).fill(3);
      connections.get('host-1').data.send = (m) => { if (/avatar/.test(m.type)) sent.push([m.type.slice(7), m.peerId, m.i || '', m.d ? m.d.length : 0].join(' ')); };
      const take = () => sent.splice(0);
      handleHostMessage({ type: 'avatar-frame', peerId: 'p2', f: make(1), a: 'me', p: text, i: 'abc' });
      const asked = take();
      handleHostMessage({ type: 'avatar-photo', peerId: 'p2', i: 'abc', d: bytes });
      const worn = _avatarReceivers.get('p2').renderer.photo();
      handleHostMessage({ type: 'avatar-frame', peerId: 'p2', f: make(2), a: 'me', p: text });
      const gone = [_avatarReceivers.get('p2').renderer.photo(), _avatarPhotos.size];
      let push;
      FaceAvatar.startTracker = (s, onFrame) => { push = onFrame; return { ready: Promise.resolve(true), setSource() {}, stop() {}, stats: () => ({}) }; };
      const c = document.createElement('canvas'); c.getContext('2d');
      FaceAvatar.choose('me');
      startAvatarSend(c.captureStream(5));
      const go = (seq, photo) => { const f = make(seq); push(f, FaceAvatar.decodeFrame(f), { traits: text, photo }); };
      const need = (over) => handleHostMessage({ type: 'avatar-photo-need', peerId: 'self', i: 'mine', ...over });
      go(1, null); need(); go(2, { id: 'mine', bytes }); need({ i: 'other' }); need({ peerId: 'p2' }); need(); need();
      const wearing = take(), own = _avatarSend.renderer.photo();
      _avatarPhotoServed.clear(); FaceAvatar.choose('blue'); need(); go(3, { id: 'mine', bytes }); need();
      const blue = take();
      _avatarPhotoServed.clear(); FaceAvatar.choose('me-anime'); go(5, { id: 'mine', bytes }); need();   // you in the one style drawn from the traits alone: no picture
      const anime = [take(), _avatarPhotoMine, ...['me-anime', 'me-film', 'me-comic', 'me', 'film1'].map((id) => FaceAvatar.wearsPhoto(id))];
      FaceAvatar.choose('me'); go(6, { id: 'mine', bytes }); stopAvatarSend(); take(); need();
      return { asked, worn, gone, wearing, own, blue, anime, off: take() };
    }, frame);
    expect(out).toEqual({ asked: ['photo-need p2 abc 0'], worn: 'abc', gone: ['', 0], wearing: ['frame self  0', 'frame self mine 0', 'photo self mine 300'], own: 'mine', blue: ['frame self  0'], anime: [['frame self  0'], null, false, true, true, true, false], off: [] });
  });

  test('what it sends is said where it is picked', async ({ page }) => {
    const said = await page.evaluate(() => { const p = document.getElementById('avatar-hint-me'); return [p.textContent, p.classList.contains('hidden')]; });
    expect(said[0]).toMatch(/pictures of your face.*stay on this device.*kept here until you delete it.*everyone receives it in the style you choose/);
    expect(said[1]).toBe(false);
  });
});

// In the page: opens the set-up before a camera that shows a head which does as it is told.
async function guidedHelpers() {
  const { head, photo, fit, baker, who, quat, points } = sitter, model = fit.fitModel(head, photo, 'mediapipe'), cam = document.createElement('canvas'), g = cam.getContext('2d', { willReadFrequently: true });
  cam.width = 640; cam.height = 480;
  const shoot = (yaw) => {
    const { points: p, at } = points(model, who(1), yaw), t = baker.tris;
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, 640, 480); g.fillStyle = g.strokeStyle = 'rgb(205,150,125)'; g.beginPath();
    for (let i = 0; i < t.length; i += 3) if (at.face[t[i]] > 0) { g.moveTo(at.x[t[i]], at.y[t[i]]); g.lineTo(at.x[t[i + 1]], at.y[t[i + 1]]); g.lineTo(at.x[t[i + 2]], at.y[t[i + 2]]); }
    g.fill(); g.stroke();
    g.fillStyle = '#181008';
    [[468, 33, 133], [473, 362, 263]].forEach(([i, a, b]) => { for (const k of [0, 1]) p[2 * i + k] = (p[2 * a + k] + p[2 * b + k]) / 2; g.beginPath(); g.arc(p[2 * i], p[2 * i + 1], 7, 0, 7); g.fill(); });
    return Array.from({ length: 478 }, (_, i) => ({ x: p[2 * i] / 640, y: p[2 * i + 1] / 480, z: 0 }));
  };
  window._stopped = [];
  navigator.mediaDevices.getUserMedia = async () => { const s = cam.captureStream(5); s.getTracks().forEach((t) => { const stop = t.stop.bind(t); t.stop = () => { _stopped.push('camera'); stop(); }; }); return s; };
  let turned = 0;
  FaceAvatar.startTracker = (stream, onFrame, opts) => {
    const guide = opts.guide({ segment: async (c) => new Float32Array(c.width * c.height), names: FaceAvatar.BLENDSHAPES, glr: false }), still = new Float32Array(52);
    const timer = setInterval(() => {
      const want = { left: 0.5, right: -0.5 }[_dialog && _dialog.step()] || 0;
      turned += Math.max(-0.12, Math.min(0.12, want - turned));
      guide.feed(cam, shoot(turned), 640, 480, quat(turned), still, () => 0);
    }, 45);
    return { ready: Promise.resolve(true), stop() { clearInterval(timer); guide.stop(); _stopped.push('tracker'); } };
  };
  window._dialog = null; window._picked = [];
  window._dialog = await FaceAvatar.openSetup({ onPick: (c) => _picked.push(c) });
}

test.describe('the guided set-up', () => {
  test('says what is wrong, one thing at a time', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { tipFor } = await import('/avatar/setup.js'), ok = { face: true, height: 0.45, top: 0.1, light: 130, yaw: 0, pitch: 0.1, moved: 0, open: 0, shut: 0 }, at = [0, 0.1];
      const say = (name, over) => tipFor(name, { ...ok, ...over }, at);
      return { front: [{}, { face: false }, { height: 0.1 }, { top: -0.05 }, { light: 20 }, { open: 0.4 }, { shut: 0.9 }, { moved: 0.05 }].map((o) => say('front', o)),
        left: [{}, { yaw: 0.3 }, { yaw: 0.5 }, { yaw: 0.9 }, { yaw: -0.4 }].map((o) => say('left', o)), right: [{ yaw: -0.5 }, { yaw: 0.4 }].map((o) => say('right', o)),
        up: [{ pitch: -0.05 }, { pitch: -0.2 }].map((o) => say('up', o)), down: [{ pitch: 0.25 }, { pitch: 0.35 }].map((o) => say('down', o)),
        top: [{ pitch: 0.5 }, { face: false }, { height: 0.1 }, { pitch: 0.9, height: 0.1, open: 0.4, light: 20 }].map((o) => say('top', o)) };
    });
    expect(out).toEqual({ front: ['', 'face', 'far', 'cut', 'dark', 'mouth', 'mouth', 'still'], left: ['', 'more', '', 'less', ''], right: ['', ''], up: ['more', ''], down: ['more', ''], top: ['', '', 'far', ''] });
  });

  test('is asked for once; what it made is kept on this device, worn in any style, and deleted', async ({ page }) => {
    await page.evaluate(() => { FaceAvatar.renderPicker(document.getElementById('avatar-picker'), {}); });
    const pick = () => page.evaluate(() => { document.querySelector('#avatar-picker [data-avatar="me"]').click(); });
    await pick();
    await expect(page.locator('.avatar-setup')).toHaveAttribute('data-phase', 'intro');
    expect(await page.evaluate(() => FaceAvatar.readChoice())).toBe('off');       // nothing yet
    await page.keyboard.press('Escape');
    await expect(page.locator('.avatar-setup')).toHaveCount(0);
    await page.evaluate(() => FaceAvatar.saveMe({ photo: new Uint8Array([1, 2, 3]), traits: lookalike.text({}) }));
    await page.reload();
    const kept = await page.evaluate(async () => { const m = await FaceAvatar.readMe(); return [FaceAvatar.hasMe(), Array.from(m.photo.bytes), typeof m.traits]; });
    expect(kept).toEqual([true, [1, 2, 3], 'string']);
    await pick();
    expect(await page.evaluate(() => [FaceAvatar.readChoice(), !!document.querySelector('.avatar-setup')])).toEqual(['me', false]);
    await page.evaluate(() => { document.querySelector('#avatar-picker + .avatar-more [data-like="me-comic"]').click(); });
    expect(await page.evaluate(() => FaceAvatar.readChoice())).toBe('me-comic');
    await page.evaluate(() => { document.querySelector('#avatar-picker + .avatar-more .avatar-setup-forget').click(); });
    expect(await page.evaluate(async () => [FaceAvatar.hasMe(), await FaceAvatar.readMe(), FaceAvatar.readChoice()])).toEqual([false, null, '3d']);
    await page.reload();
    expect(await page.evaluate(async () => [FaceAvatar.hasMe(), await FaceAvatar.readMe()])).toEqual([false, null]);
  });

  test('pictures the browser could not delete are not said to be gone', async ({ page }) => {
    const out = await page.evaluate(async () => {
      await FaceAvatar.saveMe({ photo: new Uint8Array([1, 2, 3]), traits: lookalike.text({}) });
      const real = IDBObjectStore.prototype.delete; IDBObjectStore.prototype.delete = () => { throw new Error('no'); };
      const failed = [await FaceAvatar.forgetMe(), FaceAvatar.hasMe(), !!await FaceAvatar.readMe()];
      IDBObjectStore.prototype.delete = real;
      return [failed, await FaceAvatar.forgetMe(), FaceAvatar.hasMe(), await FaceAvatar.readMe()];
    });
    expect(out).toEqual([[false, true, true], true, false, null]);
  });

  test('step by step to a choice of styles, with the real capture and worker', async ({ page }) => {
    test.setTimeout(90_000);
    await page.evaluate(sitterHelpers);
    await page.evaluate(guidedHelpers);
    await page.click('.avatar-setup .btn-primary');
    const step = (name) => page.waitForFunction((n) => _dialog.step() === n, name, { timeout: 25_000 });
    for (const name of ['front', 'left', 'right', 'up']) await step(name);
    const skip = () => page.evaluate(() => { document.querySelector('.avatar-setup .btn-secondary').click(); });
    await skip(); await step('down'); await skip(); await step('top'); await skip();
    await expect(page.locator('.avatar-setup')).toHaveAttribute('data-phase', 'styles', { timeout: 30_000 });
    expect(await page.locator('.avatar-setup-card').evaluateAll((l) => l.map((b) => b.dataset.style))).toEqual(await page.evaluate(() => FaceAvatar.LIKE_STYLES));
    await page.click('.avatar-setup-card[data-style="manga"]');
    await expect(page.locator('.avatar-setup-card[data-style="manga"]')).toHaveAttribute('aria-checked', 'true');
    await page.click('.avatar-setup-actions .btn-primary');
    await expect(page.locator('.avatar-setup')).toHaveCount(0);
    const out = await page.evaluate(async () => { const m = await FaceAvatar.readMe(), { openPhoto } = await import('/avatar/gnm-head.js'); return { worn: FaceAvatar.readStyle(), picked: _picked, has: FaceAvatar.hasMe(), style: (await openPhoto(m.photo.bytes)).style, stopped: _stopped }; });
    expect(out).toEqual({ worn: 'me-manga', picked: ['me-manga'], has: true, style: 'natural', stopped: ['tracker', 'camera'] });
  });

  test('pictures that do not work are taken again, and then it goes on', async ({ page }) => {
    test.setTimeout(60_000);
    await page.evaluate(sitterHelpers);
    // The first answer of the worker is that nothing fits.
    await page.evaluate(() => {
      const Real = Worker; let first = true;
      window.Worker = class extends Real { set onmessage(f) { super.onmessage = (e) => { if (first && e.data.type === 'photo') { first = false; f({ data: { type: 'none', id: e.data.id } }); } else f(e); }; } };
    });
    await page.evaluate(guidedHelpers);
    await page.click('.avatar-setup .btn-primary');
    const step = (name) => page.waitForFunction((n) => _dialog.step() === n, name, { timeout: 25_000 });
    const rest = async () => { for (const name of ['left', 'right', 'up', 'down', 'top']) { await step(name); await page.evaluate(() => { document.querySelector('.avatar-setup .btn-secondary').click(); }); } };
    await step('front'); await rest();
    await expect(page.locator('.avatar-setup-tip')).toHaveText(/did not work/, { timeout: 25_000 });
    await step('front'); await rest();
    await expect(page.locator('.avatar-setup')).toHaveAttribute('data-phase', 'styles', { timeout: 25_000 });
  });
});
