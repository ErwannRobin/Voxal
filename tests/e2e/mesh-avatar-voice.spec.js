import { test, expect } from './mesh-fixtures.js';
import { createRoom, joinRoom, rosterCount } from './mesh-helpers.js';

// An avatar moved by the voice, between real peers (docs/avatar-camera.md, "With your
// voice only"): the real microphone path, the frames through the host, and no camera.
// The 3D heads are not loaded: unit tests draw them.

test.describe('voice avatar @mesh', () => {
  test('a guest with no camera is seen speaking by another guest, and is still while muted', async ({ makePeer }) => {
    const [host, ann, bob] = [await makePeer({ pseudo: 'Host' }), await makePeer({ pseudo: 'Ann', storage: { 'avatar-mode': '1', 'avatar-voice': '1' } }), await makePeer({ pseudo: 'Bob' })];
    for (const p of [host, ann, bob]) await p.route('**/avatar/make.js', (r) => r.abort());
    await ann.evaluate(() => {
      window.asked = [];
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (c) => { window.asked.push(!!c.video); return c.video ? Promise.reject(new DOMException('none', 'NotFoundError')) : real(c); };
    });
    const code = await createRoom(host);
    await joinRoom(ann, code);
    await joinRoom(bob, code);
    await expect.poll(() => rosterCount(host), { timeout: 20_000 }).toBe(3);
    const annId = await ann.evaluate(() => peer.id);
    await bob.evaluate((id) => {
      window.heard = [];
      const real = window.handleAvatarFrame;
      window.handleAvatarFrame = (from, f, ...rest) => { if (from === id) window.heard.push(FaceAvatar.decodeFrame(f).shapes[FaceAvatar.BLENDSHAPES.indexOf('jawOpen')]); return real(from, f, ...rest); };
    }, annId);
    await ann.evaluate(() => startVideoShare());
    await expect.poll(() => bob.evaluate((id) => _avatarReceivers.has(id) && window.heard.length > 20, annId), { timeout: 20_000 }).toBe(true);
    expect(await bob.evaluate(() => Math.max(...window.heard))).toBe(0);
    // Chromium's own microphone beeps once a second.
    await expect.poll(() => ann.evaluate(() => !!audioTrack), { timeout: 20_000 }).toBe(true);
    await ann.evaluate(() => setFreeHand(true));
    await expect.poll(() => bob.evaluate(() => Math.max(...window.heard)), { timeout: 20_000 }).toBeGreaterThan(0.1);
    await ann.evaluate(() => setFreeHand(false));
    await bob.waitForTimeout(500);
    await bob.evaluate(() => { window.heard = []; });
    await bob.waitForTimeout(2500);
    expect(await bob.evaluate(() => [window.heard.length > 5, Math.max(...window.heard)])).toEqual([true, 0]);
    expect(await ann.evaluate(() => window.asked.includes(true))).toBe(false);
    expect(await ann.evaluate(() => [...connections.values()].filter((c) => c.videoMedia || c.videoMediaOut).length)).toBe(0);
  });
});
