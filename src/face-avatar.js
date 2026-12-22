/* face-avatar.js — the avatar camera (PROTOTYPE; see docs/avatar-camera.md)
 *
 * Instead of a video track, a sender in avatar mode sends what its face is
 * doing: MediaPipe Face Landmarker's 52 ARKit blendshapes and the head's pose,
 * packed into FRAME_BYTES bytes a frame, a couple of dozen times a second, over
 * the room's existing data channels. Each receiver draws a cartoon head from
 * those numbers on a 2D canvas and shows the canvas's captured stream in the
 * peer's camera tile. Nothing of the picture itself ever leaves the device.
 *
 * Three parts, each usable alone:
 *   - the codec   (encodeFrame / decodeFrame): pure, base64 strings on the wire;
 *   - the tracker (startTracker): camera stream in, frames out, on the MediaPipe
 *     runtime video-effects.js already loads for backgrounds;
 *   - the renderer (createRenderer): frames in, canvas + MediaStream out.
 *
 * The renderer is Canvas 2D, on purpose: one WebGL context per remote avatar
 * would walk straight into Chromium's 16-context limit (KNOWLEDGE/learning.md,
 * keyed camera), which force-loses the oldest one — the user's own camera.
 *
 * Classic script, one global: FaceAvatar. Loads after video-effects.js (it
 * borrows its runtime loader) and before main.js.
 */
var FaceAvatar = (function () {
  'use strict';

  // --- Codec -----------------------------------------------------------------
  //
  //   byte 0       version (FRAME_VERSION)
  //   bytes 1-2    sequence number, uint16 LE (wraps)
  //   byte 3       flags: bit 0 = a face was found in this frame
  //   bytes 4-55   the 52 blendshapes, 0..1 as 0..255, in BLENDSHAPES order
  //   bytes 56-63  head rotation, unit quaternion (x, y, z, w) as int16 / 32767
  //   bytes 64-69  head translation in camera space, millimetres as int16
  //
  // Base64 on the wire (96 characters), so it rides the same JSON-ish messages
  // as everything else on the data channel, whatever its serialization.

  var FRAME_VERSION = 1;
  var FRAME_BYTES = 70;
  var FRAME_B64_CHARS = 96;

  // ARKit's 52: MediaPipe's own order minus its '_neutral' category, plus
  // 'tongueOut', which MediaPipe never reports (it stays 0) but other trackers
  // do — the wire carries the full set. Indexed by name on the way in, so a
  // runtime that reorders them cannot scramble a face.
  var BLENDSHAPES = [
    'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
    'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight', 'eyeBlinkLeft', 'eyeBlinkRight',
    'eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight',
    'eyeLookOutLeft', 'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight',
    'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight',
    'jawForward', 'jawLeft', 'jawOpen', 'jawRight', 'mouthClose',
    'mouthDimpleLeft', 'mouthDimpleRight', 'mouthFrownLeft', 'mouthFrownRight',
    'mouthFunnel', 'mouthLeft', 'mouthLowerDownLeft', 'mouthLowerDownRight',
    'mouthPressLeft', 'mouthPressRight', 'mouthPucker', 'mouthRight',
    'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower', 'mouthShrugUpper',
    'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight',
    'mouthUpperUpLeft', 'mouthUpperUpRight', 'noseSneerLeft', 'noseSneerRight',
    'tongueOut'
  ];
  var INDEX = {};
  BLENDSHAPES.forEach(function (n, i) { INDEX[n] = i; });

  // Where the head sits when nothing has been measured yet: straight on, half
  // a metre away (MediaPipe's camera space is centimetres, looking down −z).
  var REST_T = [0, 0, -50];

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function clamp01(v) { return clamp(+v || 0, 0, 1); }
  function i16(v) { return clamp(Math.round(+v || 0), -32767, 32767); }

  function normalizeQuat(q) {
    var x = +q[0] || 0, y = +q[1] || 0, z = +q[2] || 0, w = +q[3] || 0;
    var n = Math.sqrt(x * x + y * y + z * z + w * w);
    if (!(n > 1e-6)) return [0, 0, 0, 1];
    return [x / n, y / n, z / n, w / n];
  }

  function toBase64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  // frame: { seq, present, shapes (52 numbers, by index), q: [x,y,z,w], t: [x,y,z] cm }
  function encodeFrame(frame) {
    var buf = new Uint8Array(FRAME_BYTES);
    var dv = new DataView(buf.buffer);
    var shapes = (frame && frame.shapes) || [];
    var q = normalizeQuat((frame && frame.q) || [0, 0, 0, 1]);
    var t = (frame && frame.t) || REST_T;
    buf[0] = FRAME_VERSION;
    dv.setUint16(1, ((frame && frame.seq) | 0) & 0xffff, true);
    buf[3] = frame && frame.present ? 1 : 0;
    for (var i = 0; i < BLENDSHAPES.length; i++) buf[4 + i] = Math.round(clamp01(shapes[i]) * 255);
    for (var k = 0; k < 4; k++) dv.setInt16(56 + 2 * k, i16(q[k] * 32767), true);
    for (var j = 0; j < 3; j++) dv.setInt16(64 + 2 * j, i16((+t[j] || 0) * 10), true);
    return toBase64(buf);
  }

  // Untrusted input (it came off the wire): anything that is not exactly one
  // frame of this version is null, never an exception.
  function decodeFrame(s) {
    if (typeof s !== 'string' || s.length !== FRAME_B64_CHARS) return null;
    var bin;
    try { bin = atob(s); } catch (e) { return null; }
    if (bin.length !== FRAME_BYTES) return null;
    var buf = new Uint8Array(FRAME_BYTES);
    for (var i = 0; i < FRAME_BYTES; i++) buf[i] = bin.charCodeAt(i);
    if (buf[0] !== FRAME_VERSION) return null;
    var dv = new DataView(buf.buffer);
    var shapes = new Float32Array(BLENDSHAPES.length);
    for (var b = 0; b < BLENDSHAPES.length; b++) shapes[b] = buf[4 + b] / 255;
    var q = [];
    for (var k = 0; k < 4; k++) q.push(dv.getInt16(56 + 2 * k, true) / 32767);
    var t = [];
    for (var j = 0; j < 3; j++) t.push(dv.getInt16(64 + 2 * j, true) / 10);
    return { seq: dv.getUint16(1, true), present: !!(buf[3] & 1), shapes: shapes, q: normalizeQuat(q), t: t };
  }

  // MediaPipe's facial transformation matrix (4x4, column-major, camera space
  // in cm) → a unit quaternion and a translation. The upper 3x3 may carry the
  // face's scale, so its columns are normalised first.
  function poseFromMatrix(m) {
    if (!m || m.length < 16) return null;
    var c0 = [m[0], m[1], m[2]], c1 = [m[4], m[5], m[6]], c2 = [m[8], m[9], m[10]];
    function unit(c) { var n = Math.hypot(c[0], c[1], c[2]) || 1; return [c[0] / n, c[1] / n, c[2] / n]; }
    c0 = unit(c0); c1 = unit(c1); c2 = unit(c2);
    // r<row><col>
    var r00 = c0[0], r10 = c0[1], r20 = c0[2];
    var r01 = c1[0], r11 = c1[1], r21 = c1[2];
    var r02 = c2[0], r12 = c2[1], r22 = c2[2];
    var x, y, z, w, s;
    var tr = r00 + r11 + r22;
    if (tr > 0) {
      s = 0.5 / Math.sqrt(tr + 1);
      w = 0.25 / s; x = (r21 - r12) * s; y = (r02 - r20) * s; z = (r10 - r01) * s;
    } else if (r00 > r11 && r00 > r22) {
      s = 2 * Math.sqrt(1 + r00 - r11 - r22);
      w = (r21 - r12) / s; x = 0.25 * s; y = (r01 + r10) / s; z = (r02 + r20) / s;
    } else if (r11 > r22) {
      s = 2 * Math.sqrt(1 + r11 - r00 - r22);
      w = (r02 - r20) / s; x = (r01 + r10) / s; y = 0.25 * s; z = (r12 + r21) / s;
    } else {
      s = 2 * Math.sqrt(1 + r22 - r00 - r11);
      w = (r10 - r01) / s; x = (r02 + r20) / s; y = (r12 + r21) / s; z = 0.25 * s;
    }
    return { q: normalizeQuat([x, y, z, w]), t: [m[12], m[13], m[14]] };
  }

  // [{categoryName, score}] → 52 numbers in BLENDSHAPES order.
  function shapesFromCategories(categories) {
    var out = new Float32Array(BLENDSHAPES.length);
    (categories || []).forEach(function (c) {
      var i = c && INDEX[c.categoryName];
      if (i !== undefined) out[i] = clamp01(c.score);
    });
    return out;
  }

  // --- Tracker -------------------------------------------------------------

  var MODEL_FILE = 'face_landmarker.task';
  var SEND_HZ = 24;          // what a sender aims for
  var MIN_HZ = 10;           // what it steps down to when detection is slow
  var IDLE_EVERY = 6;        // with no face, send one frame in this many

  function runtimeApi() {
    return (typeof VideoEffects !== 'undefined' && VideoEffects.loadVisionRuntime) ? VideoEffects : null;
  }

  function modelUrl() {
    var api = runtimeApi();
    var base = api && api.visionAssetBase ? api.visionAssetBase() : 'assets/seg/';
    try { return new URL(base + MODEL_FILE, document.baseURI).href; } catch (e) { return base + MODEL_FILE; }
  }

  function isSupported() {
    if (typeof document === 'undefined' || !runtimeApi()) return false;
    var c = document.createElement('canvas');
    return typeof c.captureStream === 'function' && typeof c.getContext === 'function';
  }

  function createLandmarker(rt) {
    if (!rt || !rt.FaceLandmarker) return Promise.reject(new Error('FaceLandmarker missing from the vision runtime'));
    function make(delegate) {
      return rt.FaceLandmarker.createFromOptions(rt.fileset, {
        baseOptions: { modelAssetPath: modelUrl(), delegate: delegate },
        // MediaPipe takes over the GL context of the canvas it is given: hand it
        // a throwaway one (KNOWLEDGE/learning.md, camera background effects).
        canvas: delegate === 'GPU' ? document.createElement('canvas') : undefined,
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true
      });
    }
    return make('GPU').catch(function () { return make('CPU'); });
  }

  // Watches `rawStream` and calls onFrame(encoded, frame) for every frame worth
  // sending. Returns { ready: Promise, stop(), stats() }; `ready` rejects when
  // the runtime or the model cannot be loaded, and the caller falls back.
  function startTracker(rawStream, onFrame, opts) {
    opts = opts || {};
    var hz = opts.hz || SEND_HZ;
    var stopped = false, landmarker = null, timer = null;
    var seq = 0, tick = 0, lastTs = 0;
    var pose = { q: [0, 0, 0, 1], t: REST_T.slice() };
    var detectAvg = 0;
    var stats = { frames: 0, bytes: 0, ticks: 0, waits: 0, hz: hz, detectMs: 0, startedAt: performance.now() };

    var video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.srcObject = rawStream;

    function schedule(delay) {
      if (stopped) return;
      timer = setTimeout(step, Math.max(0, delay));
    }

    function step() {
      timer = null;
      if (stopped || !landmarker) return;
      var interval = 1000 / hz;
      if (video.readyState < 2 || !video.videoWidth) { stats.waits++; schedule(interval); return; }
      var t0 = performance.now();
      var ts = Math.max(t0, lastTs + 1);
      lastTs = ts;
      var res;
      try { res = landmarker.detectForVideo(video, ts); } catch (e) { res = null; }
      var spent = performance.now() - t0;
      // The first detection compiles the model's GPU programs (seconds on a
      // software renderer): it says nothing about the steady rate.
      if (tick > 0) detectAvg = detectAvg ? detectAvg * 0.9 + spent * 0.1 : spent;
      stats.detectMs = detectAvg;
      // Detection eating most of the frame budget is a device that cannot keep
      // up: step the rate down rather than starve the page.
      if (detectAvg > interval * 0.6 && hz > MIN_HZ) { hz = Math.max(MIN_HZ, hz - 2); stats.hz = hz; }

      var blend = res && res.faceBlendshapes && res.faceBlendshapes[0];
      var present = !!(blend && blend.categories && blend.categories.length);
      var matrix = res && res.facialTransformationMatrixes && res.facialTransformationMatrixes[0];
      if (present && matrix && matrix.data) {
        var p = poseFromMatrix(matrix.data);
        if (p) pose = p;
      }
      tick++;
      stats.ticks = tick;
      // With nobody in front of the camera a frame is only a sign of life: the
      // first one at once, then one in IDLE_EVERY.
      if (present || tick === 1 || tick % IDLE_EVERY === 0) {
        seq = (seq + 1) & 0xffff;
        var frame = {
          seq: seq,
          present: present,
          shapes: present ? shapesFromCategories(blend.categories) : new Float32Array(BLENDSHAPES.length),
          q: pose.q,
          t: pose.t
        };
        var encoded = encodeFrame(frame);
        stats.frames++;
        stats.bytes += FRAME_BYTES;
        try { onFrame(encoded, decodeFrame(encoded)); } catch (e) { /* a consumer's bug must not stop tracking */ }
      }
      schedule(interval - spent);
    }

    var api = runtimeApi();
    var ready = (api ? api.loadVisionRuntime() : Promise.reject(new Error('vision runtime unavailable')))
      .then(createLandmarker)
      .then(function (lm) {
        if (stopped) { try { lm.close(); } catch (e) { /* ignore */ } throw new Error('stopped'); }
        landmarker = lm;
        var playing = video.play();
        if (playing && playing.catch) playing.catch(function () {});
        schedule(0);
        return true;
      });

    return {
      ready: ready,
      stats: function () { return Object.assign({}, stats); },
      stop: function () {
        stopped = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (landmarker) { try { landmarker.close(); } catch (e) { /* ignore */ } landmarker = null; }
        try { video.pause(); } catch (e) { /* ignore */ }
        video.srcObject = null;
      }
    };
  }

  // --- Renderer --------------------------------------------------------------
  //
  // A head is an ellipsoid (cm). Every feature is a flat drawing laid on its
  // surface: the feature's centre and two tangent axes are projected, and the
  // 2D context is given that affine transform, so foreshortening, parallax and
  // roll come for free from one rotation. Features fade out as they turn away.

  var RX = 7.6, RY = 9.8, RZ = 8.6;
  var FOCAL = 60;            // perspective strength, cm
  // How much of the measured head rotation is drawn. The cartoon head is a
  // bare ellipsoid with no cheeks or jaw to carry a turn, so at full rotation a
  // 17° glance already pushes the nose to its outline; 0.7 reads as the same
  // turn. Drawing only — the wire carries the true pose.
  var ROT_GAIN = 0.7;
  var SMOOTH_MS = 45;        // time constant of the easing between frames
  var HEAD3D_MS = 30;        // 3d style: at most one draw per this (a 60 Hz page lands on 30 fps)
  var HEAD3D_IDLE_MS = 200;

  var PALETTES = {
    skin: ['#f2c9a8', '#e0ac85', '#c68863', '#a56b47', '#7d4f33', '#f6d7c3'],
    hair: ['#2b211c', '#5a3825', '#a0662f', '#d8b067', '#1b1b22', '#8b8f99'],
    shirt: ['#3d6fd6', '#d6573d', '#2f9e7a', '#8a55c9', '#d69a2f', '#3a4a5c'],
    bg: [['#1f2a3a', '#33465f'], ['#2a2131', '#4a3657'], ['#1d2e2a', '#2f4d45'], ['#2e2a1f', '#4d4532']]
  };

  function hash(s) {
    var h = 2166136261;
    s = String(s || '');
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  function paletteFor(seed) {
    var h = hash(seed);
    function pick(list, shift) { return list[(h >>> shift) % list.length]; }
    return { skin: pick(PALETTES.skin, 0), hair: pick(PALETTES.hair, 5), shirt: pick(PALETTES.shirt, 10), bg: pick(PALETTES.bg, 15) };
  }

  function shade(hex, f) {
    var n = parseInt(hex.slice(1), 16);
    var r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    function ch(c) { return clamp(Math.round(f < 0 ? c * (1 + f) : c + (255 - c) * f), 0, 255); }
    return 'rgb(' + ch(r) + ',' + ch(g) + ',' + ch(b) + ')';
  }

  function rotate(q, v) {
    var x = q[0], y = q[1], z = q[2], w = q[3];
    var tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
    return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
  }

  function add(a, b, k) { return [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]; }
  function normalize(v) { var n = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / n, v[1] / n, v[2] / n]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }

  // A point on the front of the head, with its outward normal and tangents.
  function surface(x, y, inset) {
    var zz = 1 - (x / RX) * (x / RX) - (y / RY) * (y / RY);
    var p = [x, y, RZ * Math.sqrt(Math.max(0, zz))];
    var n = normalize([p[0] / (RX * RX), p[1] / (RY * RY), p[2] / (RZ * RZ)]);
    if (inset) p = add(p, n, -inset);
    var u = normalize(cross([0, 1, 0], n));
    var v = cross(n, u);
    return { p: p, n: n, u: u, v: v };
  }

  var _styled = new Set();   // applyStyle of every live renderer that follows the setting

  // The finer skin and hair of the 3D head (avatar/gnm-shading.js): a prototype,
  // off unless asked for by hand. Never written by the app.
  function fineShading() {
    try {
      return new URLSearchParams(location.search).get('shading') === 'fine' || localStorage.getItem('avatar-shading') === 'fine';
    } catch (e) { return false; }
  }

  function createRenderer(opts) {
    opts = opts || {};
    var W = opts.width || 640, H = opts.height || 480;
    var mirror = !!opts.mirror;
    var pal = paletteFor(opts.seed);
    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');
    var stream = (typeof canvas.captureStream === 'function') ? canvas.captureStream(opts.fps || 30) : null;

    var cur = { shapes: new Float32Array(BLENDSHAPES.length), q: [0, 0, 0, 1], t: REST_T.slice(), present: 0 };
    var target = { shapes: new Float32Array(BLENDSHAPES.length), q: [0, 0, 0, 1], t: REST_T.slice(), present: 0 };
    var lastSeq = -1, lastAt = 0, frames = 0;
    // A line under the head while no face is reported ("Loading…", "Looking
    // for your face…"): for a self-view only. A self tile is mirrored by CSS,
    // so its caption is drawn mirrored to come out readable.
    var caption = null;
    var captionMirrored = !!opts.captionMirrored;
    var raf = null, lastStep = 0, lastDraw = 0, destroyed = false;
    // The GNM head (avatar/gnm-head.js) in the 3d style. Null while it loads,
    // for good if it cannot: draw() then paints the cartoon.
    var head3d = null;
    var style = null, styleGen = 0, ready3d = Promise.resolve(false);

    // Live: the next draw is in the new style (once its head has loaded).
    function applyStyle(next) {
      if (destroyed || next === style) return;
      style = next;
      styleGen++;
      if (head3d) { head3d.dispose(); head3d = null; }
      ready3d = style === '3d' ? loadHead3d(styleGen) : Promise.resolve(false);
    }

    function loadHead3d(gen) {
      return import(new URL('avatar/gnm-head.js', document.baseURI).href).then(function (mod) {
        if (destroyed || gen !== styleGen) return null;
        return mod.createHead({ seed: hash(opts.seed), skin: pal.skin, hair: pal.hair, shirt: pal.shirt, shapeNames: BLENDSHAPES, fine: fineShading() });
      }).then(function (head) {
        if (!head) return false;
        if (destroyed || gen !== styleGen) { head.dispose(); return false; }
        head3d = head;
        return true;
      }).catch(function (e) {
        console.warn('[Avatar] 3D head unavailable, drawing the cartoon:', e && e.message ? e.message : e);
        return false;
      });
    }

    // Draws the 3D head, or says it did not. A lost context is final for this
    // renderer: the cartoon needs none.
    function draw3d() {
      if (!head3d) return false;
      ctx.save();
      if (mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
      var ok = false;
      try { ok = head3d.draw(ctx, W, H, { shapes: cur.shapes, shape: S, q: cur.q, t: cur.t }); } catch (e) { /* the cartoon */ }
      ctx.restore();
      if (!ok) { head3d.dispose(); head3d = null; }
      return ok;
    }

    function moving() {
      for (var i = 0; i < cur.shapes.length; i++) if (Math.abs(cur.shapes[i] - target.shapes[i]) > 0.002) return true;
      var tq = target.q, dot = 0;
      for (var k = 0; k < 4; k++) dot += cur.q[k] * tq[k];
      return Math.abs(dot) < 0.999999 || Math.abs(cur.present - (target.present ? 1 : 0)) > 0.005 ||
        Math.abs(cur.t[0] - target.t[0]) + Math.abs(cur.t[1] - target.t[1]) + Math.abs(cur.t[2] - target.t[2]) > 0.02;
    }

    function S(name) { return cur.shapes[INDEX[name]]; }

    // cur.q scaled toward identity by ROT_GAIN (angle × gain, same axis).
    var drawQ = [0, 0, 0, 1];
    function updateDrawQ() {
      var q = cur.q, w = clamp(q[3], -1, 1);
      var sgn = w < 0 ? -1 : 1;
      var half = Math.acos(w * sgn);
      var sinH = Math.sin(half);
      if (sinH < 1e-6) { drawQ = [0, 0, 0, 1]; return; }
      var h2 = half * ROT_GAIN, k = Math.sin(h2) / sinH * sgn;
      drawQ = [q[0] * k, q[1] * k, q[2] * k, Math.cos(h2)];
    }

    // Head-local point → screen [x, y, depth].
    function project(view, v) {
      var r = rotate(drawQ, v);
      var k = view.s * FOCAL / (FOCAL - r[2]);
      var x = view.cx + r[0] * k;
      return [mirror ? W - x : x, view.cy - r[1] * k, r[2]];
    }

    // ctx transform for a flat drawing at `c` with axes u, v (head-local, cm):
    // unit +x runs along u, unit +y along v (screen-up for an upright head).
    function featureTransform(view, c, u, v) {
      var o = project(view, c), a = project(view, add(c, u, 1)), b = project(view, add(c, v, 1));
      ctx.setTransform(a[0] - o[0], a[1] - o[1], b[0] - o[0], b[1] - o[1], o[0], o[1]);
    }

    function facing(n) { return clamp((rotate(drawQ, n)[2] - 0.05) / 0.3, 0, 1); }

    function hull(points) {
      points.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
      function crossZ(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
      var lower = [], upper = [];
      points.forEach(function (p) {
        while (lower.length >= 2 && crossZ(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
        lower.push(p);
      });
      for (var i = points.length - 1; i >= 0; i--) {
        var p = points[i];
        while (upper.length >= 2 && crossZ(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
        upper.push(p);
      }
      upper.pop(); lower.pop();
      return lower.concat(upper);
    }

    function fillPoly(pts) {
      if (pts.length < 3) return;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fill();
    }

    function hairPoints(view, frontMin, backMin) {
      var pts = [];
      for (var li = 0; li <= 10; li++) {
        for (var oi = 0; oi < 24; oi++) {
          var lon = oi / 24 * Math.PI * 2;
          var front = Math.sin(lon) > 0;
          var latMin = front ? frontMin : backMin;
          var lat = latMin + (1.02 - latMin) * li / 10;
          var rr = Math.sqrt(Math.max(0, 1 - lat * lat)) * 1.06;
          pts.push(project(view, [RX * rr * Math.cos(lon), RY * lat * 1.04, RZ * rr * Math.sin(lon)]));
        }
      }
      return hull(pts);
    }

    function drawEye(view, side) {
      var Side = side > 0 ? 'Left' : 'Right';
      var f = surface(side * 2.85, 1.0, 0.35);
      var a = facing(f.n);
      if (a <= 0) return;
      var blink = S('eyeBlink' + Side);
      var open = clamp(1 - blink * 1.08, 0, 1) * (1 + S('eyeWide' + Side) * 0.35) * (1 - S('eyeSquint' + Side) * 0.25);
      var gx = side > 0 ? S('eyeLookOutLeft') - S('eyeLookInLeft') : S('eyeLookInRight') - S('eyeLookOutRight');
      var gy = S('eyeLookUp' + Side) - S('eyeLookDown' + Side);
      ctx.save();
      ctx.globalAlpha = a;
      featureTransform(view, f.p, [f.u[0] * 1.35, f.u[1] * 1.35, f.u[2] * 1.35], [f.v[0] * 0.8, f.v[1] * 0.8, f.v[2] * 0.8]);
      if (open < 0.1) {
        ctx.strokeStyle = shade(pal.skin, -0.55);
        ctx.lineWidth = 0.16;
        ctx.beginPath();
        ctx.moveTo(-1, 0.05); ctx.quadraticCurveTo(0, -0.35, 1, 0.05);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.ellipse(0, 0, 1, open, 0, 0, Math.PI * 2);
        ctx.fillStyle = '#f7f4ef';
        ctx.fill();
        ctx.save();
        ctx.clip();
        var px = clamp(gx, -1, 1) * 0.42, py = clamp(gy, -1, 1) * 0.3;
        ctx.beginPath(); ctx.ellipse(px, py, 0.5, 0.82, 0, 0, Math.PI * 2);
        ctx.fillStyle = '#4b3a2e'; ctx.fill();
        ctx.beginPath(); ctx.ellipse(px, py, 0.24, 0.4, 0, 0, Math.PI * 2);
        ctx.fillStyle = '#111'; ctx.fill();
        ctx.beginPath(); ctx.ellipse(px - 0.16, py + 0.2, 0.1, 0.16, 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fill();
        ctx.restore();
        ctx.strokeStyle = shade(pal.skin, -0.6);
        ctx.lineWidth = 0.14;
        ctx.beginPath(); ctx.ellipse(0, 0, 1, open, 0, Math.PI, 0, true); ctx.stroke();
      }
      ctx.restore();
    }

    function drawBrow(view, side) {
      var Side = side > 0 ? 'Left' : 'Right';
      var f = surface(side * 2.9, 2.6, 0);
      var a = facing(f.n);
      if (a <= 0) return;
      var down = S('browDown' + Side);
      var inner = S('browInnerUp') * 0.9 - down * 0.55;
      var outer = S('browOuterUp' + Side) * 0.9 - down * 0.4;
      ctx.save();
      ctx.globalAlpha = a;
      featureTransform(view, f.p, [f.u[0] * 1.6, f.u[1] * 1.6, f.u[2] * 1.6], f.v);
      ctx.strokeStyle = shade(pal.hair, -0.1);
      ctx.lineWidth = 0.42;
      ctx.lineCap = 'round';
      ctx.beginPath();
      // In this frame +x always runs along the head's own +x: the inner end
      // (toward the nose) is −side.
      ctx.moveTo(-side, inner);
      ctx.quadraticCurveTo(0, 0.38 + (inner + outer) * 0.5, side, outer - 0.15);
      ctx.stroke();
      ctx.restore();
    }

    function drawNose(view) {
      var f = surface(0, -1.1, 0);
      var a = facing(f.n);
      if (a <= 0) return;
      var tip = add(f.p, f.n, 1.4);
      var sneer = (S('noseSneerLeft') + S('noseSneerRight')) * 0.5;
      ctx.save();
      ctx.globalAlpha = a;
      featureTransform(view, tip, f.u, f.v);
      ctx.fillStyle = shade(pal.skin, -0.18);
      ctx.beginPath(); ctx.ellipse(0, 0.1, 0.95, 0.8, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = shade(pal.skin, 0.12);
      ctx.beginPath(); ctx.ellipse(-0.2, 0.35, 0.35, 0.3, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = shade(pal.skin, -0.55);
      [-1, 1].forEach(function (s) {
        ctx.beginPath(); ctx.ellipse(s * 0.45, -0.45 + sneer * 0.25, 0.22, 0.13, 0, 0, Math.PI * 2); ctx.fill();
      });
      ctx.restore();
    }

    function drawMouth(view) {
      var jaw = S('jawOpen');
      var f = surface((S('mouthLeft') - S('mouthRight')) * 0.6 + (S('jawLeft') - S('jawRight')) * 0.4, -4.5 - jaw * 0.5, 0);
      var a = facing(f.n);
      if (a <= 0) return;
      var smileL = S('mouthSmileLeft'), smileR = S('mouthSmileRight');
      var smile = (smileL + smileR) * 0.5;
      var stretch = (S('mouthStretchLeft') + S('mouthStretchRight')) * 0.5;
      var pucker = S('mouthPucker'), funnel = S('mouthFunnel');
      var halfW = 2.1 * (1 + 0.22 * smile + 0.18 * stretch - 0.42 * pucker - 0.25 * funnel);
      var open = clamp(jaw * 3.0 + funnel * 0.7 - S('mouthClose') * 1.5, 0, 3.4);
      var cornerL = 0.95 * smileL - 0.45 * S('mouthFrownLeft') + 0.12 * S('mouthDimpleLeft');
      var cornerR = 0.95 * smileR - 0.45 * S('mouthFrownRight') + 0.12 * S('mouthDimpleRight');
      var upper = 0.38 + 0.35 * (S('mouthUpperUpLeft') + S('mouthUpperUpRight')) * 0.5 - 0.2 * S('mouthRollUpper');
      var lower = -0.38 - open - 0.3 * (S('mouthLowerDownLeft') + S('mouthLowerDownRight')) * 0.5 + 0.2 * S('mouthRollLower');
      var press = (S('mouthPressLeft') + S('mouthPressRight')) * 0.5;
      upper *= 1 - press * 0.4; lower = Math.min(lower * (1 - press * 0.3), -0.2);
      var xl = halfW, xr = -halfW; // +x is the subject's left
      ctx.save();
      ctx.globalAlpha = a;
      featureTransform(view, f.p, f.u, f.v);
      // Lips.
      ctx.fillStyle = shade(pal.skin, -0.32);
      ctx.beginPath();
      ctx.moveTo(xr, cornerR);
      ctx.bezierCurveTo(xr * 0.45, upper, xl * 0.45, upper, xl, cornerL);
      ctx.bezierCurveTo(xl * 0.5, lower, xr * 0.5, lower, xr, cornerR);
      ctx.closePath();
      ctx.fill();
      if (open > 0.12) {
        var iu = 0.05 + (cornerL + cornerR) * 0.15, il = -open * 0.85;
        ctx.beginPath();
        ctx.moveTo(xr * 0.88, cornerR);
        ctx.bezierCurveTo(xr * 0.4, iu, xl * 0.4, iu, xl * 0.88, cornerL);
        ctx.bezierCurveTo(xl * 0.45, il, xr * 0.45, il, xr * 0.88, cornerR);
        ctx.closePath();
        ctx.fillStyle = '#3a1418';
        ctx.fill();
        ctx.save();
        ctx.clip();
        ctx.fillStyle = '#f4f0e8';
        ctx.fillRect(xr, iu - Math.min(0.42, open * 0.3), halfW * 2, 0.9);
        ctx.fillStyle = '#b8454f';
        ctx.beginPath(); ctx.ellipse(0, il + 0.1, halfW * 0.5, open * 0.25, 0, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      } else {
        ctx.strokeStyle = shade(pal.skin, -0.6);
        ctx.lineWidth = 0.13;
        ctx.beginPath();
        ctx.moveTo(xr, cornerR);
        ctx.quadraticCurveTo(0, (cornerL + cornerR) * 0.15 - 0.05, xl, cornerL);
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawCheeks(view) {
      var smile = (S('mouthSmileLeft') + S('mouthSmileRight')) * 0.5;
      var puff = S('cheekPuff');
      [-1, 1].forEach(function (side) {
        var Side = side > 0 ? 'Left' : 'Right';
        var f = surface(side * 4.3, -2.2, 0);
        var a = facing(f.n);
        if (a <= 0) return;
        var amt = 0.12 + 0.25 * S('cheekSquint' + Side) + 0.12 * smile + 0.15 * puff;
        ctx.save();
        ctx.globalAlpha = a * amt;
        featureTransform(view, f.p, f.u, f.v);
        var g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1.6 + puff * 0.6);
        g.addColorStop(0, '#ff6f7d'); g.addColorStop(1, 'rgba(255,111,125,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(0, 0, 1.6 + puff * 0.6, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      });
    }

    function drawEar(view, side) {
      var p = [side * RX * 0.97, 0.2, -0.6];
      var n = [side, 0, 0];
      var vis = clamp(Math.abs(rotate(drawQ, n)[0]) * 1.2, 0.35, 1);
      ctx.save();
      featureTransform(view, p, [0, 0, -1.3], [0, 2.1, 0]);
      ctx.globalAlpha = vis;
      ctx.fillStyle = shade(pal.skin, -0.08);
      ctx.beginPath(); ctx.ellipse(0, 0, 1, 1, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    function draw() {
      updateDrawQ();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      var bg = ctx.createLinearGradient(0, 0, 0, H);
      bg.addColorStop(0, pal.bg[1]); bg.addColorStop(1, pal.bg[0]);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);
      if (!draw3d()) drawCartoon();

      // Nobody in front of the camera: the head stays, dimmed.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (cur.present < 0.99) {
        ctx.fillStyle = 'rgba(10,12,18,' + ((1 - cur.present) * 0.5).toFixed(3) + ')';
        ctx.fillRect(0, 0, W, H);
      }
      if (caption && cur.present < 0.5) drawCaption(caption, 1 - cur.present * 2);
    }

    function drawCartoon() {
      // Distance → size, position → a gentle offset (the head stays in frame).
      var dist = clamp(-cur.t[2], 25, 120);
      var s = (H / 30) * clamp(50 / dist, 0.65, 1.45);
      var view = {
        cx: W / 2 + clamp(cur.t[0] / dist, -0.4, 0.4) * W * 0.5,
        cy: H * 0.46 - clamp(cur.t[1] / dist, -0.3, 0.3) * H * 0.4,
        s: s
      };
      var center = project(view, [0, 0, 0]);
      var up = rotate(drawQ, [0, 1, 0]);
      var roll = Math.atan2(up[0], up[1]) * (mirror ? -1 : 1);
      var jaw = S('jawOpen');

      // Shoulders follow the head a little, never all the way.
      var bx = W / 2 + (center[0] - W / 2) * 0.35;
      var top = center[1] + RY * s * 1.05;
      ctx.fillStyle = shade(pal.skin, -0.15);
      ctx.fillRect(center[0] - RX * s * 0.42, center[1], RX * s * 0.84, top - center[1] + s * 2);
      ctx.fillStyle = pal.shirt;
      ctx.beginPath();
      ctx.moveTo(bx - W * 0.42, H + 2);
      ctx.bezierCurveTo(bx - W * 0.4, top + s * 1.5, bx - W * 0.18, top, bx, top + s * 0.6);
      ctx.bezierCurveTo(bx + W * 0.18, top, bx + W * 0.4, top + s * 1.5, bx + W * 0.42, H + 2);
      ctx.closePath();
      ctx.fill();

      // Hair behind, ears, head, hair in front.
      ctx.fillStyle = pal.hair;
      fillPoly(hairPoints(view, 0.5, -0.25));
      drawEar(view, -1); drawEar(view, 1);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      var hl = project(view, surface(-2.5, 3, 0).p);
      var g = ctx.createRadialGradient(hl[0], hl[1], 0, hl[0], hl[1], RY * s * 1.6);
      g.addColorStop(0, shade(pal.skin, 0.18)); g.addColorStop(0.55, pal.skin); g.addColorStop(1, shade(pal.skin, -0.3));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(center[0], center[1] + jaw * s * 0.25, RX * s, RY * s * (1 + jaw * 0.05), roll, 0, Math.PI * 2);
      ctx.fill();
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(center[0], center[1], RX * s * 1.08, RY * s * 1.08, roll, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = pal.hair;
      fillPoly(hairPoints(view, 0.52, 0.52));
      ctx.restore();

      drawCheeks(view);
      drawBrow(view, -1); drawBrow(view, 1);
      drawEye(view, -1); drawEye(view, 1);
      drawNose(view);
      drawMouth(view);
    }

    function drawCaption(text, alpha) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (captionMirrored) { ctx.translate(W, 0); ctx.scale(-1, 1); }
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.font = '600 ' + Math.round(H / 22) + 'px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      var tw = Math.min(W * 0.9, ctx.measureText(text).width + H / 14);
      var th = H / 13, y = H * 0.9;
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(W / 2 - tw / 2, y - th / 2, tw, th, th / 2);
      else ctx.rect(W / 2 - tw / 2, y - th / 2, tw, th);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(text, W / 2, y, W * 0.86);
      ctx.restore();
    }

    function ease(dt) {
      var k = 1 - Math.exp(-dt / SMOOTH_MS);
      for (var i = 0; i < cur.shapes.length; i++) cur.shapes[i] += (target.shapes[i] - cur.shapes[i]) * k;
      var tq = target.q;
      var dot = cur.q[0] * tq[0] + cur.q[1] * tq[1] + cur.q[2] * tq[2] + cur.q[3] * tq[3];
      var sgn = dot < 0 ? -1 : 1;
      cur.q = normalizeQuat([0, 1, 2, 3].map(function (j) { return cur.q[j] + (tq[j] * sgn - cur.q[j]) * k; }));
      for (var j = 0; j < 3; j++) cur.t[j] += (target.t[j] - cur.t[j]) * k;
      cur.present += ((target.present ? 1 : 0) - cur.present) * k;
    }

    function loop(now) {
      raf = null;
      if (destroyed) return;
      // The 3D head costs milliseconds of CPU a draw: 30 a second while it
      // moves, a few while it does not (never none: the captured track of a
      // canvas nobody draws on sends no frames).
      if (head3d && now - lastDraw < (moving() ? HEAD3D_MS : HEAD3D_IDLE_MS)) {
        raf = requestAnimationFrame(loop);
        return;
      }
      lastDraw = now;
      var dt = lastStep ? Math.min(200, now - lastStep) : 16;
      lastStep = now;
      ease(dt);
      draw();
      raf = requestAnimationFrame(loop);
    }

    // A style given by the caller is fixed; otherwise it follows the setting.
    applyStyle(opts.style || readStyle());
    if (!opts.style) _styled.add(applyStyle);

    draw();
    if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(loop);

    return {
      canvas: canvas,
      stream: stream,
      // Resolves once the style is settled: true = the 3D head is drawing.
      ready3d: function () { return ready3d; },
      is3d: function () { return !!head3d; },
      // A newer frame replaces the target; an older or repeated one (the
      // sequence wraps at 16 bits) is dropped. Returns whether it was taken.
      push: function (frame) {
        if (destroyed || !frame || !frame.shapes) return false;
        if (lastSeq >= 0) {
          var d = (frame.seq - lastSeq) & 0xffff;
          if (d === 0 || d > 0x8000) return false;
        }
        lastSeq = frame.seq;
        target = { shapes: Float32Array.from(frame.shapes), q: normalizeQuat(frame.q), t: frame.t.slice(), present: !!frame.present };
        lastAt = performance.now();
        frames++;
        return true;
      },
      lastAt: function () { return lastAt; },
      setCaption: function (text) { caption = text ? String(text) : null; },
      caption: function () { return caption; },
      frames: function () { return frames; },
      // Test hooks: jump straight to the target and draw, with no animation frame.
      _settle: function () { ease(1e6); draw(); },
      _state: function () { return cur; },
      destroy: function () {
        destroyed = true;
        _styled.delete(applyStyle);
        if (raf) { try { cancelAnimationFrame(raf); } catch (e) { /* ignore */ } raf = null; }
        if (head3d) { head3d.dispose(); head3d = null; }
        if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
        canvas.width = 0; canvas.height = 0;
      }
    };
  }

  // --- Self-view: a tracker driving a renderer --------------------------------
  //
  // What the camera button (main.js) and the Settings preview show you: your
  // own avatar, at once — "Loading…" while the runtime and model arrive, then
  // "Looking for your face…" whenever none is in view. onFrame also receives
  // every frame, for sending. `ready` rejects when tracking cannot start; the
  // caption then says so.
  //
  // opts: { seed, captionMirrored, loadingText, searchingText, failedText, onFrame }
  function startSelfView(rawStream, opts) {
    opts = opts || {};
    var renderer = createRenderer({ seed: opts.seed, captionMirrored: opts.captionMirrored });
    renderer.setCaption(opts.loadingText || 'Loading your avatar…');
    var stopped = false;
    // Through the public object, so a test (or a future tracker) can stand in.
    var tracker = api.startTracker(rawStream, function (encoded, frame) {
      renderer.push(frame);
      if (opts.onFrame) opts.onFrame(encoded, frame);
    });
    var ready = tracker.ready.then(function () {
      if (!stopped) renderer.setCaption(opts.searchingText || 'Looking for your face…');
      return true;
    }, function (err) {
      if (!stopped) renderer.setCaption(opts.failedText || 'Avatar unavailable');
      throw err;
    });
    return {
      raw: rawStream,
      stream: renderer.stream,
      renderer: renderer,
      tracker: tracker,
      ready: ready,
      stop: function () {
        if (stopped) return;
        stopped = true;
        tracker.stop();
        renderer.destroy();
      }
    };
  }

  // --- The mode: Settings → Video → Avatar camera -----------------------------
  //
  // Stored as '1' or absent (off), so a key nobody wrote means off. Both
  // documents draw the switch with renderModeToggle(); a change made in one
  // reaches the other through the `storage` event.

  var MODE_KEY = 'avatar-mode';
  var STYLE_KEY = 'avatar-style';
  var _onMode = null;

  function readMode() {
    try { return localStorage.getItem(MODE_KEY) === '1'; } catch (e) { return false; }
  }

  function writeMode(on) {
    on = !!on;
    try {
      if (on) localStorage.setItem(MODE_KEY, '1');
      else localStorage.removeItem(MODE_KEY);
    } catch (e) { /* private mode — nothing to remember it in */ }
    return on;
  }

  // Which head is drawn, on THIS device, for every avatar (the frames are the
  // same): 'cartoon' (absent) or '3d', the GNM head. Settings → Video → 3D
  // avatars, or ?avatar=3d for one page load (until the switch is used).
  var _styleFromUrl = (function () {
    try { return new URLSearchParams(location.search).get('avatar') === '3d'; } catch (e) { return false; }
  })();
  var _styleToggles = [];

  function readStyle() {
    if (_styleFromUrl) return '3d';
    try { return localStorage.getItem(STYLE_KEY) === '3d' ? '3d' : 'cartoon'; } catch (e) { return 'cartoon'; }
  }

  // Redraws every avatar on this page in the current style, and its switches.
  function applyStyleSetting() {
    var style = readStyle();
    _styled.forEach(function (fn) { fn(style); });
    _styleToggles.forEach(function (t) { t.sync(); });
  }

  function setStyle(style) {
    _styleFromUrl = false;
    try {
      if (style === '3d') localStorage.setItem(STYLE_KEY, '3d');
      else localStorage.removeItem(STYLE_KEY);
    } catch (e) { /* private mode */ }
    applyStyleSetting();
  }

  // The other window (preferences ↔ main): no bridge needed in either page.
  // A null key is localStorage.clear().
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', function (e) {
      if (e.key !== STYLE_KEY && e.key !== null) return;
      _styleFromUrl = false;
      applyStyleSetting();
    });
  }

  function renderStyleToggle(el, opts) {
    opts = opts || {};
    if (!el || typeof VideoEffects === 'undefined' || !VideoEffects.renderToggle) return null;
    var toggle = VideoEffects.renderToggle(el, {
      id: opts.id,
      label: opts.label || '3D avatars',
      title: opts.title,
      read: function () { return readStyle() === '3d'; },
      apply: function (on) { setStyle(on ? '3d' : 'cartoon'); }
    });
    _styleToggles.push(toggle);
    return toggle;
  }

  function setMode(on) {
    on = writeMode(on);
    if (_onMode) { try { _onMode(on); } catch (e) { /* ignore */ } }
    return on;
  }

  function onModeChange(fn) { _onMode = typeof fn === 'function' ? fn : null; }

  function renderModeToggle(el, opts) {
    opts = opts || {};
    if (!el || typeof VideoEffects === 'undefined' || !VideoEffects.renderToggle) return null;
    return VideoEffects.renderToggle(el, {
      id: opts.id,
      label: opts.label || 'Avatar camera',
      title: opts.title,
      read: readMode,
      onChange: opts.onChange,
      apply: setMode
    });
  }

  var api = {
    MODE_KEY: MODE_KEY,
    STYLE_KEY: STYLE_KEY,
    readStyle: readStyle,
    setStyle: setStyle,
    renderStyleToggle: renderStyleToggle,
    readMode: readMode,
    writeMode: writeMode,
    setMode: setMode,
    onModeChange: onModeChange,
    renderModeToggle: renderModeToggle,
    startSelfView: startSelfView,
    FRAME_VERSION: FRAME_VERSION,
    FRAME_BYTES: FRAME_BYTES,
    FRAME_B64_CHARS: FRAME_B64_CHARS,
    BLENDSHAPES: BLENDSHAPES,
    SEND_HZ: SEND_HZ,
    MODEL_FILE: MODEL_FILE,
    encodeFrame: encodeFrame,
    decodeFrame: decodeFrame,
    poseFromMatrix: poseFromMatrix,
    shapesFromCategories: shapesFromCategories,
    paletteFor: paletteFor,
    modelUrl: modelUrl,
    isSupported: isSupported,
    startTracker: startTracker,
    createRenderer: createRenderer
  };
  return api;
})();
