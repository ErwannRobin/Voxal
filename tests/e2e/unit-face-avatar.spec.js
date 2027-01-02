import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';
import { lookalikeHelpers } from './_lookalike.js';

// The avatar camera prototype (src/face-avatar.js, docs/avatar-camera.md):
// the frame codec, the renderer, and main.js's wiring — sending frames instead
// of video, the host's relay and the receiver's tile. The tracker itself needs
// a real face in front of a real camera and the 3.6 MB model, so it is not
// driven here; startTracker is stubbed where the sender is exercised.

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

// A frame with a few named blendshapes set, everything else zero.
function frameJs() {
  return `(function (seq, named, q, t, present) {
    var shapes = new Array(FaceAvatar.BLENDSHAPES.length).fill(0);
    Object.keys(named || {}).forEach(function (n) { shapes[FaceAvatar.BLENDSHAPES.indexOf(n)] = named[n]; });
    return { seq: seq, present: present !== false, shapes: shapes, q: q || [0, 0, 0, 1], t: t || [0, 0, -50] };
  })`;
}

test.describe('codec', () => {
  test('a frame survives the round trip within one quantisation step', async ({ page }) => {
    const out = await page.evaluate((mk) => {
      const make = eval(mk);
      const s = Math.sin(0.3), c = Math.cos(0.3);
      const f = make(513, { jawOpen: 0.62, eyeBlinkLeft: 1, mouthSmileRight: 0.25 }, [0, s, 0, c], [3.4, -2.1, -47.3]);
      const enc = FaceAvatar.encodeFrame(f);
      const dec = FaceAvatar.decodeFrame(enc);
      const idx = (n) => FaceAvatar.BLENDSHAPES.indexOf(n);
      return {
        len: enc.length, bytes: FaceAvatar.FRAME_BYTES, chars: FaceAvatar.FRAME_B64_CHARS, count: FaceAvatar.BLENDSHAPES.length,
        seq: dec.seq, present: dec.present,
        jaw: dec.shapes[idx('jawOpen')], blink: dec.shapes[idx('eyeBlinkLeft')], smile: dec.shapes[idx('mouthSmileRight')],
        other: dec.shapes[idx('browDownLeft')],
        q: dec.q, t: dec.t, s, c
      };
    }, frameJs());
    expect(out.count).toBe(52);
    expect(out.len).toBe(out.chars);
    expect(out.bytes).toBe(70);
    expect(out.seq).toBe(513);
    expect(out.present).toBe(true);
    expect(Math.abs(out.jaw - 0.62)).toBeLessThanOrEqual(1 / 255);
    expect(out.blink).toBe(1);
    expect(Math.abs(out.smile - 0.25)).toBeLessThanOrEqual(1 / 255);
    expect(out.other).toBe(0);
    expect(Math.abs(out.q[1] - out.s)).toBeLessThan(1e-4);
    expect(Math.abs(out.q[3] - out.c)).toBeLessThan(1e-4);
    expect(out.t[0]).toBeCloseTo(3.4, 1);
    expect(out.t[2]).toBeCloseTo(-47.3, 1);
  });

  test('clamps what it cannot carry, and the sequence wraps at 16 bits', async ({ page }) => {
    const out = await page.evaluate((mk) => {
      const make = eval(mk);
      const dec = FaceAvatar.decodeFrame(FaceAvatar.encodeFrame(make(65536 + 7, { jawOpen: 4, mouthPucker: -1 }, [0, 0, 0, 0], [9999, 0, -50])));
      return { seq: dec.seq, jaw: dec.shapes[FaceAvatar.BLENDSHAPES.indexOf('jawOpen')],
        pucker: dec.shapes[FaceAvatar.BLENDSHAPES.indexOf('mouthPucker')], q: dec.q, tx: dec.t[0] };
    }, frameJs());
    expect(out.seq).toBe(7);
    expect(out.jaw).toBe(1);
    expect(out.pucker).toBe(0);
    expect(out.q).toEqual([0, 0, 0, 1]);   // a zero quaternion is read as no rotation
    expect(out.tx).toBeCloseTo(3276.7, 1); // int16 millimetres
  });

  test('anything off the wire that is not exactly one frame decodes to null', async ({ page }) => {
    const out = await page.evaluate((mk) => {
      const make = eval(mk);
      const good = FaceAvatar.encodeFrame(make(1, {}));
      const wrongVersion = (() => {
        const bin = atob(good).split('');
        bin[0] = String.fromCharCode(9);
        return btoa(bin.join(''));
      })();
      return [null, undefined, 42, {}, '', 'not base64 at all!!', good.slice(1), good + 'A', '#'.repeat(good.length), wrongVersion]
        .map((v) => FaceAvatar.decodeFrame(v));
    }, frameJs());
    expect(out.every((v) => v === null)).toBe(true);
  });

  test('poseFromMatrix: rotation from a scaled, column-major matrix; translation in cm', async ({ page }) => {
    const out = await page.evaluate(() => {
      const a = 0.4, k = 1.7;                       // yaw by 0.4 rad, uniformly scaled
      const c = Math.cos(a), s = Math.sin(a);
      // Column-major: columns are R's columns (x' = c x + s z, z' = -s x + c z).
      const m = [c * k, 0, -s * k, 0, 0, k, 0, 0, s * k, 0, c * k, 0, 1.5, -2, -48, 1];
      const ident = FaceAvatar.poseFromMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -50, 1]);
      return { p: FaceAvatar.poseFromMatrix(m), ident, s2: Math.sin(a / 2), c2: Math.cos(a / 2), bad: FaceAvatar.poseFromMatrix([1, 2]) };
    });
    expect(out.ident.q).toEqual([0, 0, 0, 1]);
    expect(out.p.q[0]).toBeCloseTo(0, 5);
    expect(out.p.q[1]).toBeCloseTo(out.s2, 5);
    expect(out.p.q[2]).toBeCloseTo(0, 5);
    expect(out.p.q[3]).toBeCloseTo(out.c2, 5);
    expect(out.p.t).toEqual([1.5, -2, -48]);
    expect(out.bad).toBeNull();
  });

  test('shapesFromCategories reads by name and ignores what it does not know', async ({ page }) => {
    const out = await page.evaluate(() => {
      const s = FaceAvatar.shapesFromCategories([
        { categoryName: '_neutral', score: 0.9 },
        { categoryName: 'jawOpen', score: 0.5 },
        { categoryName: 'somethingNew', score: 1 },
        { categoryName: 'eyeBlinkRight', score: 1.4 },
      ]);
      return { len: s.length, jaw: s[FaceAvatar.BLENDSHAPES.indexOf('jawOpen')], blink: s[FaceAvatar.BLENDSHAPES.indexOf('eyeBlinkRight')],
        sum: Array.from(s).reduce((a, b) => a + b, 0) };
    });
    expect(out.len).toBe(52);
    expect(out.jaw).toBeCloseTo(0.5, 5);
    expect(out.blink).toBe(1);
    expect(out.sum).toBeCloseTo(1.5, 5);
  });
});

test.describe('renderer', () => {
  test('publishes a live track, and ends it on destroy', async ({ page }) => {
    const out = await page.evaluate(() => {
      const r = FaceAvatar.createRenderer({ seed: 'peer-a' });
      const track = r.stream.getVideoTracks()[0];
      const before = { state: track.readyState, w: r.canvas.width, h: r.canvas.height };
      r.destroy();
      return { before, after: track.readyState };
    });
    expect(out.before).toEqual({ state: 'live', w: 640, h: 480 });
    expect(out.after).toBe('ended');
  });

  test('takes newer frames only, across the 16-bit wrap', async ({ page }) => {
    const out = await page.evaluate((mk) => {
      const make = eval(mk);
      const r = FaceAvatar.createRenderer({ seed: 'x' });
      const took = [65534, 65535, 0, 0, 65535, 3, 2].map((seq) => r.push(make(seq, {})));
      r.destroy();
      return took;
    }, frameJs());
    expect(out).toEqual([true, true, true, false, false, true, false]);
  });

  test('the face moves: an open jaw, a turned head and a blink each change the picture', async ({ page }) => {
    const out = await page.evaluate((mk) => {
      const make = eval(mk);
      const r = FaceAvatar.createRenderer({ seed: 'peer-b' });
      const ctx = r.canvas.getContext('2d');
      let seq = 0;
      function snap(named, q) {
        r.push(make(++seq, named, q));
        r._settle();
        return ctx.getImageData(0, 0, r.canvas.width, r.canvas.height).data;
      }
      function diff(a, b) {
        let n = 0;
        for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) n++;
        return n;
      }
      const rest = snap({});
      const same = snap({});
      const jaw = snap({ jawOpen: 1 });
      const yaw = snap({}, [0, Math.sin(0.25), 0, Math.cos(0.25)]);
      const blink = snap({ eyeBlinkLeft: 1, eyeBlinkRight: 1 });
      r.destroy();
      return { same: diff(rest, same), jaw: diff(rest, jaw), yaw: diff(rest, yaw), blink: diff(rest, blink) };
    }, frameJs());
    expect(out.same).toBe(0);
    expect(out.jaw).toBeGreaterThan(500);
    expect(out.yaw).toBeGreaterThan(2000);
    expect(out.blink).toBeGreaterThan(100);
  });

  test('a peer looks the same on every receiver (palette from the peer id)', async ({ page }) => {
    const out = await page.evaluate(() => ({
      a1: FaceAvatar.paletteFor('peer-1'), a2: FaceAvatar.paletteFor('peer-1'), b: FaceAvatar.paletteFor('peer-2'),
    }));
    expect(out.a1).toEqual(out.a2);
  });
});

test.describe('main.js wiring', () => {
  test('a frame from a peer gives it a camera tile drawn here; video-stop takes it away', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1', pseudo: 'Host' }, { id: 'peer-a', pseudo: 'Ann' }] });
    const out = await page.evaluate((mk) => {
      const make = eval(mk);
      const f = FaceAvatar.encodeFrame(make(1, { jawOpen: 0.3 }));
      handleHostMessage({ type: 'avatar-frame', peerId: 'peer-a', f });
      handleHostMessage({ type: 'avatar-frame', peerId: 'peer-a', f: FaceAvatar.encodeFrame(make(2, {})) });
      const conn = connections.get('peer-a');
      const stream = displayVideoStreamFor('peer-a', conn);
      const after = {
        receivers: _avatarReceivers.size,
        streamLive: !!stream && stream.getVideoTracks()[0].readyState === 'live',
        videoActive: !!conn.videoActive,            // never set for an avatar
        remote: conn.remoteVideoStream || null,
        frames: _avatarReceivers.get('peer-a').renderer.frames(),
      };
      handleHostMessage({ type: 'video-stop', peerId: 'peer-a' });
      return { after, gone: _avatarReceivers.size, trackEnded: stream.getVideoTracks()[0].readyState };
    }, frameJs());
    expect(out.after).toEqual({ receivers: 1, streamLive: true, videoActive: false, remote: null, frames: 2 });
    expect(out.gone).toBe(0);
    expect(out.trackEnded).toBe('ended');
  });

  test('frames for ourselves, for strangers, or malformed are dropped', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    const n = await page.evaluate((mk) => {
      const make = eval(mk);
      const f = FaceAvatar.encodeFrame(make(1, {}));
      handleHostMessage({ type: 'avatar-frame', peerId: 'self', f });
      handleHostMessage({ type: 'avatar-frame', peerId: 'nobody', f });
      handleHostMessage({ type: 'avatar-frame', peerId: 'host-1', f: 'garbage' });
      handleHostMessage({ type: 'avatar-frame', peerId: 'host-1', f: null });
      return _avatarReceivers.size;
    }, frameJs());
    expect(n).toBe(0);
  });

  test('an avatar that goes quiet is dropped after AVATAR_STALE_MS', async ({ page }) => {
    await page.clock.install();
    await page.goto('/');
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    await page.evaluate((mk) => {
      const make = eval(mk);
      handleHostMessage({ type: 'avatar-frame', peerId: 'host-1', f: FaceAvatar.encodeFrame(make(1, {})) });
    }, frameJs());
    expect(await page.evaluate(() => _avatarReceivers.size)).toBe(1);
    await page.clock.runFor(1500);
    expect(await page.evaluate(() => _avatarReceivers.size)).toBe(1);
    await page.clock.runFor(3000);
    expect(await page.evaluate(() => _avatarReceivers.size)).toBe(0);
  });

  test('host relays a joiner\'s frames to everyone else under the source id, rate-limited', async ({ page }) => {
    await seedRoom(page, { selfId: 'host', isHost: true, connections: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    const out = await page.evaluate((mk) => {
      const make = eval(mk);
      const sent = { a: [], b: [], c: [] };
      Object.keys(sent).forEach((id) => { connections.get(id).data.send = (m) => sent[id].push(m); });
      for (let i = 1; i <= 40; i++) relayAvatarFrameAtHost('a', FaceAvatar.encodeFrame(make(i, {})));
      relayAvatarFrameAtHost('b', 'x'.repeat(10)); // malformed: not relayed
      return {
        toA: sent.a.length, toB: sent.b.length, toC: sent.c.length,
        first: sent.b[0] && { type: sent.b[0].type, peerId: sent.b[0].peerId, len: sent.b[0].f.length },
        hostSees: _avatarReceivers.has('a'), max: AVATAR_RELAY_MAX_PER_S,
      };
    }, frameJs());
    expect(out.toA).toBe(0);
    // A second boundary can fall inside the loop; never more than one window's worth twice.
    expect(out.toB).toBeGreaterThanOrEqual(out.max);
    expect(out.toB).toBeLessThanOrEqual(40);
    expect(out.toC).toBe(out.toB);
    expect(out.first).toEqual({ type: 'avatar-frame', peerId: 'a', len: 96 });
    expect(out.hostSees).toBe(true);
  });

  test('avatar mode: the camera publishes no video, sends frames, and stops cleanly', async ({ page }) => {
    await page.goto('/?avatar=1');
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }, { id: 'peer-a' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk);
      const sent = [];
      connections.get('host-1').data.send = (m) => sent.push(m);
      let calls = 0;
      peer.call = () => { calls++; return null; };
      // A camera that is a canvas, and a tracker that reports two frames.
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      const raw = cam.captureStream(10);
      navigator.mediaDevices.getUserMedia = async () => raw;
      let stopped = false;
      FaceAvatar.startTracker = (stream, onFrame) => {
        setTimeout(() => {
          [1, 2].forEach((seq) => {
            const enc = FaceAvatar.encodeFrame(make(seq, { jawOpen: 0.5 }));
            onFrame(enc, FaceAvatar.decodeFrame(enc));
          });
        }, 0);
        return { ready: Promise.resolve(true), stop() { stopped = true; }, stats() { return { frames: 2, bytes: 140, hz: 24, detectMs: 3, startedAt: performance.now() - 1000 }; } };
      };
      await startVideoShare();
      await new Promise((r) => setTimeout(r, 20));
      const during = {
        active: localVideoActive, sending: avatarSending(),
        selfIsAvatar: localVideoStream !== raw && localVideoStream._effectsOriginal === raw,
        frames: sent.filter((m) => m.type === 'avatar-frame').length,
        offers: sent.filter((m) => m.type === 'video-offer').length,
        calls,
        stats: avatarStats(),
      };
      // Nothing may publish the avatar canvas as video behind its back.
      p2pPublishVideo('peer-a', connections.get('peer-a'), localVideoStream);
      reconcileVideoTopology();
      during.callsAfterPublishAttempts = calls;
      const selfTrack = localVideoStream.getVideoTracks()[0];
      stopVideoShare();
      return {
        during,
        after: { active: localVideoActive, sending: avatarSending(), stopped, rawEnded: raw.getVideoTracks()[0].readyState,
          selfEnded: selfTrack.readyState, stops: sent.filter((m) => m.type === 'video-stop').length },
      };
    }, frameJs());
    expect(out.during).toMatchObject({ active: true, sending: true, selfIsAvatar: true, frames: 2, offers: 0, calls: 0, callsAfterPublishAttempts: 0 });
    expect(out.during.stats.payloadKbps).toBeGreaterThan(0);
    expect(out.after).toEqual({ active: false, sending: false, stopped: true, rawEnded: 'ended', selfEnded: 'ended', stops: 1 });
  });

  test('avatar mode never falls back to video: a failed start turns the camera off', async ({ page }) => {
    await page.goto('/?avatar=1');
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    const out = await page.evaluate(async () => {
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      const raw = cam.captureStream(10);
      navigator.mediaDevices.getUserMedia = async () => raw;
      FaceAvatar.startTracker = () => ({ ready: Promise.reject(new Error('no model')), stop() {}, stats() { return {}; } });
      let published = 0;
      window.publishLocalTrack = async () => { published++; };
      const toasts = [];
      window.showCopyToast = (m) => toasts.push(m);
      await startVideoShare();
      // The avatar shows at once, before tracking has had its say.
      const atOnce = { active: localVideoActive, sending: avatarSending() };
      await new Promise((r) => setTimeout(r, 20));
      return { atOnce, active: localVideoActive, sending: avatarSending(), published, rawEnded: raw.getVideoTracks()[0].readyState, toasts };
    });
    expect(out.atOnce).toEqual({ active: true, sending: true });
    expect(out).toMatchObject({ active: false, sending: false, published: 0, rawEnded: 'ended' });
    expect(out.toasts).toEqual(['Your avatar could not start, so your camera stays off.']);
  });

  test('a solo user sees their own avatar at once, captioned while it loads and while no face is found', async ({ page }) => {
    await page.goto('/?avatar=1');
    await seedRoom(page, { selfId: 'self', isHost: true, connections: [] });
    const out = await page.evaluate(async () => {
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      navigator.mediaDevices.getUserMedia = async () => cam.captureStream(10);
      let release;
      FaceAvatar.startTracker = () => ({ ready: new Promise((r) => { release = r; }), stop() {}, stats() { return {}; } });
      showScreen('room');
      await startVideoShare();
      updateVideoStage();
      const tile = document.querySelector('#video-stage .video-tile-self.video-tile-camera');
      const video = tile && tile.querySelector('video');
      const loading = _avatarSend.renderer.caption();
      release(true);
      await new Promise((r) => setTimeout(r, 0));
      const searching = _avatarSend.renderer.caption();
      const bg = tile && tile.querySelector('.video-tile-bg');
      const res = { tile: !!tile, showsAvatar: !!video && video.srcObject === localVideoStream && localVideoStream === _avatarSend.stream,
        loading, searching, bgAvailable: !!bg && bg.classList.contains('available') };
      stopVideoShare();
      return res;
    });
    expect(out).toEqual({ tile: true, showsAvatar: true, loading: 'Loading your avatar…', searching: 'Looking for your face…', bgAvailable: true });
  });
});

test.describe('Settings → Video → Avatar camera', () => {
  test('a chip stores the choice, and a live camera restarts into it', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    const out = await page.evaluate(async () => {
      const chip = (id) => document.querySelector('#settings-avatar [data-avatar="' + id + '"]');
      const state = () => [localStorage.getItem('avatar-mode'), localStorage.getItem('avatar-style')];
      const before = { off: chip('off').getAttribute('aria-checked'), card: !document.getElementById('settings-avatar-card').classList.contains('hidden') };
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      navigator.mediaDevices.getUserMedia = async () => cam.captureStream(10);
      FaceAvatar.startTracker = () => ({ ready: Promise.resolve(true), stop() {}, stats() { return {}; } });
      window.publishLocalTrack = async () => {};
      await startVideoShare();
      const wasAvatar = avatarSending();
      chip('blue').click();
      await expectIdle();
      const on = { keys: state(), checked: chip('blue').getAttribute('aria-checked'), active: localVideoActive, avatar: avatarSending() };
      chip('off').click();
      await expectIdle();
      const off = { keys: state(), active: localVideoActive, avatar: avatarSending() };
      stopVideoShare();
      return { before, wasAvatar, on, off };
      async function expectIdle() { do { await new Promise((r) => setTimeout(r, 10)); } while (_cameraRestarting); }
    });
    expect(out.before).toEqual({ off: 'true', card: true });
    expect(out.wasAvatar).toBe(false);
    expect(out.on).toEqual({ keys: ['1', 'blue'], checked: 'true', active: true, avatar: true });
    // The avatar is remembered for the next time.
    expect(out.off).toEqual({ keys: [null, 'blue'], active: true, avatar: false });
  });

  test('a change made in the preferences window reaches the camera through storage', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    const out = await page.evaluate(async () => {
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      navigator.mediaDevices.getUserMedia = async () => cam.captureStream(10);
      FaceAvatar.startTracker = () => ({ ready: Promise.resolve(true), stop() {}, stats() { return {}; } });
      window.publishLocalTrack = async () => {};
      await startVideoShare();
      localStorage.setItem('avatar-mode', '1');
      window.dispatchEvent(new StorageEvent('storage', { key: 'avatar-mode', newValue: '1' }));
      await new Promise((r) => setTimeout(r, 50));
      const res = { active: localVideoActive, avatar: avatarSending() };
      stopVideoShare();
      return res;
    });
    expect(out).toEqual({ active: true, avatar: true });
  });

  test('the preferences window draws the same choice and stores the same keys', async ({ page }) => {
    await page.goto('/settings.html');
    const out = await page.evaluate(() => {
      const chips = [...document.querySelectorAll('#settings-avatar .avatar-chip')];
      const chosen = () => chips.filter((c) => c.getAttribute('aria-checked') === 'true').map((c) => c.dataset.avatar);
      const before = chosen();
      chips.find((c) => c.dataset.avatar === 'wire').click();
      return { ids: chips.map((c) => c.dataset.avatar), before, after: chosen(), mode: localStorage.getItem('avatar-mode'), style: localStorage.getItem('avatar-style') };
    });
    expect(out).toEqual({ ids: ['off', 'me', 'custom', 'film1', 'film2', 'film3', 'film4', 'anime1', 'anime2', 'anime3', 'anime4', 'manga1', 'manga2', 'comic1', 'comic2', 'comic3', 'paint1', 'paint2', 'sketch1', '3d', 'face1', 'face2', 'face3', 'face4', 'blue', 'wire', 'pixel', 'mesh'], before: ['off'], after: ['wire'], mode: '1', style: 'wire' });
  });

  test('Preview shows your avatar outside a call', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('avatar-mode', '1'));
    await page.goto('/');
    const out = await page.evaluate(async () => {
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      const raw = cam.captureStream(10);
      navigator.mediaDevices.getUserMedia = async () => raw;
      FaceAvatar.startTracker = () => ({ ready: Promise.resolve(true), stop() {}, stats() { return {}; } });
      await startCameraPreview();
      const video = document.getElementById('camera-preview-video');
      const during = { avatar: !!_cameraPreviewAvatar, shown: video.srcObject === _cameraPreviewAvatar.stream, notRaw: video.srcObject !== raw };
      stopCameraPreview();
      return { during, rawEnded: raw.getVideoTracks()[0].readyState, cleared: _cameraPreviewAvatar === null };
    });
    expect(out).toEqual({ during: { avatar: true, shown: true, notRaw: true }, rawEnded: 'ended', cleared: true });
  });
});

test.describe('avatar picker in the room', () => {
  // A room with your camera on, whose camera and tracker are stand-ins. `log`
  // gets everything that leaves: frames, stops and published pictures.
  async function roomWithCamera(page) {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    await page.evaluate(async (mk) => {
      window._make = eval(mk);
      window._log = [];
      connections.get('host-1').data.send = (m) => _log.push(m.type === 'avatar-frame' ? 'frame:' + m.a : m.type);
      navigator.mediaDevices.getUserMedia = async () => {
        if (window._slowCamera) await window._slowCamera;
        const cam = document.createElement('canvas');
        cam.width = 64; cam.height = 48;
        const c = cam.getContext('2d'); c.fillStyle = '#884'; c.fillRect(0, 0, 64, 48);
        return cam.captureStream(10);
      };
      FaceAvatar.startTracker = (stream, onFrame) => {
        window._track = () => { const enc = FaceAvatar.encodeFrame(_make(1, {})); onFrame(enc, FaceAvatar.decodeFrame(enc)); };
        return { ready: Promise.resolve(true), stop() {}, stats() { return {}; } };
      };
      window.publishLocalTrack = async () => { _log.push('PICTURE'); };
      window._idle = async () => { do { await new Promise((r) => setTimeout(r, 10)); } while (_cameraRestarting || _videoStarting); };
      showScreen('room');
      await startVideoShare();
      updateVideoStage();
    }, frameJs());
  }
  const BTN = '.video-tile-self.video-tile-camera .video-tile-avatar';

  test('the button opens the choice; an avatar goes on, changes and comes off without leaving the stage', async ({ page }) => {
    await roomWithCamera(page);
    await expect(page.locator(BTN)).toBeVisible();
    await expect(page.locator('#avatar-popover')).toBeHidden();
    await page.click(BTN);
    await expect(page.locator('#avatar-popover')).toBeVisible();
    await expect(page.locator(BTN)).toHaveAttribute('aria-expanded', 'true');

    await page.evaluate(() => {
      _log.length = 0;
      window._tile = document.querySelector('.video-tile-self.video-tile-camera');
      window._gone = 0;
      new MutationObserver(() => { if (!_tile.isConnected) _gone++; }).observe(document.getElementById('video-stage'), { childList: true, subtree: true });
    });
    await page.click('#avatar-popover [data-avatar="blue"]');
    await page.evaluate(() => _idle());
    let s = await page.evaluate(() => { _track(); return { sending: avatarSending(), style: _avatarSend.renderer.style(), log: _log.slice(), gone: _gone, sameTile: _tile.isConnected }; });
    expect(s).toEqual({ sending: true, style: 'blue', log: ['video-stop', 'frame:blue'], gone: 0, sameTile: true });
    await expect(page.locator(BTN)).toHaveClass(/is-on/);
    await expect(page.locator('#avatar-popover')).toBeVisible();        // try another

    // One avatar for another: the same camera, the same stream.
    s = await page.evaluate(() => {
      _log.length = 0;
      const stream = localVideoStream;
      document.querySelector('#avatar-popover [data-avatar="wire"]').click();
      _track();
      return { same: stream === localVideoStream, style: _avatarSend.renderer.style(), log: _log.slice() };
    });
    expect(s).toEqual({ same: true, style: 'wire', log: ['frame:wire'] });

    await page.click('#avatar-popover [data-avatar="off"]');
    await page.evaluate(() => _idle());
    expect(await page.evaluate(() => [avatarSending(), localVideoActive, _log.includes('PICTURE'), _gone])).toEqual([false, true, true, 0]);
    await page.keyboard.press('Escape');
    await expect(page.locator('#avatar-popover')).toBeHidden();
    await expect(page.locator(BTN)).toBeFocused();
    // The camera's end takes the open popover with it.
    await page.click(BTN);
    await page.evaluate(() => stopVideoShare());
    await expect(page.locator('#avatar-popover')).toBeHidden();
  });

  test('an avatar picked while the picture is on its way back keeps the picture in', async ({ page }) => {
    await roomWithCamera(page);
    const log = await page.evaluate(async () => {
      FaceAvatar.choose('blue');
      await _idle();
      _log.length = 0;
      let open; window._slowCamera = new Promise((r) => { open = r; });
      FaceAvatar.choose('off');                       // the camera is starting again…
      await new Promise((r) => setTimeout(r, 20));
      FaceAvatar.choose('wire');                      // …and must come back as an avatar
      open();
      await _idle();
      _track();
      return { log: _log.slice(), sending: avatarSending(), active: localVideoActive };
    });
    expect(log.log).not.toContain('PICTURE');
    expect(log.log.at(-1)).toBe('frame:wire');
    expect(log).toMatchObject({ sending: true, active: true });
  });

  test('an avatar picked while the background effect is loading keeps the picture in', async ({ page }) => {
    await roomWithCamera(page);
    const out = await page.evaluate(async () => {
      stopVideoShare();
      _log.length = 0;
      let done; const real = maybeApplyVideoEffects;
      window.maybeApplyVideoEffects = (s) => new Promise((r) => { done = () => r(s); });
      const started = startVideoShare();
      await new Promise((r) => setTimeout(r, 20));
      FaceAvatar.choose('blue');
      done();
      await started;
      window.maybeApplyVideoEffects = real;
      return { log: _log.slice(), sending: avatarSending() };
    });
    expect(out).toEqual({ log: [], sending: true });
  });

  test('a camera switched off while it starts stays off, and is released', async ({ page }) => {
    await roomWithCamera(page);
    const out = await page.evaluate(async () => {
      stopVideoShare();
      _log.length = 0;
      const cam = document.createElement('canvas'); cam.getContext('2d');
      const raw = cam.captureStream(10);
      let open;
      navigator.mediaDevices.getUserMedia = () => new Promise((r) => { open = () => r(raw); });
      const started = startVideoShare();
      stopVideoShare();
      open();
      await started;
      return { active: localVideoActive, log: _log, raw: raw.getVideoTracks()[0].readyState };
    });
    expect(out).toEqual({ active: false, log: [], raw: 'ended' });
  });

  test('the arrow keys move without choosing, so none lands on your picture by accident', async ({ page }) => {
    await roomWithCamera(page);
    await page.evaluate(async () => { FaceAvatar.choose('me'); await _idle(); });
    await page.click(BTN);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('#avatar-popover [data-avatar="off"]')).toBeFocused();
    expect(await page.evaluate(() => FaceAvatar.readChoice())).toBe('me');
    await page.keyboard.press('Enter');
    // …and that Enter is not the room's, which opens the microphone.
    expect(await page.evaluate(() => [FaceAvatar.readChoice(), freeHandMode])).toEqual(['off', false]);
  });

  test('the three buttons on your picture never overlap, whichever are there', async ({ page }) => {
    await roomWithCamera(page);
    const overlaps = await page.evaluate(() => {
      const tile = document.querySelector('.video-tile-self.video-tile-camera');
      const names = ['flip', 'bg', 'avatar'], els = names.map((n) => tile.querySelector('.video-tile-' + n)), bad = [];
      for (const host of [tile.parentNode, document.getElementById('video-stage-self')]) {
        host.classList.remove('hidden');
        host.appendChild(tile);
        for (let on = 1; on < 8; on++) {
          els.forEach((e, i) => e.classList.toggle('available', !!(on & (1 << i))));
          const boxes = els.map((e) => e.getBoundingClientRect()).filter((b) => b.width).map((b) => [b.left, b.right]).sort((a, b) => a[0] - b[0]);
          if (boxes.length !== [0, 1, 2].filter((i) => on & (1 << i)).length) bad.push([host.id, on, 'missing']);
          boxes.forEach((b, i) => { if (i && b[0] < boxes[i - 1][1]) bad.push([host.id, on, 'overlap']); });
        }
      }
      return bad;
    });
    expect(overlaps).toEqual([]);
  });

  test('every pick of the random face rolls another, and receivers follow it', async ({ page }) => {
    await seedRoom(page, { selfId: 'host-1', isHost: true, connections: [{ id: 'p1' }, { id: 'p2' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk);
      const rolls = [0, 1, 2].map(() => { FaceAvatar.choose('3d'); return FaceAvatar.readSeed(); });
      const sent = [];
      connections.get('p2').data.send = (m) => { if (m.type === 'avatar-frame') sent.push(m.s); };
      let seq = 0;
      const send = (s) => { relayAvatarFrameAtHost('p1', FaceAvatar.encodeFrame(make(++seq, {})), undefined, undefined, undefined, '3d', undefined, s); return _avatarReceivers.get('p1').renderer.roll(); };
      const seen = [send(7)];
      await new Promise((r) => setTimeout(r, AVATAR_CHANGE_MS + 30));
      seen.push(send(8));
      await new Promise((r) => setTimeout(r, AVATAR_CHANGE_MS + 30));
      seen.push(send('x'));
      return { rolls, seen, sent };
    }, frameJs());
    expect(out.rolls.every((n) => n > 0)).toBe(true);
    expect(new Set(out.rolls).size).toBe(3);
    expect(out.seen).toEqual([7, 8, 0]);
    expect(out.sent).toEqual([7, 8, undefined]);
  });

  test('receivers draw the sender\'s avatar: relayed, changed live, limited, and a cartoon when unknown', async ({ page }) => {
    await seedRoom(page, { selfId: 'host-1', isHost: true, connections: [{ id: 'p1' }, { id: 'p2' }] });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk);
      const sent = [];
      connections.get('p2').data.send = (m) => { if (m.type === 'avatar-frame') sent.push(m.a); };
      let seq = 0;
      const send = (a) => { relayAvatarFrameAtHost('p1', FaceAvatar.encodeFrame(make(++seq, {})), undefined, undefined, undefined, a); return _avatarReceivers.get('p1').renderer.style(); };
      const later = () => new Promise((r) => setTimeout(r, AVATAR_CHANGE_MS + 30));
      const seen = [send('blue')];
      seen.push(send('wire'));                  // too soon: waits
      await later();
      seen.push(send('wire'));
      await later();
      seen.push(send('from-the-future'));       // relayed as it is, a cartoon here
      await later();
      seen.push(send('constructor'), send('x'.repeat(17)), send({}), send(undefined));
      return { seen, sent };
    }, frameJs());
    expect(out.seen).toEqual(['blue', 'blue', 'wire', 'cartoon', 'cartoon', 'cartoon', 'cartoon', 'cartoon']);
    expect(out.sent).toEqual(['blue', 'wire', 'wire', 'from-the-future', 'constructor', undefined, undefined, undefined]);
  });
});

test.describe('tracker on the real runtime', () => {
  // Needs the staged runtime (make seg-assets) and the model (make face-assets);
  // skipped where they are not served. No face in front of this camera, so the
  // landmarker must load, run, and report "nobody" frames.
  test('loads Face Landmarker and reports a camera with no face in it', async ({ page }) => {
    const served = await page.evaluate(async () => {
      const ok = async (u) => (await fetch(u, { method: 'HEAD' })).ok;
      return (await ok('assets/seg/vision_bundle.mjs')) && (await ok('assets/seg/face_landmarker.task'));
    });
    test.skip(!served, 'vision runtime or Face Landmarker model not staged');
    test.setTimeout(90_000);
    const out = await page.evaluate(async () => {
      const cam = document.createElement('canvas');
      cam.width = 320; cam.height = 240;
      const g = cam.getContext('2d');
      let n = 0;
      const paint = setInterval(() => { g.fillStyle = n++ % 2 ? '#456' : '#457'; g.fillRect(0, 0, 320, 240); }, 50);
      const frames = [];
      const t = FaceAvatar.startTracker(cam.captureStream(20), (enc, f) => frames.push(f));
      let error = null;
      try { await t.ready; } catch (e) { error = String(e && e.message || e); }
      await new Promise((r) => setTimeout(r, 4000));
      const stats = t.stats();
      t.stop();
      clearInterval(paint);
      return { error, frames: frames.length, anyFace: frames.some((f) => f.present), detected: stats.detectMs > 0, stats };
    });
    expect(out.error).toBeNull();
    expect(out.detected).toBe(true);
    expect(out.frames).toBeGreaterThan(0);   // idle frames still go out
    expect(out.anyFace).toBe(false);
  });
});

// The GNM head (src/avatar/gnm-head.js), drawn instead of the cartoon in the
// '3d' style. Small canvases: CI draws WebGL in software.
test.describe('3D head', () => {
  test('every tracked expression has a GNM target that exists in the baked file', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const mod = await import('/avatar/gnm-head.js');
      const m = await mod.load();
      const names = FaceAvatar.BLENDSHAPES;
      return {
        unmapped: names.filter((n) => !(mod.ARKIT_TO_GNM[n] || []).length),
        unknown: Object.keys(mod.ARKIT_TO_GNM).filter((n) => !names.includes(n)),
        missing: Object.values(mod.ARKIT_TO_GNM).flat().map((t) => t[0]).filter((t) => !m.shapeByName.has(t)),
      };
    });
    expect(out).toEqual({ unmapped: [], unknown: [], missing: [] });
  });

  test('draws, and moves with the jaw, a turn and a blink on the right side; hair stands still for who asked for less movement', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk);
      const r = FaceAvatar.createRenderer({ seed: 'peer-b', style: '3d', width: 320, height: 240 });
      const ready = await r.ready3d();
      const ctx = r.canvas.getContext('2d');
      let seq = 0;
      const snap = (named, q) => { r.push(make(++seq, named, q)); r._settle(); return ctx.getImageData(0, 0, 320, 240).data; };
      // Changed pixels, and their mean x.
      const diff = (a, b) => {
        let n = 0, sx = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) { n++; sx += (i / 4) % 320; }
        }
        return { n, x: n ? sx / n : 0 };
      };
      const rest = snap({});
      const res = { ready, is3d: r.is3d(), same: diff(rest, snap({})), jaw: diff(rest, snap({ jawOpen: 1 })),
        yaw: diff(rest, snap({}, [0, Math.sin(0.25), 0, Math.cos(0.25)])), blinkL: diff(rest, snap({ eyeBlinkLeft: 1 })) };
      r.destroy();
      return res;
    }, frameJs());
    expect(out.ready).toBe(true);
    expect(out.is3d).toBe(true);
    expect(out.same.n).toBe(0);
    expect(out.jaw.n).toBeGreaterThan(150);
    expect(out.yaw.n).toBeGreaterThan(1000);
    expect(out.blinkL.n).toBeGreaterThan(10);
    expect(out.blinkL.x).toBeGreaterThan(160);     // unmirrored: the subject's left is on the right
  });

  test('the finer skin, hair, eyes and shadows: on unless told otherwise, and really taken by this Three.js', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const said = [];
    page.on('console', (m) => { if (['warning', 'error'].includes(m.type())) said.push(m.text()); });
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk);
      const shot = async () => {
        const r = FaceAvatar.createRenderer({ seed: 'peer-b', style: '3d', width: 320, height: 240 });
        const ready = await r.ready3d();
        r.push(make(1, {}));
        r._settle();
        const d = r.canvas.getContext('2d').getImageData(0, 0, 320, 240).data;
        const is3d = r.is3d();
        r.destroy();
        return { ok: ready && is3d, d };
      };
      const fine = await shot();
      localStorage.setItem('avatar-shading', 'plain');
      const plain = await shot(), again = await shot();
      localStorage.removeItem('avatar-shading');
      // One renderer for both kinds: a finer head leaves nothing on a plain one.
      const held = FaceAvatar.createRenderer({ seed: 'peer-c', style: '3d', width: 320, height: 240 });
      await held.ready3d(); held.push(make(1, {})); held._settle();
      localStorage.setItem('avatar-shading', 'plain');
      const after = await shot();
      held.destroy();
      const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
      return { ok: [plain.ok, again.ok, fine.ok], same: diff(plain.d, again.d), fine: diff(plain.d, fine.d), after: diff(plain.d, after.d) };
    }, frameJs());
    expect(out.ok).toEqual([true, true, true]);
    expect(out.same).toBeLessThan(0.01);
    expect(out.after).toBeLessThan(0.01);
    expect(out.fine).toBeGreaterThan(0.5);
    expect(said.filter((t) => /shader|program|finer/i.test(t))).toEqual([]);
  });

  test('a large light reaches round the edge a point light stops at', async ({ page }) => {
    await page.goto('/index.html');
    const at = await page.evaluate(async () => { const { largeLight } = await import('/avatar/gnm-shading.js'); return [0, 45, 80, 90, 105, 130].map((d) => largeLight(d * Math.PI / 180)); });
    expect(at[0]).toBeGreaterThan(0.93); expect(at[0]).toBeLessThan(1);
    expect(at[1]).toBeCloseTo(Math.SQRT1_2, 1);
    for (let i = 1; i < 5; i++) expect(at[i]).toBeLessThan(at[i - 1]);
    expect(at[3]).toBeGreaterThan(0.03);
    expect(at[4]).toBeGreaterThan(0);
    expect(at[5]).toBe(0);
  });

  test('skin takes its colour from melanin and blood: redder where there is more blood, less so under more melanin', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { skinTones, melaninOf } = await import('/avatar/skin-tone.js');
      const light = { r: 0.75, g: 0.41, b: 0.24 }, dark = { r: 0.205, g: 0.078, b: 0.033 }, amount = (c) => melaninOf([c.r, c.g, c.b]);
      const L = skinTones(light), D = skinTones(dark), nose = [0, 0.272, 0.13], temple = [0.06, 0.30, 0.06], red = (t) => t[0] / t[1];
      const all = [0, 0.02, 0.04, 0.08].flatMap((x) => [0.1, 0.2, 0.27, 0.29, 0.31, 0.36].flatMap((y) => [-0.05, 0.02, 0.11].flatMap((z) => [...L(x, y, z), ...D(x, y, z)])));
      return { melanin: [amount(light), amount(dark)], light: red(L(...nose)), dark: red(D(...nose)), even: L(...temple), none: skinTones(light, 0)(...nose), sound: all.every((v) => v >= 0.7 && v <= 1.3) };
    });
    expect(out.melanin[1]).toBeGreaterThan(out.melanin[0] * 5);
    expect(out.light).toBeGreaterThan(1.1);
    expect(out.dark).toBeGreaterThan(1);
    expect(out.dark).toBeLessThan(out.light);
    for (const v of out.even) expect(Math.abs(v - 1)).toBeLessThan(0.1);
    expect(out.none).toEqual([1, 1, 1]);
    expect(out.sound).toBe(true);
  });

  test('brows and lashes are single hairs that go with the skin, the lid and the head', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const [{ load }, { browsAndLashes }, THREE] = await Promise.all([import('/avatar/gnm-head.js'), import('/avatar/brow-lash.js'), import('/assets/three/three.min.js')]);
      const m = await load(), n = m.vertices, base = Float32Array.from(m.a.position, (v) => v * m.positionScale), up = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) up[3 * i + 2] = 1;
      const h = browsAndLashes(m, base, up, m.joints, { SKIN: 0, BROW: 10, LASH: 8 }, { brow: new THREE.Color('#553322'), lash: new THREE.Color('#110000'), long: 0.5 });
      const at = h.mesh.geometry.attributes.position, still = new THREE.Matrix4().elements;
      const snap = (pos, M) => { h.move(pos, up, M, 480); return at.array.slice(); };
      const rest = snap(base, still), lifted = snap(base.map((v, i) => (i % 3 === 1 ? v + 0.01 : v)), still);
      // The lids go down over the eyeballs: every lash's end goes down further than its root.
      const shut = m.shapeByName, closed = base.slice();
      for (const k of ['eyes_closed_l', 'eyes_closed_r']) { const [, s, c, scale] = shut.get(k); for (let i = s; i < s + c; i++) for (let x = 0; x < 3; x++) closed[3 * m.a.shapeIndex[i] + x] += m.a.shapeDelta[3 * i + x] * scale; }
      const down = snap(closed, still), P = 5, hairs = at.count / (2 * P), y = (a, i, p) => a[(i * P + p) * 6 + 1];
      let lashes = 0, turned = 0;
      for (let i = 0; i < hairs; i++) if (y(rest, i, 0) < m.joints[2][1] + 0.008) { lashes++; if (y(down, i, 4) - y(rest, i, 4) < y(down, i, 0) - y(rest, i, 0) - 0.001) turned++; }
      const sides = [0, 0];
      for (let i = 0; i < hairs; i++) sides[rest[i * P * 6] > 0 ? 0 : 1]++;
      const res = { hairs, sides, finite: rest.every(Number.isFinite), lift: Math.max(...lifted.slice(0, 3000).map((v, i) => Math.abs(v - rest[i] - (i % 3 === 1 ? 0.01 : 0)))), lashes, turned, off: h.mesh.geometry.attributes.aHalf.array.every((w) => w !== 0) };
      h.dispose();
      return res;
    });
    expect(out.finite).toBe(true);
    expect(out.hairs).toBeGreaterThan(700);
    expect(Math.abs(out.sides[0] - out.sides[1])).toBeLessThan(40);
    expect(out.lift).toBeLessThan(1e-5);
    expect(out.lashes).toBe(124);
    expect(out.turned).toBeGreaterThan(115);
    expect(out.off).toBe(true);
  });

  test('hair is single hairs over the locks: the same for a seed, fewer in a small picture, none for a slow computer or a statue', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const [{ load }, { dressGnm }, { whole }, THREE] = await Promise.all([import('/avatar/gnm-head.js'), import('/avatar/gnm-wear.js'), import('/avatar/recipe.js'), import('/assets/three/three.min.js')]);
      const m = await load(), base = Float32Array.from(m.a.position, (v) => v * m.positionScale), c = () => new THREE.Color('#553322');
      const dress = (style, more) => {
        const o = dressGnm(m, base, m.joints, whole({ hairStyle: style, length: 0.5, seed: 4, top: 'crew' }), { SKIN: 0, colours: { hair: c(), tips: c(), wear: c(), wear2: c(), acc: c() }, hideTop: true, shadows: true, ...more });
        const single = o.root.children.find((x) => x.geometry.isInstancedBufferGeometry);
        return { o, single, locks: o.root.children.find((x) => x.material.userData.under) };
      };
      const { o, single, locks } = dress('long'), again = dress('long'), g = single.geometry, hairs = () => g.instanceCount;
      const hash = (x) => ['aHair', 'aOwn'].map((k) => Array.from(x.single.geometry.attributes[k].array.slice(0, 400)).join()).join();
      o.simple(false); o.size(1080, 21); const big = hairs(); o.size(120, 21); const small = hairs();
      const shown = [single.visible, locks.material.userData.under.value]; o.simple(true); const slow = [single.visible, locks.material.userData.under.value];
      const rows = Math.max(...Array.from(g.attributes.aHair.array).filter((_, i) => i % 4 === 0));
      const kinds = ['crop', 'afro', 'ringlets', 'braids', 'locs', 'bun'].map((k) => { const d = dress(k), n = d.single && d.single.geometry.attributes.aHair.count; const fine = d.single && d.single.geometry.attributes.aOwn.array.every(Number.isFinite); d.o.dispose(); return [n > 1000 && n <= 9000, fine]; });
      const none = [dress('long', { matte: true }), dress('long', { shadows: false }), dress('none')].map((d) => { const has = !!d.single; d.o.dispose(); return has; });
      const res = { same: hash({ single }) === hash(again), big, small, shown, slow, kinds, none, rows };
      o.dispose(); again.o.dispose();
      return res;
    });
    expect(out.same).toBe(true);
    expect(out.big).toBeGreaterThan(3000); expect(out.big).toBeLessThanOrEqual(9000);
    expect(out.small).toBeLessThan(out.big / 2); expect(out.small).toBeGreaterThan(500);
    expect([out.shown, out.slow]).toEqual([[true, 1], [false, 0]]);
    expect(out.kinds).toEqual(out.kinds.map(() => [true, true]));
    expect(out.none).toEqual([false, false, false]);
    expect(out.rows).toBeGreaterThan(300);
  });

  test('all heads share one WebGL context, released with the last of them', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const gls = new Set();
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...a) {
        const c = orig.call(this, type, ...a);
        if (c && /webgl/.test(type)) gls.add(c);
        return c;
      };
      const make = (i) => FaceAvatar.createRenderer({ seed: 'p' + i, style: '3d', width: 64, height: 48 });
      const list = Array.from({ length: 5 }, (_, i) => make(i));
      const ready = await Promise.all(list.map((r) => r.ready3d()));
      const during = gls.size;
      list.slice(1).forEach((r) => r.destroy());
      const lostEarly = [...gls].some((g) => g.isContextLost());
      list[0].destroy();
      const lostAtEnd = [...gls].every((g) => g.isContextLost());
      const again = make(9);
      const back = await again.ready3d();
      again.destroy();
      return { ready, during, lostEarly, lostAtEnd, back };
    });
    expect(out).toEqual({ ready: [true, true, true, true, true], during: 1, lostEarly: false, lostAtEnd: true, back: true });
  });

  test('without its file, or once its context is lost, the cartoon is drawn', async ({ page }) => {
    await page.route('**/gnm-head.bin', (r) => r.fulfill({ status: 404 }), { times: 1 });
    const out = await page.evaluate(async () => {
      let gl = null;
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...a) {
        const c = orig.call(this, type, ...a);
        if (c && /webgl/.test(type)) gl = c;
        return c;
      };
      const painted = (r) => r.canvas.getContext('2d').getImageData(32, 22, 1, 1).data[3] === 255;
      const a = FaceAvatar.createRenderer({ seed: 'a', style: '3d', width: 64, height: 48 });
      const missing = { ready: await a.ready3d(), is3d: a.is3d(), painted: painted(a), live: a.stream.getVideoTracks()[0].readyState };
      a.destroy();
      const b = FaceAvatar.createRenderer({ seed: 'b', style: '3d', width: 64, height: 48 });
      const ready = await b.ready3d();
      gl.getExtension('WEBGL_lose_context').loseContext();
      await new Promise((r) => setTimeout(r, 100));
      b._settle();
      const lost = { ready, is3d: b.is3d(), painted: painted(b) };
      b.destroy();
      return { missing, lost };
    });
    expect(out.missing).toEqual({ ready: false, is3d: false, painted: true, live: 'live' });
    expect(out.lost).toEqual({ ready: true, is3d: false, painted: true });
  });

  test('a pick restyles your own view live, and only what follows the choice', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const make = (o) => FaceAvatar.createRenderer(Object.assign({ seed: 'a', width: 64, height: 48 }, o));
      const r = make(), fixed = make({ style: 'cartoon' });
      const track = r.stream.getVideoTracks()[0];
      const state = async () => { await r.ready3d(); return [r.style(), r.is3d(), fixed.is3d()]; };
      const seen = [await state()];
      for (const id of ['blue', 'wire', 'pixel']) { FaceAvatar.choose(id); seen.push(await state()); }
      FaceAvatar.choose('face1'); FaceAvatar.choose('pixel');   // off again before the head has loaded
      await new Promise((res) => setTimeout(res, 300));
      seen.push(await state());
      const live = track.readyState;
      r.destroy(); fixed.destroy();
      return { seen, live };
    });
    expect(out.seen).toEqual([['3d', true, false], ['blue', true, false], ['wire', true, false], ['pixel', false, false], ['pixel', false, false]]);
    expect(out.live).toBe('live');         // no camera restart, no new track
  });

  test('picked in the preferences window, the main window follows', async ({ page, context }) => {
    const prefs = await context.newPage();
    await prefs.goto('/settings.html');
    await page.evaluate(() => { window._r = FaceAvatar.createRenderer({ seed: 'a', width: 64, height: 48 }); });
    await prefs.evaluate(() => document.querySelector('[data-avatar="blue"]').click());
    await expect.poll(() => page.evaluate(() => [window._r.style(), window._r.is3d(), document.querySelector('#settings-avatar [data-avatar="blue"]').getAttribute('aria-checked')]))
      .toEqual(['blue', true, 'true']);
    await page.evaluate(() => window._r.destroy());
  });

  // In parts, since each head takes a while to make and draw in software. The
  // pixelated face and the face mesh are no drawn heads: see 'head over the picture'; the one made
  // in the studio: unit-avatar-studio.spec.js.
  const PARTS = [['me', 'film1', 'film2'], ['film3', 'film4', '3d'], ['anime1', 'anime2', 'anime3', 'anime4'], ['manga1', 'manga2', 'comic1', 'comic2', 'comic3'], ['paint1', 'paint2', 'sketch1'], ['face1', 'face2', 'face3', 'face4'], ['blue', 'wire']];

  test('every avatar is looked at below, and has a picture of its own to be picked by', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const ids = FaceAvatar.AVATARS.filter((a) => !a.pixel && !a.mesh && !a.custom).map((a) => a.id), sizes = new Set();
      for (const id of ids) {
        const r = await fetch('/assets/avatar/thumbs/' + id + '.jpg');
        if (r.ok) sizes.add(new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer())).join());
      }
      return { ids, thumbs: sizes.size };
    });
    expect(out.ids.slice().sort()).toEqual(PARTS.flat().sort());
    expect(out.thumbs).toBe(out.ids.length);
  });

  for (const part of PARTS) {
    test(`its own picture, and moves: ${part.join(', ')}`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.evaluate(lookalikeHelpers);
      const out = await page.evaluate(async ([mk, part]) => {
        const somebody = lookalike.text({});
        const make = eval(mk);
        const res = {};
        const shots = [];
        for (const a of part.map(FaceAvatar.avatarById)) {
          const r = FaceAvatar.createRenderer({ seed: 'peer-b', style: a.id, width: 320, height: 240 });
          if (a.own) r.setTraits(somebody);
          const three = await r.ready3d();
          const ctx = r.canvas.getContext('2d');
          const snap = (seq, named) => { r.push(make(seq, named)); r._settle(); return ctx.getImageData(0, 0, 320, 240).data; };
          const rest = snap(1, {}), open = snap(2, { jawOpen: 1 });
          const diff = (p, q) => { let n = 0; for (let i = 0; i < p.length; i += 4) if (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]) > 30) n++; return n; };
          // The forehead and cheeks: how much is bright, and how blue it is.
          let bright = 0, blue = 0, n = 0;
          for (let y = 50; y < 130; y++) for (let x = 130; x < 190; x++) {
            const i = (y * 320 + x) * 4; n++;
            if (rest[i + 1] + rest[i + 2] > 180) bright++;
            if (rest[i + 2] > rest[i] * 1.8) blue++;
          }
          res[a.id] = { three, is3d: r.is3d(), moves: diff(rest, open), nearest: Math.min(...shots.map((s) => diff(s, rest))), bright: bright / n, blue: blue / n };
          shots.push(rest);
          r.destroy();
        }
        return res;
      }, [frameJs(), part]);
      for (const [id, a] of Object.entries(out)) {
        expect([a.three, a.is3d], id).toEqual([true, true]);
        expect(a.moves, id).toBeGreaterThan(100);
        expect(a.nearest, id).toBeGreaterThan(1500);
      }
      if (out.face1) expect(out.face1.blue).toBeLessThan(0.1);
      if (out.blue) {
        expect(out.blue.blue).toBeGreaterThan(0.85);
        // Lines with dark between them, not a filled shape and not nothing.
        expect(out.wire.bright).toBeGreaterThan(0.05);
        expect(out.wire.bright).toBeLessThan(0.75);
      }
    });
  }

  test('is opt-in: a 3D face by default, also for a stored cartoon or by ?avatar=3d', async ({ page }) => {
    expect(await page.evaluate(() => [FaceAvatar.readStyle(), avatarModeEnabled()])).toEqual(['3d', false]);
    await page.evaluate(() => localStorage.setItem(FaceAvatar.STYLE_KEY, 'cartoon'));
    expect(await page.evaluate(() => FaceAvatar.readStyle())).toBe('3d');
    await page.evaluate(() => localStorage.removeItem(FaceAvatar.STYLE_KEY));
    await page.goto('/?avatar=3d');
    expect(await page.evaluate(() => [FaceAvatar.readStyle(), avatarModeEnabled()])).toEqual(['3d', true]);
    // A pick wins over the URL, "no avatar" included.
    expect(await page.evaluate(() => { FaceAvatar.choose('blue'); return [FaceAvatar.readStyle(), avatarModeEnabled()]; })).toEqual(['blue', true]);
    expect(await page.evaluate(() => { FaceAvatar.choose('off'); return avatarModeEnabled(); })).toBe(false);
  });
});

// Hands and tongue (docs/avatar-camera.md). A flat, open hand as MediaPipe would
// report it: 21 points in cm, x right, y up, palm to the camera.
function handJs() {
  return `(function (right, p) {
    var flat = [[0, -8], [-3.4, -6], [-5.6, -3.6], [-7.2, -1.4], [-8.6, 0.6], [-2.8, 0], [-3.4, 3.6], [-3.7, 5.8], [-3.9, 7.8],
      [-0.6, 0.4], [-0.7, 4.5], [-0.7, 7], [-0.7, 9.2], [1.5, 0], [1.9, 3.8], [2.1, 6.2], [2.2, 8.2], [3.4, -0.9], [4.4, 1.9], [4.9, 3.7], [5.3, 5.4]];
    var c = [0, 0], pts = [];
    flat.forEach(function (q) { c[0] += q[0] / 21; c[1] += q[1] / 21; });
    flat.forEach(function (q) { pts.push((q[0] - c[0]) * (right ? -1 : 1), q[1] - c[1], 0); });
    return { right: right, p: p, pts: pts };
  })`;
}

test.describe('hands', () => {
  test('survive the wire; anything malformed is no hands, and the face frame is untouched', async ({ page }) => {
    const out = await page.evaluate(([mk, hk]) => {
      const make = eval(mk), hand = eval(hk);
      const L = hand(false, [14.2, -6.1, -41.5]), R = hand(true, [-13, 2, -38]);
      const f = FaceAvatar.encodeFrame(make(1, {})), one = FaceAvatar.encodeHands([L]), two = FaceAvatar.encodeHands([L, R]);
      const dec = FaceAvatar.decodeFrame(f, two).hands;
      const n = (h) => FaceAvatar.decodeFrame(f, h).hands.length;
      return {
        face: f.length, chars: [one.length, two.length], allowed: AVATAR_HANDS_CHARS, none: FaceAvatar.encodeHands([]),
        right: dec.map((h) => h.right), p: dec[0].p,
        off: Math.max(...dec[0].pts.map((v, i) => Math.abs(v - L.pts[i]))),
        bad: [undefined, null, 7, {}, '', 'A'.repeat(96), '!'.repeat(188), one.slice(4), two + 'AAAA'].map(n),
        twins: n(FaceAvatar.encodeHands([L, L])),
      };
    }, [frameJs(), handJs()]);
    expect(out.face).toBe(96);
    expect(out.chars).toEqual(out.allowed);
    expect(out.none).toBeNull();
    expect(out.right).toEqual([false, true]);
    [14.2, -6.1, -41.5].forEach((v, i) => expect(out.p[i]).toBeCloseTo(v, 1));
    expect(out.off).toBeLessThanOrEqual(0.051);
    expect(out.bad).toEqual(new Array(9).fill(0));
    expect(out.twins).toBe(1);
  });

  test('handsFromResult puts a hand back where the camera saw it, one a side', async ({ page }) => {
    const out = await page.evaluate((hk) => {
      const hand = eval(hk), W = 640, H = 480, focal = H / 2 / Math.tan(63 * Math.PI / 360);
      // What the landmarker would say of a hand at `p`.
      const see = (h) => {
        const lm = [], wl = [];
        for (let i = 0; i < 21; i++) {
          const x = h.pts[3 * i], y = h.pts[3 * i + 1], k = focal / -h.p[2];
          lm.push({ x: 0.5 + (h.p[0] + x) * k / W, y: 0.5 - (h.p[1] + y) * k / H, z: 0 });
          wl.push({ x: x / 100 + 0.01, y: -y / 100, z: 0 });
        }
        return [lm, wl];
      };
      const a = see(hand(true, [-12, 5, -40])), b = see(hand(false, [15, -3, -60]));
      const run = (sa, sb) => FaceAvatar.handsFromResult({ landmarks: [a[0], b[0]], worldLandmarks: [a[1], b[1]],
        handedness: [[{ categoryName: sa, score: 0.9 }], [{ categoryName: sb, score: 0.6 }]] }, W, H);
      return { p: run('Right', 'Left').map((h) => h.p), sides: run('Right', 'Left').map((h) => h.right),
        same: run('Right', 'Right').map((h) => h.right), empty: [FaceAvatar.handsFromResult(null, W, H), FaceAvatar.handsFromResult({ landmarks: [[]] }, W, H)] };
    }, handJs());
    [[-12, 5, -40], [15, -3, -60]].forEach((p, i) => p.forEach((v, k) => expect(out.p[i][k]).toBeCloseTo(v, 1)));
    expect(out.sides).toEqual([true, false]);
    expect(out.same).toEqual([true, false]);
    expect(out.empty).toEqual([[], []]);
  });

  for (const style of ['cartoon', '3d']) {
    test(`${style}: each hand is drawn on its own side, and put away once unseen`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });   // two pictures are compared: no hair in the wind
      const out = await page.evaluate(async ([mk, hk, style]) => {
        const make = eval(mk), hand = eval(hk), W = 320, H = 240;
        if (style === '3d') await (await import('/avatar/hands.js')).loadHand();
        const r = FaceAvatar.createRenderer({ seed: 'peer-b', style, width: W, height: H });
        await r.ready3d();
        const g = r.canvas.getContext('2d');
        // Time passes only in wait(): on a slow computer the drawing alone outlasts
        // HAND_ROOM_MS, and the picture comes close again between two that are compared.
        let clock = performance.now(), seq = 0;
        performance.now = () => clock;
        const wait = (ms) => new Promise((ok) => setTimeout(() => { clock += ms; ok(); }, ms));
        const snap = async (hands) => {
          // Twice: the 3D hand is built a promise after it is first asked for. A
          // new frame each time, as in a call: a first draw in software outlasts
          // the time an unseen hand is kept. Read at once, for the same reason: in
          // a call the next frame would be there before the next picture.
          for (let k = 0; k < 2; k++) {
            await wait(20);
            r.push(FaceAvatar.decodeFrame(FaceAvatar.encodeFrame(make(++seq, {})), FaceAvatar.encodeHands(hands)));
            r._settle();
          }
          return g.getImageData(0, 0, W, H).data;
        };
        const diff = (a, b) => {
          let n = 0, sx = 0;
          for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) { n++; sx += (i / 4) % W; }
          return { n, x: n ? sx / n : 0 };
        };
        const L = hand(false, [17, -4, -45]), R = hand(true, [-17, -4, -45]);
        // A slow computer's head turns simpler after its first nine pictures
        // (stage.js): not between two that are compared.
        for (let k = 0; k < 12; k++) { r.push(make(++seq, {})); r._settle(); }
        const both = await snap([L, R]);
        await snap([R]); await wait(420);
        const right = await snap([R]);
        const sides = r._hands().hands.map((h) => h.right);
        await wait(420);
        const none = await snap([]);
        const res = { leftHand: diff(both, right), rightHand: diff(right, none), sides, is3d: r.is3d(), left: r._hands().hands.length };
        r.destroy();
        return res;
      }, [frameJs(), handJs(), style]);
      expect(out.is3d).toBe(style === '3d');
      expect(out.sides).toEqual([true]);
      expect(out.left).toBe(0);
      expect(out.leftHand.n).toBeGreaterThan(300);
      expect(out.leftHand.x).toBeGreaterThan(200);     // unmirrored: the subject's left is on the right
      expect(out.rightHand.n).toBeGreaterThan(300);
      expect(out.rightHand.x).toBeLessThan(120);
    });
  }

  test('a hand in front of the face does not blank the face', async ({ page }) => {
    const out = await page.evaluate(([mk, hk]) => {
      const make = eval(mk), hand = eval(hk), jaw = FaceAvatar.BLENDSHAPES.indexOf('jawOpen');
      const r = FaceAvatar.createRenderer({ seed: 'p', style: 'cartoon', width: 64, height: 48 });
      r.push(make(1, { jawOpen: 0.5 })); r._settle();
      r.push(Object.assign(make(2, {}, null, null, false), { hands: [hand(true, [0, 0, -40])] })); r._settle();
      const covered = [r._state().present, r._state().shapes[jaw]];
      r.push(make(3, {}, null, null, false)); r._settle();
      const gone = r._state().present;
      r.destroy();
      return { covered, gone };
    }, [frameJs(), handJs()]);
    expect(out.covered).toEqual([1, 0.5]);
    expect(out.gone).toBe(0);
  });

  test('the host relays hands beside the frame, and drops malformed ones alone', async ({ page }) => {
    await seedRoom(page, { selfId: 'host', isHost: true, connections: [{ id: 'a' }, { id: 'b' }] });
    const out = await page.evaluate(([mk, hk]) => {
      const make = eval(mk), hand = eval(hk), sent = [];
      connections.get('b').data.send = (m) => sent.push(m);
      const h = FaceAvatar.encodeHands([hand(true, [-15, 0, -45])]);
      relayAvatarFrameAtHost('a', FaceAvatar.encodeFrame(make(1, {})), h);
      relayAvatarFrameAtHost('a', FaceAvatar.encodeFrame(make(2, {})), 'x'.repeat(5000));
      relayAvatarFrameAtHost('a', FaceAvatar.encodeFrame(make(3, {})));
      const seen = _avatarReceivers.get('a').renderer._hands().hands.length;
      sendAvatarFrame('f', { hands: h }); sendAvatarFrame('f', null);
      return { keys: sent.map((m) => Object.keys(m).sort().join()), same: sent[0].h === h, seen };
    }, [frameJs(), handJs()]);
    expect(out.keys).toEqual(['f,h,peerId,type', 'f,peerId,type', 'f,peerId,type', 'a,f,h,peerId,type', 'a,f,peerId,type']);
    expect(out.same).toBe(true);
    expect(out.seen).toBe(1);
  });

  // Closing the loop, as the head was checked: our own 3D hands, shown to the
  // real Hand Landmarker.
  test('drawn 3D hands are read back by the real tracker, on the right sides', async ({ page }) => {
    const served = await page.evaluate(async () => {
      const ok = async (u) => (await fetch(u, { method: 'HEAD' })).ok;
      return (await ok('assets/seg/vision_bundle.mjs')) && (await ok('assets/seg/hand_landmarker.task'));
    });
    test.skip(!served, 'vision runtime or Hand Landmarker model not staged');
    test.setTimeout(90_000);
    const out = await page.evaluate(async ([mk, hk]) => {
      const make = eval(mk), hand = eval(hk);
      await (await import('/avatar/hands.js')).loadHand();
      const r = FaceAvatar.createRenderer({ seed: 'aaa', style: '3d', width: 640, height: 480 });
      await r.ready3d();
      for (let seq = 1; seq < 3; seq++) {
        await new Promise((ok) => setTimeout(ok, 50));
        r.push(Object.assign(make(seq, {}), { hands: [hand(false, [17, -2, -45]), hand(true, [-17, -2, -45])] }));
        r._settle();
      }
      // Kept now: the hands are put away while the model loads.
      const shot = document.createElement('canvas');
      shot.width = 640; shot.height = 480;
      shot.getContext('2d').drawImage(r.canvas, 0, 0);
      const rt = await VideoEffects.loadVisionRuntime();
      const lm = await rt.HandLandmarker.createFromOptions(rt.fileset, { baseOptions: { modelAssetPath: FaceAvatar.modelUrl(FaceAvatar.HAND_MODEL_FILE), delegate: 'CPU' }, runningMode: 'IMAGE', numHands: 2 });
      const seen = FaceAvatar.handsFromResult(lm.detect(shot), 640, 480);
      lm.close(); r.destroy();
      return seen.map((h) => ({ right: h.right, x: h.p[0], up: h.pts[12 * 3 + 1] - h.pts[1] })).sort((a, b) => a.x - b.x);
    }, [frameJs(), handJs()]);
    expect(out.map((h) => h.right)).toEqual([true, false]);
    out.forEach((h) => expect(h.up).toBeGreaterThan(8));     // middle fingertip well above the wrist
  });
});

test.describe('tongue', () => {
  for (const style of ['cartoon', '3d']) {
    test(`${style}: comes out over the lower lip`, async ({ page }) => {
      const out = await page.evaluate(async ([mk, style]) => {
        const make = eval(mk);
        const r = FaceAvatar.createRenderer({ seed: 'peer-b', style, width: 320, height: 240 });
        await r.ready3d();
        const g = r.canvas.getContext('2d');
        // Pixels clearly redder than any skin or lip here.
        const red = (seq, named) => {
          r.push(make(seq, named)); r._settle();
          const d = g.getImageData(100, 110, 120, 90).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] > 130 && d[i] > d[i + 1] * 1.9 && d[i + 2] > d[i + 1]) n++;
          return n;
        };
        const res = [red(1, { jawOpen: 0.4 }), red(2, { jawOpen: 0.4, tongueOut: 1 })];
        r.destroy();
        return res;
      }, [frameJs(), style]);
      expect(out[1]).toBeGreaterThan(out[0] + 60);
    });
  }
});

test('3D head: the further out the tongue, the lower it hangs, past the lip from the start', async ({ page }) => {
  const low = await page.evaluate(async (mk) => {
    const make = eval(mk);
    const r = FaceAvatar.createRenderer({ seed: 'peer-b', style: '3d', width: 320, height: 240 });
    await r.ready3d();
    const g = r.canvas.getContext('2d');
    const shot = (seq, out) => { r.push(make(seq, { jawOpen: 0.4, tongueOut: out })); r._settle(); return g.getImageData(100, 100, 120, 140).data; };
    const without = shot(1, 0);
    // The lowest row that changes in the middle of the mouth.
    const res = [0.45, 0.7, 1].map((out, k) => {
      const d = shot(k + 2, out);
      for (let y = 139; y >= 0; y--) {
        let n = 0;
        for (let x = 50; x < 70; x++) { const i = (y * 120 + x) * 4; if (d[i] - d[i + 1] - without[i] + without[i + 1] > 25) n++; }
        if (n > 5) return y;
      }
      return -1;
    });
    r.destroy();
    return res;
  }, frameJs());
  expect(low[0]).toBeGreaterThan(0);
  expect(low[1]).toBeGreaterThan(low[0] + 4);
  expect(low[2]).toBeGreaterThan(low[1] + 4);
});

// How the tongue is read: the network (src/avatar/tongue.js, trained by
// scripts/tongue-train/) and what face-avatar.js makes of its answers.
test.describe('reading the tongue', () => {
  // Landmarks of an upright mouth in a 400 px picture, turned by `a` and moved:
  // eyes 100 px apart, the corners of the mouth at (cx ± 28, cy).
  const landmarks = `(function (cx, cy, a) {
    var lm = [], put = function (i, x, y) {
      lm[i] = { x: (cx + x * Math.cos(a) - y * Math.sin(a)) / 400, y: (cy + x * Math.sin(a) + y * Math.cos(a)) / 400 };
    };
    for (var i = 0; i < 478; i++) put(i, 0, 0);
    put(33, -50, -70); put(263, 50, -70); put(78, -28, 0); put(308, 28, 0); put(13, 0, -4);
    return lm;
  })`;

  test('the network gives the same numbers here as where it was trained', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const T = await import('/avatar/tongue.js'), res = await fetch('/assets/avatar/tongue.bin'), file = await res.arrayBuffer();
      const net = T.parseNet(file), px = new Float32Array(T.SIZE * T.SIZE * 4);
      // The picture train.py answers for when it writes the file.
      for (let y = 0; y < T.SIZE; y++) for (let x = 0; x < T.SIZE; x++) for (let c = 0; c < 3; c++) px[(y * T.SIZE + x) * 4 + c] = 128 + 100 * Math.sin(x * 0.11 * (c + 1) + 0.7) * Math.cos(y * 0.09 + c);
      const a = T.runNet(net, px), b = T.runNet(net, px);
      return { bytes: file.byteLength, a: [Math.log(a.p / (1 - a.p)), a.x, a.y], again: a.p === b.p && a.x === b.x && a.y === b.y };
    });
    expect(out.bytes).toBeLessThan(300_000);
    expect(out.again).toBe(true);
    [-1.317, -0.035, 0.166].forEach((v, i) => expect(out.a[i]).toBeCloseTo(v, 2));
  });

  test('a tilted or moved head shows the network the same mouth', async ({ page }) => {
    const out = await page.evaluate(async (mk) => {
      const lm = eval(mk), T = await import('/avatar/tongue.js'), reader = await T.loadReader('/assets/avatar/tongue.bin');
      const c = document.createElement('canvas'); c.width = c.height = 400;
      const g = c.getContext('2d');
      const look = (cx, cy, a) => {
        g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = '#c89878'; g.fillRect(0, 0, 400, 400);
        g.translate(cx, cy); g.rotate(a);
        const oval = (color, x, y, rx, ry) => { g.fillStyle = color; g.beginPath(); g.ellipse(x, y, rx, ry, 0, 0, 7); g.fill(); };
        oval('#a85050', 0, 4, 32, 20); oval('#301010', 0, 4, 25, 13); oval('#d87880', 10, 22, 13, 24);
        const f = T.mouthFrame(lm(cx, cy, a), 400, 400), r = reader.read(c, lm(cx, cy, a), 400, 400);
        return { r: [r.p, r.x, r.y], s: f.s, at: [f.x, f.y] };
      };
      const res = { straight: look(200, 200, 0), moved: look(230, 170, 0), tilted: look(200, 200, 0.5) };
      res.none = reader.read(c, Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 })), 400, 400);
      reader.close();
      return res;
    }, landmarks);
    expect(out.straight.s).toBeCloseTo(100, 3);
    expect(out.straight.at[1]).toBeCloseTo(218, 3);        // a little below the corners
    for (const k of ['moved', 'tilted']) out[k].r.forEach((v, i) => expect(Math.abs(v - out.straight.r[i])).toBeLessThan(0.08));
    expect(out.none).toBeNull();
  });

  test('comes out when it is sure, stays until it is not, and forgets a face that left', async ({ page }) => {
    const out = await page.evaluate(() => {
      const t = FaceAvatar.createTongueState(), seen = (p, n, x = 0, y = 0.3) => { let r; for (let i = 0; i < n; i++) r = t.feed(p === null ? null : { p, x, y }, null, 42); return +r.out.toFixed(2); };
      const res = { in: seen(0.2, 5), blip: seen(0.8, 1), gone: seen(0.2, 5), unsure: seen(0.6, 20), out: seen(0.8, 20), still: seen(0.5, 20), hidden: seen(null, 1), after: seen(0.2, 12) };
      // A certain look is believed at once, in both directions.
      Object.assign(res, { atOnce: seen(0.95, 1), backAtOnce: seen(0.05, 1) });
      seen(0.9, 20); t.reset();
      return { ...res, reset: seen(0.1, 1) };
    });
    expect(out).toMatchObject({ in: 0, blip: 0, gone: 0, unsure: 0, after: 0, backAtOnce: 0, reset: 0 });
    expect(out.atOnce).toBeGreaterThan(0.6);
    expect(out.out).toBeGreaterThan(0.6);
    expect(out.still).toBe(out.out);
    expect(out.hidden).toBeGreaterThan(0.3);               // one look without a mouth does not pull it in
  });

  test('how far and to which side, whatever way the head is turned', async ({ page }) => {
    const out = await page.evaluate(() => {
      const at = (x, y, yaw) => { const t = FaceAvatar.createTongueState(); let r; for (let i = 0; i < 40; i++) r = t.feed({ p: 1, x, y }, [yaw || 0, 0], 42); return [r.out, r.side].map((v) => +v.toFixed(2)); };
      return { tip: at(0, 0.05), half: at(0, 0.25), long: at(0, 0.5), nearly: at(0.03, 0.25), left: at(0.2, 0.2), right: at(-0.3, 0.2), some: at(-0.1, 0.2), turned: at(0.11, 0.25, 0.5) };
    });
    expect(out).toMatchObject({ tip: [0.45, 0], long: [1, 0], nearly: [expect.any(Number), 0], turned: [out.half[0], 0] });
    expect(out.half[0]).toBeGreaterThan(0.6);
    expect(out.half[0]).toBeLessThan(0.85);
    expect([out.left[1], out.right[1]]).toEqual([1, -1]);
    expect(out.some[1]).toBeLessThan(-0.2);
    expect(out.some[1]).toBeGreaterThan(-0.7);
  });

  test('up: above the mouth, not only less far down, and not a head held back', async ({ page }) => {
    const out = await page.evaluate(() => {
      const at = (x, y, back) => { const t = FaceAvatar.createTongueState(); let r; for (let i = 0; i < 40; i++) r = t.feed({ p: 1, x, y }, [0, back || 0], 42); return { out: +r.out.toFixed(2), side: +r.side.toFixed(2), up: +r.up.toFixed(2) }; };
      return { hangs: at(0, 0.12), forward: at(0, -0.01), up: at(0, -0.08), far: at(0, -0.26), corner: at(0.2, -0.15), back: at(0, 0, 0.5) };
    });
    expect(out.hangs.up).toBe(0);
    expect(out.forward.up).toBeCloseTo(0.5, 1);
    expect(out.up.up).toBe(1);
    expect(out.up.out).toBeLessThan(0.75);
    expect(out.far).toEqual({ out: 1, side: 0, up: 1 });
    expect(out.corner).toMatchObject({ side: 1, up: 1 });
    expect(out.back.up).toBe(0);                            // a hanging tongue, seen from below
  });

  test('a quick move is followed at once, trembling is not', async ({ page }) => {
    const out = await page.evaluate(() => {
      const t = FaceAvatar.createTongueState(), at = (x, y) => { const r = t.feed({ p: 0.95, x, y }, null, 42); return [r.out, r.side, r.up]; };
      for (let i = 0; i < 20; i++) at(0, 0.1);
      const short = at(0, 0.1)[0], long = at(0, 0.42)[0], left = at(0.2, 0.3)[1], right = at(-0.2, 0.3)[1], up = at(0, -0.2)[2], down = at(0, 0.3)[2];
      for (let i = 0; i < 20; i++) at(0, 0.25);
      const still = at(0, 0.25)[0], shaken = at(0, 0.265)[0], full = (() => { const u = FaceAvatar.createTongueState(); let r; for (let i = 0; i < 40; i++) r = u.feed({ p: 1, x: 0, y: 0.265 }, null, 42); return r.out; })();
      return { short, long, left, right, up, down, tremble: (shaken - still) / (full - still) };
    });
    expect(out.short).toBeLessThan(0.5);
    expect(out.long).toBeGreaterThan(0.95);
    expect(out.left).toBeGreaterThan(0.9);
    expect(out.right).toBeLessThan(-0.9);
    expect(out.up).toBeGreaterThan(0.9);
    expect(out.down).toBeLessThan(0.1);
    expect(out.tremble).toBeLessThan(0.55);
  });

  test('the tracker loads it with the switch, sends what it says, and does without when it cannot load', async ({ page }) => {
    let asked = 0, broken = false;
    await page.route('**/assets/avatar/tongue.bin', (r) => { asked++; return broken ? r.fulfill({ status: 404 }) : r.continue(); });
    const run = () => page.evaluate(async (mk) => {
      const lm = eval(mk)(200, 200, 0).map((p) => ({ ...p, z: 0 }));
      const face = { detectForVideo: () => ({ faceBlendshapes: [{ categories: [{ categoryName: 'jawOpen', score: 0.2 }] }], faceLandmarks: [lm], facialTransformationMatrixes: [{ data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -50, 1] }] }), close() {} };
      const made = { createFromOptions: async () => face };
      VideoEffects.loadVisionRuntime = async () => ({ mod: { FaceLandmarker: made }, FaceLandmarker: made, fileset: {} });
      localStorage.removeItem('avatar-tongue');
      const c = document.createElement('canvas'); c.width = c.height = 400;
      const g = c.getContext('2d'), paint = setInterval(() => { g.fillStyle = '#' + Math.random().toString(16).slice(2, 8); g.fillRect(0, 0, 400, 400); }, 30);
      const t = FaceAvatar.startTracker(c.captureStream(20), () => {});
      await t.ready;
      const until = async (state) => { const end = performance.now() + 8000; while (t.stats().tongue.state !== state && performance.now() < end) await new Promise((r) => setTimeout(r, 20)); return t.stats().tongue.state; };
      const look = async () => { const end = performance.now() + 4000; while (t.stats().tongue.p === undefined && performance.now() < end) await new Promise((r) => setTimeout(r, 20)); return t.stats().tongue; };
      await new Promise((r) => setTimeout(r, 300));
      const before = t.stats().tongue.state;
      localStorage.setItem('avatar-tongue', '1');
      const on = await Promise.race([until('on'), until('failed')]), first = await (on === 'on' ? look() : {});
      localStorage.removeItem('avatar-tongue');
      const after = await until('off');
      t.stop(); clearInterval(paint);
      return { before, on, looked: first.p >= 0 && first.ms > 0, after };
    }, landmarks);
    expect(await run()).toEqual({ before: 'off', on: 'on', looked: true, after: 'off' });
    expect(asked).toBe(1);
    broken = true;
    expect(await run()).toEqual({ before: 'off', on: 'failed', looked: false, after: 'off' });
  });

  test('the side travels beside the frame, and the host drops a malformed one alone', async ({ page }) => {
    await seedRoom(page, { selfId: 'host', isHost: true, connections: [{ id: 'a' }, { id: 'b' }] });
    const out = await page.evaluate((mk) => {
      const make = eval(mk), sent = [];
      connections.get('b').data.send = (m) => sent.push(m.t);
      [-60, 101, 2.5, '7', null].forEach((t, i) => relayAvatarFrameAtHost('a', FaceAvatar.encodeFrame(make(i + 1, {})), undefined, undefined, t));
      sendAvatarFrame('f', { hands: null, tongueSide: 40 }); sendAvatarFrame('f', { hands: null, tongueSide: null });
      const f = FaceAvatar.encodeFrame(make(1, {}));
      return { sent, enc: [-1, 0, 0.004, 0.404, 3].map(FaceAvatar.encodeTongueSide), dec: [-60, 101, 2.5, '7', undefined].map((t) => FaceAvatar.decodeFrame(f, null, t).tongueSide) };
    }, frameJs());
    expect(out.sent).toEqual([-60, undefined, undefined, undefined, undefined, 40, undefined]);
    expect(out.enc).toEqual([-100, null, null, 40, 100]);
    expect(out.dec).toEqual([-0.6, 0, 0, 0, 0]);
  });

  test('so does how far up it points, and what an older build sends hangs', async ({ page }) => {
    await seedRoom(page, { selfId: 'host', isHost: true, connections: [{ id: 'a' }, { id: 'b' }] });
    const out = await page.evaluate((mk) => {
      const make = eval(mk), sent = [], none = undefined;
      connections.get('b').data.send = (m) => sent.push(m.u);
      [100, 1, 0, -5, 101, 2.5, '7', none].forEach((u, i) => relayAvatarFrameAtHost('a', FaceAvatar.encodeFrame(make(i + 1, {})), none, none, none, none, none, none, none, none, u));
      sendAvatarFrame('f', { hands: null, tongueUp: 70 }); sendAvatarFrame('f', { hands: null, tongueUp: null });
      const f = FaceAvatar.encodeFrame(make(1, {}));
      return { sent, enc: [-1, 0, 0.004, 0.5, 3].map(FaceAvatar.encodeTongueUp), dec: [100, 50, 0, -5, 101, 2.5, '7', none].map((u) => FaceAvatar.decodeFrame(f, null, null, u).tongueUp) };
    }, frameJs());
    const no = undefined;
    expect(out.sent).toEqual([100, 1, no, no, no, no, no, no, 70, no]);
    expect(out.enc).toEqual([null, null, null, 50, 100]);
    expect(out.dec).toEqual([1, 0.5, 0, 0, 0, 0, 0, 0]);
  });

  for (const style of ['cartoon', '3d', 'film1', 'anime1']) {
    test(`${style}: the tongue goes up over the upper lip, and down over the lower one`, async ({ page }) => {
      const out = await page.evaluate(async ([mk, style]) => {
        const make = eval(mk);
        const r = FaceAvatar.createRenderer({ seed: 'peer-b', style, width: 320, height: 240 });
        await r.ready3d();
        const g = r.canvas.getContext('2d');
        const shot = (seq, up, out) => { r.push({ ...make(seq, { jawOpen: 0.2, tongueOut: out }), tongueUp: up }); r._settle(); return g.getImageData(120, 80, 80, 160).data; };
        // The rows that change when the tongue comes out: the first and the last.
        const without = shot(1, 0, 0), rows = (d) => {
          const hit = [];
          for (let y = 0; y < 160; y++) {
            let n = 0;
            for (let x = 30; x < 50; x++) { const i = (y * 80 + x) * 4; if (Math.abs(d[i] - without[i]) + Math.abs(d[i + 1] - without[i + 1]) + Math.abs(d[i + 2] - without[i + 2]) > 60) n++; }
            if (n > 5) hit.push(y);
          }
          return [hit[0], hit[hit.length - 1]];
        };
        const upward = shot(2, 1, 1), hanging = shot(3, 0, 1), chin = rows(hanging)[1];
        // How red it is where the end of a hanging tongue is.
        const red = (d) => { let sum = 0; for (let y = chin - 9; y < chin - 2; y++) for (let x = 35; x < 45; x++) { const i = (y * 80 + x) * 4; sum += d[i] - d[i + 1]; } return sum / 70; };
        const res = { up: rows(upward), down: rows(hanging), red: [red(upward), red(hanging)] };
        r.destroy();
        return res;
      }, [frameJs(), style]);
      expect(out.up[0]).toBeLessThan(out.down[0] - 4);
      expect(out.red[1]).toBeGreaterThan(out.red[0] + 20);
    });
  }

  for (const style of ['cartoon', '3d']) {
    test(`${style}: the tongue leans to its side`, async ({ page }) => {
      const out = await page.evaluate(async ([mk, style]) => {
        const make = eval(mk);
        const r = FaceAvatar.createRenderer({ seed: 'peer-b', style, width: 320, height: 240 });
        await r.ready3d();
        const g = r.canvas.getContext('2d');
        const shot = (seq, side, out) => {
          r.push({ ...make(seq, { jawOpen: 0.4, tongueOut: out }), tongueSide: side }); r._settle();
          return g.getImageData(100, 110, 120, 90).data;
        };
        // Where the picture changes when the tongue comes out, on average.
        const without = shot(1, 0, 0), middle = (d) => {
          let x = 0, n = 0;
          for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - without[i]) + Math.abs(d[i + 1] - without[i + 1]) > 60) { x += (i / 4) % 120; n++; }
          return x / n;
        };
        const res = [-1, 0, 1].map((s, i) => middle(shot(i + 2, s, 1)));
        r.destroy();
        return res;
      }, [frameJs(), style]);
      expect(out[0]).toBeLessThan(out[1] - 1);
      expect(out[2]).toBeGreaterThan(out[1] + 1);
    });
  }
});

test('hands and tongue are off by default, with a switch each in both windows', async ({ page }) => {
  for (const url of ['/', '/settings.html']) {
    await page.goto(url);
    const out = await page.evaluate(() => ['hands', 'tongue'].map((k) => {
      const btn = document.getElementById('btn-avatar-' + k), key = 'avatar-' + k;
      const before = [btn.getAttribute('aria-checked'), localStorage.getItem(key)];
      btn.click();
      const on = localStorage.getItem(key);
      btn.click();
      return [...before, on, localStorage.getItem(key)];
    }));
    expect(out).toEqual([['false', null, '1', null], ['false', null, '1', null]]);
  }
});

// A tracker that never sees a face, and a camera that is a canvas.
function stubAvatarCamera() {
  window.__sources = [];
  const canvasStream = () => { const c = document.createElement('canvas'); c.width = 64; c.height = 48; return c.captureStream(10); };
  navigator.mediaDevices.getUserMedia = async (c) => { const s = canvasStream(); s.asked = c.video.facingMode; return s; };
  FaceAvatar.startTracker = (stream, onFrame) => {
    window.__onFrame = onFrame;
    window.__sources.push(stream);
    return { ready: Promise.resolve(true), setSource(s) { window.__sources.push(s); }, stop() {}, stats() { return {}; } };
  };
}

test.describe('virtual background', () => {
  test('names a built-in scene and its light, and nothing the others do not have', async ({ page }) => {
    const out = await page.evaluate(() => {
      const at = (mode, light) => { VideoEffects.writeMode(mode); VideoEffects.writeSceneLight(light || 'auto'); return FaceAvatar.currentBackdrop(); };
      VideoScenes.saveCustomScenes([{ id: 'u-0123abcd', kind: 'panorama', name: 'Mine', options: {} }]);
      const res = { off: at('off'), blur: at('blur'), picture: at('custom'), added: at('preset:u-0123abcd'), scene: at('preset:office'),
        legacy: at('preset:dusk'), evening: at('preset:office', 'evening'), clock: at('preset:office', 'clock'), screen: at('preset:office', 'screen') };
      const p = FaceAvatar.parseBackdrop;
      res.clockReads = !!p(res.clock).light;
      res.light = p('office@evening').light.exposure;
      res.plain = p('office').light;
      res.bad = [undefined, null, 7, '', 'nowhere', 'u-0123abcd', 'office@', 'office@evening!', '../office', 'office'.repeat(9)].map(p);
      at('off');
      return res;
    });
    expect(out).toMatchObject({ off: '', blur: '', picture: '', added: '', scene: 'office', legacy: 'island', evening: 'office@evening', clockReads: true, light: 0.42, plain: null });
    expect(out.clock).toMatch(/^office@\d{1,2}(\.\d+)?$/);
    expect(out.screen).toMatch(/^office@(evening|midday)$/);
    expect(out.bad.every((x) => x === null)).toBe(true);
  });

  for (const style of ['cartoon', '3d']) {
    test(`${style}: the scene is drawn behind the head, and goes away again`, async ({ page }) => {
      const out = await page.evaluate(async ({ mk, style }) => {
        const make = eval(mk);
        const r = FaceAvatar.createRenderer({ seed: 'peer-a', style });
        await r.ready3d();
        r.push(make(1, {}));
        const px = () => { r._settle(); const c = r.canvas.getContext('2d'); return { corner: [...c.getImageData(12, 12, 1, 1).data], face: [...c.getImageData(320, 250, 1, 1).data] }; };
        const plain = px();
        r.setBackdrop('island');
        // This software renderer gets the scene's still picture.
        for (let i = 0; i < 100 && !r.backdropDrawn(); i++) { await new Promise((f) => setTimeout(f, 50)); r._settle(); }
        const drawn = r.backdropDrawn(), scene = px();
        r.setBackdrop(undefined);
        const back = px();
        r.destroy();
        return { is3d: style === '3d', drawn, plain, scene, back };
      }, { mk: frameJs(), style });
      expect(out.drawn).toBe('still');
      const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0);
      expect(diff(out.plain.corner, out.scene.corner)).toBeGreaterThan(60);
      expect(diff(out.plain.face, out.scene.face)).toBeLessThan(12);
      expect(diff(out.plain.corner, out.back.corner)).toBeLessThan(3);
    });
  }

  test('scenes share one WebGL context, released with the last avatar @slow-gl', async ({ page }) => {
    test.setTimeout(90_000);
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk);
      window.__voxalThumbsOnSoftwareGL = true;
      const gls = new Set(), real = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...a) {
        const c = real.call(this, type, ...a);
        if (c && /webgl/.test(type)) gls.add(c);
        return c;
      };
      const heads = ['mountain', 'mountain', 'island@evening'].map((b, i) => {
        const r = FaceAvatar.createRenderer({ seed: 's' + i, style: 'cartoon' });
        r.push(make(1, {}));
        r.setBackdrop(b);
        return r;
      });
      const until = performance.now() + 70000;
      while (!heads.every((r) => r.backdropDrawn() === 'scene') && performance.now() < until) await new Promise((f) => setTimeout(f, 200));
      const drawn = heads.map((r) => r.backdropDrawn());
      const contexts = gls.size;
      heads.forEach((r) => r.destroy());
      HTMLCanvasElement.prototype.getContext = real;
      return { drawn, contexts, lost: [...gls].every((g) => g.isContextLost()) };
    }, frameJs());
    expect(out).toEqual({ drawn: ['scene', 'scene', 'scene'], contexts: 1, lost: true });
  });

  test('travels with the frames, live, and the host relays it', async ({ page }) => {
    await page.goto('/?avatar=1');
    await seedRoom(page, { selfId: 'self', isHost: true, connections: [{ id: 'peer-a' }, { id: 'peer-b' }] });
    await page.evaluate(stubAvatarCamera);
    const out = await page.evaluate(async (mk) => {
      const make = eval(mk);
      const sent = [], toasts = [];
      connections.get('peer-b').data.send = (m) => { if (m.type === 'avatar-frame') sent.push(m); };
      window.showCopyToast = (m) => toasts.push(m);
      await startVideoShare();
      const track = localVideoStream.getVideoTracks()[0];
      const say = (seq) => { const e = FaceAvatar.encodeFrame(make(seq, {})); window.__onFrame(e, FaceAvatar.decodeFrame(e)); _avatarSend.renderer._settle(); return [sent.pop().b, _avatarSend.renderer.backdrop()]; };
      const none = say(1);
      await applyVideoBackground('preset:office');
      const office = say(2);
      const quiet = toasts.length;
      await applyVideoBackground('blur');
      const blur = say(3);
      const sameTrack = localVideoStream.getVideoTracks()[0] === track && track.readyState === 'live';
      const f = FaceAvatar.encodeFrame(make(1, {}));
      relayAvatarFrameAtHost('peer-a', f, undefined, 'mountain@night');
      const relayed = sent.pop();
      const shown = _avatarReceivers.get('peer-a').renderer.backdrop();
      relayAvatarFrameAtHost('peer-a', FaceAvatar.encodeFrame(make(2, {})), undefined, 'x'.repeat(500));
      const long = 'b' in sent.pop();
      stopVideoShare();
      return { none, office, quiet, blur, toasts, sameTrack, relayed: [relayed.peerId, relayed.b], shown, long };
    }, frameJs());
    expect(out).toEqual({ none: [undefined, ''], office: ['office', 'office'], quiet: 0, blur: [undefined, ''],
      toasts: ['Behind an avatar, only the animated backgrounds are shown.'], sameTrack: true,
      relayed: ['peer-a', 'mountain@night'], shown: 'mountain@night', long: false });
  });
});

// The scene behind an avatar turns with the sender's phone, for everybody.
test.describe('the scene turns with the phone', () => {
  test('the turn is relayed with the frame, eased by who draws it, and anything else is refused', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', isHost: true, connections: [{ id: 'peer-a' }, { id: 'peer-b' }] });
    const out = await page.evaluate((mk) => {
      const make = eval(mk), sent = [];
      connections.get('peer-b').data.send = (m) => { if (m.type === 'avatar-frame') sent.push(m); };
      let seq = 0;
      const say = (v) => {
        relayAvatarFrameAtHost('peer-a', FaceAvatar.encodeFrame(make(++seq, {})), undefined, 'office', undefined, undefined, undefined, undefined, v);
        const r = _avatarReceivers.get('peer-a').renderer;
        r._settle(); r._settle();
        return [sent.pop().v, r.turn()];
      };
      const wire = VideoEffects.encodeTilt({ yaw: 0.2, pitch: -0.1, roll: 0.05 });
      return { wire, turned: say(wire), bad: [undefined, -1, 1.5, '7', 2 ** 33, null].map(say), mangled: say((wire ^ 64) >>> 0)[1] };
    }, frameJs());
    expect(out.turned[0]).toBe(out.wire);
    expect(out.turned[1].yaw).toBeCloseTo(0.2, 2);
    expect(out.turned[1].pitch).toBeCloseTo(-0.1, 2);
    expect(out.turned[1].roll).toBeCloseTo(0.05, 2);
    out.bad.forEach((b) => expect(b).toEqual([undefined, null]));
    expect(out.mangled).toBe(null);
  });

  test('the picture follows the turn: a camera turned left moves the room right, one turned up moves it down', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const { createBackdrop, moveBetween } = await import('/avatar/backdrop.js');
      const c = document.createElement('canvas');
      c.width = 640; c.height = 480;
      const g = c.getContext('2d', { willReadFrequently: true }), b = createBackdrop(), spec = { id: 'mountain', light: null, key: 'mountain' };
      const draw = (turn) => {
        g.clearRect(0, 0, 640, 480);
        // This software renderer gets the scene's still picture.
        const how = b.draw(g, 640, 480, spec, turn), d = g.getImageData(0, 0, 640, 480).data, grey = new Float32Array(160 * 120);
        let bare = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] < 255) bare++;
        for (let y = 0; y < 120; y++) for (let x = 0; x < 160; x++) grey[y * 160 + x] = d[(y * 4 * 640 + x * 4) * 4 + 1];
        return { how, bare, grey };
      };
      for (let i = 0; i < 100 && !draw(null).how; i++) await new Promise((f) => setTimeout(f, 50));
      // Where the middle of `to` is found in `from`, in quarter pixels.
      const shift = (from, to) => {
        let best = Infinity, at = null;
        for (let dy = -9; dy <= 9; dy++) for (let dx = -20; dx <= 20; dx++) {
          let s = 0;
          for (let y = 30; y < 90; y += 2) for (let x = 40; x < 120; x += 2) s += Math.abs(from.grey[y * 160 + x] - to.grey[(y + dy) * 160 + x + dx]);
          if (s < best) { best = s; at = [dx, dy]; }
        }
        return at;
      };
      const rest = draw({ yaw: 0, pitch: 0, roll: 0 });
      const views = [{ yaw: 0.1, pitch: 0, roll: 0 }, { yaw: -0.1, pitch: 0, roll: 0 }, { yaw: 0, pitch: 0.1, roll: 0 }, { yaw: 0, pitch: -0.1, roll: 0 }].map(draw);
      const far = draw({ yaw: 0.55, pitch: -0.27, roll: 0.13 });
      b.dispose();
      const m = moveBetween({ yaw: 0.3, pitch: 0.1, roll: 0.02 }, { yaw: 0.3, pitch: 0.1, roll: 0.05 });
      return { how: rest.how, shifts: views.map((v) => shift(rest, v)), bare: [rest, far, ...views].map((v) => v.bare), m };
    });
    expect(out.how).toBe('still');
    const [right, left, down, up] = out.shifts;
    expect(right[0]).toBeGreaterThan(5);
    expect(left[0]).toBeLessThan(-5);
    expect(down[1]).toBeGreaterThan(2);
    expect(up[1]).toBeLessThan(-2);
    expect(out.bare.every((n) => n === 0)).toBe(true);   // never past the picture's edge
    expect(out.m.roll).toBeCloseTo(0.03, 5);
    expect(Math.hypot(out.m.x, out.m.y)).toBeLessThan(1e-6);
  });

  test('between two redraws the scene is where the next one draws it @slow-gl', async ({ page }) => {
    test.setTimeout(90_000);
    const out = await page.evaluate(async () => {
      window.__voxalThumbsOnSoftwareGL = true;
      const { createBackdrop } = await import('/avatar/backdrop.js');
      const c = document.createElement('canvas');
      c.width = 640; c.height = 480;
      const g = c.getContext('2d', { willReadFrequently: true }), b = createBackdrop(), spec = { id: 'mountain', light: null, key: 'mountain' };
      // A clock that only this test moves: a redraw is due when it says so.
      let clock = performance.now();
      performance.now = () => clock;
      const draw = (turn) => b.draw(g, 640, 480, spec, turn);
      const middle = () => g.getImageData(220, 80, 200, 240).data;
      const settle = async (turn) => {
        for (let i = 0; i < 1500; i++) { clock += 300; if (draw(turn) === 'scene' && i > 3) break; await new Promise((f) => setTimeout(f, 30)); }
        return middle();
      };
      const off = (p, q) => { let s = 0; for (let i = 0; i < p.length; i++) s += Math.abs(p[i] - q[i]); return s / p.length; };
      const res = [];
      for (const turn of [{ yaw: 0.04, pitch: 0, roll: 0 }, { yaw: 0, pitch: 0.03, roll: 0 }, { yaw: -0.03, pitch: -0.02, roll: -0.02 }]) {
        const before = await settle({ yaw: 0, pitch: 0, roll: 0 });
        clock += 10; draw(turn);
        const moved = middle(), drawn = await settle(turn);
        res.push([off(before, drawn), off(moved, drawn)]);
      }
      b.dispose();
      return res;
    });
    for (const [still, moved] of out) expect(moved).toBeLessThan(still / 3);
  });

  test('a computer turns it by hand, and only a scene that is shown', async ({ page }) => {
    await page.goto('/?avatar=1');
    await seedRoom(page, { selfId: 'self', isHost: true, connections: [] });
    await page.evaluate(stubAvatarCamera);
    const out = await page.evaluate(async () => {
      VideoEffects.writeMode('preset:office');
      await startVideoShare();
      const res = [backgroundOrbitWanted(), backgroundTiltWanted()];
      onBackgroundOrbit({ yaw: 0.1, pitch: 0, roll: 0 });
      res.push(FaceAvatar.parseTurn(FaceAvatar.currentTurn()).yaw);
      await applyVideoBackground('blur');
      res.push(backgroundOrbitWanted(), FaceAvatar.currentTurn(), VideoEffects.getTilt());
      stopVideoShare();
      return res;
    });
    expect(out[2]).toBeCloseTo(0.1, 2);
    out.splice(2, 1);
    expect(out).toEqual([true, false, false, undefined, null]);
  });

  test.describe('on a phone', () => {
    test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });

    test('the sensor runs with an avatar in front of a scene, goes out with each frame, and stops with it', async ({ page }) => {
      await page.goto('/?avatar=1');
      await seedRoom(page, { selfId: 'self', isHost: true, connections: [{ id: 'peer-a' }] });
      await page.evaluate(stubAvatarCamera);
      const out = await page.evaluate(async (mk) => {
        const make = eval(mk), sent = [], facing = [];
        connections.get('peer-a').data.send = (m) => { if (m.type === 'avatar-frame') sent.push(m); };
        const setFacing = DeviceTilt.setFacing;
        DeviceTilt.setFacing = (f) => { facing.push(f); setFacing(f); };
        let seq = 0;
        const say = () => {
          const e = FaceAvatar.encodeFrame(make(++seq, {}));
          window.__onFrame(e, FaceAvatar.decodeFrame(e));
          _avatarSend.renderer._settle();
          return { v: FaceAvatar.parseTurn(sent.pop().v), mine: _avatarSend.renderer.turn() };
        };
        // Time passes only between two turns: on a slow computer a picture takes longer
        // than the sensor may be quiet (QUIET_MS), and straight ahead starts again.
        let clock = performance.now();
        performance.now = () => clock;
        const turnPhone = async (alpha) => {
          window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { alpha, beta: 90, gamma: 0 }));
          await new Promise((f) => setTimeout(f, 200));
          clock += 200;
        };
        const res = {};
        await startVideoShare();
        await turnPhone(0);
        res.noScene = [DeviceTilt.ready(), say().v];
        await applyVideoBackground('preset:office');
        await turnPhone(0);
        await turnPhone(8); await turnPhone(8);
        res.ready = DeviceTilt.ready();
        res.turned = say();
        await flipCamera();
        res.facing = facing.pop();
        VideoEffects.setBackgroundTilt(false);
        res.off = [DeviceTilt.ready(), say().v];
        VideoEffects.setBackgroundTilt(true);
        await turnPhone(0);
        res.on = DeviceTilt.ready();
        stopVideoShare();
        res.stopped = [DeviceTilt.ready(), VideoEffects.getTilt()];
        await startVideoShare();           // the scene is chosen already
        await turnPhone(0);
        res.again = DeviceTilt.ready();
        stopVideoShare();
        return res;
      }, frameJs());
      expect(out.noScene).toEqual([false, null]);
      expect(out.ready).toBe(true);
      // Eight degrees to the left, less what the baseline has followed.
      expect(out.turned.v.yaw).toBeGreaterThan(0.11);
      expect(out.turned.v.yaw).toBeLessThan(0.142);
      expect(out.turned.mine.yaw).toBeCloseTo(out.turned.v.yaw, 6);   // your own tile shows what the others see
      expect(out.facing).toBe('environment');
      expect(out.off).toEqual([false, null]);
      expect(out.on).toBe(true);
      expect(out.stopped).toEqual([false, null]);
      expect(out.again).toBe(true);
    });
  });
});

test.describe('front and back camera', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });

  test('an avatar follows a flip: same track, new camera, old one released', async ({ page }) => {
    await page.goto('/?avatar=1');
    await seedRoom(page, { selfId: 'self', isHost: true, connections: [] });
    await page.evaluate(stubAvatarCamera);
    const out = await page.evaluate(async () => {
      await startVideoShare();
      const track = localVideoStream.getVideoTracks()[0];
      await flipCamera();
      const [first, second] = window.__sources;
      const res = { asked: [first.asked, second.asked], firstEnded: first.getTracks()[0].readyState, sameTrack: localVideoStream.getVideoTracks()[0] === track,
        raw: localVideoStream._effectsOriginal === second, select: document.getElementById('select-camera-device').value };
      stopVideoShare();
      return Object.assign(res, { secondEnded: second.getTracks()[0].readyState });
    });
    expect(out).toEqual({ asked: ['user', 'environment'], firstEnded: 'ended', sameTrack: true, raw: true, select: 'environment', secondEnded: 'ended' });
  });
});

// "Only replace my head" (avatar-head-only): the camera's picture is sent, with
// the avatar's head drawn over the real one. The tracker is a stand-in that hands
// over what a real one would: a picture, and what was seen in it.
test.describe('head over the picture', () => {
  // A red "face" on green: any red that comes out is the user's.
  async function setup(page) {
    await page.evaluate(() => {
      const cam = window._cam = document.createElement('canvas');
      cam.width = 320; cam.height = 240;
      const g = cam.getContext('2d');
      g.fillStyle = '#0a0'; g.fillRect(0, 0, 320, 240);
      g.fillStyle = '#f00'; g.beginPath(); g.ellipse(160, 118, 26, 32, 0, 0, Math.PI * 2); g.fill();
      // Finer than the blur of a lost face can show.
      for (let x = 0; x < 320; x += 4) { g.fillStyle = '#00f'; g.fillRect(x, 0, 2, 20); }
      window._picture = { videoWidth: 320, videoHeight: 240 };
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (src, ...rest) { return draw.call(this, src === _picture ? cam : src, ...rest); };
      window._trackers = [];
      FaceAvatar.startTracker = (stream, onFrame, opts = {}) => {
        const t = { opts, onFrame, stopped: false, sources: [stream], ready: Promise.resolve(true), setSource(s) { t.sources.push(s); }, stop() { t.stopped = true; }, stats() { return {}; } };
        t.look = (present, hands = [], others = [null]) => {
          opts.grab(_picture);
          opts.onLook({ present, shapes: new Float32Array(FaceAvatar.BLENDSHAPES.length), q: [0, 0, 0, 1], t: [0, 0, -60], tongueSide: 0, hands, others });
        };
        _trackers.push(t);
        return t;
      };
      window._px = (c, x, y) => Array.from(c.getContext('2d').getImageData(x, y, 1, 1).data);
      window._reds = (c) => {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 40 && d[i + 2] < 40) n++;
        return n;
      };
    });
  }

  test('pixelated face: always video, the head in blocks and the rest untouched', async ({ page }) => {
    await setup(page);
    const out = await page.evaluate(async () => {
      FaceAvatar.choose('pixel');
      const camera = [FaceAvatar.readCamera(), localStorage.getItem('avatar-head-only')];
      const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' });
      await swap.renderer.ready3d();
      _trackers[0].look(true);
      const c = swap.renderer.canvas;
      const r = { camera, reds: _reds(c), middle: _px(c, 160, 125), corner: _px(c, 20, 200), camCorner: _px(_cam, 20, 200) };
      swap.stop();
      FaceAvatar.choose('blue');
      r.after = FaceAvatar.readCamera();
      return r;
    });
    expect(out.camera).toEqual(['head', null]);
    expect(out.after).toBe('full');
    expect(out.corner).toEqual(out.camCorner);
    // A block's average: the face's red is still there, mixed with nothing else at its middle.
    expect(out.middle[0]).toBeGreaterThan(150);
    expect(out.reds).toBeGreaterThan(0);
  });

  test('pixelated face: the area follows the size slider, shown only for it', async ({ page }) => {
    await setup(page);
    const out = await page.evaluate(async () => {
      const row = () => document.querySelector('#settings-avatar-pixel').parentElement.classList.contains('hidden');
      FaceAvatar.choose('blue');
      const before = row();
      FaceAvatar.choose('pixel');
      const shown = !row();
      const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' });
      await swap.renderer.ready3d();
      // Stripes everywhere: whatever a block covers changes.
      const g = _cam.getContext('2d');
      for (let x = 0; x < 320; x += 4) { g.fillStyle = '#000'; g.fillRect(x, 0, 2, 240); }
      const slider = document.querySelector('#btn-settings-avatar-pixel');
      const changed = (size) => {
        slider.value = size;
        slider.dispatchEvent(new Event('input'));
        _trackers[0].look(true);
        const a = swap.renderer.canvas.getContext('2d').getImageData(0, 0, 320, 240).data;
        const b = _cam.getContext('2d').getImageData(0, 0, 320, 240).data;
        let n = 0;
        for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) > 20) n++;
        return n;
      };
      const r = { before, shown, small: changed(50), normal: changed(100), large: changed(120), stored: localStorage.getItem('avatar-pixel-size') };
      swap.stop();
      return r;
    });
    expect(out).toMatchObject({ before: true, shown: true, stored: '120' });
    expect(out.small).toBeLessThan(out.normal);
    expect(out.large).toBeGreaterThan(out.normal);
  });

  // Four landmarks round the red face, two triangles: (134, 86) to (186, 150).
  // back: listed the other way round, as a triangle seen from behind is.
  const meshed = `(present, hands = [], dx = 0, back = false, others = []) => {
    const lm = [[134, 86], [186, 86], [186, 150], [134, 150]].map(([x, y]) => ({ x: (x + dx) / 320, y: y / 240, z: 0 }));
    const tri = (a, b, c) => [{ start: a, end: b }, { start: b, end: c }, { start: c, end: a }];
    const joins = { FACE_LANDMARKS_TESSELATION: back ? [...tri(0, 1, 3), ...tri(1, 2, 3)] : [...tri(0, 3, 1), ...tri(1, 3, 2)], FACE_LANDMARKS_CONTOURS: [{ start: 0, end: 1 }] };
    const face = { present, shapes: new Float32Array(FaceAvatar.BLENDSHAPES.length), q: [0, 0, 0, 1], t: [0, 0, -60], landmarks: present ? lm : null, joins };
    _trackers[0].opts.grab(_picture);
    _trackers[0].opts.onLook({ ...face, tongueSide: 0, hands, others });
  }`;

  // How green it gets within a pixel of (x, y): white over red or magenta, wherever a thin line falls.
  const greenest = '(c, x, y) => Math.max(...[-1, 0, 1].flatMap((i) => [-1, 0, 1].map((j) => _px(c, x + i, y + j)[1])))';

  test('face mesh: always video, a net on the face it was read from, which still shows', async ({ page }) => {
    await setup(page);
    const out = await page.evaluate(async ([mk, gr]) => {
      const look = eval(mk), green = eval(gr), hint = () => [...document.querySelectorAll('.avatar-mesh-hint')].map((p) => p.classList.contains('hidden'));
      FaceAvatar.choose('blue');
      const r = { hintBefore: hint() };
      FaceAvatar.choose('mesh');
      syncAvatarHints();
      Object.assign(r, { camera: FaceAvatar.readCamera(), stored: localStorage.getItem('avatar-head-only'), hint: hint(), others: ['full', 'me', 'head'].map((k) => document.getElementById('avatar-hint-' + k).classList.contains('hidden')),
        toggle: document.getElementById('avatar-head-toggle').parentElement.classList.contains('hidden'), name: document.querySelector('#avatar-picker [data-avatar="mesh"]').title });
      const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' }), c = swap.renderer.canvas;
      await swap.renderer.ready3d();
      const same = () => { const a = c.getContext('2d').getImageData(0, 0, 320, 240).data, b = _cam.getContext('2d').getImageData(0, 0, 320, 240).data; return a.every((v, i) => v === b[i]); };
      look(true);
      Object.assign(r, { reds: _reds(c), before: _reds(_cam), diagonal: green(c, 160, 118), beside: _px(c, 150, 105), corner: _px(c, 20, 200), camCorner: _px(_cam, 20, 200) });
      look(true, [], 0, true);
      r.back = same();                                 // its back is not drawn
      look(false);
      r.lost = same();                                 // nothing to hide: not blurred, not frozen
      FaceAvatar.setStyle('pixel');                    // live: covered from the next picture on
      look(true);
      r.pixel = _px(c, 150, 105);
      FaceAvatar.setStyle('blue');
      await swap.renderer.ready3d();
      look(true);
      r.avatar = _reds(c);
      swap.stop();
      FaceAvatar.choose('off');
      r.hintAfter = hint();
      return r;
    }, [meshed, greenest]);
    expect(out).toMatchObject({ hintBefore: [true, true], camera: 'head', stored: null, hint: [false, false], others: [true, true, true], toggle: true, name: 'Face mesh (your face shows)', back: true, lost: true, avatar: 0, hintAfter: [true, true] });
    expect(out.reds).toBeGreaterThan(out.before * 0.6);
    expect(out.reds).toBeLessThan(out.before);
    expect(out.beside).toEqual([255, 0, 0, 255]);
    expect(out.diagonal).toBeGreaterThan(70);          // white over red
    expect(out.corner).toEqual(out.camCorner);
  });

  test('face mesh: the guest has one too, a hand passes in front, and small shakes are calmed', async ({ page }) => {
    await withHand(page);
    const out = await page.evaluate(async ([mk, gr]) => {
      const look = eval(mk), green = eval(gr);
      FaceAvatar.setStyle('mesh');
      const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' }), c = swap.renderer.canvas;
      await swap.renderer.ready3d();
      const r = {};
      look(true); r.over = green(c, 160, 118); r.noHand = green(c, 152, 128);
      look(true, [_hand()]); r.hand = green(c, 152, 128);
      const at = (x) => ({ x: x / 320, y: 0.5, z: 0 }), tri = [{ start: 0, end: 2 }, { start: 2, end: 1 }, { start: 1, end: 0 }];
      const guest = { present: true, shapes: new Float32Array(FaceAvatar.BLENDSHAPES.length), q: [0, 0, 0, 1], t: [30, 0, -60], landmarks: [at(240), at(290), { x: 265 / 320, y: 0.7, z: 0 }], joins: { FACE_LANDMARKS_TESSELATION: tri, FACE_LANDMARKS_CONTOURS: [] } };
      look(true, [], 0, false, [guest]);
      await swap.renderer.guests()[0].ready3d;
      await new Promise((ok) => setTimeout(ok, 100));
      look(true, [], 0, false, [guest]);
      r.guest = [swap.renderer.guests()[0].style, _px(c, 265, 119)[0] + _px(c, 265, 120)[0] > 60];
      swap.stop();
      // Where the left side of the net is drawn, after a shake and after a real move.
      const { createFaceMesh } = await import('/avatar/face-mesh.js');
      const mesh = createFaceMesh(), xs = [];
      const g = { save() {}, restore() {}, beginPath() {}, stroke() {}, fill() {}, lineTo() {}, arc(x) { xs.push(x); }, moveTo() {} };
      const left = (dx, now) => { xs.length = 0; mesh.draw(g, [at(240 + dx), at(290 + dx), { x: (265 + dx) / 320, y: 0.7, z: 0 }], guest.joins, 320, 240, now); return Math.min(...xs) - 240; };
      r.moves = [left(0, 0), left(0.5, 30), left(20, 60), left(20.5, 2000)];
      return r;
    }, [meshed, greenest]);
    expect(out).toMatchObject({ guest: ['mesh', true] });
    expect(out.over).toBeGreaterThan(70);
    expect(out.noHand).toBeGreaterThan(70);
    expect(out.hand).toBeLessThan(20);                 // on the palm
    expect(out.moves[0]).toBeCloseTo(0, 5);
    expect(out.moves[1]).toBeLessThan(0.3);
    expect(out.moves[2]).toBeCloseTo(20, 5);
    expect(out.moves[3]).toBeCloseTo(20.5, 5);         // long unseen: it starts anew
  });

  for (const style of ['me', 'blue', 'wire']) {
    test(`${style}: the head is replaced and the rest of the picture is untouched`, async ({ page }) => {
      await setup(page);
      const out = await page.evaluate(async (style) => {
        FaceAvatar.setStyle(style);
        const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' });
        const is3d = await swap.renderer.ready3d();
        _trackers[0].look(true);
        const c = swap.renderer.canvas;
        const r = { is3d, size: [c.width, c.height], reds: _reds(c), before: _reds(_cam), middle: _px(c, 160, 125), corner: _px(c, 20, 200), camCorner: _px(_cam, 20, 200), hands: _trackers[0].opts.hands };
        swap.stop();
        r.ended = swap.stream.getVideoTracks()[0].readyState;
        return r;
      }, style);
      expect(out.is3d).toBe(style !== 'me');   // not measured: the cartoon stands in
      expect(out.size).toEqual([320, 240]);
      expect(out.before).toBeGreaterThan(2000);
      expect(out.reds).toBe(0);
      expect(out.corner).toEqual(out.camCorner);
      expect(out.middle).not.toEqual([0, 170, 0, 255]);   // the avatar, not just a wiped wall
      expect(out).toMatchObject({ hands: true, ended: 'ended' });
    });
  }

  test('"Looks like me": your measured looks reach the head over the picture', async ({ page }) => {
    await page.evaluate(lookalikeHelpers);
    await setup(page);
    const out = await page.evaluate(async () => {
      FaceAvatar.setStyle('me');
      const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' });
      const before = await swap.renderer.ready3d();      // not measured yet: the cartoon
      _trackers[0].look(true);
      const cartoon = _reds(swap.renderer.canvas);
      _trackers[0].onFrame('', null, { traits: lookalike.text({ glasses: [1], long: [1.6, 1.6], beard: [1, 1, 1, 1] }) });
      const after = await swap.renderer.ready3d();
      _trackers[0].look(true);
      const c = swap.renderer.canvas;
      const r = { before, cartoon, after, reds: _reds(c), corner: _px(c, 20, 200), camCorner: _px(_cam, 20, 200), url: c.toDataURL() };
      swap.stop();
      return r;
    });
    expect(out).toMatchObject({ before: false, cartoon: 0, after: true, reds: 0 });
    expect(out.corner).toEqual(out.camCorner);
  });

  // An open hand, fingers up, over the red face: magenta in the picture.
  async function withHand(page) {
    await setup(page);
    await page.evaluate(() => {
      // Landmarks in cm from the wrist, 45 cm from the camera (240 px high, 63°).
      const cm = [[0, 0], [2.5, 2], [4, 4], [5, 6], [5.5, 8]];
      [[2.6, 9], [0.9, 9.3], [-0.8, 9], [-2.4, 8.2]].forEach(([x, y]) => { for (let i = 0; i < 4; i++) cm.push([x * (1 + i * 0.12), y + i * 2.4]); });
      const k = 120 / Math.tan(31.5 * Math.PI / 180) / 45, at = cm.map(([x, y]) => [160 + x * k, 165 - y * k]);
      window._hand = (far = 45) => ({ right: true, p: [0, 0, -far], pts: new Float32Array(63), lm: at.map(([x, y]) => ({ x: x / 320, y: y / 240 })) });
      window._tip = at[12].map(Math.round);
      window._palm = [160, 145];
      const g = _cam.getContext('2d');
      g.strokeStyle = g.fillStyle = '#f0f'; g.lineCap = g.lineJoin = 'round'; g.lineWidth = 2.4 * k;
      [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [0, 9, 10, 11, 12], [0, 13, 14, 15, 16], [0, 17, 18, 19, 20]].forEach((f) => { g.beginPath(); f.forEach((i, n) => g[n ? 'lineTo' : 'moveTo'](...at[i])); g.stroke(); });
      g.lineWidth = 5 * k; g.beginPath(); [0, 5, 9, 13, 17].forEach((i, n) => g[n ? 'lineTo' : 'moveTo'](...at[i])); g.closePath(); g.fill(); g.stroke();
      g.beginPath(); g.moveTo(...at[0]); g.lineTo(160, 240); g.stroke();
      window._pink = (c, [x, y]) => { const p = _px(c, x, y); return p[0] > 230 && p[1] < 30 && p[2] > 230; };
    });
  }

  for (const style of ['cartoon', 'blue']) {
    test(`${style}: your real hand is in front of the avatar, and none of your face with it`, async ({ page }) => {
      await withHand(page);
      const out = await page.evaluate(async (style) => {
        FaceAvatar.setStyle(style);
        const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' }), c = swap.renderer.canvas, t = _trackers[0];
        await swap.renderer.ready3d();
        const see = (...a) => { t.look(...a); return { tip: _pink(c, _tip), palm: _pink(c, _palm), reds: _reds(c) }; };
        const r = { camera: [_pink(_cam, _tip), _pink(_cam, _palm)], front: see(true, [_hand()]), behind: see(true, [_hand(90)]), gone: see(true) };
        swap.stop();
        return r;
      }, style);
      expect(out.camera).toEqual([true, true]);
      expect(out.front).toEqual({ tip: true, palm: true, reds: 0 });
      expect(out.behind).toEqual({ tip: false, palm: false, reds: 0 });
      expect(out.gone).toEqual({ tip: false, palm: false, reds: 0 });
    });
  }

  test('a hand that hides the face does not blur the picture, for two seconds', async ({ page }) => {
    await withHand(page);
    const out = await page.evaluate(async () => {
      const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' }), c = swap.renderer.canvas, t = _trackers[0];
      const see = (...a) => { t.look(...a); const p = _px(c, 41, 8), q = _px(c, 43, 8); return { sharp: Math.abs(p[2] - q[2]) > 200, hand: _pink(c, _palm), reds: _reds(c) }; };
      const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
      const r = { never: see(false, [_hand()]) };      // no face found yet: a hand proves nothing
      see(true);
      await wait(600);                                 // longer than a lost face is held
      r.hidden = see(false, [_hand()]);
      await wait(1600);
      r.late = see(false, [_hand()]);
      swap.stop();
      return r;
    });
    expect(out.never).toMatchObject({ sharp: false });
    expect(out.hidden).toEqual({ sharp: true, hand: true, reds: 0 });
    expect(out.late).toMatchObject({ sharp: false });
  });

  test('hands are looked for in the very picture that is drawn on, whatever "Show my hands" says', async ({ page }) => {
    const out = await page.evaluate(async () => {
      localStorage.removeItem('avatar-hands');
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      const paint = setInterval(() => cam.getContext('2d').fillRect(0, 0, 64, 48), 20);
      const made = (o) => ({ createFromOptions: () => Promise.resolve(Object.assign({ close() {} }, o)) });
      const lm = Array.from({ length: 21 }, (_, i) => ({ x: 0.3 + i * 0.01, y: 0.5 - i * 0.01, z: 0 }));
      let looks = 0;
      const seen = [];
      VideoEffects.loadVisionRuntime = () => Promise.resolve({
        FaceLandmarker: made({ detectForVideo: () => ({}) }),
        // Seen every other time: a miss must not leave the last hand behind.
        HandLandmarker: made({ detectForVideo: (picture) => { seen.push(picture === copy); return looks++ % 2 ? {} : { landmarks: [lm], worldLandmarks: [lm], handedness: [[{ categoryName: 'Right', score: 1 }]] }; } })
      });
      const copy = document.createElement('canvas'), got = [];
      const run = (opts) => {
        const t = FaceAvatar.startTracker(cam.captureStream(30), () => {}, opts);
        return new Promise((ok) => setTimeout(() => { t.stop(); ok(); }, 1200));
      };
      await run({ hands: true, grab: () => copy, onLook: (s) => got.push([looks, s.hands.length]) });
      const asked = seen.length;
      await run({});                                   // the full avatar still follows the setting
      clearInterval(paint);
      return { same: seen.every(Boolean), asked, after: seen.length, wrong: got.filter(([n, h]) => h !== n % 2).length, with: got.filter(([, h]) => h).length };
    });
    expect(out.asked).toBeGreaterThan(2);
    expect(out.after).toBe(out.asked);
    expect(out).toMatchObject({ same: true, wrong: 0 });
    expect(out.with).toBeGreaterThan(0);
  });

  test('the camera never shows before a face is found, nor once it is lost', async ({ page }) => {
    await setup(page);
    const out = await page.evaluate(async () => {
      const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' });
      const c = swap.renderer.canvas;
      const fresh = () => c.toDataURL();
      const stripes = () => { const a = _px(c, 41, 8), b = _px(c, 43, 8); return Math.abs(a[2] - b[2]); };
      const r = { waiting: _px(c, 20, 200)[1] };
      _trackers[0].look(false);              // nobody found yet: blurred at once
      r.blurred = stripes();
      _trackers[0].look(true);
      r.found = stripes();
      const held = fresh();
      _trackers[0].look(false);              // just lost: the last picture stays
      r.held = fresh() === held;
      await new Promise((ok) => setTimeout(ok, 450));
      _trackers[0].look(false);
      r.lost = stripes();
      swap.stop();
      return r;
    });
    expect(out.waiting).toBeLessThan(120);
    expect(out.found).toBeGreaterThan(200);
    expect(out.held).toBe(true);
    expect(out.blurred).toBeLessThan(30);
    expect(out.lost).toBeLessThan(30);
  });

  // --- Two people in the picture ---

  test('who is who: people keep their avatar, whatever order the model finds them in', async ({ page }) => {
    const out = await page.evaluate(() => {
      const A = [-14, 0, -60], B = [16, 2, -70], never = -Infinity;
      const who = (slots, found, now = 1000) => FaceAvatar.assignFaces(slots.map(([t, at]) => ({ t, at })), found.map((t) => ({ t })), now);
      return {
        firstIsNearest: who([[A, never], [A, never]], [B, A]),
        kept: who([[A, 970], [B, 970]], [B, A]),
        guestAlone: who([[A, 970], [B, 970]], [B]),
        bothLost: who([[A, 970], [B, 970]], []),
        back: who([[A, 1000], [B, 3970]], [[16, 2, -69], [-20, 0, -62]], 4000),
        // Just lost, and somebody turns up too far away to be you.
        newcomer: who([[A, 900], [B, never]], [[45, 0, -60]]),
        // Lost for longer: you moved.
        moved: who([[A, 1000], [B, never]], [[45, 0, -60]], 3000),
        // Gone: the next one to come is taken for you, the guest stays the guest.
        away: who([[A, 1000], [B, 19970]], [B, [40, 0, -50]], 20000),
        same: who([[A, 970], [B, never]], [A, [-13, 1, -62]]),
        third: who([[A, 970], [B, 970]], [B, [50, 0, -90], A])
      };
    });
    expect(out).toEqual({ firstIsNearest: [1, 0], kept: [1, 0], guestAlone: [-1, 0], bothLost: [-1, -1], back: [1, 0], newcomer: [-1, 0], moved: [0, -1], away: [1, 0], same: [0, -1], third: [2, 0] });
  });

  test("a guest's avatar is of your kind while there are any, never yours, and no two are the same", async ({ page }) => {
    const { out, known } = await page.evaluate(() => {
      const known = FaceAvatar.AVATARS.map((a) => a.id);
      const ids = FaceAvatar.LIKE_STYLES.map((s) => (s === 'natural' ? 'me' : 'me-' + s)).concat('cartoon', known);
      return { known, out: ids.map((id) => [id, [1, 2, 3, 4].map((n) => FaceAvatar.guestAvatar(id, n))]) };
    });
    for (const [id, guests] of out) {
      if (id === 'pixel' || id === 'mesh') { expect(guests).toEqual([id, id, id, id]); continue; }
      for (const g of guests) expect(known, id).toContain(g);
      expect(new Set([id, ...guests]).size, id).toBe(5);
    }
    expect(Object.fromEntries(out)).toMatchObject({
      film1: ['film2', 'film3', 'film4', 'face1'], me: ['face1', 'face2', 'face3', 'face4'], face1: ['face2', 'face3', 'face4', 'film1'],
      manga1: ['manga2', 'comic1', 'comic2', 'comic3'], 'me-film': ['film1', 'film2', 'film3', 'film4'], '3d': ['face1', 'face2', 'face3', 'face4'],
      'me-yellow': ['comic1', 'comic2', 'comic3', 'manga1'], blue: ['wire', 'face1', 'face2', 'face3']
    });
  });

  test('the tracker looks for several people only to replace heads (5 on a computer, 3 on a phone), and tells each apart', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      const paint = setInterval(() => cam.getContext('2d').fillRect(0, 0, 64, 48), 20);
      const asked = [];
      let faces = () => ({});
      VideoEffects.loadVisionRuntime = () => Promise.resolve({
        FaceLandmarker: { createFromOptions: (f, o) => { asked.push(o.numFaces); return Promise.resolve({ close() {}, detectForVideo: () => faces() }); } },
        HandLandmarker: { createFromOptions: () => Promise.reject(new Error('none')) }
      });
      const at = (t) => ({ data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...t, 1] });
      const jaw = (v) => ({ categories: [{ categoryName: 'jawOpen', score: v }] });
      const J = FaceAvatar.BLENDSHAPES.indexOf('jawOpen'), A = [-14, 0, -60], B = [16, 0, -70];
      const both = (...l) => ({ faceBlendshapes: l.map((p) => jaw(p[1])), facialTransformationMatrixes: l.map((p) => p[0] && at(p[0])), faceLandmarks: l.map(() => []) });
      const run = async (opts, next) => {
        const looks = [], frames = [];
        let n = 0;
        faces = () => next(n++);
        const t = FaceAvatar.startTracker(cam.captureStream(30), (e, f) => frames.push(f), { ...opts, onLook: (s) => looks.push([s.present, Math.round(s.t[0]), s.shapes[J], s.others.map((o) => o && [Math.round(o.t[0]), o.shapes[J]])]) });
        await new Promise((ok) => setTimeout(ok, 900));
        t.stop();
        return { looks, frames };
      };
      // The order changes at every look; the values are exact in 8 bits.
      const r = { two: await run({ faces: 2 }, (n) => (n % 2 ? both([B, 0.25], [A, 1]) : both([A, 1], [B, 0.25]))) };
      r.unplaced = await run({ faces: 2 }, (n) => (n < 3 ? both([A, 1], [B, 0.25]) : both([A, 1], [null, 0.25])));
      r.one = await run({}, () => both([A, 1]));
      const swap = FaceAvatar.startHeadSwap(cam.captureStream(5), { seed: 'me' });
      await swap.ready;
      swap.stop();
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' });
      const phone = FaceAvatar.startHeadSwap(cam.captureStream(5), { seed: 'me' });
      await phone.ready;
      phone.stop();
      clearInterval(paint);
      return { asked, two: r.two.looks, frames: r.two.frames.map((f) => [f.present, Math.round(f.t[0]), f.shapes[J]]), unplaced: r.unplaced.looks.at(-1), one: r.one.looks[0] };
    });
    expect(out.asked).toEqual([2, 2, 1, 5, 3]);
    expect(out.two.length).toBeGreaterThan(3);
    for (const l of out.two) expect(l).toEqual([true, -14, 1, [[16, 0.25]]]);
    for (const f of out.frames) expect(f).toEqual([true, -14, 1]);     // the wire's face is yours
    expect(out.unplaced[0]).toBe(false);                                // a face nobody can place: not a picture to show
    expect(out.unplaced[3]).toEqual([null]);
    expect(out.one).toEqual([true, -14, 1, []]);
  });

  // A second red face, 30 cm to the side and as far away as the first.
  async function withGuest(page) {
    await setup(page);
    await page.evaluate(() => {
      const g = _cam.getContext('2d');
      g.fillStyle = '#f00'; g.beginPath(); g.ellipse(258, 118, 26, 32, 0, 0, Math.PI * 2); g.fill();
      window._guest = (z = -60) => [{ present: true, shapes: new Float32Array(FaceAvatar.BLENDSHAPES.length), q: [0, 0, 0, 1], t: [30, 0, z] }];
      const now = performance.now.bind(performance);
      window._skew = 0;
      performance.now = () => now() + _skew;
      window._start = async (style) => {
        FaceAvatar.setStyle(style);
        const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' });
        await swap.renderer.ready3d();
        return swap;
      };
    });
  }

  for (const style of ['blue', 'cartoon', 'film1']) {
    test(`${style}: two people, two avatars, and neither face in the picture`, async ({ page }) => {
      await withGuest(page);
      const out = await page.evaluate(async (style) => {
        const swap = await _start(style), t = _trackers[0], c = swap.renderer.canvas;
        t.look(true, [], _guest());
        const first = _reds(c);                          // the guest's 3D head is not even loaded yet
        await swap.renderer.guests()[0].ready3d;
        t.look(true, [], _guest());
        const r = { before: _reds(_cam), first, reds: _reds(c), guest: swap.renderer.guests()[0].style, you: _px(c, 160, 125), them: _px(c, 258, 125), corner: _px(c, 20, 200), camCorner: _px(_cam, 20, 200) };
        FaceAvatar.setStyle('pixel');                    // live, for both
        t.look(true, [], _guest());
        r.pixel = swap.renderer.guests()[0].style;
        swap.stop();
        return r;
      }, style);
      expect(out.before).toBeGreaterThan(4000);
      expect(out).toMatchObject({ first: 0, reds: 0, pixel: 'pixel' });
      expect(out.guest).not.toBe(style);
      expect(out.you).not.toEqual([0, 170, 0, 255]);
      expect(out.them).not.toEqual([0, 170, 0, 255]);
      expect(out.corner).toEqual(out.camCorner);
    });
  }

  for (const style of ['film1', 'me-yellow', 'pixel']) {
    test(`${style}: five people, five heads, and no face in the picture`, async ({ page }) => {
      await setup(page);
      const out = await page.evaluate(async (style) => {
        // Four more, in two rows beside the first: far enough apart to tell them from each other.
        const at = [[-34, 18], [34, 18], [-34, -18], [34, -18]], f = 120 / Math.tan(31.5 * Math.PI / 180), g = _cam.getContext('2d');
        g.fillStyle = '#f00';
        const middle = at.map(([x, y]) => [Math.round(160 + f * x / 60), Math.round(120 - f * y / 60)]);
        for (const [x, y] of middle) { g.beginPath(); g.ellipse(x, y, 22, 28, 0, 0, Math.PI * 2); g.fill(); }
        const others = at.map(([x, y]) => ({ present: true, shapes: new Float32Array(FaceAvatar.BLENDSHAPES.length), q: [0, 0, 0, 1], t: [x, y, -60] }));
        FaceAvatar.setStyle(style);
        const swap = FaceAvatar.startHeadSwap(_cam.captureStream(5), { seed: 'me' }), t = _trackers[0], c = swap.renderer.canvas;
        await swap.renderer.ready3d();
        t.look(true, [], others);
        const first = _reds(c);
        for (const q of swap.renderer.guests()) await q.ready3d;
        t.look(true, [], others);
        const r = { before: _reds(_cam), first, reds: _reds(c), faces: t.opts.faces, guests: swap.renderer.guests().map((q) => q.style), states: swap.renderer.guests().map((q) => q.state), bare: middle.filter(([x, y]) => _px(c, x, y).join() === '0,170,0,255').length };
        swap.stop();
        return r;
      }, style);
      expect(out.before).toBeGreaterThan(8000);
      expect(out).toMatchObject({ faces: 5, states: ['seen', 'seen', 'seen', 'seen'], bare: 0 });
      if (style !== 'pixel') expect(out).toMatchObject({ first: 0, reds: 0 });   // blocks keep a face's average colour
      if (style !== 'pixel') expect(new Set([style, ...out.guests]).size).toBe(5);
    });
  }

  test('one of the two is lost: covered where they were, then in blocks, and shown as gone at last', async ({ page }) => {
    await withGuest(page);
    const out = await page.evaluate(async () => {
      const swap = await _start('blue'), t = _trackers[0], c = swap.renderer.canvas, r = {};
      const stripes = () => { const a = _px(c, 41, 8), b = _px(c, 43, 8); return Math.abs(a[2] - b[2]) > 200; };
      const say = () => ({ you: swap.renderer.head.state(), guest: swap.renderer.guests()[0].state, reds: _reds(c), sharp: stripes(), them: _px(c, 258, 118), me: _px(c, 160, 118) });
      // Only _skew moves the clock: on a slow computer one picture outlasts LOST_HOLD_MS.
      const still = performance.now() - _skew;
      performance.now = () => still + _skew;
      t.look(true, [], _guest());
      t.look(true); r.held = say();
      _skew += 1000; t.look(true); r.veiled = say();
      _skew += 10000; t.look(true); r.gone = say();      // whoever is still there is nobody the tracker knows
      t.look(true, [], _guest()); r.back = say();
      _skew += 1000; t.look(false, [], _guest()); r.withoutYou = say();
      _skew += 1000; t.look(false); r.nobody = say();
      swap.stop();
      return r;
    });
    expect(out.held).toMatchObject({ you: 'seen', guest: 'held', reds: 0, sharp: true });
    expect(out.veiled).toMatchObject({ you: 'seen', guest: 'veiled', sharp: true });
    expect(out.veiled.them[0]).toBeGreaterThan(150);     // a block's average: red, but no face
    expect(out.gone).toMatchObject({ guest: 'gone', sharp: true });
    expect(out.gone.them.slice(0, 3)).toEqual([255, 0, 0]);
    expect(out.back).toMatchObject({ you: 'seen', guest: 'seen', reds: 0 });
    expect(out.withoutYou).toMatchObject({ you: 'veiled', guest: 'seen', sharp: true });
    expect(out.withoutYou.them).not.toEqual([255, 0, 0, 255]);
    expect(out.nobody).toMatchObject({ sharp: false });  // nobody found at all: the whole picture is blurred
  });

  test('another camera starts again: nobody of the old picture is covered in the new one', async ({ page }) => {
    await withGuest(page);
    const out = await page.evaluate(async () => {
      const swap = await _start('blue'), t = _trackers[0];
      t.look(true, [], _guest());
      swap.setSource(_cam.captureStream(5));
      t.look(true);
      const r = [swap.renderer.head.state(), swap.renderer.guests()[0]];
      swap.stop();
      return r;
    });
    expect(out).toEqual(['seen', null]);
  });

  async function room(page) {
    await setup(page);
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    await page.evaluate(() => {
      localStorage.setItem('avatar-mode', '1');
      localStorage.setItem('avatar-head-only', '1');
      window.dispatchEvent(new StorageEvent('storage', { key: 'avatar-head-only', newValue: '1' }));   // the switches follow
      window._sent = []; window._published = []; window._raws = [];
      connections.get('host-1').data.send = (m) => _sent.push(m.type);
      navigator.mediaDevices.getUserMedia = async () => { const s = _cam.captureStream(5); _raws.push(s); return s; };
      window.publishLocalTrack = async (kind, s) => { _published.push(s); };
      window._idle = async () => { do { await new Promise((r) => setTimeout(r, 10)); } while (_cameraRestarting || _videoStarting); };
    });
  }

  test('is published as video like a camera, and releases the camera on stop', async ({ page }) => {
    await room(page);
    const out = await page.evaluate(async () => {
      await startVideoShare();
      _trackers[0].look(true);
      const s = localVideoStream;
      const r = { sending: avatarSending(), one: _published.length, swapped: _published[0] === s && s !== _raws[0], raw: rawCameraStream(s) === _raws[0], frames: _sent.includes('avatar-frame') };
      stopVideoShare();
      return { ...r, ended: _raws[0].getVideoTracks()[0].readyState, tracker: _trackers[0].stopped };
    });
    expect(out).toEqual({ sending: false, one: 1, swapped: true, raw: true, frames: false, ended: 'ended', tracker: true });
  });

  test('sits under the background effect, which never gets the bare camera', async ({ page }) => {
    await room(page);
    const out = await page.evaluate(async () => {
      let given = null;
      window.maybeApplyVideoEffects = async (s) => { given = s; const fx = _cam.captureStream(5); fx._effectsOriginal = s; return fx; };
      await startVideoShare();
      const r = { bare: given === _raws[0], raw: rawCameraStream(localVideoStream) === _raws[0], swap: headSwapOf(localVideoStream).stream === given };
      stopVideoShare();
      return { ...r, ended: _raws[0].getVideoTracks()[0].readyState, tracker: _trackers[0].stopped };
    });
    expect(out).toEqual({ bare: false, raw: true, swap: true, ended: 'ended', tracker: true });
  });

  test('tracking that cannot start turns the camera off', async ({ page }) => {
    await room(page);
    const out = await page.evaluate(async () => {
      const real = FaceAvatar.startTracker;
      FaceAvatar.startTracker = (...a) => Object.assign(real(...a), { ready: Promise.reject(new Error('no model')) });
      await startVideoShare();
      await _idle();
      return { active: localVideoActive, ended: _raws[0].getVideoTracks()[0].readyState, bare: _published.includes(_raws[0]) };
    });
    expect(out).toEqual({ active: false, ended: 'ended', bare: false });
  });

  test('switched on while the picture is starting, the bare picture stays in', async ({ page }) => {
    await room(page);
    const out = await page.evaluate(async () => {
      FaceAvatar.writeMode(false);
      let done;
      const real = maybeApplyVideoEffects;
      window.maybeApplyVideoEffects = (s) => new Promise((r) => { done = () => r(s); });
      const started = startVideoShare();
      await new Promise((r) => setTimeout(r, 20));
      FaceAvatar.choose('blue');
      window.maybeApplyVideoEffects = real;
      done();
      await started;
      return { n: _published.length, swap: !!headSwapOf(_published[0]) };
    });
    expect(out).toEqual({ n: 1, swap: true });
  });

  test('a flip gives the tracker the other camera and keeps the published track', async ({ page }) => {
    await room(page);
    const out = await page.evaluate(async () => {
      await startVideoShare();
      const s = localVideoStream;
      await flipCamera();
      return { same: localVideoStream === s, followed: _trackers[0].sources.at(-1) === _raws[1], raw: rawCameraStream(s) === _raws[1], old: _raws[0].getVideoTracks()[0].readyState };
    });
    expect(out).toEqual({ same: true, followed: true, raw: true, old: 'ended' });
  });

  test('the switch: off by default, in both windows and in the call, and live', async ({ page }) => {
    for (const [url, id] of [['/', 'btn-settings-avatar-head'], ['/', 'btn-avatar-head-toggle'], ['/settings.html', 'btn-settings-avatar-head']]) {
      await page.goto(url);
      expect(await page.evaluate((id) => {
        const b = document.getElementById(id), read = () => localStorage.getItem('avatar-head-only');
        const r = [b.getAttribute('aria-checked'), read()];
        b.click(); r.push(read()); b.click(); r.push(read());
        return r;
      }, id)).toEqual(['false', null, '1', null]);
    }
    await page.goto('/');
    await room(page);
    const out = await page.evaluate(async () => {
      const r = [];
      await startVideoShare();
      r.push(!!headSwapOf(localVideoStream));
      document.getElementById('btn-avatar-head-toggle').click();
      await _idle();
      r.push(avatarSending(), document.getElementById('btn-settings-avatar-head').getAttribute('aria-checked'));
      localStorage.setItem('avatar-head-only', '1');
      window.dispatchEvent(new StorageEvent('storage', { key: 'avatar-head-only', newValue: '1' }));
      await _idle();
      r.push(avatarSending(), !!headSwapOf(localVideoStream));
      return r;
    });
    expect(out).toEqual([true, true, 'false', false, true]);
  });
});
