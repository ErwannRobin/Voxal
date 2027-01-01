import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';
import { lookalikeHelpers } from './_lookalike.js';

// Another haircut on the avatar that looks like its sender ("Change my hair",
// src/avatar/haircut.js, docs/avatar-lookalike.md), without a camera or anybody's
// picture: their own hair is one no haircut has, bright green.

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(lookalikeHelpers);
});

const frame = `(seq) => FaceAvatar.encodeFrame({ seq, present: true, shapes: new Array(52).fill(0), q: [0, 0, 0, 1], t: [0, 0, -50] })`;

// In the page: greenPhoto(style) → the photo of a grey face with a cap of green hair;
// hues(canvas) → how many pixels of it are green, and how many red.
function greenHelpers() {
  window.greenPhoto = async (style = 'natural') => {
    const [file, codec, { discAt }] = await Promise.all(['gnm-file', 'photo', 'photo-hair'].map((f) => import(`/avatar/${f}.js`)));
    const head = file.parse(await (await fetch('/assets/avatar/gnm-head.bin')).arrayBuffer(), 'VXGH'), { SIDE, HAIR: S, HIGH } = codec;
    const part = (on) => { const pixels = new Uint8ClampedArray(4 * S * S); for (let o = 0; o < S * S; o++) pixels.set([20, 190, 40, on((o % S + 0.5) / S, (Math.floor(o / S) + 0.5) / S) ? 255 : 0], 4 * o); return { pixels }; };
    const cap = part((u, v) => { const d = discAt(2 * u - 1, 2 * v - 1); return d[1] > 0.62 || (d[2] < 0.3 && d[1] > -0.4); }), c = document.createElement('canvas');
    c.width = SIDE; c.height = HIGH; c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(codec.layOut(new Uint8ClampedArray(4 * SIDE * SIDE).fill(170), part(() => false), cap)), SIDE, HIGH), 0, 0);
    const jpeg = new Uint8Array(await (await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95))).arrayBuffer());
    return codec.encodePhoto({ identity: new Array(32).fill(0), habit: {}, jpeg, style, thick: new Uint8Array(1600).fill(50) }, codec.restingShapes(head));
  };
  window.hues = (canvas) => {
    const { width: w, height: h } = canvas, px = canvas.getContext('2d').getImageData(0, 0, w, h).data; let green = 0, red = 0;
    for (let i = 0; i < px.length; i += 4) { if (px[i + 1] > px[i] + 12 && px[i + 1] > px[i + 2] + 12) green++; if (px[i] > px[i + 1] + 60 && px[i] > px[i + 2] + 60) red++; }
    return { green: Math.round(1e3 * green / (w * h)), red: Math.round(1e3 * red / (w * h)) };
  };
}

test.describe('on the wire', () => {
  test('every haircut comes back as it was; anything else is none, and any bytes at all are safe', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { encodeCut, decodeCut, wholeCut, CUT_CHARS } = await import('/avatar/haircut.js'), { HAIR_STYLES } = await import('/avatar/hair.js');
      const cuts = HAIR_STYLES.map((hairStyle, i) => wholeCut({ hairStyle, hair: i % 2 ? '#12aBff' : null, tips: i % 3 ? null : '#ffffff', length: i / 30, volume: 1, curl: 0, fringe: 0.4, tipsMix: 0.6 }));
      const back = cuts.map((c) => decodeCut(encodeCut(c))), far = Math.max(...cuts.flatMap((c, i) => ['length', 'volume', 'curl', 'fringe', 'tipsMix'].map((k) => Math.abs(c[k] - back[i][k]))));
      const good = encodeCut(cuts[1]), bytes = atob(good), other = (i, v) => btoa(bytes.slice(0, i) + String.fromCharCode(v) + bytes.slice(i + 1));
      const junk = [null, undefined, 7, {}, '', 'x', good + 'AAAA', good.slice(4), '!'.repeat(CUT_CHARS), other(0, 9), other(1, HAIR_STYLES.length)].map(decodeCut);
      let odd = 0;
      for (let i = 0; i < 300; i++) { const c = decodeCut(btoa(String.fromCharCode(1, i % HAIR_STYLES.length, ...Array.from({ length: 12 }, (_, k) => (i * 37 + k * 91) % 256)))); if (!c || encodeCut(c).length !== CUT_CHARS || JSON.stringify(decodeCut(encodeCut(c))) !== JSON.stringify(c)) odd++; }
      return { names: back.every((c, i) => c.hairStyle === cuts[i].hairStyle && c.hair === cuts[i].hair && c.tips === cuts[i].tips), far, junk: junk.every((v) => v === null), odd, whole: wholeCut({ hairStyle: 'nope', hair: 'red', length: 7, curl: 'x', volume: null }), room: [CUT_CHARS, AVATAR_CUT_CHARS] };
    });
    expect(out.names).toBe(true);
    expect(out.far).toBeLessThan(0.003);
    expect(out.junk).toBe(true);
    expect(out.odd).toBe(0);
    expect(out.whole).toEqual({ hairStyle: 'none', hair: null, tips: null, length: 1, volume: 0.5, curl: 0, fringe: 0, tipsMix: 0 });
    expect(out.room[0]).toBeLessThanOrEqual(out.room[1]);
  });

  test('the closest one to somebody\'s hair is one of the haircuts, in their own colour, and tight short curls are not a shaved head', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { closestCut } = await import('/avatar/haircut.js'), { HAIR_STYLES } = await import('/avatar/hair.js');
      const short = { reach: Array(13).fill(1.0), long: [0, 0] }, of = (over) => closestCut(lookalike.traits(over)), all = [of({}), of({ long: [2, 2] }), of(short), of({ ...short, curl: [1] })];
      return { known: all.every((c) => HAIR_STYLES.includes(c.hairStyle) && c.hair === null && c.tips === null), long: all[1].length > all[0].length || all[1].hairStyle !== all[0].hairStyle, curls: all[3].hairStyle };
    });
    expect(out.known).toBe(true);
    expect(out.long).toBe(true);
    expect(out.curls).not.toBe('buzz');
  });
});

test.describe('worn', () => {
  test('in place of the hair of the pictures, in the colour chosen; taken off, their own is back', async ({ page }) => {
    test.setTimeout(90_000);
    const wrong = []; page.on('console', (m) => { if (/shader|WebGL|THREE/i.test(m.text()) && m.type() === 'error') wrong.push(m.text().slice(0, 200)); });
    await page.evaluate(greenHelpers);
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), { encodeCut } = await import('/avatar/haircut.js'), text = lookalike.text({}), red = encodeCut({ hairStyle: 'bob', hair: '#e01818' });
      const looks = async (style) => {
        const r = FaceAvatar.createRenderer({ seed: 'p', style, width: 320, height: 240 }), got = [];
        r.setPhoto({ id: style, bytes: await greenPhoto(style === 'me' ? 'natural' : style.slice(3)) });
        let seq = 0;
        for (const cut of ['', red, 'junk', undefined]) { r.setTraits(text, cut); await r.ready3d(); r.push(FaceAvatar.decodeFrame(make(++seq))); r._settle(); const h = hues(r.canvas); got.push([h.green > 15, h.red > 15]); }
        r.destroy();
        return got;
      };
      return { me: await looks('me'), comic: await looks('me-comic') };
    }, frame);
    const own = [true, false], cut = [false, true];
    expect(out).toEqual({ me: [own, cut, own, own], comic: [own, cut, own, own] });
    expect(wrong).toEqual([]);
  });

  test('the statue\'s is of its stone, and the style without a photo wears one too', async ({ page }) => {
    await page.evaluate(greenHelpers);
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), { encodeCut } = await import('/avatar/haircut.js'), text = lookalike.text({}), red = encodeCut({ hairStyle: 'long', hair: '#e01818' }), got = {};
      for (const style of ['me-statue', 'me-anime']) {
        const r = FaceAvatar.createRenderer({ seed: 'p', style, width: 320, height: 240 });
        if (style !== 'me-anime') r.setPhoto({ id: style, bytes: await greenPhoto('statue') });
        r.setTraits(text, red); await r.ready3d(); r.push(FaceAvatar.decodeFrame(make(1))); r._settle();
        got[style] = [r.is3d(), hues(r.canvas).red > 15];
        r.destroy();
      }
      return got;
    }, frame);
    expect(out).toEqual({ 'me-statue': [true, false], 'me-anime': [true, true] });
  });
});

test.describe('in the room', () => {
  test('goes with the traits, at once when it changes, and only on an avatar that is them', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { encodeCut } = await import('/avatar/haircut.js'), a = encodeCut({ hairStyle: 'bob' }), b = encodeCut({ hairStyle: 'afro' }), got = [], name = (c) => (c === a ? 'a' : c === b ? 'b' : c);
      const lm = { detectForVideo: () => ({ faceBlendshapes: [{ categories: [{ categoryName: 'jawOpen', score: 0.2 }] }], faceLandmarks: [Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }))], facialTransformationMatrixes: [{ data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -50, 1] }] }), close() {} };
      VideoEffects.loadVisionRuntime = async () => ({ mod: { FaceLandmarker: { createFromOptions: async () => lm } }, FaceLandmarker: { createFromOptions: async () => lm }, fileset: {} });
      await FaceAvatar.saveMe({ photo: new Uint8Array([1, 2, 3]), traits: lookalike.text({}) });
      FaceAvatar.saveCut(a); FaceAvatar.choose('me');
      const c = document.createElement('canvas'); c.width = 64; c.height = 48;
      const g = c.getContext('2d'), paint = setInterval(() => { g.fillStyle = '#' + Math.random().toString(16).slice(2, 8); g.fillRect(0, 0, 64, 48); }, 30);
      const t = FaceAvatar.startTracker(c.captureStream(20), (f, d, extras) => got.push([!!extras.traits, name(extras.cut)]));
      await t.ready;
      const until = async (ok) => { const end = performance.now() + 6000; while (!ok() && performance.now() < end) await new Promise((r) => setTimeout(r, 20)); };
      const next = async (f) => { f(); const at = got.length; await until(() => got.slice(at).some((x) => x[0])); const i = got.slice(at).findIndex((x) => x[0]); return [i >= 0 && i < 4, got[at + i][1]]; };
      await until(() => got.some((x) => x[0]));
      const first = got.find((x) => x[0]), change = await next(() => FaceAvatar.saveCut(b)), none = await next(() => FaceAvatar.saveCut(''));
      FaceAvatar.saveCut(a); FaceAvatar.choose('film1');
      await until(() => got.at(-1)[0]); const at = got.length; await until(() => got.length > at + 8);
      const film = got.slice(at + 1).some((x) => x[1]);
      t.stop(); clearInterval(paint);
      return { first, change, none, film, alone: got.some((x) => x[1] && !x[0]) };
    });
    expect(out).toEqual({ first: [true, 'a'], change: [true, 'b'], none: [true, null], film: false, alone: false });
  });

  test('the host passes it on and wears it; too long, not text or without the traits is dropped alone', async ({ page }) => {
    await seedRoom(page, { selfId: 'host-1', isHost: true, connections: [{ id: 'p1' }, { id: 'p2' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), { encodeCut } = await import('/avatar/haircut.js'), text = lookalike.text({}), cut = encodeCut({ hairStyle: 'bob' }), sent = [], worn = [];
      connections.get('p2').data.send = (m) => { if (m.type === 'avatar-frame') sent.push([!!m.p, m.c === cut ? 'cut' : m.c]); };
      let seq = 0;
      for (const [p, c] of [[text, cut], [undefined, cut], [text, 'x'.repeat(AVATAR_CUT_CHARS + 1)], [text, cut], [text, {}], [text, undefined]]) {
        const before = _avatarReceivers.get('p1');
        if (before) before.traitsAt = -AVATAR_TRAITS_MS;       // as if the last were long ago
        relayAvatarFrameAtHost('p1', make(++seq), undefined, undefined, undefined, 'me', p, undefined, undefined, undefined, undefined, c);
        worn.push(_avatarReceivers.get('p1').renderer.cut() === cut);
      }
      return { sent, worn };
    }, frame);
    expect(out.sent).toEqual([[true, 'cut'], [false, undefined], [true, undefined], [true, 'cut'], [true, undefined], [true, undefined]]);
    expect(out.worn).toEqual([true, true, false, true, false, false]);
  });

  test('a guest wears what the host passes on, and sends its own with the frame', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }, { id: 'p2' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), { encodeCut } = await import('/avatar/haircut.js'), text = lookalike.text({}), cut = encodeCut({ hairStyle: 'bob' }), sent = [];
      connections.get('host-1').data.send = (m) => { if (m.type === 'avatar-frame') sent.push([!!m.p, m.c === cut]); };
      handleHostMessage({ type: 'avatar-frame', peerId: 'p2', f: make(1), a: 'me', p: text, c: cut });
      const theirs = _avatarReceivers.get('p2').renderer.cut() === cut;
      let push;
      FaceAvatar.startTracker = (s, onFrame) => { push = onFrame; return { ready: Promise.resolve(true), setSource() {}, stop() {}, stats: () => ({}) }; };
      const c = document.createElement('canvas'); c.getContext('2d');
      FaceAvatar.choose('me');
      startAvatarSend(c.captureStream(5));
      const go = (seq, extras) => { const f = make(seq); push(f, FaceAvatar.decodeFrame(f), extras); };
      go(1, { traits: text, cut }); const own = _avatarSend.renderer.cut() === cut;
      go(2, {}); go(3, { traits: text, cut: null });
      const off = _avatarSend.renderer.cut();
      stopAvatarSend();
      return { theirs, own, off, sent };
    }, frame);
    expect(out).toEqual({ theirs: true, own: true, off: '', sent: [[true, true], [false, false], [true, false]] });
  });
});

test.describe('Change my hair', () => {
  const picker = { '/': '#avatar-picker', '/settings.html': '#settings-avatar' };
  const saved = (page) => page.evaluate(async () => (await import('/avatar/haircut.js')).decodeCut(FaceAvatar.readCut()));

  for (const [path, where] of Object.entries(picker)) {
    test(`${path}: another haircut on the pictures there are, without a camera; Cancel changes nothing, their own is back in one click`, async ({ page }) => {
      test.setTimeout(180_000);      // a slow CI machine needs over 90 s
      await page.evaluate(() => localStorage.setItem('avatar-shading', 'plain'));      // drawn in software here: the simple hair
      await page.goto(path);
      await page.evaluate(lookalikeHelpers); await page.evaluate(greenHelpers);
      const button = where + ' + .avatar-more .avatar-hair-open', shown = () => page.evaluate((s) => { const b = document.querySelector(s); return !!b && !b.classList.contains('hidden'); }, button);
      expect(await shown()).toBe(false);                 // nobody's pictures, no hair to change
      await page.evaluate(async () => {
        navigator.mediaDevices.getUserMedia = async () => { throw new Error('no camera is needed'); };
        await FaceAvatar.saveMe({ photo: await greenPhoto(), traits: lookalike.text({}) }); FaceAvatar.choose('me');
      });
      await expect.poll(shown).toBe(true);
      const open = () => page.evaluate((s) => document.querySelector(s).click(), button);
      await open();
      const box = page.locator('.avatar-setup');
      await expect(box).toHaveAttribute('data-phase', 'hair');
      const own = box.getByRole('button', { name: 'My own hair' }), pressed = (l, on = true) => expect(l).toHaveAttribute('aria-pressed', String(on));
      await pressed(own);
      await expect(box.getByLabel('Length')).toBeHidden();
      // The two pictures of them: their own green hair, and a haircut.
      await expect(box.locator('.is-waiting')).toHaveCount(0, { timeout: 30_000 });
      const pics = await page.evaluate(() => [...document.querySelectorAll('.avatar-setup-two canvas')].map((c) => hues(c).green > 15));
      expect(pics).toEqual([true, false]);

      const cut = box.getByRole('button', { name: 'Haircut 12', exact: true });
      await cut.click();
      await pressed(cut); await pressed(own, false);
      await box.getByRole('button', { name: 'Hair colour #e2b45c' }).click();
      await box.getByRole('button', { name: 'Colour of the tips #3f7fe0' }).click();
      await box.getByLabel('Length').fill('80');
      // Another haircut keeps what they said themselves.
      await box.getByRole('button', { name: 'Haircut 13', exact: true }).click();
      await box.getByRole('button', { name: 'Save' }).click();
      await expect(box).toHaveCount(0, { timeout: 30_000 });
      const styles = await page.evaluate(async () => (await import('/avatar/hair.js')).HAIR_STYLES), made = await saved(page);
      expect(made).toMatchObject({ hairStyle: styles[12], hair: '#e2b45c', tips: '#3f7fe0' });
      expect(made.length).toBeCloseTo(0.8, 2);
      expect(made.tipsMix).toBeCloseTo(0.5, 2);
      expect(await page.evaluate(() => FaceAvatar.readStyle())).toBe('me');

      await open();
      await pressed(box.getByRole('button', { name: 'Haircut 13', exact: true }));
      await box.getByRole('button', { name: 'Haircut 1', exact: true }).click();       // no hair: nothing to say about it
      await expect(box.getByLabel('Length')).toBeHidden();
      await box.getByRole('button', { name: 'Cancel' }).click();
      await expect(box).toHaveCount(0);
      expect(await saved(page)).toEqual(made);

      await open();
      await own.click();
      await box.getByRole('button', { name: 'Save' }).click();
      await expect(box).toHaveCount(0, { timeout: 30_000 });
      expect(await page.evaluate(() => [FaceAvatar.readCut(), localStorage.getItem('avatar-hair')])).toEqual(['', null]);
    });
  }

  test('goes with the pictures when they are deleted, and the other window follows', async ({ page, context }) => {
    const prefs = await context.newPage();
    await prefs.goto('/settings.html');
    const text = await page.evaluate(async () => { await FaceAvatar.saveMe({ photo: new Uint8Array([1, 2, 3]), traits: lookalike.text({}) }); return (await import('/avatar/haircut.js')).encodeCut({ hairStyle: 'bob' }); });
    await prefs.evaluate((t) => FaceAvatar.saveCut(t), text);
    await expect.poll(() => page.evaluate(() => FaceAvatar.readCut())).toBe(text);
    expect(await page.evaluate(async () => [await FaceAvatar.forgetMe(), FaceAvatar.readCut(), localStorage.getItem('avatar-hair')])).toEqual([true, '', null]);
    await expect.poll(() => prefs.evaluate(() => FaceAvatar.readCut())).toBe('');
  });
});
