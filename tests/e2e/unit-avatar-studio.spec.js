import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';
import { lookalikeHelpers } from './_lookalike.js';

// Avatars made from a recipe (src/avatar/recipe.js) and the studio where one
// makes one's own (src/avatar/studio.js, docs/avatar-camera.md), without a
// camera or a tracker.

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

const frame = `(seq, named) => ({ seq, present: true, shapes: FaceAvatar.BLENDSHAPES.map((n) => (named || {})[n] || 0), q: [0, 0, 0, 1], t: [0, 0, -50] })`;

test.describe('recipe', () => {
  test('survives the wire, whoever it is; anything else is null, and any bytes at all are somebody', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const R = await import('/avatar/recipe.js'), { READY } = await import('/avatar/catalogue.js');
      const off = (a, b) => Object.keys(a).filter((k) => (typeof a[k] === 'number' ? Math.abs(a[k] - b[k]) > 0.005 : JSON.stringify(a[k]) !== JSON.stringify(b[k])));
      const people = Object.values(READY).map(R.whole), styles = new Set();
      for (let i = 0; i < 300; i++) { const r = R.randomRecipe(); styles.add(r.style); people.push(r); }
      const texts = people.map(R.encodeRecipe), good = texts[0];
      const n = atob(good).length, wild = Array.from({ length: 200 }, (_, k) => R.decodeRecipe(btoa(String.fromCharCode(2, ...Array.from({ length: n - 1 }, (_, i) => (i * 151 + k * 37 + i * k * 11) % 256)))));
      const fine = (r) => r && R.STYLES.includes(r.style) && R.HAIR_STYLES.includes(r.hairStyle) && R.TOPS.includes(r.top) && R.BEARDS.includes(r.beard) && R.GLASSES.includes(r.glasses) && R.EXTRAS.includes(r.extra)
        && ['skin', 'hair', 'tips', 'brow', 'eyes', 'lips', 'wear', 'wear2', 'frame', 'back'].every((k) => /^#[0-9a-f]{6}$/.test(r[k])) && Object.keys(R.BASE).every((k) => typeof r[k] !== 'number' || (Number.isFinite(r[k]) && r[k] >= 0));
      // What is stored must be let through by who keeps it and by who relays it.
      const kept = texts.every((t) => { FaceAvatar.saveRecipe(t, ''); return FaceAvatar.readRecipe() === t; });
      return { changed: people.flatMap((r, i) => off(r, R.decodeRecipe(texts[i]))), chars: Math.max(...texts.map((t) => t.length)), max: AVATAR_TRAITS_CHARS, styles: styles.size === R.STYLES.length, wild: wild.every(fine), kept,
        bad: [null, 7, {}, '', good.slice(4), good + 'AAAA', '!'.repeat(good.length), btoa(String.fromCharCode(9) + atob(good).slice(1))].map(R.decodeRecipe) };
    });
    expect(out.changed).toEqual([]);
    expect(out.chars).toBeLessThanOrEqual(out.max);
    expect(out).toMatchObject({ styles: true, wild: true, kept: true });
    expect(out.bad.every((x) => x === null)).toBe(true);
  });

  test('every option has its picture in the studio', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const R = await import('/avatar/recipe.js'), res = {};
      for (const [field, list] of Object.entries({ hairStyle: R.HAIR_STYLES, beard: R.BEARDS, glasses: R.GLASSES, extra: R.EXTRAS, top: R.TOPS })) {
        const i = new Image(); i.src = '/assets/avatar/studio/' + field + '.jpg'; await i.decode();
        res[field] = i.naturalWidth / i.naturalHeight - list.length;
      }
      return res;
    });
    expect(out).toEqual({ hairStyle: 0, beard: 0, glasses: 0, extra: 0, top: 0 });
  });
});

test.describe('worn', () => {
  test('your own avatar is drawn from its recipe, here and by the others; without one there is nothing to wear', async ({ page }) => {
    await seedRoom(page, { selfId: 'host-1', isHost: true, connections: [{ id: 'p1' }, { id: 'p2' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), R = await import('/avatar/recipe.js'), sent = [];
      localStorage.setItem('avatar-style', 'custom');
      const none = FaceAvatar.readStyle();
      const text = R.encodeRecipe(R.whole({ style: 'comic', skin: '#20e040', hairStyle: 'none' }));
      FaceAvatar.saveRecipe(text, '');
      connections.get('p2').data.send = (m) => { if (m.type === 'avatar-frame') sent.push([m.a, m.p === text]); };
      relayAvatarFrameAtHost('p1', FaceAvatar.encodeFrame(make(1)), undefined, undefined, undefined, 'custom', text);
      const theirs = _avatarReceivers.get('p1').renderer, mine = FaceAvatar.createRenderer({ seed: 'me' });
      const green = async (r) => {
        const ok = await r.ready3d();
        r.push(make(2)); r._settle();
        const d = r.canvas.getContext('2d').getImageData(r.canvas.width * 0.42, r.canvas.height * 0.3, r.canvas.width * 0.16, r.canvas.height * 0.2).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i + 1] > d[i] * 1.6 && d[i + 1] > d[i + 2] * 1.6) n++;
        return ok && r.is3d() && n / (d.length / 4) > 0.5;
      };
      const res = { none, worn: FaceAvatar.readStyle(), sent, theirs: await green(theirs), mine: await green(mine) };
      mine.destroy();
      return res;
    }, frame);
    expect(out).toEqual({ none: '3d', worn: 'custom', sent: [['custom', true]], theirs: true, mine: true });
  });

  test('its recipe goes out with the frames: at once, again now and then, and when it changes', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const R = await import('/avatar/recipe.js'), a = R.encodeRecipe(R.whole({ hairStyle: 'bun' })), b = R.encodeRecipe(R.whole({ hairStyle: 'afro' })), got = [];
      // A tracker whose model sees the same calm face in every picture.
      const lm = { detectForVideo: () => ({ faceBlendshapes: [{ categories: [{ categoryName: 'jawOpen', score: 0.2 }] }], faceLandmarks: [Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }))], facialTransformationMatrixes: [{ data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -50, 1] }] }), close() {} };
      VideoEffects.loadVisionRuntime = async () => ({ mod: { FaceLandmarker: { createFromOptions: async () => lm } }, FaceLandmarker: { createFromOptions: async () => lm }, fileset: {} });
      FaceAvatar.saveRecipe(a, '');
      const c = document.createElement('canvas'); c.width = 64; c.height = 48;
      const g = c.getContext('2d'), paint = setInterval(() => { g.fillStyle = '#' + Math.random().toString(16).slice(2, 8); g.fillRect(0, 0, 64, 48); }, 30);
      const t = FaceAvatar.startTracker(c.captureStream(20), (f, d, extras) => got.push(extras.traits === a ? 'a' : extras.traits === b ? 'b' : extras.traits));
      await t.ready;
      const until = async (n) => { const end = performance.now() + 6000; while (got.filter(Boolean).length < n && performance.now() < end) await new Promise((r) => setTimeout(r, 20)); };
      await until(2);
      const running = FaceAvatar.tracking(), first = got[0], often = got.filter(Boolean).length < got.length;
      FaceAvatar.saveRecipe(b, '');
      const at = got.length;
      await until(3);
      const change = got.slice(at).findIndex(Boolean), changed = got[at + change];
      FaceAvatar.choose('blue');
      const quiet = got.length;
      await new Promise((r) => setTimeout(r, 1400));
      t.stop(); clearInterval(paint);
      return { first, often, soon: change >= 0 && change < 3, changed, blue: got.slice(quiet + 1).filter(Boolean).length, running, after: FaceAvatar.tracking() };
    });
    expect(out).toEqual({ first: 'a', often: true, soon: true, changed: 'b', blue: 0, running: true, after: false });
  });

  test('"Looks like me" in every style, without a photo: the traits draw it, or stand in until the photo is there', async ({ page }) => {
    test.setTimeout(60_000);
    await page.evaluate(lookalikeHelpers);
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk), text = lookalike.text({ glasses: [1] }), shots = [], res = {};
      for (const style of FaceAvatar.LIKE_STYLES) {
        const id = FaceAvatar.likeId(style), r = FaceAvatar.createRenderer({ seed: 'x', style: id, width: 240, height: 180 });
        r.setTraits(text);
        const ok = await r.ready3d();
        r.push(make(1)); r._settle();
        const d = r.canvas.getContext('2d').getImageData(0, 0, 240, 180).data;
        const far = (e) => { let n = 0; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - e[i]) + Math.abs(d[i + 1] - e[i + 1]) + Math.abs(d[i + 2] - e[i + 2]) > 40) n++; return n; };
        if (ok && r.is3d() && FaceAvatar.needsMore(id) && id.length <= AVATAR_ID_CHARS) res[id] = shots.every((e) => far(e) > 4000);
        shots.push(d);
        r.destroy();
      }
      return res;
    }, frame);
    expect(Object.keys(out)).toEqual(await page.evaluate(() => FaceAvatar.LIKE_STYLES.map(FaceAvatar.likeId)));
    // These have a drawing of their own from the traits alone; the rest borrow one of them.
    for (const id of ['me', 'me-film', 'me-anime', 'me-manga', 'me-comic', 'me-paint', 'me-sketch']) expect([id, out[id]]).toEqual([id, true]);
  });
});

test.describe('studio', () => {
  const picker = { '/': '#avatar-picker', '/settings.html': '#settings-avatar' };
  const open = (page, where) => page.evaluate((s) => document.querySelector(s + ' + .avatar-more .avatar-studio-open').click(), where);
  const stored = (page) => page.evaluate(async () => { const t = FaceAvatar.readRecipe(); return t && (await import('/avatar/recipe.js')).decodeRecipe(t); });

  for (const [path, where] of Object.entries(picker)) {
    test(`${path}: made, saved and worn; opened again it is still the same; Cancel changes nothing`, async ({ page }) => {
      test.setTimeout(180_000);      // draws a head at every choice: a slow CI machine needs over 90 s
      await page.goto(path);
      // Nothing made yet: its chip opens the studio.
      await page.evaluate((s) => document.querySelector(s + ' [data-avatar="custom"]').click(), where);
      const studio = page.locator('.avatar-studio');
      await expect(studio).toBeVisible();
      expect(await page.evaluate(() => [FaceAvatar.readChoice(), localStorage.getItem('avatar-custom')])).toEqual(['off', null]);

      await studio.getByRole('button', { name: 'Manga' }).click();
      await studio.getByRole('tab', { name: 'Hair' }).click();
      await studio.getByRole('button', { name: 'Haircut 18' }).click();
      await expect(studio.getByRole('button', { name: 'Haircut 18' })).toHaveAttribute('aria-pressed', 'true');
      await studio.getByRole('button', { name: 'Hair colour #3f7fe0' }).click();
      await studio.getByRole('tab', { name: 'Face' }).click();
      await studio.getByLabel('Jaw').fill('90');
      await studio.getByRole('button', { name: 'Save and wear' }).click();
      await expect(studio).toHaveCount(0, { timeout: 30_000 });

      const made = await stored(page), styles = await page.evaluate(async () => (await import('/avatar/recipe.js')).HAIR_STYLES);
      expect(made).toMatchObject({ style: 'manga', hairStyle: styles[17], hair: '#3f7fe0' });
      expect(made.jaw).toBeCloseTo(0.9, 2);
      expect(await page.evaluate((s) => { const b = document.querySelector(s + ' [data-avatar="custom"]'); return [FaceAvatar.readChoice(), b.getAttribute('aria-checked'), /^url\("data:image\/jpeg/.test(b.style.backgroundImage)]; }, where)).toEqual(['custom', 'true', true]);

      await open(page, where);
      await studio.getByRole('tab', { name: 'Hair' }).click();
      await expect(studio.getByRole('button', { name: 'Haircut 18' })).toHaveAttribute('aria-pressed', 'true');
      await studio.getByRole('button', { name: 'Surprise me' }).click();
      await studio.getByRole('button', { name: 'Cancel' }).click();
      await expect(studio).toHaveCount(0);
      expect(await stored(page)).toEqual(made);
    });
  }

  test('follows a change made in the other window', async ({ page, context }) => {
    const prefs = await context.newPage();
    await prefs.goto('/settings.html');
    const text = await page.evaluate(async () => { const R = await import('/avatar/recipe.js'); window._r = FaceAvatar.createRenderer({ seed: 'a', width: 64, height: 48 }); return R.encodeRecipe(R.whole({ hairStyle: 'bun' })); });
    await prefs.evaluate((t) => FaceAvatar.saveRecipe(t, ''), text);
    await expect.poll(() => page.evaluate(() => [window._r.style(), window._r.traits(), FaceAvatar.readStyle()])).toEqual(['custom', text, 'custom']);
    await page.evaluate(() => window._r.destroy());
  });

  test('keys stay in it: no talking to the room, arrows between the tabs, Escape closes it', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    await page.evaluate(() => { showScreen('room'); window._keys = []; for (const t of ['keydown', 'keyup']) document.addEventListener(t, (e) => { window._keys.push(t + ' ' + e.key); }); });
    await open(page, '#avatar-picker');
    const studio = page.locator('.avatar-studio'), tab = (name) => studio.getByRole('tab', { name });
    await expect(studio).toBeVisible();
    await tab('Style').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab('Face')).toHaveAttribute('aria-selected', 'true');
    await expect(tab('Face')).toBeFocused();
    await page.keyboard.press('Space');
    await page.keyboard.press('Escape');
    await expect(studio).toHaveCount(0);
    // Released after the studio has gone, which means nothing in a room.
    expect(await page.evaluate(() => window._keys)).toEqual(['keyup Escape']);
  });

  test('starts from your face, keeping the style and clothes, and lets the camera go', async ({ page }) => {
    test.setTimeout(90_000);
    await page.evaluate(lookalikeHelpers);
    await page.evaluate(() => {
      const cam = document.createElement('canvas'); cam.getContext('2d');
      window._cam = cam.captureStream(5);
      window._asked = 0;
      navigator.mediaDevices.getUserMedia = async () => { window._asked++; return window._cam; };
      let tell;
      FaceAvatar.measure = (fn) => { tell = fn; return () => { tell = null; }; };
      FaceAvatar.startTracker = () => { setTimeout(() => tell(lookalike.traits({ glasses: [1], beard: [1, 1, 1, 1], hair: [30, 200, 60] })), 50); return { ready: Promise.resolve(true), stop() { window._stopped = true; } }; };
    });
    await open(page, '#avatar-picker');
    const studio = page.locator('.avatar-studio');
    await studio.getByRole('button', { name: 'Comic' }).click();
    await studio.getByRole('tab', { name: 'Outfit' }).click();
    await studio.getByRole('button', { name: 'Outfit 6' }).click();
    await studio.getByRole('button', { name: 'Start from my face' }).click();
    await expect(studio.getByRole('status')).toHaveText('This is you. Now make it your own.');
    await studio.getByRole('button', { name: 'Save and wear' }).click();
    await expect(studio).toHaveCount(0, { timeout: 30_000 });
    const made = await stored(page), tops = await page.evaluate(async () => (await import('/avatar/recipe.js')).TOPS);
    expect(made).toMatchObject({ style: 'comic', top: tops[5] });
    expect(made.beard).not.toBe('none');
    expect(made.glasses).not.toBe('none');
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(made.hair.slice(i, i + 2), 16));
    expect(g).toBeGreaterThan(Math.max(r, b) * 1.5);
    expect(await page.evaluate(() => [window._asked, window._stopped, window._cam.getVideoTracks()[0].readyState])).toEqual([1, true, 'ended']);
  });

  test('a camera that is on is borrowed, not opened again nor stopped; one in a call of another window is left alone', async ({ page }) => {
    const stub = () => {
      const cam = document.createElement('canvas'); cam.getContext('2d');
      window._cam = cam.captureStream(5); window._asked = 0;
      navigator.mediaDevices.getUserMedia = async () => { window._asked++; return window._cam; };
      FaceAvatar.startTracker = (s) => { window._used = s === window._cam; return { ready: Promise.resolve(true), stop() {} }; };
    };
    await page.evaluate(stub);
    await page.evaluate(() => { localVideoStream = window._cam; });
    await open(page, '#avatar-picker');
    const studio = page.locator('.avatar-studio');
    await studio.getByRole('button', { name: 'Start from my face' }).click();
    await expect.poll(() => page.evaluate(() => window._used)).toBe(true);
    await studio.getByRole('button', { name: 'Cancel' }).click();
    expect(await page.evaluate(() => [window._asked, window._cam.getVideoTracks()[0].readyState])).toEqual([0, 'live']);

    await page.goto('/settings.html');
    await page.evaluate(stub);
    await page.evaluate(() => localStorage.setItem('room-active', '1'));
    await open(page, '#settings-avatar');
    await studio.getByRole('button', { name: 'Start from my face' }).click();
    await expect(studio.getByRole('status')).toContainText('Open the studio from the call');
    expect(await page.evaluate(() => [window._asked, window._used])).toEqual([0, undefined]);
  });
});
