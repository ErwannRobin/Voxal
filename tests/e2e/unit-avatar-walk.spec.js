import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';

// Walking round somebody's avatar (docs/avatar-camera.md, "Walking round an avatar"):
// each viewer's own camera, by hand, on a peer's tile. Nothing of it is ever sent.

const DEG = Math.PI / 180;

// Every step of a drag draws a 3D head, and CI draws it without a graphics chip: the
// lightest head (wire) wherever the picture does not matter, few steps, and more time.
test.describe.configure({ timeout: 90_000 });

// A room where peer-a wears `style`, before an office or none; its frames keep coming.
async function room(page, style, backdrop) {
  await seedRoom(page, { selfId: 'self', isHost: true, connections: [{ id: 'peer-a', pseudo: 'Ann' }, { id: 'peer-b', pseudo: 'Bob' }] });
  await page.evaluate(async ({ style, backdrop }) => {
    window._sent = [];
    connections.forEach((c) => { c.data.send = (m) => window._sent.push(m); });
    let seq = 0;
    window._style = style;
    const say = () => relayAvatarFrameAtHost('peer-a', FaceAvatar.encodeFrame({ seq: ++seq, present: true, shapes: new Array(FaceAvatar.BLENDSHAPES.length).fill(0), q: [0, 0, 0, 1], t: [0, 0, -50] }), undefined, backdrop, undefined, window._style);
    showScreen('room');
    say();
    window._say = say;
    window._saying = setInterval(say, 300);
    updateVideoStage();
    await _avatarReceivers.get('peer-a').renderer.ready3d();
  }, { style, backdrop });
  const tile = page.locator('.video-tile[data-peer-id="peer-a"]');
  await expect(tile).toBeVisible();
  return tile;
}
const around = (page) => page.evaluate(() => _avatarReceivers.get('peer-a').renderer.around());
async function drag(page, tile, dx, dy) {
  const b = await tile.boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx * b.width, y + dy * b.height, { steps: 2 });
  await page.mouse.up();
}

test.beforeEach(async ({ page }) => { await page.goto('/'); });

test('a drag walks round a peer’s 3D avatar, the wheel comes nearer, a double-click goes back, and nobody is told', async ({ page }) => {
  const tile = await room(page, 'wire');
  expect(await around(page)).toBe(null);
  await expect(tile).toHaveAttribute('title', /Drag/);      // by itself, once the head has loaded

  await drag(page, tile, 0.2, 0.1);
  const v = await around(page);
  expect(v.yaw).toBeLessThan(-20 * DEG);
  expect(v.pitch).toBeLessThan(0);            // pulled down: seen from above
  expect(v.zoom).toBe(1);
  // The end of a drag is no click: nothing was pinned.
  expect(await page.evaluate(() => _stagePinnedKey)).toBe(null);

  // All the way round: 40 degrees, and four times 80 more, is where it started. From
  // above it stops before the top, and from below before the shoulders.
  await drag(page, tile, 0.4, 0);
  await drag(page, tile, 0.4, 0);
  expect((await around(page)).yaw / DEG).toBeCloseTo(160, 0);      // behind, coming back on the other side
  await drag(page, tile, 0.4, 0.6);
  await drag(page, tile, 0.4, 0.6);
  const far = await around(page), lim = await page.evaluate(() => VideoEffects.WALK_LIMIT);
  expect(Math.abs(far.yaw / DEG)).toBeLessThan(2);
  expect(far.pitch).toBeGreaterThanOrEqual(-lim.down);
  expect(far.pitch).toBeLessThan(-lim.down * 0.9);
  for (let i = 0; i < 3; i++) await drag(page, tile, 0, -0.33);
  await drag(page, tile, 0, -0.33);
  const low = await around(page);
  expect(low.pitch).toBeLessThanOrEqual(lim.up);
  expect(low.pitch).toBeGreaterThan(lim.up * 0.8);

  await page.mouse.wheel(0, -5000);
  await expect.poll(async () => (await around(page)).zoom).toBeLessThan(0.95);
  for (let i = 0; i < 12; i++) await page.mouse.wheel(0, -400);
  await expect.poll(async () => (await around(page)).zoom).toBe(0.5);

  await tile.dblclick({ position: { x: 40, y: 40 } });
  await expect.poll(() => around(page)).toBe(null);

  const sent = await page.evaluate(() => _sent);
  const keys = new Set(sent.flatMap((m) => Object.keys(m)));
  expect([...keys].filter((k) => !['type', 'peerId', 'f', 'a'].includes(k) && sent.some((m) => m.type === 'avatar-frame' && k in m))).toEqual([]);
});

test('the picture changes with the walk, the head and the scene’s seen side both', async ({ page }) => {
  await room(page, 'wire');
  const out = await page.evaluate(async () => {
    const THREE = await import('/assets/three/three.min.js');
    const { walkRound } = await import('/avatar/stage.js'), { seenFrom } = await import('/avatar/backdrop.js');
    const seen = (yaw, pitch, p) => {
      const camera = new THREE.PerspectiveCamera(21, 4 / 3, 0.2, 40);
      camera.position.set(0, 0, 1);
      camera.lookAt(0, 0, 0);
      walkRound({ camera }, { yaw, pitch, zoom: 1 });
      return new THREE.Vector3(...p).project(camera).toArray();
    };
    const r = _avatarReceivers.get('peer-a').renderer, g = r.canvas.getContext('2d');
    const shot = () => { r._settle(); return g.getImageData(0, 0, 640, 480).data; };
    const front = shot();
    r.setAround({ yaw: -0.9, pitch: 0, zoom: 1 });
    const side = shot();
    let diff = 0;
    for (let i = 0; i < front.length; i++) diff += Math.abs(front[i] - side[i]);
    // Two times round, from high to low: a scene that ends somewhere never passes its
    // end, and never jumps.
    // The limits are tried on a scene that needs none, so that building one out
    // cannot take their test away.
    const { moveBetween } = await import('/avatar/backdrop.js'), D = Math.PI / 180, round = {};
    VideoScenes.byId('island').walk = { side: 24, above: 25 };
    for (const id of ['office', 'mountain', 'island', 'countryside', 'penthouse', 'cybercafe']) {
      const o = round[id] = { side: 0, above: 0, below: 0, step: 0, finite: true };
      let last = null;
      for (let i = 0; i <= 720; i += 2) {
        const w = { yaw: Math.atan2(Math.sin(i * D), Math.cos(i * D)), pitch: Math.cos(i * D / 4) * (i < 360 ? 45 : 80) * D, zoom: 1 };
        const s = seenFrom(id, null, w), m = moveBetween(null, s);
        const off = Math.abs(Math.atan2(Math.sin(s.yaw), Math.cos(s.yaw))) / D;
        o.side = Math.max(o.side, off); o.above = Math.max(o.above, -s.pitch / D); o.below = Math.max(o.below, s.pitch / D);
        if (last) o.step = Math.max(o.step, Math.abs(Math.atan2(Math.sin(s.yaw - last.yaw), Math.cos(s.yaw - last.yaw))) / D);
        o.finite = o.finite && [m.x, m.y, m.roll].every(Number.isFinite);
        last = s;
      }
    }
    return {
      round, behind: seenFrom('office', { yaw: 0.2, pitch: 0, roll: 0 }, { yaw: 3, pitch: 0, zoom: 1 }).yaw,
      nose: seen(-0.4, 0, [0, 0, 0.1]), middle: seen(-0.4, 0.2, [0, 0, 0]), wall: seen(-0.4, 0, [0, 0, -3]), brow: seen(0, -0.3, [0, 0, 0.1]),
      diff: diff / front.length,
      office: seenFrom('office', null, { yaw: -1, pitch: 0, zoom: 0.7 }), ended: seenFrom('island', null, { yaw: -1.04, pitch: 0, zoom: 1 }),
      both: seenFrom('island', { yaw: 0.3, pitch: 0, roll: 0.1 }, { yaw: 1.5, pitch: 0, zoom: 1 }), front: seenFrom('island', { yaw: 0.45, pitch: 0, roll: 0 }, null),
    };
  });
  // Pulled right (a negative yaw), the nose goes right and what is behind goes left.
  expect(out.nose[0]).toBeGreaterThan(0.1);
  expect(out.wall[0]).toBeLessThan(-0.1);
  expect(Math.hypot(out.middle[0], out.middle[1])).toBeLessThan(1e-6);
  expect(out.brow[1]).toBeLessThan(-0.05);
  expect(out.diff).toBeGreaterThan(4);
  // The office turns as far as the head, all the way round; a scene with an end no further than that.
  expect(out.office.yaw).toBeCloseTo(-1, 5);
  expect(out.office.around.zoom).toBe(0.7);
  expect(out.ended.yaw).toBeGreaterThan(-24.1 * DEG);
  expect(out.behind).toBeCloseTo(3.2, 5);
  expect(out.round.office.side).toBeCloseTo(180, 5);
  for (const [id, side, above, below] of [['mountain', 24, 25, 45], ['island', 24, 25, 45], ['countryside', 27, 25, 45], ['penthouse', 57, 80, 45], ['cybercafe', 180, 80, 45]]) {
    const o = out.round[id];
    expect([o.side <= side + 1e-6, o.above <= above + 1e-6, o.below <= below + 1e-6], id).toEqual([true, true, true]);
    expect(o.side, id).toBeGreaterThan(side - 0.1);
  }
  expect(Object.values(out.round).every((o) => o.finite && o.step < 2.01)).toBe(true);
  expect(out.both.yaw).toBeCloseTo(24 * DEG, 5);
  expect(out.both.around.yaw).toBeCloseTo(24 * DEG - 0.3, 5);
  expect(out.both.roll).toBe(0.1);
  expect(out.front.yaw).toBe(0.45);          // without a walk, the sender's turn as it is
  // An end below: slowed down on the way there, never past it.
  const low = await page.evaluate(async () => {
    const { seenFrom } = await import('/avatar/backdrop.js');
    VideoScenes.byId('island').walk = { below: 15 };
    return [5, 20, 45].map((deg) => seenFrom('island', null, { yaw: 0, pitch: deg * Math.PI / 180, zoom: 1 }).pitch * 180 / Math.PI);
  });
  expect(low[0]).toBeGreaterThan(4.5);
  expect(low[2]).toBeGreaterThan(low[1]);
  expect(low[2]).toBeLessThanOrEqual(15);
});

test('a cartoon and a strip’s tile are not walked round: a drag and the wheel do nothing there', async ({ page }) => {
  const tile = await room(page, 'cartoon-of-a-newer-app');
  expect(await page.evaluate(() => _avatarReceivers.get('peer-a').renderer.is3d())).toBe(false);
  await drag(page, tile, 0.3, 0);
  await page.mouse.wheel(0, -300);
  expect(await page.evaluate(() => _avatarWalks.size)).toBe(0);

  await page.evaluate(async () => { const r = _avatarReceivers.get('peer-a').renderer; window._style = 'wire'; r.setStyle('wire'); await r.ready3d(); updateVideoStage(); });
  await drag(page, tile, 0.2, 0);
  expect(await around(page)).not.toBe(null);
  // Somebody else is pinned: this one goes to the strip, facing front again.
  await page.evaluate(() => { connections.get('peer-b').videoActive = true; _stagePinnedKey = 'camera:peer-b'; updateVideoStage(); });
  await expect.poll(() => around(page)).toBe(null);
  expect(await tile.getAttribute('title')).toBe('');
});

test('two fingers come nearer, and let go are no tap', async ({ page }) => {
  const out = await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div id="box" style="position:fixed;left:0;top:0;width:400px;height:300px"></div>');
    const el = document.getElementById('box');
    const o = VideoEffects.attachOrbit(el, { around: true, touch: true });
    const at = (type, id, x, y, on) => (on || window).dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true }));
    at('pointerdown', 1, 150, 150, el); at('pointerdown', 2, 250, 150, el);
    at('pointermove', 1, 125, 150); at('pointermove', 2, 275, 150);
    const near = o.view();
    at('pointerup', 3, 0, 0);                  // a finger of something else
    at('pointermove', 2, 1000, 150);
    const nearest = o.view().zoom;
    at('pointerup', 2, 1000, 150); at('pointermove', 1, 10, 10); at('pointerup', 1, 10, 10);
    const after = o.view();
    o.reset(false);
    return { near, nearest, after, reset: o.view() };
  });
  expect(out.near.zoom).toBeCloseTo(100 / 150, 5);
  expect(out.near.yaw).toBeCloseTo(0, 9);
  expect(out.nearest).toBe(0.5);
  expect(out.after.zoom).toBe(0.5);
  expect(out.after.yaw).toBeCloseTo(0, 9);
  expect(out.reset).toBe(null);
});

test('the scene behind is drawn from where the viewer stands @slow-gl', async ({ page }) => {
  test.setTimeout(90_000);
  await page.evaluate(() => { window.__voxalThumbsOnSoftwareGL = true; });
  const tile = await room(page, 'comic1', 'office');
  await expect.poll(() => page.evaluate(() => _avatarReceivers.get('peer-a').renderer.backdropDrawn()), { timeout: 60_000 }).toBe('scene');
  const corner = () => page.evaluate(() => Array.from(_avatarReceivers.get('peer-a').renderer.canvas.getContext('2d').getImageData(440, 20, 180, 200).data));
  const before = await corner();
  await drag(page, tile, 0.25, 0);
  await page.waitForTimeout(1500);
  const after = await corner();
  expect(before.reduce((s, v, i) => s + Math.abs(v - after[i]), 0) / before.length).toBeGreaterThan(5);
  // From behind: the wall behind the camera.
  await drag(page, tile, 0.4, 0);
  await drag(page, tile, 0.25, 0);
  await page.waitForTimeout(1500);
  const back = await corner();
  expect(after.reduce((s, v, i) => s + Math.abs(v - back[i]), 0) / after.length).toBeGreaterThan(5);
  if (process.env.WALK_SHOT) await page.screenshot({ path: process.env.WALK_SHOT });
});

test('your own avatar: a button gives the drag to you alone; off, you are in front and the drag is the scene’s again', async ({ page }) => {
  await seedRoom(page, { selfId: 'self', isHost: true, connections: [{ id: 'peer-b', pseudo: 'Bob' }] });
  await page.evaluate(async () => {
    window._sent = [];
    connections.get('peer-b').data.send = (m) => window._sent.push(m);
    navigator.mediaDevices.getUserMedia = async () => { const c = document.createElement('canvas'); c.width = 64; c.height = 48; return c.captureStream(10); };
    let seq = 0;
    FaceAvatar.startTracker = (stream, onFrame) => {
      window._say = () => { const e = FaceAvatar.encodeFrame({ seq: ++seq, present: true, shapes: new Array(FaceAvatar.BLENDSHAPES.length).fill(0), q: [0, 0, 0, 1], t: [0, 0, -50] }); onFrame(e, FaceAvatar.decodeFrame(e)); };
      return { ready: Promise.resolve(true), setSource() {}, stop() {}, stats() { return {}; } };
    };
    localStorage.setItem('avatar-mode', '1');
    localStorage.setItem('avatar-style', 'wire');
    VideoEffects.writeMode('preset:office');
    showScreen('room');
    await startVideoShare();
    window._saying = setInterval(() => _say(), 200);
  });
  const tile = page.locator('.video-tile-self'), btn = tile.locator('.video-tile-walk');
  const mine = () => page.evaluate(() => _avatarSend.renderer.around());
  await expect(btn).toBeVisible();             // by itself, once the head has loaded
  await expect(btn).toHaveAttribute('aria-pressed', 'false');

  // Off: the drag is the scene's, for everybody.
  await drag(page, tile, 0.2, 0);
  expect(await mine()).toBe(null);
  const turned = await page.evaluate(() => VideoEffects.getTilt());
  expect(turned.yaw).not.toBe(0);

  await btn.click();
  await expect(btn).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => _stagePinnedKey)).toBe(null);
  await page.evaluate(() => { window._sent.length = 0; });
  await drag(page, tile, 0.2, 0.05);
  const v = await mine();
  // The tile is a mirror: pulled right on the screen is left in the picture.
  expect(v.yaw).toBeGreaterThan(20 * DEG);
  expect(v.pitch).toBeLessThan(0);
  expect(await page.evaluate(() => VideoEffects.getTilt())).toEqual(turned);
  await page.waitForTimeout(500);
  if (process.env.WALK_SELF_SHOT) await page.screenshot({ path: process.env.WALK_SELF_SHOT });
  const sent = await page.evaluate(() => _sent.filter((m) => m.type === 'avatar-frame'));
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.every((m) => m.v === sent[0].v && Object.keys(m).every((k) => ['type', 'peerId', 'f', 'a', 'b', 'v'].includes(k)))).toBe(true);

  await btn.click();
  await expect.poll(mine).toBe(null);
  await btn.click();
  await drag(page, tile, 0.2, 0);
  // Somebody's camera comes on: yours becomes the badge, facing front, with no button.
  await page.evaluate(() => { connections.get('peer-b').videoActive = true; updateVideoStage(); });
  await expect(btn).toBeHidden();
  expect([await mine(), await page.evaluate(() => _selfWalk)]).toEqual([null, false]);
  // Pinned, it is there again; a cartoon has nothing to walk round.
  await page.evaluate(() => { toggleStagePin(SELF_CAMERA_TILE_KEY); });
  await expect(btn).toBeVisible();
  await btn.click();
  await page.evaluate(() => { stopVideoShare(); });
  expect(await page.evaluate(() => _selfWalk && !!document.querySelector('.video-tile-self'))).toBe(false);
});
