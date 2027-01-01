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
  function decodeFrame(s, hands, tongueSide, tongueUp) {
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
    return { seq: dv.getUint16(1, true), present: !!(buf[3] & 1), shapes: shapes, q: normalizeQuat(q), t: t, hands: decodeHands(hands), tongueSide: decodeTongueSide(tongueSide), tongueUp: decodeTongueUp(tongueUp) };
  }

  // Which side the tongue points to rides beside the frame too (`t` of
  // avatar-frame), like the hands: a whole number, -100 to 100, + toward the
  // subject's left (the picture's right). Straight, or no tongue = no field.
  function encodeTongueSide(side) { return Math.round(clamp(+side || 0, -1, 1) * 100) || null; }
  function decodeTongueSide(v) { return Number.isInteger(v) && Math.abs(v) <= 100 ? v / 100 : 0; }
  // And how far up it points (`u`): 1 to 100, 50 is straight at the camera. Hanging,
  // or no tongue = no field. An older build draws it hanging.
  function encodeTongueUp(up) { return Math.round(clamp01(+up || 0) * 100) || null; }
  function decodeTongueUp(v) { return Number.isInteger(v) && v > 0 && v <= 100 ? v / 100 : 0; }

  // --- Hands -----------------------------------------------------------------
  //
  // Hands ride beside the face frame, in a second string (`h` of avatar-frame),
  // because a FACE frame of any other length is refused by every build that
  // knows only faces. No hands = no string.
  //
  //   byte 0       version (HANDS_VERSION)
  //   then, per hand (at most one left and one right), HAND_BYTES:
  //     byte 0     bit 0 = the subject's RIGHT hand
  //     1-6        its centre in camera space, millimetres as int16 (the same
  //                space as the head's translation)
  //     7-69       the 21 landmarks around that centre, x right, y up, z toward
  //                the camera, millimetres as int8

  var HANDS_VERSION = 1;
  var HAND_BYTES = 70;
  var HAND_POINTS = 21;

  function handsChars(n) { return Math.ceil((1 + n * HAND_BYTES) / 3) * 4; }

  // hands: [{ right, p: [x, y, z] cm, pts: 63 numbers, cm }]
  function encodeHands(hands) {
    var n = Math.min(2, (hands || []).length);
    if (!n) return null;
    var buf = new Uint8Array(1 + n * HAND_BYTES);
    var dv = new DataView(buf.buffer);
    buf[0] = HANDS_VERSION;
    for (var i = 0; i < n; i++) {
      var at = 1 + i * HAND_BYTES, h = hands[i];
      buf[at] = h.right ? 1 : 0;
      for (var j = 0; j < 3; j++) dv.setInt16(at + 1 + 2 * j, i16((+h.p[j] || 0) * 10), true);
      for (var k = 0; k < HAND_POINTS * 3; k++) dv.setInt8(at + 7 + k, clamp(Math.round((+h.pts[k] || 0) * 10), -127, 127));
    }
    return toBase64(buf);
  }

  // Untrusted, like decodeFrame: anything malformed is "no hands".
  function decodeHands(s) {
    if (typeof s !== 'string' || (s.length !== handsChars(1) && s.length !== handsChars(2))) return [];
    var bin;
    try { bin = atob(s); } catch (e) { return []; }
    var n = (bin.length - 1) / HAND_BYTES;
    if ((n !== 1 && n !== 2) || bin.charCodeAt(0) !== HANDS_VERSION) return [];
    var buf = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    var dv = new DataView(buf.buffer), out = [];
    for (var h = 0; h < n; h++) {
      var at = 1 + h * HAND_BYTES, p = [], pts = new Float32Array(HAND_POINTS * 3);
      for (var j = 0; j < 3; j++) p.push(dv.getInt16(at + 1 + 2 * j, true) / 10);
      for (var k = 0; k < pts.length; k++) pts[k] = dv.getInt8(at + 7 + k) / 10;
      out.push({ right: !!(buf[at] & 1), p: p, pts: pts });
    }
    if (n === 2 && out[0].right === out[1].right) out.pop();
    return out;
  }

  // The camera MediaPipe's face geometry assumes; hands must share it to land
  // in the right place beside the head.
  var CAMERA_VFOV = 63 * Math.PI / 180;

  // HandLandmarker's result → hands. A hand's shape is its world landmarks
  // (metres, true to scale); its distance is how large that shape is in the
  // picture. `handedness` is anatomical for an UNMIRRORED picture, which a raw
  // camera is. One hand a side: of two claiming the same, the less sure one is
  // the other.
  function handsFromResult(res, w, h) {
    var lms = (res && res.landmarks) || [], worlds = (res && res.worldLandmarks) || [];
    var sides = (res && (res.handedness || res.handednesses)) || [];
    var focal = h / 2 / Math.tan(CAMERA_VFOV / 2), out = [];
    for (var i = 0; i < Math.min(2, lms.length); i++) {
      var lm = lms[i], wl = worlds[i], side = sides[i] && sides[i][0];
      if (!wl || !side || lm.length < HAND_POINTS || wl.length < HAND_POINTS) continue;
      var c = [0, 0], o = [0, 0, 0], k;
      for (k = 0; k < HAND_POINTS; k++) {
        c[0] += (lm[k].x - 0.5) * w / HAND_POINTS; c[1] += (0.5 - lm[k].y) * h / HAND_POINTS;
        o[0] += wl[k].x / HAND_POINTS; o[1] += wl[k].y / HAND_POINTS; o[2] += wl[k].z / HAND_POINTS;
      }
      var px = 0, m = 0, pts = new Float32Array(HAND_POINTS * 3);
      for (k = 0; k < HAND_POINTS; k++) {
        var x = wl[k].x - o[0], y = o[1] - wl[k].y;
        px += Math.pow((lm[k].x - 0.5) * w - c[0], 2) + Math.pow((0.5 - lm[k].y) * h - c[1], 2);
        m += x * x + y * y;
        pts[3 * k] = x * 100; pts[3 * k + 1] = y * 100; pts[3 * k + 2] = (o[2] - wl[k].z) * 100;
      }
      if (!(px > 0) || !(m > 0)) continue;
      var dist = clamp(focal * Math.sqrt(m / px) * 100, 10, 300);
      out.push({ right: side.categoryName === 'Right', score: +side.score || 0, p: [c[0] / focal * dist, c[1] / focal * dist, -dist], pts: pts, lm: lm });
    }
    if (out.length === 2 && out[0].right === out[1].right) {
      var weak = out[0].score < out[1].score ? out[0] : out[1];
      weak.right = !weak.right;
    }
    return out;
  }

  // --- Tongue ----------------------------------------------------------------
  //
  // MediaPipe has no tongueOut. A small network of our own reads the mouth's
  // pixels (src/avatar/tongue.js, src/assets/avatar/tongue.bin): how surely the
  // tongue is out, and where its tip is. This is what is made of its answers.

  var TONGUE_FILE = 'assets/avatar/tongue.bin';
  var TONGUE_SURE_MS = 70;          // time constant of the certainty, between looks that are not sure
  var TONGUE_CERTAIN = [0.15, 0.8];    // a look below the first or above the second is believed at once
  // Lengths are in the mouth frame's unit, S: about half a face.
  var TONGUE_SURE = [0.4, 0.6];     // in below the first, out above the second, else as before
  var TONGUE_LONG = [0.08, 0.42];   // from the mouth's corners to the tip: just out, and all the way
  var TONGUE_SHORT = 0.45;          // tongueOut of one that is just out: less would not clear the avatar's lips
  var TONGUE_SIDE = [0.035, 0.18];  // straight below the first, full at the second
  var TONGUE_FORWARD = 0.22;        // how far a tongue that is out stands in front of the lips
  var TONGUE_UP = [0.05, -0.07];    // its tip below the mouth's corners: it hangs from the first on, points up from the second
  var TONGUE_LONG_UP = [0.03, 0.18];   // TONGUE_LONG of one that points up: people reach less far, and the network says less than it is

  // → { feed(answer, turned, ms) → { out: 0-1, side: -1 to 1, up: 0-1 }, reset() }. answer:
  // tongue.js's { p, x, y }, or null when the mouth was not seen; turned: where the face
  // points, [to the picture's right, up], as sines; ms: since the
  // look before. A tongue is quick: a certain look acts at once, and only doubtful
  // ones are averaged, so that one of those puts no tongue out. How far and which
  // way is followed as it is, small trembling aside: the renderer eases what it draws.
  function follow(from, to, ms) {
    var d = to - from;
    return from + d * Math.min(1, (0.35 + Math.abs(d) * 4) * ms / 42);
  }
  var NO_TONGUE = { out: 0, side: 0, up: 0 };
  function createTongueState() {
    var none = NO_TONGUE, sure = 0, on = false, now = none;
    return {
      reset: function () { sure = 0; on = false; now = none; },
      feed: function (a, turned, ms) {
        ms = clamp(ms || 0, 10, 100);
        sure += ((a ? a.p : 0) - sure) * (1 - Math.exp(-ms / (a ? TONGUE_SURE_MS : TONGUE_SURE_MS * 3)));
        if (a && (a.p > TONGUE_CERTAIN[1] ? a.p > sure : a.p < TONGUE_CERTAIN[0] && a.p < sure)) sure = a.p;
        on = sure > TONGUE_SURE[on ? 0 : 1];
        if (!on) now = none;
        else if (a) {
          // A turned head carries a straight tongue to one side of the lips, one held
          // back carries it up.
          var x = a.x - TONGUE_FORWARD * (turned ? turned[0] : 0), y = a.y + TONGUE_FORWARD * (turned ? turned[1] : 0);
          var up = clamp01((TONGUE_UP[0] - y) / (TONGUE_UP[0] - TONGUE_UP[1])), away = (Math.abs(x) - TONGUE_SIDE[0]) / (TONGUE_SIDE[1] - TONGUE_SIDE[0]);
          var from = TONGUE_LONG[0] + (TONGUE_LONG_UP[0] - TONGUE_LONG[0]) * up, to = TONGUE_LONG[1] + (TONGUE_LONG_UP[1] - TONGUE_LONG[1]) * up;
          var next = { out: TONGUE_SHORT + (1 - TONGUE_SHORT) * clamp01((Math.hypot(x, y) - from) / (to - from)), side: clamp01(away) * (x < 0 ? -1 : 1), up: up };
          // One that comes out does so on its side, not by way of the middle.
          now = now.out ? { out: follow(now.out, next.out, ms), side: follow(now.side, next.side, ms), up: follow(now.up, next.up, ms) } : { out: follow(0, next.out, ms), side: next.side, up: next.up };
        }
        return now;
      }
    };
  }

  function isComputer() {
    var n = typeof navigator === 'undefined' ? {} : navigator;
    return !(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) &&
      !/Mobi|Android|iPhone|iPad|iPod/i.test(n.userAgent || '') &&
      !((n.maxTouchPoints || 0) > 1 && /Mac/.test(n.platform || ''));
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
  var HAND_MODEL_FILE = 'hand_landmarker.task';
  var HAIR_MODEL_FILE = 'hair_segmenter.tflite';
  var TRAITS_EVERY_MS = 1000;   // repeated, so that who joins late has them within a second
  var HANDS_EVERY = 2;       // ticks between two looks at a hand in view
  var SEND_HZ = 24;          // what a sender aims for
  var MIN_HZ = 10;           // what it steps down to when detection is slow
  var IDLE_EVERY = 6;        // with no face, send one frame in this many

  function runtimeApi() {
    return (typeof VideoEffects !== 'undefined' && VideoEffects.loadVisionRuntime) ? VideoEffects : null;
  }

  function modelUrl(file) {
    file = file || MODEL_FILE;
    var api = runtimeApi();
    var base = api && api.visionAssetBase ? api.visionAssetBase() : 'assets/seg/';
    try { return new URL(base + file, document.baseURI).href; } catch (e) { return base + file; }
  }

  function isSupported() {
    if (typeof document === 'undefined' || !runtimeApi()) return false;
    var c = document.createElement('canvas');
    return typeof c.captureStream === 'function' && typeof c.getContext === 'function';
  }

  function createLandmarker(rt, faces) {
    if (!rt || !rt.FaceLandmarker) return Promise.reject(new Error('FaceLandmarker missing from the vision runtime'));
    function make(delegate) {
      var canvas = delegate === 'GPU' ? document.createElement('canvas') : undefined;
      return rt.FaceLandmarker.createFromOptions(rt.fileset, {
        baseOptions: { modelAssetPath: modelUrl(), delegate: delegate },
        // MediaPipe takes over the GL context of the canvas it is given: hand it
        // a throwaway one (KNOWLEDGE/learning.md, camera background effects).
        canvas: canvas,
        runningMode: 'VIDEO',
        numFaces: faces || 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true
      }).then(function (lm) {
        // close() leaves the context to the garbage collector, and a page has 16.
        var close = lm.close;
        if (canvas && close) lm.close = function () {
          close.call(lm);
          var gl = canvas.getContext('webgl2'), ext = gl && gl.getExtension('WEBGL_lose_context');
          if (ext) ext.loseContext();
        };
        return lm;
      });
    }
    return make('GPU').catch(function () { return make('CPU'); });
  }

  function createHandLandmarker(rt) {
    if (!rt || !rt.HandLandmarker) return Promise.reject(new Error('HandLandmarker missing from the vision runtime'));
    function make(delegate) {
      return rt.HandLandmarker.createFromOptions(rt.fileset, {
        baseOptions: { modelAssetPath: modelUrl(HAND_MODEL_FILE), delegate: delegate },
        canvas: delegate === 'GPU' ? document.createElement('canvas') : undefined,
        runningMode: 'VIDEO',
        numHands: 2
      });
    }
    return make('GPU').catch(function () { return make('CPU'); });
  }

  // Finds hair in a picture, for the "looks like me" avatar: segment(canvas) →
  // Promise of a Float32Array, 0-1, one value a pixel. Loaded at the first use.
  function createHairSegmenter(rt) {
    var made = null, closed = false;
    return {
      segment: function (canvas) {
        if (!made) {
          made = rt.ImageSegmenter.createFromOptions(rt.fileset, {
            baseOptions: { modelAssetPath: modelUrl(HAIR_MODEL_FILE), delegate: 'CPU' },
            runningMode: 'IMAGE', outputCategoryMask: false, outputConfidenceMasks: true
          });
        }
        return made.then(function (seg) {
          if (closed) return null;
          var res = seg.segment(canvas), masks = res.confidenceMasks || [], m = masks[masks.length - 1];
          var out = m ? Float32Array.from(m.getAsFloat32Array()) : null;
          masks.forEach(function (x) { x.close(); });
          return out;
        });
      },
      close: function () { closed = true; if (made) made.then(function (seg) { seg.close(); }).catch(function () {}); }
    };
  }

  // A photo's name: another picture, another name.
  function photoId(bytes) {
    var h = 2166136261;
    for (var i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619);
    return (h >>> 0).toString(36) + bytes.length.toString(36);
  }

  // Watches `rawStream` and calls onFrame(encoded, frame, extras) for every frame
  // worth sending; extras is { hands, tongueSide, tongueUp, traits, cut }, each as it goes on the wire, null
  // with no hand in view, with no tongue to one side or up, and between two sendings of
  // what the sender looks like (for the avatar that does), and photo: { id, bytes }
  // beside the traits once there is one (null then means: not, or not any more). Hands and
  // tongue follow their settings live, and neither can stop the face: a hand
  // model that will not load is an avatar without hands. Returns { ready: Promise, setSource(stream), stop(), stats() }; `ready` rejects when
  // the runtime or the model cannot be loaded, and the caller falls back.
  // For a head drawn over the picture (startHeadSwap): opts.grab(video) copies the
  // picture and returns the copy, which is what is then looked at, and
  // opts.onLook({ present, shapes, q, t, tongueSide, tongueUp, hands, landmarks, joins }) is told about that very
  // picture in the same task. opts.hands === true: always look for hands, whatever
  // the setting, and in that same picture: `hands` holds this look's only, never
  // an older one's.
  var _measuring = new Set();   // who wants the measured traits without that avatar being worn (measure())
  var _measured = null;         // the last ones, on this page only
  var _calm = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  var _trackers = 0;            // running on this page
  var _watching = new Set();    // who wants every frame a tracker of this page makes (watch())
  // --- Your pictures, taken once (avatar/setup.js) and kept on this device: the 3D
  // picture of your skin and hair (avatar/photo.js) and the measured traits. Every style
  // of "looks like me" is made from them. ME_KEY only says that there are some, and
  // tells the other window.
  var ME_KEY = 'avatar-me', ME_DB = 'voxal-avatar', ME_STORE = 'me';
  // The haircut chosen for them in place of the pictures' own hair (avatar/haircut.js),
  // as it travels. Absent: their own.
  var CUT_KEY = 'avatar-hair';
  var _me = null, _meState = '';   // '' | 'reading' | 'read': what _me is worth
  function meStore(mode, fn) {
    return new Promise(function (resolve, reject) {
      var open = indexedDB.open(ME_DB, 1);
      open.onupgradeneeded = function () { open.result.createObjectStore(ME_STORE); };
      open.onerror = function () { reject(open.error); };
      open.onsuccess = function () {
        var db = open.result, t = db.transaction(ME_STORE, mode), req;
        try { req = fn(t.objectStore(ME_STORE)); } catch (e) { db.close(); reject(e); return; }
        t.oncomplete = function () { db.close(); resolve(req.result); };
        t.onerror = t.onabort = function () { db.close(); reject(t.error || new Error('not stored')); };
      };
    });
  }
  function hasMe() {
    if (_me) return true;
    try { return !!localStorage.getItem(ME_KEY); } catch (e) { return false; }
  }
  function validMe(m) {
    return m && m.photo instanceof Uint8Array && m.photo.length && typeof m.traits === 'string' ? { photo: { id: photoId(m.photo), bytes: m.photo }, traits: m.traits } : null;
  }
  // They, null for none, undefined while they are being read.
  function keptMe() {
    if (_meState === 'read') return _me;
    if (_meState !== 'reading') readMe();
    return undefined;
  }
  function readMe() {
    if (!hasMe()) { _meState = 'read'; _me = null; return Promise.resolve(null); }
    _meState = 'reading';
    return meStore('readonly', function (s) { return s.get('me'); }).then(validMe, function () { return null; }).then(function (m) {
      if (_meState === 'reading') { _me = m; _meState = 'read'; }
      return _me;
    });
  }
  // me: { photo: Uint8Array, traits: as they travel }. Without a database (a private
  // window) they last as long as this page.
  function saveMe(me) {
    _me = validMe(me); _meState = 'read';
    return meStore('readwrite', function (s) { return s.put({ photo: me.photo, traits: me.traits }, 'me'); }).then(function () {
      try { localStorage.setItem(ME_KEY, String(Date.now())); } catch (e) { /* this page only */ }
      return true;
    }, function (e) { console.warn('[Avatar] your pictures could not be kept:', e && e.message ? e.message : e); return false; }).then(function (kept) { syncPickers(); return kept; });
  }
  function readCut() {
    try {
      var text = localStorage.getItem(CUT_KEY) || '';
      return text.length <= 32 && /^[A-Za-z0-9+/]+=*$/.test(text) ? text : '';
    } catch (e) { return ''; }
  }
  // '' for their own hair. What runs reads it at its next picture (startTracker).
  function saveCut(text) {
    try { if (text) localStorage.setItem(CUT_KEY, text); else localStorage.removeItem(CUT_KEY); } catch (e) { return false; }
    return true;
  }
  // When the database keeps them after all, they are not said to be gone.
  function forgetMe() {
    var had = null, cut = readCut();
    _me = null; _meState = 'read';
    try { had = localStorage.getItem(ME_KEY); localStorage.removeItem(ME_KEY); } catch (e) { /* nothing there */ }
    saveCut('');
    syncPickers();
    return meStore('readwrite', function (s) { return s.delete('me'); }).then(function () { return true; }, function (e) {
      console.warn('[Avatar] your pictures could not be deleted:', e && e.message ? e.message : e);
      _meState = '';
      try { if (had) localStorage.setItem(ME_KEY, had); } catch (err) { /* nor kept */ }
      saveCut(cut);
      syncPickers();
      return false;
    });
  }

  // --- Several people in one picture -------------------------------------------
  //
  // MediaPipe finds several faces but does not say who is who. A slot is one
  // person: slot 0 is the one whose avatar is worn (you), the others are guests.
  // A person keeps their slot while they are seen, and gets it back when they are
  // found again near where they were lost.
  // People covered at once: each one costs a look and a head (docs/avatar-camera.md).
  var MAX_FACES = { computer: 5, phone: 3 };
  var FAR_AFTER_MS = 2000;   // the faces further back are looked for this long after the first picture
  var GONE_MS = 10000;       // unseen this long, a person has left
  var FACE_REACH = 20;       // cm a head can be from where it was at the last look,
  var FACE_SPEED = 80;       // and cm more for every second since
  var SAME_FACE = 6;         // cm: two finds closer than this are one face
  var STEADY_CM = 0.6;       // a head that moved this much is followed at once, less is noise, partly

  // Depth is the least certain of the three.
  function apart(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1], (a[2] - b[2]) * 0.4); }

  // slots: [{ t, at }], where each person was and when (-Infinity: nobody yet).
  // found: [{ t }], the heads of this picture. Returns, for each slot, the index
  // in `found` of its person, or -1. A find no slot can have is left out.
  function assignFaces(slots, found, now) {
    var to = slots.map(function () { return -1; }), pairs = [], left = [];
    found.forEach(function (f, i) {
      if (!left.some(function (j) { return Math.hypot(f.t[0] - found[j].t[0], f.t[1] - found[j].t[1]) < SAME_FACE && Math.abs(f.t[2] - found[j].t[2]) < 15; })) left.push(i);
    });
    slots.forEach(function (s, k) {
      if (now - s.at >= GONE_MS) return;
      left.forEach(function (i) {
        var d = apart(s.t, found[i].t);
        if (d < FACE_REACH + FACE_SPEED * (now - s.at) / 1000) pairs.push([d, k, i]);
      });
    });
    function give(k, i) { to[k] = i; left.splice(left.indexOf(i), 1); }
    pairs.sort(function (a, b) { return a[0] - b[0]; }).forEach(function (p) {
      if (to[p[1]] < 0 && left.indexOf(p[2]) >= 0) give(p[1], p[2]);
    });
    // Somebody new, the nearest to the camera first: a slot nobody has, or else
    // that of whoever was lost longest.
    left.slice().sort(function (a, b) { return found[b].t[2] - found[a].t[2]; }).forEach(function (i) {
      var best = -1;
      slots.forEach(function (s, k) {
        if (to[k] >= 0) return;
        var free = now - s.at >= GONE_MS;
        if (best < 0 || (!(now - slots[best].at >= GONE_MS) && (free || s.at < slots[best].at))) best = k;
      });
      if (best >= 0) give(best, i);
    });
    return to;
  }

  // MediaPipe steadies its landmarks only when it looks for one face. A small
  // move is mostly noise and taken in part, a real one whole: no lag.
  function steady(was, now) {
    if (!was) return now;
    var dot = was.q[0] * now.q[0] + was.q[1] * now.q[1] + was.q[2] * now.q[2] + was.q[3] * now.q[3], sign = dot < 0 ? -1 : 1;
    // 10 cm: from the middle of the head to what is seen of it.
    var moved = Math.hypot(now.t[0] - was.t[0], now.t[1] - was.t[1], (now.t[2] - was.t[2]) * 0.4) + 10 * 2 * Math.acos(Math.min(1, Math.abs(dot)));
    var k = clamp(moved / STEADY_CM, 0.25, 1);
    return {
      q: normalizeQuat(was.q.map(function (v, i) { return v * sign + (now.q[i] - v * sign) * k; })),
      t: was.t.map(function (v, i) { return v + (now.t[i] - v) * k; })
    };
  }

  // opts.faces: how many people to look for (one). With more, everything told to
  // onFrame is about the first (slot 0), and onLook's `others` lists the rest by
  // slot: { present, shapes, q, t, landmarks, joins }, or null for one not in this picture.
  // opts.far: also look for faces too small for the model in the whole picture (avatar/far-faces.js).
  // For the guided set-up: opts.guide({ segment, names, glr }) returns what is fed every
  // look in place of the usual measuring: { feed(picture, landmarks or null, w, h, q,
  // shapes, shape), stop() }.
  function startTracker(rawStream, onFrame, opts) {
    opts = opts || {};
    var hz = opts.hz || SEND_HZ;
    var stopped = false, landmarker = null, timer = null;
    _trackers++;
    var seq = 0, tick = 0, lastTs = 0;
    var pose = { q: [0, 0, 0, 1], t: REST_T.slice() };
    var slots = [], most = Math.max(1, opts.faces || 1);   // who is who, of `most` people: { t, at, pose }
    function forgetFaces() { for (var i = 0; i < most; i++) slots[i] = { t: REST_T, at: -Infinity, pose: null }; }
    forgetFaces();
    var detectAvg = 0, lookMs = 0;   // lookMs: what onLook cost the last time
    var runtime = null, handmarker = null, handsState = 'off', handsAvg = 0, handRuns = 0;
    var lookState = 'off', look = null, hair = null, traits = null, traitsSentAt = 0, traitsSent = null;
    var openShot = null, shot = null, glasses = null;   // taking the photo of the one who looks like you,
    var master = null, photo = null, dressed = '';       // that photo, and as it is drawn in the style worn: { id, bytes, like }
    var guide = null, kept = null;
    var far = null;
    var hands = [], handMisses = 0, landmarks = null;
    var tongueState = 'off', tongueReader = null, tongue = createTongueState(), tongueSeen = null, tongueMs = 0, tongueAt = 0;
    var stats = { traitBytes: 0, handBytes: 0, handsMs: 0, frames: 0, bytes: 0, ticks: 0, waits: 0, hz: hz, detectMs: 0, startedAt: performance.now() };

    var video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.srcObject = rawStream;

    function schedule(delay) {
      if (stopped) return;
      timer = setTimeout(step, Math.max(0, delay));
    }

    function closeHands() {
      if (handmarker) { try { handmarker.close(); } catch (e) { /* ignore */ } handmarker = null; }
      hands = [];
      handsAvg = handRuns = 0;
      stats.handsMs = 0;
    }

    function closeLook() {
      lookState = 'off';
      if (look) { look.stop(); look = null; }
      if (shot) { shot.stop(); shot = null; }
      if (hair) { hair.close(); hair = null; }
      openShot = master = photo = glasses = null;
      dressed = '';
      traits = _measured = null;
    }

    // The photo in the style worn. What others are sent is made here: in any style but
    // the natural one, a drawing.
    function dress(worn) {
      if (!master || !traits) { photo = null; dressed = ''; return; }
      var key = master.id + ' ' + worn.like, from = master, text = traits;
      if (dressed === key) return;
      dressed = key;
      if (worn.like === 'natural') { photo = { id: from.id, bytes: from.bytes, like: worn.like }; traitsSent = null; return; }
      import(new URL('avatar/make.js', document.baseURI).href).then(function (mod) {
        return mod.drawPhoto(from, worn.like, mod.decodeTraits(text).glasses[0] > 0.5);
      }).then(function (bytes) {
        if (stopped || dressed !== key) return;
        photo = { id: photoId(bytes), bytes: bytes, like: worn.like };
        traitsSent = null;
      }).catch(function (e) { console.warn('[Avatar] no drawing of you:', e && e.message ? e.message : e); });
    }

    function segmenter(onFail) {
      var mine = FaceAvatar.createHairSegmenter(runtime);
      return { close: function () { mine.close(); }, segment: function (canvas) {
        return mine.segment(canvas).catch(function (e) { onFail(); throw e; });
      } };
    }
    // Google's landmarks: 45 MB, where they are served at all. Never a phone's, nor
    // against the wish to save data. MediaPipe's do without.
    function wantsGlr() { return isComputer() && !(navigator.connection && navigator.connection.saveData); }

    function trackGuide(lm, shapes, picture) {
      if (!guide) { hair = segmenter(function () {}); guide = opts.guide({ segment: hair.segment, names: BLENDSHAPES, glr: wantsGlr() }); }
      guide.feed(picture, lm, video.videoWidth, video.videoHeight, pose.q, shapes, function (n) { return shapes[INDEX[n]]; });
    }

    // Measures what the "looks like me" avatar is made of, while it is worn. In
    // the same task as the detection: picture and landmarks are of one moment.
    function trackLook(lm, shapes, picture) {
      var worn = avatarById(readStyle());
      if (!worn.own && !_measuring.size) { if (lookState !== 'off' || kept) closeLook(); kept = null; return; }
      var me = worn.own ? keptMe() : null;
      if (me === undefined) return;
      if (me !== kept) { closeLook(); kept = me; }
      if (kept) {
        // Set up once: nothing to look at.
        traits = kept.traits; master = kept.photo;
        if (wearsPhoto(worn)) dress(worn);
        if (!_measuring.size) return;
      }
      if (lookState === 'off') {
        lookState = 'loading';
        var mine = hair = segmenter(function () { if (hair === mine) { closeLook(); lookState = 'failed'; } });
        var segment = mine.segment;
        Promise.all(['avatar/traits-capture.js', 'avatar/photo-capture.js'].map(function (f) { return import(new URL(f, document.baseURI).href); })).then(function (mods) {
          if (stopped || hair !== mine) return;
          var mod = mods[0];
          look = mod.createTraitCapture({
            segment: segment,
            onTraits: function (t) {
              if (!kept) traits = mod.encodeTraits(t);
              _measured = t;
              // Glasses are in the photo: on or off, it is taken again.
              var on = t.glasses[0] > 0.5;
              if (shot && glasses !== null && on !== glasses) shot.restart();
              glasses = on;
              _measuring.forEach(function (fn) { fn(t); });
            },
            onSomeoneElse: function () { if (kept) return; master = photo = glasses = null; dressed = ''; traitsSent = null; if (shot) shot.restart(); }
          });
          openShot = function () {
            return mods[1].createPhotoCapture({
              segment: segment,
              names: BLENDSHAPES,
              glasses: function () { return glasses; },
              glr: wantsGlr(),
              onPhoto: function (bytes) { master = { id: photoId(bytes), bytes: bytes }; }
            });
          };
          lookState = 'on';
        }).catch(function (e) {
          if (hair === mine) lookState = 'failed';
          console.warn('[Avatar] cannot measure your face:', e && e.message ? e.message : e);
        });
      }
      if (!look) return;
      var shape = function (n) { return shapes[INDEX[n]]; };
      look.feed(picture, lm, video.videoWidth, video.videoHeight, pose.q, shape);
      if (kept) return;
      // Only for the avatars that wear it, not for who only wants to know what you
      // look like (measure()).
      if (!wearsPhoto(worn)) { if (shot) { shot.stop(); shot = null; } master = photo = null; dressed = ''; return; }
      dress(worn);
      if (!shot && openShot) shot = openShot();
      if (shot) shot.feed(picture, lm, video.videoWidth, video.videoHeight, pose.q, shapes, shape);
    }

    function syncHands() {
      if (!opts.hands && !readFlag(HANDS_KEY)) {
        if (handsState !== 'off') { handsState = 'off'; closeHands(); }
        return;
      }
      if (handsState !== 'off') return;
      handsState = 'loading';
      createHandLandmarker(runtime).then(function (lm) {
        if (stopped || handsState !== 'loading' || handmarker) { try { lm.close(); } catch (e) { /* ignore */ } return; }
        handmarker = lm;
        handsState = 'on';
      }).catch(function (e) {
        if (handsState === 'loading') handsState = 'failed';
        console.warn('[Avatar] hands unavailable:', e && e.message ? e.message : e);
      });
    }

    // With a hand in view every HANDS_EVERY-th tick, else half as often: looking
    // for a hand (the palm detector) costs more than following one.
    // A device where one look costs much spaces them out: hands may lag, the
    // face must not.
    function handsEvery() { return clamp(Math.ceil(handsAvg / (1000 / hz * 0.35)), HANDS_EVERY, 12); }

    // Hands that are cut out of the picture (opts.hands) are looked at in every
    // one while in view: an older look would cut out where the hand was.
    function handsGap() { return opts.hands ? (hands.length ? 1 : HANDS_EVERY * 2) : handsEvery() * (hands.length ? 1 : 2); }

    function trackHands(picture, ts) {
      if (!handmarker || tick % handsGap()) return;
      var t0 = performance.now(), found = [];
      try { found = handsFromResult(handmarker.detectForVideo(picture, ts), video.videoWidth, video.videoHeight); } catch (e) { /* none */ }
      // One missed look is a blur, not a hand put away.
      if (found.length || opts.hands || ++handMisses > 1) { hands = found; handMisses = 0; }
      var ms = performance.now() - t0;
      if (handRuns++) handsAvg = handsAvg ? handsAvg * 0.9 + ms * 0.1 : ms;
      stats.handsMs = handsAvg;
    }

    function closeTongue() {
      tongueState = 'off';
      if (tongueReader) { tongueReader.close(); tongueReader = null; }
      tongue.reset();
      tongueSeen = null;
      tongueMs = 0;
    }

    function syncTongue() {
      if (!readFlag(TONGUE_KEY)) { if (tongueState !== 'off') closeTongue(); return; }
      if (tongueState !== 'off') return;
      tongueState = 'loading';
      import(new URL('avatar/tongue.js', document.baseURI).href).then(function (mod) {
        return mod.loadReader(new URL(TONGUE_FILE, document.baseURI).href);
      }).then(function (reader) {
        if (stopped || tongueState !== 'loading' || tongueReader) { reader.close(); return; }
        tongueReader = reader;
        tongueState = 'on';
      }).catch(function (e) {
        if (tongueState === 'loading') tongueState = 'failed';
        console.warn('[Avatar] tongue unavailable:', e && e.message ? e.message : e);
      });
    }

    // Fills shapes.tongueOut and returns { side, up }. In the same task as the
    // detection: the picture and the landmarks are of one moment.
    function trackTongue(lm, shapes, picture) {
      syncTongue();
      if (!tongueReader) return NO_TONGUE;
      if (!lm) { tongue.reset(); tongueSeen = null; return NO_TONGUE; }
      var t0 = performance.now(), q = pose.q;
      try { tongueSeen = tongueReader.read(picture, lm, video.videoWidth, video.videoHeight); } catch (e) { tongueSeen = null; }
      var now = tongue.feed(tongueSeen, [2 * (q[0] * q[2] + q[3] * q[1]), 2 * (q[1] * q[2] - q[3] * q[0])], t0 - tongueAt);
      tongueAt = t0;
      var ms = performance.now() - t0;
      tongueMs = tongueMs ? tongueMs * 0.9 + ms * 0.1 : ms;
      shapes[INDEX.tongueOut] = now.out;
      return now;
    }

    // Which of the faces found is in which slot, -1 for none.
    function whoIsWho(res, now) {
      var blends = (res && res.faceBlendshapes) || [], mats = (res && res.facialTransformationMatrixes) || [];
      if (most === 1) return [blends[0] && blends[0].categories && blends[0].categories.length ? 0 : -1];
      var found = blends.map(function (b, i) { return mats[i] && mats[i].data && b.categories && b.categories.length ? poseFromMatrix(mats[i].data) : null; });
      // A face that cannot be placed cannot be covered: this picture is not to be used.
      if (found.some(function (f) { return !f; })) found = [];
      var to = assignFaces(slots, found, now);
      to.forEach(function (i, k) {
        var s = slots[k];
        if (i < 0) return;
        s.pose = steady(now - s.at < 500 ? s.pose : null, found[i]);
        s.t = found[i].t;
        s.at = now;
      });
      return to;
    }

    function step() {
      timer = null;
      if (stopped || !landmarker) return;
      var interval = 1000 / hz;
      if (video.readyState < 2 || !video.videoWidth) { stats.waits++; schedule(interval); return; }
      var t0 = performance.now();
      var ts = Math.max(t0, lastTs + 1);
      lastTs = ts;
      var res, picture = opts.grab ? opts.grab(video) : video;
      try { res = landmarker.detectForVideo(picture, ts); } catch (e) { res = null; }
      if (far) res = far.look(picture, video.videoWidth, video.videoHeight, res, ts, t0);
      var spent = performance.now() - t0;
      // The first detection compiles the model's GPU programs (seconds on a
      // software renderer): it says nothing about the steady rate.
      if (tick > 0 && !(far && far.cold())) detectAvg = detectAvg ? detectAvg * 0.9 + (spent + lookMs) * 0.1 : spent;
      stats.detectMs = detectAvg;
      // Detection eating most of the frame budget is a device that cannot keep
      // up: step the rate down rather than starve the page.
      syncHands();
      trackHands(picture, ts);
      if (detectAvg + tongueMs + handsAvg / (opts.hands ? handsGap() : handsEvery()) > interval * 0.6 && hz > MIN_HZ) { hz = Math.max(MIN_HZ, hz - 2); stats.hz = hz; }

      var who = whoIsWho(res, t0), first = who[0], present = first >= 0;
      var blend = present ? res.faceBlendshapes[first] : null;
      var matrix = present && res.facialTransformationMatrixes && res.facialTransformationMatrixes[first];
      if (present && matrix && matrix.data) {
        var p = most > 1 ? slots[0].pose : poseFromMatrix(matrix.data);
        if (p) pose = p;
      }
      tick++;
      stats.ticks = tick;
      var shapes = present ? shapesFromCategories(blend.categories) : new Float32Array(BLENDSHAPES.length);
      landmarks = present ? res.faceLandmarks[first] : null;
      if (opts.guide) trackGuide(landmarks, shapes, picture); else trackLook(landmarks, shapes, picture);
      var points = trackTongue(landmarks, shapes, picture);
      if (opts.onLook) {
        var others = who.slice(1).map(function (i, k) {
          return i < 0 ? null : { present: true, shapes: shapesFromCategories(res.faceBlendshapes[i].categories), q: slots[k + 1].pose.q, t: slots[k + 1].pose.t, landmarks: res.faceLandmarks[i], joins: runtime.FaceLandmarker };
        });
        var lookAt = performance.now();
        // Without a pose of its own, this picture's head is not placed: not seen.
        try { opts.onLook({ present: present && !!(matrix && matrix.data), shapes: shapes, q: pose.q, t: pose.t, tongueSide: points.side, tongueUp: points.up, hands: hands, landmarks: landmarks, joins: runtime.FaceLandmarker, others: others }); } catch (e) { console.warn('[Avatar] head over the picture:', e && e.message ? e.message : e); }
        lookMs = performance.now() - lookAt;
      }
      // With nobody in front of the camera a frame is only a sign of life: the
      // first one at once, then one in IDLE_EVERY.
      if (present || hands.length || tick === 1 || tick % IDLE_EVERY === 0) {
        seq = (seq + 1) & 0xffff;
        var frame = {
          seq: seq,
          present: present,
          shapes: shapes,
          q: pose.q,
          t: pose.t
        };
        var encoded = encodeFrame(frame);
        stats.frames++;
        stats.bytes += FRAME_BYTES;
        var encodedHands = encodeHands(hands);
        if (encodedHands) stats.handBytes += 1 + hands.length * HAND_BYTES;
        var encodedSide = encodeTongueSide(points.side), encodedUp = encodeTongueUp(points.up);
        // What the avatar worn is made from: at once when it is new, then again and again.
        var worn = avatarById(readStyle()), made = worn.own ? traits : worn.custom ? readRecipe() : null, cut = worn.own ? readCut() : '';
        var now = performance.now(), withTraits = made && (made + cut !== traitsSent || now - traitsSentAt >= TRAITS_EVERY_MS) ? made : null;
        if (withTraits) { traitsSentAt = now; traitsSent = made + cut; stats.traitBytes += (made + cut).length * 3 / 4; }
        _watching.forEach(function (fn) { try { fn(frame); } catch (e) { /* as below */ } });
        try { onFrame(encoded, decodeFrame(encoded, encodedHands, encodedSide, encodedUp), { hands: encodedHands, tongueSide: encodedSide, tongueUp: encodedUp, traits: withTraits, cut: withTraits && cut || null, photo: withTraits && photo && worn.own && photo.like === worn.like ? photo : null }); } catch (e) { /* a consumer's bug must not stop tracking */ }
      }
      schedule(interval - (performance.now() - t0));
    }

    var api = runtimeApi();
    var ready = (api ? api.loadVisionRuntime() : Promise.reject(new Error('vision runtime unavailable')))
      .then(function (rt) { runtime = rt; return createLandmarker(rt, most); })
      .then(function (lm) {
        if (stopped) { try { lm.close(); } catch (e) { /* ignore */ } throw new Error('stopped'); }
        landmarker = lm;
        var playing = video.play();
        if (playing && playing.catch) playing.catch(function () {});
        schedule(0);
        if (opts.far) setTimeout(openFar, FAR_AFTER_MS);
        return true;
      });

    // Once the near ones are covered: it is two more models to load.
    function openFar() {
      if (stopped) return;
      import(new URL('avatar/far-faces.js', document.baseURI).href).then(function (mod) {
        if (!stopped) far = mod.createFarFaces(function () { return createLandmarker(runtime, most); });
      }).catch(function (e) { console.warn('[Avatar] no look at faces far away:', e && e.message ? e.message : e); });
    }

    return {
      ready: ready,
      landmarks: function () { return landmarks; },   // the last look's, or null: for test pages
      stats: function () { return Object.assign({}, stats, { farLooks: far ? far.looks() : 0, tongue: Object.assign({ state: tongueState, ms: tongueMs }, tongueSeen) }); },
      setSource: function (stream) {
        if (stopped) return;
        forgetFaces();           // another camera: who is who starts again
        if (far) far.forget();
        video.srcObject = stream;
        if (landmarker) { var p = video.play(); if (p && p.catch) p.catch(function () {}); }
      },
      stop: function () {
        if (!stopped) _trackers--;
        stopped = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (landmarker) { try { landmarker.close(); } catch (e) { /* ignore */ } landmarker = null; }
        if (far) { far.stop(); far = null; }
        closeHands();
        if (guide) { guide.stop(); guide = null; }
        closeLook();
        closeTongue();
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
  var SMOOTH_TONGUE_MS = 22; // the tongue's: quicker than anything else on a face, and decided a look late
  var HEAD3D_MS = 30;        // 3d style: at most one draw per this (a 60 Hz page lands on 30 fps)
  var HEAD3D_IDLE_MS = 200;
  var SMOOTH_HAND_MS = 60;
  var HAND_HOLD_MS = 350;    // a hand unseen this long is put away
  var HAND_ROOM_MS = 1500;   // the picture stays wide this long after the last one

  var PALETTES = {
    skin: ['#f2c9a8', '#e0ac85', '#c68863', '#a56b47', '#7d4f33', '#f6d7c3'],
    hair: ['#2b211c', '#5a3825', '#a0662f', '#d8b067', '#1b1b22', '#8b8f99'],
    shirt: ['#3d6fd6', '#d6573d', '#2f9e7a', '#8a55c9', '#d69a2f', '#3a4a5c'],
    bg: [['#1f2a3a', '#33465f'], ['#2a2131', '#4a3657'], ['#1d2e2a', '#2f4d45'], ['#2e2a1f', '#4d4532']],
    back: ['#6f93c8', '#a58ac8', '#78b09c', '#d0a672']   // the same, behind a 3D head
  };

  function hash(s) {
    var h = 2166136261;
    s = String(s || '');
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  // The peer id's colours, except those the avatar brings itself.
  function paletteFor(seed, avatar) {
    var h = hash(seed);
    function pick(list, shift) { return list[(h >>> shift) % list.length]; }
    return Object.assign({ skin: pick(PALETTES.skin, 0), hair: pick(PALETTES.hair, 5), shirt: pick(PALETTES.shirt, 10), bg: pick(PALETTES.bg, 15), back: pick(PALETTES.back, 15) }, avatar && avatar.pal);
  }

  // --- The avatars one can wear ------------------------------------------------
  //
  // The SENDER's choice, like a background: its id goes with every frame (`a`
  // of avatar-frame) and everybody draws that one. An id is for good, since other
  // versions of the app read it. `head`: drawn in 3D by avatar/make.js, with
  // these options; without it, the cartoon. `ready`: one of avatar/catalogue.js,
  // where what it looks like is written. `pal` overrides the colours that
  // otherwise come from the peer id, also for the cartoon that stands in while
  // (or where) the 3D head cannot be drawn. `pixel`: no avatar at all but a mosaic
  // over your head, in your own picture (so it is always sent as video). `mesh`: a net
  // over your face in that same picture, which HIDES NOTHING (avatar/face-mesh.js).
  // `own`: it looks like its sender, from
  // the traits measured on their device (avatar/traits.js), which go with a frame
  // now and then; the cartoon until the first ones. `like`: the style it is drawn
  // in ('me' alone: as real as we can). `custom`: made in the avatar studio
  // (avatar/studio.js), a recipe that travels in the same place as the traits.
  // The cartoon is not offered any more: it is what stands in, and what older
  // versions send (no id) or an unknown id is drawn as.
  var FALLBACK_AVATAR = 'cartoon';
  var DEFAULT_AVATAR = '3d';   // worn until one is picked
  function face(id, n, seed, skin, hair, shirt, style, eyes) {
    return { id: id, kind: 'face', n: n, pal: { skin: skin, hair: hair, shirt: shirt }, head: { seed: seed, look: { hair: style, eyes: eyes } } };
  }
  // The colours are only the stand-in's, while (or where) it cannot be drawn.
  function ready(kind, n, skin, hair, shirt) {
    return { id: kind + n, kind: kind, n: n, ready: true, pal: { skin: skin, hair: hair, shirt: shirt }, head: {} };
  }
  var AVATARS = [
    { id: 'me', own: true, like: 'natural', head: {} },
    { id: 'custom', custom: true, head: {} },
    ready('film', 1, '#f3c8a8', '#8a4a26', '#e0a030'),
    ready('film', 2, '#b0764f', '#1f1614', '#e86a4a'),
    ready('film', 3, '#f6d0b8', '#e2b45c', '#7a5fc8'),
    ready('film', 4, '#e8b08a', '#8f8a88', '#35507a'),
    ready('anime', 1, '#fbe0d0', '#f08fae', '#33508f'),
    ready('anime', 2, '#f3cdb2', '#2f3f6e', '#20242f'),
    ready('anime', 3, '#f9d9c4', '#e9c56a', '#8f7bea'),
    ready('anime', 4, '#8a5a3f', '#f2f0ee', '#f0b53c'),
    ready('manga', 1, '#ffffff', '#15131a', '#f4f4f4'),
    ready('manga', 2, '#ffffff', '#17151c', '#5a5a62'),
    ready('comic', 1, '#f0bd97', '#2a2f45', '#24408f'),
    ready('comic', 2, '#f3c6a5', '#d8432a', '#1fa08a'),
    ready('comic', 3, '#7a4a30', '#1f1718', '#ef6a2c'),
    ready('paint', 1, '#f6d2b6', '#a4532c', '#6f9a5c'),
    ready('paint', 2, '#efc5a4', '#e8e4dc', '#8a4a44'),
    ready('sketch', 1, '#f6d8c4', '#6a4a3c', '#c25a4a'),
    { id: '3d', head: {} },
    face('face1', 1, 11, '#e0ac85', '#5a3825', '#3a4a5c', 0, '#4f7596'),
    face('face2', 2, 5, '#7d4f33', '#1b1b22', '#2f9e7a', 2, '#3f2a1c'),
    face('face3', 3, 23, '#f2c9a8', '#a0662f', '#8a55c9', 3, '#5f7f55'),
    face('face4', 4, 8, '#c68863', '#d8b067', '#d6573d', 1, '#6b4a2f'),
    { id: 'blue', pal: { skin: '#4c8dff', hair: '#2f62c4', shirt: '#2a4f96' }, head: { seed: 1, material: 'clay', look: { identity: [0, 0, 0, 0, 0, 0, 0, 0] } } },
    { id: 'wire', pal: { skin: '#1d5a70', hair: '#0e3242', shirt: '#12303d', bg: ['#04090f', '#0b1c29'] }, head: { seed: 1, material: 'wire', look: { identity: [0, 0, 0, 0, 0, 0, 0, 0] } } },
    { id: 'pixel', pixel: true },
    { id: 'mesh', mesh: true }
  ];
  // You in another style: worn like an avatar of its own, offered as one choice
  // under 'me' (renderPicker).
  var LIKE_STYLES = ['natural', 'film', 'comic', 'manga', 'anime', 'clear', 'yellow', 'blue', 'paint', 'sketch', 'pop', 'statue'];
  function likeId(style) { return style === 'natural' ? 'me' : 'me-' + style; }
  var AVATAR_BY_ID = { cartoon: { id: FALLBACK_AVATAR } };
  LIKE_STYLES.forEach(function (s) { AVATAR_BY_ID[likeId(s)] = { id: likeId(s), own: true, like: s, head: {} }; });
  AVATARS.forEach(function (a) { AVATAR_BY_ID[a.id] = a; });
  function onTheWire(a) { return !!(a.own || a.custom); }   // it needs more than its id: `p`
  // Whether it is made from a photo of its sender (avatar/photo.js): of their skin in the
  // natural style, a drawing of it in the others. Anime's has no use for one.
  function wearsPhoto(a) { return !!a.own && a.like !== 'anime'; }
  // Also for text off the wire: anything unknown is the cartoon.
  function avatarById(id) {
    return typeof id === 'string' && Object.prototype.hasOwnProperty.call(AVATAR_BY_ID, id) ? AVATAR_BY_ID[id] : AVATAR_BY_ID[FALLBACK_AVATAR];
  }

  // 3D heads are worked out on this page's own thread, and the senders choose
  // how many there are: together they get at most this share of the time, and
  // each is drawn less often to stay inside it.
  var HEAD3D_SHARE = 0.4;
  var _headCosts = new Map();   // live renderer with a 3D head → ms a draw
  function headInterval() {
    var sum = 0;
    _headCosts.forEach(function (ms) { sum += ms; });
    return clamp(sum / HEAD3D_SHARE, HEAD3D_MS, HEAD3D_IDLE_MS);
  }

  function toHex(rgb) { return '#' + rgb.map(function (v) { return ('0' + Math.round(clamp(v, 0, 255)).toString(16)).slice(-2); }).join(''); }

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

  // 'plain' leaves out the finer skin, the strands' light and the shadows
  // (avatar/gnm-shading.js). For comparing by hand: never written by the app.
  function fineShading() {
    try {
      return (new URLSearchParams(location.search).get('shading') || localStorage.getItem('avatar-shading')) !== 'plain';
    } catch (e) { return true; }
  }

  // --- Virtual background ------------------------------------------------------
  //
  // An animated scene behind the head: the sender's own choice of background
  // (video-background), sent as a few characters beside each frame and drawn by
  // everyone for themselves (avatar/backdrop.js). On the wire: a built-in
  // scene's id, then optionally '@' and the scene light — a named light, or the
  // hour for the clock's. Blur, a picture and the scenes someone added are
  // files or a room nobody else has: an avatar shows its plain backdrop then,
  // on the sender's own screen too, so that it shows what the others see.

  // The chosen background as it goes on the wire, or '' for none.
  function currentBackdrop() {
    if (typeof VideoEffects === 'undefined' || typeof VideoScenes === 'undefined') return '';
    var mode = String(VideoEffects.readMode());
    var scene = mode.indexOf('preset:') === 0 ? VideoScenes.byId(mode.slice(7)) : null;
    if (!scene || scene.custom) return '';
    var light = VideoEffects.readSceneLight();
    if (light === 'screen') light = VideoEffects.screenIsDark() ? 'evening' : 'midday';
    if (light === 'clock') {
      var d = new Date();
      light = String(d.getHours() + Math.floor(d.getMinutes() / 15) / 4);
    }
    return scene.id + (light === 'auto' ? '' : '@' + light);
  }

  // How far that scene is turned, with the sender's phone or by hand
  // (VideoEffects.setTilt), as it goes on the wire: the 32 bits of a keyed
  // frame's tilt strip. undefined: not turned, or no scene.
  function currentTurn() {
    var turn = currentBackdrop() && VideoEffects.getTilt();
    return turn ? VideoEffects.encodeTilt(turn) : undefined;
  }

  // Untrusted input: { yaw, pitch, roll }, or null.
  function parseTurn(v) {
    return Number.isInteger(v) && v >= 0 && v <= 0xffffffff && typeof VideoEffects !== 'undefined' ? VideoEffects.decodeTilt(v) : null;
  }

  // Untrusted input: { id, light: { exposure, tint } | null, key }, or null.
  function parseBackdrop(s) {
    if (typeof s !== 'string' || typeof VideoScenes === 'undefined') return null;
    var m = /^([a-z]{1,16})(?:@(?:([a-z]{1,12})|(\d{1,2}(?:\.\d{1,2})?)))?$/.exec(s);
    if (!m) return null;
    var scene = VideoScenes.byId(m[1]);
    if (!scene || scene.custom) return null;
    var light = m[2] ? VideoScenes.chosenLight(m[2]) : m[3] ? VideoScenes.lightAtHour(+m[3]) : null;
    return { id: scene.id, light: light, key: s };
  }

  // --- A head over the camera's picture ----------------------------------------
  //
  // createRenderer({ over: true }) draws the head on the picture itself, exactly
  // where the tracker found the real one. MediaPipe's pose is in centimetres in
  // front of a camera with a 63° vertical field of view, so one projection puts
  // everything back in place. What it speaks of is the origin of MediaPipe's
  // canonical face: 2.6 cm under the eyes' line, inside the head.
  //
  // First the real head is wiped (wipeHead): an egg around it, hair included,
  // is filled with the colours around it. The avatar is drawn on top; it never
  // has to hide a face, so one that is see-through or still loading is fine.
  var OVER_TAN = Math.tan(31.5 * Math.PI / 180);
  var EGG = { c: [0, 4.7, -4.5], r: [11.4, 15.2, 13] };   // cm, from the canonical origin
  var CHIN = [0, -9.4, 4.3];
  var CARTOON_OVER = 1.25, CARTOON_ORIGIN = [0, -1.08, 3.2];   // its size, and that origin in its own cm
  var HEAD3D_OVER = 1.16;
  var HEAD_PX = 640;         // the 3D head's own picture, a square around it
  var FILL_N = 40;           // cells a side of the wiped patch
  var LOST_HOLD_MS = 400;    // no face: the last picture stays this long, then a blur
  var HIDDEN_MS = 2000;      // a hand over the head and no face: it is held where it was, this long
  var HIDDEN_LOOSE = 1.12;   // and wiped this much wider: it may move under the hand
  // Your real hands, cut out of the picture along the landmarks and put back over
  // the avatar. Half widths in cm, a little inside the skin: what shows between a
  // hand and its outline is your face.
  var CUT_PX = 200;          // the cut-out's own picture, enlarged: that softens its edge
  var CUT_SPAN = 1.6;        // the square it covers, in head heights
  var CUT_BEHIND = 10;       // cm: a hand this much further than the head is behind it
  var CUT_ARM = 14;          // cm of forearm, straight on from the hand
  var CUT_FINGERS = [[1, 2, 1.05], [2, 3, 0.85], [3, 4, 0.72]];
  [5, 9, 13, 17].forEach(function (k) {
    var r = k === 17 ? 0.6 : 0.71;
    CUT_FINGERS.push([k, k + 1, r], [k + 1, k + 2, r * 0.95], [k + 2, k + 3, r * 0.87]);
  });
  var NO_TURN = { yaw: 0, pitch: 0, roll: 0 };
  var LOST_CELLS = 14;       // that blur: this many cells across, no face survives it
  var PIXEL_CELLS = 8;       // the pixelated face: this many blocks across the head
  var PIXEL_GROW = 1.1;      // and this much wider than the egg, for the hair
  var PIXEL_CENTRE = [0, -1, 3];   // the middle of the face: the chosen size grows from here

  var VEIL_LOOSE = 1.3;      // the mosaic over somebody lost while others are still seen: this much wider than their head
  var GUEST_KEEP_MS = 60000; // a guest's head is kept this long after they were last seen

  // Which kinds of avatar guests wear, by the kind you wear: the same kind first,
  // then those that look most like it. At least four each, yours left out: no two
  // people in a picture wear the same one.
  var GUEST_KINDS = {
    face: ['face', 'film'], film: ['film', 'face'], statue: ['face', 'film'],
    anime: ['anime', 'manga'], manga: ['manga', 'comic', 'anime'],
    comic: ['comic', 'manga'], clear: ['comic', 'manga'], yellow: ['comic', 'manga'], pop: ['comic', 'manga'],
    paint: ['paint', 'sketch', 'comic'], sketch: ['sketch', 'manga', 'paint'],
    blue: ['blue', 'wire', 'face'], wire: ['blue', 'face']
  };

  // What the n-th guest (1, 2…) in front of your camera wears while you wear
  // `style`: another avatar of the same kind if there is one left, never yours.
  function guestAvatar(style, n) {
    var a = avatarById(style);
    if (a.pixel || a.mesh) return a.id;
    var can = [];
    (GUEST_KINDS[a.custom ? 'film' : a.own ? a.like : a.kind || a.id] || GUEST_KINDS.face).forEach(function (kind) {
      AVATARS.forEach(function (b) { if ((b.kind || b.id) === kind && b.id !== a.id) can.push(b.id); });
    });
    return can[(n - 1) % can.length];
  }

  // opts.backdrop: a function asked at every draw (the self-view); a receiver
  // calls setBackdrop() instead.
  // opts.on: a guest's head, drawn on that canvas (the picture of the renderer that
  // made it, see look()): it has no picture and no stream of its own.
  // opts.light: a simpler 3D head (fewer locks, no shadows), as on a phone.
  function createRenderer(opts) {
    opts = opts || {};
    var W = opts.width || 640, H = opts.height || 480;
    var mirror = !!opts.mirror;
    var pal = paletteFor(opts.seed);
    var cost = {};              // this renderer's key in _headCosts
    var guest = !!opts.on;
    var canvas = opts.on || document.createElement('canvas');
    if (!guest) { canvas.width = W; canvas.height = H; }
    var ctx = canvas.getContext('2d');
    // Over the picture, `canvas` is a workshop where the real face still shows
    // for a moment; only finished pictures are copied to `out`, the one that leaves.
    var over = !!opts.over;
    var out = over && !guest ? document.createElement('canvas') : canvas;
    if (over && !guest) { out.width = W; out.height = H; }
    var outCtx = out === canvas ? ctx : out.getContext('2d');
    var stream = (!guest && typeof out.captureStream === 'function') ? out.captureStream(opts.fps || 30) : null;

    var cur = { shapes: new Float32Array(BLENDSHAPES.length), q: [0, 0, 0, 1], t: REST_T.slice(), present: 0, tongueSide: 0, tongueUp: 0 };
    var target = { shapes: new Float32Array(BLENDSHAPES.length), q: [0, 0, 0, 1], t: REST_T.slice(), present: 0, tongueSide: 0, tongueUp: 0 };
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
    var traitsText = null;      // what the avatar is made from, for one that needs it (`p`)
    var cutText = '';           // and the haircut put on it (`c`, avatar/haircut.js); '': their own hair
    var photoWorn = null;       // and the photo of the one that looks like its sender, { id, bytes } (avatar/photo.js)
    var style = null, variant = 0, styleGen = 0, ready3d = Promise.resolve(false);
    var mesh = null;            // avatar/face-mesh.js, once the face mesh is worn; null while it loads

    // The scene behind the head. `backdrop` is null while its module loads, and
    // for good if it cannot: the plain backdrop is drawn then.
    var backdropText = '', backdropSpec = null, backdrop = null, backdropAsked = false, backdropDrawn = false;
    // Its turn, eased like the head so that both move together; null: stands still.
    var turn = null, turnTo = null;

    function setTurn(v) { turnTo = parseTurn(v); }

    // Where the one who looks walked to: { yaw, pitch, zoom } (VideoEffects.attachOrbit's
    // `around`), or null: in front. Theirs alone, never sent. The cartoon has only a front.
    var around = null, aroundDrawn = null;
    function setAround(v) { around = v || null; }
    function aroundNow() { return head3d && !over ? around : null; }

    // How far there is to go, in radians.
    function turnLeft() {
      if (!turn && !turnTo) return 0;
      var a = turn || NO_TURN, b = turnTo || NO_TURN;
      return Math.max(Math.abs(a.yaw - b.yaw), Math.abs(a.pitch - b.pitch), Math.abs(a.roll - b.roll));
    }

    function easeTurn(k) {
      if (!turn && !turnTo) return;
      if (!turnTo && turnLeft() < 0.001) { turn = null; return; }
      var a = turn || NO_TURN, b = turnTo || NO_TURN;
      turn = { yaw: a.yaw + (b.yaw - a.yaw) * k, pitch: a.pitch + (b.pitch - a.pitch) * k, roll: a.roll + (b.roll - a.roll) * k };
    }

    function setBackdrop(text) {
      text = typeof text === 'string' ? text : '';
      if (destroyed || text === backdropText) return;
      backdropText = text;
      backdropSpec = parseBackdrop(text);
      if (!backdropSpec) {
        if (backdrop) { backdrop.dispose(); backdrop = null; }
        backdropAsked = false;
      }
    }

    function drawBackdrop() {
      if (opts.backdrop) setBackdrop(opts.backdrop());
      if (!backdropSpec) return false;
      if (!backdropAsked) {
        backdropAsked = true;
        import(new URL('avatar/backdrop.js', document.baseURI).href).then(function (mod) {
          // Switched off and on again meanwhile: the first to arrive serves.
          if (!destroyed && backdropSpec && !backdrop) backdrop = mod.createBackdrop();
        }).catch(function (e) { console.warn('[Avatar] background unavailable:', e && e.message ? e.message : e); });
      }
      if (!backdrop) return false;
      ctx.save();
      if (mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
      var ok = false;
      try { ok = backdrop.draw(ctx, W, H, backdropSpec, turn, aroundNow()); } catch (e) { /* the plain one */ }
      ctx.restore();
      return ok;
    }

    // Tells whoever asked (onHead) that is3d() may say something else now.
    var headTold = null, headTimer = 0;
    function headChanged() {
      if (!headTold || headTimer) return;
      headTimer = setTimeout(function () { headTimer = 0; if (!destroyed) headTold(); }, 0);
    }

    function dropHead() {
      if (head3d) { head3d.dispose(); head3d = null; headChanged(); }
      _headCosts.delete(cost);
    }

    // What a head is made from: the peer id, or for '3d' the face its sender
    // rolled last (`variant`, 0: none yet).
    function headSeed(avatar) { return avatar.id === '3d' && variant ? 'roll-' + variant : opts.seed; }

    // Live: `next` is an avatar's id, `roll` the rolled face of '3d'. The one on screen stays until a new 3D
    // head has loaded; the cartoon needs no wait.
    function applyStyle(next, roll, recipe) {
      next = avatarById(next).id;
      roll = next === '3d' ? validSeed(roll) : 0;
      if (destroyed) return;
      if (next === style && roll === variant) {
        if (recipe && AVATAR_BY_ID[style].custom) setTraits(recipe);
        return;
      }
      style = next;
      variant = roll;
      styleGen++;
      var avatar = AVATAR_BY_ID[style];
      if (!avatar.head) dropHead();
      if (!head3d) pal = paletteFor(headSeed(avatar), avatar);
      // Your own view need not wait for a frame to bring what you made yourself.
      if (avatar.custom && !opts.style && readRecipe()) traitsText = readRecipe();
      ready3d = avatar.head && (!onTheWire(avatar) || traitsText) ? loadHead3d(styleGen, avatar) : avatar.mesh && over ? loadMesh() : Promise.resolve(false);
    }

    function loadMesh() {
      if (mesh) return Promise.resolve(false);
      return import(new URL('avatar/face-mesh.js', document.baseURI).href).then(function (mod) {
        if (!mesh) mesh = mod.createFaceMesh();
        return false;
      }).catch(function (e) { console.warn('[Avatar] face mesh unavailable:', e && e.message ? e.message : e); return false; });
    }

    // What the sender looks like, as it came off the wire. Another head is made
    // only when it changed and that avatar is worn. cut: their haircut, none: their own
    // hair. False: not taken.
    function setTraits(text, cut) {
      cut = typeof cut === 'string' ? cut : '';
      if (destroyed || typeof text !== 'string' || (text === traitsText && cut === cutText)) return false;
      traitsText = text; cutText = cut;
      var avatar = AVATAR_BY_ID[style];
      if (onTheWire(avatar)) ready3d = loadHead3d(++styleGen, avatar);
      return true;
    }

    // The photo that goes with the traits ({ id, bytes }, avatar/photo.js) or null:
    // the head is drawn from the traits alone.
    function setPhoto(photo) {
      var id = photo ? photo.id : '';
      if (destroyed || id === (photoWorn ? photoWorn.id : '')) return false;
      photoWorn = photo || null;
      var avatar = AVATAR_BY_ID[style];
      if (wearsPhoto(avatar) && traitsText) ready3d = loadHead3d(++styleGen, avatar);
      return true;
    }

    function loadHead3d(gen, avatar) {
      var colors = paletteFor(headSeed(avatar), avatar);
      return import(new URL('avatar/make.js', document.baseURI).href).then(function (mod) {
        if (destroyed || gen !== styleGen) return null;
        // A phone's graphics chip can be slow without this page noticing: fewer
        // locks and no shadows there, which its small tiles hardly show.
        var how = { shapeNames: BLENDSHAPES, fine: fineShading(), headOnly: over, light: !isComputer() || !!opts.light };
        // Not one we can read: stay as we are.
        var traits = avatar.own ? mod.decodeTraits(traitsText) : null, recipe = avatar.ready ? mod.READY[avatar.id] : avatar.custom ? mod.decodeRecipe(traitsText) : null;
        if (onTheWire(avatar) && !traits && !recipe) return null;
        if (traits) {
          ['skin', 'hair', 'shirt'].forEach(function (k) { colors[k] = toHex(traits[k]); });
          var cut = mod.decodeCut(cutText);
          if (cut && cut.hair) colors.hair = cut.hair;
          var skin = photoWorn && wearsPhoto(avatar) ? mod.openPhoto(photoWorn.bytes).catch(function () { return null; }) : Promise.resolve(null);
          return skin.then(function (photo) {
            if (destroyed || gen !== styleGen) { if (photo) photo.picture.close(); return null; }
            // One drawn for the style before this one: the right one is on its way.
            if (photo && photo.style !== avatar.like) { photo.picture.close(); photo = null; }
            return mod.createLike(traits, avatar.like, Object.assign(how, { photo: photo, cut: cut }));
          });
        }
        if (recipe) {
          colors.skin = recipe.skin; colors.hair = recipe.hair; colors.shirt = recipe.wear;
          return mod.createAny(recipe, how);
        }
        return mod.createOld(Object.assign(how, { seed: hash(headSeed(avatar)), skin: colors.skin, hair: colors.hair, shirt: colors.shirt }, avatar.head), colors.back);
      }).then(function (head) {
        if (!head) return false;
        if (destroyed || gen !== styleGen) { head.dispose(); return false; }
        dropHead();
        head3d = head;
        headChanged();
        pal = colors;
        return true;
      }).catch(function (e) {
        console.warn('[Avatar] 3D head unavailable, drawing the cartoon:', e && e.message ? e.message : e);
        if (!destroyed && gen === styleGen) { dropHead(); pal = colors; }
        return false;
      });
    }

    // Draws the 3D head, or says it did not. A lost context is final for this
    // renderer: the cartoon needs none.
    // Hair moves in the air and swings with the head, except for who asked their
    // device for less movement: a clock that stands still.
    function hairClock() { return _calm && _calm.matches ? 1 : performance.now(); }

    function draw3d() {
      if (!head3d) return false;
      ctx.save();
      if (mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
      var ok = false, t0 = performance.now();
      try { ok = head3d.draw(ctx, W, H, { shapes: cur.shapes, shape: S, q: cur.q, t: cur.t, tongueSide: cur.tongueSide, tongueUp: cur.tongueUp, hands: liveHands(), room: room, around: aroundNow(), time: hairClock(), light: backdropDrawn && backdropSpec ? backdropSpec.light : null }); } catch (e) { /* the cartoon */ }
      ctx.restore();
      if (!ok) { dropHead(); return false; }
      var ms = drawMs = performance.now() - t0, before = _headCosts.get(cost);
      // The first draw compiles shaders: it says nothing about the next ones.
      _headCosts.set(cost, before === undefined ? 0 : before ? before * 0.9 + ms * 0.1 : ms);
      return true;
    }

    // Hands: one slot a side, eased like the face. `a` grows a hand in and out;
    // `room` pulls the picture back while any is up, and lingers so that a
    // waving hand does not pump the zoom.
    var hands = [null, null], room = 0, handsAt = -1e9;
    var drawMs = 0;   // the last 3D picture's: no frame can come in meanwhile, so it is no reason to put a hand away

    function pushHands(list) {
      var now = performance.now();
      list.forEach(function (h) {
        var i = h.right ? 1 : 0, cur = hands[i];
        if (!cur || cur.a < 0.02) hands[i] = { right: h.right, a: 0, p: h.p.slice(), pts: Float32Array.from(h.pts), to: h, at: now };
        else { cur.to = h; cur.at = now; }
        handsAt = now;
      });
    }

    function easeHands(dt) {
      var now = performance.now(), k = 1 - Math.exp(-dt / SMOOTH_HAND_MS);
      for (var i = 0; i < 2; i++) {
        var h = hands[i];
        if (!h) continue;
        var up = now - h.at - drawMs < HAND_HOLD_MS;
        h.a += ((up ? 1 : 0) - h.a) * (1 - Math.exp(-dt / 70));
        if (!up && h.a < 0.02) { hands[i] = null; continue; }
        for (var j = 0; j < 3; j++) h.p[j] += (h.to.p[j] - h.p[j]) * k;
        for (var n = 0; n < h.pts.length; n++) h.pts[n] += (h.to.pts[n] - h.pts[n]) * k;
      }
      room += ((now - handsAt < HAND_ROOM_MS ? 1 : 0) - room) * (1 - Math.exp(-dt / 260));
      if (room < 0.002) room = 0;
    }

    function liveHands() { return hands.filter(Boolean); }

    function moving() {
      if (aroundDrawn !== aroundNow()) return true;
      if (hands[0] || hands[1] || (room > 0 && room < 0.99)) return true;
      for (var i = 0; i < cur.shapes.length; i++) if (Math.abs(cur.shapes[i] - target.shapes[i]) > 0.002) return true;
      if (Math.abs(cur.tongueSide - target.tongueSide) > 0.01 || Math.abs(cur.tongueUp - target.tongueUp) > 0.01) return true;
      if (backdropSpec && turnLeft() > 0.001) return true;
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
      // The tongue hangs over the lower lip, or reaches over the upper one.
      var tongue = clamp01(S('tongueOut'));
      if (tongue > 0.05) {
        var ty = Math.min(-0.15, -open * 0.45), reach = (1.1 + open * 0.35) * tongue + open * 0.45, tw = halfW * 0.42;
        // To one side, the root stays between the lips and the tip swings out.
        var dx = cur.tongueSide * halfW * 0.75;
        if (cur.tongueUp > 0.5) { ty = Math.max(-0.1, -open * 0.3); reach *= -0.85; }
        reach *= Math.max(0.25, Math.abs(1 - 2 * cur.tongueUp));
        ctx.beginPath();
        ctx.moveTo(-tw, ty);
        ctx.bezierCurveTo(-tw * 1.1 + dx * 0.35, ty - reach * 0.7, -tw * 0.8 + dx, ty - reach * 1.25, dx, ty - reach * 1.25);
        ctx.bezierCurveTo(tw * 0.8 + dx, ty - reach * 1.25, tw * 1.1 + dx * 0.35, ty - reach * 0.7, tw, ty);
        ctx.closePath();
        ctx.fillStyle = '#d9606a'; ctx.fill();
        ctx.strokeStyle = '#a63c48'; ctx.lineWidth = 0.12; ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, ty - reach * 0.05); ctx.quadraticCurveTo(dx * 0.2, ty - reach * 0.45, dx * 0.6, ty - reach * 0.8); ctx.stroke();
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
      backdropDrawn = drawBackdrop();
      if (!backdropDrawn) {
        if (head3d && head3d.behind) ctx.drawImage(head3d.behind(W, H), 0, 0);
        else {
          var bg = ctx.createLinearGradient(0, 0, 0, H);
          bg.addColorStop(0, pal.bg[1]); bg.addColorStop(1, pal.bg[0]);
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, W, H);
        }
      }
      aroundDrawn = aroundNow();
      if (!draw3d()) drawCartoon();

      // Nobody in front of the camera: the head stays, dimmed.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (cur.present < 0.99) {
        ctx.fillStyle = 'rgba(10,12,18,' + ((1 - cur.present) * 0.5).toFixed(3) + ')';
        ctx.fillRect(0, 0, W, H);
      }
      if (caption && cur.present < 0.5) drawCaption(caption, 1 - cur.present * 2);
    }

    // --- Over the picture ---
    var small = null, smallCtx = null, headCanvas = null, headCtx = null;
    var place = null;          // where the head is in this picture (locate)
    var seenAt = -1e9, overLight = 1, loose = 1;
    var maskCanvas = null, maskCtx = null, cutCanvas = null, cutCtx = null;

    function scratch(w, h) {
      if (!small) { small = document.createElement('canvas'); smallCtx = small.getContext('2d', { willReadFrequently: true }); }
      if (small.width !== w || small.height !== h) { small.width = w; small.height = h; }
      smallCtx.clearRect(0, 0, w, h);
      return smallCtx;
    }

    // Copies the camera's picture in, for the tracker to look at.
    function grab(video) {
      var w = video.videoWidth, h = video.videoHeight;
      if (w !== W || h !== H) { W = canvas.width = w; H = canvas.height = h; }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.drawImage(video, 0, 0, W, H);
      return canvas;
    }

    function publish() {
      if (out.width !== W || out.height !== H) { out.width = W; out.height = H; }
      outCtx.drawImage(canvas, 0, 0);
    }

    // Camera space (cm) → picture.
    function toPicture(v) {
      var k = H / 2 / OVER_TAN / Math.max(5, -v[2]);
      return [W / 2 + v[0] * k, H / 2 - v[1] * k];
    }
    function onHead(v) { return toPicture(add(rotate(cur.q, v), cur.t, 1)); }

    function eggOutline(grow) {
      grow *= loose;
      var pts = [];
      for (var i = 0; i <= 10; i++) {
        var lat = (i / 10 - 0.5) * Math.PI, ring = Math.cos(lat);
        for (var j = 0; j < 20; j++) {
          var lon = j / 20 * Math.PI * 2;
          pts.push(onHead([
            EGG.c[0] + EGG.r[0] * grow * ring * Math.cos(lon),
            EGG.c[1] + EGG.r[1] * grow * Math.sin(lat),
            EGG.c[2] + EGG.r[2] * grow * ring * Math.sin(lon)]));
        }
      }
      return hull(pts);
    }

    function locate() {
      var egg = eggOutline(1), x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      egg.forEach(function (p) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
      return { egg: egg, x: (x0 + x1) / 2, y: (y0 + y1) / 2, side: Math.max(x1 - x0, y1 - y0) };
    }

    // --- Your hands in front ---
    function handInFront(h) { return -h.p[2] < -cur.t[2] + CUT_BEHIND; }
    function handOnHead(h) {
      return h.lm.some(function (p) { return inConvex(place.egg, p.x * W, p.y * H); });
    }

    // One hand in white on maskCanvas, whose square starts at (x0, y0).
    function maskHand(h, x0, y0, scale) {
      var g = maskCtx, focal = H / 2 / OVER_TAN;
      var at = h.lm.map(function (p, i) {
        return [(p.x * W - x0) * scale, (p.y * H - y0) * scale, focal / Math.max(8, -h.p[2] - h.pts[3 * i + 2]) * scale];
      });
      function line(a, b, r) {
        g.lineWidth = r * (a[2] + b[2]);
        g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
      }
      CUT_FINGERS.forEach(function (f) { line(at[f[0]], at[f[1]], f[2]); });
      // The palm, and the skin between thumb and forefinger.
      [[0, 1, 5, 9, 13, 17], [1, 2, 5]].forEach(function (ring, i) {
        g.lineWidth = (i ? 0.3 : 1.3) * at[9][2];
        g.beginPath();
        ring.forEach(function (k, n) { if (n) g.lineTo(at[k][0], at[k][1]); else g.moveTo(at[k][0], at[k][1]); });
        g.closePath(); g.fill(); g.stroke();
      });
      // The heel of the palm bulges out between the wrist and the little finger.
      function heel(t) { return [0, 1, 2].map(function (j) { return at[0][j] + (at[17][j] - at[0][j]) * t; }); }
      line(heel(0.3), heel(0.75), 1.5);
      // The forearm goes on from the palm, shorter when the hand points at the
      // camera: its direction is then a guess.
      var k = at[0][2], dx = at[0][0] - (at[5][0] + at[17][0]) / 2, dy = at[0][1] - (at[5][1] + at[17][1]) / 2, len = Math.hypot(dx, dy);
      if (len < 1) return;
      var arm = CUT_ARM * k * Math.min(1, len / (8 * k));
      line(at[0], [at[0][0] + dx / len * arm, at[0][1] + dy / len * arm, k], 2.3);
    }

    // Keeps the real hands that are on the head, before it is wiped. False: none.
    function cutHands(hands) {
      hands = (hands || []).filter(function (h) { return handInFront(h) && handOnHead(h); });
      if (!hands.length) return false;
      if (!maskCanvas) {
        maskCanvas = document.createElement('canvas'); maskCanvas.width = maskCanvas.height = CUT_PX; maskCtx = maskCanvas.getContext('2d');
        cutCanvas = document.createElement('canvas'); cutCtx = cutCanvas.getContext('2d');
      }
      var side = place.side * CUT_SPAN, x0 = place.x - side / 2, y0 = place.y - side / 2;
      maskCtx.clearRect(0, 0, CUT_PX, CUT_PX);
      maskCtx.fillStyle = maskCtx.strokeStyle = '#fff';
      maskCtx.lineCap = maskCtx.lineJoin = 'round';
      hands.forEach(function (h) { maskHand(h, x0, y0, CUT_PX / side); });
      if (cutCanvas.width !== W || cutCanvas.height !== H) { cutCanvas.width = W; cutCanvas.height = H; }
      cutCtx.globalCompositeOperation = 'copy';
      cutCtx.imageSmoothingEnabled = true;
      cutCtx.imageSmoothingQuality = 'high';
      cutCtx.drawImage(maskCanvas, x0, y0, side, side);
      cutCtx.globalCompositeOperation = 'source-in';
      cutCtx.drawImage(canvas, 0, 0);
      return true;
    }

    // Fills the egg from its surroundings: the smoothest surface that meets the
    // colours on its edge (Laplace's equation, on a small grid).
    // rims: the outlines of the other heads, whose colours are not the wall's either.
    function wipeHead(handsCut, rims) {
      var n = FILL_N, side = place.side * 1.3, x0 = place.x - side / 2, y0 = place.y - side / 2, cell = side / n;
      var g = scratch(n, n), i, j, c, k, hand = null;
      if (handsCut) {            // a hand's colour is not the wall's
        g.drawImage(cutCanvas, x0, y0, side, side, 0, 0, n, n);
        hand = g.getImageData(0, 0, n, n).data;
        g.clearRect(0, 0, n, n);
      }
      g.drawImage(canvas, x0, y0, side, side, 0, 0, n, n);
      var img = g.getImageData(0, 0, n, n), d = img.data;
      // Which cells to make up: the egg's (a little larger, or the edge would
      // carry hair inward), and those outside the picture.
      var rim = eggOutline(1.07), holes = [], hole = new Uint8Array(n * n), sum = [0, 0, 0], known = 0;
      for (j = 0; j < n; j++) for (i = 0; i < n; i++) {
        c = j * n + i;
        var x = x0 + (i + 0.5) * cell, y = y0 + (j + 0.5) * cell;
        if (x < 0 || y < 0 || x >= W || y >= H || d[c * 4 + 3] < 250 || (hand && hand[c * 4 + 3] > 20) || inConvex(rim, x, y) || rims.some(function (o) { return inConvex(o, x, y); })) { hole[c] = 1; holes.push(c); }
        else { known++; for (k = 0; k < 3; k++) sum[k] += d[c * 4 + k]; }
      }
      var mean = sum.map(function (v) { return known ? v / known : 60; });
      var v = new Float32Array(n * n * 3);
      for (c = 0; c < n * n; c++) for (k = 0; k < 3; k++) v[c * 3 + k] = hole[c] ? mean[k] : d[c * 4 + k];
      for (var pass = 0; pass < 60; pass++) {
        for (var h = 0; h < holes.length; h++) {
          c = holes[h]; i = c % n; j = (c / n) | 0;
          var l = (i ? c - 1 : c + 1) * 3, r = (i < n - 1 ? c + 1 : c - 1) * 3, u = (j ? c - n : c + n) * 3, b = (j < n - 1 ? c + n : c - n) * 3;
          for (k = 0; k < 3; k++) v[c * 3 + k] += ((v[l + k] + v[r + k] + v[u + k] + v[b + k]) / 4 - v[c * 3 + k]) * 1.8;
        }
      }
      for (c = 0; c < n * n; c++) { for (k = 0; k < 3; k++) d[c * 4 + k] = v[c * 3 + k]; d[c * 4 + 3] = 255; }
      g.putImageData(img, 0, 0);
      // The room's light, for the 3D head: a bright head in a dim room looks glued on.
      var luma = (mean[0] * 0.3 + mean[1] * 0.59 + mean[2] * 0.11) / 115;
      overLight += (clamp(luma, 0.25, 1.5) - overLight) * 0.1;
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      [[1.05, 0.5], [1, 1]].forEach(function (ring) {
        var pts = ring[0] === 1 ? place.egg : eggOutline(ring[0]);
        ctx.save();
        ctx.globalAlpha = ring[1];
        ctx.beginPath();
        pts.forEach(function (p, m) { if (m) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); });
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(small, x0, y0, side, side);
        ctx.restore();
      });
      ctx.restore();
    }

    // The head as a mosaic: every block that touches the egg is one flat colour,
    // the average of what is under it. size: of its area, 1 = the whole head.
    function pixelate(size) {
      // The size chosen scales the outline around the middle of the face, not the
      // egg's (higher, for the hair): a small one then stays on the face.
      var mid = onHead(PIXEL_CENTRE);
      var rim = eggOutline(PIXEL_GROW).map(function (p) { return [mid[0] + (p[0] - mid[0]) * size, mid[1] + (p[1] - mid[1]) * size]; }), x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      rim.forEach(function (p) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
      // The blocks keep their size: a larger area has more of them.
      var cell = (x1 - x0) / size / PIXEL_CELLS, nx = Math.ceil(PIXEL_CELLS * size - 0.001), ny = Math.max(1, Math.ceil((y1 - y0) / cell));
      var g = scratch(nx, ny);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(canvas, x0, y0, nx * cell, ny * cell, 0, 0, nx, ny);
      var d = g.getImageData(0, 0, nx, ny).data;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      for (var j = 0; j < ny; j++) for (var i = 0; i < nx; i++) {
        var x = x0 + i * cell, y = y0 + j * cell, c = (j * nx + i) * 4;
        var touches = [[x, y], [x + cell, y], [x, y + cell], [x + cell, y + cell], [x + cell / 2, y + cell / 2]]
          .some(function (p) { return inConvex(rim, p[0], p[1]); }) ||
          rim.some(function (p) { return p[0] >= x && p[0] <= x + cell && p[1] >= y && p[1] <= y + cell; });
        if (!touches || d[c + 3] < 8) continue;
        ctx.fillStyle = 'rgb(' + d[c] + ',' + d[c + 1] + ',' + d[c + 2] + ')';
        var left = Math.floor(x), top = Math.floor(y);
        ctx.fillRect(left, top, Math.ceil(x + cell) - left, Math.ceil(y + cell) - top);
      }
    }

    function inConvex(poly, x, y) {
      var sign = 0;
      for (var i = 0; i < poly.length; i++) {
        var a = poly[i], b = poly[(i + 1) % poly.length];
        var z = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
        if (z && sign && (z > 0) !== (sign > 0)) return false;
        if (z) sign = z;
      }
      return true;
    }

    // The 3D head in its own square, its neck fading out under the chin into
    // the real one, then onto the picture.
    function draw3dOver() {
      if (!head3d) return false;
      var n = HEAD_PX, side = place.side * 1.66, x = place.x - side / 2, y = place.y - side * 0.49;   // room for tall hair
      if (!headCanvas) { headCanvas = document.createElement('canvas'); headCanvas.width = headCanvas.height = n; headCtx = headCanvas.getContext('2d'); }
      headCtx.clearRect(0, 0, n, n);
      var ok = false, t0 = performance.now();
      try {
        ok = head3d.draw(headCtx, n, n, { shapes: cur.shapes, shape: S, q: cur.q, t: cur.t, tongueSide: cur.tongueSide, tongueUp: cur.tongueUp, time: hairClock(),
          light: { exposure: overLight, tint: [1, 1, 1] }, over: { tan: OVER_TAN, scale: HEAD3D_OVER, view: [W, H, x, y, side, side] } });
      } catch (e) { /* the cartoon */ }
      if (!ok) { dropHead(); return false; }
      var chin = (onHead(CHIN)[1] - y) / side * n, cm = H / 2 / OVER_TAN / Math.max(5, -cur.t[2]) / side * n;
      var fade = headCtx.createLinearGradient(0, chin + cm * 0.8, 0, chin + cm * 4);
      fade.addColorStop(0, 'rgba(0,0,0,0)'); fade.addColorStop(1, '#000');
      headCtx.save();
      headCtx.globalCompositeOperation = 'destination-out';
      headCtx.fillStyle = fade;
      headCtx.fillRect(0, chin, n, n);
      headCtx.restore();
      ctx.drawImage(headCanvas, x, y, side, side);
      _headCosts.set(cost, (_headCosts.get(cost) || 0) * 0.9 + (performance.now() - t0) * 0.1);
      return true;
    }

    // --- One head of the picture, step by step (look() runs them for everybody) ---
    var state = 'gone';        // 'seen', 'hidden' (by a hand), 'held' (just lost), 'veiled' (lost), 'gone'
    var handsCut = false;
    var points = null, joins = null;   // the face's landmarks in this very picture, and what joins them; null: not seen

    // seen: this head as the tracker saw it, or null.
    function take(seen, hands, w, h, now) {
      W = w; H = h;
      points = seen && seen.present && seen.landmarks || null;
      joins = points && seen.joins;
      if (seen && seen.present) {
        // The pose as it is, not eased: the head must sit on this very picture.
        var k = cur.present ? 0.6 : 1;
        for (var i = 0; i < cur.shapes.length; i++) cur.shapes[i] += (seen.shapes[i] - cur.shapes[i]) * k;
        cur.q = normalizeQuat(seen.q); cur.t = seen.t.slice(); cur.present = 1;
        cur.tongueSide = clamp(+seen.tongueSide || 0, -1, 1);
        cur.tongueUp = clamp01(+seen.tongueUp || 0);
        seenAt = now;
        return (state = 'seen');
      }
      var ago = now - seenAt;
      // No face, but a hand over where it was: the hand hides it.
      if (cur.present && ago < HIDDEN_MS && hands.some(function (h) { return handInFront(h) && handOnHead(h); })) return (state = 'hidden');
      return (state = ago < LOST_HOLD_MS ? 'held' : ago < GONE_MS ? 'veiled' : 'gone');
    }

    // From the untouched picture: where the head is, and the hands on it.
    function prepare(hands) {
      loose = state === 'seen' ? 1 : state === 'veiled' ? VEIL_LOOSE : HIDDEN_LOOSE;
      place = locate();
      handsCut = cutHands(hands);
    }

    function covered() { return AVATAR_BY_ID[style].pixel || state === 'veiled'; }   // in blocks, not by an avatar
    function bare() { return !!AVATAR_BY_ID[style].mesh; }   // the real face is meant to be seen
    function wipe(rims) { if (!bare() && !covered()) wipeHead(handsCut, rims); }

    function paint() {
      if (bare()) { if (mesh) mesh.draw(ctx, points, joins, W, H, performance.now()); }
      else if (covered()) pixelate(state === 'veiled' ? 1 : readPixelSize() / 100);
      else if (!draw3dOver()) drawCartoon();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (handsCut) ctx.drawImage(cutCanvas, 0, 0);
    }

    // Whom the picture does not show any more: a hand proves nothing from here on.
    function lose() { cur.present = 0; }
    function forget() {
      lose();
      seenAt = -1e9;
      guests.forEach(function (g) { if (g) g.head.forget(); });
    }

    var head = {
      take: take, prepare: prepare, wipe: wipe, paint: paint, lose: lose, forget: forget,
      state: function () { return state; },
      rim: function () { return eggOutline(1.07); },
      depth: function () { return cur.t[2]; },
      seenAt: function () { return seenAt; }
    };

    // The other people in front of the camera: a renderer each, made when they
    // are first seen.
    var guests = [];
    function guestHead(n, seen) {
      var id = guestAvatar(style, n);
      if (!guests[n - 1] && seen) guests[n - 1] = createRenderer({ over: true, on: canvas, style: id, seed: 'guest-' + n, width: W, height: H, light: n > 1 });
      var g = guests[n - 1];
      if (!g) return null;
      if (!seen && performance.now() - g.head.seenAt() > GUEST_KEEP_MS) { g.destroy(); guests[n - 1] = null; return null; }
      g.setStyle(id);
      return g.head;
    }

    // What the tracker saw in the picture grab() just took. A picture without a
    // face found in it may well show one (turned away, half hidden): it never
    // goes out as it is. Nor does the place of somebody lost while others are
    // still seen: the avatar stays there a moment, then a mosaic, until they are
    // found again or have been away for GONE_MS. The face mesh hides nobody: none
    // of this is for it.
    function look(seen) {
      if (destroyed) return;
      var now = performance.now(), hands = seen.hands || [], others = seen.others || [], heads = [head];
      head.take(seen, hands, W, H, now);
      for (var n = 1; n <= Math.max(others.length, guests.length); n++) {
        var g = guestHead(n, others[n - 1]);
        if (g) { g.take(others[n - 1], hands, W, H, now); heads.push(g); }
      }
      function any(s) { return heads.some(function (h) { return h.state() === s; }); }
      if (!any('seen') && !any('hidden')) {
        // Nothing to hide with the face mesh: the picture goes on without it.
        if (bare()) { frames++; publish(); return; }
        if (any('held')) return;
        heads.forEach(function (h) { h.lose(); });
        var w = LOST_CELLS, h = Math.max(1, Math.round(w * H / W));
        scratch(w, h).drawImage(canvas, 0, 0, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(small, 0, 0, W, H);
        publish();
        return;
      }
      frames++;
      // Everything is read from the untouched picture first; every real head is
      // gone before the first avatar is drawn; the nearest comes last, in front. A
      // mosaic is under them all: whoever it hides may have left.
      heads = heads.filter(function (h) { return h.state() !== 'gone'; }).sort(function (a, b) {
        return (b.state() === 'veiled') - (a.state() === 'veiled') || a.depth() - b.depth();
      });
      heads.forEach(function (h) { h.prepare(hands); });
      var rims = heads.map(function (h) { return h.rim(); });
      heads.forEach(function (h, i) { h.wipe(rims.filter(function (r, j) { return j !== i; })); });
      heads.forEach(function (h) { h.paint(); });
      publish();
    }

    // Before the first look: nothing of the camera, but frames all the same, or
    // whoever waits for this track's first picture waits for good.
    function blank() {
      if (destroyed) return;
      var bg = outCtx.createLinearGradient(0, 0, 0, out.height);
      bg.addColorStop(0, pal.bg[1]); bg.addColorStop(1, pal.bg[0]);
      outCtx.fillStyle = bg;
      outCtx.fillRect(0, 0, out.width, out.height);
    }

    function drawCartoon() {
      // Distance → size, position → a gentle offset (the head stays in frame).
      var dist = clamp(-cur.t[2], 25, 120);
      var wide = 1 - 0.3 * room;
      var s = (H / 30) * clamp(50 / dist, 0.65, 1.45) * wide;
      var view = {
        cx: W / 2 + clamp(cur.t[0] / dist, -0.4, 0.4) * W * 0.5,
        cy: H * (0.46 + 0.05 * room) - clamp(cur.t[1] / dist, -0.3, 0.3) * H * 0.4,
        s: s
      };
      if (over) {
        updateDrawQ();
        s = view.s = CARTOON_OVER * H / 2 / OVER_TAN / Math.max(5, -cur.t[2]);
        var at = toPicture(cur.t), off = rotate(drawQ, CARTOON_ORIGIN);
        view.cx = at[0] - off[0] * s;
        view.cy = at[1] + off[1] * s;
      }
      var center = project(view, [0, 0, 0]);
      var up = rotate(drawQ, [0, 1, 0]);
      var roll = Math.atan2(up[0], up[1]) * (mirror ? -1 : 1);
      var jaw = S('jawOpen');

      // Shoulders follow the head a little, never all the way.
      if (!over) drawShoulders(center, s, wide);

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
      liveHands().sort(function (a, b) { return a.p[2] - b.p[2]; }).forEach(function (h) { drawHand(view, h); });
    }

    function drawShoulders(center, s, wide) {
      var bx = W / 2 + (center[0] - W / 2) * 0.35;
      var top = center[1] + RY * s * 1.05;
      ctx.fillStyle = shade(pal.skin, -0.15);
      ctx.fillRect(center[0] - RX * s * 0.42, center[1], RX * s * 0.84, top - center[1] + s * 2);
      ctx.fillStyle = pal.shirt;
      ctx.beginPath();
      var sw = W * wide;
      ctx.moveTo(bx - sw * 0.42, H + 2);
      ctx.bezierCurveTo(bx - sw * 0.4, top + s * 1.5, bx - sw * 0.18, top, bx, top + s * 0.6);
      ctx.bezierCurveTo(bx + sw * 0.18, top, bx + sw * 0.4, top + s * 1.5, bx + sw * 0.42, H + 2);
      ctx.closePath();
      ctx.fill();
    }

    // A cartoon hand: thick round strokes along the bones, a filled palm, a
    // sleeve. It sits where the camera saw it relative to the head, at the size
    // it had there: both are divided by its own distance.
    function drawHand(view, h) {
      var near = clamp(-cur.t[2], 25, 120) / clamp(-h.p[2], 12, 200);
      var u = view.s * near * h.a;
      var ox = view.cx + (h.p[0] * near - cur.t[0]) * view.s, oy = view.cy - (h.p[1] * near - cur.t[1]) * view.s;
      function at(i) {
        var x = ox + h.pts[3 * i] * u;
        return [mirror ? W - x : x, oy - h.pts[3 * i + 1] * u, h.pts[3 * i + 2]];
      }
      var p = [];
      for (var i = 0; i < HAND_POINTS; i++) p.push(at(i));
      var wrist = p[0], mid = p[9];
      var dx = wrist[0] - mid[0], dy = wrist[1] - mid[1], len = Math.hypot(dx, dy) || 1;
      // The forearm runs on from the hand, and down toward its own shoulder.
      var ax = dx / len + (h.right !== mirror ? -0.3 : 0.3), ay = dy / len + 0.7, al = Math.hypot(ax, ay) || 1;
      var line = shade(pal.skin, -0.42);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.save();
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      function stroke(pts, width, color) {
        ctx.strokeStyle = color; ctx.lineWidth = Math.max(0.5, width);
        ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
        for (var k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]);
        ctx.stroke();
      }
      var elbow = [wrist[0] + ax / al * 30 * u, wrist[1] + ay / al * 30 * u];
      var cuff = [wrist[0] + ax / al * 5 * u, wrist[1] + ay / al * 5 * u];
      stroke([wrist, cuff], 5 * u, line); stroke([wrist, cuff], 4.4 * u, pal.skin);
      stroke([cuff, elbow], 8.6 * u, shade(pal.shirt, -0.35)); stroke([cuff, elbow], 8 * u, pal.shirt);
      function palm(grow, color) {
        ctx.fillStyle = ctx.strokeStyle = color; ctx.lineWidth = (2.2 + grow) * u;
        ctx.beginPath();
        [0, 1, 5, 9, 13, 17].forEach(function (j, k) { if (k) ctx.lineTo(p[j][0], p[j][1]); else ctx.moveTo(p[j][0], p[j][1]); });
        ctx.closePath(); ctx.fill(); ctx.stroke();
      }
      // Far fingers first; those behind the palm go under it.
      var palmZ = (p[0][2] + p[5][2] + p[17][2]) / 3, palmDone = false;
      var fingers = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]].map(function (ids, k) {
        return { pts: ids.map(function (j) { return p[j]; }), w: k === 0 ? 2.1 : k === 4 ? 1.6 : 1.9, z: (p[ids[2]][2] + p[ids[3]][2]) / 2 };
      }).sort(function (a, b) { return a.z - b.z; });
      function drawPalm() { palmDone = true; palm(0.6, line); palm(0, pal.skin); }
      fingers.forEach(function (f) {
        if (!palmDone && f.z > palmZ - 0.5) drawPalm();
        stroke(f.pts, (f.w + 0.6) * u, line);
        stroke(f.pts, f.w * u, pal.skin);
        if (palmDone) stroke(f.pts.slice(0, 1).concat([[(f.pts[0][0] * 2 + p[0][0]) / 3, (f.pts[0][1] * 2 + p[0][1]) / 3]]), f.w * u, pal.skin);
      });
      if (!palmDone) drawPalm();
      ctx.restore();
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
      var kt = 1 - Math.exp(-dt / SMOOTH_TONGUE_MS), T = INDEX.tongueOut;
      for (var i = 0; i < cur.shapes.length; i++) cur.shapes[i] += (target.shapes[i] - cur.shapes[i]) * (i === T ? kt : k);
      var tq = target.q;
      var dot = cur.q[0] * tq[0] + cur.q[1] * tq[1] + cur.q[2] * tq[2] + cur.q[3] * tq[3];
      var sgn = dot < 0 ? -1 : 1;
      cur.q = normalizeQuat([0, 1, 2, 3].map(function (j) { return cur.q[j] + (tq[j] * sgn - cur.q[j]) * k; }));
      for (var j = 0; j < 3; j++) cur.t[j] += (target.t[j] - cur.t[j]) * k;
      cur.present += ((target.present ? 1 : 0) - cur.present) * k;
      // One that comes out does so on its side, not by way of the middle.
      ['tongueSide', 'tongueUp'].forEach(function (n) { cur[n] = cur.shapes[T] < 0.05 ? target[n] : cur[n] + (target[n] - cur[n]) * kt; });
      easeTurn(k);
      easeHands(dt);
    }

    function loop(now) {
      raf = null;
      if (destroyed) return;
      // The 3D head costs milliseconds of CPU a draw: 30 a second while it
      // moves, a few while it does not (never none: the captured track of a
      // canvas nobody draws on sends no frames).
      if (head3d && now - lastDraw < (moving() ? headInterval() : HEAD3D_IDLE_MS)) {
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

    // opts.style: an avatar's id, changed by setStyle() alone (a receiver's);
    // without it, the renderer wears this device's own choice (a self-view).
    applyStyle(opts.style || readStyle(), opts.style ? opts.roll : readSeed());
    if (!opts.style) _styled.add(applyStyle);

    if (guest) { /* drawn by its host */ } else if (over) blank(); else draw();
    if (!over && typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(loop);

    return {
      canvas: out,
      stream: stream,
      // Over the picture only (startHeadSwap).
      grab: grab,
      look: look,
      head: head,
      forget: forget,            // another camera: nobody was seen yet
      guests: function () { return guests.map(function (g) { return g ? { style: g.style(), state: g.head.state(), is3d: g.is3d(), ready3d: g.ready3d() } : null; }); },
      blank: blank,
      // Resolves once the style is settled: true = the 3D head is drawing.
      ready3d: function () { return ready3d; },
      is3d: function () { return !!head3d; },
      onHead: function (fn) { headTold = fn; if (head3d) headChanged(); },
      // A newer frame replaces the target; an older or repeated one (the
      // sequence wraps at 16 bits) is dropped. Returns whether it was taken.
      push: function (frame) {
        if (destroyed || !frame || !frame.shapes) return false;
        if (lastSeq >= 0) {
          var d = (frame.seq - lastSeq) & 0xffff;
          if (d === 0 || d > 0x8000) return false;
        }
        lastSeq = frame.seq;
        // Hands but no face: a hand is in front of it. The face stays as it was.
        var seen = frame.hands || [], hidden = !frame.present && seen.length > 0 && target.present;
        target = { shapes: hidden ? target.shapes : Float32Array.from(frame.shapes), q: normalizeQuat(frame.q), t: frame.t.slice(), present: !!frame.present || hidden, tongueSide: clamp(+frame.tongueSide || 0, -1, 1), tongueUp: clamp01(+frame.tongueUp || 0) };
        pushHands(seen);
        lastAt = performance.now();
        frames++;
        return true;
      },
      lastAt: function () { return lastAt; },
      setCaption: function (text) { caption = text ? String(text) : null; },
      caption: function () { return caption; },
      setCaptionMirrored: function (on) { captionMirrored = !!on; },
      setBackdrop: setBackdrop,
      setTurn: setTurn,
      turn: function () { return turn; },
      setAround: setAround,
      around: aroundNow,
      setStyle: applyStyle,
      setTraits: setTraits,
      setPhoto: setPhoto,
      photo: function () { return photoWorn ? photoWorn.id : ''; },
      traits: function () { return traitsText; },
      cut: function () { return cutText; },
      style: function () { return style; },
      roll: function () { return variant; },
      // What is behind the head: '' (the plain backdrop) or the wire's text,
      // and how it was last drawn: 'scene', 'still' or false.
      backdrop: function () { return backdropSpec ? backdropText : ''; },
      backdropDrawn: function () { return backdropDrawn; },
      frames: function () { return frames; },
      // Test hooks: jump straight to the target and draw, with no animation frame.
      _settle: function () { ease(1e6); draw(); },
      _state: function () { return cur; },
      _hands: function () { return { hands: liveHands(), room: room }; },
      destroy: function () {
        destroyed = true;
        _styled.delete(applyStyle);
        if (raf) { try { cancelAnimationFrame(raf); } catch (e) { /* ignore */ } raf = null; }
        dropHead();
        guests.forEach(function (g) { if (g) g.destroy(); });
        guests = [];
        if (backdrop) { backdrop.dispose(); backdrop = null; }
        if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
        [guest ? null : canvas, guest ? null : out, small, headCanvas, maskCanvas, cutCanvas].forEach(function (c) { if (c) c.width = c.height = 0; });
      }
    };
  }

  // --- Your picture, with the avatar's head in place of yours -------------------
  //
  // Camera in, camera out: the stream returned stands for the camera's everywhere
  // after it (background effect, peers, relay), so none of those ever holds a
  // picture with your face. Somebody next to you gets a head of their own
  // (guestAvatar). Each picture is looked at, wiped and drawn on in one
  // go, so a fast head is never ahead of its avatar. `ready` as in startSelfView.
  //
  // opts: { seed }
  function startHeadSwap(rawStream, opts) {
    opts = opts || {};
    var track = rawStream.getVideoTracks()[0], size = track && track.getSettings ? track.getSettings() : {};
    var renderer = createRenderer({ over: true, seed: opts.seed, width: size.width, height: size.height });
    var stopped = false, waiting = setInterval(renderer.blank, 200);
    function started() { clearInterval(waiting); }
    var tracker = api.startTracker(rawStream, function (encoded, frame, extras) {
      // What you look like, for the avatar that does: drawn here, sent to nobody.
      if (extras && extras.traits) { renderer.setTraits(extras.traits, extras.cut); renderer.setPhoto(extras.photo); }
    }, {
      hz: isComputer() ? 30 : SEND_HZ,
      hands: true,               // your real ones, to put back in front of the head
      faces: isComputer() ? MAX_FACES.computer : MAX_FACES.phone,   // whoever sits next to you is covered too
      far: isComputer(),         // and whoever is further back: not tried on a phone
      grab: renderer.grab,
      onLook: function (seen) { started(); renderer.look(seen); }
    });
    var session = {
      raw: rawStream,
      stream: renderer.stream,
      renderer: renderer,
      tracker: tracker,
      ready: tracker.ready,
      setSource: function (stream) {
        if (stopped) return;
        session.raw = stream;
        renderer.forget();
        tracker.setSource(stream);
      },
      stop: function () {
        if (stopped) return;
        stopped = true;
        started();
        tracker.stop();
        renderer.destroy();
      }
    };
    return session;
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
    var renderer = createRenderer({ seed: opts.seed, captionMirrored: opts.captionMirrored, backdrop: currentBackdrop });
    renderer.setCaption(opts.loadingText || 'Loading your avatar…');
    var stopped = false;
    // Through the public object, so a test (or a future tracker) can stand in.
    var tracker = api.startTracker(rawStream, function (encoded, frame, extras) {
      if (extras && extras.traits) { renderer.setTraits(extras.traits, extras.cut); renderer.setPhoto(extras.photo); }
      renderer.setTurn(currentTurn());
      renderer.push(frame);
      if (opts.onFrame) opts.onFrame(encoded, frame, extras);
    });
    var ready = tracker.ready.then(function () {
      if (!stopped) renderer.setCaption(opts.searchingText || 'Looking for your face…');
      return true;
    }, function (err) {
      if (!stopped) renderer.setCaption(opts.failedText || 'Avatar unavailable');
      throw err;
    });
    var session = {
      raw: rawStream,
      stream: renderer.stream,
      renderer: renderer,
      tracker: tracker,
      ready: ready,
      // Another camera (front/back): the avatar and its track stay. The old
      // stream is the caller's to stop.
      setSource: function (stream) {
        if (stopped) return;
        session.raw = stream;
        tracker.setSource(stream);
      },
      stop: function () {
        if (stopped) return;
        stopped = true;
        tracker.stop();
        renderer.destroy();
      }
    };
    return session;
  }

  // --- The mode: your camera's picture, or an avatar --------------------------
  //
  // Stored as '1' or absent (off), so a key nobody wrote means off, beside the
  // avatar worn (STYLE_KEY). renderPicker() draws both as one choice, in the call
  // and in both Settings; a change made in one window reaches the other through
  // the `storage` event.

  var MODE_KEY = 'avatar-mode';
  var STYLE_KEY = 'avatar-style';
  var RECIPE_KEY = 'avatar-custom';   // the avatar made in the studio; absent: none yet
  var THUMB_KEY = 'avatar-custom-thumb';   // its picture, for the chip alone: a data: URL
  var SEED_KEY = 'avatar-seed';       // the face '3d' wears; absent: from the peer id
  // What YOUR avatar shows besides the face, off by default. Read by the tracker
  // on every tick, so a change (in either window) needs nothing else.
  var HANDS_KEY = 'avatar-hands';     // '1': a second model, 7.8 MB, follows your hands
  var TONGUE_KEY = 'avatar-tongue';   // '1': the tongue, read from the picture
  // '1': only your head is replaced, in your own picture, which is then sent as
  // video like any camera's (startHeadSwap). Absent: the avatar is all there is.
  var HEAD_KEY = 'avatar-head-only';
  // How large the pixelated area is, in percent; absent: 100. Read at every
  // picture, so a change (in either window) needs nothing else.
  var PIXEL_KEY = 'avatar-pixel-size';
  var PIXEL_MIN = 50, PIXEL_MAX = 120;   // under about 80 the chin and cheeks show
  var _onMode = null;
  // ?avatar=1 or ?avatar=3d: avatar mode for this page load, without writing the
  // key (a URL parameter never writes a setting). Any choice made since wins.
  var _urlAvatar = (function () {
    try { return new URLSearchParams(location.search).get('avatar'); } catch (e) { return null; }
  })();
  var _modeFromUrl = _urlAvatar === '1' || _urlAvatar === '3d';

  function readMode() {
    if (_modeFromUrl) return true;
    try { return localStorage.getItem(MODE_KEY) === '1'; } catch (e) { return false; }
  }

  function readFlag(key) {
    try { return localStorage.getItem(key) === '1'; } catch (e) { return false; }
  }

  // What the camera gives: 'off' (its own picture), 'head' (the picture with the
  // avatar's head, or yours pixelated or under a mesh) or 'full' (an avatar, no picture).
  function isPixel() { return !!avatarById(readStyle()).pixel; }
  function needsPicture() { var a = avatarById(readStyle()); return !!(a.pixel || a.mesh); }   // only ever drawn on your own picture
  function readCamera() { return !readMode() ? 'off' : readFlag(HEAD_KEY) || needsPicture() ? 'head' : 'full'; }

  var _headToggles = [];   // one in the call, one in Settings: the same page
  function clampPixelSize(v) {
    v = Math.round(Number(v));
    return v ? clamp(v, PIXEL_MIN, PIXEL_MAX) : 100;
  }
  function readPixelSize() {
    try { return clampPixelSize(localStorage.getItem(PIXEL_KEY)); } catch (e) { return 100; }
  }
  function writePixelSize(v) {
    v = clampPixelSize(v);
    try {
      if (v === 100) localStorage.removeItem(PIXEL_KEY);
      else localStorage.setItem(PIXEL_KEY, String(v));
    } catch (e) { /* private mode */ }
    return v;
  }

  // The slider, shown (with its row) only while the pixelated face is worn.
  var _sizeSliders = [];
  function renderPixelSize(el, opts) {
    if (!el) return null;
    opts = opts || {};
    el.innerHTML = '';
    el.classList.add('pixel-size-row');
    var slider = document.createElement('input'), out = document.createElement('output');
    slider.type = 'range';
    slider.id = opts.id || '';
    slider.min = PIXEL_MIN;
    slider.max = PIXEL_MAX;
    slider.step = 5;
    out.className = 'pixel-size-value';
    el.appendChild(slider);
    el.appendChild(out);
    function sync() {
      slider.value = readPixelSize();
      out.textContent = slider.value + '%';
    }
    slider.addEventListener('input', function () {
      writePixelSize(slider.value);
      _sizeSliders.forEach(function (s) { s.sync(); });
    });
    window.addEventListener('storage', function (e) { if (e.key === PIXEL_KEY || e.key === null) sync(); });
    var control = { sync: sync, slider: slider, row: el.parentElement };
    _sizeSliders.push(control);
    sync();
    syncHeadToggles();
    return control;
  }

  function syncHeadToggles() {
    _sizeSliders.forEach(function (s) { if (s.row) s.row.classList.toggle('hidden', !isPixel()); });
    _headToggles.forEach(function (t) {
      t.sync();
      // These are only ever "over your picture": no switch to offer.
      if (t.row) t.row.classList.toggle('hidden', needsPicture());
    });
    // Said wherever it can be picked: this one does not hide you.
    document.querySelectorAll('.avatar-mesh-hint').forEach(function (p) { p.classList.toggle('hidden', readChoice() !== 'mesh'); });
  }

  function renderFlagToggle(el, key, opts, label) {
    opts = opts || {};
    if (!el || typeof VideoEffects === 'undefined' || !VideoEffects.renderToggle) return null;
    var toggle = VideoEffects.renderToggle(el, {
      id: opts.id,
      label: opts.label || label,
      title: opts.title,
      read: function () { return readFlag(key); },
      apply: function (on) {
        try { if (on) localStorage.setItem(key, '1'); else localStorage.removeItem(key); } catch (e) { /* private mode */ }
        if (opts.onChange) opts.onChange(on);
      }
    });
    window.addEventListener('storage', function (e) { if (e.key === key || e.key === null) toggle.sync(); });
    if (key === HEAD_KEY) {
      toggle.row = el.parentElement;
      _headToggles.push(toggle);
      syncHeadToggles();
    }
    return toggle;
  }

  function writeMode(on) {
    on = !!on;
    _modeFromUrl = false;
    try {
      if (on) localStorage.setItem(MODE_KEY, '1');
      else localStorage.removeItem(MODE_KEY);
    } catch (e) { /* private mode — nothing to remember it in */ }
    return on;
  }

  // Which avatar YOU wear (an id of AVATARS, sent with your frames); absent =
  // DEFAULT_AVATAR. '3d' is what the first 3D switch stored.
  var _styleFromUrl = _urlAvatar === '3d';
  var _pickers = [];

  function readStyle() {
    if (_styleFromUrl) return '3d';
    try {
      var id = avatarById(localStorage.getItem(STYLE_KEY)).id;
      return id === FALLBACK_AVATAR || (id === 'custom' && !readRecipe()) ? DEFAULT_AVATAR : id;
    } catch (e) { return DEFAULT_AVATAR; }
  }

  // A whole number from 1 to 2^32 - 1, or 0. Also for text off the wire.
  function validSeed(n) {
    n = Number(n);
    return Number.isInteger(n) && n > 0 && n <= 0xffffffff ? n : 0;
  }

  function readSeed() {
    try { return validSeed(localStorage.getItem(SEED_KEY)); } catch (e) { return 0; }
  }

  function rollSeed() {
    var old = readSeed(), next = old;
    while (next === old) next = 1 + Math.floor(Math.random() * 0xffffffff);
    try { localStorage.setItem(SEED_KEY, String(next)); } catch (e) { /* private mode */ }
  }

  // The avatar made in the studio (avatar/recipe.js), as it travels; '' for none.
  function readRecipe() {
    try {
      var text = localStorage.getItem(RECIPE_KEY) || '';
      return text.length <= 256 && /^Ag[A-Za-z0-9+/]+=*$/.test(text) ? text : '';
    } catch (e) { return ''; }
  }

  // Kept, with its small picture for the chip, and worn from now on.
  function saveRecipe(text, thumb) {
    try {
      localStorage.setItem(THUMB_KEY, thumb || '');
      localStorage.setItem(RECIPE_KEY, text);
    } catch (e) { return false; }
    if (readChoice() === 'custom') applyStyleSetting(); else choose('custom');
    return true;
  }

  function syncPickers() { _pickers.forEach(function (p) { p.sync(); }); syncHeadToggles(); }

  // Puts every self-view on this page in the current choice, and its pickers.
  function applyStyleSetting() {
    var style = readStyle(), roll = readSeed();
    _styled.forEach(function (fn) { fn(style, roll, readRecipe()); });
    syncPickers();
  }

  function setStyle(style) {
    style = avatarById(style).id;
    _styleFromUrl = false;
    try {
      if (style === DEFAULT_AVATAR) localStorage.removeItem(STYLE_KEY);
      else localStorage.setItem(STYLE_KEY, style);
    } catch (e) { /* private mode */ }
    applyStyleSetting();
  }

  // What is chosen: 'off' (the camera's own picture) or an avatar's id.
  function readChoice() { return readMode() ? readStyle() : 'off'; }

  // The one way to choose. Between two avatars it is live, with no camera
  // restart; to or from the picture, the pixelated face or the mesh, the mode's listener
  // restarts the camera. The avatar goes first, so that it comes back wearing it.
  function choose(choice) {
    var before = readCamera();
    if (choice === '3d') rollSeed();   // every pick of it is another face
    if (choice !== 'off') setStyle(choice);
    if ((choice !== 'off') !== readMode()) setMode(choice !== 'off');
    else if (choice !== 'off') {
      writeMode(true);
      // Video instead of face frames, or the reverse.
      if (readCamera() !== before && _onMode) _onMode(true);
    }
    syncPickers();
  }

  // The other window (preferences ↔ main): no bridge needed in either page for
  // the look; the mode's restart is main.js's. A null key is localStorage.clear().
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', function (e) {
      if (e.key === STYLE_KEY || e.key === SEED_KEY || e.key === RECIPE_KEY || e.key === null) { _styleFromUrl = false; applyStyleSetting(); }
      if (e.key === MODE_KEY || e.key === null) { _modeFromUrl = false; syncPickers(); }
      if (e.key === ME_KEY || e.key === null) { _me = null; _meState = ''; syncPickers(); }
    });
  }

  function styleName(style) {
    if (typeof tr !== 'function') return style;
    if (style === 'film') return tr('js.avatar_style_film', 'Animated film');
    if (style === 'anime') return tr('js.avatar_style_anime', 'Anime');
    if (style === 'manga') return tr('js.avatar_style_manga', 'Manga');
    if (style === 'comic') return tr('js.avatar_style_comic', 'Comic');
    if (style === 'paint') return tr('js.avatar_style_paint', 'Painted');
    if (style === 'sketch') return tr('js.avatar_style_sketch', 'Sketch');
    if (style === 'clear') return tr('js.avatar_style_clear', 'Clear line');
    if (style === 'yellow') return tr('js.avatar_style_yellow', 'Yellow cartoon');
    if (style === 'blue') return tr('js.avatar_style_blue', 'Blue alien');
    if (style === 'pop') return tr('js.avatar_style_pop', 'Pop art');
    if (style === 'statue') return tr('js.avatar_style_statue', 'Marble statue');
    return tr('js.avatar_style_natural', 'Real');
  }

  // What the picker calls an avatar, in the page's language (null: none at all).
  function avatarName(a) {
    if (typeof tr !== 'function') return a ? a.id : 'none';
    if (!a) return tr('js.no_avatar', 'No avatar, my camera’s picture');
    if (a.custom) return tr('js.avatar_custom', 'My own avatar');
    if (a.ready) return styleName(a.kind) + ' ' + a.n;
    if (a.n) return tr('js.avatar_face_n', '3D face {n}', { n: a.n });
    if (a.own) return tr('js.avatar_me', 'Looks like me');
    if (a.id === '3d') return tr('js.avatar_face_random', 'A 3D face picked at random');
    if (a.id === 'blue') return tr('js.avatar_blue', 'Blue head');
    if (a.id === 'wire') return tr('js.avatar_wireframe', 'Wireframe');
    if (a.mesh) return tr('js.avatar_mesh', 'Face mesh (your face shows)');
    return tr('js.avatar_pixelated', 'Pixelated face');
  }
  if (typeof I18N !== 'undefined') I18N.onChange(function () { syncPickers(); });

  // The row of chips, the backgrounds' own look: no avatar, then every avatar.
  // opts: { label, onPick(choice) }
  function renderPicker(el, opts) {
    if (!el) return null;
    opts = opts || {};
    el.innerHTML = '';
    el.classList.add('bg-picker');
    el.setAttribute('role', 'radiogroup');
    if (opts.label) el.setAttribute('aria-label', opts.label);
    var chips = [null].concat(AVATARS).map(function (a) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'bg-chip avatar-chip ' + (a ? 'bg-chip-image' : 'bg-chip-none');
      b.setAttribute('role', 'radio');
      b.dataset.avatar = a ? a.id : 'off';
      if (a && a.custom) b.innerHTML = '<span class="bg-chip-plus" aria-hidden="true">+</span>';
      else if (a) b.style.backgroundImage = 'url("' + new URL('assets/avatar/thumbs/' + a.id + '.jpg', document.baseURI).href + '")';
      else {
        b.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
          'stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/>' +
          '<line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/></svg>';
      }
      b.addEventListener('click', function () { pick(b.dataset.avatar); });
      el.appendChild(b);
      return b;
    });
    function pick(choice) {
      // Nothing made yet: make it first.
      if (choice === 'custom' && !readRecipe()) { openStudio(opts); return; }
      // No pictures of you yet: they are taken first.
      if (choice === 'me' && !hasMe()) { openSetup(opts); return; }
      choose(choice);
      if (opts.onPick) opts.onPick(choice);
    }
    // Under the chips: you, in which style; and the way to the studio.
    var more = el.nextElementSibling;
    if (more && more.classList.contains('avatar-more')) more.remove();
    more = document.createElement('div');
    more.className = 'avatar-more';
    var like = document.createElement('div');
    like.className = 'avatar-like';
    like.setAttribute('role', 'group');
    var pills = LIKE_STYLES.map(function (style) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'avatar-pill';
      b.dataset.like = likeId(style);
      b.addEventListener('click', function () { pick(b.dataset.like); });
      like.appendChild(b);
      return b;
    });
    var studio = document.createElement('button');
    studio.type = 'button';
    studio.className = 'btn btn-secondary btn-sm avatar-studio-open';
    studio.addEventListener('click', function () { openStudio(opts); });
    // Your pictures: again, or gone.
    var again = document.createElement('button'), gone = document.createElement('button');
    again.type = gone.type = 'button';
    again.className = 'btn btn-secondary btn-sm avatar-setup-open';
    gone.className = 'btn btn-ghost btn-sm avatar-setup-forget';
    again.addEventListener('click', function () { openSetup(opts); });
    var hair = document.createElement('button');
    hair.type = 'button';
    hair.className = 'btn btn-secondary btn-sm avatar-hair-open';
    hair.addEventListener('click', function () { openSetup(opts, true); });
    gone.addEventListener('click', function () {
      // Without them this avatar would take new ones by itself: another is worn.
      forgetMe();
      if (avatarById(readStyle()).own) { setStyle(DEFAULT_AVATAR); if (opts.onPick) opts.onPick(readChoice()); }
    });
    more.appendChild(like);
    more.appendChild(hair);
    more.appendChild(again);
    more.appendChild(gone);
    more.appendChild(studio);
    el.insertAdjacentElement('afterend', more);
    // One tab stop. The arrows only move, unlike most radio groups: an arrow
    // too far would land on "no avatar" and show the camera's picture.
    el.onkeydown = function (e) {
      var step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      var i = chips.indexOf(document.activeElement);
      if (i < 0) return;
      // Kept from the room's own keys: there Enter means hands-free, and Space
      // often is the talk key.
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation();
        if (!e.repeat) pick(chips[i].dataset.avatar);
        return;
      }
      if (!step) return;
      e.preventDefault();
      chips[(i + step + chips.length) % chips.length].focus();
    };
    function sync() {
      var now = readChoice(), worn = now === 'off' ? null : avatarById(now), mine = readRecipe(), thumb = '';
      try { thumb = localStorage.getItem(THUMB_KEY) || ''; } catch (e) { /* none */ }
      if (!mine || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(thumb)) thumb = '';
      like.classList.toggle('hidden', !(worn && worn.own));
      pills.forEach(function (b, i) {
        b.textContent = styleName(LIKE_STYLES[i]);
        b.classList.toggle('is-active', b.dataset.like === now);
        b.setAttribute('aria-pressed', b.dataset.like === now ? 'true' : 'false');
      });
      again.classList.toggle('hidden', !(worn && worn.own));
      gone.classList.toggle('hidden', !hasMe());
      hair.classList.toggle('hidden', !(worn && worn.own && hasMe()));
      if (typeof tr === 'function') {
        hair.textContent = tr('js.avatar_hair_open', 'Change my hair');
        again.textContent = hasMe() ? tr('js.avatar_setup_again', 'Take my pictures again') : tr('js.avatar_setup_open', 'Take my pictures');
        gone.textContent = tr('js.avatar_setup_forget', 'Delete my pictures');
      }
      if (typeof tr === 'function') studio.textContent = mine ? tr('js.avatar_studio_edit', 'Edit my avatar') : tr('js.avatar_studio_create', 'Create my avatar');
      chips.forEach(function (b, i) {
        var on = b.dataset.avatar === now || (b.dataset.avatar === 'me' && !!worn && !!worn.own);
        if (b.dataset.avatar === 'custom') {
          b.style.backgroundImage = thumb ? 'url("' + thumb + '")' : '';
          b.classList.toggle('is-empty', !thumb);
        }
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
        b.title = avatarName(i ? AVATARS[i - 1] : null);
        b.setAttribute('aria-label', b.title);
      });
    }
    sync();
    var picker = { sync: sync, element: el };
    _pickers.push(picker);
    return picker;
  }

  // --- The avatar studio (avatar/studio.js) ---
  // opts: { onPick(choice), called when the avatar made there is worn; camera(),
  // the raw camera already in use here, null: none, false: it is not to be
  // touched (a call in another window has it) }
  var _studio = null;
  function openStudio(opts) {
    if (_studio) return _studio;
    _studio = import(new URL('avatar/studio.js', document.baseURI).href).then(function (mod) {
      return mod.openStudio(api, { worn: readStyle(), camera: opts && opts.camera, onSave: function () { if (opts && opts.onPick) opts.onPick('custom'); }, onClose: function () { _studio = null; } });
    }).catch(function (e) {
      _studio = null;
      console.warn('[Avatar] the studio cannot open:', e && e.message ? e.message : e);
    });
    return _studio;
  }

  // The guided set-up of "looks like me" (avatar/setup.js). opts: as openStudio()'s;
  // hair: only another haircut, for the pictures there are.
  var _setup = null;
  function openSetup(opts, hair) {
    if (_setup) return _setup;
    _setup = import(new URL('avatar/setup.js', document.baseURI).href).then(function (mod) {
      return mod.openSetup(api, { camera: opts && opts.camera, worn: readStyle(), hair: hair === true, onSave: function (choice) { choose(choice); if (opts && opts.onPick) opts.onPick(choice); }, onClose: function () { _setup = null; } });
    }).catch(function (e) {
      _setup = null;
      console.warn('[Avatar] the set-up cannot open:', e && e.message ? e.message : e);
    });
    return _setup;
  }

  // Every frame that a tracker of this page makes, as an object. → stop()
  function watch(fn) {
    _watching.add(fn);
    return function () { _watching.delete(fn); };
  }

  // What the person in front of the camera looks like (avatar/traits.js), now if
  // it is known already and whenever it changes, while a tracker runs. → stop()
  function measure(fn) {
    _measuring.add(fn);
    if (_measured) fn(_measured);
    return function () { _measuring.delete(fn); };
  }

  function setMode(on) {
    on = writeMode(on);
    if (_onMode) { try { _onMode(on); } catch (e) { /* ignore */ } }
    return on;
  }

  function onModeChange(fn) { _onMode = typeof fn === 'function' ? fn : null; }

  var api = {
    MODE_KEY: MODE_KEY,
    STYLE_KEY: STYLE_KEY,
    SEED_KEY: SEED_KEY,
    readSeed: readSeed,
    readStyle: readStyle,
    setStyle: setStyle,
    HANDS_KEY: HANDS_KEY,
    TONGUE_KEY: TONGUE_KEY,
    renderHandsToggle: function (el, opts) { return renderFlagToggle(el, HANDS_KEY, opts, 'Show my hands'); },
    renderTongueToggle: function (el, opts) { return renderFlagToggle(el, TONGUE_KEY, opts, 'Show my tongue'); },
    HEAD_KEY: HEAD_KEY,
    PIXEL_KEY: PIXEL_KEY,
    readPixelSize: readPixelSize,
    renderPixelSize: renderPixelSize,
    readCamera: readCamera,
    needsPicture: needsPicture,
    readHeadOnly: function () { return readFlag(HEAD_KEY); },
    // A running camera must start again for this one, as for the mode itself.
    renderHeadToggle: function (el, opts) {
      return renderFlagToggle(el, HEAD_KEY, Object.assign({}, opts, { onChange: function (on) {
        syncHeadToggles();
        if (opts && opts.onChange) opts.onChange(on);
        if (readMode() && _onMode) _onMode(true);
      } }), 'Only replace my head');
    },
    HAND_MODEL_FILE: HAND_MODEL_FILE,
    HAIR_MODEL_FILE: HAIR_MODEL_FILE,
    createHairSegmenter: createHairSegmenter,
    encodeHands: encodeHands,
    decodeHands: decodeHands,
    handsFromResult: handsFromResult,
    assignFaces: assignFaces,
    guestAvatar: guestAvatar,
    createTongueState: createTongueState,
    encodeTongueSide: encodeTongueSide,
    encodeTongueUp: encodeTongueUp,
    readMode: readMode,
    writeMode: writeMode,
    setMode: setMode,
    onModeChange: onModeChange,
    AVATARS: AVATARS,
    avatarById: avatarById,
    readChoice: readChoice,
    choose: choose,
    RECIPE_KEY: RECIPE_KEY,
    readRecipe: readRecipe,
    saveRecipe: saveRecipe,
    LIKE_STYLES: LIKE_STYLES,
    likeId: likeId,
    styleName: styleName,
    // Whether this avatar's id says too little to draw it, and `p` goes with it.
    needsMore: function (id) { return onTheWire(avatarById(id)); },
    wearsPhoto: function (id) { return wearsPhoto(avatarById(id)); },
    openStudio: openStudio,
    openSetup: openSetup,
    ME_KEY: ME_KEY,
    hasMe: hasMe,
    readMe: readMe,
    saveMe: saveMe,
    forgetMe: forgetMe,
    CUT_KEY: CUT_KEY,
    readCut: readCut,
    saveCut: saveCut,
    photoId: photoId,
    tracking: function () { return _trackers > 0; },
    watch: watch,
    measure: measure,
    renderPicker: renderPicker,
    startSelfView: startSelfView,
    startHeadSwap: startHeadSwap,
    currentBackdrop: currentBackdrop,
    parseBackdrop: parseBackdrop,
    currentTurn: currentTurn,
    parseTurn: parseTurn,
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
