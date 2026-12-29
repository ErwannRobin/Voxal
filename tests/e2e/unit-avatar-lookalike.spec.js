import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';
import { lookalikeHelpers } from './_lookalike.js';

// The avatar that looks like its sender (docs/avatar-lookalike.md), without a
// camera or a tracker: somebody drawn on a canvas goes through the real
// measuring, wire format and drawing. How much it looks like real people is
// judged by eye, on real clips: scripts/avatar-lookalike/clips.mjs.

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(lookalikeHelpers);
});

const frame = `(seq) => FaceAvatar.encodeFrame({ seq, present: true, shapes: new Array(52).fill(0), q: [0, 0, 0, 1], t: [0, 0, -50] })`;

test.describe('wire format', () => {
  test('survives the round trip; main.js, which relays without the module, lets it through', async ({ page }) => {
    const out = await page.evaluate(() => {
      const { wire, traits } = lookalike;
      const t = traits({ long: [1.6, 0], beard: [1, 0.5, 0, 0], glasses: [1], face: traits().face.map((_, i) => ((i * 7) % 20 - 10) / 50) });
      const text = wire.encodeTraits(t), back = wire.decodeTraits(text);
      return { off: Math.max(...Object.keys(t).flatMap((k) => t[k].map((v, i) => Math.abs(v - back[k][i])))), same: Object.keys(back).sort().join() === Object.keys(t).sort().join(),
        chars: text.length, declared: wire.TRAIT_CHARS, max: AVATAR_TRAITS_CHARS };
    });
    expect(out.off).toBeLessThan(0.02);
    expect(out.same).toBe(true);
    expect(out.chars).toBe(out.declared);
    expect(out.chars).toBeLessThanOrEqual(out.max);
  });

  test('anything else is null, and any bytes at all stay inside their ranges', async ({ page }) => {
    const out = await page.evaluate(() => {
      const { wire, text } = lookalike, good = text({}), n = wire.TRAIT_BYTES;
      const wild = wire.decodeTraits(btoa(String.fromCharCode(1) + String.fromCharCode(...Array.from({ length: n - 1 }, (_, i) => (i * 151) % 256))));
      return { bad: [null, 7, {}, '', good.slice(4), good + 'AAAA', '!'.repeat(good.length), btoa(String.fromCharCode(9) + atob(good).slice(1))].map((x) => wire.decodeTraits(x)),
        ok: Object.values(wild).flat().every((v) => Number.isFinite(v) && v >= -0.6 && v <= 255) };
    });
    expect(out.bad.every((x) => x === null)).toBe(true);
    expect(out.ok).toBe(true);
  });
});

test.describe('measuring', () => {
  test.beforeEach(async ({ page }) => {
    // `film()`: a camera, and a capture fed from it 25 times a second.
    await page.evaluate(async () => {
      const { createTraitCapture } = await import('/avatar/traits-capture.js');
      window.film = (segment = lookalike.segment) => {
        const cam = document.createElement('canvas');
        cam.width = 640; cam.height = 480;
        const g = cam.getContext('2d', { willReadFrequently: true }), made = [], capture = createTraitCapture({ segment, onTraits: (t) => made.push(t) });
        let now = 1000;
        const hold = async (ms, who, shapes = {}, yaw = 0) => {
          if (who) lookalike.hair = who.hair || [70, 40, 30];
          for (let t = 0; t < ms; t += 40) {
            now += 40;
            capture.feed(cam, who && lookalike.shoot(g, who), 640, 480, [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], (n) => shapes[n] || 0, now);
            while (capture.info().busy) await new Promise((r) => setTimeout(r, 1));
          }
        };
        return { made, capture, hold };
      };
    });
  });

  test('by itself, within a second: colours, and hair that is short', async ({ page }) => {
    const t = await page.evaluate(async () => { const f = film(); await f.hold(1000, { seed: 1, skin: [200, 150, 120], hair: [90, 40, 20] }); return f.made.at(-1); });
    const near = (a, b, by) => a.forEach((v, i) => expect(Math.abs(v - b[i]), a.map(Math.round) + ' for ' + b).toBeLessThan(by));
    near(t.skin, [200, 150, 120], 25);
    near(t.hair, [90, 40, 20], 12);
    near(t.shirt, [60, 90, 160], 15);
    near(t.lips, [176, 92, 86], 30);
    expect(t.long).toEqual([0, 0]);
    // The drawn head has hair up to 1.4 above the eyes, and a face like the plain 3D head's.
    expect(Math.abs(t.reach[6] - 1.4)).toBeLessThan(0.05);
    expect(Math.max(...t.face.map(Math.abs))).toBeLessThan(0.03);
    expect(t.glasses[0]).toBeLessThan(0.5);
    expect(Math.max(...t.beard)).toBeLessThan(0.2);
  });

  test('long hair, glasses and a beard are each seen, and alone', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const res = {};
      for (const k of ['long', 'glasses', 'beard']) { const f = film(); await f.hold(1000, { seed: 1, [k]: true }); const t = f.made.at(-1); res[k] = [Math.min(...t.long) > 1.2, t.glasses[0] > 0.5, t.beard[0] > 0.5 && t.beard[1] > 0.5]; }
      return res;
    });
    expect(out).toEqual({ long: [true, false, false], glasses: [false, true, false], beard: [false, false, true] });
  });

  test('nothing from a face turned away or nobody; the same person is not sent twice', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const f = film(), who = { seed: 1 };
      await f.hold(1500, who, {}, 0.9);
      await f.hold(500, null);
      const before = f.made.length;
      await f.hold(3000, who);
      return { before, after: f.made.length };
    });
    expect(out).toEqual({ before: 0, after: 1 });
  });

  test('someone else sits down: measured again, without being asked', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const f = film();
      await f.hold(2500, { seed: 1, skin: [230, 185, 160], hair: [30, 25, 25] });
      const first = f.made.at(-1).skin[0];
      await f.hold(4000, { seed: 6, skin: [120, 80, 60], hair: [150, 100, 40], long: true });
      const t = f.made.at(-1);
      return { first, skin: t.skin[0], hair: t.hair[0], long: Math.min(...t.long) };
    });
    expect(out.first).toBeGreaterThan(200);
    expect(out.skin).toBeLessThan(150);
    expect(out.hair).toBeGreaterThan(130);
    expect(out.long).toBeGreaterThan(1.2);
  });
});

test.describe('drawing', () => {
  test('the cartoon until the traits come, then a head with that skin, hair and glasses', async ({ page }) => {
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), r = FaceAvatar.createRenderer({ seed: 'p', style: 'me', width: 320, height: 240 }), g = r.canvas.getContext('2d');
      let seq = 0;
      const wear = async (over) => {
        const took = r.setTraits(typeof over === 'string' ? over : lookalike.text(over)), three = await r.ready3d();
        r.push(FaceAvatar.decodeFrame(make(++seq))); r._settle();
        const px = g.getImageData(0, 0, 320, 240).data, mean = (x, y, w, h) => { let s = 0; for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) s += px[4 * (j * 320 + i)] + px[4 * (j * 320 + i) + 1] + px[4 * (j * 320 + i) + 2]; return s / (3 * w * h); };
        return { took, three, px, cheek: mean(130, 125, 8, 8), chin: mean(155, 168, 10, 8) };
      };
      const apart = (a, b) => { let n = 0; for (let i = 0; i < a.px.length; i += 4) if (Math.abs(a.px[i] - b.px[i]) > 25) n++; return n; };
      const before = await r.ready3d();
      const light = await wear({}), again = await wear({}), dark = await wear({ skin: [110, 70, 50] }), long = await wear({ long: [2, 2] }), glasses = await wear({ glasses: [1] });
      let beard, junk;
      // A slow computer goes over to simpler hair and shadows, once (stage.js): not between these two.
      for (let i = 0; i < 3 && !(junk && apart(beard, junk) < 50); i++) { beard = await wear({ beard: [1, 1, 1, 1] }); junk = await wear('x'.repeat(lookalike.wire.TRAIT_CHARS)); }
      const res = { before, took: [light.took, again.took], three: [light.three, dark.three, junk.three, r.is3d()], cheeks: [light.cheek, dark.cheek], chins: [light.chin, beard.chin],
        long: apart(light, long), glasses: apart(light, glasses), junk: apart(beard, junk) };
      r.destroy();
      return res;
    }, frame);
    expect(out.before).toBe(false);
    expect(out.took).toEqual([true, false]);
    expect(out.three).toEqual([true, true, false, true]);      // what cannot be read changes nothing
    expect(out.junk).toBeLessThan(50);
    expect(out.cheeks[0] - out.cheeks[1]).toBeGreaterThan(50);
    expect(out.chins[0] - out.chins[1]).toBeGreaterThan(40);
    expect(out.long).toBeGreaterThan(300);
    expect(out.glasses).toBeGreaterThan(100);
  });

  test('eyes that read half shut when open are drawn open, and still blink', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const mod = await import('/avatar/gnm-head.js'), { traits } = lookalike;
      const cv = document.createElement('canvas'); cv.width = 640; cv.height = 480;
      const g = cv.getContext('2d', { willReadFrequently: true });
      const whites = async (rest, blink) => {
        const h = await mod.createHead({ seed: 1, traits: traits({ lids: [rest, rest] }), shapeNames: FaceAvatar.BLENDSHAPES });
        const shapes = FaceAvatar.BLENDSHAPES.map((n) => /eyeBlink/.test(n) ? blink : 0);
        g.clearRect(0, 0, 640, 480);
        h.draw(g, 640, 480, { shapes, shape: (n) => shapes[FaceAvatar.BLENDSHAPES.indexOf(n)], q: [0, 0, 0, 1], t: [0, 0, -50], hands: [], room: 0 });
        h.dispose();
        // The eyes alone: the light beside the nose, just below, is as pale as they are.
        const px = g.getImageData(250, 175, 140, 32).data;
        let n = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i + 2] > 120 && px[i] - px[i + 2] < 45) n++;
        return n;
      };
      return { open: await whites(0, 0), read: await whites(0.4, 0.4), shut: await whites(0.4, 1) };
    });
    expect(out.read).toBeGreaterThan(out.open * 0.9);
    expect(out.shut).toBeLessThan(out.open * 0.4);
  });
});

test.describe('in the room', () => {
  test('the host relays the traits and wears them; too long or not text is dropped alone', async ({ page }) => {
    await seedRoom(page, { selfId: 'host-1', isHost: true, connections: [{ id: 'p1' }, { id: 'p2' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), sent = [];
      connections.get('p2').data.send = (m) => { if (m.type === 'avatar-frame') sent.push(m.p === undefined ? null : m.p.length); };
      const a = lookalike.text({}), b = lookalike.text({ long: [2, 2] });
      let seq = 0;
      const send = (p) => { relayAvatarFrameAtHost('p1', make(++seq), undefined, undefined, undefined, 'me', p); const t = _avatarReceivers.get('p1').renderer.traits(); return t === a ? 'a' : t === b ? 'b' : t; };
      const seen = [send(undefined), send(a), send(b)];       // the last too soon after the other
      await new Promise((r) => setTimeout(r, AVATAR_TRAITS_MS + 50));
      seen.push(send(b), send('x'.repeat(AVATAR_TRAITS_CHARS + 1)), send({}));
      return { seen, sent, n: a.length };
    }, frame);
    expect(out.seen).toEqual([null, 'a', 'a', 'b', 'b', 'b']);
    expect(out.sent).toEqual([null, out.n, out.n, out.n, null, null]);
  });

  test('traits are sent only by who wears that avatar, and dress their own view too', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), sent = [];
      connections.get('host-1').data.send = (m) => { if (m.type === 'avatar-frame') sent.push([m.a || 'cartoon', !!m.p]); };
      let push;
      FaceAvatar.startTracker = (s, onFrame) => { push = onFrame; return { ready: Promise.resolve(true), setSource() {}, stop() {}, stats: () => ({}) }; };
      const c = document.createElement('canvas'); c.getContext('2d');
      FaceAvatar.choose('me');
      startAvatarSend(c.captureStream(5));
      let seq = 0;
      const go = (traits) => { const f = make(++seq); push(f, FaceAvatar.decodeFrame(f), { traits }); };
      const text = lookalike.text({});
      go(null); go(text);
      const own = _avatarSend.renderer.traits() === text, three = await _avatarSend.renderer.ready3d();
      FaceAvatar.choose('blue'); go(text);
      stopAvatarSend();
      return { sent, own, three };
    }, frame);
    expect(out).toEqual({ sent: [['me', false], ['me', true], ['blue', false]], own: true, three: true });
  });

  test('it is one of the avatars to pick, by name, once there are pictures of you', async ({ page }) => {
    const out = await page.evaluate(async () => { await FaceAvatar.saveMe({ photo: new Uint8Array([1]), traits: lookalike.text({}) }); const b = document.querySelector('#avatar-picker [data-avatar="me"]'); b.click(); return [b.title, b.getAttribute('aria-checked'), FaceAvatar.readChoice()]; });
    expect(out).toEqual(['Looks like me', 'true', 'me']);
  });
});

test.describe('the real hair model', () => {
  test('loads, gives a value a pixel, and stops when closed', async ({ page }) => {
    const served = await page.evaluate(async () => (await Promise.all(['vision_bundle.mjs', 'hair_segmenter.tflite'].map((f) => fetch('assets/seg/' + f, { method: 'HEAD' })))).every((r) => r.ok));
    test.skip(!served, 'vision runtime or hair model not staged');
    test.setTimeout(60_000);
    const out = await page.evaluate(async () => {
      const rt = await VideoEffects.loadVisionRuntime(), c = document.createElement('canvas');
      c.width = c.height = 384;
      const g = c.getContext('2d'); g.fillStyle = '#8899aa'; g.fillRect(0, 0, 384, 384);
      const s = FaceAvatar.createHairSegmenter(rt), m = await s.segment(c);
      s.close();
      return { n: m.length, some: m.some((v) => v > 0.5), after: await s.segment(c) };
    });
    expect(out).toEqual({ n: 384 * 384, some: false, after: null });
  });
});
