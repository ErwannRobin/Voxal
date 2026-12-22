import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';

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
    expect(out).toEqual({ tile: true, showsAvatar: true, loading: 'Loading your avatar…', searching: 'Looking for your face…', bgAvailable: false });
  });
});

test.describe('Settings → Video → Avatar camera', () => {
  test('the switch stores the mode, and a live camera restarts into it', async ({ page }) => {
    await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
    const out = await page.evaluate(async () => {
      const btn = document.getElementById('btn-avatar-mode');
      const before = { exists: !!btn, checked: btn && btn.getAttribute('aria-checked'), card: !document.getElementById('settings-avatar-card').classList.contains('hidden') };
      const cam = document.createElement('canvas');
      cam.width = 64; cam.height = 48;
      navigator.mediaDevices.getUserMedia = async () => cam.captureStream(10);
      FaceAvatar.startTracker = () => ({ ready: Promise.resolve(true), stop() {}, stats() { return {}; } });
      window.publishLocalTrack = async () => {};
      await startVideoShare();
      const wasAvatar = avatarSending();
      btn.click();
      await new Promise((r) => setTimeout(r, 50));
      const on = { key: localStorage.getItem('avatar-mode'), checked: btn.getAttribute('aria-checked'), active: localVideoActive, avatar: avatarSending() };
      btn.click();
      await new Promise((r) => setTimeout(r, 50));
      const off = { key: localStorage.getItem('avatar-mode'), active: localVideoActive, avatar: avatarSending() };
      stopVideoShare();
      return { before, wasAvatar, on, off };
    });
    expect(out.before).toEqual({ exists: true, checked: 'false', card: true });
    expect(out.wasAvatar).toBe(false);
    expect(out.on).toEqual({ key: '1', checked: 'true', active: true, avatar: true });
    expect(out.off).toEqual({ key: null, active: true, avatar: false });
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

  test('the preferences window draws the same switch and stores the same key', async ({ page }) => {
    await page.goto('/settings.html');
    const out = await page.evaluate(() => {
      const btn = document.getElementById('btn-avatar-mode');
      const before = btn && btn.getAttribute('aria-checked');
      btn.click();
      return { before, after: btn.getAttribute('aria-checked'), key: localStorage.getItem('avatar-mode'),
        card: !document.getElementById('settings-avatar-card').classList.contains('hidden') };
    });
    expect(out).toEqual({ before: 'false', after: 'true', key: '1', card: true });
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

  test('draws, and moves with the jaw, a turn and a blink on the right side', async ({ page }) => {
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

  test('the finer skin, hair, eyes and shadows: off by default, and really taken by this Three.js', async ({ page }) => {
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
      const plain = await shot(), again = await shot();
      localStorage.setItem('avatar-shading', 'fine');
      const fine = await shot();
      // One renderer for both kinds: a finer head leaves nothing on a plain one.
      const held = FaceAvatar.createRenderer({ seed: 'peer-c', style: '3d', width: 320, height: 240 });
      await held.ready3d(); held.push(make(1, {})); held._settle();
      localStorage.removeItem('avatar-shading');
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

  test('the Settings switch restyles live avatars, and only those that follow it', async ({ page }) => {
    const out = await page.evaluate(async () => {
      const btn = document.getElementById('btn-avatar-style');
      const make = (o) => FaceAvatar.createRenderer(Object.assign({ seed: 'a', width: 64, height: 48 }, o));
      const r = make(), fixed = make({ style: 'cartoon' });
      const track = r.stream.getVideoTracks()[0];
      const state = async () => { await r.ready3d(); return [r.is3d(), fixed.is3d(), btn.getAttribute('aria-checked'), localStorage.getItem('avatar-style')]; };
      const before = await state();
      btn.click();
      const on = await state();
      btn.click();
      const off = await state();
      btn.click(); btn.click();            // off again before the head has loaded
      await new Promise((res) => setTimeout(res, 300));
      const raced = await state();
      const live = track.readyState;
      r.destroy(); fixed.destroy();
      return { before, on, off, raced, live };
    });
    expect(out.before).toEqual([false, false, 'false', null]);
    expect(out.on).toEqual([true, false, 'true', '3d']);
    expect(out.off).toEqual([false, false, 'false', null]);
    expect(out.raced).toEqual([false, false, 'false', null]);
    expect(out.live).toBe('live');         // no camera restart, no new track
  });

  test('switched in the preferences window, the main window follows', async ({ page, context }) => {
    const prefs = await context.newPage();
    await prefs.goto('/settings.html');
    await page.evaluate(() => { window._r = FaceAvatar.createRenderer({ seed: 'a', width: 64, height: 48 }); });
    await prefs.evaluate(() => document.getElementById('btn-avatar-style').click());
    await expect.poll(() => page.evaluate(() => [window._r.is3d(), document.getElementById('btn-avatar-style').getAttribute('aria-checked')]))
      .toEqual([true, 'true']);
    await page.evaluate(() => window._r.destroy());
  });

  test('is opt-in: the cartoon by default, 3d by key or by ?avatar=3d', async ({ page }) => {
    expect(await page.evaluate(() => [FaceAvatar.readStyle(), avatarModeEnabled()])).toEqual(['cartoon', false]);
    await page.evaluate(() => localStorage.setItem(FaceAvatar.STYLE_KEY, '3d'));
    expect(await page.evaluate(() => FaceAvatar.readStyle())).toBe('3d');
    await page.evaluate(() => localStorage.removeItem(FaceAvatar.STYLE_KEY));
    await page.goto('/?avatar=3d');
    expect(await page.evaluate(() => [FaceAvatar.readStyle(), avatarModeEnabled()])).toEqual(['3d', true]);
    // The switch wins over the URL.
    await page.evaluate(() => document.getElementById('btn-avatar-style').click());
    expect(await page.evaluate(() => FaceAvatar.readStyle())).toBe('cartoon');
  });
});
