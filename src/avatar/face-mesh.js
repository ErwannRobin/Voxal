// The face mesh: the net of MediaPipe's own face landmarks (468 points, 852
// triangles), drawn over the face it was read from, in the camera's picture. It
// hides nothing. Which points are joined comes with the vision runtime
// (FaceLandmarker.FACE_LANDMARKS_*), so there is nothing to download.

const NET = '#ffffff', LINE = '#5ff2e0';   // the triangles; eyes, brows, lips and the face's outline
// How strong the triangles are, from seen edge-on to seen from the front.
const FACING = [[0.25, 0.22], [0.6, 0.4], [1.01, 0.6]];   // [up to this much toward the camera, opacity]
const STEADY = 0.022;      // of the face's width: a point that moved this much is followed at once, less is noise, partly
const LOST_MS = 300;       // after this long unseen, a face starts anew

// lists: { FACE_LANDMARKS_TESSELATION, FACE_LANDMARKS_CONTOURS }, each [{ start, end }].
// The first comes as triangles, three sides at a time.
function readNet(lists) {
  const sides = lists.FACE_LANDMARKS_TESSELATION, edges = new Map(), triangles = [];
  for (let i = 0; i + 2 < sides.length; i += 3) {
    triangles.push([sides[i].start, sides[i + 1].start, sides[i + 2].start]);
    for (let k = i; k < i + 3; k++) {
      const a = Math.min(sides[k].start, sides[k].end), b = Math.max(sides[k].start, sides[k].end), key = a + ' ' + b;
      if (!edges.has(key)) edges.set(key, { a, b, of: [] });
      edges.get(key).of.push(i / 3);
    }
  }
  const byPoints = new Map([...edges.values()].map((e) => [e.a + ' ' + e.b, e]));
  const lines = lists.FACE_LANDMARKS_CONTOURS.map(({ start, end }) => ({ a: start, b: end, of: (byPoints.get(Math.min(start, end) + ' ' + Math.max(start, end)) || { of: [] }).of }));
  return { edges: [...edges.values()], lines, triangles, points: [...new Set(triangles.flat())] };
}

export function createFaceMesh() {
  let net = null, from = null, was = null, at = 0;

  // The landmarks in pixels, their noise taken out: MediaPipe steadies them
  // itself only when it looks for one face.
  function steady(landmarks, W, H, now) {
    const p = landmarks.map((l) => [l.x * W, l.y * H, l.z * W]);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of p) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const size = Math.max(x1 - x0, (y1 - y0) * 0.8, 1);
    if (was && was.length === p.length && now - at < LOST_MS) {
      p.forEach((v, i) => {
        const o = was[i], k = Math.min(1, Math.max(0.3, Math.hypot(v[0] - o[0], v[1] - o[1]) / (STEADY * size)));
        for (let j = 0; j < 3; j++) v[j] = o[j] + (v[j] - o[j]) * k;
      });
    }
    was = p; at = now;
    return { p, size };
  }

  return {
    // landmarks: one face's, as MediaPipe gives them (0-1 of the picture).
    draw(ctx, landmarks, lists, W, H, now) {
      if (!landmarks || !landmarks.length || !lists || !lists.FACE_LANDMARKS_TESSELATION) return false;
      if (from !== lists) { net = readNet(lists); from = lists; }
      const { p, size } = steady(landmarks, W, H, now);
      // How much each triangle faces the camera, 0 (edge-on) to 1; below 0: its back.
      const facing = net.triangles.map(([a, b, c]) => {
        const u = p[b].map((v, i) => v - p[a][i]), v = p[c].map((w, i) => w - p[a][i]);
        const x = u[1] * v[2] - u[2] * v[1], y = u[2] * v[0] - u[0] * v[2], z = u[0] * v[1] - u[1] * v[0];
        return -z / (Math.hypot(x, y, z) || 1);   // MediaPipe lists them counter-clockwise, y and z pointing down and away
      });
      const seen = (e) => (e.of.length ? Math.max(...e.of.map((t) => facing[t])) : 1);
      const px = Math.max(1, size / 220);
      ctx.save();
      ctx.lineCap = ctx.lineJoin = 'round';
      const stroke = (list, colour, alpha, width) => {
        ctx.strokeStyle = colour; ctx.globalAlpha = alpha; ctx.lineWidth = width;
        ctx.beginPath();
        for (const e of list) { ctx.moveTo(p[e.a][0], p[e.a][1]); ctx.lineTo(p[e.b][0], p[e.b][1]); }
        ctx.stroke();
      };
      const rows = FACING.map(() => []);
      for (const e of net.edges) { const f = seen(e); if (f > 0) rows[FACING.findIndex((r) => f <= r[0])].push(e); }
      rows.forEach((row, i) => stroke(row, NET, FACING[i][1], px * 0.8));
      stroke(net.lines.filter((e) => seen(e) > 0), LINE, 0.95, px * 1.6);
      // A dot on every point that is not behind the head.
      const front = new Set();
      net.triangles.forEach((t, i) => { if (facing[i] > 0) t.forEach((v) => front.add(v)); });
      ctx.fillStyle = NET; ctx.globalAlpha = 0.9;
      ctx.beginPath();
      for (const i of front) { ctx.moveTo(p[i][0] + px * 1.3, p[i][1]); ctx.arc(p[i][0], p[i][1], px * 1.3, 0, Math.PI * 2); }
      ctx.fill();
      ctx.restore();
      return true;
    },
  };
}
