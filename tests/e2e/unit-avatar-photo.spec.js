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
  test('survives the round trip; anything else is null before any picture is decoded', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { encodePhoto, decodePhoto, jpegSize, MAX_BYTES } = await import('/avatar/photo.js');
      const jpeg = async (w, h, type = 'image/jpeg') => { const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').fillRect(0, 0, w, h); return new Uint8Array(await (await new Promise((r) => c.toBlob(r, type))).arrayBuffer()); };
      const names = ['a', 'b', 'c'], good = await jpeg(512, 512), identity = Array.from({ length: 32 }, (_, i) => (i - 16) / 5);
      const make = (j) => encodePhoto({ identity, habit: { a: 0.5, b: -0.25, c: 9 }, jpeg: j }, names), bytes = make(good), back = decodePhoto(bytes, names);
      const other = (f) => { const b = bytes.slice(); f(b); return decodePhoto(b, names); };
      // A few bytes that say they are 60000 x 60000.
      const bomb = make(good), sof = bomb.findIndex((v, i) => v === 0xff && bomb[i + 1] === 0xc0); bomb.set([0xea, 0x60, 0xea, 0x60], sof + 5);
      return { off: Math.max(...identity.map((v, i) => Math.abs(v - back.identity[i]))), habit: back.habit, same: back.jpeg.length === good.length && back.jpeg.every((v, i) => v === good[i]), size: jpegSize(good), limit: [MAX_BYTES, AVATAR_PHOTO_BYTES],
        bad: [null, 'x', [], new Uint8Array(0), bytes.slice(0, 40), decodePhoto(make(await jpeg(256, 512)), names), decodePhoto(make(await jpeg(512, 512, 'image/png')), names), decodePhoto(bomb, names), other((b) => { b[0] = 9; }), other((b) => { b[1] = 31; }), decodePhoto(make(new Uint8Array(70000)), names)].map((v) => v && v.identity ? 'taken' : decodePhoto(v, names)),
        otherList: decodePhoto(bytes, ['a']).habit };
    });
    expect(out.off).toBeLessThan(0.02);
    expect(out.habit.a).toBeCloseTo(0.5, 1); expect(out.habit.b).toBeCloseTo(-0.25, 1); expect(out.habit.c).toBeCloseTo(1.5, 1);
    expect(out.same).toBe(true);
    expect(out.size).toEqual([512, 512]);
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

  test('a head wears it, takes it off, and does without one it cannot read', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { codec, head } = sitter, c = document.createElement('canvas'); c.width = c.height = 512;
      const g = c.getContext('2d'); g.fillStyle = '#2060d0'; g.fillRect(0, 0, 512, 512);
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
      r.destroy();
      return { took, on, off, bad, again, back };
    });
    expect(out).toEqual({ took: [true, false, true, true], on: [true, true], off: [true, false], bad: [true, false], again: [true, true], back: [true, true] });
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
      _avatarPhotoServed.clear(); FaceAvatar.choose('me-film'); go(5, { id: 'mine', bytes }); need();   // you, drawn: measured, but no picture
      const film = [take(), _avatarPhotoMine, FaceAvatar.wearsPhoto('me-film'), FaceAvatar.wearsPhoto('me')];
      FaceAvatar.choose('me'); go(6, { id: 'mine', bytes }); stopAvatarSend(); take(); need();
      return { asked, worn, gone, wearing, own, blue, film, off: take() };
    }, frame);
    expect(out).toEqual({ asked: ['photo-need p2 abc 0'], worn: 'abc', gone: ['', 0], wearing: ['frame self  0', 'frame self mine 0', 'photo self mine 300'], own: 'mine', blue: ['frame self  0'], film: [['frame self  0'], null, false, true], off: [] });
  });

  test('what it sends is said where it is picked', async ({ page }) => {
    const said = await page.evaluate(() => { const p = document.getElementById('avatar-hint-me'); return [p.textContent, p.classList.contains('hidden')]; });
    expect(said[0]).toMatch(/still pictures of your face and sends everyone in the call/);
    expect(said[1]).toBe(false);
  });
});
