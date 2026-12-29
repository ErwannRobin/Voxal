import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';
import { lookalikeHelpers } from './_lookalike.js';

// An avatar with no camera, its lips moved by the voice (src/avatar/voice.js,
// docs/avatar-camera.md "With your voice only"). The sound is made here and goes the
// real way: a microphone's track, the audio graph, the frame that leaves. The camera
// is one that fails the test when anybody asks for it.

test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } });

// The page's microphones and its missing camera. The 3D heads are left out unless `heads`:
// nothing here looks at the picture.
async function setUp(page, stored = { 'avatar-mode': '1', 'avatar-voice': '1' }, heads = false) {
  if (!heads) await page.route('**/avatar/make.js', (r) => r.abort());
  await page.addInitScript((keys) => {
    if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); for (const k in keys) localStorage.setItem(k, keys[k]); }
    window.asked = [];
    navigator.mediaDevices.getUserMedia = async (c) => {
      window.asked.push(c.video ? 'camera' : 'mic');
      if (c.video) throw new DOMException('Requested device not found', 'NotFoundError');
      return window.voice().stream;
    };
    navigator.mediaDevices.enumerateDevices = async () => [];
    // Four syllables of "ah" a second.
    window.voice = () => {
      const ctx = new AudioContext(), out = ctx.createMediaStreamDestination(), loud = ctx.createGain();
      const buzz = ctx.createOscillator(), beat = ctx.createOscillator(), deep = ctx.createGain();
      buzz.type = 'sawtooth'; buzz.frequency.value = 120;
      loud.gain.value = 0.3; beat.frequency.value = 4; deep.gain.value = 0.3;
      beat.connect(deep).connect(loud.gain);
      for (const f of [750, 1250, 2600]) { const b = ctx.createBiquadFilter(); b.type = 'bandpass'; b.frequency.value = f; b.Q.value = 6; buzz.connect(b).connect(loud); }
      loud.connect(out); buzz.start(); beat.start();
      return { stream: out.stream, track: out.stream.getAudioTracks()[0] };
    };
    window.contexts = [];
    const Real = window.AudioContext;
    window.AudioContext = class extends Real { constructor(o) { super(o); window.contexts.push(this); } };
  }, stored);
  await page.goto('/');
}

// A room with somebody in it. sent: every message; jaw(ms): the widest the mouth goes
// in the frames sent during that time.
async function inRoomWith(page) {
  await seedRoom(page, { selfId: 'self', hostId: 'host-1', connections: [{ id: 'host-1' }] });
  await page.evaluate(() => {
    window.sent = [];
    peer.call = () => null;
    connections.get('host-1').data.send = (m) => window.sent.push(m);
    window.frames = () => window.sent.filter((m) => m.type === 'avatar-frame').map((m) => FaceAvatar.decodeFrame(m.f));
    const LIPS = FaceAvatar.BLENDSHAPES.map((n, i) => [n, i]).filter(([n]) => /^(jaw|mouth)/.test(n)).map(([, i]) => i);
    window.jaw = async (ms) => {
      const from = window.frames().length;
      await new Promise((r) => setTimeout(r, ms));
      const seen = window.frames().slice(from);
      return { n: seen.length, jaw: Math.max(...seen.map((f) => f.shapes[FaceAvatar.BLENDSHAPES.indexOf('jawOpen')])), lips: Math.max(...seen.map((f) => Math.max(...LIPS.map((i) => f.shapes[i])))) };
    };
  });
}

test('the mouth: shut in silence and noise, and "ah", "ee", "oo", "s" and "m" look different', async ({ page }) => {
  await setUp(page);
  const out = await page.evaluate(async () => {
    const { createMouth } = await import('/avatar/voice.js');
    // A spectrum of hills on a floor: [Hz, dB], each 120 Hz wide.
    const sound = (hills, amp) => {
      const db = new Float32Array(512), hz = 48000 / 1024;
      for (let i = 0; i < 512; i++) db[i] = hills.reduce((m, [f, v, w = 120]) => Math.max(m, v - 12 * ((i * hz - f) / w) ** 2), -110);
      return { db, wave: new Float32Array(1024).fill(amp), rate: 48000 };
    };
    const hush = sound([], 0.0002);
    const say = (s) => { const m = createMouth(); for (let i = 0; i < 10; i++) m.feed(hush, 42); let r; for (let i = 0; i < 6; i++) r = m.feed(s, 42); return { ...r.lips, voice: r.voice, m }; };
    const pick = (r) => ({ jaw: r.jawOpen, round: r.mouthPucker, wide: r.mouthStretchLeft, press: r.mouthPressLeft, teeth: r.mouthLowerDownLeft });
    const ah = say(sound([[120, -30], [750, -28], [1250, -34], [2600, -50]], 0.1));
    const all = {
      hush: pick(say(hush)), ah: pick(ah),
      ee: pick(say(sound([[120, -30], [290, -28], [2300, -38], [3000, -42]], 0.1))),
      oo: pick(say(sound([[310, -28], [800, -38], [2250, -70]], 0.1))),
      ss: pick(say(sound([[6500, -40, 900]], 0.05))),
      mm: pick(say(sound([[130, -28], [250, -26], [1100, -60]], 0.05))),
    };
    // Muted in the middle of a word: shut at once. A page asleep for a second: as well.
    const cut = Math.max(...Object.values(ah.m.feed(null, 42).lips));
    const slept = Math.max(...Object.values(say(sound([[750, -28]], 0.1)).m.feed(sound([[750, -28]], 0.1), 1000).lips));
    // A fan is switched on: a mouth that stands open for it closes within seconds.
    const fan = sound([[500, -40, 900]], 0.02), m = createMouth();
    let last;
    for (let i = 0; i < 24 * 20; i++) last = m.feed(fan, 42);
    return { all, cut, slept, fan: last.lips.jawOpen };
  });
  const { hush, ah, ee, oo, ss, mm } = out.all;
  expect(Object.values(hush)).toEqual([0, 0, 0, 0, 0]);
  expect(ah.jaw).toBeGreaterThan(0.45);
  expect(ee.jaw).toBeLessThan(ah.jaw / 2);
  expect(ee.wide).toBeGreaterThan(0.1);
  expect(ee.wide).toBeGreaterThan(ah.wide + 0.05);
  expect(oo.round).toBeGreaterThan(0.35);
  expect(oo.round).toBeGreaterThan(Math.max(ah.round, ee.round) + 0.2);
  expect(ss.jaw).toBeLessThan(0.1);
  expect(ss.teeth).toBeGreaterThan(0.15);
  expect(mm.jaw).toBeLessThan(0.08);
  expect(mm.press).toBeGreaterThan(0.15);
  expect([out.cut, out.slept, out.fan]).toEqual([0, 0, 0]);
});

test('the head lives by itself: blinks and small moves, only blinks for who asked for less movement', async ({ page }) => {
  await setUp(page);
  const out = await page.evaluate(async () => {
    const { createLife } = await import('/avatar/voice.js');
    const watch = (calm, voice) => {
      let seed = 7;
      const life = createLife({ random: () => (seed = (seed * 16807) % 2147483647) / 2147483647, calm: () => calm });
      let blinks = 0, shut = false, turn = 0, lips = 0, gaze = 0, brow = 0;
      for (let t = 0; t < 30000; t += 40) {
        const { shapes, q } = life.look(1000 + t, 40, voice);
        if (shapes.eyeBlinkLeft > 0.4 && !shut) blinks++;
        shut = shapes.eyeBlinkLeft > 0.4;
        turn = Math.max(turn, 2 * Math.acos(Math.min(1, q[3])) * 180 / Math.PI);
        gaze = Math.max(gaze, shapes.eyeLookOutLeft, shapes.eyeLookInLeft);
        brow = Math.max(brow, shapes.browInnerUp);
        lips = Math.max(lips, ...Object.keys(shapes).filter((n) => /^(jaw|mouth)/.test(n)).map((n) => shapes[n]), 0);
      }
      return { blinks, turn, lips, gaze, brow };
    };
    return { free: watch(false, 0), calm: watch(true, 1) };
  });
  expect(out.free.blinks).toBeGreaterThan(4);
  expect(out.free.blinks).toBeLessThan(20);
  expect(out.free.turn).toBeGreaterThan(1);
  expect(out.free.turn).toBeLessThan(10);
  expect(out.free.gaze).toBeGreaterThan(0.05);
  expect(out.free).toMatchObject({ lips: 0, brow: 0 });
  expect(out.calm.blinks).toBeGreaterThan(1);
  expect(out.calm.blinks).toBeLessThan(out.free.blinks);
  expect(out.calm).toMatchObject({ turn: 0, gaze: 0, brow: 0 });
});

test('no camera at all: seen speaking, only while the sound is sent, and nothing else goes out', async ({ page }) => {
  await setUp(page);
  await inRoomWith(page);
  const out = await page.evaluate(async () => {
    const res = {};
    // "Join muted": no microphone yet.
    stream = null; audioTrack = null;
    await startVideoShare();
    await _avatarSend.ready;
    res.on = { active: localVideoActive, sending: avatarSending(), caption: _avatarSend.renderer.caption() };
    res.none = await jaw(300);
    // The microphone is there, push-to-talk is up.
    const mic = window.voice();
    stream = mic.stream; audioTrack = mic.track; audioTrack.enabled = false;
    res.up = await jaw(400);
    audioTrack.enabled = true;
    res.down = await jaw(900);
    audioTrack.enabled = false;
    await new Promise((r) => setTimeout(r, 100));
    res.released = await jaw(400);
    const msgs = window.sent.filter((m) => m.type === 'avatar-frame');
    res.wire = { keys: [...new Set(msgs.flatMap((m) => Object.keys(m)))].sort(), chars: [...new Set(msgs.map((m) => m.f.length))], face: window.frames().every((f) => f.present), others: window.sent.filter((m) => m.type !== 'avatar-frame').length };
    res.stats = avatarStats();
    stopVideoShare();
    const n = window.sent.length;
    await new Promise((r) => setTimeout(r, 150));
    res.after = { active: localVideoActive, sending: avatarSending(), more: window.sent.length - n, mic: [mic.track.readyState, mic.track.enabled] };
    res.asked = window.asked;
    return res;
  });
  expect(out.on).toEqual({ active: true, sending: true, caption: null });
  for (const quiet of [out.none, out.up, out.released]) { expect(quiet.n).toBeGreaterThan(2); expect(quiet.lips).toBe(0); }
  expect(out.down.jaw).toBeGreaterThan(0.2);
  expect(out.wire).toEqual({ keys: ['a', 'f', 'peerId', 'type'], chars: [96], face: true, others: 0 });
  expect(out.stats.payloadKbps).toBeGreaterThan(0);
  expect(out.after).toEqual({ active: false, sending: false, more: 0, mic: ['live', false] });
  expect(out.asked).toEqual([]);
});

test('another microphone is followed, the old one let go; everything is released at the end', async ({ page }) => {
  await setUp(page);
  await inRoomWith(page);
  const out = await page.evaluate(async () => {
    const res = {}, off = [], real = MediaStreamAudioSourceNode.prototype.disconnect;
    MediaStreamAudioSourceNode.prototype.disconnect = function (...a) { off.push(this.mediaStream.getAudioTracks()[0].id); return real.apply(this, a); };
    localStorage.setItem('noise-suppression', 'off');
    const first = window.voice();
    stream = first.stream; audioTrack = first.track;
    const before = window.contexts.length;
    await startVideoShare();
    await _avatarSend.ready;
    res.first = (await jaw(700)).jaw;
    await reacquireMicForRoom();
    res.swapped = [audioTrack !== first.track, first.track.readyState];
    res.second = (await jaw(700)).jaw;
    res.let = [off.includes(first.track.id), off.includes(audioTrack.id)];
    // One context of ours, beside the two of the microphones made here.
    const mine = window.contexts.slice(before).filter((c) => c.state !== 'closed');
    // The microphone goes away altogether.
    const second = audioTrack;
    stream = null; audioTrack = null;
    await new Promise((r) => setTimeout(r, 100));
    res.gone = await jaw(200);
    res.letToo = off.includes(second.id);
    audioTrack = second;
    res.back = (await jaw(700)).jaw;
    stopVideoShare();
    await new Promise((r) => setTimeout(r, 50));
    res.closed = mine.filter((c) => c.state === 'closed').length;
    res.stillLive = second.readyState;
    res.asked = window.asked;
    return res;
  });
  expect(out.first).toBeGreaterThan(0.2);
  expect(out.swapped).toEqual([true, 'ended']);
  expect(out.second).toBeGreaterThan(0.2);
  expect(out.let).toEqual([true, false]);
  expect(out.gone.lips).toBe(0);
  expect(out.letToo).toBe(true);
  expect(out.back).toBeGreaterThan(0.2);
  expect(out.closed).toBe(1);
  expect(out.stillLive).toBe('live');
  expect(out.asked).toEqual(['mic']);
});

test('the camera is asked for on no way in: start, ?video=1, restart, flip, choice, preview, set-up, studio', async ({ page }) => {
  await setUp(page, { 'avatar-mode': '1', 'avatar-voice': '1', 'noise-suppression': 'off' }, true);
  await inRoomWith(page);
  const out = await page.evaluate(async () => {
    const res = {}, says = [];
    window.showCopyToast = (m) => says.push(m);
    stream = null; audioTrack = null;
    showScreen('room');
    _autoVideoJoinPending = true;
    autoStartVideoOnJoin();
    await _micAcquirePromise;
    res.auto = [localVideoActive, freeHandMode, !!audioTrack];
    await restartCamera();
    await onFullHDChanged();
    await flipCamera();
    await chooseCameraFacing('user');
    await chooseCameraDevice('some-camera');
    res.live = [localVideoActive, avatarSending(), selectedCameraDeviceId()];
    stopVideoShare();
    await toggleCameraPreview();
    res.preview = [!!_cameraPreviewAvatar, document.getElementById('camera-preview-video').srcObject === _cameraPreviewAvatar.stream];
    await chooseCameraFacing('environment');
    res.previewAgain = !!_cameraPreviewAvatar;
    await toggleCameraPreview();
    res.previewOff = _cameraPreviewAvatar;
    const setup = await FaceAvatar.openSetup({ camera: () => null });
    await new Promise((r) => setTimeout(r, 50));
    [...setup.dialog.querySelectorAll('button')].find((b) => b.textContent === 'Start').click();
    res.setup = setup.dialog.textContent.includes('“No camera, use my voice” is on');
    setup.close();
    const studio = await FaceAvatar.openStudio({ camera: () => null });
    res.studio = [...document.querySelectorAll('.avatar-studio button')].filter((b) => /Start from my face/.test(b.textContent)).map((b) => b.offsetParent === null);
    studio.close();
    res.asked = window.asked;
    res.says = says;
    return res;
  });
  expect(out).toEqual({ auto: [true, true, true], live: [true, true, 'some-camera'], preview: [true, true], previewAgain: true, previewOff: null, setup: true, studio: [true], asked: ['mic'], says: [] });
});

test('chosen while the camera runs or starts, the camera goes; without one, the way is shown', async ({ page }) => {
  await setUp(page, { 'avatar-mode': '1' });
  await inRoomWith(page);
  const out = await page.evaluate(async () => {
    const res = {}, says = [], later = () => new Promise((r) => setTimeout(r, 60));
    window.showCopyToast = (m) => says.push(m);
    await startVideoShare();
    res.none = [localVideoActive, says.splice(0)];
    const cam = document.createElement('canvas');
    cam.width = 64; cam.height = 48;
    cam.getContext('2d');
    let release, asked = 0;
    const cams = [];
    const real = FaceAvatar.startTracker;
    FaceAvatar.startTracker = (s, f, o) => o && o.voice ? real(s, f, o) : { ready: Promise.resolve(true), stop() {}, stats: () => ({}) };
    const give = () => { cams.push(cam.captureStream(5)); return cams[cams.length - 1]; };
    navigator.mediaDevices.getUserMedia = async () => { asked++; return give(); };
    await startVideoShare();
    res.camera = [localVideoActive, avatarByVoice(), cams[0].getVideoTracks()[0].readyState];
    const toggle = document.querySelector('#avatar-voice-toggle button');
    toggle.click();
    await later();
    res.voice = [localVideoActive, avatarByVoice(), cams[0].getVideoTracks()[0].readyState, asked];
    // Back to the camera, and off again before it is there.
    navigator.mediaDevices.getUserMedia = () => { asked++; return new Promise((r) => { release = () => r(give()); }); };
    toggle.click();
    await later();
    toggle.click();
    release();
    await later();
    res.late = [localVideoActive, avatarByVoice(), cams[1].getVideoTracks()[0].readyState, asked];
    // The preview, the same way.
    stopVideoShare();
    toggle.click();
    const preview = startCameraPreview();
    toggle.click();
    release();
    await preview;
    res.preview = [!!_cameraPreviewAvatar && _cameraPreviewAvatar.voice, cams[2].getVideoTracks()[0].readyState];
    stopCameraPreview();
    return res;
  });
  expect(out.none).toEqual([false, ['No camera found. You can still be seen: Settings → Video → Avatar has “No camera, use my voice”.']]);
  expect(out.camera).toEqual([true, false, 'live']);
  expect(out.voice).toEqual([true, true, 'ended', 1]);
  expect(out.late).toEqual([true, true, 'ended', 2]);
  expect(out.preview).toEqual([true, 'ended']);
});

test('what needs the camera stands aside: the pixelated face, only my head, and "looks like me" without pictures', async ({ page }) => {
  await setUp(page, { 'avatar-mode': '1', 'avatar-style': 'pixel', 'avatar-head-only': '1' });
  await inRoomWith(page);
  await page.evaluate(lookalikeHelpers);
  const state = () => page.evaluate(() => {
    const chip = (id) => document.querySelector(`#avatar-picker [data-avatar="${id}"]`);
    const shown = (id) => !document.getElementById(id).parentElement.classList.contains('hidden');
    return { camera: FaceAvatar.readCamera(), worn: FaceAvatar.readStyle(), off: ['pixel', 'me', 'film1'].filter((id) => chip(id).getAttribute('aria-disabled')), why: chip('pixel').title,
      rows: ['avatar-pixel-size', 'avatar-head-toggle', 'settings-avatar-head', 'settings-avatar-hands', 'settings-avatar-tongue'].filter(shown) };
  });
  expect(await state()).toEqual({ camera: 'head', worn: 'pixel', off: [], why: 'Pixelated face', rows: ['avatar-pixel-size', 'settings-avatar-hands', 'settings-avatar-tongue'] });
  await page.evaluate(() => document.querySelector('#avatar-voice-toggle button').click());
  expect(await state()).toEqual({ camera: 'voice', worn: '3d', off: ['pixel', 'me'], why: 'Pixelated face · needs your camera', rows: [] });

  const out = await page.evaluate(async () => {
    const res = {};
    document.querySelector('#avatar-picker [data-avatar="pixel"]').click();
    document.querySelector('#avatar-picker [data-avatar="me"]').click();
    await new Promise((r) => setTimeout(r, 50));
    res.picked = [FaceAvatar.readStyle(), FaceAvatar.readCamera(), !!document.querySelector('.avatar-setup')];
    // With pictures of you on this device it needs no camera either, and they are sent.
    await FaceAvatar.saveMe({ photo: new Uint8Array([1, 2, 3]), traits: lookalike.text({}) });
    document.querySelector('#avatar-picker [data-avatar="me"]').click();
    await startVideoShare();
    await _avatarSend.ready;
    await new Promise((r) => setTimeout(r, 1300));
    const with_p = window.sent.filter((m) => m.type === 'avatar-frame' && m.p);
    res.me = [FaceAvatar.readStyle(), with_p.length > 0 && with_p[0].p === lookalike.text({}), !!with_p.length && !!with_p[with_p.length - 1].i];
    res.again = document.querySelector('#avatar-popover .avatar-setup-open').classList.contains('hidden');
    stopVideoShare();
    res.asked = window.asked;
    return res;
  });
  expect(out).toEqual({ picked: ['3d', 'voice', false], me: ['me', true, true], again: true, asked: [] });
});

test('the switch: off by default, in both windows and in the call, and it follows the other window', async ({ page, context }) => {
  await setUp(page, {});
  await inRoomWith(page);
  const before = await page.evaluate(() => ({ key: localStorage.getItem('avatar-voice'), camera: FaceAvatar.readCamera(), on: ['btn-avatar-voice-toggle', 'btn-settings-avatar-voice'].map((id) => document.getElementById(id).getAttribute('aria-checked')) }));
  expect(before).toEqual({ key: null, camera: 'off', on: ['false', 'false'] });
  const prefs = await context.newPage();
  await prefs.goto('/settings.html');
  // With "no avatar" chosen it puts one on: it must never say "no camera" while the picture is sent.
  await prefs.evaluate(() => document.getElementById('btn-settings-avatar-voice').click());
  expect(await prefs.evaluate(() => [localStorage.getItem('avatar-voice'), localStorage.getItem('avatar-mode')])).toEqual(['1', '1']);
  await expect.poll(() => page.evaluate(() => [FaceAvatar.readCamera(), document.getElementById('btn-avatar-voice-toggle').getAttribute('aria-checked')])).toEqual(['voice', 'true']);
  expect(await page.evaluate(async () => { await startVideoShare(); syncAvatarHints(); return [avatarByVoice(), ['full', 'me', 'head', 'voice'].filter((n) => !document.getElementById('avatar-hint-' + n).classList.contains('hidden'))]; })).toEqual([true, ['voice']]);
  // The preview there: no camera either, and the microphone of "Test" moves the lips.
  const preview = await prefs.evaluate(async () => {
    const asked = [];
    navigator.mediaDevices.getUserMedia = async (c) => { asked.push(c); throw new Error('no'); };
    document.getElementById('btn-preview-camera').click();
    await new Promise((r) => setTimeout(r, 100));
    const video = document.getElementById('camera-preview-video'), shown = !!video.srcObject;
    document.getElementById('btn-preview-camera').click();
    return { shown, after: !!video.srcObject, asked };
  });
  expect(preview).toEqual({ shown: true, after: false, asked: [] });
  // "No avatar" is the camera's picture: then the switch says off.
  await prefs.evaluate(() => document.querySelector('#settings-avatar [data-avatar="off"]').click());
  expect(await prefs.evaluate(() => document.getElementById('btn-settings-avatar-voice').getAttribute('aria-checked'))).toBe('false');
  await expect.poll(() => page.evaluate(() => [avatarSending(), document.getElementById('btn-avatar-voice-toggle').getAttribute('aria-checked')])).toEqual([false, 'false']);
});
