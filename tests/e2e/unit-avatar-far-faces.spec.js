// Faces too small for the face model in the whole picture (src/avatar/far-faces.js):
// the left and the right square of it are looked at too. The model is a stand-in
// that sees what a list of people says, in whatever picture it is given.
import { test, expect } from './fixtures.js';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const W = window._W = 1280, H = window._H = 720;
    window._mod = await import('/avatar/far-faces.js');
    window._cam = Object.assign(document.createElement('canvas'), { width: W, height: H });
    // People: [x, y] in the camera's picture, each a red disk 60 wide.
    window._paint = (people) => {
      const g = _cam.getContext('2d');
      g.fillStyle = '#0a0'; g.fillRect(0, 0, W, H);
      g.fillStyle = '#f00';
      for (const [x, y] of people) { g.beginPath(); g.arc(x, y, 30, 0, Math.PI * 2); g.fill(); }
    };
    const box = (x, y, w, h) => [[-30, 0], [30, 0], [0, -30], [0, 30]].map(([a, b]) => ({ x: (x + a) / w, y: (y + b) / h, z: 0.01 }));
    const F = 0.5 / Math.tan(31.5 * Math.PI / 180);
    window._found = (list, w, h) => ({
      faceLandmarks: list.map(([x, y]) => box(x, y, w, h)),
      faceBlendshapes: list.map(() => ({ categories: [{ categoryName: 'jawOpen', score: 1 }] })),
      facialTransformationMatrixes: list.map(([x, y]) => ({ data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (x - w / 2) / h / F * 90, -(y - h / 2) / h / F * 90, -90, 1] }))
    });
    window._made = [];
    // Sees a person whose middle is still red in the picture it is given, and wholly in it.
    window._make = (ghosts) => async () => {
      const eye = { looks: 0, closed: false, close() { eye.closed = true; }, detectForVideo(c) {
        eye.looks++;
        const x0 = _made.indexOf(eye) ? W - H : 0, g = c.getContext('2d');
        return _found(_people.map(([x, y]) => [x - x0, y]).filter(([x, y]) => x > 30 && x < H - 30 && (ghosts || g.getImageData(x, y, 1, 1).data[0] > 200)), H, H);
      } };
      _made.push(eye);
      return eye;
    };
    window._start = async (people, ghosts) => {
      window._people = people;
      _paint(people);
      const far = _mod.createFarFaces(_make(ghosts));
      far.look(_cam, W, H, _found([], W, H), 1, 0);      // asks for the two models
      await new Promise((ok) => setTimeout(ok, 20));
      return far;
    };
    window._where = (res) => res.faceLandmarks.map((l) => [Math.round((l[0].x + l[1].x) / 2 * W), Math.round(l[0].y * H)]).sort((a, b) => a[0] - b[0]);
  });
});

test('two squares as high as the picture that overlap; none in a picture that gains nothing', async ({ page }) => {
  const out = await page.evaluate(() => [[1280, 720], [1920, 1080], [640, 480], [720, 720], [720, 1280], [2400, 720]].map(([w, h]) => _mod.squares(w, h)));
  expect(out).toEqual([[0, 560], [0, 840], [0, 160], [], [], []]);
});

test('everybody is found once, at their place in the whole picture', async ({ page }) => {
  const out = await page.evaluate(async () => {
    const people = [[100, 300], [400, 200], [640, 360], [900, 320], [1200, 250]];
    const far = await _start(people), r = {};
    // The third is big enough for the whole picture; the first look at each square is a glance.
    const look = (n) => far.look(_cam, _W, _H, _found([people[2]], _W, _H), n, n);
    look(1000); look(1033);
    const res = look(1066);
    r.where = _where(res);
    r.lengths = [res.faceBlendshapes.length, res.facialTransformationMatrixes.length];
    // Their place in space is the one the whole picture would have given.
    const want = _found(people, _W, _H).facialTransformationMatrixes.map((m) => m.data.slice(12, 15));
    r.off = Math.max(...res.facialTransformationMatrixes.map((m) => Math.min(...want.map((t) => Math.hypot(...t.map((v, i) => v - m.data[12 + i]))))));
    r.size = res.faceLandmarks.map((l) => Math.round((l[1].x - l[0].x) * _W));
    return r;
  });
  expect(out.where).toEqual([[100, 300], [400, 200], [640, 360], [900, 320], [1200, 250]]);
  expect(out.lengths).toEqual([5, 5]);
  expect(out.off).toBeLessThan(0.001);
  expect(out.size).toEqual([60, 60, 60, 60, 60]);
});

test('a face still followed under the paint is not a second person', async ({ page }) => {
  const out = await page.evaluate(async () => {
    const people = [[200, 300], [640, 360]];
    const far = await _start(people, true);              // this model follows whom it cannot see
    const look = (n) => _where(far.look(_cam, _W, _H, _found([people[1]], _W, _H), n, n));
    look(1000); look(1033);
    return look(1066);
  });
  expect(out).toEqual([[200, 300], [640, 360]]);
});

test('with nobody further back it costs a glance now and then, one square at a time', async ({ page }) => {
  const out = await page.evaluate(async () => {
    const far = await _start([[640, 360]]), r = [];
    for (let n = 1000; n < 4000; n += 33) { const was = far.looks(); far.look(_cam, _W, _H, _found(_people, _W, _H), n, n); r.push(far.looks() - was); }
    const alone = far.looks();
    _people = [[200, 300], [640, 360]]; _paint(_people);
    for (let n = 4000; n < 7000; n += 33) far.look(_cam, _W, _H, _found([_people[1]], _W, _H), n, n);
    return { most: Math.max(...r), pictures: r.length, alone, busy: _made.map((e) => e.looks) };
  });
  expect(out.most).toBe(1);
  expect(out.alone).toBeLessThan(out.pictures / 8);
  expect(out.busy[0]).toBeGreaterThan(80);               // followed at every picture
  expect(out.busy[1]).toBeLessThan(15);                  // and the other square left alone
});

test('a picture with a face that cannot be placed is handed back as it is; stopping closes both models', async ({ page }) => {
  const out = await page.evaluate(async () => {
    const far = await _start([[200, 300]]);
    const odd = _found([[640, 360]], _W, _H);
    odd.facialTransformationMatrixes = [];
    const r = [far.look(_cam, _W, _H, odd, 9, 1000) === odd, far.look(_cam, _W, _H, null, 10, 1033)];
    far.stop();
    return r.concat(_made.map((e) => e.closed), far.look(_cam, _W, _H, odd, 11, 1066) === odd);
  });
  expect(out).toEqual([true, null, true, true, true]);
});

test('"only replace my head" looks there on a computer, not on a phone', async ({ page }) => {
  const out = await page.evaluate(async () => {
    const asked = [];
    FaceAvatar.startTracker = (s, f, o) => { asked.push([o.far, o.faces]); return { ready: Promise.resolve(true), setSource() {}, stop() {}, stats() { return {}; } }; };
    FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' }).stop();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' });
    FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' }).stop();
    return asked;
  });
  expect(out).toEqual([[true, 5], [false, 3]]);
});
