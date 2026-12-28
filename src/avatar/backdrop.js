// The avatar camera's virtual background: an animated scene behind a drawn head
// (docs/avatar-camera.md, "Virtual background").
//
// An ES module, loaded with import() by face-avatar.js the first time an avatar
// has a scene behind it. ONE WebGL context for every avatar on the page, like
// gnm-head.js and for the same reason. Two avatars in the same scene and light
// share one picture. Redraws are rationed for the whole page, the stalest scene
// first: more avatars means each scene is redrawn less often, never more work.
//
// Until a scene is ready, or where it cannot be drawn (no real graphics chip,
// a lost context, too many different scenes at once), the scene's still
// picture stands in.
//
// A sender on a phone turns the scene with the phone. Such an avatar has a
// picture of its own, drawn a little larger than what shows (OVERSCAN), and
// between two redraws that picture is moved to where the phone has got to: the
// room follows at the avatar's own rate, however rare the redraws are.
//
// Who looks at an avatar can walk round it (`around`, face-avatar.js): the scene
// then has a picture of its own too, seen from where that viewer stands.
/* global VideoScenes, VideoEffects */

const W = 640, H = 480;            // the avatar's own canvas size
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Mac/.test(navigator.platform || '') && navigator.maxTouchPoints > 1);
const REDRAW_MS = PHONE ? 200 : 100;   // between any two redraws, whichever the scene
const CPU_SHARE = 8;               // ... and at least this many times what one costs the page
const MAX_SCENES = PHONE ? 2 : 4;  // different scenes alive at once
const MAX_VIEWS = 8;               // different scene + light pairs: a peer names them, so they are bounded
const UNUSED_MS = 5000;            // a picture nobody drew for this long is let go
const MOVING_MS = 66;              // instead of REDRAW_MS, while a picture is OFF or more behind its phone
const WALKING_MS = 33;             // the same while the viewer walks round the avatar: the hand feels a delay
const WALKING_SHARE = 3;           // ... and CPU_SHARE's part then
const AWAY = 0.9;                  // metres from the scene's camera to the avatar it is walked round
const OFF = 0.01;                  // radians: moving a flat picture further than this shows at its edges
const OVERSCAN = 1.12;             // about 3 degrees of turn on every side
const STILL_TAN = 0.49;            // half a still picture's height, as an angle's tangent (the scenes' 52 degrees)

let stage = null, users = 0, born = 0;
const stills = new Map();          // scene id -> Image

function createStage() {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  let gl = null;
  try { gl = canvas.getContext('webgl2', { alpha: false, antialias: false }); } catch (e) { /* none */ }
  // The test hook is the scene pictures' own.
  const usable = !!gl && (window.__voxalThumbsOnSoftwareGL || !VideoScenes.isSoftwareGL(gl));
  const s = { canvas, gl, usable, scenes: new Map(), views: new Map(), t0: performance.now(), last: -1e9, cost: 0 };
  s.onLost = (e) => { e.preventDefault(); s.usable = false; };
  canvas.addEventListener('webglcontextlost', s.onLost);
  if (gl && !usable) dropContext(s);
  return s;
}

function dropContext(s) {
  if (!s.gl) return;
  s.canvas.removeEventListener('webglcontextlost', s.onLost);
  VideoScenes.releaseContext(s.gl);
  const ext = s.gl.getExtension('WEBGL_lose_context');
  if (ext) ext.loseContext();
  s.gl = null;
  s.canvas.width = s.canvas.height = 0;
}

function releaseStage() {
  const s = stage;
  stage = null;
  if (!s) return;
  s.usable = false;
  s.scenes.forEach(disposeScene);
  dropContext(s);
}

function disposeScene(sc) {
  sc.gone = true;
  if (sc.r) { try { sc.r.dispose(); } catch (e) { /* a lost context */ } sc.r = null; }
}

function sceneFor(s, id) {
  let sc = s.scenes.get(id);
  if (sc || s.scenes.size >= MAX_SCENES) return sc;
  sc = { r: null, gone: false };
  s.scenes.set(id, sc);
  VideoScenes.createRenderer(s.gl, id, { quality: 'preview', mobile: PHONE }).then((r) => {
    if (sc.gone || !s.usable) r.dispose(); else sc.r = r;
  }).catch((e) => console.warn('[Avatar] background unavailable, showing its still picture:', e && e.message ? e.message : e));
  return sc;
}

function sweep(s, now) {
  s.views.forEach((v, key) => { if (now - v.used > UNUSED_MS) s.views.delete(key); });
  const live = new Set([...s.views.values()].map((v) => v.id));
  s.scenes.forEach((sc, id) => { if (!live.has(id)) { disposeScene(sc); s.scenes.delete(id); } });
}

// From a picture drawn at turn `a` to the same room at turn `b` ({ yaw, pitch,
// roll } or null): where its centre goes (x right, y down, in focal lengths) and
// how far it rolls (radians, clockwise). VideoScenes.viewMatrix's columns are the
// camera's right, up and back.
export function moveBetween(a, b) {
  const A = VideoScenes.viewMatrix(a), B = VideoScenes.viewMatrix(b);
  const m = (i, j) => B[i * 3] * A[j * 3] + B[i * 3 + 1] * A[j * 3 + 1] + B[i * 3 + 2] * A[j * 3 + 2];
  // Beyond a quarter turn the old centre is behind: far off, on the side it left by.
  const ahead = Math.max(0.1, m(2, 2));
  return { x: -m(0, 2) / ahead, y: m(1, 2) / ahead, roll: -Math.atan2(m(1, 0), m(0, 0)) };
}

function behind(v) {
  if (v.at === v.turn) return 0;
  const d = moveBetween(v.at, v.turn), zoom = (t) => (t && t.around ? t.around.zoom : 1);
  return Math.hypot(d.x, d.y) + Math.abs(d.roll) + Math.abs(zoom(v.at) - zoom(v.turn)) * 0.2;
}

// How the scene is seen: turned by its sender's phone, and walked round by who
// looks, as far as they like. A scene that ends somewhere (`walk` in the catalogue)
// never passes that end, both together: to the sides it swings out to it and is in
// front again when the viewer is behind the head, so that it never jumps, however
// many times they go round; up and down it slows down on the way there.
export function seenFrom(id, turn, around) {
  if (!around) return turn;
  const t = turn || { yaw: 0, pitch: 0, roll: 0 }, most = VideoEffects.WALK_LIMIT;
  const scene = VideoScenes.byId(id), ends = (scene && scene.walk) || {}, rad = (deg) => deg * Math.PI / 180;
  const both = (a, b, lo, hi) => Math.min(Math.max(hi, a), Math.max(Math.min(lo, a), a + b));
  const side = ends.side && rad(ends.side), yaw = side ? both(t.yaw, side * Math.sin(around.yaw), -side, side) : t.yaw + around.yaw;
  const end = around.pitch < 0 ? ends.above : ends.below, slow = end && rad(end);
  const pitch = both(t.pitch, slow ? slow * Math.tanh(around.pitch / slow) : around.pitch, -(ends.above ? rad(ends.above) : most.down), ends.below ? rad(ends.below) : most.up);
  return { yaw, pitch, roll: t.roll, around: { yaw: yaw - t.yaw, pitch: pitch - t.pitch, zoom: around.zoom || 1, far: AWAY } };
}

// One redraw at most: of the view that has waited longest, one that is behind
// its phone counting for more (twice as much a degree).
function redraw(s, now) {
  const walked = [...s.views.values()].some((v) => v.turn && v.turn.around && now - v.used < 100 && behind(v) > 0.001);
  if (now - s.last < (walked ? Math.max(WALKING_MS, s.cost * WALKING_SHARE) : Math.max(MOVING_MS, s.cost * CPU_SHARE))) return;
  sweep(s, now);
  let next = null, most = -1, moving = false;
  s.views.forEach((v) => {
    const sc = sceneFor(s, v.id);
    // Nobody looks at it now: an avatar that turns, or no longer does, left it.
    if (!sc || !sc.r || now - v.used > 1000) return;
    const off = behind(v), need = (now - v.drawn) * (1 + off * 60);
    if (off > OFF || (walked && off > 0)) moving = true;
    if (need > most) { most = need; next = v; }
  });
  if (!next || (!moving && now - s.last < REDRAW_MS)) return;
  s.last = now;
  // Nobody in front of it (no shadow, no light wrap), and the light on the left
  // like the one on the heads.
  const look = VideoScenes.defaultLook();
  Object.assign(look, { cx: 0.5, cy: 3, sx: 0.01, sy: 0.01, dirX: -0.6, side: -1, sideMix: 0 });
  if (next.light) { look.exposure = next.light.exposure; look.tint = next.light.tint; }
  const t0 = performance.now(), r = s.scenes.get(next.id).r;
  // The old shaders cannot draw larger: theirs turns at each redraw only.
  next.wide = next.turn && r.fov ? OVERSCAN : 1;
  next.tan = Math.tan((r.fov ? r.fov(W / H) : 50) * Math.PI / 360);
  r.draw(null, W, H, VideoScenes.THUMB_TIME + (now - s.t0) / 1000, look, next.wide > 1 ? { overscan: next.wide } : null, next.turn);
  next.canvas.getContext('2d').drawImage(s.canvas, 0, 0);
  s.cost = s.cost ? s.cost * 0.8 + (performance.now() - t0) * 0.2 : 1;   // the first compiles
  next.drawn = now;
  next.at = next.turn;
}

function still(id) {
  let img = stills.get(id);
  if (!img) {
    img = new Image();
    img.src = new URL('../assets/scenes/' + id + '.jpg', import.meta.url).href;
    stills.set(id, img);
  }
  return img.complete && img.naturalWidth ? img : null;
}

// The picture over all of w x h, enlarged by `zoom`, then moved by `move`
// (moveBetween) as far as it goes without showing its edge. `soft`: it slows
// down on the way there instead of stopping.
function cover(ctx, img, iw, ih, w, h, { flip, zoom = 1, move, tan, soft } = {}) {
  const k = Math.max(w / iw, h / ih) * zoom, pw = iw * k, ph = ih * k;
  ctx.save();
  ctx.translate(w / 2, h / 2);
  if (move) {
    const f = h / 2 / tan, most = (zoom - 1) / 4, a = Math.max(-most, Math.min(most, move.roll));
    const s = Math.abs(Math.sin(a)), c = Math.cos(a);
    // How far each way, with the picture rolled by `a`.
    const rx = Math.max(0, (pw - ph * s) / c - w) / 2, ry = Math.max(0, (ph - pw * s) / c - h) / 2;
    const to = (v, r) => soft && r ? r * Math.tanh(v / r) : Math.max(-r, Math.min(r, v));
    ctx.translate(to(move.x * f, rx), to(move.y * f, ry));
    ctx.rotate(a);
  }
  if (flip) ctx.scale(-1, 1);
  ctx.drawImage(img, -pw / 2, -ph / 2, pw, ph);
  ctx.restore();
}

// -> { draw(ctx, w, h, spec, turn, around) -> 'scene' | 'still' | false, dispose() }
// spec: { id: a built-in scene's, light: { exposure, tint } or null, key }
// turn: { yaw, pitch, roll } of the sender's phone (radians), or null for a
// camera that stands still. A new object whenever it changes.
// around: { yaw, pitch, zoom }, where the viewer walked to, or null: in front. Same.
export function createBackdrop() {
  users++;
  const own = '#' + (++born);      // the view of this avatar alone, while it turns
  let disposed = false, last = null, was = {};
  return {
    draw(ctx, w, h, spec, turn, around) {
      if (disposed) return false;
      if (was.id !== spec.id || was.turn !== turn || was.around !== around) was = { id: spec.id, turn, around, seen: seenFrom(spec.id, turn || null, around || null) };
      turn = was.seen;
      if (!stage) stage = createStage();
      const s = stage, now = performance.now();
      if (s.usable) {
        const key = turn ? own : spec.key;
        let v = s.views.get(key);
        if (v && v.id !== spec.id) v = null;
        if (!v && (turn || [...s.views.keys()].filter((k) => k[0] !== '#').length < MAX_VIEWS)) {
          const canvas = document.createElement('canvas');
          canvas.width = W; canvas.height = H;
          v = { id: spec.id, canvas, drawn: -Infinity, at: null };
          s.views.set(key, v);
        }
        if (v) { v.light = spec.light; v.turn = turn; v.used = now; }
        try { redraw(s, now); } catch (e) { s.usable = false; console.warn('[Avatar] background stopped:', e && e.message ? e.message : e); }
        if (v && v.drawn > 0) last = v;
        // The first turn, or the last: the other picture serves until this one is drawn.
        if (last && last.id === spec.id) {
          cover(ctx, last.canvas, W, H, w, h, { zoom: last.wide, tan: last.tan, move: last.at || turn ? moveBetween(last.at, turn) : null });
          return 'scene';
        }
      }
      // The stills are lit from the right: turned round, like the scene above.
      const img = still(spec.id);
      if (!img) return false;
      cover(ctx, img, img.naturalWidth, img.naturalHeight, w, h, { flip: true, zoom: turn ? OVERSCAN : 1, tan: STILL_TAN, soft: true, move: turn && moveBetween(null, turn) });
      return 'still';
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      last = null;
      if (stage) stage.views.delete(own);
      if (--users === 0) releaseStage();
    },
  };
}
