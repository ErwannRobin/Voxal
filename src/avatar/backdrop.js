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
/* global VideoScenes */

const W = 640, H = 480;            // the avatar's own canvas size
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Mac/.test(navigator.platform || '') && navigator.maxTouchPoints > 1);
const REDRAW_MS = PHONE ? 200 : 100;   // between any two redraws, whichever the scene
const CPU_SHARE = 8;               // ... and at least this many times what one costs the page
const MAX_SCENES = PHONE ? 2 : 4;  // different scenes alive at once
const MAX_VIEWS = 8;               // different scene + light pairs: a peer names them, so they are bounded
const UNUSED_MS = 5000;            // a picture nobody drew for this long is let go

let stage = null, users = 0;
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

// One redraw at most, of the view that has waited longest.
function redraw(s, now) {
  if (now - s.last < Math.max(REDRAW_MS, s.cost * CPU_SHARE)) return;
  sweep(s, now);
  let next = null;
  s.views.forEach((v) => {
    const sc = sceneFor(s, v.id);
    if (sc && sc.r && (!next || v.drawn < next.drawn)) next = v;
  });
  if (!next) return;
  s.last = now;
  // Nobody in front of it (no shadow, no light wrap), and the light on the left
  // like the one on the heads.
  const look = VideoScenes.defaultLook();
  Object.assign(look, { cx: 0.5, cy: 3, sx: 0.01, sy: 0.01, dirX: -0.6, side: -1, sideMix: 0 });
  if (next.light) { look.exposure = next.light.exposure; look.tint = next.light.tint; }
  const t0 = performance.now();
  s.scenes.get(next.id).r.draw(null, W, H, VideoScenes.THUMB_TIME + (now - s.t0) / 1000, look, null, null);
  next.canvas.getContext('2d').drawImage(s.canvas, 0, 0);
  s.cost = s.cost ? s.cost * 0.8 + (performance.now() - t0) * 0.2 : 1;   // the first compiles
  next.drawn = now;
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

function cover(ctx, img, iw, ih, w, h, flip) {
  const k = Math.max(w / iw, h / ih), sw = w / k, sh = h / k;
  ctx.save();
  if (flip) { ctx.translate(w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, 0, 0, w, h);
  ctx.restore();
}

// -> { draw(ctx, w, h, spec) -> 'scene' | 'still' | false, dispose() }
// spec: { id: a built-in scene's, light: { exposure, tint } or null, key }
export function createBackdrop() {
  users++;
  let disposed = false;
  return {
    draw(ctx, w, h, spec) {
      if (disposed) return false;
      if (!stage) stage = createStage();
      const s = stage, now = performance.now();
      if (s.usable) {
        let v = s.views.get(spec.key);
        if (!v && s.views.size < MAX_VIEWS) {
          const canvas = document.createElement('canvas');
          canvas.width = W; canvas.height = H;
          v = { id: spec.id, canvas, drawn: -1 };
          s.views.set(spec.key, v);
        }
        if (v) { v.light = spec.light; v.used = now; }
        try { redraw(s, now); } catch (e) { s.usable = false; console.warn('[Avatar] background stopped:', e && e.message ? e.message : e); }
        if (v && v.drawn >= 0) { cover(ctx, v.canvas, W, H, w, h); return 'scene'; }
      }
      // The stills are lit from the right: turned round, like the scene above.
      const img = still(spec.id);
      if (!img) return false;
      cover(ctx, img, img.naturalWidth, img.naturalHeight, w, h, true);
      return 'still';
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (--users === 0) releaseStage();
    },
  };
}
