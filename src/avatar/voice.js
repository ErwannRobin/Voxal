// An avatar with no camera: the lips move from the voice, the rest by itself
// (docs/avatar-camera.md, "With your voice only"). No model: loudness opens the
// mouth, and where the sound lies between low and high shapes it. Imported by
// face-avatar.js the first time somebody has no camera to be read from.
//
//   createMouth()      a spectrum in, the lips' blendshapes out; pure
//   createLife()       blinks, glances and a head that does not freeze; pure
//   openEars(track)    listens to the microphone that is open already
//
// It cannot see: lips that close for m, b and p are only guessed from the sound
// getting dull and quiet, and n sounds the same.

const clamp = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const ramp = (v, from, to) => clamp((v - from) / (to - from));
const mix = (a, b, k) => a + (b - a) * k;
const dB = (power) => 10 * Math.log10(power + 1e-12);

const QUIET = -62;           // dBFS: under this nothing is speech, whatever the room
const OVER_NOISE = 9;        // dB a voice stands above the room's own noise
const NOISE_UP = 3;          // dB a second: a fan switched on is noise within seconds
const LOUD_DOWN = 1.5;       // dB a second: how fast a loud moment is forgotten
const OPEN_MS = 22, CLOSE_MS = 40;
// Ticks this far apart (a hidden page's timers): one look says nothing about the
// second to come, and a mouth left open that long is worse than a shut one.
const GAP_MS = 400;

const LIPS = ['jawOpen', 'mouthFunnel', 'mouthPucker', 'mouthStretchLeft', 'mouthStretchRight', 'mouthSmileLeft', 'mouthSmileRight',
  'mouthLowerDownLeft', 'mouthLowerDownRight', 'mouthUpperUpLeft', 'mouthUpperUpRight', 'mouthPressLeft', 'mouthPressRight'];

// feed({ db, wave, rate }, ms since the last) → { lips: { name: 0-1 }, voice: 0-1, how
// strongly it speaks }. db: AnalyserNode's decibels, one a bin; wave: its samples.
// feed(null): nothing is sent, so the mouth is shut at once.
export function createMouth() {
  const lips = {};
  let noise = -70, loud = -30, voice = 0;
  function shut() { for (const n of LIPS) lips[n] = 0; voice = 0; }
  shut();

  // Power between two frequencies, and where its middle lies.
  function band(db, hz, from, to) {
    let sum = 0, at = 0;
    for (let i = Math.max(1, Math.round(from / hz)), end = Math.min(db.length - 1, Math.round(to / hz)); i <= end; i++) {
      const p = Math.pow(10, db[i] / 10);
      sum += p; at += p * i * hz;
    }
    return { db: dB(sum), at: sum > 0 ? at / sum : from };
  }

  function feed(sound, ms) {
    if (!sound || ms > GAP_MS) { shut(); return { lips, voice }; }
    let sq = 0;
    for (let i = 0; i < sound.wave.length; i++) sq += sound.wave[i] * sound.wave[i];
    const level = dB(sq / sound.wave.length);
    noise = level < noise ? mix(noise, level, 1 - Math.exp(-ms / 60)) : Math.min(level, noise + NOISE_UP * ms / 1000);
    loud = level > loud ? mix(loud, level, 1 - Math.exp(-ms / 120)) : Math.max(-48, loud - LOUD_DOWN * ms / 1000);
    const from = Math.max(noise + OVER_NOISE, loud - 32, QUIET);
    const open = ramp(level, from, Math.max(from + 12, loud - 7));

    const to = {};
    if (open > 0) {
      const hz = sound.rate / 2 / sound.db.length;
      const hum = band(sound.db, hz, 90, 340), low = band(sound.db, hz, 250, 1050), mid = band(sound.db, hz, 1200, 3200), high = band(sound.db, hz, 3600, 8000);
      const hiss = ramp(high.db - Math.max(low.db, hum.db), -4, 8);
      const vowel = (1 - hiss) * open;
      // The lower the jaw, the higher the middle of the low sounds: 300 Hz in "ee"
      // and "oo", 750 in "ah".
      const tall = ramp(low.at, 360, 650);
      // Lips forward swallow what is above: "oo" and "oh" are dull, "ee" is bright.
      const bright = mid.db - low.db;
      const round = ramp(bright, -17, -30) * (1 - tall * 0.6), wide = ramp(bright, -22, -8) * ramp(mid.at, 1600, 2300) * (1 - tall * 0.7);
      // Lips shut (m): nothing but a hum is left.
      const shutness = ramp(hum.db - band(sound.db, hz, 380, 3200).db, 9, 17) * (1 - hiss);
      const free = vowel * (1 - 0.97 * shutness);
      to.jawOpen = free * mix(0.18, 0.64, tall) + hiss * open * 0.05;
      to.mouthPucker = free * round * 0.6;
      to.mouthFunnel = free * round * tall * 0.5 + hiss * open * ramp(high.at, 5200, 4400) * 0.35;
      to.mouthStretchLeft = free * wide * 0.3 + hiss * open * 0.22;
      to.mouthSmileLeft = free * wide * 0.28;
      to.mouthLowerDownLeft = free * (0.12 + 0.2 * wide) + hiss * open * 0.3;
      to.mouthUpperUpLeft = free * 0.12 * (1 - round) + hiss * open * 0.16;
      to.mouthPressLeft = vowel * shutness * 0.3;
      for (const n of ['mouthStretch', 'mouthSmile', 'mouthLowerDown', 'mouthUpperUp', 'mouthPress']) to[n + 'Right'] = to[n + 'Left'];
    }
    for (const n of LIPS) {
      const next = to[n] || 0, now = mix(lips[n], next, 1 - Math.exp(-ms / (next > lips[n] ? OPEN_MS : CLOSE_MS)));
      lips[n] = now < 0.004 ? 0 : now;
    }
    voice = mix(voice, open, 1 - Math.exp(-ms / 180));
    return { lips, voice };
  }

  return { feed };
}

// look(now, ms, voice) → { shapes: { name: 0-1 }, q }. It runs on its own clock: the
// microphone is not looked at, only `voice`, which is 0 while nothing is sent.
// calm(): true for who asked their device for less movement: only blinks, and fewer.
export function createLife({ random = Math.random, calm = () => false } = {}) {
  const BLINK_MS = 190, phase = [0, 1, 2, 3, 4, 5].map(() => random() * 7);
  let blinkAt = 0, glanceAt = 0, gaze = [0, 0], eyes = [0, 0], nod = 0;

  function look(now, ms, voice) {
    const still = calm(), shapes = {};
    if (!blinkAt) { blinkAt = now + 800 + random() * 2500; glanceAt = now + 1500; }
    const into = (now - blinkAt) / BLINK_MS;
    if (into > 1) blinkAt = now + (still ? 5000 : random() < 0.12 ? 150 : 2200) + random() * 3800;
    const lid = into > 0 && into < 1 ? Math.sin(Math.PI * Math.sqrt(into)) : 0;
    shapes.eyeBlinkLeft = shapes.eyeBlinkRight = lid * 0.8;

    // Mostly at the camera, now and then a little beside it.
    if (now >= glanceAt) {
      const away = random() < 0.4;
      gaze = away ? [(random() - 0.5) * 0.5, (random() - 0.6) * 0.3] : [(random() - 0.5) * 0.08, (random() - 0.5) * 0.06];
      glanceAt = now + (away ? 500 + random() * 900 : 1400 + random() * 3200);
    }
    const k = still ? 0 : 1, quick = 1 - Math.exp(-ms / 45);
    eyes = eyes.map((v, i) => mix(v, gaze[i] * k, quick));
    const [x, y] = eyes;
    shapes.eyeLookOutLeft = shapes.eyeLookInRight = clamp(x);
    shapes.eyeLookInLeft = shapes.eyeLookOutRight = clamp(-x);
    shapes.eyeLookUpLeft = shapes.eyeLookUpRight = clamp(y);
    shapes.eyeLookDownLeft = shapes.eyeLookDownRight = clamp(-y);

    // Slow waves that never line up, and a small nod and lift of the brows with the voice.
    nod = mix(nod, voice * k, 1 - Math.exp(-ms / 220));
    shapes.browInnerUp = nod * 0.16;
    const s = now / 1000, wave = (hz, i) => Math.sin(s * hz * 6.283 + phase[i]);
    const deg = Math.PI / 180 * k;
    const yaw = (2.6 * wave(0.071, 0) + 1.2 * wave(0.19, 1) + eyes[0] * 9) * deg;
    const pitch = (1.2 * wave(0.093, 2) + 0.6 * wave(0.23, 3)) * deg + nod * 0.045;
    const roll = (1.3 * wave(0.057, 4) + 0.6 * wave(0.16, 5)) * deg;
    const [cy, sy, cp, sp, cr, sr] = [Math.cos(yaw / 2), Math.sin(yaw / 2), Math.cos(pitch / 2), Math.sin(pitch / 2), Math.cos(roll / 2), Math.sin(roll / 2)];
    return { shapes, q: [cy * sp * cr + sy * cp * sr, sy * cp * cr - cy * sp * sr, cy * cp * sr - sy * sp * cr, cy * cp * cr + sy * sp * sr] };
  }

  return { look };
}

const REST_MS = 3000;     // after this long with nothing sent, the audio clock stops too

// track(): the microphone's track as it is SENT (so what mutes it mutes the mouth), or
// null while there is none. Asked at every look: "join muted" has none at first, and
// another microphone is another track. It is only listened to, never cloned, stopped
// or changed. → { hear(now): createMouth()'s sound or null, close(), context() }
export function openEars(track) {
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) throw new Error('no AudioContext');
  let ctx = null, analyser = null, source = null, heard = null, sound = null, sentAt = 0, askedAt = 0;

  function letGo() {
    if (source) { try { source.disconnect(); } catch { /* gone with its context */ } }
    source = heard = null;
  }

  function open(rate) {
    ctx = rate ? new Context({ sampleRate: rate }) : new Context();
    analyser = ctx.createAnalyser();
    // About 21 ms whatever the rate: short enough to follow a syllable.
    analyser.fftSize = 2 ** Math.round(Math.log2(ctx.sampleRate * 0.021));
    analyser.smoothingTimeConstant = 0;
    sound = { db: new Float32Array(analyser.frequencyBinCount), wave: new Float32Array(analyser.fftSize), rate: ctx.sampleRate };
  }

  function listen(t) {
    letGo();
    heard = t;
    const stream = new MediaStream([t]);
    try {
      if (!ctx) open();
      source = ctx.createMediaStreamSource(stream);
      source.connect(analyser);
    } catch {
      // Firefox refuses a microphone of another rate than the context's. RNNoise's is 48 kHz.
      shut();
      const own = t.getSettings ? t.getSettings().sampleRate : 0;
      open(own || 48000);
      source = ctx.createMediaStreamSource(stream);
      source.connect(analyser);
      heard = t;
    }
  }

  function shut() {
    letGo();
    if (analyser) analyser.disconnect();
    if (ctx) ctx.close().catch(() => {});
    ctx = analyser = sound = null;
  }

  function hear(now) {
    const t = track(), live = !!t && t.readyState === 'live';
    if (!live) letGo();
    if (!live || !t.enabled || t.muted) {
      if (ctx && ctx.state === 'running' && now - sentAt > REST_MS) ctx.suspend().catch(() => {});
      return null;
    }
    sentAt = now;
    if (t !== heard) { try { listen(t); } catch (e) { console.warn('[Avatar] your voice cannot be read:', e && e.message ? e.message : e); heard = t; } }
    if (!source) return null;
    if (ctx.state !== 'running') {
      if (now - askedAt > 500) { askedAt = now; ctx.resume().catch(() => {}); }
      return null;
    }
    analyser.getFloatTimeDomainData(sound.wave);
    analyser.getFloatFrequencyData(sound.db);
    return sound;
  }

  return { hear, close: shut, context: () => ctx };
}
