# Scene engine (v2): Three.js worlds behind the camera

The animated backgrounds (`preset:<id>`) used to be one ray-marched fragment
shader each, in `src/video-scenes.js`. They are now 3D worlds built with
**Three.js r186** (vendored, MIT) on the camera pipeline's **own WebGL2
context**, one ES module per scene under `src/scenes/`. This page is the
architecture and the authoring guide. The pipeline around a scene (segmentation,
resolve, composite, keyed receivers) is unchanged and described in
`docs/video-effects.md`.

## Why Three.js, and why on the same context

Measured in the architecture spike (same night-city content, cold caches):

| | ray-marched penthouse | hand-written raster | Three.js |
|---|---|---|---|
| SwiftShader first frame | 2.7 s | 0.35 s | 1.06 s |
| SwiftShader redraw 512×288 / 720p | 44 / 270 ms | 30 / 116 ms | 36 / 151 ms |
| Apple M5 first frame | 0.78 s | 0.24 s | 0.55 s |
| Apple M5 redraw 512×288 / 720p | 1.0 / 3.6 ms | 0.4 / 0.6 ms | 0.5 / 0.7 ms |

Three costs 1.2× a hand-written rasteriser in steady state and is far cheaper
than ray marching; what it buys is a documented geometry, material, shadow, IBL
and instancing library that several people can build scenes with at once. A
separate canvas would need a copy every frame (WebGL contexts cannot share
textures), so Three draws on the Processor's context and gives the state back
(`restoreState()` in `engine.js`).

Ray marching survives where it wins: nothing in the catalogue needs it today;
skies, clouds, water ripples and facades are analytic shaders inside the Three
scene (see `kit.js`).

## The pieces

| file | what |
|---|---|
| `src/assets/three/three.min.js` | Three r186 + `mergeGeometries`, `mergeVertices`, `RoundedBoxGeometry`, one ES module (`make three-vendor`, entry `scripts/three-entry.mjs`) |
| `src/scenes/engine.js` | one Three renderer per GL context, the HDR target, the output pass, the material patch, `createRenderer()` |
| `src/scenes/post.js` | the camera's finish: ambient occlusion, a bloom in HDR, a grade (a scene's `post`, below) |
| `src/scenes/clouds.js` | `cumulusAtlas()`: volumetric cumulus, ray-marched once into a texture (below) |
| `src/scenes/kit.js` | shared generators: sky + IBL bake, planar mirror, water, heightfield terrain, facade windows, rain, glass, foliage, instancing |
| `src/scenes/<id>.js` | one scene each (`export default { id, camera, nearness, build, update }`) |
| `src/scenes/cybercafe-back.js` | the back of the cyber café, for who walks round an avatar (below) |
| `src/video-scenes.js` | the catalogue; `createRenderer(gl, id, opts)` loads a `module: true` scene with `import()` |

The pipeline holds a **renderer object** per scene, whatever draws it:
`draw(fb, w, h, time, look, frame, view)` and `dispose()`. A scene without
`module: true` is its old shader, wrapped in the same object, so scenes could
move one at a time.

## What `draw()` does

1. `renderer.resetState()` — Three knows nothing of the Processor's own draws.
2. Shared uniforms (`k.U`): time, `uNight` (= `sstep(0.62, 0.28, exposure)`),
   `uEmis` (emissive pre-scale), `uDetail` (picture height), `uRes`, `uSubject`.
3. `scene.update(k, state, t, look)`.
4. Camera: the scene's base orientation × the phone/mouse turn, jittered by the
   resolve's sub-pixel offset (`setViewOffset`), vertical FOV widened for an
   upright picture (`fovFor()`: the old FOCAL rule). With `view.around`
   (`{ yaw, pitch, zoom, far }`, the part of the turn that is a walk) the camera
   also moves, on a circle about a point `far` metres ahead: a viewer walking
   round an avatar (`docs/avatar-camera.md`).
5. Render into a half-float target with a depth texture.
6. `restoreState()`, then the scene's **post passes**, if it has any (below).
7. The **output pass** (raw GL) into the pipeline's
   framebuffer: `rgb = srgb(aces(hdr × tint × exposure × 0.55)) + dither` —
   the old shaders' tone — and `alpha = receiver × nearness(depth)`.

### Post: the camera's finish

A scene asks for it with `post`, next to `camera`:

```js
post: {
  ao:    { radius: 0.5, strength: 1, sun: 0.6, far: 16 },
  bloom: { strength: 0.4, threshold: 0.9, knee: 0.5, veil: 0.02 }
}
```

- **`ao`** — ground-truth ambient occlusion from the depth buffer, at half size
  and blurred along depth: the dark line where a cup stands on a table, the
  gap under a shelf. `radius` is metres, `grow` widens it with distance (a
  landscape), `sun` is how far a lit surface escapes it (direct light is not
  occluded), `far` is where it stops. `k.quality.ao` is its number of taps.
- **`bloom`** — light above `threshold` spreads, computed on the HDR picture
  before the tone curve, so a lamp glows and a white wall does not. It is not
  the catalogue's `bloom` (Neon rain only), which the resolve makes from the
  redraw's mip levels in display light.
- **`grade`** — contrast, saturation, lift, tinted shadows and lights. No scene
  uses it yet.

The passes hold no state between redraws and no per-frame noise: the same
moment gives the same picture. The bloom costs the encoder nothing. The
occlusion is free where surfaces are broad (mountain: 360 kb/s with the chain,
366 without) and is not over thin grass (countryside: 254 with it, 214
without), which is why the countryside has none.

### Volumetric clouds, drawn once

`cumulusAtlas(k, { clouds: [{ seed, aspect, az }], sun, sunN, seed })` marches
each cloud through 3D noise with self-shadowing **at build time**, into an atlas
that keeps its lighting apart: day sun, sky light, evening sun, cover. The sky
shader reads `cumulusAt(i, l, px)` and mixes the lights for the hour. Island and
countryside use it. A cloud then costs a redraw one texture read, and holds
still. `k.quality.clouds` / `cloudSteps` size the bake.

### The back of the cyber café

A viewer who walks round an avatar sees the room from all sides; a call only ever sees the
front, which pays nothing for the rest (the same picture to the bit, the same shader):

- The street door and the square behind it, the bench, the arcade machine and the rest are
  built when a camera first leaves its place, in slices of a few milliseconds between the
  redraws. At the usual place none of it is drawn, however far a phone has turned the camera.
- Its lamps are a sum in the shader, and that shader is a **second program** (`backPatch()`:
  the room's own code with the back's added), worn by the whole room only while somebody
  walks. It is compiled beside the page where the driver can, and the room stays as it was
  until it is ready; then the lights come up (`uBack`). A scene made for a viewer who already
  stands behind waits for it instead.
- **The table** is a mesh of its own while somebody walks (the front's vertices are left out
  with the draw range). It thins out as the camera sinks to its height, 10 to 22 degrees
  below, since from under it the top would be half of the picture. It is blended by a
  constant, so its alpha (the shadow weight) stays out of it; its depth is drawn first, so
  that only the nearest of it shows, and once it is faint pushed away again, so that ambient
  occlusion does not darken corners that are hardly there.

### Mirroring is an image flip

Scenes are authored with the key light on **+x**. A light on the left is the
same picture mirrored, so the output pass reads `x` or `W−1−x`, and a change of
side crossfades the picture with its mirror image: **one render**, where the old
shaders drew the world twice. Everything subject-related (the subject's
position, the view turn, the jitter's x) is given to the scene in the
*authored* frame. Consequence: nothing in a scene may be handed (text, clocks,
logos) — already the rule.

### Exposure, tint and emissives

The output pass multiplies everything by `tint × exposure`. Emissive light
(lamps, windows, neon) should be dimmed less than lit surfaces in a dark room
(`e × mix(1, E, 0.35)`, as before), so every engine material multiplies its
emissive radiance by `uEmis = mix(1,E,0.35)/(E·tint)` — exact, no second
target.

### Alpha: the subject's shadow

`alpha = receiver × nearness`. `nearness` comes from depth (`nearness: [d0, d1]`
in metres: 1 up to `d0`, 0 past `d1`, log in between). `receiver` is per
material (`k.std({ receiver: 0.6 })`, default 0.95); the sky writes 0;
transparent layers (rain, glass, glows) keep the alpha below them.

## Writing a scene

A scene a user adds from a file (a 360° panorama or a `.glb` model) is not written this way: `src/scenes/custom.js` builds its definition from the file. See [`docs/custom-scenes.md`](custom-scenes.md).

```js
// src/scenes/example.js
import { THREE } from './engine.js';
import * as K from './kit.js';

export default {
  id: 'example',
  camera: { pos: [0, 1.2, 0], target: [0, 1.15, -3], fov: 50, near: 0.05, far: 2000 },
  nearness: [1.0, 12.0],
  build(k) {
    const s = K.sky(k, { sunDir: [0.6, 0.3, -0.7], cloud: { coverage: 0.4 } });
    K.skyEnvironment(k, s, 0);
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(6, 3), k.std({ color: 0xe6ded2, roughness: 0.9 }));
    k.scene.add(wall);
    return { s };
  },
  update(k, st, t, look) { /* pure in (t, look): look.night, look.key, look.motion, look.cx... */ }
};
```

Then set `module: true` on its catalogue entry in `src/video-scenes.js`.

### The kit object `k`

- `k.THREE`, `k.scene`, `k.camera`, `k.U` (shared uniforms), `k.rng(seed)`,
  `k.quality` (`shadow` map size, `mirror` scale, `particles` share,
  `samples` of the engine target's multisampling, `software` for a software
  rasteriser). Everything but a thumbnail gets the best: shadow 2048, mirror
  0.5, particles 1; samples 8 on a computer, 4 on a phone, 0 on a software
  rasteriser. Do not build a multisampled target of your own: the engine's is
  (office and café used to, and paid a reallocation whenever a context drew
  at a second size).
- `k.std(p)`, `k.phys(p)`, `k.lambert(p)`, `k.basic(p)`: Three materials with the
  engine patch. Extra keys: `receiver`, `additive`, `defines`, and `patch`
  (`{ key, uniforms, vertexHead, fragmentHead, vertex: {chunk: code},
  fragment: {chunk: code}, fragmentBefore: {chunk: code} }` — code inserted after
  / before `#include <chunk>`; `key` names the code: Three shares one program
  between materials with the same key).
- `k.shader(p)`: a hand-written material; `p.fragment` / `p.vertex` are the body
  of `main()` with `vWorld`, `vUv`, `vNormalW`, the engine uniforms and helpers
  (`footprint()`, `pulse()`, `vnoise()`, `fbm2()`, `subjectMask()`, `engFog()`),
  or whole `vertexShader`/`fragmentShader` prefixed with `k.GLSL_VERTEX` /
  `k.GLSL_FRAGMENT`. Writes `gl_FragColor` (rgb radiance; alpha = receiver when
  opaque).
- `k.glow(color, intensity)`: an emitting surface that lights nothing (neon,
  LED strip, a lamp's shade).
- `k.fog({ density, falloff, base, max, color, sun, sunDir })`: exponential
  height fog on every engine material.
- `k.environment(equirectTexture, intensity)`: image-based light (PMREM).
- `k.shadowsChanged()`: the shadow map is drawn once and only again after this.
- `k.track(obj)`: free it on dispose.

### Rules (they are what the tests and the encoder check)

- **Deterministic.** `k.rng(seed)` only; everything that moves is a function of
  `t`. A keyed receiver rebuilds your scene from its id and must get the same
  world.
- **Nothing finer than the picture's pixel.** Patterns go through `footprint()`
  / `pulse()`; a repeat finer than ~2 output pixels becomes its average
  (windows, bricks, ripples, rows). The resolve adds up jittered redraws, so
  static detail sharpens; anything that differs between redraws reads as
  motion and costs every receiver bandwidth.
- **Cut-outs need `alphaToCoverage`.** Multisampling smooths the edge of a
  triangle, not of an `alphaTest`. Foliage past the scene's nearness sets
  `alphaToCoverage: k.quality.samples > 0`; it spends the alpha channel, so
  such a material has no `receiver`.
- **Calm behind the head.** Middle ~40% of the width, from 15% of the height
  down: low contrast, no vertical edges, no motion, no bright sources;
  `subjectMask()` follows the actual subject. Interest goes to the sides and the
  upper corners. Must also work cropped to 9:16 (centre) and mirrored.
- **Slow motion.** Mean change between frames 1 s apart < 3/255 (pinned);
  target ≤ 2% of pixels visibly changing per second.
- **Night is a picture**: mean luma > 25, < 25% crushed, at exposure 0.25.
- **Cheap to compile**: few distinct programs (≤ 8); share materials; one shadow
  map, cached (`k.shadowsChanged()` only when a light really moves).

### Traps found building the first scenes

- `material.envMapIntensity` is ignored once `scene.environment` is set: scale
  `scene.environmentIntensity` instead.
- One huge ground or sea quad misdraws on SwiftShader: use a grid whose cells
  grow with distance.
- Thin bright lines alias through a half-size mirror: draw their reflections
  as geometry.
- Facade windows filter by the buffer's pixel (`facadePatch()` default), which
  the encoder pays far less for than the picture's.

## Status

| scene | engine | vs old (VP9, moving / frozen) |
|---|---|---|
| penthouse (Neon rain) | Three.js | 721 / 556 kb/s vs 1156 / 690 |
| island | Three.js | 509 / 382 vs 1171 / 751 |
| mountain | Three.js | 167 / 217 vs 706 / 593 |
| countryside | Three.js | 343 / 292 vs 381 / 330 |
| office | Three.js | 248 / 216 vs 299 / 159 (frozen above old: detail, by choice) |
| cybercafe | Three.js | 268 / 246 vs 696 / 569 (421 while the tram arrives) |

Those were measured at the old 512 buffer (`--long 512`). What a call on a GPU
now draws — the picture's own size, multisampled — and what it costs
(`--gpu --long 1280 --bits --person` / `--still`, res 1, Apple M5), against the
768 buffer a desktop call started at before:

| scene | 768 buffer, no engine MSAA | 1280x720, MSAA 8 |
|---|---|---|
| office | 339 / 290 | 420 / 337 |
| island | 774 / 588 | 1023 / 671 |
| cybercafe | 367 / 350 | 432 / 422 |
| mountain | 203 / 264 | 130 / 164 |
| countryside | 475 / 387 | 415 / 223 |
| penthouse | 902 / 644 | 885 / 496 |

The sharper picture costs more where something fine moves everywhere (the
island's water, +32% moving); where the multisampling calms edges that used to
flicker between redraws it costs less (mountain, countryside held still). The
catalogue's `kbps` (shown under the Settings preview) were the right-hand
column until the rework below. A redraw at 1280x720, fenced: 1.2–1.9 ms without samples, 1.5–2.6 with
4, 2.0–3.3 with 8 (M5).

### The 2026-12 rework: what it costs to send

The scenes were reworked for looks (post chain, baked clouds, trees drawn
bough by bough, a lagoon with a bottom) with no GPU at hand. Same method
(`--long 1280 --bits --person`, moving / `--still`) on SwiftShader, before and
after, with the multisampling it normally goes without forced on (4 samples):

| scene | before | after | ratio | estimate for an M5 (kb/s) |
|---|---|---|---|---|
| office | 738 / 644 | 821 / 699 | 1.11 / 1.09 | 470 / 370 |
| island | 1150 / 807 | 1195 / 827 | 1.04 / 1.02 | 1060 / 690 |
| cybercafe | 668 / 620 | 742 / 686 | 1.11 / 1.11 | 480 / 470 |
| mountain | 194 / 189 | 555 / 524 | 2.9 / 2.8 | 370 / 460 |
| countryside | 524 / 355 | 720 / 500 | 1.37 / 1.41 | 570 / 310 |
| penthouse | 1194 / 775 | 1120 / 705 | 0.94 / 0.91 | 830 / 450 |

The catalogue's `kbps` are the last column: the M5's own numbers above times the
ratio, **not measured on one**. Mountain was the cheapest scene because it was
the emptiest; about a third of what it costs now is the boughs of its near trees.

### Measured against the old shaders (`scripts/scene-bench.mjs --compare`)

Same machine (Apple M5, 2026-10-24), default bench options; baseline is the
ray-marched library at `7152b33`.

| scene | SwiftShader first frame, old → new | M5 first frame (warm cache), old → new | M5 redraw p95 720p from 512, old → new |
|---|---|---|---|
| office | 3.5 s → 1.7 s | 29 → 97 ms | 2.4 → 1.1 ms |
| island | 6.0 s → 1.1 s | 26 → 82 ms | 1.6 → 0.9 ms |
| cybercafe | 1.3 s → 1.1 s | 22 → 98 ms | 0.9 → 1.2 ms |
| mountain | 11.9 s → 1.4 s | 27 → 264 ms | 1.8 → 1.4 ms |
| countryside | 5.8 s → 1.7 s | 26 → 463 ms | 1.6 → 1.3 ms |
| penthouse | 3.0 s → 1.6 s | 41 → 84 ms | 1.3 → 1.0 ms |

- The GPU first frame is slower because a scene now builds its geometry in
  JavaScript (terrain, grass, books) before the first draw; the page is
  blocked 40–420 ms (countryside worst). With the driver's shader cache
  busted (`--cold`, a first pick on a new machine) the two are level: new
  0.53–1.07 s with the page blocked 0.21–0.66 s, old 0.48–1.01 s blocked
  0.37–0.90 s.
- SwiftShader redraws are mixed: island, countryside, penthouse faster;
  cybercafe 1.4–3× and mountain up to 1.9× slower (more geometry, area light).
  SwiftShader is the test and fallback GL, not what callers' devices run.
- No growth over 30 acquire/draw/release cycles in one context. Releasing a
  context leaves the shared Three renderer's targets until the context is lost,
  which every release path in `video-effects.js` does right after.

## Looking at a scene

```sh
node scripts/scene-preview.mjs penthouse --gpu --person          # 1280x720 + stand-in subject
node scripts/scene-preview.mjs penthouse --gpu --matrix --out scene-previews/new/matrix
node scripts/scene-compare.mjs scene-previews/baseline/matrix scene-previews/new/matrix
node scripts/scene-preview.mjs penthouse --gpu --bits --person   # encoder cost (VP9, fixed q)
node scripts/scene-preview.mjs penthouse --gpu --bits --still    # what a frozen room still costs
node scripts/scene-bench.mjs --gpu --label new-gpu               # init/redraw/leak numbers
```

`--gpu` uses the real GPU (`--use-angle=metal --enable-gpu`); without it the
browser is SwiftShader, which is what the tests run on.
