import { test, expect } from './mesh-fixtures.js';
import { createRoom, joinRoom, killPeerGraceful, rosterCount } from './mesh-helpers.js';
import { lookalikeHelpers } from './_lookalike.js';

// The avatar that looks like its sender, between real peers
// (docs/avatar-lookalike.md): what a guest looks like reaches the host, another
// guest through the host, one who comes later, and a new host. The person is
// drawn, only the tracker around the measuring is replaced, and the photo is so
// many bytes, the most there can be, which must arrive whole; a haircut goes with it. The 3D head is
// not loaded: five pages drawing it in software leave no time for the calls, and
// unit-avatar-lookalike.spec.js draws it.

test.describe('lookalike avatar @mesh', () => {
  test.setTimeout(90_000);

  test('everyone sees the sender\'s looks, a late guest and a new face included', async ({ makePeer }) => {
    const flat = (page) => page.route('**/avatar/make.js', (r) => r.abort());
    const [host, ann, bob] = [await makePeer({ pseudo: 'Host' }), await makePeer({ pseudo: 'Ann', storage: { 'avatar-mode': '1', 'avatar-style': 'me' } }), await makePeer({ pseudo: 'Bob' })];
    for (const p of [host, ann, bob]) await flat(p);
    const code = await createRoom(host);
    await joinRoom(ann, code);
    await joinRoom(bob, code);
    await expect.poll(() => rosterCount(host), { timeout: 20_000 }).toBe(3);
    const annId = await ann.evaluate(() => peer.id);

    await ann.evaluate(lookalikeHelpers);
    await ann.evaluate(async () => {
      const { createTraitCapture, encodeTraits } = await import('/avatar/traits-capture.js');
      window.annCut = (await import('/avatar/haircut.js')).encodeCut({ hairStyle: 'bob', hair: '#8d6be0' });
      window.who = { seed: 1, skin: [230, 185, 160] };
      const cam = document.createElement('canvas');
      cam.width = 640; cam.height = 480;
      const g = cam.getContext('2d', { willReadFrequently: true });
      navigator.mediaDevices.getUserMedia = async () => cam.captureStream(10);
      FaceAvatar.startTracker = (stream, onFrame) => {
        const capture = createTraitCapture({ segment: lookalike.segment, onTraits: (t) => { window.annLooks = encodeTraits(t); window.annPhoto = { id: 'v' + t.skin[0].toFixed(0), bytes: Uint8Array.from({ length: AVATAR_PHOTO_BYTES }, (_, i) => (i * 31 + t.skin[0]) & 255) }; } });
        let seq = 0;
        const timer = setInterval(() => {
          capture.feed(cam, lookalike.shoot(g, window.who), 640, 480, [0, 0, 0, 1], () => 0);
          const enc = FaceAvatar.encodeFrame({ seq: ++seq, present: true, shapes: new Array(52).fill(0), q: [0, 0, 0, 1], t: [0, 0, -50] });
          onFrame(enc, FaceAvatar.decodeFrame(enc), seq % 10 ? {} : { traits: window.annLooks, photo: window.annPhoto, cut: window.annCut });
        }, 80);
        return { ready: Promise.resolve(true), setSource() {}, stop() { clearInterval(timer); capture.stop(); }, stats: () => ({ frames: seq, bytes: 0, hz: 12, detectMs: 0, startedAt: 0 }) };
      };
      await startVideoShare();
    });

    const drawn = (page) => page.evaluate((id) => { const e = _avatarReceivers.get(id); return e && e.renderer.style() === 'me' ? e.renderer.traits() + e.renderer.cut() + e.renderer.photo() + sum(_avatarPhotos.get(id)) : null; function sum(p) { return p ? p.bytes.reduce((s, v, i) => (s * 31 + v + i) % 1000003, 7) : 0; } }, annId);
    const same = async (pages) => {
      const looks = await ann.evaluate(() => window.annLooks && window.annLooks + window.annCut + window.annPhoto.id + window.annPhoto.bytes.reduce((s, v, i) => (s * 31 + v + i) % 1000003, 7)), seen = await Promise.all(pages.map(drawn));
      return !!looks && seen.every((s) => s === looks);
    };
    await expect.poll(() => same([host, bob]), { timeout: 30_000 }).toBe(true);
    // No video goes with it.
    expect(await ann.evaluate(() => [...connections.values()].filter((c) => c.videoMedia || c.videoMediaOut).length)).toBe(0);

    const late = await makePeer({ pseudo: 'Late' });
    await flat(late);
    await joinRoom(late, code);
    await expect.poll(() => same([host, bob, late]), { timeout: 30_000 }).toBe(true);

    const before = await drawn(bob);
    await ann.evaluate(() => { window.who = { seed: 6, skin: [120, 80, 60], long: true }; });
    await expect.poll(async () => await same([host, bob, late]) && (await drawn(bob)) !== before, { timeout: 30_000 }).toBe(true);

    await killPeerGraceful(host);
    const next = await makePeer({ pseudo: 'After' });
    await flat(next);
    await expect.poll(() => ann.evaluate((c) => roomCode !== c, code), { timeout: 40_000 }).toBe(true);
    await joinRoom(next, await ann.evaluate(() => roomCode));
    await expect.poll(() => same([bob, late, next]), { timeout: 40_000 }).toBe(true);
  });
});
