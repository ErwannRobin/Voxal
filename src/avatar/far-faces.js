// Faces too small for the face model in the whole picture ("only replace my
// head", FaceAvatar.startHeadSwap). Its detector sees 128x128 pixels, and a wide
// picture fills only part of them: a face under ~9 % of the picture's width is not
// found. In a square as high as the picture it looks bigger, so the left and the
// right square are looked at too, each with a landmarker of its own, which also
// follows whom it found. What was found already is painted over first: nobody is
// looked at twice. Nobody there: a glance now and then, see SCOUT_MS.

const WIDE = 1.2;            // a picture less wide than this has nothing to gain
const SCOUT_MS = 600;        // a square with nobody in it is looked at this often
const ALONE_MS = 100;        // and when nobody at all is found
const KEEP_MS = 1000;        // somebody seen there this lately: at every picture
const COVER = 1.1;           // how much of a face found already is painted over: its neighbour may show right beside it
const F = 0.5 / Math.tan(31.5 * Math.PI / 180);   // MediaPipe's camera: its focal length, in picture heights
// How much of the angle between the two lines of sight its pose turns by: measured
// on rendered heads, 0.2 to 0.35 (docs/avatar-camera.md).
const TURN = 0.3;

// Where the squares start, in pixels. Two that overlap, or none.
export function squares(w, h) { return w >= h * WIDE && w <= h * 2.5 ? [0, w - h] : []; }

// A pose (4x4, column by column, cm) found in the square at x0, as it would have
// been found in the whole picture, whose middle is elsewhere.
export function poseToWhole(m, x0, w, h) {
  const off = (x0 + h / 2 - w / 2) / h / F, deep = -m[14], a = -TURN * (Math.atan(m[12] / deep + off) - Math.atan(m[12] / deep));
  const c = Math.cos(a), s = Math.sin(a), out = Array.from(m);
  for (const i of [0, 4, 8]) { out[i] = c * m[i] + s * m[i + 2]; out[i + 2] = c * m[i + 2] - s * m[i]; }
  out[12] = m[12] + off * deep;
  return out;
}

export function pointsToWhole(list, x0, w, h) {
  return list.map((p) => Object.assign({}, p, { x: (p.x * h + x0) / w, z: p.z * h / w }));
}

// Where a face is, in pixels: its middle and half its size.
function placeOf(points, w, h) {
  let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity;
  for (const p of points) { l = Math.min(l, p.x); r = Math.max(r, p.x); t = Math.min(t, p.y); b = Math.max(b, p.y); }
  return { x: (l + r) / 2 * w, y: (t + b) / 2 * h, rx: (r - l) / 2 * w, ry: (b - t) / 2 * h };
}

// Two finds of one person: the middle of one is in the other.
export function sameFace(a, b) { return Math.hypot((a.x - b.x) / Math.max(a.rx, b.rx), (a.y - b.y) / Math.max(a.ry, b.ry)) < 0.7; }

// make: () => a promise of a landmarker in VIDEO mode, called twice at most.
export function createFarFaces(make) {
  const sides = [0, 1].map(() => ({ eye: null, foundAt: -Infinity, lookedAt: -Infinity, warm: false }));
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  let stopped = false, asked = false, cold = false, looks = 0;

  // One after the other: each takes the page's thread for a moment.
  async function load() {
    for (const s of sides) {
      const eye = await make();
      if (stopped) { eye.close(); return; }
      s.eye = eye;
    }
  }

  function hide(b, x0) {
    ctx.beginPath();
    ctx.ellipse(b.x - x0, b.y, b.rx * COVER, b.ry * COVER, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // res: what was found in the whole picture. Returned with whoever else is there.
  function look(picture, w, h, res, ts, now) {
    cold = false;
    const starts = squares(w, h);
    if (stopped || !starts.length || !res || !res.faceLandmarks) return res;
    // One that cannot be placed: what to do with such a picture is not decided here.
    if ([res.faceBlendshapes, res.facialTransformationMatrixes].some((l) => !l || l.length !== res.faceLandmarks.length)) return res;
    if (!asked) { asked = true; load().catch((e) => console.warn('[Avatar] no look at faces far away:', e && e.message ? e.message : e)); }
    const wait = res.faceLandmarks.length ? SCOUT_MS : ALONE_MS;
    // At most one glance a picture, at the square left alone for longest.
    const idle = sides.filter((s) => s.eye && now - s.foundAt >= KEEP_MS && now - s.lookedAt >= wait).sort((a, b) => a.lookedAt - b.lookedAt)[0];
    const all = { faceLandmarks: res.faceLandmarks.slice(), faceBlendshapes: res.faceBlendshapes.slice(), facialTransformationMatrixes: res.facialTransformationMatrixes.slice() };
    const known = all.faceLandmarks.map((l) => placeOf(l, w, h));
    sides.forEach((s, i) => {
      if (!s.eye || (s !== idle && now - s.foundAt >= KEEP_MS)) return;
      const x0 = starts[i];
      if (canvas.width !== h) canvas.width = canvas.height = h;
      ctx.drawImage(picture, -x0, 0, w, h);
      ctx.fillStyle = '#777';
      known.forEach((b) => hide(b, x0));
      s.lookedAt = now;
      looks++;
      if (!s.warm) cold = s.warm = true;
      let seen;
      try { seen = s.eye.detectForVideo(canvas, ts); } catch { return; }
      const poses = seen.facialTransformationMatrixes || [], blends = seen.faceBlendshapes || [];
      seen.faceLandmarks.forEach((l, n) => {
        if (!poses[n] || !blends[n]) return;
        const points = pointsToWhole(l, x0, w, h), at = placeOf(points, w, h);
        // The model goes on following a face that is painted over by now.
        if (known.some((b) => sameFace(at, b))) return;
        s.foundAt = now;
        known.push(at);
        all.faceLandmarks.push(points);
        all.faceBlendshapes.push(blends[n]);
        all.facialTransformationMatrixes.push(Object.assign({}, poses[n], { data: poseToWhole(poses[n].data, x0, w, h) }));
      });
    });
    return all;
  }

  return {
    look,
    cold: () => cold,          // the last look compiled something: its time says nothing
    looks: () => looks,
    forget() { for (const s of sides) s.foundAt = s.lookedAt = -Infinity; },
    stop() {
      stopped = true;
      for (const s of sides) { if (s.eye) { try { s.eye.close(); } catch { /* ignore */ } } s.eye = null; }
      canvas.width = canvas.height = 0;
    }
  };
}
