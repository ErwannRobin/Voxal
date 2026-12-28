// video-effects.js — background blur and virtual backgrounds for the camera.
//
// Loaded as a plain classic script by BOTH index.html and settings.html, the
// way net-usage.js is, so the two documents share one definition of the modes,
// the presets and the chip picker instead of hand-duplicating them. It must
// load *before* main.js, and *after* video-scenes.js — the presets are the
// animated scenes defined there.
//
// Everything lives inside one IIFE. In particular VIDEO_BACKGROUND_KEY is
// declared here and here only, and exposed as VideoEffects.STORAGE_KEY —
// classic scripts share one global lexical scope, so a second `const` of the
// same name in main.js would be a load-time SyntaxError.
//
// ---------------------------------------------------------------------------
// The pipeline, and why it is shaped this way
// ---------------------------------------------------------------------------
//
//   raw camera MediaStream
//     └─ <video> source (muted, playsinline, never in the DOM)
//          └─ requestVideoFrameCallback loop (rAF fallback)
//               ├─ [every Nth frame] ImageSegmenter.segmentForVideo()
//               │     → 256×144 confidence mask → uploaded as an R8 texture
//               └─ WebGL2 composite → canvas → captureStream() → the track we send
//
// Four things keep this cheap enough to run during a call:
//
//   * segmentation runs at 256×144 (the landscape selfie model's own input
//     size) and at 10–15 Hz, while compositing runs at the camera's frame rate.
//     Inference is the only expensive step and it runs a third of the time;
//   * the mask is smoothed temporally (mix with the previous mask), which both
//     kills edge flicker and is what makes the skipped frames invisible;
//   * the blur is a box downsample to a fixed 160-long buffer plus a few
//     widening H+V iterations of a separable 9-tap Gaussian — a handful of
//     draws on a tiny buffer, versus many times the work and a worse-looking
//     result at full resolution. It runs in linear light, which is what keeps
//     it from going grey. Its radius is one preference, `blur-strength`;
//   * the mask is feathered (blurred, then smoothstepped) before compositing.
//     Without this the segmentation's blockiness is plainly visible.
//
// The segmenter is given its OWN canvas, so MediaPipe's GL state changes can
// never disturb ours, and the mask crosses over as a Uint8Array. At 256×144
// that readback is 37 KB — far too small to matter, and far more robust across
// the five webviews Voxal ships on than sharing a context would be.

var VideoEffects = (function () {
  'use strict';

  // --- constants ------------------------------------------------------------

  var STORAGE_KEY = 'video-background';

  // Must equal the exact @mediapipe/tasks-vision version in package.json (a
  // test pins it). The loader .js and the .wasm are a matched pair, and the
  // filenames never change: without this in the URL and the cache name, a
  // browser that cached 1.1.0's binary pairs it with 1.1.1's loader and dies on
  // `wasmExports["eg"].value`.
  var SEG_RUNTIME_VERSION = '1.2.0';
  // The .mjs is not the package's own: scripts/seg-patch.mjs takes MediaPipe's
  // usage logger out of it. /assets/seg/ is served immutable for a year, so a
  // changed patch needs a new URL or browsers keep the copy they have. Bump it
  // with every change to PATCHES there. The .wasm is untouched and keeps its URL.
  var BUNDLE_PATCH = 'nolog1';
  var CACHE_PREFIX = 'voxal-seg-';
  var CACHE_NAME  = CACHE_PREFIX + SEG_RUNTIME_VERSION;
  var MODEL_FILE  = 'selfie_segmenter_landscape.tflite';
  var WASM_LOADER = 'vision_wasm_internal.js';
  var WASM_BINARY = 'vision_wasm_internal.wasm';
  var BUNDLE_FILE = 'vision_bundle.mjs';
  var ASSET_DIR   = 'assets/seg/';

  // The mask's working resolution: the long side, with the short side derived
  // from the camera's actual aspect (see segSizeFor).
  //
  // This is not cosmetic. ImageSegmenter returns its mask at the dimensions of
  // the frame you hand it, NOT at the model's own input size — so feeding it
  // the raw video meant a 640x480 mask read back per inference (300 KB, not the
  // 37 KB a 256x144 mask would be) and then resampled into a hardcoded 16:9
  // buffer, crushing 480 rows into 144 and clipping the subject. Downscaling
  // the frame ourselves first fixes the readback cost and the geometry at once.
  var SEG_LONG = 256;

  // How far to expand the mask before feathering it, in mask pixels. The model
  // errs slightly inside the subject, the feather blur erodes a little more,
  // and a mask that lags the frame by a segmentation interval erodes it again
  // at exactly the moment you move. Three small erosions compound into a
  // visibly clipped face, so the pipeline deliberately errs outward instead.
  //
  // It also has to cover half of the composite's soft band, which now reaches
  // further inward than it used to — see MASK_EDGE_LO / MASK_EDGE_HI.
  //
  // Measured against a known alpha (docs/matting-evaluation.md, make
  // matting-bench), 3 erred far too far outward: the ground truth itself, fed
  // through this pipeline at 3, left ~47% of the old room in the edge band —
  // worse than MediaPipe's own mask did, so the halo round the hair was this
  // dilate, not the model. 1.5 halved that halo and cut the composite's error
  // by ~40%, for an edge band ~5/255 tighter inside; 0 removed the halo but
  // ate the edge (inner error x5).
  var MASK_DILATE = 1.5;

  // Feather radius, in mask pixels, and the window the composite maps that
  // feather through.
  //
  // These two together are the whole "how hard is the cutout" control, and they
  // are easy to get wrong separately. The feather sets how wide the gradient
  // is; the smoothstep window decides how much of that gradient survives as a
  // visible transition. A narrow window on a wide gradient is still a hard
  // edge — it just throws the gradient away.
  //
  // The window is deliberately wide (it keeps ~70% of the ramp) and biased low,
  // so the soft band runs from about 3 mask pixels outside the dilated
  // silhouette to about 2 inside it. With MASK_DILATE in front of it, that band
  // sits wholly outside the real subject: a soft outline, not a bite out of an
  // ear.
  var MASK_FEATHER  = 1.4;
  var MASK_EDGE_LO  = 0.12;
  var MASK_EDGE_HI  = 0.78;

  // Those three are the MIDDLE of a slider, not a fixed truth.
  //
  // "How hard should the cutout be" is a matter of taste and of what is behind
  // you: a plain wall forgives a crisp edge, a cluttered room does not, and
  // curly hair against a bright window is a different problem again from a
  // shaved head against a door. So the tuned values above are what
  // `edge-sharpness` 0.5 produces, and the preference moves the whole profile
  // — feather, smoothstep window and dilate together, because moving one
  // without the others is exactly the mistake the MASK_FEATHER comment warns
  // about.
  //
  // Every one of the three is a shader uniform of a pass that already runs, so
  // this costs nothing to change mid-call and swaps no track.
  var SHARPNESS_KEY     = 'edge-sharpness';
  var SHARPNESS_DEFAULT = 0.5;

  // How far the ends reach, as a ratio against the midpoint. The feather moves
  // further than the window does: a wide window on a narrow feather is a hard
  // edge with a wasted uniform, so the window follows the gradient it is
  // mapping rather than leading it.
  var SHARP_FEATHER_RANGE = 2.0;
  var SHARP_WINDOW_RANGE  = 1.6;

  // The window keeps its centre and its low bias while it widens and narrows —
  // see the FRAG_COMPOSITE comment for why 0.45 rather than 0.5 — and the
  // dilate keeps the same relationship to the feather it has at the midpoint:
  // it must cover half the soft band plus the model's own inward bias.
  var MASK_EDGE_MID    = (MASK_EDGE_LO + MASK_EDGE_HI) / 2;
  var MASK_DILATE_BASE = MASK_DILATE - MASK_FEATHER;

  // HOW STRONG THE BLUR LOOKS IS ONE NUMBER: the Gaussian's sigma, as a
  // fraction of the frame's long side. Everything else is derived from it.
  //
  // Expressing it as a fraction of the frame rather than in pixels or in texels
  // is what makes it mean the same thing on every camera. At the 0.08 default a
  // 1280-wide frame gets sigma ~100 px — the room behind you is colour and
  // shape and nothing more.
  //
  // It is a preference (Settings → Advanced) rather than a constant because
  // "blurred enough" turned out to vary far more between people than any single
  // number could serve. The range is geometric, not linear: each step of the
  // slider is a constant *ratio*, which is how the eye reads blur.
  var STRENGTH_KEY      = 'blur-strength';
  var STRENGTH_DEFAULT  = 0.08;
  var STRENGTH_MIN      = 0.02;
  var STRENGTH_MAX      = 0.20;

  // The blur runs in a FIXED-size buffer rather than at a fraction of the
  // capture resolution, so a 1080p camera and a 720p one get the same-looking
  // blur and cost the same to blur. It is small on purpose: the strength is
  // relative to the frame, so shrinking this buys radius rather than spending
  // it, and the box downsample that fills it low-passes the frame first.
  var BLUR_LONG  = 160;
  var BLUR_SIGMA = 1.75;   // sigma of one 9-tap pass, in taps

  // Iterations of the separable pass, each with DOUBLE the previous stride.
  //
  // Successive Gaussians add variances, so N doubling iterations reach
  // sqrt((4^N - 1) / 3) times the radius of the first one — three of them are
  // worth 4.6x, which is how a 9-tap kernel gets a wide-lens radius at all.
  //
  // Doubling rather than repeating one stride is the part that matters. A
  // stride wider than the detail it is sampling skips over that detail instead
  // of averaging it, and what survives is structured, moving aliasing — you
  // read it as "the blur isn't really blurring". So the first iteration steps
  // less than a texel, and each later one may stride further precisely because
  // the one before it has already smoothed what it is about to sample.
  //
  // Which is why the pass COUNT is derived rather than fixed: the slider's top
  // end needs a sigma three times its bottom end's, and holding the pass count
  // still while the strength climbs is exactly how the first stride grows past
  // a texel and the blur starts skipping instead of blurring.
  var BLUR_PASSES_MAX = 6;

  // Temporal blend weight, per inference: how far the mask moves toward the
  // newest one. It used to be asymmetric (0.85 to grow, 0.20 to shrink) so a
  // dropped pixel had to prove itself for several inferences; measured against
  // a known alpha, that slow shrink is a trail of the old room behind every
  // movement, and a symmetric 0.6 scored better on BOTH the composite's error
  // and its frame-to-frame error (flicker and trailing together) for MediaPipe
  // and Longpipe (docs/matting-evaluation.md). A recurrent matting model (RVM)
  // is already temporally consistent: blending it again only adds the trail,
  // so it is not blended at all (maskBlendFor()).
  var MASK_BLEND = 0.6;
  // P3M-Net is an image matting model (no state between frames), so its matte
  // is blended like the segmenters' (docs/p3m-evaluation.md).
  function maskBlendFor(engine) { return engine === 'rvm' ? 1 : MASK_BLEND; }

  // Engines whose output is an alpha matte rather than a confidence: no
  // MediaPipe cut, and they fall back to MediaPipe if they die mid-call.
  // BackgroundMattingV2 (bgm) is an image model too: blended like P3M-Net's.
  function isMatteEngine(engine) {
    if (engine === 'lab') return labSpec().matte !== false;
    return engine === 'longpipe' || engine === 'rvm' || engine === 'p3m' || engine === 'bgm' || engine === 'vision';
  }
  // The matting lab's current candidate (lab-engine.js): whether its output is
  // a matte or a segmentation, and its own edge dilate.
  function labSpec() {
    return typeof LabEngine !== 'undefined' ? LabEngine.config().spec : {};
  }

  // The confidence cut. The model's mask is not 0/1: where it is unsure (a
  // lamp over the head, the rim of a shoulder, a wisp of hair) it says 20-70%,
  // and the composite's smoothstep window (MASK_EDGE_LO..HI, 12-78%) keeps a
  // visible share of anything above 12% — so the room shows through those
  // places. Measured on a phone selfie with the diagnostic: a lamp above the
  // head at a median 48%, a shoulder rim at 62%, both inside that window.
  //
  // So the raw mask is cut BEFORE anything else touches it: at or below
  // MASK_CUT the pixel is background, outright; above it ramps to 1 over
  // MASK_CUT_RAMP. MASK_CUT is the top of the old window, which is exactly the
  // red band the diagnostic paints on the raw mask — "everything in red is
  // masked". The price is paid by genuinely uncertain edges (fine hair): they
  // are 40-70% and go with it. `?maskcut=0` turns it off, `?maskcut=0.6`
  // moves it (and so does window.__voxalMaskCut), for comparing on a device.
  var MASK_CUT      = 0.78;
  var MASK_CUT_RAMP = 0.06;

  // Segmentation rates, in Hz, stepped down under load in the order listed.
  //
  // This ladder IS the accuracy knob, and it is the honest one. The mask's
  // working size is not: ImageSegmenter resizes whatever you hand it to the
  // model's own 256-wide input, so a bigger seg canvas buys a bigger readback
  // and not one extra pixel of detail. What re-detecting more often actually
  // buys is a mask that lags a moving head by less — the lag is one
  // segmentation interval, so 24 Hz sees ~40 ms of it where 10 Hz sees 100 —
  // and less of the temporal blend's smoothing, since the blend is per
  // inference.
  //
  // Each entry is a full ladder: the first rate is what the device starts at,
  // and measure() walks down the rest as it fails to keep up. The bottom rung
  // is 6 Hz in every mode, because below that the effect is worse than not
  // having it and giveUp() is the right answer instead.
  var QUALITY_KEY     = 'detection-quality';
  var QUALITY_DEFAULT = 'high';
  var SEG_HZ = {
    battery:  { desktop: [10, 6],         mobile: [6] },
    balanced: { desktop: [15, 10, 6],     mobile: [10, 6] },
    high:     { desktop: [24, 15, 10, 6], mobile: [15, 10, 6] }
  };
  var QUALITIES = [
    { id: 'battery',  label: 'Battery',  hint: 'Fewest inferences' },
    { id: 'balanced', label: 'Balanced', hint: 'Fewer inferences' },
    { id: 'high',     label: 'High',     hint: 'The default: tracks fast movement' }
  ];

  // --- low light ------------------------------------------------------------
  //
  // The selfie model is trained on ordinary indoor light and degrades in the
  // dark exactly where it hurts: confidence collapses toward the middle of the
  // range, the mask's edge goes soft and noisy, and the temporal blend turns
  // that noise into a crawling outline. Brightening the frame first is worth
  // more than any amount of downstream filtering, because it hands the model
  // back the contrast it was trained on.
  //
  // Two things this deliberately does NOT do. It never touches the published
  // picture — only the copy the segmenter sees, which is already a private
  // 256-wide downscale — so nobody in the call sees you get brighter. And it
  // never darkens: a well-lit scene gets gain 1.0, which sets no filter at all
  // and therefore costs nothing.
  var LIGHT_ADAPT_KEY = 'light-adapt';
  // Full HD capture (desktop only), absent = Full HD ('off' = 720p). Read by main.js's capture
  // constraints and bitrate cap; here because both documents render the toggle.
  var FULLHD_KEY = 'video-resolution';
  // Phones only: turn an animated scene's camera with the phone. Absent is ON
  // (like light-adapt) — the effect is the point, and nothing about it leaves
  // the device unless the person also lets others draw their scene.
  var BACKGROUND_TILT_KEY = 'background-tilt';
  var LIGHT_TARGET    = 0.42;   // mean luma, 0-1, that the segmenter's input aims for
  var LIGHT_GAIN_MAX  = 2.6;
  var LIGHT_SAMPLE_MS = 400;    // how often the scene is measured
  var LIGHT_SMOOTH    = 0.25;   // EMA weight per sample — stops the gain pumping
  var LIGHT_GRID_W    = 12;     // the luma probe is 12x8 = 96 pixels
  var LIGHT_GRID_H    = 8;

  // --- a fixed camera: the empty-room reference -----------------------------
  //
  // On by default, but idle until the user captures the room from the
  // background menu (Settings → Video → Fixed camera switches it off). When
  // the camera does not move, a picture of the room without you in it says,
  // pixel by pixel and at far more than the model's 256-wide resolution, what
  // is NOT you: anything that still
  // looks like the empty room. That is a second opinion, and it is strongest
  // exactly where the model is weakest — the edge, the hair, the shoulder.
  //
  // It is never trusted on its own. The model still decides the two easy
  // regions: far from you (so a shadow or a moving curtain across the room is
  // never cut in), and deep inside you (so a white shirt in front of a white
  // wall is never cut out). The reference only decides the band in between,
  // which is where the model's staircase and the dilate's halo of sharp
  // background live. See FRAG_COMPOSITE.
  //
  // The picture is kept in memory and nowhere else — never stored, never sent
  // — and forgotten when the page goes away or the setting is switched off.
  var REFERENCE_KEY      = 'bg-reference';
  var REF_LONG           = 640;   // the comparison buffer's long side
  var REF_CAPTURE_FRAMES = 12;    // averaged into the reference, to beat sensor noise
  var REF_CAPTURE_MS     = 6000;  // give up on a capture that cannot finish
  var REF_PRESENT_MAX    = 0.02;  // share of the frame the model may call "person" during a capture
  var REF_STATS_LONG     = 64;    // the CPU probe that watches for a moved camera
  var REF_STATS_MS       = 500;
  var REF_STALE_BELOW    = 0.55;  // share of the visible room that must still match…
  var REF_FRESH_ABOVE    = 0.70;  // …and the higher bar to trust it again (hysteresis)
  var REF_MIN_ROOM       = 0.10;  // too little room visible to judge = keep the last verdict
  var REF_GAIN_MIN       = 0.5;   // exposure / white-balance drift the reference absorbs
  var REF_GAIN_MAX       = 2.0;
  var REF_GAIN_SMOOTH    = 0.3;
  // The difference score, 0 = identical to the room, mapped through
  // smoothstep(LO, HI) to "how much this is not the room". Reasoned, not
  // measured on a real room — see docs/video-effects.md.
  var REF_SCORE_LO       = 0.08;
  var REF_SCORE_HI       = 0.22;
  var REF_MATCH_MAX      = 0.15;  // the CPU probe's "still the same room" score
  // Where the model is sure enough that the reference is not asked: the
  // blended mask ERODED by REF_CORE_ERODE mask texels, through
  // smoothstep(CORE_LO, CORE_HI). Eroded rather than merely thresholded,
  // because the model is confidently wrong as often as it is unsure — a mask
  // of 1.0 right up to its staircase edge would leave the reference nothing
  // to decide. Four texels is ~20 px on a 1280-wide camera: the region where
  // hair and shoulders go wrong, and no deeper.
  var REF_CORE_ERODE     = 7;
  // Edge colour decontamination (FRAG_COMPOSITE): how far the person's colour
  // is pulled into the matte's band, 0-1, and how far apart, in matte texels,
  // the four taps either side of the band are.
  var DECON_STRENGTH     = 0.85;
  var DECON_STEP         = 2.0;
  var REF_CORE_LO        = 0.70;
  var REF_CORE_HI        = 0.98;
  // The band the reference may decide is widened by this much, in mask
  // texels, while it is in use — hair the model missed can only be given back
  // if it is inside the band.
  var REF_DILATE_EXTRA   = 2;
  var REF_TEMPORAL       = 0.6;   // per-frame blend of the difference, toward the new frame
  var REF_FADE           = 0.15;  // per-frame ease of the reference's weight in and out
  // A matched pixel is room, not "a bit less person": the difference is pushed
  // through this second smoothstep before it multiplies the matte, so a band
  // pixel that matches the room goes to 0 instead of keeping a faint sharp halo.
  var REF_HARDEN_LO      = 0.20;
  var REF_HARDEN_HI      = 0.65;
  // The room learned by itself (see FRAG_REF_LEARN): per-pixel confidence in
  // the learned picture climbs by LEARN_UP per frame while the pixel is room and
  // still, falls by LEARN_DOWN per frame while it changes, and collapses while
  // the model calls it person. ~2 s of stillness (at 30 fps) is enough to be
  // trusted; the reference ignores pixels below LEARN_TRUST_LO and fully uses
  // them above LEARN_TRUST_HI.
  var LEARN_UP           = 1 / 60;
  var LEARN_DOWN         = 1 / 12;
  var LEARN_RATE         = 1 / 16;  // how fast a trusted pixel follows slow drift (light, shadows)
  var LEARN_STABLE_LO    = 0.10;    // difference score under which a pixel counts as still…
  var LEARN_STABLE_HI    = 0.20;    // …and over which it counts as changed
  var LEARN_TRUST_LO     = 0.35;
  var LEARN_TRUST_HI     = 0.70;
  // A held camera (phones): how the learned picture follows it. The shift
  // between the camera and the picture is estimated on the CPU from two small
  // lumas (coarse then fine, person excluded), at most every MOTION_MS; past
  // MOTION_REANCHOR (a fraction of the frame) the picture is re-sampled onto
  // the current view and the shift starts again from 0.
  var MOTION_FINE        = 128;
  var MOTION_MS          = 66;
  var MOTION_SEARCH      = 5;      // coarse pixels each way of the last estimate (~8% of the frame)
  var MOTION_REANCHOR    = 0.06;
  var MOTION_MIN_VALID   = 0.25;   // share of the frame that must be comparable
  // The silhouette prior (phones, `silhouette`): somebody holding a phone sits
  // in roughly the same place in the picture, whatever the room does behind
  // them. A slow average of the model's mask says WHERE they usually are
  // (SIL_UP / SIL_DOWN per inference: slow to believe, quicker to forget), and
  // the colours found there, against the colours found where they never are,
  // say WHAT they look like — a colour model the matte's edge is then snapped
  // to, with no picture of the room and no alignment, so a moving camera does
  // not break it. A pixel counts as "you" for the model's colours only well
  // inside the habitual silhouette (SIL_FG), as "room" only well outside it
  // (SIL_BG); SIL_MIN_* pixels of each are needed before it speaks at all.
  // Proportions of the torso under a found head, in head widths (half widths
  // of the neck and the shoulders) and the head's height / width.
  var BODY_NECK = 0.40, BODY_SHOULDER = 1.35, BODY_HEAD_ASPECT = 1.3;
  var SIL_LONG           = 128;   // fine enough that a pattern is not averaged into grey
  var SIL_UP             = 0.04;
  var SIL_DOWN           = 0.10;
  var SIL_MS             = 250;
  var SIL_FG             = 0.80;
  var SIL_BG             = 0.05;
  var SIL_MIN_FG         = 60;
  var SIL_MIN_BG         = 100;
  var SIL_MEMORY         = 0.5;    // share of the colour histograms kept from the last update
  var SIL_EPS            = 0.003;  // histogram mass counted as "never seen" either way
  var SIL_KNOWN          = 0.01;   // histogram mass at which a colour counts as known to a side
  var SIL_STRENGTH       = 0.8;    // how far the colour model may take the matte away
  var LEARN_MIN_FRAMES   = 45;      // masks seen before the learned picture is consulted at all

  var IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');

  // The presets are the animated scenes in video-scenes.js: generated in a
  // shader, relit to match you, and drawn into a small buffer of their own.
  // See the "scenes" section of the processor below.
  var PRESETS = VideoScenes.SCENES;

  // The scene buffer's long side. Small on purpose: it is cheap, and a real
  // camera focused on a face shows the room behind it soft anyway. A scene may
  // ask for less (`res` in the catalogue, a fraction of this): the ray-marched
  // landscapes are the most expensive thing the page draws, and sixty per cent
  // of the pixels of a backdrop nobody is looking at closely is plenty.
  var SCENE_LONG = IS_MOBILE ? 384 : 512;
  // …and the scene is drawn at the picture's OWN size to begin with, phone or
  // computer. Whatever moves in a scene (a palm, the water's edge, the rain) is
  // not added up over redraws (see resolveScene()), so it shows exactly as
  // sharp as one redraw is; the engine's scenes are multisampled and cheap
  // enough (about a millisecond a redraw on an M-series GPU) that nothing is
  // gained by drawing them smaller where the device can afford it. Where it
  // cannot, the governor walks the buffer down these rungs (multiples of
  // SCENE_LONG), after segmentation and before the scene's redraw rate.
  //
  // A software rasteriser (SwiftShader in a VM, a blocklisted driver — and the
  // tests) draws on the CPU the call also needs: there the scene starts where
  // it always did, below the picture's size and at the catalogue's `res`
  // (SCENE_SCALE_SOFT, and about 0.6 of a Full HD picture's long side).
  var SCENE_SCALE = IS_MOBILE ? [2, 1.25, 1] : [2.25, 1.5, 1];
  var SCENE_SCALE_SOFT = IS_MOBILE ? [1.25, 1] : [1.5, 1];
  var SCENE_SCALE_MAX = 2.25;   // 1152 long: the first rung below a 1080p picture
  // The ladder for a picture whose long side is `long`: its own size, then the
  // rungs below it.
  function sceneScaleLadder(long, rungs, software) {
    if (software) {
      if (rungs) return rungs.slice();
      if (IS_MOBILE) return SCENE_SCALE_SOFT.slice();
      var soft = Math.min(SCENE_SCALE_MAX, Math.max(SCENE_SCALE_SOFT[0], 0.6 * long / SCENE_LONG));
      return soft > SCENE_SCALE_SOFT[0] + 0.01 ? [soft].concat(SCENE_SCALE_SOFT) : SCENE_SCALE_SOFT.slice();
    }
    var top = Math.max(1, long / SCENE_LONG);
    var out = [top];
    (rungs || SCENE_SCALE).forEach(function (r) { if (r < top - 0.01) out.push(r); });
    return out;
  }
  // A keyed peer's scene, drawn here (KeyInProcessor), starts at the top too:
  // it is somebody's whole background on this screen. Only the receiver's own
  // frame budget walks it down (noteDraw()). On a software rasteriser, from
  // these rungs alone.
  var KEYIN_SCENE_SCALE = [SCENE_SCALE_MAX, SCENE_SCALE_SOFT[0], 1];
  // Whether a pipeline's context is a software rasteriser, for the ladders
  // above and sceneBufferSize(). The tests run on one: __voxalSceneHardware
  // lets them take the hardware path anyway.
  function softwareScenes(gl) {
    if (typeof window !== 'undefined' && window.__voxalSceneHardware) return false;
    try { return VideoScenes.isSoftwareGL(gl); } catch (e) { return false; }
  }
  // How often the scene itself is redrawn. Its motion is slow by design, and a
  // background that changes on every frame is one the encoder pays for on every
  // frame — so it runs well under the camera's rate, and halves under load
  // before anything else is given up. This is the default; a scene that costs
  // more to draw says so (`hz` in the catalogue) and is drawn less often.
  var SCENE_HZ = [20, 10];
  // The subject's light is re-measured this often (a 32-wide probe).
  var LOOK_SAMPLE_MS = 250;
  var LOOK_PROBE_W = 32;
  // The soft mask the shadow and the light wrap read: the finished mask,
  // brought down to this width and blurred wide.
  var SOFT_LONG = 64;
  // How far your shadow falls from you, as a fraction of the frame, at a light
  // fully to one side.
  var SHADOW_REACH = 0.075;
  // The faint darkening of a near surface right behind you, whatever the light:
  // the contact shadow that keeps a person from looking pasted on.
  var SHADOW_AO = 0.12;

  // --- the keyed stream: "let others draw my scene" -------------------------
  //
  // With an animated scene picked and the setting on, a peer that can draw the
  // scene itself is sent a picture of the person over a flat key colour
  // instead of the finished composite, and cuts the person out again at its
  // end. A flat field costs the encoder next to nothing, so the same quality
  // takes fewer bits; the scene is generated from a few numbers, so nothing of
  // it has to cross the network at all.
  //
  // On unless switched off — absent is ON, the polarity of light-adapt and
  // bg-reference ('on', written by the build that made this an opt-in, still
  // reads as on). It only does anything for a person who picked an animated
  // scene, and only with a mesh peer that advertised the capability and
  // acked, so on by default costs nobody who has not asked for a scene.
  var SUBJECT_ONLY_KEY = 'send-subject-only';
  // What a peer advertises when it can receive a keyed stream.
  var KEYED_CAP = 'keyed-video-1';

  // The frame format, which sender and receiver must agree on exactly.
  //
  // The key colour is pure green in ENCODED sRGB, the space the composite
  // already mixes in, so `mix(K, camera, m)` here and `c + (bg - K)(1 - a)` at
  // the receiver are the composite's own `mix(bg, camera, m)` taken apart and
  // put back together.
  var KEY_COLOR = [0, 255, 0];
  // Two square zones at the top corners of the picture say "this frame is
  // keyed": top-left all key, top-right a key ring around a BLACK patch. Black
  // rather than a grey because it is luma contrast, which 4:2:0 keeps at full
  // resolution and which survives a starved encoder long after a chroma
  // difference has been averaged away. The side is a fraction of the SHORT
  // side, so a portrait frame is not notched across a sixth of its width.
  var KEY_MARKER = { zone: 0.10, patch: 0.6 };
  // The faint tail of the matte. Below this the composite shows almost pure
  // background anyway, and a keyed frame that carried it would carry a faint
  // ghost of the real room — so it is cut to exact key instead, and the room
  // never leaves the device.
  var KEY_ALPHA_FLOOR = 0.06;
  // The keyed frame's matte is sharper than the composite's: a pixel that is
  // half person, half key is, after 4:2:0 chroma and the encoder, a green
  // pixel the receiver cannot always tell from skin. A narrow, slightly
  // inward ramp leaves fewer such pixels to leak. Only the keyed output uses
  // it — the local composite and the soft mask keep the user's edge setting.
  var KEY_MATTE_EDGE = [0.38, 0.68];
  // Where the detectors look inside a zone: pixel indices of a 20x20 grid laid
  // over it, so the GPU taps and the CPU probe read exactly the same places.
  // The ring taps sit in the middle of the ring (the patch spans 0.2-0.8 of
  // the zone), the patch taps around its centre.
  var KEY_TAP_GRID = 20;
  var KEY_TAPS = {
    tl: [[5, 5], [15, 5], [5, 15], [15, 15], [10, 10]],
    ring: [[2, 2], [17, 2], [2, 17], [17, 17]],
    patch: [[9, 9], [10, 9], [9, 10], [10, 10]]
  };

  // The tilt strip. A sender on a phone turns its scene's camera with the
  // phone (see setTilt()), and a receiver drawing that scene must turn the same
  // way on the same frame — a message could not promise that, and every one
  // between two non-hosts would ride the host. So the turn travels IN the
  // frame: a row of 32 black-or-white cells along the top edge, between the
  // two marker zones, half a zone tall. Luma only, for the reason the patch is
  // black: it survives 4:2:0 and a starved encoder. The strip is cut like a
  // zone (the subject is key there), and a receiver reserves it only when the
  // sender's offer says `tilt` — see KEYED_TILT_CAP in main.js.
  //
  // Cell 0 is white and cell 1 black (where the key colour would be neither);
  // then yaw 9 bits, pitch 9, roll 6 — each the angle's share of its range —
  // and a 6-bit check (see tiltSum()) that rejects a frame the codec mangled.
  var BG_PARALLAX_ZOOM = 0.14; // a custom image is zoomed this much while it moves
  var KEY_TILT = {
    cells: 32,
    rows: 0.5,                         // the strip's height, in zones
    yaw: 32 * Math.PI / 180,           // ±, radians
    pitch: 16 * Math.PI / 180,
    roll: 8 * Math.PI / 180,
    bits: [9, 9, 6]
  };

  function tiltQuant(v, range, bits) {
    var top = (1 << bits) - 1;
    var q = Math.round((Math.min(1, Math.max(-1, v / range)) * 0.5 + 0.5) * top);
    return isFinite(q) ? q : top >> 1;
  }
  function tiltUnquant(q, range, bits) {
    return ((q / ((1 << bits) - 1)) * 2 - 1) * range;
  }
  // The 24 data bits as four 6-bit groups, XORed (and offset, so an all-zero
  // payload is not its own sum): any single flipped cell changes it.
  function tiltSum(data) {
    return ((data & 63) ^ ((data >>> 6) & 63) ^ ((data >>> 12) & 63) ^ ((data >>> 18) & 63) ^ 21) & 63;
  }

  // { yaw, pitch, roll } in radians -> the strip's 32 cells as one uint32
  // (cell i is bit i). Angles beyond the ranges are clamped, non-numbers read
  // as zero.
  function encodeTilt(v) {
    var B = KEY_TILT.bits;
    var y = tiltQuant(Number(v && v.yaw) || 0, KEY_TILT.yaw, B[0]);
    var p = tiltQuant(Number(v && v.pitch) || 0, KEY_TILT.pitch, B[1]);
    var r = tiltQuant(Number(v && v.roll) || 0, KEY_TILT.roll, B[2]);
    var bits = 1;                          // cell 0 white, cell 1 black
    bits |= y << 2;
    bits |= p << (2 + B[0]);
    bits |= r << (2 + B[0] + B[1]);
    bits |= tiltSum((bits >>> 2) & 0xFFFFFF) << (2 + B[0] + B[1] + B[2]);
    return bits >>> 0;
  }

  // The 32 cells' bits -> { yaw, pitch, roll }, or null when the sync cells or
  // the sum disagree.
  function decodeTilt(bits) {
    var B = KEY_TILT.bits;
    bits = bits >>> 0;
    if ((bits & 3) !== 1) return null;
    var y = (bits >>> 2) & ((1 << B[0]) - 1);
    var p = (bits >>> (2 + B[0])) & ((1 << B[1]) - 1);
    var r = (bits >>> (2 + B[0] + B[1])) & ((1 << B[2]) - 1);
    var c = (bits >>> (2 + B[0] + B[1] + B[2])) & 63;
    if (c !== tiltSum((bits >>> 2) & 0xFFFFFF)) return null;
    return {
      yaw: tiltUnquant(y, KEY_TILT.yaw, B[0]),
      pitch: tiltUnquant(p, KEY_TILT.pitch, B[1]),
      roll: tiltUnquant(r, KEY_TILT.roll, B[2])
    };
  }

  // The phone's turn since the room was set up, from main.js's sensor: the
  // scene's camera of every LOCAL pipeline turns with it (a receiver's scene
  // turns by what the strip says instead). null = a still camera.
  var _tilt = null;
  function setTilt(v) {
    if (!v) { _tilt = null; return; }
    var y = Number(v.yaw), p = Number(v.pitch), r = Number(v.roll);
    _tilt = (isFinite(y) && isFinite(p) && isFinite(r)) ? { yaw: y, pitch: p, roll: r } : null;
  }
  function getTilt() { return _tilt; }

  // The sender's own guards. Each one withholds keying — the keyed canvas
  // then carries the plain composite with no markers, so a peer on the keyed
  // track simply passes it through and nobody needs a track swap.
  var KEY_COPY_SAMPLES = 30;   // copies timed before the copy is judged…
  var KEY_COPY_BUDGET_MS = 4;  // …and the median it may take
  var KEY_GREEN_E = 0.12;      // how much greener than red and blue counts as "green"…
  var KEY_GREEN_ON = 0.04;     // …the share of the subject that withholds keying…
  var KEY_GREEN_OFF = 0.02;    // …and the share it must stay under…
  var KEY_GREEN_HOLD_MS = 5000; // …for this long before keying resumes
  var KEY_CORNER_ON = 0.15;    // the share of a marker zone the subject may cover
  var KEY_CORNER_OFF = 0.05;
  var KEY_CORNER_HOLD_MS = 2000;
  var KEY_STATE_MS = 2000;     // the look is re-announced at most this often
  var KEY_EDGE_SMOOTH_S = 1.4; // edgeE is eased like the look (LOOK_SMOOTH_S)

  // The receiving end. See KeyInProcessor.
  var KEYIN_MAX_LONG = 1280;   // the output is never bigger than 1280x720…
  var KEYIN_MAX_SHORT = 720;
  var KEYIN_ASPECT_TOL = 0.02; // …and only resized for a new shape, never a new size
  var KEYIN_PROBE_MS = 250;    // the CPU marker probe's period
  var KEYIN_RECENT_MS = 500;   // how long a keyed frame keeps the relaxed detector on
  var KEYIN_FRAME_WAIT_MS = 10000;
  var KEYIN_WARM_FRAMES = 30;  // composited frames before the handle is handed out…
  var KEYIN_WARM_MS = 6;       // …and the median draw they must stay under
  var KEYIN_WARM_WAIT_MS = 15000;
  var KEYIN_BUDGET_MS = 8;     // the rolling median, once running…
  var KEYIN_BUDGET_WINDOW_MS = 5000; // …over this window
  // The edge band: a pixel within this reach (a fraction of the frame's width,
  // ~10 px at 1280, never under 3 px — the codec's 4:2:0 chroma alone smears
  // the edge by 2) of anything the key calls mostly background is an edge
  // pixel, and gets the edgeE correction; everything further in is the
  // person, at full opacity. Wider buys the band nothing and costs the
  // inside: at 15 px the band scored the same and the interior's p99 went
  // from 2.5 to 5.7 levels, the correction reaching pixels that needed none.
  var KEYIN_BAND_REACH = 0.008;
  var KEYIN_BAND_MIN_PX = 3;
  var KEYIN_BAND_A0 = 0.5;
  // Above this the alpha is 1. Below KEY_ALPHA_FLOOR it is 0, exactly as the
  // sender floored it; in between it is taken as it is. Measured on colour
  // against the sender's composite (unit-video-keyin.spec.js), this beat a
  // ramp re-stretched over 0.06-0.94: band p95 13 vs 17 levels with no codec,
  // 27 vs 30 through VP8 at 450 kb/s — the stretch is exact at no point of
  // the band, where the sender's floor is exact at all of them.
  var KEYIN_SATURATE = 0.97;
  // How hard the leftover key is taken out of a partly keyed pixel's colour.
  // In exact arithmetic there is none to take: the band's corrected alpha
  // leaves the subject estimate exactly as green as edgeE, which is <= 0. What
  // it catches is green the codec put there — 4:2:0 chroma bleeding the key a
  // pixel or two into the person. It only ever removes green ABOVE the larger
  // of red and blue, so it cannot grey a face; on the test's skin-and-shirt
  // edge 0, 4 and 8 scored the same.
  var KEYIN_DESPILL = 4.0;
  // What the background is while there is no scene to draw. Never the blur:
  // blurring a keyed frame would smear the key into green mush.
  var KEYIN_FLAT = [0.42, 0.42, 0.44];

  // A drawn scene is clean and razor sharp where the camera's picture of you is
  // not, which is half of what makes a person look pasted on. The scene gets
  // the camera's habits: a little sensor grain (new every frame, strongest in
  // the mid-tones) and a soft fall-off towards the corners. Only the scene —
  // you already carry your own camera's. Amounts are fractions of full scale.
  // `window.__voxalSceneFilmOff` switches it off for tests that compare pixels.
  // A webcam's noise is not constant: it climbs as the light drops (the sensor
  // gains up), and a real one has colour noise as well as brightness noise. So
  // the grain is scaled by the measured exposure (the same look the scene is
  // lit by) and carries a chroma part; a dim room gets a grainier scene, as the
  // person in it already is.
  var SCENE_GRAIN = 0.014;
  var SCENE_GRAIN_DIM = 1.2;      // extra gain at the darkest exposure
  var SCENE_GRAIN_CHROMA = 0.45;  // chroma noise, as a share of the luma noise
  var SCENE_VIGNETTE = 0.12;
  var FILM_GLSL = [
    'uniform vec3 uFilm;',
    'float filmHash(vec2 p, float s) {',
    '  vec3 q = fract(vec3(p.xyx) * 0.1031 + s);',
    '  q += dot(q, q.yzx + 33.33);',
    '  return fract((q.x + q.y) * q.z);',
    '}',
    // uFilm = (grain, vignette, seed). Triangular noise, so it has no DC bias.
    'vec3 sceneFilm(vec3 c, vec2 uv) {',
    '  float n = filmHash(gl_FragCoord.xy, uFilm.z) + filmHash(gl_FragCoord.xy + 17.0, uFilm.z) - 1.0;',
    '  vec3 nc = vec3(filmHash(gl_FragCoord.xy + 31.0, uFilm.z), filmHash(gl_FragCoord.xy + 47.0, uFilm.z),',
    '                 filmHash(gl_FragCoord.xy + 59.0, uFilm.z)) * 2.0 - 1.0;',
    '  float l = dot(c, vec3(0.299, 0.587, 0.114));',
    '  float k = uFilm.x * (1.0 - 0.6 * abs(2.0 * l - 1.0));',
    '  c += n * k + (nc - dot(nc, vec3(0.3333))) * k * ' + SCENE_GRAIN_CHROMA.toFixed(3) + ';',
    '  vec2 d = uv - 0.5;',
    '  return c * (1.0 - uFilm.y * clamp(dot(d, d) * 2.0, 0.0, 1.0));',
    '}'
  ].join('\n');

  // The scene's light on the person, beyond the plain wrap. Every term is
  // scaled by the scene's own `wrap` (uWrap), so a scene that asks for no wrap
  // (and every test that pins it to 0) gets none of it.
  //   facing: the wrap hugs the outline that FACES the light and thins on the
  //     side turned away. Light = uShadowOff (it points toward the light);
  //     outward = down the soft mask's gradient.
  //   match:  the person is pulled a little towards the scene's average colour
  //     and black level, so shadows and highlights agree with the room.
  //   bounce: colour of what is below, on the lower part of the picture.
  //   bloom:  only what is brighter than the knee glows over the outline.
  // The edge refinement's reach (in mask texels), how sharply colour difference
  // cuts a neighbour off, and how much of its answer replaces the mask's.
  var HAIR_REACH = 2.0;
  var HAIR_SIGMA = 40.0;
  var HAIR_MIX = 0.75;
  // How much wider the matte's smoothstep window is at full motion (look.motion).
  var EDGE_MOTION_SOFTEN = 0.08;
  var LIGHT_FACING = [0.45, 1.5];
  // Harmonisation: the scene's colour pulled into the person's mid-tones (the
  // rim and the extremes are left to the wrap and the black level), and the
  // person's blacks lifted towards the scene's own black level, so a dark wall
  // and a face with crushed shadows (or the reverse) agree. LIGHT_MATCH_MID is
  // the extra share of the tint applied where the picture is mid-grey.
  var LIGHT_MATCH_TINT = 0.12;
  var LIGHT_MATCH_MID = 0.14;
  var LIGHT_MATCH_LIFT = 0.04;
  var LIGHT_MATCH_BLACK = 0.06;
  // Light across the body: the side towards the scene's key light is brighter
  // and takes its colour, the far side falls towards the room's ambient. A
  // frontal light (no shadow offset) has no side, so none of it.
  // Soft focus: the scene stays sharp (a blurred scene was rejected, and costs
  // nothing in bits to leave alone), but right around the person it takes a
  // little of its own softer mip, the way a lens rolls off next to what it is
  // focused on. `soft` is the finished mask blurred wide, so the halo follows
  // the silhouette and fades out within a few tenths of the frame; near
  // surfaces (the scene's alpha) take more of it than the distant sky.
  var SOFT_FOCUS = 0.45;
  var SOFT_FOCUS_LOD = 2.0;
  var LIGHT_SIDE = 0.10;
  var LIGHT_SIDE_TINT = 0.14;
  var LIGHT_BOUNCE = 0.12;
  var LIGHT_BLOOM = 0.35;
  var LIGHT_BLOOM_KNEE = 0.6;
  var LIGHT_GLSL = [
    'vec3 softFocus(vec3 sc, vec2 uv, float soft, float near) {',
    '  float h = min(uWrap, 1.0) * ' + SOFT_FOCUS.toFixed(3) + ' * smoothstep(0.03, 0.45, soft) * (0.5 + 0.5 * near);',
    '  return mix(sc, textureLod(uSceneEnv, uv, ' + SOFT_FOCUS_LOD.toFixed(1) + ').rgb, h);',
    '}',
    'float wrapFacing(vec2 flip) {',
    '  if (dot(uShadowOff, uShadowOff) < 1e-8) return 1.0;',
    '  vec2 t = 1.0 / vec2(textureSize(uSoft, 0));',
    '  vec2 g = vec2(texture(uSoft, flip + vec2(t.x, 0.0)).r - texture(uSoft, flip - vec2(t.x, 0.0)).r,',
    '                texture(uSoft, flip + vec2(0.0, t.y)).r - texture(uSoft, flip - vec2(0.0, t.y)).r);',
    '  float gl2 = length(g);',
    '  if (gl2 < 0.002) return 1.0;',
    '  float f = dot(-g / gl2, normalize(uShadowOff));',
    '  return mix(' + LIGHT_FACING[0].toFixed(3) + ', ' + LIGHT_FACING[1].toFixed(3) + ', smoothstep(-0.5, 0.8, f));',
    '}',
    'vec3 sceneLight(vec3 c, vec2 flip, vec2 uv, float soft) {',
    '  float w = min(uWrap, 1.0);',
    '  const vec3 LW = vec3(0.299, 0.587, 0.114);',
    '  vec3 env = textureLod(uSceneEnv, uv, 3.0).rgb;',
    '  float edge = 1.0 - smoothstep(0.4, 0.95, soft);',
    '  vec3 avg = textureLod(uSceneEnv, vec2(0.5), 6.0).rgb;',
    '  vec3 tint = clamp(avg / max(dot(avg, LW), 0.04), 0.75, 1.3);',
    '  c = clamp(c, 0.0, 1.0);',
    '  float mid = 4.0 * dot(c, LW) * (1.0 - dot(c, LW));',
    '  c *= mix(vec3(1.0), tint, (' + LIGHT_MATCH_TINT.toFixed(3) + ' + ' + LIGHT_MATCH_MID.toFixed(3) + ' * mid) * w);',
    '  c += avg * ' + LIGHT_MATCH_LIFT.toFixed(3) + ' * w * (1.0 - dot(c, LW));',
    // Blacks only: the darker the pixel, the more of the scene's own darkness
    // (its average, quartered) is let into it.
    '  c += avg * 0.25 * ' + LIGHT_MATCH_BLACK.toFixed(3) + ' * w * (1.0 - smoothstep(0.0, 0.35, dot(c, LW)));',
    '  if (dot(uShadowOff, uShadowOff) > 1e-8) {',
    // uShadowOff is in the camera picture's (flipped) space; the scene is not.
    '    vec2 L = normalize(vec2(uShadowOff.x, -uShadowOff.y));',
    '    float side = clamp(dot(uv - 0.5, L) * 1.6, -0.5, 0.5);',
    '    vec3 key = textureLod(uSceneEnv, clamp(uv + L * 0.35, 0.0, 1.0), 5.0).rgb;',
    '    vec3 keyTint = clamp(key / max(dot(key, LW), 0.04), 0.7, 1.4);',
    '    c *= 1.0 + ' + LIGHT_SIDE.toFixed(3) + ' * w * side;',
    '    c *= mix(vec3(1.0), keyTint, ' + LIGHT_SIDE_TINT.toFixed(3) + ' * w * smoothstep(-0.2, 0.5, side));',
    '    c = clamp(c, 0.0, 1.0);',
    '  }',
    '  vec3 below = textureLod(uSceneEnv, vec2(uv.x, max(uv.y - 0.2, 0.0)), 4.0).rgb;',
    '  float low = smoothstep(0.6, 0.0, uv.y);',
    '  c = 1.0 - (1.0 - c) * (1.0 - below * ' + LIGHT_BOUNCE.toFixed(3) + ' * w * low);',
    '  float rim = min(uWrap * edge * wrapFacing(flip), 1.0);',
    '  vec3 s = c * c;',
    '  c = sqrt(s + env * env * rim * (1.0 - s));',
    '  vec3 glow = max(textureLod(uSceneEnv, uv, 5.0).rgb - ' + LIGHT_BLOOM_KNEE.toFixed(3) + ', 0.0) * ' +
      LIGHT_BLOOM.toFixed(3) + ' * w * edge;',
    '  return clamp(1.0 - (1.0 - c) * (1.0 - glow), 0.0, 1.0);',
    '}'
  ].join('\n');

  function filmUniform(gl, p, exposure) {
    var off = typeof window !== 'undefined' && window.__voxalSceneFilmOff;
    var e = typeof exposure === 'number' && isFinite(exposure) ? Math.min(1, Math.max(0.3, exposure)) : 1;
    var grain = SCENE_GRAIN * (1 + SCENE_GRAIN_DIM * (1 - e) / 0.7);
    gl.uniform3f(uloc(gl, p, 'uFilm'), off ? 0 : grain, off ? 0 : SCENE_VIGNETTE, Math.random());
  }

  // --- mode: read, write, normalise ----------------------------------------

  function normalizeMode(mode) {
    if (!mode || mode === 'off') return 'off';
    if (mode === 'blur' || mode === 'custom') return mode;
    if (String(mode).indexOf('preset:') === 0) {
      // A scene id, or one of the image presets they replaced (mapped to the
      // nearest scene, so an upgrade never silently drops someone's choice).
      var id = VideoScenes.resolveId(String(mode).slice(7));
      if (id) return 'preset:' + id;
    }
    return 'off';
  }

  function readMode() {
    try { return normalizeMode(localStorage.getItem(STORAGE_KEY)); } catch (e) { return 'off'; }
  }

  // Who wants to know the stored mode changed in THIS window (a `storage` event
  // never fires in the window that wrote the value).
  var _modeListeners = [];
  function onModeWritten(fn) {
    if (typeof fn !== 'function') return function () {};
    _modeListeners.push(fn);
    return function () { _modeListeners = _modeListeners.filter(function (f) { return f !== fn; }); };
  }

  function writeMode(mode) {
    mode = normalizeMode(mode);
    try {
      if (mode === 'off') localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, mode);
    } catch (e) { /* private mode — the effect still works for this session */ }
    _modeListeners.slice().forEach(function (fn) { try { fn(mode); } catch (e) { /* a listener must not break a write */ } });
    return mode;
  }

  // --- blur strength: read, write, and the slider's mapping ------------------

  function clampStrength(v) {
    v = Number(v);
    if (!isFinite(v)) return STRENGTH_DEFAULT;
    return Math.min(STRENGTH_MAX, Math.max(STRENGTH_MIN, v));
  }

  function readStrength() {
    try {
      var raw = localStorage.getItem(STRENGTH_KEY);
      if (raw === null || raw === '') return STRENGTH_DEFAULT;
      return clampStrength(raw);
    } catch (e) { return STRENGTH_DEFAULT; }
  }

  function writeStrength(v) {
    v = clampStrength(v);
    try {
      // The default is stored as an absence, the way `off` is for the mode —
      // so a later change of taste in the default reaches everyone who never
      // moved the slider.
      if (Math.abs(v - STRENGTH_DEFAULT) < 1e-9) localStorage.removeItem(STRENGTH_KEY);
      else localStorage.setItem(STRENGTH_KEY, String(v));
    } catch (e) { /* private mode — it still applies for this session */ }
    return v;
  }

  // Slider position (0-100) <-> strength, geometrically.
  //
  // Linear travel would spend most of the slider inside "already unreadable":
  // going from 2% to 4% is a dramatic change and from 18% to 20% is invisible,
  // because the eye reads blur as a ratio. A geometric map gives every part of
  // the travel the same perceived weight.
  function strengthFromSlider(pos) {
    var t = Math.min(100, Math.max(0, Number(pos) || 0)) / 100;
    return clampStrength(STRENGTH_MIN * Math.pow(STRENGTH_MAX / STRENGTH_MIN, t));
  }

  function sliderFromStrength(v) {
    v = clampStrength(v);
    return Math.round(100 * Math.log(v / STRENGTH_MIN) / Math.log(STRENGTH_MAX / STRENGTH_MIN));
  }

  function strengthLabel(v) {
    v = clampStrength(v);
    var word = v < 0.035 ? 'Subtle' : v < 0.065 ? 'Medium' : v < 0.12 ? 'Strong' : 'Maximum';
    return word + ' · ' + (v * 100).toFixed(1) + '%';
  }

  // --- edge sharpness: read, write, and the profile it derives --------------

  function clampSharpness(v) {
    v = Number(v);
    if (!isFinite(v)) return SHARPNESS_DEFAULT;
    return Math.min(1, Math.max(0, v));
  }

  // Where the raw mask is cut: 0 = no cut. A test or a device comparison may
  // override it with window.__voxalMaskCut or `?maskcut=` in the URL.
  function readMaskCut() {
    var v = NaN;
    try {
      if (typeof window !== 'undefined' && window.__voxalMaskCut !== undefined) {
        v = Number(window.__voxalMaskCut);
      } else if (typeof location !== 'undefined') {
        var m = /[?&]maskcut=([0-9.]+)/.exec(location.search || '');
        if (m) v = Number(m[1]);
        else {
          // Settings → Advanced → Segmentation debug (blank = the tuned value).
          var stored = localStorage.getItem('mask-cut');
          if (stored !== null && stored !== '') v = Number(stored);
        }
      }
    } catch (e) { /* no window or location */ }
    if (!isFinite(v)) return MASK_CUT;
    return Math.max(0, Math.min(0.94, v));
  }

  function readSharpness() {
    try {
      var raw = localStorage.getItem(SHARPNESS_KEY);
      if (raw === null || raw === '') return SHARPNESS_DEFAULT;
      return clampSharpness(raw);
    } catch (e) { return SHARPNESS_DEFAULT; }
  }

  function writeSharpness(v) {
    v = clampSharpness(v);
    try {
      // Stored as an absence at the default, the way the mode and the strength
      // are — so a later retune of the midpoint reaches everyone who never
      // moved the slider.
      if (Math.abs(v - SHARPNESS_DEFAULT) < 1e-9) localStorage.removeItem(SHARPNESS_KEY);
      else localStorage.setItem(SHARPNESS_KEY, String(v));
    } catch (e) { /* private mode — it still applies for this session */ }
    return v;
  }

  // The one place the three edge numbers are derived, so they can never be
  // moved apart. Linear travel, unlike the blur's: this is not a radius the eye
  // reads as a ratio, it is a blend between two tunings.
  //
  // Exported as _edgeProfile and pinned by a test at s=0.5, because a profile
  // whose midpoint has drifted off the tuned constants is a change nobody
  // asked for applied to everybody who never opened the setting.
  function edgeProfile(s) {
    s = clampSharpness(s);
    var k = Math.pow(SHARP_FEATHER_RANGE, 1 - 2 * s);
    var feather = MASK_FEATHER * k;
    var width = (MASK_EDGE_HI - MASK_EDGE_LO) * Math.pow(SHARP_WINDOW_RANGE, 1 - 2 * s);
    return {
      feather: feather,
      // Softer means a wider soft band, and the band has to stay OUTSIDE the
      // subject — so a softer edge is dilated further, not less.
      dilate: MASK_DILATE_BASE + feather,
      lo: Math.max(0.05, MASK_EDGE_MID - width / 2),
      hi: Math.min(0.95, MASK_EDGE_MID + width / 2)
    };
  }

  // Longpipe's mask is a matte whose 50% point already sits on the silhouette,
  // where MediaPipe's sits inside it. The dilate that wins that margin back for
  // MediaPipe (MASK_DILATE) is then a halo of the old room all round the
  // person, so the matte is dilated by half a texel at the middle of the
  // slider (it was one: measured, half a texel cut the composite's error by
  // ~27% and halved the halo, for a slightly tighter edge; 0 ate the edge).
  // RVM's matte is finer still and is not dilated at all (0 scored best on
  // every composite measure). `longpipe-dilate` (texels, 0-4) overrides
  // Longpipe's for comparing on a device.
  var MATTE_DILATE_PER_FEATHER = 0.36;
  // The feather is halved for a matte engine, after the dilate above has been
  // taken from the full one. A matte's own edge is already a ramp, and
  // MediaPipe's feather on top of it spread the old room into a halo: measured
  // on the matting footage (Longpipe, 1280x720), the halo error fell 13 -> 7.6
  // and the composite's error 14% for +3% frame-to-frame edge change; no
  // feather at all gained a little more halo and cost 9% on flicker. RVM:
  // halo 2.2 -> 0.8, composite -3%.
  var MATTE_FEATHER_SCALE = 0.5;
  function longpipeDilateOverride() {
    try {
      var v = parseFloat(localStorage.getItem('longpipe-dilate'));
      return isFinite(v) ? Math.max(0, Math.min(4, v)) : null;
    } catch (e) { return null; }
  }
  var P3M_DILATE = 0;
  var BGM_DILATE = 0;
  function dilateOverride(key) {
    try {
      var v = parseFloat(localStorage.getItem(key));
      return isFinite(v) ? Math.max(0, Math.min(4, v)) : null;
    } catch (e) { return null; }
  }
  function p3mDilateOverride() { return dilateOverride('p3m-dilate'); }
  function labDilateOverride() { return dilateOverride('lab-dilate'); }
  function edgeProfileFor(engine) {
    var e = edgeProfile(readSharpness());
    // RVM's alpha is a matte too (and a finer one): same edge as Longpipe's.
    if (engine === 'longpipe') {
      var o = longpipeDilateOverride();
      e.dilate = o !== null ? o : MATTE_DILATE_PER_FEATHER * e.feather;
    } else if (engine === 'rvm') {
      e.dilate = 0;
    } else if (engine === 'p3m') {
      // P3M-Net's alpha already reaches the silhouette's outside: grown,
      // it is a halo (measured with the matting bench, docs/p3m-evaluation.md).
      // `p3m-dilate` (texels, 0-4) overrides it for comparing on a device.
      var po = p3mDilateOverride();
      e.dilate = po !== null ? po : P3M_DILATE;
    } else if (engine === 'bgm') {
      // BackgroundMattingV2's alpha is a full-resolution matte computed
      // against the empty room: like RVM's, not grown (docs/bgm-evaluation.md).
      // `bgm-dilate` (texels, 0-4) overrides it.
      var bo = dilateOverride('bgm-dilate');
      e.dilate = bo !== null ? bo : BGM_DILATE;
    } else if (engine === 'vision') {
      // Apple Vision's foreground mask is set up like a matte, as the matting
      // bench ran it (docs/apple-vision-evaluation.md): not grown, half the
      // feather. `vision-dilate` (texels, 0-4) overrides it.
      var vo = dilateOverride('vision-dilate');
      e.dilate = vo !== null ? vo : 0;
    } else if (engine === 'lab') {
      // A matting candidate is treated as P3M-Net is (its alpha already
      // reaches the outside), a segmentation candidate as MediaPipe is;
      // `lab-dilate` overrides either for the bench.
      var lo = labDilateOverride();
      if (lo !== null) e.dilate = lo;
      else if (labSpec().matte !== false) e.dilate = labSpec().dilate || 0;
    }
    if (engine === 'longpipe' || engine === 'rvm' || engine === 'bgm' || engine === 'vision') e.feather *= MATTE_FEATHER_SCALE;
    // The matting bench's A/B switch: { feather, lo, hi } replace the profile's.
    if (typeof window !== 'undefined' && window.__voxalEdgeOverride) {
      Object.keys(window.__voxalEdgeOverride).forEach(function (k) { e[k] = window.__voxalEdgeOverride[k]; });
    }
    return e;
  }

  function sharpnessFromSlider(pos) {
    return clampSharpness((Number(pos) || 0) / 100);
  }

  function sliderFromSharpness(v) {
    return Math.round(clampSharpness(v) * 100);
  }

  function sharpnessLabel(v) {
    v = clampSharpness(v);
    if (v < 0.2) return 'Very soft';
    if (v < 0.4) return 'Soft';
    if (v < 0.6) return 'Balanced';
    if (v < 0.8) return 'Crisp';
    return 'Sharp';
  }

  // --- detection accuracy: read, write, and the ladder it picks -------------

  function normalizeQuality(q) {
    q = String(q || '');
    return SEG_HZ[q] ? q : QUALITY_DEFAULT;
  }

  function readQuality() {
    try { return normalizeQuality(localStorage.getItem(QUALITY_KEY)); }
    catch (e) { return QUALITY_DEFAULT; }
  }

  function writeQuality(q) {
    q = normalizeQuality(q);
    try {
      if (q === QUALITY_DEFAULT) localStorage.removeItem(QUALITY_KEY);
      else localStorage.setItem(QUALITY_KEY, q);
    } catch (e) { /* private mode — it still applies for this session */ }
    return q;
  }

  // --- the scene's light ------------------------------------------------------
  //
  // Settings → Video → Scene light: 'auto' (absent: match my room, the light
  // the camera measures on you — what scenes have always done), a fixed time of
  // day (VideoScenes.LIGHTS), 'clock' (the light of the local hour) or 'screen'
  // (light mode a bright day, dark mode the evening). Only the look's exposure
  // and tint are chosen (VideoScenes.chosenLight()); the camera pipeline puts
  // them into the look it draws and offers (fixLight()), and the preview draws
  // with them too. Read on every redraw, so it is cached here and refreshed by
  // the `storage` event a write in another window raises.
  var SCENE_LIGHT_KEY = 'scene-light';
  var SCENE_LIGHT_MODES = ['auto'].concat(VideoScenes.LIGHTS.map(function (l) { return l.id; }), ['clock', 'screen']);
  var _sceneLight = null;            // the stored mode, once read
  var _sceneLightViews = [];         // renderSceneLight() controls, to re-sync
  var _sceneLightCache = { at: 0, mode: null, dark: null, light: null };

  function normalizeSceneLight(m) {
    return SCENE_LIGHT_MODES.indexOf(m) === -1 ? 'auto' : m;
  }
  function readSceneLight() {
    if (_sceneLight === null) {
      try { _sceneLight = normalizeSceneLight(localStorage.getItem(SCENE_LIGHT_KEY)); }
      catch (e) { _sceneLight = 'auto'; }
    }
    return _sceneLight;
  }
  function writeSceneLight(m) {
    m = normalizeSceneLight(m);
    _sceneLight = m;
    _sceneLightCache.at = 0;
    try {
      if (m === 'auto') localStorage.removeItem(SCENE_LIGHT_KEY);
      else localStorage.setItem(SCENE_LIGHT_KEY, m);
    } catch (e) { /* private mode — it still applies for this session */ }
    _sceneLightViews.forEach(function (v) { try { v.sync(m); } catch (e) { /* gone */ } });
    return m;
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', function (e) {
      if (e.key !== SCENE_LIGHT_KEY && e.key !== null) return;
      _sceneLight = null;
      _sceneLightCache.at = 0;
      var m = readSceneLight();
      _sceneLightViews.forEach(function (v) { try { v.sync(m); } catch (err) { /* gone */ } });
    });
  }
  // Whether the page is in dark mode: the app's own theme (`data-theme` on
  // <html>, dark by default), or the system's where it is set to follow it.
  function screenIsDark() {
    try {
      var t = document.documentElement.getAttribute('data-theme') || 'dark';
      if (t === 'system') return !(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
      return t !== 'light';
    } catch (e) { return true; }
  }
  // The chosen { exposure, tint }, or null to match the camera. Worked out at
  // most once a second (the clock and the theme change slowly); `now` is a
  // performance.now()-style time, `date` a Date (both optional, for tests).
  function sceneLight(now, date) {
    var mode = readSceneLight();
    if (mode === 'auto') return null;
    var c = _sceneLightCache;
    now = now == null ? Date.now() : now;
    var dark = mode === 'screen' ? screenIsDark() : null;
    if (c.mode !== mode || c.dark !== dark || date || !c.light || now - c.at > 1000 || now < c.at) {
      c.mode = mode; c.dark = dark; c.at = now;
      c.light = VideoScenes.chosenLight(mode, date || new Date(), dark);
    }
    return c.light;
  }

  // A copy, always: the returned array becomes a processor's mutable ladder
  // position, and handing out the shared constant would let one call's
  // step-down rewrite the table for every later one.
  function segHzFor(quality, mobile) {
    var row = SEG_HZ[normalizeQuality(quality)];
    return (mobile ? row.mobile : row.desktop).slice();
  }

  function qualityLabel(q) {
    q = normalizeQuality(q);
    for (var i = 0; i < QUALITIES.length; i++) if (QUALITIES[i].id === q) return QUALITIES[i].label;
    return q;
  }

  // --- low light: read, write, and the gain it asks for ---------------------

  function readLightAdapt() {
    // On unless switched off, so the people it helps most — the ones on a
    // laptop in a dim room, who are also least likely to go looking for a
    // setting — get it without asking.
    try { return localStorage.getItem(LIGHT_ADAPT_KEY) !== 'off'; }
    catch (e) { return true; }
  }

  // Full HD: on unless stored as 'off' ('fhd', from when it was opt-in, still
  // reads as on), and never on a phone (it captures smaller to save battery
  // and data). A change is a new capture, so main.js owns what happens next
  // (onFullHDChange); here is only the storage.
  function readFullHD() {
    if (IS_MOBILE) return false;
    try { return localStorage.getItem(FULLHD_KEY) !== 'off'; }
    catch (e) { return true; }
  }

  function writeFullHD(on) {
    on = !!on;
    try {
      if (on) localStorage.removeItem(FULLHD_KEY);
      else localStorage.setItem(FULLHD_KEY, 'off');
    } catch (e) { /* private mode — it still applies for this session */ }
    return on;
  }

  var _onFullHD = null;
  function onFullHDChange(fn) { _onFullHD = fn; }

  function setFullHD(on) {
    on = writeFullHD(on);
    if (_onFullHD) { try { _onFullHD(on); } catch (e) { /* ignore */ } }
    return on;
  }

  function readBackgroundTilt() {
    try { return localStorage.getItem(BACKGROUND_TILT_KEY) !== 'off'; }
    catch (e) { return true; }
  }

  function writeBackgroundTilt(on) {
    on = !!on;
    try {
      if (on) localStorage.removeItem(BACKGROUND_TILT_KEY);
      else localStorage.setItem(BACKGROUND_TILT_KEY, 'off');
    } catch (e) { /* private mode — it still applies for this session */ }
    return on;
  }

  function writeLightAdapt(on) {
    on = !!on;
    try {
      if (on) localStorage.removeItem(LIGHT_ADAPT_KEY);
      else localStorage.setItem(LIGHT_ADAPT_KEY, 'off');
    } catch (e) { /* private mode — it still applies for this session */ }
    return on;
  }

  // Mean luma of the subject's part of the frame -> what to do about it.
  //
  // Measured over the CENTRE, not the whole frame, and that is the whole
  // difference between this helping and this hurting. The case that breaks
  // segmentation is backlight: a window behind you drags the frame's average
  // up while leaving your face the darkest thing in it, and a gain computed
  // from the full-frame average would then darken the one region the model
  // needs. The centre box is where a webcam's subject is, near enough.
  //
  // The contrast bump rides along with the gain rather than being its own
  // number: brightening a dark frame lifts its noise floor with everything
  // else, and a little contrast puts the edges back where the model can find
  // them. Both are 1.0 — i.e. no filter at all — in ordinary light.
  function lightPlan(meanLuma) {
    var mean = Number(meanLuma);
    if (!isFinite(mean) || mean <= 0) return { gain: 1, contrast: 1 };
    var gain = Math.min(LIGHT_GAIN_MAX, Math.max(1, LIGHT_TARGET / mean));
    return { gain: gain, contrast: 1 + 0.25 * (gain - 1) / (LIGHT_GAIN_MAX - 1) };
  }

  // --- the empty-room reference: the preference ----------------------------

  function readReference() {
    // On unless switched off. Being on costs nothing by itself: the pipeline
    // only changes once a picture has been captured, which the user asks for
    // from the background menu. So the switch is an opt-OUT — absent is on,
    // and only 'off' is stored. ('on', written by the build that made this an
    // opt-in, still reads as on.)
    try { return localStorage.getItem(REFERENCE_KEY) !== 'off'; }
    catch (e) { return true; }
  }

  function writeReference(on) {
    on = !!on;
    try {
      if (on) localStorage.removeItem(REFERENCE_KEY);
      else localStorage.setItem(REFERENCE_KEY, 'off');
    } catch (e) { /* private mode — it still applies for this session */ }
    return on;
  }

  // --- the keyed stream: the preference -------------------------------------

  function readSubjectOnly() {
    try { return localStorage.getItem(SUBJECT_ONLY_KEY) !== 'off'; }
    catch (e) { return true; }
  }

  function writeSubjectOnly(on) {
    on = !!on;
    try {
      if (on) localStorage.removeItem(SUBJECT_ONLY_KEY);
      else localStorage.setItem(SUBJECT_ONLY_KEY, 'off');
    } catch (e) { /* private mode — it still applies for this session */ }
    return on;
  }

  // Single slot, like onOverload: main.js is the one consumer, and what it
  // does with the change (offers, per-peer tracks) is entirely its business.
  var _onSubjectOnly = null;

  function onSubjectOnlyChange(fn) { _onSubjectOnly = fn; }

  function setSubjectOnly(on) {
    on = writeSubjectOnly(on);
    if (_onSubjectOnly) { try { _onSubjectOnly(on); } catch (e) { /* ignore */ } }
    return on;
  }

  // How different two colours are, for the reference: 0 is "the same room".
  //
  // Two parts, and the larger wins. Chromaticity (colour with the brightness
  // divided out) catches a person in front of a wall of another colour, and is
  // left alone by a shadow, which darkens without changing colour. It is
  // ignored in the dark, where it is mostly sensor noise. Relative luma catches
  // the rest — a grey jumper in front of a grey wall — weighted down so a soft
  // shadow alone does not cross the threshold.
  //
  // The GLSL in FRAG_REF_DIFF is this function, line for line; the CPU probe
  // uses this copy, so the two cannot disagree about what "the same" means.
  function refScore(cr, cg, cb, pr, pg, pb) {
    var yc = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    var yp = 0.2126 * pr + 0.7152 * pg + 0.0722 * pb;
    var lum = Math.abs(yc - yp) / Math.max(yc, yp, 0.08);
    var sc = Math.max(cr + cg + cb, 0.03), sp = Math.max(pr + pg + pb, 0.03);
    var dr = cr / sc - pr / sp, dg = cg / sc - pg / sp, db = cb / sc - pb / sp;
    var y = Math.max(yc, yp);
    var lit = y <= 0.04 ? 0 : y >= 0.15 ? 1 : (function (t) { return t * t * (3 - 2 * t); })((y - 0.04) / 0.11);
    var chroma = Math.sqrt(dr * dr + dg * dg + db * db) * 4 * lit;
    return Math.max(chroma, lum * 0.7);
  }

  // Long side SEG_LONG, short side to match the frame, both even. A 16:9 camera
  // gives 256x144; the 4:3 one on most laptops gives 256x192; a phone held
  // upright gives 144x256.
  function segSizeFor(w, h) {
    if (!w || !h) return { width: SEG_LONG, height: Math.round(SEG_LONG * 9 / 16) };
    var scale = SEG_LONG / Math.max(w, h);
    return {
      width:  Math.max(2, Math.round(w * scale / 2) * 2),
      height: Math.max(2, Math.round(h * scale / 2) * 2)
    };
  }

  // The reference's comparison buffer: long side REF_LONG, never larger than
  // the camera itself, short side to match.
  function refSizeFor(w, h) {
    var scale = Math.min(1, REF_LONG / Math.max(w || 1, h || 1));
    return {
      width:  Math.max(2, Math.round((w || REF_LONG) * scale)),
      height: Math.max(2, Math.round((h || Math.round(REF_LONG * 9 / 16)) * scale))
    };
  }

  // --- support probe --------------------------------------------------------

  var _supported = null;

  function isSupported() {
    if (_supported !== null) return _supported;
    _supported = false;
    try {
      if (typeof WebAssembly === 'undefined') return _supported;
      if (typeof document === 'undefined') return _supported;
      var c = document.createElement('canvas');
      if (typeof c.captureStream !== 'function') return _supported;
      var gl = c.getContext('webgl2', { failIfMajorPerformanceCaveat: false });
      if (!gl) return _supported;
      // Release the probe context immediately — a page is allowed only a
      // handful of live WebGL contexts and we want ours for the real pipeline.
      var lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
      _supported = true;
    } catch (e) {
      _supported = false;
    }
    return _supported;
  }

  // Can this device draw other people's scenes for them? A separate probe from
  // isSupported(): receiving needs no WebAssembly (there is no segmentation at
  // this end), but it does need a real GPU, because every keyed peer is a
  // scene ray-marched on THIS device — on a software rasteriser that is
  // seconds of main-thread compile per peer and then a frame budget nobody
  // has. And for now it needs a Chromium engine: the receive path (an off-DOM
  // remote <video> driving requestVideoFrameCallback, a captured GL canvas)
  // is verified there and nowhere else yet.
  //
  // The facts are probed once; the two test overrides are read at every call,
  // so a test can set them after the page has loaded.
  var _keyInFacts = null;

  function chromiumEngine() {
    try {
      var uad = navigator.userAgentData;
      if (uad && uad.brands && uad.brands.some(function (b) { return /Chromium/i.test(b.brand); })) return true;
      var ua = navigator.userAgent || '';
      // Every browser on iOS is WebKit, whatever its name says.
      if (/CriOS|EdgiOS|FxiOS|OPiOS/.test(ua)) return false;
      return /Chrome\/|Chromium\//.test(ua) && !/Firefox\//.test(ua);
    } catch (e) { return false; }
  }

  function keyInFacts() {
    if (_keyInFacts) return _keyInFacts;
    var f = { gl2: false, capture: false, software: false, chromium: chromiumEngine() };
    try {
      var c = document.createElement('canvas');
      f.capture = typeof c.captureStream === 'function';
      var gl = c.getContext('webgl2', { failIfMajorPerformanceCaveat: false });
      if (gl) {
        f.gl2 = true;
        f.software = VideoScenes.isSoftwareGL(gl);
        var lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      }
    } catch (e) { /* no WebGL2 at all */ }
    _keyInFacts = f;
    return f;
  }

  function canKeyIn() {
    var f = keyInFacts();
    if (!f.gl2 || !f.capture) return false;
    if (!f.chromium && !(typeof window !== 'undefined' && window.__voxalKeyInAnyEngine)) return false;
    if (f.software && !(typeof window !== 'undefined' && window.__voxalKeyInOnSoftwareGL)) return false;
    return true;
  }

  // --- custom background storage (IndexedDB) --------------------------------
  //
  // A background image is a few hundred KB of binary; localStorage can hold
  // neither a Blob nor, comfortably, its base64. IndexedDB stores the Blob
  // directly and is available in every webview Voxal targets.

  var DB_NAME = 'voxal-bg', DB_STORE = 'images', DB_KEY = 'custom';

  function idb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('no indexedDB')); return; }
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('indexedDB open failed')); };
    });
  }

  function idbOp(mode, fn) {
    return idb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(DB_STORE, mode);
        var req = fn(tx.objectStore(DB_STORE));
        tx.oncomplete = function () { db.close(); resolve(req ? req.result : undefined); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }

  function getCustomImage() {
    return idbOp('readonly', function (store) { return store.get(DB_KEY); })
      .catch(function () { return null; });
  }

  function clearCustomImage() {
    return idbOp('readwrite', function (store) { return store.delete(DB_KEY); })
      .catch(function () { return null; });
  }

  // Store a picked file downscaled to at most 1280×720. A 12 MP phone photo is
  // ~4 MB of JPEG and decodes to ~50 MB of RGBA — pointless for something that
  // ends up behind a person at 720p, and a real memory spike on a phone.
  function setCustomImage(file) {
    return loadBitmap(file).then(function (bmp) {
      var scale = Math.min(1, 1280 / bmp.width, 720 / bmp.height);
      var w = Math.max(1, Math.round(bmp.width * scale));
      var h = Math.max(1, Math.round(bmp.height * scale));
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(bmp, 0, 0, w, h);
      if (bmp.close) try { bmp.close(); } catch (e) { /* ignore */ }
      return new Promise(function (resolve, reject) {
        c.toBlob(function (blob) {
          if (!blob) { reject(new Error('could not encode image')); return; }
          idbOp('readwrite', function (store) { return store.put(blob, DB_KEY); })
            .then(function () { resolve(blob); }, reject);
        }, 'image/jpeg', 0.86);
      });
    });
  }

  // --- scenes people add (a 360° panorama, a 3D model) ---------------------
  //
  // The file goes into the same IndexedDB store as the custom image, under
  // 'scene:<id>'; what is known about it goes into VideoScenes' list
  // (`custom-scenes` in localStorage), which every document reads. Adding one
  // DRAWS it once, off screen, before it is kept: that is its thumbnail, and
  // the proof that this device can draw it (a file that cannot be drawn is
  // refused rather than offered as a chip that fails). See
  // docs/custom-scenes.md and src/scenes/custom.js.
  var SCENE_MODEL_MAX_BYTES = 64 * 1048576;
  var SCENE_PANO_MAX_W = 8192;
  var SCENE_PANO_RATIO = [1.8, 2.2];          // an equirectangular picture is 2:1
  var SCENE_THUMB = [320, 180];

  // A refusal the picker can put in words (`code`).
  function sceneError(code, message) {
    var e = new Error(message);
    e.code = code;
    return e;
  }
  function newSceneId() {
    var b = new Uint8Array(4);
    (window.crypto || window.msCrypto).getRandomValues(b);
    return 'u-' + Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }
  function sceneName(file) {
    var n = String(file && file.name || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    return (n || 'My scene').slice(0, 40);
  }
  function isModelFile(file) {
    return /\.glb$/i.test(file.name || '') || file.type === 'model/gltf-binary';
  }

  // The file as it will be stored: a panorama re-encoded at most 8192 wide (a
  // camera picture never needs more), a model as it is once its header says
  // it is a glTF binary.
  function prepareSceneFile(file) {
    if (isModelFile(file)) {
      if (file.size > SCENE_MODEL_MAX_BYTES) return Promise.reject(sceneError('too-big', 'model over 64 MB'));
      return file.slice(0, 4).arrayBuffer().then(function (head) {
        var m = new Uint8Array(head);
        // 'glTF', the binary container's magic.
        if (m[0] !== 0x67 || m[1] !== 0x6c || m[2] !== 0x54 || m[3] !== 0x46) throw sceneError('not-glb', 'not a glTF binary');
        return { kind: 'model', blob: file };
      });
    }
    return loadBitmap(file).then(function (bmp) {
      var ratio = bmp.width / bmp.height;
      if (ratio < SCENE_PANO_RATIO[0] || ratio > SCENE_PANO_RATIO[1]) {
        if (bmp.close) try { bmp.close(); } catch (e) { /* ignore */ }
        throw sceneError('not-panorama', 'not a 2:1 panorama');
      }
      var w = Math.min(SCENE_PANO_MAX_W, bmp.width), h = Math.round(w / ratio);
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(bmp, 0, 0, w, h);
      if (bmp.close) try { bmp.close(); } catch (e) { /* ignore */ }
      return new Promise(function (resolve, reject) {
        c.toBlob(function (blob) {
          if (!blob) { reject(sceneError('unreadable', 'could not encode the picture')); return; }
          resolve({ kind: 'panorama', blob: blob });
        }, 'image/jpeg', 0.92);
      });
    }, function () { throw sceneError('unreadable', 'not a picture this browser can read'); });
  }

  // Draw a stored scene once, off screen, as a small JPEG data URL.
  function sceneThumbnail(id) {
    var c = document.createElement('canvas');
    c.width = SCENE_THUMB[0]; c.height = SCENE_THUMB[1];
    var gl = null;
    try { gl = c.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true }); } catch (e) { gl = null; }
    if (!gl) return Promise.reject(sceneError('no-gl', 'WebGL2 unavailable'));
    function done() {
      VideoScenes.releaseContext(gl);
      try { var lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); } catch (e) { /* lost */ }
    }
    return VideoScenes.createRenderer(gl, id, { quality: 'preview', mobile: IS_MOBILE }).then(function (r) {
      var look = VideoScenes.defaultLook();
      look.dirX = 0.6; look.cx = 0.5; look.cy = 3; look.sx = 0.01; look.sy = 0.01;
      try { r.draw(null, c.width, c.height, VideoScenes.THUMB_TIME, look, null, null); } finally { r.dispose(); }
      var url = c.toDataURL('image/jpeg', 0.8);
      done();
      return url;
    }, function (e) { done(); throw e; });
  }

  function addCustomScene(file) {
    if (!file) return Promise.reject(sceneError('unreadable', 'no file'));
    var list = VideoScenes.customScenes();
    if (list.length >= VideoScenes.CUSTOM_MAX) return Promise.reject(sceneError('full', 'too many scenes'));
    var id = newSceneId();
    var meta = null;
    return prepareSceneFile(file).then(function (prep) {
      meta = { id: id, kind: prep.kind, name: sceneName(file), bytes: prep.blob.size, added: Date.now(), options: {} };
      return idbOp('readwrite', function (store) { return store.put(prep.blob, 'scene:' + id); });
    }).then(function () {
      // Listed first, so that the draw below finds it; withdrawn if it fails.
      VideoScenes.saveCustomScenes(VideoScenes.customScenes().concat([meta]));
      return sceneThumbnail(id).catch(function (e) {
        throw sceneError('draw-failed', 'could not draw it: ' + (e && e.message ? e.message : e));
      });
    }).then(function (thumb) {
      var now = VideoScenes.customScenes().map(function (m) {
        return m.id === id ? Object.assign({}, m, { thumb: thumb }) : m;
      });
      VideoScenes.saveCustomScenes(now);
      meta.thumb = thumb;
      return meta;
    }).catch(function (e) {
      if (meta) removeCustomScene(id);
      throw e;
    });
  }

  function removeCustomScene(id) {
    VideoScenes.saveCustomScenes(VideoScenes.customScenes().filter(function (m) { return m.id !== id; }));
    VideoScenes.customModule().then(function (m) { m.forget(id); }, function () { /* never loaded */ });
    return idbOp('readwrite', function (store) { return store.delete('scene:' + id); })
      .catch(function () { return null; });
  }

  // Change what is known about a scene (its name, its options: a panorama's
  // view). The parsed file is forgotten, so the next draw builds it anew.
  function updateCustomScene(id, changes) {
    var list = VideoScenes.customScenes().map(function (m) {
      if (m.id !== id) return m;
      var n = Object.assign({}, m, changes);
      if (changes.options) n.options = Object.assign({}, m.options || {}, changes.options);
      return n;
    });
    VideoScenes.saveCustomScenes(list);
    return VideoScenes.customModule().then(function (m) { m.forget(id); }, function () { /* never loaded */ });
  }

  function loadBitmap(src) {
    if (window.createImageBitmap && (src instanceof Blob)) return createImageBitmap(src);
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('could not decode image')); };
      img.src = (src instanceof Blob) ? URL.createObjectURL(src) : src;
    });
  }

  // --- asset locations ------------------------------------------------------
  //
  // The model and the preset artwork are small and ship with the app, so they
  // are always same-origin. The ~12 MB MediaPipe runtime is NOT bundled, so it
  // has to be fetched — and the resolution follows exactly the rule
  // anonymousTurnUrl() and the SFU endpoints in main.js already use:
  //
  //   * an explicit override wins (self-hosters, tests);
  //   * on plain web over http(s), a SAME-ORIGIN path, so a self-hosted deploy
  //     serves its own copy (and the COEP require-corp header is satisfied for
  //     free);
  //   * native (Capacitor/Tauri) has no same-origin server — the page comes
  //     from capacitor:// or the Tauri asset protocol — so it needs the
  //     absolute URL of the static site.
  //
  // That last line is the one that matters: this must point at the host serving
  // src/, which is web.voxal.app. It is NOT presenceBase()/`service-url` —
  // that is the presence API, which defaults to a Supabase edge function and
  // has never served static assets. Getting this wrong is silent on the web and
  // breaks the whole feature on the desktop and mobile apps.
  //
  // It was `ptt.voxal.app` until that name lost its DNS record, which is
  // exactly the failure this comment warns about wearing a different hat: a
  // host that cannot be resolved is as useless as a host that serves the wrong
  // thing, and both are invisible from a browser tab.

  var DEFAULT_SEG_BASE = 'https://web.voxal.app/' + ASSET_DIR;
  var SEG_BASE_KEY = 'seg-assets-url';

  function isTauri() { return !!window.__TAURI__; }

  function isCapacitor() {
    return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  }

  function runtimeBase() {
    var override;
    try { override = localStorage.getItem(SEG_BASE_KEY); } catch (e) { override = null; }
    if (override) return override.trim().replace(/\/*$/, '/');
    // Desktop ships the runtime inside the app: tauri.conf.json's frontendDist
    // is the whole of src/, and the build targets stage the runtime before
    // bundling. So there is nothing to download, nothing to go wrong offline,
    // and no dependency on the static host being reachable.
    if (isTauri()) return ASSET_DIR;
    // Capacitor is the opposite trade — cap-sync strips the runtime, because
    // 12 MB in every App Store and Play download is not worth it for a feature
    // most people never switch on — so it fetches, with a progress bar.
    if (isCapacitor()) return DEFAULT_SEG_BASE;
    if (/^https?:$/.test(location.protocol)) return ASSET_DIR;
    return DEFAULT_SEG_BASE;
  }

  // import() needs a real URL: 'assets/seg/x.mjs' is a *bare* specifier and
  // would throw, where './assets/seg/x.mjs' or an absolute URL resolves.
  function absolute(url) {
    try { return new URL(url, document.baseURI).href; } catch (e) { return url; }
  }

  // The runtime's URL carries its version so neither the HTTP cache (immutable
  // on /assets/seg/) nor CacheStorage can hand back a file of another version.
  function versioned(url) {
    return absolute(url) + '?v=' + SEG_RUNTIME_VERSION;
  }

  function modelUrl() { return ASSET_DIR + MODEL_FILE; }

  // --- MediaPipe loading, with progress and a way out -----------------------
  //
  // Twelve megabytes on a phone tether is not instant, and a picker that just
  // sits there looking broken is worse than a slow one. So the binary is
  // fetched by hand rather than left to MediaPipe's loader: a streamed read
  // gives us a byte count to report, and an AbortController gives the user a
  // way to change their mind.

  var _runtime = null;         // Promise<{ ImageSegmenter, fileset }>
  var _loadAbort = null;       // AbortController for the in-flight fetch
  var _onProgress = null;      // fn({ phase, loaded, total, ratio })

  // Rough, and deliberately so — it is a "this will take a moment" signal, not
  // an invoice. Read once at load time from the real Content-Length when the
  // server sends one.
  var APPROX_RUNTIME_BYTES = 12 * 1024 * 1024;

  // Single slot, not a list: main.js is the only consumer, and a second
  // registration displacing the first would silently stop the UI updating.
  function onLoadProgress(fn) { _onProgress = fn; }

  function report(phase, loaded, total) {
    if (!_onProgress) return;
    // Content-Length is the *compressed* size whenever the server encodes the
    // response, while the reader hands back decompressed bytes — so the header
    // is a hint, not a denominator to trust. Fall back to the approximate size,
    // and never show 100% before the runtime is actually ready.
    var denom = total || APPROX_RUNTIME_BYTES;
    var ratio = phase === 'ready' || phase === 'cache'
      ? 1
      : Math.min(0.99, (loaded || 0) / denom);
    try {
      _onProgress({
        phase: phase,
        loaded: loaded || 0,
        total: total || 0,
        ratio: ratio
      });
    } catch (e) { /* a broken progress UI must not break the load */ }
  }

  function isLoading() { return !!_loadAbort; }
  function isLoaded() { return !!_runtime && !_loadAbort; }

  // Cancel an in-flight first load. The fetch rejects with AbortError, which
  // wrap() turns into "leave the plain camera alone".
  function cancelLoad() {
    if (_loadAbort) { try { _loadAbort.abort(); } catch (e) { /* ignore */ } }
  }

  // Fetch with a byte counter. Without ReadableStream (or without a
  // Content-Length) it still works — you just get an indeterminate bar, which
  // is the honest thing to show when the size is genuinely unknown.
  function fetchBinary(url, signal) {
    return fetch(url, { signal: signal }).then(function (res) {
      if (!res.ok) throw new Error('runtime fetch failed: HTTP ' + res.status);
      var total = Number(res.headers.get('content-length')) || 0;
      if (!res.body || typeof res.body.getReader !== 'function') {
        report('download', 0, total);
        return res.blob();
      }
      var reader = res.body.getReader();
      var chunks = [], loaded = 0;
      report('download', 0, total);
      return (function pump() {
        return reader.read().then(function (r) {
          if (r.done) return new Blob(chunks, { type: 'application/wasm' });
          chunks.push(r.value);
          loaded += r.value.length;
          report('download', loaded, total);
          return pump();
        });
      })();
    });
  }

  // The binary is the only asset big enough to be worth caching by hand. There
  // is no service worker, so a CacheStorage entry only helps if we hand
  // MediaPipe a blob: URL made from it — but that is exactly what the progress
  // fetch produces anyway, so the two fall out together.
  function runtimeBinaryUrl(url, signal) {
    var open = window.caches ? caches.open(CACHE_NAME) : Promise.reject();
    // Drop the binaries of every other runtime version.
    if (window.caches) {
      caches.keys().then(function (keys) {
        keys.forEach(function (k) {
          if (k.indexOf(CACHE_PREFIX) === 0 && k !== CACHE_NAME) caches.delete(k);
        });
      }).catch(function () { /* best effort */ });
    }
    return open.then(function (cache) {
      return cache.match(url).then(function (hit) {
        if (hit) { report('cache', 1, 1); return hit.blob(); }
        return fetchBinary(url, signal).then(function (blob) {
          // Best effort: a full quota must not fail the load.
          try { cache.put(url, new Response(blob)); } catch (e) { /* ignore */ }
          return blob;
        });
      });
    }, function () {
      return fetchBinary(url, signal);
    }).then(function (blob) { return URL.createObjectURL(blob); });
  }

  function loadRuntime() {
    if (_runtime) return _runtime;
    var base = runtimeBase();
    var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    _loadAbort = ctl;
    report('start', 0, APPROX_RUNTIME_BYTES);

    // Dynamic import is legal from a classic script and keeps the runtime off
    // the critical path — nothing is fetched until an effect is turned on.
    _runtime = Promise.all([
      import(versioned(base + BUNDLE_FILE) + '-' + BUNDLE_PATCH),
      runtimeBinaryUrl(versioned(base + WASM_BINARY), ctl && ctl.signal)
    ]).then(function (r) {
      _loadAbort = null;
      report('ready', 1, 1);
      return {
        ImageSegmenter: r[0].ImageSegmenter,
        // The avatar camera (face-avatar.js) shares this runtime.
        FaceLandmarker: r[0].FaceLandmarker,
        HandLandmarker: r[0].HandLandmarker,
        fileset: { wasmLoaderPath: versioned(base + WASM_LOADER), wasmBinaryPath: r[1] }
      };
    }, function (err) {
      _loadAbort = null;
      _runtime = null;   // let a later attempt retry rather than latch a failure
      report(isAbort(err) ? 'cancelled' : 'failed', 0, 0);
      throw err;
    });
    return _runtime;
  }

  function isAbort(err) {
    return !!err && (err.name === 'AbortError' || /abort/i.test(err.message || ''));
  }

  // Tests drive the whole pipeline — the GL passes, the track swaps, the
  // teardown — but cannot run MediaPipe: the ~12 MB runtime is staged by the
  // build and headless GPU inference is not something to hang a deterministic
  // suite on. `window.__voxalSegStub` swaps inference for a fixed mask and
  // leaves everything else real, the same bargain unit-rnnoise-worklet.spec.js
  // strikes for the audio worklet.
  function stubSegmenter() {
    var stub = window.__voxalSegStub;
    if (stub && stub.fail) {
      var err = new Error(stub.abort ? 'The user aborted a request.' : 'stubbed segmenter failure');
      if (stub.abort) err.name = 'AbortError';
      return Promise.reject(err);
    }
    // Sized from the frame it is handed, exactly as the real segmenter is.
    var cache = {};
    function maskFor(w, h) {
      var key = w + 'x' + h;
      if (cache[key]) return cache[key];
      var data = new Uint8Array(w * h);
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          // A centred oval stands in for a person.
          var dx = (x - w / 2) / (w * 0.22);
          var dy = (y - h * 0.6) / (h * 0.45);
          data[y * w + x] = (dx * dx + dy * dy) < 1 ? 255 : 0;
        }
      }
      cache[key] = { width: w, height: h, getAsUint8Array: function () { return data; } };
      return cache[key];
    }
    return Promise.resolve({
      close: function () {},
      segmentForVideo: function (frame, ts, cb) {
        window.__voxalSegCalls = (window.__voxalSegCalls || 0) + 1;
        var w = frame.width || frame.videoWidth || SEG_LONG;
        var h = frame.height || frame.videoHeight || Math.round(SEG_LONG * 9 / 16);
        // `{ empty: true }` is an empty room: nobody in the picture, which is
        // what capturing the reference needs to see. Read per call, so a test
        // can step out of the frame and back in.
        var s = window.__voxalSegStub;
        if (s && s.empty) {
          cb({ confidenceMasks: [{ width: w, height: h,
            getAsUint8Array: function () { return new Uint8Array(w * h); } }] });
          return;
        }
        // `{ full: true }` is somebody filling the whole picture — into both
        // top corners, where the keyed stream's markers live.
        if (s && s.full) {
          cb({ confidenceMasks: [{ width: w, height: h,
            getAsUint8Array: function () { return new Uint8Array(w * h).fill(255); } }] });
          return;
        }
        // `{ rect: [x0, y0, x1, y1] }` (fractions): an accurate silhouette.
        if (s && s.rect) {
          var rd = new Uint8Array(w * h);
          for (var ry = Math.floor(s.rect[1] * h); ry < Math.floor(s.rect[3] * h); ry++) {
            for (var rx = Math.floor(s.rect[0] * w); rx < Math.floor(s.rect[2] * w); rx++) rd[ry * w + rx] = 255;
          }
          cb({ confidenceMasks: [{ width: w, height: h, getAsUint8Array: function () { return rd; } }] });
          return;
        }
        cb({ confidenceMasks: [maskFor(w, h)] });
      }
    });
  }

  // The engine a new Processor starts with. Longpipe unless MediaPipe was
  // chosen (localStorage / ?segengine=mediapipe) or the Longpipe script is
  // missing — that case is MediaPipe, silently. The experimental RVM only when
  // chosen by name (see rvm-engine.js), and the same for the experimental
  // P3M-Net (p3m-engine.js), and BackgroundMattingV2 (bgm-engine.js), which
  // also needs a picture of the empty room (Processor.syncBgm()). In the Mac
  // app, Apple Vision comes before Longpipe: it is the default there unless
  // another engine was chosen (vision-engine.js).
  function selectedEngine() {
    if (typeof LabEngine !== 'undefined' && LabEngine.selected()) return 'lab';
    if (typeof VisionEngine !== 'undefined' && VisionEngine.selected()) return 'vision';
    if (typeof BgmEngine !== 'undefined' && BgmEngine.selected()) return 'bgm';
    if (typeof P3mEngine !== 'undefined' && P3mEngine.selected()) return 'p3m';
    if (typeof RvmEngine !== 'undefined' && RvmEngine.selected()) return 'rvm';
    return typeof LongpipeEngine !== 'undefined' && LongpipeEngine.selected() === 'longpipe'
      ? 'longpipe' : 'mediapipe';
  }

  // `engine` forces one; absent follows the preference. A Longpipe that cannot
  // load or start falls back to MediaPipe here, so the camera never waits on an
  // experiment: the reason is kept for the diagnostic panel.
  function createSegmenter(raw, engine, video) {
    var want = engine || selectedEngine();
    if (want === 'lab' && (!window.__voxalSegStub || window.__voxalLabStub) && typeof LabEngine !== 'undefined') {
      return LabEngine.create(raw, video).then(function (seg) {
        _engineFallback = null;
        return seg;
      }, function (e) {
        _engineFallback = (e && e.message) || String(e);
        console.warn('[VideoEffects] lab engine unavailable, using MediaPipe: ' + _engineFallback);
        return createMediaPipeSegmenter();
      });
    }
    if (want === 'vision' && (!window.__voxalSegStub || window.__voxalVisionStub) && typeof VisionEngine !== 'undefined') {
      return VisionEngine.create(raw, video).then(function (seg) {
        _engineFallback = null;
        return seg;
      }, function (e) {
        // Vision is the Mac app's default, so it falls back to the engine
        // that default used to be (which itself falls back to MediaPipe),
        // keeping Vision's reason in front of anything Longpipe adds.
        var why = (e && e.message) || String(e);
        console.warn('[VideoEffects] Apple Vision unavailable, using Longpipe: ' + why);
        _engineFallback = null;
        return createSegmenter(raw, 'longpipe', video).then(function (seg) {
          _engineFallback = _engineFallback ? why + '; ' + _engineFallback : why;
          return seg;
        });
      });
    }
    if (want === 'bgm' && (!window.__voxalSegStub || window.__voxalBgmStub) && typeof BgmEngine !== 'undefined') {
      return BgmEngine.create(raw, video).then(function (seg) {
        _engineFallback = null;
        return seg;
      }, function (e) {
        _engineFallback = (e && e.message) || String(e);
        console.warn('[VideoEffects] BackgroundMattingV2 unavailable, using MediaPipe: ' + _engineFallback);
        return createMediaPipeSegmenter();
      });
    }
    if (want === 'p3m' && (!window.__voxalSegStub || window.__voxalP3mStub) && typeof P3mEngine !== 'undefined') {
      return P3mEngine.create(raw, video).then(function (seg) {
        _engineFallback = null;
        return seg;
      }, function (e) {
        _engineFallback = (e && e.message) || String(e);
        console.warn('[VideoEffects] P3M-Net unavailable, using MediaPipe: ' + _engineFallback);
        return createMediaPipeSegmenter();
      });
    }
    if (want === 'rvm' && (!window.__voxalSegStub || window.__voxalRvmStub) && typeof RvmEngine !== 'undefined') {
      return RvmEngine.create(raw, video).then(function (seg) {
        _engineFallback = null;
        return seg;
      }, function (e) {
        _engineFallback = (e && e.message) || String(e);
        console.warn('[VideoEffects] RVM unavailable, using MediaPipe: ' + _engineFallback);
        return createMediaPipeSegmenter();
      });
    }
    if (want === 'longpipe' && (!window.__voxalSegStub || window.__voxalLongpipeStub) && typeof LongpipeEngine !== 'undefined') {
      return LongpipeEngine.create(raw, video).then(function (seg) {
        _engineFallback = null;
        return seg;
      }, function (e) {
        _engineFallback = (e && e.message) || String(e);
        console.warn('[VideoEffects] Longpipe unavailable, using MediaPipe: ' + _engineFallback);
        return createMediaPipeSegmenter();
      });
    }
    return createMediaPipeSegmenter();
  }

  var _engineFallback = null;   // why the last Longpipe request ended on MediaPipe

  function createMediaPipeSegmenter() {
    if (window.__voxalSegStub) return stubSegmenter();
    return loadRuntime().then(function (rt) {
      // Its own canvas, deliberately: MediaPipe initialises a WebGL context on
      // whatever canvas it is handed and freely resets viewport, framebuffer
      // and blend state. Sharing ours would mean saving and restoring GL state
      // around every inference on five different webviews.
      var segCanvas = document.createElement('canvas');
      segCanvas.width = SEG_LONG; segCanvas.height = SEG_LONG;
      return rt.ImageSegmenter.createFromOptions(rt.fileset, {
        baseOptions: { modelAssetPath: modelUrl(), delegate: 'GPU' },
        canvas: segCanvas,
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true
      });
    });
  }

  function warmup() {
    if (!isSupported()) return Promise.resolve(false);
    if (window.__voxalSegStub) return Promise.resolve(true);
    return loadRuntime().then(function () { return true; }, function () { return false; });
  }

  // --- WebGL plumbing -------------------------------------------------------

  var VERT = [
    '#version 300 es',
    'in vec2 aPos;',
    'out vec2 vUv;',
    // The part of the picture a quad draws: offset (xy) and how much of each
    // side is left out (zw). Zero, the default of an unset uniform, is the
    // whole picture; only the diagnostic's split view sets it (splitDraw).
    'uniform vec4 uTile;',
    'void main() {',
    '  vUv = uTile.xy + (aPos * 0.5 + 0.5) * (1.0 - uTile.zw);',
    '  gl_Position = vec4(aPos, 0.0, 1.0);',
    '}'
  ].join('\n');

  // A normalised half-Gaussian, computed rather than typed.
  //
  // The hand-written table this replaces summed to 0.838, not 1 — so every
  // separable pass quietly threw away 16% of what it was given. Two passes over
  // the background left it at 70% brightness (the washed-out grey everyone
  // noticed), and two more over the mask capped the feather at 0.7, which
  // shifted the composite's threshold inward and hardened the very edge the
  // feather exists to soften. Generating the weights makes that class of bug
  // unrepresentable, so `_gaussianHalfKernel` is exported and pinned by a test.
  function gaussianHalfKernel(sigma, taps) {
    var w = [], sum = 0, i;
    for (i = 0; i < taps; i++) {
      var v = Math.exp(-(i * i) / (2 * sigma * sigma));
      w.push(v);
      sum += (i === 0 ? v : 2 * v);
    }
    for (i = 0; i < taps; i++) w[i] /= sum;
    return w;
  }

  // Separable 9-tap Gaussian, emitted twice: once for colour and once for the
  // mask. uDir is the per-tap step in UV space, so one program serves both the
  // horizontal and the vertical pass.
  //
  // The colour build blurs in LINEAR light. This is the other half of the "too
  // grey" answer: averaging sRGB-encoded values is not averaging light, and it
  // pulls every mixture toward the middle — a bright window behind you goes
  // dull instead of blooming, and a colourful room turns to porridge. Each pass
  // linearises its taps, sums, and re-encodes, which keeps the intermediate
  // buffer sRGB-encoded (8 bits of linear light bands visibly in the darks).
  // Gamma 2.0 rather than 2.2: a multiply and a sqrt, exact at both ends, and
  // indistinguishable here from the real curve.
  function fragBlur(gamma) {
    var w = gaussianHalfKernel(BLUR_SIGMA, 5);
    var src = [
      '#version 300 es',
      'precision mediump float;',
      'in vec2 vUv;',
      'uniform sampler2D uTex;',
      'uniform vec2 uDir;',
      'out vec4 outColor;'
    ];
    for (var i = 0; i < w.length; i++) src.push('const float w' + i + ' = ' + w[i].toFixed(7) + ';');
    if (gamma) {
      src.push('vec3 lin(vec3 c) { return c * c; }');
      src.push('vec3 enc(vec3 c) { return sqrt(max(c, 0.0)); }');
      src.push('vec3 tap(vec2 uv) { return lin(texture(uTex, uv).rgb); }');
      src.push('void main() {');
      src.push('  vec3 sum = tap(vUv) * w0;');
      for (var j = 1; j < w.length; j++) {
        src.push('  sum += (tap(vUv + uDir * ' + j + '.0) + tap(vUv - uDir * ' + j + '.0)) * w' + j + ';');
      }
      src.push('  outColor = vec4(enc(sum), 1.0);');
      src.push('}');
    } else {
      src.push('void main() {');
      src.push('  float sum = texture(uTex, vUv).r * w0;');
      for (var k = 1; k < w.length; k++) {
        src.push('  sum += (texture(uTex, vUv + uDir * ' + k + '.0).r' +
                 ' + texture(uTex, vUv - uDir * ' + k + '.0).r) * w' + k + ';');
      }
      src.push('  outColor = vec4(sum, 0.0, 0.0, 1.0);');
      src.push('}');
    }
    return src.join('\n');
  }

  var FRAG_BLUR    = fragBlur(true);
  var FRAG_FEATHER = fragBlur(false);

  // The per-iteration strides that add up to a requested sigma.
  //
  // Each iteration strides twice the last, so their variances are in the ratio
  // 1 : 4 : 16 : … and the total is `first * sqrt((4^N - 1) / 3)` — solve that
  // for the first stride and the rest follow.
  //
  // The pass count is chosen, not passed in: take the fewest passes whose first
  // stride still lands under a texel, because a first stride wider than that is
  // the "skips detail instead of averaging it" failure. A stronger blur
  // therefore buys itself another pass rather than quietly degrading, which is
  // what lets one slider span a 10x range without changing character.
  //
  // Exported for the test that pins the arithmetic: an error here is a blur
  // that is silently the wrong size, and nothing else.
  function blurPlan(sigmaTexels) {
    var passes = 1;
    while (passes < BLUR_PASSES_MAX &&
           sigmaTexels / (BLUR_SIGMA * Math.sqrt((Math.pow(4, passes) - 1) / 3)) > 1) {
      passes++;
    }
    var first = sigmaTexels / (BLUR_SIGMA * Math.sqrt((Math.pow(4, passes) - 1) / 3));
    var steps = [];
    for (var i = 0; i < passes; i++) steps.push(first * Math.pow(2, i));
    return steps;
  }

  // Box downsample into the blur buffer: four bilinear taps at the quarters of
  // a destination texel, so each one averages a 2x2 source neighbourhood and
  // the four together cover the destination texel's whole footprint.
  //
  // The single tap this replaces read 4 source texels out of the 16 (or more)
  // that a destination texel covers, which is a point sample in all but name:
  // the discarded texels come back as aliasing, and aliasing that moves with
  // the frame is exactly the "boiling" you see in a cheap background blur.
  // Averaging in linear light, for the same reason the blur does.
  var FRAG_DOWNSAMPLE = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uTex;',
    'uniform vec2 uOff;',
    // 1 turns the picture over: a video texture is stored top row first, and the
    // blur chain reads it back through a framebuffer that undoes that. Drawing it
    // straight to the canvas (Longpipe's own picture) has to do it itself.
    'uniform float uFlip;',
    'out vec4 outColor;',
    'vec3 lin(vec3 c) { return c * c; }',
    'void main() {',
    '  vec2 uv = uFlip > 0.5 ? vec2(vUv.x, 1.0 - vUv.y) : vUv;',
    '  vec3 sum = lin(texture(uTex, uv + vec2(-uOff.x, -uOff.y)).rgb);',
    '  sum += lin(texture(uTex, uv + vec2( uOff.x, -uOff.y)).rgb);',
    '  sum += lin(texture(uTex, uv + vec2(-uOff.x,  uOff.y)).rgb);',
    '  sum += lin(texture(uTex, uv + vec2( uOff.x,  uOff.y)).rgb);',
    '  outColor = vec4(sqrt(max(sum * 0.25, 0.0)), 1.0);',
    '}'
  ].join('\n');

  // Separable max filter. Expands the subject by uDir per pass; the mask is a
  // single channel, so three taps is enough to matter and cheap enough to be
  // free at this size.
  //
  // The same filter with min() in place of max() erodes instead: that is the
  // reference's "core", where the model is trusted without asking.
  function fragMorph(op) {
    return [
      '#version 300 es',
      'precision mediump float;',
      'in vec2 vUv;',
      'uniform sampler2D uTex;',
      'uniform vec2 uDir;',
      'out vec4 outColor;',
      'void main() {',
      '  float m = texture(uTex, vUv).r;',
      '  m = ' + op + '(m, texture(uTex, vUv + uDir).r);',
      '  m = ' + op + '(m, texture(uTex, vUv - uDir).r);',
      '  outColor = vec4(m, 0.0, 0.0, 1.0);',
      '}'
    ].join('\n');
  }

  var FRAG_DILATE = fragMorph('max');
  var FRAG_ERODE  = fragMorph('min');

  // Temporal smoothing, and the reason it is asymmetric.
  //
  // A single blend factor forces a choice between two bad outcomes: blend
  // slowly and the mask lags a moving head, clipping it; blend quickly and the
  // model's frame-to-frame noise goes straight through, so the blur boils.
  //
  // So the mask grows quickly and shrinks slowly. A pixel the model has just
  // decided is part of you is trusted almost immediately; one it has just
  // dropped is given several inferences to prove it. Motion is tracked without
  // the flicker, because flicker is overwhelmingly pixels dropping out for a
  // frame and coming straight back.
  //
  // One exception to "shrinks as fast as it grows" (HOLD_*): a pixel that was
  // CONFIDENTLY person (>= HOLD_FROM) and is dropped outright (< HOLD_TO) while
  // the camera's own picture has not changed there lets go slowly. Nothing in
  // the image moved, so nothing about the body did; the model flinched. A real
  // movement changes the picture under the pixel, which turns the hold off.
  var HOLD_FROM  = 0.9;
  var HOLD_TO    = 0.5;
  var HOLD_RATIO = 0.3;
  var FRAG_MASK_MIX = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uPrev;',
    'uniform sampler2D uNext;',
    'uniform sampler2D uCamNow;',
    'uniform sampler2D uCamPrev;',
    'uniform vec2 uCamTexel;',
    'uniform float uAlphaUp;',
    'uniform float uAlphaDown;',
    'uniform float uCut;',
    'uniform float uHold;',
    'out vec4 outColor;',
    'float luma(sampler2D t, vec2 uv) { return dot(texture(t, uv).rgb, vec3(0.2126, 0.7152, 0.0722)); }',
    'void main() {',
    '  float p = texture(uPrev, vUv).r;',
    '  float n = texture(uNext, vUv).r;',
    '  if (uCut > 0.0) n = smoothstep(uCut, uCut + ' + MASK_CUT_RAMP.toFixed(3) + ', n);',
    '  float a = (n > p) ? uAlphaUp : uAlphaDown;',
    '  if (uHold > 0.0 && p >= ' + HOLD_FROM.toFixed(2) + ' && n < ' + HOLD_TO.toFixed(2) + ') {',
    '    float d = 0.0;',
    '    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {',
    '      vec2 o = vec2(float(x), float(y)) * uCamTexel;',
    '      d += abs(luma(uCamNow, vUv + o) - luma(uCamPrev, vUv + o));',
    '    }',
    '    float still = 1.0 - smoothstep(0.02, 0.06, d / 9.0);',
    '    a *= mix(1.0, ' + HOLD_RATIO.toFixed(2) + ', still * uHold);',
    '  }',
    '  outColor = vec4(mix(p, n, a), 0.0, 0.0, 1.0);',
    '}'
  ].join('\n');

  // Holes. The model's mask is not always solid inside you: a pattern on a
  // shirt, a pair of glasses, a hand across the chest, a window's light on the
  // face can each pull a pocket of the mask down to 0-50% in the middle of the
  // body, and the room shows through it. Nothing about that is an edge, so
  // nothing downstream (dilate, feather, window) can win it back.
  //
  // A pocket is recognisable from the mask alone: it is ENCLOSED. From a
  // pixel that is below HOLE_PERSON, march outward in eight directions; if every
  // one of them meets person within HOLE_STEPS' last texel, the pixel is inside
  // the person, and it is raised to the mean of what it met. An edge pixel, a
  // gap between an arm and the body that opens to the room and the room itself
  // all have at least one direction that leaves the frame or the person without
  // meeting any, so they are left alone: it does not close the window between
  // a raised arm and the torso. Derived each inference from the blended state,
  // never written back to it.
  var HOLE_PERSON = 0.7;
  var HOLE_STEPS  = [1, 2, 3, 4, 6, 8, 11, 14];
  var FRAG_HOLE_FILL = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uTex;',
    'uniform vec2 uTexel;',
    'out vec4 outColor;',
    'const vec2 D[8] = vec2[8](vec2(1.0, 0.0), vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, -1.0),',
    '                         vec2(0.7071, 0.7071), vec2(-0.7071, 0.7071), vec2(0.7071, -0.7071), vec2(-0.7071, -0.7071));',
    'const float S[8] = float[8](' + HOLE_STEPS.map(function (v) { return v.toFixed(1); }).join(', ') + ');',
    'void main() {',
    '  float v = texture(uTex, vUv).r;',
    '  if (v >= ' + HOLE_PERSON.toFixed(2) + ') { outColor = vec4(v, 0.0, 0.0, 1.0); return; }',
    '  float acc = 0.0;',
    '  for (int d = 0; d < 8; d++) {',
    '    float hit = -1.0;',
    '    for (int k = 0; k < 8; k++) {',
    '      vec2 q = vUv + D[d] * S[k] * uTexel;',
    '      if (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 || q.y > 1.0) break;',
    '      float s = texture(uTex, q).r;',
    '      if (s >= ' + HOLE_PERSON.toFixed(2) + ') { hit = s; break; }',
    '    }',
    '    if (hit < 0.0) { outColor = vec4(v, 0.0, 0.0, 1.0); return; }',
    '    acc += hit;',
    '  }',
    '  outColor = vec4(max(v, acc / 8.0), 0.0, 0.0, 1.0);',
    '}'
  ].join('\n');

  // The empty-room reference: how much each pixel is NOT the room, per frame.
  //
  // refScore() in GLSL — same constants, same order — so the per-pixel answer
  // here and the CPU probe's "has the camera moved" answer cannot drift apart.
  // The camera is box-sampled (four bilinear taps, as FRAG_DOWNSAMPLE does)
  // into a buffer the reference's size, which averages away most of the sensor
  // noise that would otherwise make the edge shimmer — and the reference is
  // sampled through the same four taps, so both are equally soft. (It is also
  // already an average of REF_CAPTURE_FRAMES frames.)
  //
  // uGain is the exposure and white balance the camera has drifted by since the
  // capture, measured on the CPU over what the model calls room. The reference
  // is brought to the camera, not the other way round.
  //
  // Lightly blended with the previous frame's answer: a pixel-scale threshold
  // on a live camera flickers, and this costs one frame of lag at most.
  // Everything here stays in the mask's own convention (image rows top first,
  // sampled at vUv), so the composite samples it with `flip` like the mask.
  var INSIDE_GLSL = 'float inside(vec2 t) { return step(0.0, t.x) * step(t.x, 1.0) * step(0.0, t.y) * step(t.y, 1.0); }';

  function fragRefDiff() {
    function f(v) { return v.toFixed(4); }
    return [
      '#version 300 es',
      'precision mediump float;',
      'in vec2 vUv;',
      'uniform sampler2D uCam;',
      'uniform sampler2D uPlate;',
      'uniform sampler2D uPrev;',
      'uniform vec3 uGain;',
      'uniform vec2 uOff;',
      'uniform float uAlpha;',
      'uniform vec2 uShift;',
      'out vec4 outColor;',
      INSIDE_GLSL,
      'void main() {',
      '  vec3 c = texture(uCam, vUv + vec2(-uOff.x, -uOff.y)).rgb;',
      '  c += texture(uCam, vUv + vec2( uOff.x, -uOff.y)).rgb;',
      '  c += texture(uCam, vUv + vec2(-uOff.x,  uOff.y)).rgb;',
      '  c += texture(uCam, vUv + vec2( uOff.x,  uOff.y)).rgb;',
      '  c *= 0.25;',
      // The reference through the SAME four taps. Sampled once, it is sharper
      // than the box-filtered camera, and every edge in the room — a door
      // frame, a shelf — would read as "different" along its length.
      // The plate's alpha is how far it is trusted here: 1 everywhere for a
      // captured picture, per pixel for the learned one. Colour is averaged
      // weighted by it, so a pixel not yet learned cannot bleed black in.
      // uShift: the plate's pixel p is the camera's p + uShift (0 for a
      // still camera and for a captured picture).
      '  vec2 pv0 = vUv - uShift;',
      '  vec2 t = pv0 + vec2(-uOff.x, -uOff.y); float w = inside(t); vec4 q = texture(uPlate, t);',
      '  vec4 acc = vec4(q.rgb * q.a * w, q.a * w);',
      '  t = pv0 + vec2( uOff.x, -uOff.y); w = inside(t); q = texture(uPlate, t); acc += vec4(q.rgb * q.a * w, q.a * w);',
      '  t = pv0 + vec2(-uOff.x,  uOff.y); w = inside(t); q = texture(uPlate, t); acc += vec4(q.rgb * q.a * w, q.a * w);',
      '  t = pv0 + vec2( uOff.x,  uOff.y); w = inside(t); q = texture(uPlate, t); acc += vec4(q.rgb * q.a * w, q.a * w);',
      '  vec3 p = clamp(acc.rgb / max(acc.a, 0.001) * uGain, 0.0, 1.0);',
      '  float trust = smoothstep(' + f(LEARN_TRUST_LO) + ', ' + f(LEARN_TRUST_HI) + ', acc.a * 0.25);',
      '  vec3 Y = vec3(0.2126, 0.7152, 0.0722);',
      '  float yc = dot(c, Y);',
      '  float yp = dot(p, Y);',
      '  float lum = abs(yc - yp) / max(max(yc, yp), 0.08);',
      '  vec3 cc = c / max(c.r + c.g + c.b, 0.03);',
      '  vec3 pc = p / max(p.r + p.g + p.b, 0.03);',
      '  float chroma = length(cc - pc) * 4.0 * smoothstep(0.04, 0.15, max(yc, yp));',
      '  float score = max(chroma, lum * 0.7);',
      '  float d = smoothstep(' + f(REF_SCORE_LO) + ', ' + f(REF_SCORE_HI) + ', score);',
      '  d = smoothstep(' + f(REF_HARDEN_LO) + ', ' + f(REF_HARDEN_HI) + ', d);',
      // Nothing known here: the reference has no opinion and takes nothing away.
      '  d = mix(1.0, d, trust);',
      '  float prev = texture(uPrev, vUv).r;',
      '  outColor = vec4(mix(prev, d, uAlpha), 0.0, 0.0, 1.0);',
      '}'
    ].join('\n');
  }

  var FRAG_REF_DIFF = fragRefDiff();

  // The room, learned from what never moves. Ping-pong RGBA at the reference's
  // size: rgb is the learned picture, alpha how far it is trusted (0 = never
  // seen). Per pixel and frame:
  //   - the model's band round you (uMask, the dilated mask — it reaches past
  //     you): frozen, nothing learned and nothing forgotten. This is the band
  //     the reference exists to decide, so the room learned behind it must
  //     survive you stepping in front of it;
  //   - deep inside you (uCore, the same eroded core the composite protects):
  //     trust collapses, so a limb the model missed for a while and learned as
  //     wall is forgotten once the model finds it;
  //   - room and still (same score as the reference, so "still" and "the
  //     same" cannot disagree): trust climbs, and the picture follows slowly;
  //   - room and changed: trust falls fast, and once it is nearly gone the
  //     pixel is re-seeded from the camera. A moved camera therefore forgets
  //     itself within a second, and a curtain or a passer-by never gets in.
  // One bilinear tap of the camera, not the reference's four: the consumer
  // box-samples the learned picture itself, and softening it twice would make
  // every edge in the room read as "different". uGo is 0 until the model has
  // produced a mask, so the first frames cannot learn you.
  // Re-sample the learned picture onto the current view (see MOTION_REANCHOR):
  // the new pixel p is the old one at p - uShift, and nothing outside it.
  var FRAG_REF_SHIFT = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uSrc;',
    'uniform vec2 uShift;',
    'out vec4 outColor;',
    INSIDE_GLSL,
    'void main() {',
    '  vec2 t = vUv - uShift;',
    '  vec4 q = texture(uSrc, t);',
    '  outColor = vec4(q.rgb, q.a * inside(t));',
    '}'
  ].join('\n');

  var FRAG_REF_LEARN = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uCam;',
    'uniform sampler2D uPrev;',
    'uniform sampler2D uMask;',
    'uniform sampler2D uCore;',
    'uniform float uGo;',
    'uniform vec2 uShift;',
    'out vec4 outColor;',
    INSIDE_GLSL,
    'void main() {',
    // The camera pixel this plate pixel is looking at, and whether the camera
    // sees it at all.
    '  vec2 cv = vUv + uShift;',
    '  float vis = inside(cv);',
    '  vec3 c = texture(uCam, cv).rgb;',
    '  vec4 pv = texture(uPrev, vUv);',
    '  float room = uGo * vis * (1.0 - smoothstep(0.03, 0.15, texture(uMask, cv).r));',
    '  vec3 Y = vec3(0.2126, 0.7152, 0.0722);',
    '  float yc = dot(c, Y), yp = dot(pv.rgb, Y);',
    '  float lum = abs(yc - yp) / max(max(yc, yp), 0.08);',
    '  vec3 cc = c / max(c.r + c.g + c.b, 0.03);',
    '  vec3 pc = pv.rgb / max(pv.r + pv.g + pv.b, 0.03);',
    '  float chroma = length(cc - pc) * 4.0 * smoothstep(0.04, 0.15, max(yc, yp));',
    '  float score = max(chroma, lum * 0.7);',
    '  float still = 1.0 - smoothstep(' + LEARN_STABLE_LO.toFixed(3) + ', ' + LEARN_STABLE_HI.toFixed(3) + ', score);',
    '  float conf = pv.a;',
    '  bool unseen = conf < 0.004;',
    '  conf += ' + LEARN_UP.toFixed(5) + ' * still * room - ' + LEARN_DOWN.toFixed(5) + ' * (1.0 - still) * room;',
    '  conf *= mix(1.0, 0.6, smoothstep(' + REF_CORE_LO.toFixed(2) + ', ' + REF_CORE_HI.toFixed(2) + ', texture(uCore, cv).r) * vis);',
    '  conf = clamp(conf, 0.0, 1.0);',
    '  vec3 plate = pv.rgb;',
    // Follow the camera: at once where nothing is known or trust is nearly
    // gone, slowly where the pixel is still.
    '  float follow = (unseen || conf < 0.08) ? 1.0 : ' + LEARN_RATE.toFixed(5) + ' * still;',
    '  plate = mix(plate, c, follow * room);',
    // A pixel that has just been seeded starts above the "unseen" line.
    '  if (room > 0.5 && conf < 0.008) conf = 0.008;',
    '  outColor = vec4(plate, conf);',
    '}'
  ].join('\n');

  // The segmentation diagnostic's one program (compiled only while the panel
  // is open). Everything is in the mask's own convention, rows top first,
  // sampled at `flip` exactly as FRAG_COMPOSITE samples them, so a pane shows
  // the orientation the composite really uses.
  //   uKind 0: a camera-like RGBA texture, filtered;
  //   uKind 1: a mask, grey, read with texelFetch so each model texel is a
  //            visible square — no interpolation between the data and the eye;
  //   uKind 2: the same, on a heat ramp (the stability map).
  // uTint paints the composite's own smoothstep window (uBand) red on a mask:
  // those are the values that survive as a partial, visible background.
  var FRAG_DIAG = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uTex;',
    'uniform float uKind;',
    'uniform float uTint;',
    'uniform vec2 uBand;',
    'out vec4 outColor;',
    'void main() {',
    '  vec2 flip = vec2(vUv.x, 1.0 - vUv.y);',
    '  if (uKind < 0.5) { outColor = vec4(texture(uTex, flip).rgb, 1.0); return; }',
    '  ivec2 sz = textureSize(uTex, 0);',
    '  ivec2 p = clamp(ivec2(flip * vec2(sz)), ivec2(0), sz - ivec2(1));',
    '  float v = texelFetch(uTex, p, 0).r;',
    '  vec3 c = vec3(v);',
    '  if (uKind > 1.5) c = vec3(clamp(v * 2.0, 0.0, 1.0), clamp(v * 2.0 - 1.0, 0.0, 1.0), 0.0);',
    '  if (uTint > 0.5 && uKind < 1.5 && v > uBand.x && v < uBand.y) c = mix(c, vec3(1.0, 0.15, 0.15), 0.5);',
    '  outColor = vec4(c, 1.0);',
    '}'
  ].join('\n');

  // uBgMode picks the background: 0 the blurred camera, 1 an image, 2 a scene.
  // uBgXform packs a cover-fit for the background image: xy scale, zw offset.
  // uEdge packs the smoothstep window the feathered mask is mapped through.
  //
  // A scene brings three more things, all read from uSoft — the finished mask,
  // shrunk to 64 wide and blurred wide (see buildSoft()):
  //   * your shadow: uSoft sampled toward the light (uShadowOff), darkening the
  //     scene by uShadow.x where the scene's alpha says the surface is near
  //     enough to take one — the wall behind you, never the distant hills;
  //   * a contact shadow (uShadow.y), uSoft sampled where you are: the faint
  //     darkening of a wall right behind a person, whatever the light;
  //   * the light wrap: the scene's light, from a coarse mip level of the
  //     small buffer it is drawn into (uSceneEnv), spilling onto the edge of
  //     your silhouette (uWrap). Screen-blended in linear light, so it only
  //     ever adds light — a neon sign tints your shoulder, a dark wall never
  //     dirties it.
  // uScene itself is the scene resolved at the camera's size (see
  // resolveScene()). Both are rendered in GL orientation, so they are sampled
  // at vUv, not at the flipped coordinate the camera needs.
  //
  // uKeyOut turns the same program into the keyed stream's frame (see
  // keyedTrack()): the person over the flat key colour, with the marker zones.
  // The same program on purpose — the keyed alpha must be EXACTLY the
  // composite's `m`, smoothstep and reference included, and a second program
  // computing it would drift from this one the first time either was tuned.
  // It takes the camera colour before the light wrap: the receiver wraps with
  // its own scene's light, and a frame wrapped here would be wrapped twice.
  // uZone is the marker zone's side in UV, (Z / width, Z / height).
  var FRAG_COMPOSITE = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uSharp;',
    'uniform sampler2D uBlur;',
    'uniform sampler2D uImage;',
    'uniform sampler2D uMask;',
    'uniform float uBgMode;',
    'uniform vec4 uBgXform;',
    'uniform vec2 uEdge;',
    'uniform sampler2D uRef;',
    'uniform sampler2D uCore;',
    'uniform float uRefOn;',
    'uniform sampler2D uScene;',
    'uniform sampler2D uSceneEnv;',
    'uniform sampler2D uSoft;',
    'uniform vec2 uShadowOff;',
    'uniform vec2 uShadow;',
    'uniform float uWrap;',
    'uniform float uKeyOut;',
    'uniform vec2 uZone;',
    'uniform float uTiltOn;',
    'uniform highp uint uTiltBits;',
    'uniform float uDecon;',
    'uniform float uHair;',
    'uniform float uMotion;',
    'uniform float uLinear;',
    'uniform sampler2D uFg;',
    'uniform float uFgOn;',
    'uniform sampler2D uSilP;',
    'uniform sampler2D uSilC;',
    'uniform float uSil;',
    'uniform float uSilStrength;',
    'uniform vec4 uBody;',
    'uniform float uBodyOn;',
    // Segmentation diagnostic only (see "The segmentation diagnostic"): 1
    // prints the matte `m` this shader is about to mix with, as grey. Always 0
    // in normal use, which makes the branch below dead.
    'uniform float uDbg;',
    'out vec4 outColor;',
    FILM_GLSL,
    LIGHT_GLSL,
    'void main() {',
    '  vec2 flip = vec2(vUv.x, 1.0 - vUv.y);',
    '  vec3 sharp = texture(uSharp, flip).rgb;',
    // Wide, and biased low on purpose. Wide because a narrow window turns the
    // feather back into the hard cutout it was meant to soften — it maps almost
    // the whole gradient to 0 or 1 and keeps only a sliver as a transition.
    // Biased low because the confidence mask is not a clean 0/1 field: it falls
    // off gradually at the subject, and a window centred on 0.5 cuts inside the
    // face rather than outside it. Better to keep a sliver of background sharp
    // than to blur somebody's ear off. See MASK_EDGE_LO / MASK_EDGE_HI.
    // While you move, the mask lags the picture by a frame or two and its edge
    // crawls; a wider window hides that, and a held pose gets the sharp edge back.
    '  float mw = uMotion * ' + EDGE_MOTION_SOFTEN.toFixed(3) + ';',
    '  float m = smoothstep(uEdge.x - mw, uEdge.y + mw, texture(uMask, flip).r);',
    // The empty-room reference, when there is one. `m` is the model's band —
    // dilated, so it reaches past you — and the reference only ever takes
    // away from it: outside the band it is never asked, so a shadow across
    // the room cannot be cut in. `core` is where the model is sure on its own
    // (the blended mask, eroded — see REF_CORE_ERODE), and there the reference
    // is not asked either, so a shirt the colour of the wall cannot be cut out.
    // uRefOn eases between the two answers, so a reference that goes stale
    // fades out rather than snapping.
    '  if (uRefOn > 0.001) {',
    '    float core = smoothstep(' + REF_CORE_LO.toFixed(4) + ', ' + REF_CORE_HI.toFixed(4) +
      ', texture(uCore, flip).r);',
    '    float d = texture(uRef, flip).r;',
    '    m = mix(m, m * max(d, core), uRefOn);',
    '  }',
    // Edge refinement guided by the camera's own picture. The mask is small, so
    // its edge is round where hair and shoulders are not. In the band only,
    // each pixel takes the matte of its neighbours that LOOK like it (a joint
    // bilateral filter): a strand the model missed but whose colour matches the
    // person's is pulled in, and the wall between strands is not. Not true
    // matting — it does not estimate partly transparent strands, only snaps the
    // edge to the picture. Runs before the keyed branch, so it reaches both.
    '  if (uHair > 0.0 && m > 0.03 && m < 0.97) {',
    '    vec2 ht = ' + HAIR_REACH.toFixed(2) + ' / vec2(textureSize(uMask, 0));',
    '    float acc = m, wsum = 1.0;',
    '    for (int i = 0; i < 8; i++) {',
    '      float ha = float(i) * 0.7853982;',
    '      vec2 hp = flip + vec2(cos(ha), sin(ha)) * ht;',
    '      vec3 dc = texture(uSharp, hp).rgb - sharp;',
    '      float hw = exp(-dot(dc, dc) * ' + HAIR_SIGMA.toFixed(1) + ');',
    '      acc += smoothstep(uEdge.x, uEdge.y, texture(uMask, hp).r) * hw;',
    '      wsum += hw;',
    '    }',
    '    m = mix(m, acc / wsum, uHair);',
    '  }',
    // The silhouette prior, when there is one: in the band only (never inside
    // the eroded core), a pixel whose colour the person has and the room has
    // not is kept or given back where the person usually is; one the room has
    // and the person has not is taken away. Neutral colours (both have them)
    // change nothing. After the hair filter (which would pull a taken-away pixel back towards its model-confident neighbours) and before the keyed branch, like everything here.
    '  if (uSil > 0.5) {',
    '    float sCore = smoothstep(' + REF_CORE_LO.toFixed(4) + ', ' + REF_CORE_HI.toFixed(4) +
      ', texture(uCore, flip).r);',
    '    vec3 sc = clamp(texture(uSharp, flip).rgb, 0.0, 0.999);',
    '    ivec3 qb = ivec3(sc * 8.0);',
    '    vec3 lc = texelFetch(uSilC, ivec2(qb.r + 8 * qb.g + 64 * qb.b, 0), 0).rgb;',
    '    float want = smoothstep(0.20, 0.55, lc.r);',
    '    float sp = texture(uSilP, flip).r;',
    // Taking away needs the ROOM to be known to have this colour (lc.g), not
    // merely the person not to have been seen with it: a shirt the model only
    // half-found would otherwise read as "not you". And never where the person
    // habitually is.
    '    float keep = 1.0 - smoothstep(0.40, 0.80, sp);',
    '    m = m * mix(1.0, want, lc.g * (1.0 - sCore) * keep * uSilStrength);',
    // Giving back needs the PERSON to be known to have this colour (lc.b).
    '    m = max(m, want * smoothstep(0.30, 0.70, sp) * lc.b * (1.0 - sCore) * 0.9);',
    // A head implies a body (see bodyShape()): under a found head, anything
    // that is not a colour the room is known to have is the torso.
    '    if (uBodyOn > 0.5) {',
    '      float yn = uBody.y + uBody.w * 0.95;',
    '      float ys = uBody.y + uBody.w * 1.45;',
    '      float bt = smoothstep(yn, ys, flip.y);',
    '      float bw = mix(' + BODY_NECK.toFixed(2) + ', ' + BODY_SHOULDER.toFixed(2) + ', bt) * uBody.z;',
    '      float bs = step(yn, flip.y) * (1.0 - smoothstep(bw * 0.8, bw * 1.1, abs(flip.x - uBody.x)));',
    '      m = max(m, bs * (1.0 - lc.g) * step(0.01, uSilStrength));',
    '    }',
    '  }',
    '  if (uDbg > 0.5) { outColor = vec4(vec3(m), 1.0); return; }',
    // The keyed frame. In flip space the top of the picture is y = 0, so the
    // zones are the two top corners there. Nothing of the scene, the shadow
    // or the wrap is drawn: the receiver draws all three itself.
    '  if (uKeyOut > 0.5) {',
    '    vec3 key = vec3(' + KEY_COLOR.map(function (c) { return (c / 255).toFixed(1); }).join(', ') + ');',
    '    m = smoothstep(' + KEY_MATTE_EDGE[0].toFixed(4) + ', ' + KEY_MATTE_EDGE[1].toFixed(4) + ', m);',
    '    if (m < ' + KEY_ALPHA_FLOOR.toFixed(4) + ') m = 0.0;',
    '    bool top = flip.y < uZone.y;',
    '    bool tl = top && flip.x < uZone.x;',
    '    bool tr = top && flip.x > 1.0 - uZone.x;',
    '    vec3 o = (tl || tr) ? key : mix(key, sharp, m);',
    // The tilt strip: 32 cells between the zones, bit i of uTiltBits, white
    // for 1. Drawn over the person — the receiver reserves it.
    '    if (uTiltOn > 0.5 && flip.y < uZone.y * ' + KEY_TILT.rows.toFixed(2) + ' && flip.x > uZone.x && flip.x < 1.0 - uZone.x) {',
    '      float cell = floor((flip.x - uZone.x) / (1.0 - 2.0 * uZone.x) * ' + KEY_TILT.cells.toFixed(1) + ');',
    '      cell = min(cell, ' + (KEY_TILT.cells - 1).toFixed(1) + ');',
    '      o = vec3(float((uTiltBits >> uint(cell)) & 1u));',
    '    }',
    '    if (tr) {',
    '      vec2 q = vec2(flip.x - (1.0 - uZone.x), flip.y) / uZone - 0.5;',
    '      if (max(abs(q.x), abs(q.y)) < ' + (KEY_MARKER.patch / 2).toFixed(4) + ') o = vec3(0.0);',
    '    }',
    '    outColor = vec4(o, 1.0);',
    '    return;',
    '  }',
    // Edge colour decontamination. A pixel in the matte's band is part person,
    // part the room behind them, and over a different background the room's
    // share shows as a halo. Where the band is, pull the pixel's colour toward
    // the person's own colour a little way inside (found along the matte's
    // gradient), by how much of the pixel is the old room: the colour it
    // would have had with no room behind it. Never run for the keyed frame
    // (returned above), and never for the blur, whose background IS the room.
    // Pure person pixels are not touched: their t below is 1.
    '  if (uDecon > 0.0 && uBgMode > 0.5 && m > 0.02 && m < 0.98) {',
    '    vec2 mt = 1.0 / vec2(textureSize(uMask, 0));',
    '    vec2 g = vec2(texture(uMask, flip + vec2(mt.x * 2.0, 0.0)).r - texture(uMask, flip - vec2(mt.x * 2.0, 0.0)).r,',
    '                  texture(uMask, flip + vec2(0.0, mt.y * 2.0)).r - texture(uMask, flip - vec2(0.0, mt.y * 2.0)).r);',
    '    float gl2 = length(g);',
    '    if (gl2 > 0.004) {',
    '      vec2 dir = g / gl2 * mt;',
    '      vec3 fg = vec3(0.0); float fw = 0.0;',
    '      vec3 bk = vec3(0.0); float bw = 0.0;',
    '      for (int i = 1; i <= 4; i++) {',
    '        float k = float(i) * ' + DECON_STEP.toFixed(1) + ';',
    '        vec2 pi = flip + dir * k;',
    '        vec2 po = flip - dir * k;',
    '        float mi = smoothstep(uEdge.x, uEdge.y, texture(uMask, pi).r);',
    '        float mo = smoothstep(uEdge.x, uEdge.y, texture(uMask, po).r);',
    '        float wi = smoothstep(0.9, 1.0, mi);',
    '        float wo = 1.0 - smoothstep(0.0, 0.1, mo);',
    '        fg += texture(uSharp, pi).rgb * wi; fw += wi;',
    '        bk += texture(uSharp, po).rgb * wo; bw += wo;',
    '      }',
    '      if (fw > 0.5 && bw > 0.5) {',
    '        fg /= fw; bk /= bw;',
    '        vec3 d = fg - bk;',
    '        float dd = dot(d, d);',
    '        if (dd > 0.004) {',
    '          float t = clamp(dot(sharp - bk, d) / dd, 0.0, 1.0);',
    '          float band = clamp(6.0 * m * (1.0 - m), 0.0, 1.0);',
    '          sharp = mix(sharp, fg, (1.0 - t) * band * uDecon);',
    '        }',
    '      }',
    '    }',
    '  }',
    // A matting model's own estimate of the person's colour (RVM's fgr), in
    // the band where the camera pixel is part room: the colour the pixel would
    // have with nothing behind it, so the new background is mixed with the
    // person alone. Only where the matte is partial; never for the blur.
    '  if (uFgOn > 0.5 && uBgMode > 0.5 && m > 0.0 && m < 1.0) {',
    '    sharp = mix(sharp, texture(uFg, flip).rgb, 1.0 - smoothstep(0.75, 1.0, m));',
    '  }',
    '  vec3 bg;',
    '  float soft = 0.0;',
    '  if (uBgMode > 1.5) {',
    '    vec4 sc = texture(uScene, vUv);',
    '    soft = texture(uSoft, flip).r;',
    '    float thrown = texture(uSoft, flip + uShadowOff).r;',
    '    float shade = clamp(thrown * uShadow.x + soft * uShadow.y, 0.0, 0.85);',
    '    bg = sceneFilm(softFocus(sc.rgb, vUv, soft, sc.a) * (1.0 - sc.a * shade), vUv);',
    '  } else if (uBgMode > 0.5) {',
    '    vec2 uv = clamp(flip * uBgXform.xy + uBgXform.zw, 0.0, 1.0);',
    '    bg = texture(uImage, uv).rgb;',
    '  } else {',
    '    bg = texture(uBlur, flip).rgb;',
    '  }',
    '  if (uBgMode > 1.5 && uWrap > 0.0) sharp = sceneLight(sharp, flip, vUv, soft);',
    // uLinear: mix in (approximately, gamma 2) linear light, the way a lens
    // mixed the person and the room in the first place. Off = the sRGB mix.
    '  if (uLinear > 0.5) outColor = vec4(sqrt(mix(bg * bg, sharp * sharp, m)), 1.0);',
    '  else outColor = vec4(mix(bg, sharp, m), 1.0);',
    '}'
  ].join('\n');

  // --- the receiving end's shaders --------------------------------------------
  //
  // Is this frame keyed? Asked of every frame, by the shader itself, from a
  // handful of taps in the two zones — so a peer that swaps back to the
  // composite (or never left it) is passed through untouched on the very frame
  // it arrives, and the tile's srcObject never has to change.
  //
  // Two strengths of the question. The STRICT one wants the whole pattern:
  // the top-left zone key-like, the top-right ring key-like and its patch
  // dark. That is what a receiver asks while it has no reason to expect keyed
  // frames, so an ordinary picture with a green top-left corner is never cut
  // up. The RELAXED one, asked while this receiver has acked keyed frames or
  // has just seen one, wants only the top-left zone key-like and the patch
  // not key-like: on a starved link the patch's chroma converges frames after
  // the flat green does, and the strict test would pass those frames through
  // — as a full-screen green flash.
  //
  // `kd` is the key colour as it decoded (limited-range YUV, a matrix mismatch
  // and 4:2:0 all move it off pure green), averaged over the top-left taps.
  // Everything is in image coordinates: x right, y DOWN, as the camera
  // texture's rows are stored.
  function keyDetectGlsl() {
    function tap(side, p) {
      var f = function (i) { return ((i + 0.5) / KEY_TAP_GRID).toFixed(4); };
      return 'zoneTap(' + side + ', vec2(' + f(p[0]) + ', ' + f(p[1]) + '))';
    }
    var src = [
      'uniform float uTiltStrip;',
      'float keyE(vec3 x) { return x.g - max(x.r, x.b); }',
      'bool keyLike(vec3 x) { return x.g > 0.75 && x.r < 0.25 && x.b < 0.25; }',
      'vec3 zoneTap(float side, vec2 f) {',
      '  vec2 o = vec2(side > 0.5 ? 1.0 - uZone.x : 0.0, 0.0);',
      '  return texture(uCam, o + f * uZone).rgb;',
      '}',
      'vec4 keyDetect() {',
      '  vec3 kd = vec3(0.0);',
      '  vec3 t;',
      '  bool tl = true;'
    ];
    KEY_TAPS.tl.forEach(function (p) {
      src.push('  t = ' + tap('0.0', p) + '; tl = tl && keyLike(t); kd += t;');
    });
    src.push('  kd /= ' + KEY_TAPS.tl.length.toFixed(1) + ';');
    src.push('  vec3 p = (' + KEY_TAPS.patch.map(function (p) { return tap('1.0', p); }).join(' + ') +
             ') / ' + KEY_TAPS.patch.length.toFixed(1) + ';');
    src.push('  bool keyed;');
    src.push('  if (uExpectKeyed > 0.5 || uKeyedRecently > 0.5) {');
    src.push('    keyed = tl && keyE(p) < 0.35;');
    src.push('  } else {');
    src.push('    bool ring = true;');
    KEY_TAPS.ring.forEach(function (p) {
      src.push('    ring = ring && keyLike(' + tap('1.0', p) + ');');
    });
    src.push('    keyed = tl && ring && max(p.r, max(p.g, p.b)) < 0.25;');
    src.push('  }');
    src.push('  return vec4(kd, keyed ? 1.0 : 0.0);');
    src.push('}');
    // The raw key alpha: how far a pixel is from the key, as a share of how
    // far the key is from grey. 1 - e(c)/e(K): the composite's own m times
    // (1 - e(camera)), which is why a reddish face reaches 1 early and a
    // greenish one never does.
    src.push('float keyA0(vec3 c, vec3 kd) { return 1.0 - keyE(c) / max(keyE(kd), 0.3); }');
    // The low end is the sender's own floor (and codec noise in the flat
    // field), the top end the saturation; between them the alpha is taken as
    // it is. See KEYIN_SATURATE.
    src.push('float keyRamp(float a) { return a < ' + KEY_ALPHA_FLOOR.toFixed(4) + ' ? 0.0 : (a > ' +
             KEYIN_SATURATE.toFixed(4) + ' ? 1.0 : a); }');
    // The two corner zones, and — when the sender's offer says it draws one —
    // the tilt strip between them.
    src.push('bool inZone(vec2 q) {');
    src.push('  if (q.y < uZone.y && (q.x < uZone.x || q.x > 1.0 - uZone.x)) return true;');
    src.push('  return uTiltStrip > 0.5 && q.y < uZone.y * ' + KEY_TILT.rows.toFixed(2) +
             ' && q.x > uZone.x && q.x < 1.0 - uZone.x;');
    src.push('}');
    return src;
  }

  // The key-in's own matte, at the mask's working size, every frame. Two
  // channels:
  //   r: the key alpha, box-averaged over the destination texel — what the
  //      soft mask (and so the shadow and the light wrap's rim) is built from,
  //      exactly as the sender builds its soft mask from its finished mask;
  //   g: the LOWEST raw alpha within KEYIN_BAND_REACH — "is there background
  //      near here". The composite uses it to tell the edge band, where the
  //      edgeE correction applies, from the inside of the person, where the
  //      alpha is simply 1.
  // Its rows stay in the camera's order (top first), so the composite samples
  // it at `flip` like the sender's mask.
  var FRAG_KEY_MASK = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uCam;',
    'uniform vec2 uZone;',
    'uniform float uExpectKeyed;',
    'uniform float uKeyedRecently;',
    'uniform vec2 uOff;',
    'uniform vec2 uReach;',
    'out vec4 outColor;'
  ].concat(keyDetectGlsl(), [
    'void main() {',
    '  vec4 det = keyDetect();',
    '  if (det.a < 0.5) { outColor = vec4(0.0, 0.0, 0.0, 1.0); return; }',
    '  vec2 q = vUv;',
    '  vec3 kd = det.rgb;',
    '  float a = keyRamp(clamp(keyA0(texture(uCam, q + vec2(-uOff.x, -uOff.y)).rgb, kd), 0.0, 1.0));',
    '  a += keyRamp(clamp(keyA0(texture(uCam, q + vec2( uOff.x, -uOff.y)).rgb, kd), 0.0, 1.0));',
    '  a += keyRamp(clamp(keyA0(texture(uCam, q + vec2(-uOff.x,  uOff.y)).rgb, kd), 0.0, 1.0));',
    '  a += keyRamp(clamp(keyA0(texture(uCam, q + vec2( uOff.x,  uOff.y)).rgb, kd), 0.0, 1.0));',
    '  a *= 0.25;',
    '  float near = keyA0(texture(uCam, q).rgb, kd);',
    '  for (int i = 0; i < 8; i++) {',
    '    float ang = float(i) * 0.7853982;',
    '    near = min(near, keyA0(texture(uCam, q + vec2(cos(ang), sin(ang)) * uReach).rgb, kd));',
    '  }',
    '  if (inZone(q)) { a = 0.0; near = 0.0; }',
    '  outColor = vec4(a, clamp(near, 0.0, 1.0), 0.0, 1.0);',
    '}'
  ]).join('\n');

  // The key-in composite: the incoming frame `c`, cut out and put over this
  // device's own render of the sender's scene.
  //
  // a0 is the raw key alpha. In the edge band it is divided by (1 - edgeE),
  // edgeE being the sender's own measure of how green its edge pixels are
  // (the median e(camera) over its band, <= 0): a face is redder than green,
  // so its a0 runs ahead of the true m by exactly that factor, and the
  // correction brings it back. Inside the person the alpha is 1 — the frame's
  // pixel, untouched.
  //
  // Then `c + (bg - kd)(1 - a)`, which is mix(bg, S, a) for the subject's own
  // colour S without ever computing S as a clamped number: a pixel that is
  // 70% person keeps the encoder's own rounding rather than having it
  // amplified by a division. S is only computed for the two things that need
  // it — taking the leftover key out of a partly keyed pixel (the despill,
  // only where a0 < 1) and the light wrap, the scene's light on your outline,
  // done as FRAG_COMPOSITE does it — and enters as a correction weighted by a.
  //
  // Passthrough, when the frame is not keyed, is the input unchanged. The
  // scene is still sampled (and drawn) in passthrough: its history stays warm
  // and what the receiver pays is what it will pay once keyed frames arrive.
  var FRAG_KEYIN = [
    '#version 300 es',
    'precision mediump float;',
    'in vec2 vUv;',
    'uniform sampler2D uCam;',
    'uniform sampler2D uMask;',
    'uniform sampler2D uScene;',
    'uniform sampler2D uSceneEnv;',
    'uniform sampler2D uSoft;',
    'uniform vec2 uZone;',
    'uniform float uExpectKeyed;',
    'uniform float uKeyedRecently;',
    'uniform float uEdgeE;',
    'uniform vec2 uShadowOff;',
    'uniform vec2 uShadow;',
    'uniform float uWrap;',
    'uniform float uHasScene;',
    'uniform vec3 uFlat;',
    'uniform vec2 uFit;',
    'out vec4 outColor;',
    FILM_GLSL,
    LIGHT_GLSL
  ].concat(keyDetectGlsl(), [
    'void main() {',
    // The output may be bigger than the picture (see setStageAspect): the
    // picture sits whole in the middle and the scene fills what is left.
    '  vec2 pq = (vUv - 0.5) * uFit + 0.5;',
    '  bool outside = pq.x < 0.0 || pq.x > 1.0 || pq.y < 0.0 || pq.y > 1.0;',
    '  vec2 flip = vec2(clamp(pq.x, 0.0, 1.0), 1.0 - clamp(pq.y, 0.0, 1.0));',
    '  vec3 c = texture(uCam, flip).rgb;',
    '  vec3 bg = uFlat;',
    '  float soft = 0.0;',
    '  if (uHasScene > 0.5) {',
    '    vec4 sc = texture(uScene, vUv);',
    '    soft = texture(uSoft, flip).r;',
    '    float thrown = texture(uSoft, flip + uShadowOff).r;',
    '    float shade = clamp(thrown * uShadow.x + soft * uShadow.y, 0.0, 0.85);',
    '    bg = sceneFilm(softFocus(sc.rgb, vUv, soft, sc.a) * (1.0 - sc.a * shade), vUv);',
    '  }',
    '  if (outside) { outColor = vec4(bg, 1.0); return; }',
    '  vec4 det = keyDetect();',
    '  if (det.a < 0.5) { outColor = vec4(c, 1.0); return; }',
    '  if (inZone(flip)) { outColor = vec4(bg, 1.0); return; }',
    '  vec3 kd = det.rgb;',
    '  float a0 = keyA0(c, kd);',
    '  float near = texture(uMask, flip).g;',
    '  float a = near < ' + KEYIN_BAND_A0.toFixed(4) + ' ? clamp(a0 / (1.0 - uEdgeE), 0.0, 1.0) : 1.0;',
    '  a = keyRamp(a);',
    '  vec3 S = (c - kd * (1.0 - a)) / max(a, 1.0 / 255.0);',
    // In the edge band all green above red and blue goes, whatever a0 says: a
    // sender that withholds keying for a green subject never gets here, so
    // nothing real is lost, and a lime rim is.
    '  float spillW = near < ' + KEYIN_BAND_A0.toFixed(4) + ' ? 1.0 : clamp((1.0 - a0) * ' + KEYIN_DESPILL.toFixed(2) + ', 0.0, 1.0);',
    '  float spill = max(0.0, S.g - max(S.r, S.b)) * spillW;',
    '  vec3 F = clamp(S - vec3(0.0, spill, 0.0), 0.0, 1.0);',
    '  vec3 lit = F;',
    '  if (uHasScene > 0.5 && uWrap > 0.0) lit = sceneLight(F, flip, vUv, soft);',
    '  vec3 o = c + (bg - kd) * (1.0 - a) + a * (lit - F - vec3(0.0, spill, 0.0));',
    '  outColor = vec4(clamp(o, 0.0, 1.0), 1.0);',
    '}'
  ]).join('\n');

  function compile(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      var log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('shader compile failed: ' + log);
    }
    return sh;
  }

  function program(gl, fragSrc) {
    var p = gl.createProgram();
    var vs = compile(gl, gl.VERTEX_SHADER, VERT);
    var fs = compile(gl, gl.FRAGMENT_SHADER, fragSrc);
    gl.attachShader(p, vs); gl.attachShader(p, fs);
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      var log = gl.getProgramInfoLog(p);
      gl.deleteProgram(p);
      throw new Error('program link failed: ' + log);
    }
    return p;
  }

  var _uCache = new WeakMap();

  function uloc(gl, prog, name) {
    var m = _uCache.get(prog);
    if (!m) { m = {}; _uCache.set(prog, m); }
    if (!(name in m)) m[name] = gl.getUniformLocation(prog, name);
    return m[name];
  }

  function texture(gl, w, h, internal, format, type) {
    var t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (w && h) gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    return t;
  }

  function framebuffer(gl, tex) {
    var fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return fb;
  }

  // One triangle that covers the viewport, which every pass draws. Stored as
  // `quad` and `vao` on whatever owns the context.
  function fullScreenTriangle(gl, owner) {
    owner.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, owner.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    owner.vao = gl.createVertexArray();
    gl.bindVertexArray(owner.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  // An off-DOM <video> playing a stream, for a pipeline to read frames from.
  function hiddenVideo(stream) {
    var v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.autoplay = true;
    v.setAttribute('playsinline', '');
    v.srcObject = stream;
    return v;
  }

  // Point such a <video> at another stream. Never a bare srcObject switch,
  // because of a Chromium crash (seen in 141): while a frame callback runs,
  // asking for the next one has Chromium look for that frame at the next
  // rendering step — and if the source was switched in the same task, it
  // looks at the NEW player. A player that has not shown its first frame has
  // none to describe; with a callback registered it dereferences null and the
  // whole tab dies. Whether that callback was asked for before the switch or
  // just after makes no difference, only that one is registered before the
  // new stream's first frame. Here one is registered nearly always
  // (onFrame() asks for the next one first), and that task is exactly where
  // main.js swaps a source: in the promise a frame callback has just
  // resolved, which is where a key-in handle is first given its stream.
  // So `cancel` takes the pending callback away before the switch and must
  // also hold the loop off — nothing may ask for a frame meanwhile, not even
  // the frame loop's own pump() — and `rearm` lets it go only once the new
  // stream has put up a picture: videoWidth is read from the player's current
  // frame, so a non-zero one means the frame the callback needs is there.
  // `current` lets a newer switch, or a teardown, call the wait off; it is a
  // poll, not a frame event, because asking for a frame event is the very
  // thing that crashes. Resolves with play(), as the bare switch did.
  function repointVideo(video, stream, cancel, rearm, current) {
    cancel();
    video.srcObject = stream;
    var played = video.play().catch(function () { /* muted autoplay */ });
    (function wait() {
      if (!current()) return;
      if (video.videoWidth && video.readyState >= 2) { rearm(); return; }
      setTimeout(wait, 40);
    })();
    return played;
  }

  function median(values) {
    if (!values.length) return 0;
    var s = values.slice().sort(function (a, b) { return a - b; });
    return s[s.length >> 1];
  }

  // --- the processor --------------------------------------------------------

  var _active = null;      // at most one camera pipeline at a time
  var _onOverload = null;  // set by main.js; called when we give up on a device

  // The empty-room reference, held at module level rather than on a processor
  // so turning the camera off and on again does not throw it away. In memory
  // only: { w, h, rgba, sw, sh, small, aspect, deviceId }. `rgba` is the
  // comparison buffer's size; `small` is the CPU probe's (0-1 floats, RGB).
  var _plate = null;
  var _onReference = null; // set by main.js; called with the new state

  // The keyed stream's hooks and bookkeeping. Every keyed track ever made is
  // remembered (weakly), so isKeyedTrack() still answers for a track whose
  // processor has gone — main.js asks exactly then, to move a sender off it.
  var _onKeyedState = null;   // fn(stream): a published stream's keyed state changed
  var _onPressure = null;     // fn() -> true when load was shed elsewhere
  var _keyedTracks = (typeof WeakSet === 'function') ? new WeakSet() : null;
  var _keyIns = [];           // live KeyInProcessors

  function Processor(rawStream, mode) {
    this.raw = rawStream;
    this.mode = normalizeMode(mode);
    this.paused = false;
    this.stopped = false;

    this.segmenter = null;
    this.segHzSteps = segHzFor(readQuality(), IS_MOBILE);
    this.segStep = 0;
    this.segInterval = 1000 / this.segHzSteps[0];
    this.lastSeg = 0;
    this.lastTs = -1;

    // The three edge numbers, derived together from one preference. Read once
    // here and refreshed by applyEdge(); the draw loop must not touch
    // localStorage.
    this.edge = edgeProfile(readSharpness());
    this.decon = DECON_STRENGTH;
    this.maskCut = readMaskCut();

    // Low-light state. gain 1 / contrast 1 means "set no canvas filter at
    // all", which is both the well-lit case and the unsupported one.
    this.lightAdapt = readLightAdapt();
    this.lightGain = 1;
    this.lightContrast = 1;
    this.lastLight = 0;

    // The empty-room reference. refWeight eases toward 1 while a reference is
    // loaded and still matches the room, toward 0 otherwise.
    this.refOn = readReference();
    this.refLoaded = false;
    this.refStale = false;
    // BackgroundMattingV2 (syncBgm()): given up on (it cannot start here), how
    // much of the picture its matte covers, since when it has covered too
    // much, and until when it is held off after that.
    this.bgmGaveUp = false;
    this.bgmCover = 0;
    this.bgmCoverSince = 0;
    this.bgmHoldUntil = 0;
    this.refWeight = 0;
    this.refGain = [1, 1, 1];
    this.lastRefStats = 0;
    this.refCapture = null;
    this.refStateSent = null;
    this.learnFrames = 0;
    // A held camera: the learned picture is followed across the view instead
    // of assuming the camera is still. Off on desktop, where nothing moves and
    // the CPU readback would be pure cost.
    this.motionComp = IS_MOBILE;
    this.applySilhouette();
    this.silOn = false;
    this.silP = null;
    this.silLast = 0;
    this.silBody = null;
    this.silBodyMiss = 0;
    this.shift = [0, 0];
    this.motionAnchor = null;
    this.motionPerson = null;
    this.lastMotion = 0;
    this.reanchors = 0;

    this.frames = 0;
    this.windowStart = 0;
    this.slowWindows = 0;

    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.autoplay = true;
    this.video.setAttribute('playsinline', '');
    this.video.srcObject = rawStream;

    this.canvas = document.createElement('canvas');
    this.gl = null;
    this.stream = null;
    this.track = null;
    this.bgReady = false;
    this.bgAspect = 1;

    // The animated scene, when the mode is one. Its buffers are allocated the
    // first time a scene is chosen and never for blur or an image — the same
    // "you do not pay for what you did not pick" rule as off. See ensureScene().
    this.sceneId = null;
    this.scene = null;
    this.sceneRenderers = {};
    this.pResolve = undefined; // compiled with the first scene, null if it failed (see resolveScene())
    this.texSceneOut = null;   // [2]: the scene at the camera's size, taking turns
    this.fbSceneOut = null;
    this.sceneOut = 0;         // which of the two holds the picture
    this.sceneAge = 0;         // redraws added into it since the scene was picked
    this.sceneLook = 0;        // which JITTER point the next redraw looks through
    this.sceneHzSteps = SCENE_HZ.slice();
    this.sceneStep = 0;
    this.sceneScaleSteps = SCENE_SCALE.slice();
    this.sceneScaleStep = 0;
    this.lastScene = 0;
    this.lastDraw = 0;
    this.sceneStart = 0;
    // How the subject is lit, as measured (lookTarget) and as drawn (look,
    // eased toward the target every frame). Kept across scene changes: the
    // room you are in has not changed because the backdrop did.
    this.look = VideoScenes.defaultLook();
    this.lookTarget = VideoScenes.defaultLook();
    this.lastLook = 0;
    this.lookPrev = null;
    this.lookCtx = null;

    // The keyed output (see keyedTrack()). Nothing at all until main.js asks
    // for it, so a camera whose owner never turned the setting on draws,
    // copies and measures exactly what it did before the feature existed.
    this.keyed = null;
    this.sceneCompiling = false;
    this.rebuilding = false;
    this.keyGreen = false;
    this.keyGreenClear = 0;
    this.keyCorner = false;
    this.keyCornerClear = 0;
    this.edgeE = 0;
    this.edgeEMeasured = false;
    this.lastEdgeE = 0;

    // A context the browser takes away — the GPU process restarting, or the
    // page holding more contexts than it may — is a camera that would freeze
    // for every peer on a track that still says "live". Better to give up
    // out loud: main.js's overload handler turns the effect off and the peers
    // get the plain camera. destroy() loses the context on purpose, after
    // `stopped` is set, so that one never reaches giveUp().
    var self = this;
    this.canvas.addEventListener('webglcontextlost', function (ev) {
      ev.preventDefault();
      self.giveUp('context-lost');
    });
  }

  // Longpipe's blur sigma for a Voxal blur strength (a fraction of the frame's
  // long side, 0.02-0.20). The scale is a guess anchored on the sigma 20 its own
  // README shows, for the default 0.08 — not a measured equivalence.
  var LONGPIPE_SIGMA_PER_STRENGTH = 250;

  // Whether Longpipe's own blur should be the published picture: only for the
  // plain blur mode (never a scene or an image, which need our compositing),
  // only when asked for, only with no keyed sender reading our composite.
  Processor.prototype.syncDirect = function () {
    var seg = this.segmenter;
    if (!seg || !seg.setDirect) return;
    var want = this.engine === 'longpipe' && this.mode === 'blur' &&
      typeof LongpipeEngine !== 'undefined' && LongpipeEngine.blurWanted();
    seg.setDirect(want ? Math.round(readStrength() * LONGPIPE_SIGMA_PER_STRENGTH * 10) / 10 : null);
  };

  // Take a segmenter as THE engine. The MediaPipe mask cut (a threshold that
  // treats anything the model is unsure of as background) is tuned to that
  // model's 20-70% "unsure" pixels; Longpipe's mask is a matte, whose soft edge
  // that cut would delete, so it is switched off for it.
  Processor.prototype.adoptSegmenter = function (seg) {
    var self = this;
    this.segmenter = seg;
    this.engine = seg.engine || 'mediapipe';
    this.maskCut = isMatteEngine(this.engine) ? 0 : readMaskCut();
    this.edge = edgeProfileFor(this.engine);
    this.maskPrimed = false;
    if (isMatteEngine(this.engine) || this.engine === 'lab') {
      // An experimental engine that dies mid-call hands the camera back to MediaPipe.
      var name = { rvm: 'RVM', p3m: 'P3M-Net', bgm: 'BackgroundMattingV2', vision: 'Apple Vision', longpipe: 'Longpipe', lab: 'The lab engine' }[this.engine];
      seg.onFail = function (e) {
        if (self.segmenter !== seg || self.stopped) return;
        _engineFallback = (e && e.message) || String(e);
        console.warn('[VideoEffects] ' + name + ' failed, back to ' + (self.engine === 'vision' ? 'Longpipe' : 'MediaPipe') + ': ' + _engineFallback);
        if (self.engine === 'bgm') self.bgmGaveUp = true;
        // Apple Vision is a default, not an experiment: it hands over to
        // Longpipe, the engine the Mac app had before it.
        self.swapSegmenter(self.engine === 'vision' ? 'longpipe' : 'mediapipe');
      };
      if (this.engine === 'longpipe') this.syncDirect();
      if (this.engine === 'bgm') { this.bgmCoverSince = 0; this.feedBgmPlate(); }
    }
    // A comparison follows the engine that drives the picture.
    if (this === _active) {
      if (_cmp.on) cmpResync();
      else if (_diag.on && _diag.view === 'compare') cmpStart();
    }
  };

  // Change engine under a running camera: no new track, no renegotiation (the
  // canvas track is the same). The old engine keeps feeding the last mask until
  // the new one is up; a failed swap leaves the old one running.
  // `reopen` builds a new one of the same engine (a P3M-Net size or model change).
  Processor.prototype.swapSegmenter = function (engine, reopen) {
    var self = this;
    if (this.stopped || this._swapping) return Promise.resolve(this.engine);
    // BackgroundMattingV2 without a usable picture of the room would have
    // nothing to compare with: MediaPipe until it has one (syncBgm()).
    if (engine === 'bgm' && !this.bgmPlateReady()) engine = 'mediapipe';
    if (engine === this.engine && !reopen) return Promise.resolve(this.engine);
    this._swapping = true;
    var old = this.segmenter;
    return createSegmenter(this.raw, engine, this.video).then(function (seg) {
      if (self.stopped) { try { seg.close(); } catch (e) { /* ignore */ } return self.engine; }
      self.segmenter = null;                       // runSegment() must not use the one being closed
      if (old) { try { old.onFail = null; old.close(); } catch (e) { /* ignore */ } }
      self.adoptSegmenter(seg);
      return self.engine;
    }).then(function (e) {
      self._swapping = false;
      // Asked for BackgroundMattingV2 and got MediaPipe: it cannot start here
      // (no WebGPU, no files). Do not try again on every reference update.
      if (engine === 'bgm' && e !== 'bgm') self.bgmGaveUp = true;
      // The plate may have come or gone while the swap ran.
      self.syncBgm();
      return self.engine;
    }, function (e) { self._swapping = false; throw e; });
  };

  // --- BackgroundMattingV2: an engine that needs the empty room ---------------
  //
  // BackgroundMattingV2 (bgm-engine.js) compares the camera with a picture of
  // the room taken with nobody in it — the fixed-camera reference's picture
  // (_plate). So when it is the chosen engine, it only drives the camera while
  // that picture is loaded, still matches the room and no new one is being
  // taken; otherwise MediaPipe does, exactly as before the picture existed.
  // syncBgm() is called whenever any of that may have changed
  // (emitReference(), the end of a swap) and moves between the two.

  // The engine a new Processor starts on: never BackgroundMattingV2, whose
  // picture of the room is only loaded once the GL side is up (initGL() →
  // syncReference() → syncBgm() swaps to it within a frame or two).
  Processor.prototype.startEngine = function () {
    var want = selectedEngine();
    return want === 'bgm' && !window.__voxalBgmManual ? 'mediapipe' : want;
  };

  Processor.prototype.bgmPlateReady = function () {
    if (window.__voxalBgmManual) return true;   // the matting bench hands the plate in itself
    return !!(_plate && this.refOn && this.refLoaded && !this.refStale && !this.refCapture &&
              performance.now() >= this.bgmHoldUntil);
  };

  Processor.prototype.syncBgm = function () {
    if (this.stopped || window.__voxalBgmManual) return;
    var wanted = typeof BgmEngine !== 'undefined' && BgmEngine.selected() && !this.bgmGaveUp;
    if (!wanted) return;
    if (this._swapping) return;   // re-checked when the swap ends
    var ready = this.bgmPlateReady();
    if (ready && this.engine !== 'bgm') {
      this.swapSegmenter('bgm').catch(function () { /* stays on MediaPipe */ });
    } else if (!ready && this.engine === 'bgm') {
      this.swapSegmenter('mediapipe').catch(function () { /* keeps the last mask */ });
    } else {
      this.feedBgmPlate();
    }
  };

  // Hand the running BackgroundMattingV2 the picture, with the gain the
  // reference statistics measured (plate x gain ~ the room now). Cheap when
  // nothing changed: setPlate() returns at once for the same picture and gain.
  Processor.prototype.feedBgmPlate = function () {
    var seg = this.segmenter;
    if (this.engine !== 'bgm' || !seg || !seg.setPlate || window.__voxalBgmManual) return;
    if (!this.bgmPlateReady()) { seg.setPlate(null); return; }
    seg.setPlate({ w: _plate.w, h: _plate.h, rgba: _plate.rgba, gain: this.refGain });
  };

  // The model's own failure mode with a picture that no longer matches: every
  // part of the room that changed (the camera nudged, a lamp switched on) is
  // "not the plate", so it is called person — and the reference's staleness
  // check, which only looks at what the model calls room, then has too little
  // room left to reach a verdict. A matte that covers most of the picture for
  // BGM_COVER_MS is that, not a person: the picture is declared stale, which
  // hands the camera to MediaPipe, whose mask lets the check decide afresh.
  // If the room still matches (somebody really was that close to the camera)
  // the check clears it again; BGM_COVER_HOLD_MS keeps that from flapping
  // between the two engines every second.
  var BGM_COVER_MAX = 0.75;
  var BGM_COVER_MS = 1000;
  var BGM_COVER_HOLD_MS = 15000;
  Processor.prototype.bgmCoverNote = function (data, now) {
    var n = 0, k = 0;
    for (var i = 0; i < data.length; i += 7) { if (data[i] >= 128) n++; k++; }
    var cover = k ? n / k : 0;
    this.bgmCover = cover;
    if (cover <= BGM_COVER_MAX) { this.bgmCoverSince = 0; return; }
    if (!this.bgmCoverSince) { this.bgmCoverSince = now; return; }
    if (now - this.bgmCoverSince >= BGM_COVER_MS && !window.__voxalBgmManual) {
      this.bgmCoverSince = 0;
      this.bgmHoldUntil = now + BGM_COVER_HOLD_MS;
      this.refStale = true;
      this.emitReference();
    }
  };

  Processor.prototype.targetFps = function () {
    var t = this.raw && this.raw.getVideoTracks()[0];
    var s = t && t.getSettings ? t.getSettings() : null;
    return (s && s.frameRate) ? Math.round(s.frameRate) : (IS_MOBILE ? 24 : 30);
  };

  Processor.prototype.sizeFromTrack = function () {
    var t = this.raw && this.raw.getVideoTracks()[0];
    var s = t && t.getSettings ? t.getSettings() : null;
    var w = (s && s.width) || this.video.videoWidth || 1280;
    var h = (s && s.height) || this.video.videoHeight || 720;
    // Track settings can lag a rotation (or never change on some phones) while
    // the frames already arrive the other way up: the video's shape wins.
    var vw = this.video.videoWidth, vh = this.video.videoHeight;
    if (vw && vh && (vw >= vh) !== (w >= h)) { var t0 = w; w = h; h = t0; }
    return { w: w, h: h };
  };

  Processor.prototype.start = function () {
    var self = this;
    return this.video.play().catch(function () { /* autoplay of a muted local stream */ })
      .then(function () { return self.waitForFrame(); })
      .then(function () { return createSegmenter(self.raw, self.startEngine(), self.video); })
      .then(function (seg) {
        if (self.stopped) { try { seg.close(); } catch (e) { /* ignore */ } return null; }
        self.adoptSegmenter(seg);
        self.initGL();
        return self.applyBackground(self.mode).then(function () {
          var fps = self.targetFps();
          var cs = self.canvas.captureStream(0);
          var track = cs.getVideoTracks()[0];
          if (!track || typeof track.requestFrame !== 'function') {
            // Safari has captureStream but not requestFrame; let the browser
            // pull frames on its own clock instead.
            try { cs.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
            cs = self.canvas.captureStream(fps);
            track = cs.getVideoTracks()[0];
            self.manualFrames = false;
          } else {
            self.manualFrames = true;
          }
          self.stream = cs;
          self.track = track;
          // Read back by stopStreamTracks(): the processed stream is a canvas
          // capture, so stopping its track leaves the real camera running.
          cs._effectsOriginal = self.raw;
          cs._effectsProcessor = self;
          self.pump();
          return cs;
        });
      });
  };

  Processor.prototype.waitForFrame = function () {
    var v = this.video;
    if (v.readyState >= 2 && v.videoWidth) return Promise.resolve();
    return new Promise(function (resolve) {
      var done = false;
      var finish = function () { if (!done) { done = true; resolve(); } };
      v.addEventListener('loadeddata', finish, { once: true });
      setTimeout(finish, 3000);   // never hang the camera button on a stalled decode
    });
  };

  Processor.prototype.initGL = function () {
    var size = this.sizeFromTrack();
    this.canvas.width = size.w;
    this.canvas.height = size.h;

    // Not desynchronized: the canvas is never in the DOM, so the low-latency
    // path has nothing to make faster, and the keyed copy (keyedTrack()) reads
    // the back buffer in the same task — a path the flag could only make
    // stranger on the platforms where it actually engages.
    var gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: false,
      preserveDrawingBuffer: false
    });
    if (!gl) throw new Error('WebGL2 unavailable');
    this.gl = gl;
    fullScreenTriangle(gl, this);
    // The scene buffer's ladder follows the picture: its own size at the top
    // (on a GPU), then SCENE_SCALE's rungs as the governor steps down. Only
    // while nothing has been stepped (a rotation rebuilds this and must not
    // forget).
    this.softwareGL = softwareScenes(gl);
    if (!this.sceneScaleStep) this.sceneScaleSteps = sceneScaleLadder(Math.max(size.w, size.h), null, this.softwareGL);

    this.pDown = program(gl, FRAG_DOWNSAMPLE);
    this.pBlur = program(gl, FRAG_BLUR);
    this.pFeather = program(gl, FRAG_FEATHER);
    this.pHole = program(gl, FRAG_HOLE_FILL);
    this.pMix  = program(gl, FRAG_MASK_MIX);
    this.pDilate = program(gl, FRAG_DILATE);
    this.pComp = program(gl, FRAG_COMPOSITE);
    this.pRef  = program(gl, FRAG_REF_DIFF);
    this.pLearn = program(gl, FRAG_REF_LEARN);
    this.pShift = program(gl, FRAG_REF_SHIFT);
    this.pErode = program(gl, FRAG_ERODE);

    this.texCam = texture(gl, 1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.texImg = texture(gl, 1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);

    // The background is blurred at a fixed size, not at a fixed fraction of the
    // frame, so the blur is the same *visible* strength on every camera and
    // costs the same on a 4K one as on a 720p one. A 9-tap pass down here is
    // worth a far wider one at full size, for a fraction of the fill rate — and
    // it looks better, because a downsampled Gaussian upsamples into something
    // closer to a real defocus than any single full-resolution pass.
    var bscale = Math.min(1, BLUR_LONG / Math.max(size.w, size.h));
    var bw = Math.max(1, Math.round(size.w * bscale));
    var bh = Math.max(1, Math.round(size.h * bscale));
    this.blurW = bw; this.blurH = bh;
    this.applyStrength();
    this.texBlurA = texture(gl, bw, bh, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.texBlurB = texture(gl, bw, bh, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.fbBlurA = framebuffer(gl, this.texBlurA);
    this.fbBlurB = framebuffer(gl, this.texBlurB);

    // Matched to the camera's aspect, not to a fixed 16:9 — see SEG_LONG.
    var seg = segSizeFor(size.w, size.h);
    this.segW = seg.width; this.segH = seg.height;
    // The frame is downscaled into this before inference, so the mask comes
    // back at segW x segH instead of at the capture resolution.
    this.segCanvas = document.createElement('canvas');
    this.segCanvas.width = this.segW; this.segCanvas.height = this.segH;
    this.segCtx = this.segCanvas.getContext('2d', { willReadFrequently: false });

    // The luma probe: 96 pixels, read back a couple of times a second. Small
    // enough that getImageData's synchronous readback is genuinely free, and
    // large enough to tell a dim room from a bright one and a lit face from a
    // backlit silhouette. Its own canvas, because the seg canvas is written by
    // a filtered draw and measuring the *result* of the gain would make the
    // adaptation a feedback loop.
    this.lumaCanvas = document.createElement('canvas');
    this.lumaCanvas.width = LIGHT_GRID_W; this.lumaCanvas.height = LIGHT_GRID_H;
    this.lumaCtx = this.lumaCanvas.getContext('2d', { willReadFrequently: true });
    // Canvas filters are what apply the gain. Older WebKit has no ctx.filter at
    // all, and there the honest answer is to leave the frame alone.
    this.lightFilterOk = (typeof this.segCtx.filter === 'string');

    this.texMaskRaw = texture(gl, this.segW, this.segH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    // Two pairs, deliberately. S/SB is the temporal blend's own memory; A/B is
    // scratch for the dilate and the feather. Sharing one pair is what let the
    // filters compound into their own input — see uploadMask().
    this.texMaskS = texture(gl, this.segW, this.segH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.texMaskSB = texture(gl, this.segW, this.segH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.texMaskA = texture(gl, this.segW, this.segH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.texMaskB = texture(gl, this.segW, this.segH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.fbMaskS = framebuffer(gl, this.texMaskS);
    this.fbMaskSB = framebuffer(gl, this.texMaskSB);
    this.fbMaskA = framebuffer(gl, this.texMaskA);
    this.fbMaskB = framebuffer(gl, this.texMaskB);
    this.maskPrimed = false;
    // The model's own input, this inference's and the last one's: the mask
    // blend asks them whether the picture changed under a pixel (HOLD_*).
    this.texSegNow = texture(gl, 0, 0);
    this.texSegPrev = texture(gl, 0, 0);
    this.segSeen = 0;

    // The empty-room reference: the picture itself, a ping-pong pair for the
    // per-frame difference (the pair is the temporal blend's memory), and a
    // 64-wide 2D canvas the CPU reads to notice a camera that has moved. All
    // of it is allocated whether or not the feature is on — a few hundred KB
    // of GPU memory — so switching it on mid-call never rebuilds anything.
    var ref = refSizeFor(size.w, size.h);
    this.refW = ref.width; this.refH = ref.height;
    this.texPlate = texture(gl, this.refW, this.refH, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.texRefA = texture(gl, this.refW, this.refH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.texRefB = texture(gl, this.refW, this.refH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.fbRefA = framebuffer(gl, this.texRefA);
    this.fbRefB = framebuffer(gl, this.texRefB);
    // The room learned by itself: same shape as the captured picture, alpha =
    // trust. Memory only, like the capture; clearLearned() empties it.
    this.texLearnA = texture(gl, this.refW, this.refH, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.texLearnB = texture(gl, this.refW, this.refH, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.fbLearnA = framebuffer(gl, this.texLearnA);
    this.fbLearnB = framebuffer(gl, this.texLearnB);
    this.clearLearned();
    // The silhouette prior: where the person usually is (coarse, from the
    // mask) and, per 8x8x8 colour bin, how person-like (R) and how well known
    // (G) the colour is.
    var sl = SIL_LONG / Math.max(this.refW, this.refH);
    this.silW = Math.max(2, Math.round(this.refW * sl));
    this.silH = Math.max(2, Math.round(this.refH * sl));
    this.texSilP = texture(gl, this.silW, this.silH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.texSilC = texture(gl, 512, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    this.silP = null;
    this.silOn = false;
    // The core: the blended mask, eroded. Mask-sized, rebuilt per inference
    // while a reference is loaded.
    this.texCore = texture(gl, this.segW, this.segH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    this.fbCore = framebuffer(gl, this.texCore);
    var sscale = REF_STATS_LONG / Math.max(this.refW, this.refH);
    this.refSW = Math.max(2, Math.round(this.refW * sscale));
    this.refSH = Math.max(2, Math.round(this.refH * sscale));
    this.refStatsCanvas = document.createElement('canvas');
    this.refStatsCanvas.width = this.refSW; this.refStatsCanvas.height = this.refSH;
    this.refStatsCtx = this.refStatsCanvas.getContext('2d', { willReadFrequently: true });
    this.refLoaded = false;
    this.syncReference();

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  };

  Processor.prototype.drawQuad = function (fb, w, h) {
    var gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb || null);
    gl.viewport(0, 0, w, h);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  };

  Processor.prototype.bindTex = function (prog, name, unit, tex) {
    var gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(uloc(gl, prog, name), unit);
  };

  // Re-derive the strides for the current preference.
  //
  // Nothing is reallocated and nothing is renegotiated: the strength lives
  // entirely in the uniforms of a pass that already runs, so moving the slider
  // mid-call is the same kind of non-event as switching blur to an image. The
  // published track is still the canvas.
  Processor.prototype.applyStrength = function () {
    if (!this.blurW) return;
    // The strength is a fraction of the frame and the buffer's long side spans
    // exactly that, so the sigma in texels is the two multiplied.
    this.blurSteps = blurPlan(readStrength() * Math.max(this.blurW, this.blurH));
    this.syncDirect();
  };

  // Re-read the edge preference. Three uniforms of passes that already run, so
  // this is the same kind of non-event as moving the blur slider: no
  // reallocation, no track swap, nothing on the wire. The next inference
  // rebuilds the mask with the new profile, which at 10-24 Hz is immediate.
  Processor.prototype.applyEdge = function () {
    this.edge = edgeProfileFor(this.engine);
  };

  // Re-read the accuracy preference and start again at the top of the new
  // ladder.
  //
  // Starting at the top rather than trying to hold the current rung is
  // deliberate: the rungs are not the same between ladders, and a device that
  // needed stepping down will be stepped down again within one measurement
  // window anyway. Resetting that window is part of it — carrying a window
  // that began under the old rate into a judgement about the new one is how
  // you get an instant, spurious step-down.
  Processor.prototype.applyQuality = function () {
    this.segHzSteps = segHzFor(readQuality(), IS_MOBILE);
    this.segStep = 0;
    this.segInterval = 1000 / this.segHzSteps[0];
    this.frames = 0;
    this.windowStart = 0;
    this.slowWindows = 0;
  };

  // Re-read the low-light preference. Switching it off drops the gain back to
  // 1 at the next inference, which clears the canvas filter entirely.
  Processor.prototype.applyLightAdapt = function () {
    this.lightAdapt = readLightAdapt();
    if (!this.lightAdapt) { this.lightGain = 1; this.lightContrast = 1; }
    this.lastLight = 0;
  };

  // --- the empty-room reference ---------------------------------------------

  // Re-read the preference. Switching it off drops the reference from this
  // processor; refreshReference() is what forgets the picture itself.
  Processor.prototype.applyReference = function () {
    this.refOn = readReference();
    if (!this.refOn && this.refCapture) this.finishCapture({ ok: false, reason: 'off' });
    if (!this.refOn) this.clearLearned();
    this.syncReference();
  };

  // Forget everything the learner knows. Trust 0 everywhere means "never
  // seen", which the reference reads as no opinion.
  Processor.prototype.clearLearned = function () {
    var gl = this.gl;
    this.learnFrames = 0;
    this.shift = [0, 0];
    this.motionAnchor = null;
    if (!gl || !this.fbLearnA) return;
    [this.fbLearnA, this.fbLearnB].forEach(function (fb) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };

  // Which picture the reference compares with right now: the captured one
  // while it is loaded and still matches, otherwise the learned one once the
  // model has been watching long enough to have seen a room. null = neither.
  Processor.prototype.referenceSource = function () {
    if (this.refCapture || !this.refOn) return null;
    // BackgroundMattingV2 already compared the frame with the picture, at full
    // size and with a model; a second, cruder comparison would only undo it.
    if (this.engine === 'bgm') return null;
    if (this.refLoaded && !this.refStale) return 'captured';
    if (this.learnFrames >= LEARN_MIN_FRAMES) return 'learned';
    return null;
  };

  // --- the silhouette prior -------------------------------------------------

  // Re-read the diagnosis switches (mode and strength).
  Processor.prototype.applySilhouette = function () {
    var mode = readSilMode();
    this.silMode = mode;
    this.silhouette = mode === 'on' || (mode === 'default' && IS_MOBILE);
    this.silStrength = readSilStrength();
    if (!this.silhouette) this.silOn = false;
  };

  // A head implies a body. Where the model finds a head and loses the torso
  // under it (Longpipe does, on some shirts), the torso is expected below the
  // head: from the neck, widening to the shoulders and then straight down to
  // the bottom of the picture. Proportions of an average person, in units of
  // the head's width: neck 0.8 wide, shoulders 2.7 wide, the head 1.3 tall.

  // Where the head is, from the model's mask on the coarse grid: the topmost
  // row with a real run of person, and the widest run in the rows below it
  // until a row jumps wider (shoulders: the model found the body after all).
  // Returns [centre x, top y, head width (x), head height (y)] in UV, or null.
  function findHead(M, W, H) {
    var minRun = Math.max(3, Math.round(0.03 * W)), top = -1, y, x;
    function widest(row) {
      var best = 0, at = 0, start = -1;
      for (x = 0; x <= W; x++) {
        var on = x < W && M[row * W + x] > 0.5;
        if (on && start < 0) start = x;
        if (!on && start >= 0) {
          if (x - start > best) { best = x - start; at = start + (x - start) / 2; }
          start = -1;
        }
      }
      return { w: best, at: at };
    }
    var limit = Math.round(0.8 * H);
    for (y = 0; y < limit; y++) {
      if (widest(y).w >= minRun) { top = y; break; }
    }
    if (top < 0) return null;
    var best = 0, cx = 0, last = Math.min(H - 1, top + Math.round(0.25 * H));
    for (y = top; y <= last; y++) {
      var r = widest(y);
      if (best > 0 && r.w > best * 1.35) break;
      if (r.w > best) { best = r.w; cx = r.at; }
    }
    if (best < minRun) return null;
    return [cx / W, top / H, best / W, BODY_HEAD_ASPECT * best / H];
  }

  // The torso hypothesis at a point, 0-1. GLSL in FRAG_COMPOSITE is this
  // function, with `widen` 1; widen > 1 is the margin kept clear when learning
  // what the ROOM looks like, so a shirt never teaches the room its colour.
  function bodyShape(b, x, y, widen) {
    var yn = b[1] + b[3] * 0.95, ys = b[1] + b[3] * 1.45;
    if (y < yn) return 0;
    var t = Math.max(0, Math.min(1, (y - yn) / (ys - yn)));
    t = t * t * (3 - 2 * t);
    var hw = (BODY_NECK + (BODY_SHOULDER - BODY_NECK) * t) * b[2] * widen;
    var d = Math.abs(x - b[0]), e0 = hw * 0.8, e1 = hw * 1.1;
    if (d <= e0) return 1;
    if (d >= e1) return 0;
    var u = (d - e0) / (e1 - e0);
    return 1 - u * u * (3 - 2 * u);
  }

  // 3x3x3 box blur of a 512-bin histogram, so a colour on a bin boundary is not
  // judged by its neighbour's luck.
  function blurBins(h) {
    var out = new Float32Array(512);
    for (var b = 0; b < 8; b++) for (var g = 0; g < 8; g++) for (var r = 0; r < 8; r++) {
      var sum = 0, n = 0;
      for (var db = -1; db <= 1; db++) for (var dg = -1; dg <= 1; dg++) for (var dr = -1; dr <= 1; dr++) {
        var rr = r + dr, gg = g + dg, bb = b + db;
        if (rr < 0 || rr > 7 || gg < 0 || gg > 7 || bb < 0 || bb > 7) continue;
        sum += h[rr + 8 * gg + 64 * bb]; n++;
      }
      out[r + 8 * g + 64 * b] = sum / n;
    }
    return out;
  }

  // From the segmentation callback, the one place the mask is in hand: fold it
  // into the habitual-silhouette average, and at most every SIL_MS re-learn the
  // person's and the room's colours from the camera at the same coarse size.
  Processor.prototype.silhouetteNote = function (mask, mw, mh, now) {
    var gl = this.gl;
    if (!gl || !this.refOn) return;
    var W = this.silW, H = this.silH, n = W * H;
    if (!this.silP) {
      this.silP = new Float32Array(n);
      this.silCur = new Float32Array(n);
      this.silF = new Float32Array(512);
      this.silG = new Float32Array(512);
      this.silCanvas = document.createElement('canvas');
      this.silCanvas.width = W; this.silCanvas.height = H;
      this.silCtx = this.silCanvas.getContext('2d', { willReadFrequently: true });
      this.silBytes = new Uint8Array(n);
      this.silTable = new Uint8Array(2048);
      this.silFresh = true;
    }
    var P = this.silP, M = this.silCur, first = this.silFresh;
    this.silFresh = false;
    for (var y = 0; y < H; y++) {
      var my = Math.min(mh - 1, Math.floor((y + 0.5) * mh / H));
      for (var x = 0; x < W; x++) {
        var mx = Math.min(mw - 1, Math.floor((x + 0.5) * mw / W));
        var v = mask[my * mw + mx] / 255, i = y * W + x;
        M[i] = v;
        P[i] = first ? v : P[i] + (v - P[i]) * (v > P[i] ? SIL_UP : SIL_DOWN);
        this.silBytes[i] = Math.round(P[i] * 255);
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, this.texSilP);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RED, gl.UNSIGNED_BYTE, this.silBytes);

    // The head, smoothed; forgotten only after it has been missing a while, so
    // one lost inference does not drop the body.
    var head = findHead(M, W, H);
    if (head) {
      this.silBodyMiss = 0;
      if (!this.silBody) this.silBody = head;
      else for (var q = 0; q < 4; q++) this.silBody[q] += (head[q] - this.silBody[q]) * 0.3;
    } else if (this.silBody && ++this.silBodyMiss > 8) {
      this.silBody = null;
    }

    if (now - this.silLast < SIL_MS) return;
    this.silLast = now;
    var px;
    try {
      this.silCtx.drawImage(this.video, 0, 0, W, H);
      px = this.silCtx.getImageData(0, 0, W, H).data;
    } catch (e) { return; }
    var f = new Float32Array(512), g = new Float32Array(512), nf = 0, ng = 0;
    for (var yy = 2; yy < H - 2; yy++) {
      for (var xx = 2; xx < W - 2; xx++) {
        var k = yy * W + xx;
        // Well inside / well outside the habitual silhouette, with the
        // neighbours agreeing, so an edge pixel never teaches either side.
        var lo = 1, hi = 0;
        for (var oy = -2; oy <= 2; oy++) for (var ox = -2; ox <= 2; ox++) {
          var pv = P[k + oy * W + ox];
          if (pv < lo) lo = pv;
          if (pv > hi) hi = pv;
        }
        var bin = (px[k * 4] >> 5) + 8 * (px[k * 4 + 1] >> 5) + 64 * (px[k * 4 + 2] >> 5);
        if (lo > SIL_FG && M[k] > 0.5) { f[bin]++; nf++; }
        else if (hi < SIL_BG && M[k] < 0.1 &&
                 !(this.silBody && bodyShape(this.silBody, xx / W, yy / H, 1.3) > 0.01)) { g[bin]++; ng++; }
      }
    }
    this.silNf = nf; this.silNg = ng;
    this.silOn = nf >= SIL_MIN_FG && ng >= SIL_MIN_BG;
    if (!this.silOn) return;
    for (var b = 0; b < 512; b++) {
      this.silF[b] = this.silF[b] * SIL_MEMORY + (f[b] / nf) * (1 - SIL_MEMORY);
      this.silG[b] = this.silG[b] * SIL_MEMORY + (g[b] / ng) * (1 - SIL_MEMORY);
    }
    var fs = blurBins(this.silF), gs = blurBins(this.silG), t = this.silTable;
    for (var c = 0; c < 512; c++) {
      // The epsilon is about one ordinary bin's mass: a colour neither side
      // has really seen reads 0.5 (neutral), not 0.
      t[c * 4] = Math.round(255 * (fs[c] + SIL_EPS) / (fs[c] + gs[c] + 2 * SIL_EPS));
      t[c * 4 + 1] = Math.round(255 * Math.min(1, gs[c] / SIL_KNOWN));
      t[c * 4 + 2] = Math.round(255 * Math.min(1, fs[c] / SIL_KNOWN));
      t[c * 4 + 3] = 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.texSilC);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 512, 1, gl.RGBA, gl.UNSIGNED_BYTE, t);
  };

  // --- following a held camera ---------------------------------------------

  // How far the camera has moved since the learned picture was anchored, as a
  // translation in UV: the picture's pixel p is the camera's p + shift. Found
  // by matching two small lumas (the anchor's and now), excluding wherever the
  // model sees a person, coarse first and then refined at twice the size, with
  // a parabola through the best score's neighbours for the sub-pixel part.
  //
  // Translation only. A held camera also turns and drifts in depth, but over
  // the fraction of a second between estimates, and the few percent of the
  // frame before a re-anchor, the translation is the part that matters; the
  // rest shows up as a difference and costs trust, not correctness.
  function motionLuma(px, n) {
    var out = new Float32Array(n), mean = 0;
    for (var i = 0, j = 0; i < n; i++, j += 4) {
      var v = (0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) / 255;
      out[i] = v; mean += v;
    }
    mean /= n;
    for (var k = 0; k < n; k++) out[k] -= mean;   // exposure drift is not motion
    return out;
  }

  // Mean squared difference of C(x) against A(x - s) over the pixels that are
  // inside both and not person; Infinity when too few are comparable.
  function motionScore(A, C, w, h, sx, sy, person, pshift, pw) {
    var x0 = Math.max(0, sx), x1 = Math.min(w, w + sx);
    var y0 = Math.max(0, sy), y1 = Math.min(h, h + sy);
    var sum = 0, n = 0;
    for (var y = y0; y < y1; y++) {
      for (var x = x0; x < x1; x++) {
        if (person && person[(y >> pshift) * pw + (x >> pshift)]) continue;
        var d = C[y * w + x] - A[(y - sy) * w + (x - sx)];
        sum += d * d; n++;
      }
    }
    return n >= MOTION_MIN_VALID * w * h ? sum / n : Infinity;
  }

  // Best integer shift in a square around (cx, cy) and its sub-pixel offset.
  function motionSearch(A, C, w, h, cx, cy, R, person, pshift, pw) {
    var best = Infinity, bx = cx, by = cy, grid = {};
    for (var dy = -R; dy <= R; dy++) {
      for (var dx = -R; dx <= R; dx++) {
        var sc = motionScore(A, C, w, h, cx + dx, cy + dy, person, pshift, pw);
        grid[(cx + dx) + ',' + (cy + dy)] = sc;
        if (sc < best) { best = sc; bx = cx + dx; by = cy + dy; }
      }
    }
    if (best === Infinity) return null;
    function sub(l, c, r) {
      var den = l - 2 * c + r;
      if (!isFinite(l) || !isFinite(r) || den <= 1e-12) return 0;
      return Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / den));
    }
    return {
      x: bx + sub(grid[(bx - 1) + ',' + by], best, grid[(bx + 1) + ',' + by]),
      y: by + sub(grid[bx + ',' + (by - 1)], best, grid[bx + ',' + (by + 1)]),
      ix: bx, iy: by, score: best
    };
  }

  Processor.prototype.motionSizes = function () {
    if (this.motionFW) return;
    var k = MOTION_FINE / Math.max(this.refW, this.refH);
    this.motionFW = Math.max(8, Math.round(this.refW * k / 2) * 2);
    this.motionFH = Math.max(8, Math.round(this.refH * k / 2) * 2);
    this.motionCW = this.motionFW >> 1;
    this.motionCH = this.motionFH >> 1;
    this.motionCanvas = document.createElement('canvas');
    this.motionCanvas.width = this.motionFW; this.motionCanvas.height = this.motionFH;
    this.motionCtx = this.motionCanvas.getContext('2d', { willReadFrequently: true });
  };

  // The model's mask, boiled down to the coarse grid: person where it is
  // somewhat sure, plus one pixel round it (the mask lags a moving person).
  // Called from the segmentation callback, the only place the mask is in hand.
  Processor.prototype.motionNote = function (mask, mw, mh) {
    this.motionSizes();
    var cw = this.motionCW, ch = this.motionCH;
    var raw = new Uint8Array(cw * ch), out = new Uint8Array(cw * ch);
    for (var y = 0; y < ch; y++) {
      var my = Math.min(mh - 1, Math.floor((y + 0.5) * mh / ch));
      for (var x = 0; x < cw; x++) {
        var mx = Math.min(mw - 1, Math.floor((x + 0.5) * mw / cw));
        raw[y * cw + x] = mask[my * mw + mx] >= 48 ? 1 : 0;
      }
    }
    for (var yy = 0; yy < ch; yy++) {
      for (var xx = 0; xx < cw; xx++) {
        var hit = 0;
        for (var oy = -1; oy <= 1 && !hit; oy++) {
          for (var ox = -1; ox <= 1; ox++) {
            var qx = xx + ox, qy = yy + oy;
            if (qx >= 0 && qx < cw && qy >= 0 && qy < ch && raw[qy * cw + qx]) { hit = 1; break; }
          }
        }
        out[yy * cw + xx] = hit;
      }
    }
    this.motionPerson = out;
  };

  // From draw(): re-estimate the shift (throttled), and re-anchor the learned
  // picture when the camera has gone far enough that it would run out of view.
  Processor.prototype.motionStep = function (now) {
    if (!this.motionComp || now - this.lastMotion < MOTION_MS) return;
    this.lastMotion = now;
    this.motionSizes();
    var fw = this.motionFW, fh = this.motionFH, cw = this.motionCW, ch = this.motionCH;
    var px;
    try {
      this.motionCtx.drawImage(this.video, 0, 0, fw, fh);
      px = this.motionCtx.getImageData(0, 0, fw, fh).data;
    } catch (e) { return; }
    var F = motionLuma(px, fw * fh), Cc = new Float32Array(cw * ch);
    for (var y = 0; y < ch; y++) {
      for (var x = 0; x < cw; x++) {
        var i = (2 * y) * fw + 2 * x;
        Cc[y * cw + x] = (F[i] + F[i + 1] + F[i + fw] + F[i + fw + 1]) * 0.25;
      }
    }
    if (!this.motionAnchor) { this.motionAnchor = { f: F, c: Cc }; this.shift = [0, 0]; return; }
    var person = this.motionPerson;
    // Centred on where it was last time: what has to fit in the search is how
    // far the camera moved since the last estimate, not since the anchor.
    var pcx = Math.round(this.shift[0] * cw), pcy = Math.round(this.shift[1] * ch);
    var co = motionSearch(this.motionAnchor.c, Cc, cw, ch, pcx, pcy, MOTION_SEARCH, person, 0, cw);
    if (!co) return;
    var fi = motionSearch(this.motionAnchor.f, F, fw, fh, co.ix * 2, co.iy * 2, 2, person, 1, cw);
    if (!fi) return;
    this.shift = [fi.x / fw, fi.y / fh];
    if (Math.max(Math.abs(this.shift[0]), Math.abs(this.shift[1])) > MOTION_REANCHOR) {
      this.reanchor(F, Cc);
    }
  };

  // Re-sample the learned picture onto the current view and start the shift
  // again from 0. One bilinear resample: it softens the picture slightly, once.
  Processor.prototype.reanchor = function (F, Cc) {
    var gl = this.gl;
    gl.useProgram(this.pShift);
    this.bindTex(this.pShift, 'uSrc', 0, this.texLearnA);
    gl.uniform2f(uloc(gl, this.pShift, 'uShift'), this.shift[0], this.shift[1]);
    this.drawQuad(this.fbLearnB, this.refW, this.refH);
    var lt = this.texLearnA, lf = this.fbLearnA;
    this.texLearnA = this.texLearnB; this.fbLearnA = this.fbLearnB;
    this.texLearnB = lt; this.fbLearnB = lf;
    this.shift = [0, 0];
    this.motionAnchor = { f: F, c: Cc };
    this.reanchors++;
  };

  // One learning step, from draw().
  Processor.prototype.learnStep = function (now) {
    if (!this.refOn || this.refCapture) return;
    var gl = this.gl;
    if (this.maskPrimed) this.learnFrames++;
    this.motionStep(now);
    gl.useProgram(this.pLearn);
    this.bindTex(this.pLearn, 'uCam', 0, this.texCam);
    this.bindTex(this.pLearn, 'uPrev', 1, this.texLearnA);
    this.bindTex(this.pLearn, 'uMask', 2, this.texMaskA);
    this.bindTex(this.pLearn, 'uCore', 3, this.texCore);
    gl.uniform1f(uloc(gl, this.pLearn, 'uGo'), this.maskPrimed ? 1 : 0);
    gl.uniform2f(uloc(gl, this.pLearn, 'uShift'), this.shift[0], this.shift[1]);
    this.drawQuad(this.fbLearnB, this.refW, this.refH);
    var lt = this.texLearnA, lf = this.fbLearnA;
    this.texLearnA = this.texLearnB; this.fbLearnA = this.fbLearnB;
    this.texLearnB = lt; this.fbLearnB = lf;
  };

  // The camera this processor is reading, as far as the browser will say.
  Processor.prototype.deviceId = function () {
    var t = this.raw && this.raw.getVideoTracks()[0];
    var st = t && t.getSettings ? t.getSettings() : null;
    return (st && st.deviceId) || '';
  };

  // Load the module's reference into this processor's GL state if it belongs
  // to this camera — same device, same shape — and drop it otherwise. A
  // reference of another camera, or of the same one at another aspect, is not
  // "slightly off", it is a different room.
  Processor.prototype.syncReference = function () {
    var gl = this.gl;
    var p = _plate;
    var fits = !!(gl && this.refOn && p && p.w === this.refW && p.h === this.refH &&
                  (!p.deviceId || !this.deviceId() || p.deviceId === this.deviceId()));
    if (fits && !this.refLoaded) {
      gl.bindTexture(gl.TEXTURE_2D, this.texPlate);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, p.w, p.h, gl.RGBA, gl.UNSIGNED_BYTE, p.rgba);
      // The difference starts from "all room" and is pulled toward the truth
      // within a few frames; the weight eases in over the same span.
      [this.fbRefA, this.fbRefB].forEach(function (fb) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.refGain = [1, 1, 1];
      this.refStale = false;
      this.lastRefStats = 0;
    }
    this.refLoaded = fits;
    if (!fits) this.refStale = false;
    this.emitReference();
  };

  Processor.prototype.referenceState = function () {
    if (!this.refOn) return 'off';
    if (this.refCapture) return 'capturing';
    if (!this.refLoaded) return 'none';
    return this.refStale ? 'stale' : 'ready';
  };

  Processor.prototype.emitReference = function () {
    this.syncBgm();
    var st = this.referenceState();
    if (st === this.refStateSent) return;
    this.refStateSent = st;
    if (_onReference && _active === this) { try { _onReference(st); } catch (e) { /* ignore */ } }
  };

  // Photograph the empty room. Resolves { ok: true } or { ok: false, reason }
  // with reason 'present' (the model still sees somebody), 'off', 'timeout' or
  // 'unavailable'. Never rejects: a failed capture is something to tell the
  // user, not an error.
  //
  // REF_CAPTURE_FRAMES consecutive frames are averaged, which takes the sensor
  // noise down by ~3.5x — and the model is watched throughout, so a capture
  // with somebody still in it is refused rather than learnt. The countdown
  // that gives the user time to step out belongs to the caller.
  Processor.prototype.captureReference = function () {
    var self = this;
    if (!this.gl || this.stopped) return Promise.resolve({ ok: false, reason: 'unavailable' });
    if (!this.refOn) return Promise.resolve({ ok: false, reason: 'off' });
    if (this.refCapture) return this.refCapture.promise;
    var cap = {
      frames: 0,
      inferences: 0,
      present: 0,
      acc: new Float32Array(this.refW * this.refH * 3),
      canvas: document.createElement('canvas'),
      started: performance.now()
    };
    cap.canvas.width = this.refW; cap.canvas.height = this.refH;
    cap.ctx = cap.canvas.getContext('2d', { willReadFrequently: true });
    cap.promise = new Promise(function (resolve) { cap.resolve = resolve; });
    this.refCapture = cap;
    this.emitReference();
    // A deadline of its own: a paused or hidden pipeline delivers no frames,
    // and a capture must not hang the button.
    cap.timer = setTimeout(function () {
      if (self.refCapture === cap) self.finishCapture({ ok: false, reason: 'timeout' });
    }, REF_CAPTURE_MS);
    return cap.promise;
  };

  // One frame of the capture, from onFrame().
  Processor.prototype.captureStep = function () {
    var cap = this.refCapture;
    if (cap.frames < REF_CAPTURE_FRAMES) {
      var px;
      try {
        cap.ctx.drawImage(this.video, 0, 0, this.refW, this.refH);
        px = cap.ctx.getImageData(0, 0, this.refW, this.refH).data;
      } catch (e) {
        this.finishCapture({ ok: false, reason: 'unavailable' });
        return;
      }
      var acc = cap.acc;
      for (var i = 0, j = 0; j < acc.length; i += 4, j += 3) {
        acc[j] += px[i]; acc[j + 1] += px[i + 1]; acc[j + 2] += px[i + 2];
      }
      cap.frames++;
    }
    // Two inferences at least, so the "is anybody there" check has actually
    // looked at the room the frames were taken of.
    if (cap.frames >= REF_CAPTURE_FRAMES && cap.inferences >= 2) this.completeCapture();
  };

  // Called from the segmentation callback while a capture runs: the share of
  // the frame the model calls a person, worst case over the capture.
  Processor.prototype.captureSawMask = function (data) {
    var cap = this.refCapture;
    var n = 0;
    for (var i = 0; i < data.length; i++) if (data[i] >= 128) n++;
    cap.present = Math.max(cap.present, data.length ? n / data.length : 0);
    cap.inferences++;
  };

  Processor.prototype.completeCapture = function () {
    var cap = this.refCapture;
    if (cap.present > REF_PRESENT_MAX) {
      this.finishCapture({ ok: false, reason: 'present' });
      return;
    }
    var W = this.refW, H = this.refH, k = 1 / cap.frames;
    var rgba = new Uint8Array(W * H * 4);
    for (var i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rgba[i]     = Math.round(cap.acc[j] * k);
      rgba[i + 1] = Math.round(cap.acc[j + 1] * k);
      rgba[i + 2] = Math.round(cap.acc[j + 2] * k);
      rgba[i + 3] = 255;
    }
    // The probe's copy, box-averaged down from the same average, so the CPU
    // check compares like with like.
    var SW = this.refSW, SH = this.refSH;
    var small = new Float32Array(SW * SH * 3);
    for (var sy = 0; sy < SH; sy++) {
      var y0 = Math.floor(sy * H / SH), y1 = Math.max(y0 + 1, Math.floor((sy + 1) * H / SH));
      for (var sx = 0; sx < SW; sx++) {
        var x0 = Math.floor(sx * W / SW), x1 = Math.max(x0 + 1, Math.floor((sx + 1) * W / SW));
        var r = 0, g = 0, b = 0, n = 0;
        for (var y = y0; y < y1; y++) {
          for (var x = x0; x < x1; x++) {
            var o = (y * W + x) * 4;
            r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; n++;
          }
        }
        var so = (sy * SW + sx) * 3;
        small[so] = r / n / 255; small[so + 1] = g / n / 255; small[so + 2] = b / n / 255;
      }
    }
    _plate = { w: W, h: H, rgba: rgba, sw: SW, sh: SH, small: small,
               aspect: W / H, deviceId: this.deviceId() };
    this.refLoaded = false;   // force the upload
    this.finishCapture({ ok: true });
  };

  Processor.prototype.finishCapture = function (result) {
    var cap = this.refCapture;
    if (!cap) return;
    clearTimeout(cap.timer);
    this.refCapture = null;
    cap.acc = null;
    if (result.ok) this.syncReference();
    else this.emitReference();
    cap.resolve(result);
  };

  // Every REF_STATS_MS, from the segmentation callback, which is the one place
  // a fresh model mask is in hand: compare a 64-wide copy of the camera to the
  // reference over the part of the frame the model calls room.
  //
  // Two answers come out. The per-channel gain is how far exposure and white
  // balance have drifted since the capture — webcams re-meter the moment you
  // walk back into the picture, and without this the whole room would read as
  // "different". And the share of that room that still matches says whether
  // the camera has moved or the lighting has changed: below REF_STALE_BELOW
  // the reference is set aside (eased out, not snapped), and it comes back
  // only above REF_FRESH_ABOVE, so a borderline room does not flicker between
  // the two.
  Processor.prototype.referenceStats = function (mask, mw, mh, now) {
    if (now - this.lastRefStats < REF_STATS_MS) return;
    this.lastRefStats = now;
    var p = _plate;
    if (!p || p.sw !== this.refSW || p.sh !== this.refSH) return;
    var SW = this.refSW, SH = this.refSH, px;
    try {
      this.refStatsCtx.drawImage(this.video, 0, 0, SW, SH);
      px = this.refStatsCtx.getImageData(0, 0, SW, SH).data;
    } catch (e) { return; }

    var room = [], cr = 0, cg = 0, cb = 0, pr = 0, pg = 0, pb = 0;
    for (var y = 0; y < SH; y++) {
      var my = Math.min(mh - 1, Math.floor((y + 0.5) * mh / SH));
      for (var x = 0; x < SW; x++) {
        var mx = Math.min(mw - 1, Math.floor((x + 0.5) * mw / SW));
        if (mask[my * mw + mx] >= 64) continue;   // the model sees you here
        var i = y * SW + x;
        room.push(i);
        cr += px[i * 4]; cg += px[i * 4 + 1]; cb += px[i * 4 + 2];
        pr += p.small[i * 3]; pg += p.small[i * 3 + 1]; pb += p.small[i * 3 + 2];
      }
    }
    // Too little of the room in view to judge — somebody leaning into the
    // camera. Keep the last verdict rather than guessing.
    if (room.length < REF_MIN_ROOM * SW * SH) return;

    var clampGain = function (c, q) {
      if (q < 1e-3) return 1;
      return Math.min(REF_GAIN_MAX, Math.max(REF_GAIN_MIN, (c / 255) / q));
    };
    var want = [clampGain(cr, pr), clampGain(cg, pg), clampGain(cb, pb)];
    for (var c = 0; c < 3; c++) this.refGain[c] += (want[c] - this.refGain[c]) * REF_GAIN_SMOOTH;

    var same = 0, g = this.refGain;
    for (var k = 0; k < room.length; k++) {
      var j = room[k];
      var score = refScore(px[j * 4] / 255, px[j * 4 + 1] / 255, px[j * 4 + 2] / 255,
                           Math.min(1, p.small[j * 3] * g[0]),
                           Math.min(1, p.small[j * 3 + 1] * g[1]),
                           Math.min(1, p.small[j * 3 + 2] * g[2]));
      if (score < REF_MATCH_MAX) same++;
    }
    this.refMatch = same / room.length;
    if (!this.refStale && this.refMatch < REF_STALE_BELOW) this.refStale = true;
    else if (this.refStale && this.refMatch > REF_FRESH_ABOVE) this.refStale = false;
    this.emitReference();
  };

  // --- background source ----------------------------------------------------

  Processor.prototype.applyBackground = function (mode) {
    var self = this;
    this.mode = normalizeMode(mode);
    this.syncDirect();
    if (this.mode.indexOf('preset:') === 0) {
      // A scene is a shader, not a download: switching to one is a compile
      // (once per scene per camera) and nothing else. The compile runs off the
      // page's thread where the driver allows it, and whatever was showing
      // keeps showing until it lands — a pick never freezes the call's video.
      // A scene that will not compile falls back to blur, as a missing image
      // does.
      var id = this.mode.slice(7);
      var want = this.mode;
      var gl = this.gl;
      this.bgReady = false;
      if (!gl) return Promise.resolve();
      // Read by keyedReason(): with nothing drawn yet, the keyed stream says
      // "compiling" rather than "not a scene".
      this.sceneCompiling = true;
      var ready = this.sceneRenderers[id] ? Promise.resolve(this.sceneRenderers[id])
                                      : VideoScenes.createRenderer(gl, id, this.sceneOpts());
      return ready.then(function (r) {
        if (self.stopped || self.gl !== gl) { if (r !== self.sceneRenderers[id]) r.dispose(); return; }
        self.sceneRenderers[id] = r;
        if (self.mode !== want) return;          // a later pick won
        self.ensureScene(id);
      }).catch(function (e) {
        if (self.mode === want) { self.sceneId = null; self.scene = null; }
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[VideoEffects] scene unavailable: ' + (e && e.message ? e.message : e));
        }
      }).then(function () {
        if (self.mode === want) self.sceneCompiling = false;
      });
    }
    this.sceneCompiling = false;
    this.sceneId = null;
    this.scene = null;
    if (this.mode === 'blur' || this.mode === 'off') {
      this.bgReady = false;
      return Promise.resolve();
    }
    var load = getCustomImage().then(function (blob) {
      if (!blob) throw new Error('no custom background stored');
      return loadBitmap(blob);
    });
    return load.then(function (bmp) {
      if (self.stopped || !self.gl) return;
      var gl = self.gl;
      gl.bindTexture(gl.TEXTURE_2D, self.texImg);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      self.bgAspect = bmp.width / bmp.height;
      self.bgReady = true;
      if (bmp.close) try { bmp.close(); } catch (e) { /* ignore */ }
    }).catch(function () {
      // A missing or corrupt image falls back to blur rather than to a black
      // rectangle, which would look like the camera had failed.
      self.bgReady = false;
    });
  };

  // --- scenes ---------------------------------------------------------------
  //
  // Allocate the scene's buffers (once), compile its program (once per scene),
  // and draw its first frame now, so the composite never samples an empty or
  // mip-incomplete texture. Throws if the program does not compile.
  Processor.prototype.ensureScene = function (id) {
    var gl = this.gl;
    if (!gl) return;
    id = VideoScenes.resolveId(id);
    if (!id) throw new Error('unknown scene');
    var want = VideoScenes.byId(id);
    var cw = this.canvas.width, ch = this.canvas.height;
    // The renderer first: what draws the scene decides its buffer (an engine
    // scene is drawn whole; the ray-marched fallback at its `res`).
    if (!this.sceneRenderers[id]) this.sceneRenderers[id] = VideoScenes.createRendererSync(gl, id, this.sceneOpts());
    var scale = this.sceneScaleSteps ? this.sceneScaleSteps[this.sceneScaleStep] : 1;
    var size = sceneBufferSize(cw, ch, scale, want, this.sceneRenderers[id].engine, this.softwareGL);
    var nw = size[0], nh = size[1];
    if (this.texScene && (nw !== this.sceneW || nh !== this.sceneH)) {
      // Another scene, another size: the buffers follow it.
      try { gl.deleteTexture(this.texScene); } catch (e) { /* ignore */ }
      try { gl.deleteFramebuffer(this.fbScene); } catch (e) { /* ignore */ }
      this.texScene = null;
      this.fbScene = null;
    }
    if (!this.texScene) {
      this.sceneW = nw;
      this.sceneH = nh;
      this.texScene = texture(gl, this.sceneW, this.sceneH, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      // Mipmapped: the light wrap reads a coarse level as "the light around
      // here", for the cost of one generateMipmap per scene frame. Generated
      // once now as well, so nothing ever samples it mip-incomplete (which
      // reads as black).
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);
      this.fbScene = framebuffer(gl, this.texScene);
      if (!this.texSoftA) this.allocSoft(this.segW, this.segH);
      if (!this.sceneStart) this.sceneStart = performance.now();
    }
    // The resolve is one small program for every scene. Without it the scene
    // is still a scene, only softer (its small buffer, stretched), so a failure
    // here is not a reason to fall back to the blur.
    if (this.pResolve === undefined) {
      try { this.pResolve = program(gl, VideoScenes.RESOLVE_FRAG); } catch (e) {
        console.warn('[VideoEffects] scene resolve unavailable: ' + (e && e.message ? e.message : e));
        this.pResolve = null;
      }
    }
    // The picture the redraws add up to, at the camera's own size, which does
    // not change while this context lives (a new capture size rebuilds it).
    // Not mipmapped: it is read one texel to one pixel.
    if (this.pResolve && !this.texSceneOut) {
      this.texSceneOut = [0, 1].map(function () {
        return texture(gl, cw, ch, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      });
      this.fbSceneOut = this.texSceneOut.map(function (t) { return framebuffer(gl, t); });
    }
    // Another scene (or the same one, picked again) starts its picture over.
    this.sceneAge = 0;
    this.sceneId = id;
    this.scene = want;
    // Each scene brings its own redraw rate; a new one starts at the top of
    // its ladder, and the governor walks it down again if it has to.
    this.sceneHzSteps = (want.hz || SCENE_HZ).slice();
    this.sceneStep = 0;
    this.lastScene = 0;
    this.drawScene(performance.now());
    this.buildSoft();
  };

  // The soft mask: the finished mask, shrunk to SOFT_LONG and blurred wide.
  // What the shadow and the light wrap read — a person's shadow on a wall a
  // metre behind them is that soft, and a wrap must fade in from the edge.
  Processor.prototype.allocSoft = function (segW, segH) {
    var gl = this.gl;
    var k = SOFT_LONG / Math.max(segW, segH);
    this.softW = Math.max(2, Math.round(segW * k));
    this.softH = Math.max(2, Math.round(segH * k));
    if (!this.texSoftA) {
      this.texSoftA = texture(gl, this.softW, this.softH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
      this.texSoftB = texture(gl, this.softW, this.softH, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
      this.fbSoftA = framebuffer(gl, this.texSoftA);
      this.fbSoftB = framebuffer(gl, this.texSoftB);
    } else {
      [this.texSoftA, this.texSoftB].forEach(function (t) {
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, this.softW, this.softH, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      }, this);
    }
    // Nobody, until the first mask says otherwise.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbSoftA);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };

  // Rebuilt from the finished mask once per inference, by the feather program
  // (coverage, not light — no gamma). Four draws on a buffer of ~2,000 pixels.
  Processor.prototype.buildSoft = function () {
    var gl = this.gl;
    if (!gl || !this.texSoftA || !this.maskPrimed) return;
    gl.useProgram(this.pFeather);
    this.bindTex(this.pFeather, 'uTex', 0, this.texMaskA);
    gl.uniform2f(uloc(gl, this.pFeather, 'uDir'), 1.5 / this.segW, 0);
    this.drawQuad(this.fbSoftB, this.softW, this.softH);
    this.bindTex(this.pFeather, 'uTex', 0, this.texSoftB);
    gl.uniform2f(uloc(gl, this.pFeather, 'uDir'), 0, 1.5 / this.segH);
    this.drawQuad(this.fbSoftA, this.softW, this.softH);
    this.bindTex(this.pFeather, 'uTex', 0, this.texSoftA);
    gl.uniform2f(uloc(gl, this.pFeather, 'uDir'), 1.6 / this.softW, 0);
    this.drawQuad(this.fbSoftB, this.softW, this.softH);
    this.bindTex(this.pFeather, 'uTex', 0, this.texSoftB);
    gl.uniform2f(uloc(gl, this.pFeather, 'uDir'), 0, 1.6 / this.softH);
    this.drawQuad(this.fbSoftA, this.softW, this.softH);
  };

  // The turn of the scene's camera: the phone's own, for a pipeline that is
  // drawing the scene for this device's camera.
  Processor.prototype.sceneView = function () { return _tilt; };

  // What a scene engine may spend on this pipeline's scene (shadow map size,
  // reflections, particles): see quality in src/scenes/engine.js.
  Processor.prototype.sceneOpts = function () { return { quality: 'full', mobile: IS_MOBILE }; };

  // Whether drawScene() will redraw on this frame (its own rate gate).
  Processor.prototype.sceneDue = function (now) {
    var hz = this.sceneHzSteps[this.sceneStep];
    return !this.lastScene || (now - this.lastScene) >= 1000 / hz;
  };

  // The scene's light, when the person chose one (sceneLight()): its exposure
  // and tint replace the measured ones in the look this pipeline draws AND
  // offers (keyedSnapshot() reads lookTarget), so a keyed peer draws the same
  // choice. The first time, before the camera has measured anything, it is
  // taken whole, so a pick does not fade in from the default day; a change in
  // the middle of a call eases in like any change of light. Not for a keyed
  // receiver (it has no fixLight): it draws the SENDER's look.
  Processor.prototype.fixLight = function () {
    var L = sceneLight();
    if (!L) return;
    var t = this.lookTarget;
    t.exposure = L.exposure;
    t.tint = L.tint.slice();
    if (!this.look.measured && !this.lightTaken) {
      this.look.exposure = L.exposure;
      this.look.tint = L.tint.slice();
      this.lightTaken = true;
    }
  };

  // Ease the look every frame; redraw the scene at its own, lower rate.
  Processor.prototype.drawScene = function (now) {
    var gl = this.gl;
    var dt = this.lastDraw ? (now - this.lastDraw) / 1000 : 0;
    this.lastDraw = now;
    if (this.fixLight) this.fixLight();
    VideoScenes.easeLook(this.look, this.lookTarget, Math.min(dt, 0.5));
    var hz = this.sceneHzSteps[this.sceneStep];
    if (this.lastScene && (now - this.lastScene) < 1000 / hz) return;
    this.lastScene = now;
    var r = this.sceneRenderers[this.sceneId];
    if (!r) return;
    // The clock starts where the chip's thumbnail was taken, so the first
    // frame is the picture that was picked.
    var t = VideoScenes.THUMB_TIME + (now - this.sceneStart) / 1000;
    var at = this.texSceneOut ? VideoScenes.JITTER[this.sceneLook++ % VideoScenes.JITTER.length] : null;
    // What a redraw costs, for sceneStats(): the GPU's own time where the
    // browser can say (a query, read a few frames later), and the time this
    // thread spends issuing it everywhere.
    if (!this.sceneTimer || this.sceneTimer.gl !== gl) this.sceneTimer = gpuTimer(gl);
    var timing = this.sceneTimer && this.sceneTimer.begin();
    var c0 = performance.now();
    r.draw(this.fbScene, this.sceneW, this.sceneH, t, this.look,
           at ? { jitter: at, detail: this.canvas.height } : null, this.sceneView());
    gl.bindTexture(gl.TEXTURE_2D, this.texScene);
    gl.generateMipmap(gl.TEXTURE_2D);
    if (at) this.resolveScene(at);
    if (timing) this.sceneTimer.end();
    this.sceneCpuMs = easeMs(this.sceneCpuMs, performance.now() - c0);
    if (this.sceneTimer) this.sceneGpuMs = this.sceneTimer.poll();
  };

  // What the scene costs this pipeline right now, for the settings' cost line
  // (VideoEffects.sceneStats()). Null without a scene.
  Processor.prototype.sceneStats = function () {
    if (!this.sceneId || !this.scene) return null;
    var hz = this.sceneHzSteps || [];
    return {
      id: this.sceneId,
      buffer: [this.sceneW, this.sceneH],
      picture: [this.canvas.width, this.canvas.height],
      hz: hz[this.sceneStep] || 0,
      hzTop: hz[0] || 0,
      // Walked down by the governor (resolution or redraw rate) on a device
      // that could not keep up.
      stepped: !!(this.sceneScaleStep || this.sceneStep),
      gpuMs: this.sceneGpuMs == null ? null : this.sceneGpuMs,
      cpuMs: this.sceneCpuMs == null ? null : this.sceneCpuMs,
      fps: this.achievedFps || null,
      targetFps: this.targetFps()
    };
  };

  // Add the redraw just made to the scene's picture at the camera's size: one
  // pass, from the picture so far into the other buffer, once per scene frame
  // — never per camera frame. See RESOLVE_FRAG in video-scenes.js.
  Processor.prototype.resolveScene = function (at) {
    var gl = this.gl, p = this.pResolve, from = this.sceneOut, to = 1 - from;
    gl.useProgram(p);
    this.bindTex(p, 'uCur', 0, this.texScene);
    this.bindTex(p, 'uHist', 1, this.texSceneOut[from]);
    gl.uniform2f(uloc(gl, p, 'uCurRes'), this.sceneW, this.sceneH);
    gl.uniform2f(uloc(gl, p, 'uOutRes'), this.canvas.width, this.canvas.height);
    gl.uniform2f(uloc(gl, p, 'uJitter'), at[0], at[1]);
    gl.uniform1f(uloc(gl, p, 'uAge'), Math.min(this.sceneAge, 255));
    gl.uniform1f(uloc(gl, p, 'uBloom'), (this.scene && this.scene.bloom) || 0);
    this.drawQuad(this.fbSceneOut[to], this.canvas.width, this.canvas.height);
    this.sceneOut = to;
    this.sceneAge++;
  };

  // Measure how the subject is lit, from a 32-wide copy of the frame and the
  // mask that has just come back. A few times a second is plenty: light
  // changes when somebody turns a lamp on, not frame to frame. See
  // VideoScenes.measureSubject() for what is read and why.
  Processor.prototype.sampleLook = function (mask, mw, mh, now) {
    if (now - this.lastLook < LOOK_SAMPLE_MS) return;
    this.lastLook = now;
    var pw = LOOK_PROBE_W, ph = Math.max(2, Math.round(pw * mh / mw));
    if (!this.lookCtx || this.lookCanvas.height !== ph) {
      this.lookCanvas = document.createElement('canvas');
      this.lookCanvas.width = pw; this.lookCanvas.height = ph;
      this.lookCtx = this.lookCanvas.getContext('2d', { willReadFrequently: true });
      this.lookPrev = null;
    }
    try {
      this.lookCtx.drawImage(this.video, 0, 0, pw, ph);
      var rgba = this.lookCtx.getImageData(0, 0, pw, ph).data;
      var grid = new Uint8Array(pw * ph);
      for (var y = 0; y < ph; y++) {
        var my = Math.min(mh - 1, Math.floor((y + 0.5) * mh / ph));
        for (var x = 0; x < pw; x++) {
          grid[y * pw + x] = mask[my * mw + Math.min(mw - 1, Math.floor((x + 0.5) * mw / pw))];
        }
      }
      var stats = VideoScenes.measureSubject(rgba, pw, ph, grid, this.lookPrev);
      this.lookPrev = grid;
      this.lookTarget = VideoScenes.lookFromStats(stats, this.lookTarget);
      this.fixLight();
      if (this.keyed) this.keyedLook(rgba, grid, pw * ph, now);
    } catch (e) { /* a frame that cannot be read leaves the last look standing */ }
  };

  // Two things only a keyed stream needs, from the same probe and mask grid.
  //
  // GREEN: a subject that is itself green cannot be keyed against green. A
  // green shirt never reaches full alpha at the receiver, so the receiver's
  // scene would show through it — while the sender's own self-view looks
  // perfect. So the share of the confident core that is clearly greener than
  // red and blue withholds keying, and a hysteresis (under half that share,
  // for five seconds) keeps a shirt at the threshold from flapping.
  //
  // edgeE: how green the subject's edge is, as the median e(camera) over the
  // pixels the model is unsure about (<= 0, since only a greener-than-grey
  // edge is ever a problem the other way). The receiver divides its raw alpha
  // by (1 - edgeE) in the band, which is what keeps a face's outline from
  // coming out lime. A slow number, eased like the look.
  Processor.prototype.keyedLook = function (rgba, grid, n, now) {
    var core = 0, green = 0, band = [];
    for (var i = 0; i < n; i++) {
      var r = rgba[i * 4] / 255, g = rgba[i * 4 + 1] / 255, b = rgba[i * 4 + 2] / 255;
      var e = g - Math.max(r, b), m = grid[i] / 255;
      if (m > 0.9) { core++; if (e > KEY_GREEN_E) green++; }
      if (m >= 0.3 && m <= 0.98) band.push(e);
    }
    var share = core ? green / core : 0;
    if (!this.keyGreen) {
      if (share > KEY_GREEN_ON) { this.keyGreen = true; this.keyGreenClear = 0; }
    } else if (share < KEY_GREEN_OFF) {
      if (!this.keyGreenClear) this.keyGreenClear = now;
      else if (now - this.keyGreenClear >= KEY_GREEN_HOLD_MS) { this.keyGreen = false; this.keyGreenClear = 0; }
    } else {
      this.keyGreenClear = 0;
    }
    if (band.length >= 3) {
      band.sort(function (x, y) { return x - y; });
      var target = Math.min(0, band[band.length >> 1]);
      if (!this.edgeEMeasured) {
        this.edgeE = target;
        this.edgeEMeasured = true;
      } else {
        var dt = Math.min(2, Math.max(0, (now - this.lastEdgeE) / 1000));
        this.edgeE += (target - this.edgeE) * (1 - Math.exp(-dt / KEY_EDGE_SMOOTH_S));
      }
      this.lastEdgeE = now;
    }
  };

  // CORNER: a subject reaching into a marker zone is cut there — the zones
  // are key whatever is in front of them — and the receiver would show a
  // square notch of scene where a head or a hand was. So keying is withheld
  // while the mask covers either zone, until it has stayed clear for a while.
  // From the segmentation callback, on the mask itself.
  Processor.prototype.keyedCorner = function (mask, mw, mh, now) {
    var W = this.canvas.width || mw, H = this.canvas.height || mh;
    var Z = KEY_MARKER.zone * Math.min(W, H);
    var zw = Math.max(1, Math.min(mw, Math.round(Z / W * mw)));
    var zh = Math.max(1, Math.min(mh, Math.round(Z / H * mh)));
    var tl = 0, tr = 0;
    for (var y = 0; y < zh; y++) {
      var row = y * mw;
      for (var x = 0; x < zw; x++) { tl += mask[row + x]; tr += mask[row + mw - 1 - x]; }
    }
    var cover = Math.max(tl, tr) / (255 * zw * zh);
    if (!this.keyCorner) {
      if (cover > KEY_CORNER_ON) { this.keyCorner = true; this.keyCornerClear = 0; }
    } else if (cover < KEY_CORNER_OFF) {
      if (!this.keyCornerClear) this.keyCornerClear = now;
      else if (now - this.keyCornerClear >= KEY_CORNER_HOLD_MS) { this.keyCorner = false; this.keyCornerClear = 0; }
    } else {
      this.keyCornerClear = 0;
    }
  };

  // Cover-fit: fill the frame, crop the overflow, never stretch.
  Processor.prototype.bgXform = function () {
    var frameAspect = this.canvas.width / this.canvas.height;
    var a = this.bgAspect || 1;
    var x;
    if (a > frameAspect) {
      var sx = frameAspect / a;
      x = [sx, 1, (1 - sx) / 2, 0];
    } else {
      var sy = a / frameAspect;
      x = [1, sy, 0, (1 - sy) / 2];
    }
    // Parallax: a custom image slides with the same { yaw, pitch } that turns a
    // scene. The window is zoomed in a little (eased, so the first tilt does not
    // pop) to leave the room to slide without clamping at the image's edge.
    var now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    var dt = this._parAt ? Math.min(0.25, (now - this._parAt) / 1000) : 0;
    this._parAt = now;
    var want = _tilt ? 1 : 0, k = this._parK || 0;
    k += (want - k) * (1 - Math.exp(-dt / 0.25));
    if (Math.abs(want - k) < 0.002) k = want;
    this._parK = k;
    if (k <= 0) return x;
    var z = 1 / (1 + BG_PARALLAX_ZOOM * k);
    var cx = x[2] + x[0] / 2, cy = x[3] + x[1] / 2;
    var w = x[0] * z, h = x[1] * z;
    var yaw = 0, pitch = 0;
    if (_tilt) {
      yaw = Math.max(-1, Math.min(1, _tilt.yaw / KEY_TILT.yaw));
      pitch = Math.max(-1, Math.min(1, _tilt.pitch / KEY_TILT.pitch));
    }
    // Room slides left as the camera turns right: the window moves right.
    // Pitch up slides the room down: the window moves up (flip y runs down).
    var mx = (x[0] - w) / 2, my = (x[1] - h) / 2;
    cx += yaw * mx * k;
    cy -= pitch * my * k;
    return [w, h, cx - w / 2, cy - h / 2];
  };

  // --- per-frame work -------------------------------------------------------

  // One frame callback in flight at a time: onFrame() asks for the next one
  // before anything else, and a re-arm after a new source (repoint()) must
  // never start a second loop beside it. None at all while `_held`: a new
  // source has no frame yet (see repointVideo()).
  Processor.prototype.pump = function () {
    if (this.stopped || this._held || this._rvfc || this._raf) return;
    var self = this;
    if (this.video.requestVideoFrameCallback) {
      this._rvfc = this.video.requestVideoFrameCallback(function () { self._rvfc = 0; self.onFrame(); });
    } else {
      this._raf = requestAnimationFrame(function () { self._raf = 0; self.onFrame(); });
    }
  };

  Processor.prototype.unpump = function () {
    if (this._rvfc && this.video.cancelVideoFrameCallback) {
      try { this.video.cancelVideoFrameCallback(this._rvfc); } catch (e) { /* ignore */ }
    }
    if (this._raf) cancelAnimationFrame(this._raf);
    this._rvfc = 0;
    this._raf = 0;
  };

  // A new stream behind the hidden <video>, with the frame loop held off
  // until it has a picture — see repointVideo() for the crash this avoids.
  Processor.prototype.repoint = function (stream) {
    var self = this, gen = this._srcGen = (this._srcGen || 0) + 1;
    return repointVideo(this.video, stream,
      function () { self._held = true; self.unpump(); },
      function () { self._held = false; self.pump(); },
      function () { return !self.stopped && self._srcGen === gen; });
  };

  Processor.prototype.onFrame = function () {
    if (this.stopped) return;
    this.pump();                                  // schedule the next one first
    if (this.keyed) this.checkKeyedState(performance.now());
    if (this.paused || document.hidden ||
        !this.gl || this.video.readyState < 2 || !this.video.videoWidth) {
      // Restart the measurement window. Carrying it across a pause would
      // measure a handful of frames over minutes of wall clock and step the
      // effect down — or off — for no reason at all.
      this.frames = 0;
      this.windowStart = 0;
      return;
    }

    // A phone turned: the camera now delivers the other way up, but the canvas
    // (and every buffer sized from it) still has the old shape, so the picture
    // is stretched into it. Rebuild for the new shape, as setSource() does.
    if (this.followCameraShape()) return;

    var now = performance.now();
    if (this.refCapture) this.captureStep();
    if (this.segmenter && (now - this.lastSeg) >= this.segInterval) {
      this.lastSeg = now;
      this.runSegment(now);
    }
    this.draw(now);
    if (this.manualFrames && this.track && this.track.requestFrame) {
      try { this.track.requestFrame(); } catch (e) { /* track ended */ }
    }
    this.requestKeyedFrame();
    this.measure(now);
  };

  Processor.prototype.followCameraShape = function () {
    if (this.rebuilding) return true;
    var vw = this.video.videoWidth, vh = this.video.videoHeight;
    var cw = this.canvas.width, ch = this.canvas.height;
    if (!vw || !vh || !cw || !ch) return false;
    // Orientation, not size: a few pixels either way is not a turned phone.
    if ((vw >= vh) === (cw >= ch)) return false;
    var self = this;
    this.rebuilding = true;
    this.refLoaded = false;
    this.releaseGL();
    this.initGL();
    this.applyBackground(this.mode).then(function () {
      self.rebuilding = false;
    }, function () {
      self.rebuilding = false;
    });
    return true;
  };

  Processor.prototype.runSegment = function (now) {
    var self = this;
    // segmentForVideo rejects a non-increasing timestamp outright.
    var ts = Math.max(Math.round(now), this.lastTs + 1);
    this.lastTs = ts;
    try {
      // Segment a downscaled copy, not the camera frame. ImageSegmenter returns
      // its mask at the size of whatever you hand it, so passing the raw video
      // means reading back a full-resolution mask every inference and then
      // resampling it — expensive, and lossy in the one direction that clips
      // the subject. The model resizes its input internally anyway, so nothing
      // is lost by doing the downscale ourselves.
      this.sampleLight(now);
      if (this.lightFilterOk) {
        this.segCtx.filter = this.lightGain > 1.01
          ? 'brightness(' + this.lightGain.toFixed(3) + ') contrast(' +
            this.lightContrast.toFixed(3) + ')'
          : 'none';
      }
      this.segCtx.drawImage(this.video, 0, 0, this.segW, this.segH);
      var cmpOn = _cmp.on && this === _active, cmpT0 = cmpOn ? performance.now() : 0;
      this.segmenter.segmentForVideo(this.segCanvas, ts, function (result) {
        var masks = result && result.confidenceMasks;
        // The selfie model publishes a single confidence mask ("selfie"); other
        // segmenters put the person at index 1 behind the background.
        var mask = masks && (masks.length > 1 ? masks[1] : masks[0]);
        if (!mask) return;
        self._maskCount = masks.length;
        try {
          var data = mask.getAsUint8Array();
          if (cmpOn) self.cmpPrimary(data, mask.width, mask.height, performance.now() - cmpT0);
          // BackgroundMattingV2 judges "is anybody there" against the OLD
          // picture, and is being swapped out for the capture (syncBgm()).
          if (self.refCapture && self.engine !== 'bgm') self.captureSawMask(data);
          self.uploadMask(data, mask.width, mask.height);
          var fgOut = result.rvm || result.bgm;
          if (fgOut && fgOut.fg) self.uploadFg(fgOut);
          if (self.engine === 'bgm') self.bgmCoverNote(data, now);
          if (self.keyed) self.keyedCorner(data, mask.width, mask.height, now);
          // Read here and nowhere else: the mask's lifetime ends with this
          // callback.
          if (self.silhouette) self.silhouetteNote(data, mask.width, mask.height, now);
          if (self.motionComp) self.motionNote(data, mask.width, mask.height);
          if (self.refLoaded) self.referenceStats(data, mask.width, mask.height, now);
          if (self.sceneId) {
            self.buildSoft();
            self.sampleLook(data, mask.width, mask.height, now);
          }
        } catch (e) { /* the mask's lifetime ends with this callback */ }
      });
      // The other engines, on this very frame (see Live engine comparison).
      if (cmpOn) this.cmpFeed(now);
    } catch (e) {
      // A single failed inference must not take the call's video with it.
      this.segFailures = (this.segFailures || 0) + 1;
      if (this.segFailures > 30) this.giveUp('segmentation kept failing');
    }
  };

  // Measure the scene and ease the gain toward what it asks for.
  //
  // On its own clock, not the segmenter's: the room's lighting changes on the
  // scale of somebody turning a lamp on, and re-measuring every inference
  // would be work spent to track nothing. Eased rather than applied outright,
  // because a gain that jumps when you lean forward makes the mask breathe —
  // and the mask is the only thing this gain is for.
  Processor.prototype.sampleLight = function (now) {
    if (!this.lightAdapt || !this.lightFilterOk || !this.lumaCtx) {
      this.lightGain = 1; this.lightContrast = 1;
      return;
    }
    if (now - this.lastLight < LIGHT_SAMPLE_MS) return;
    this.lastLight = now;

    var mean;
    try {
      this.lumaCtx.drawImage(this.video, 0, 0, LIGHT_GRID_W, LIGHT_GRID_H);
      var px = this.lumaCtx.getImageData(0, 0, LIGHT_GRID_W, LIGHT_GRID_H).data;
      // The centre half, in both axes — see lightPlan() for why not the whole
      // frame.
      var x0 = Math.floor(LIGHT_GRID_W * 0.25), x1 = Math.ceil(LIGHT_GRID_W * 0.75);
      var y0 = Math.floor(LIGHT_GRID_H * 0.25), y1 = Math.ceil(LIGHT_GRID_H * 0.75);
      var sum = 0, n = 0;
      for (var y = y0; y < y1; y++) {
        for (var x = x0; x < x1; x++) {
          var i = (y * LIGHT_GRID_W + x) * 4;
          // Rec. 709 luma on the encoded values, which is the space the gain
          // is applied in too.
          sum += (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
          n++;
        }
      }
      mean = n ? sum / n : 1;
    } catch (e) {
      // A tainted or not-yet-decodable frame is not a reason to leave a stale
      // gain applied.
      this.lightGain = 1; this.lightContrast = 1;
      return;
    }

    var want = lightPlan(mean);
    this.lightGain += (want.gain - this.lightGain) * LIGHT_SMOOTH;
    this.lightContrast += (want.contrast - this.lightContrast) * LIGHT_SMOOTH;
    this.lightMean = mean;
  };

  Processor.prototype.uploadMask = function (data, w, h) {
    var gl = this.gl;
    if (!gl) return;
    var W = this.segW, H = this.segH;
    var dg = _diag.on && this === _active;

    gl.bindTexture(gl.TEXTURE_2D, this.texMaskRaw);
    if (w !== W || h !== H) {
      // Should not happen now that we control the input size, but a mask of an
      // unexpected shape is better re-allocated than silently misread.
      this.segW = w; this.segH = h;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, data);
      this.resizeMaskBuffers(w, h);
      gl.bindTexture(gl.TEXTURE_2D, this.texMaskRaw);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RED, gl.UNSIGNED_BYTE, data);
    }
    // The raw mask and the model's input, exactly as handed over (nothing has
    // touched either yet).
    if (dg) this.diagIngest(data, this.segW, this.segH);

    // Temporal blend, into a state buffer of its OWN.
    //
    // This separation is the whole point, and collapsing it is a genuinely
    // nasty bug: feed the *finished* mask back in as `uPrev` and the dilate and
    // the feather are re-applied to their own output on every single inference.
    // They compound. Measured, at 15 Hz: the silhouette's 50% point crept 10.7
    // texels OUTSIDE the subject and the feather ramp reached ~4x its
    // configured width, so a wide halo around the person stayed sharp
    // permanently — which reads, from the outside, as "the blur isn't strong
    // enough", and no amount of blur radius can fix it because the blur is not
    // what is wrong.
    //
    // So `uPrev` must be the previous *blended* mask, never a processed one.
    // The very first mask is taken whole, otherwise the first second of video
    // fades in from an empty matte.
    // Uploaded first: texImage2D acts on whichever unit is active, so doing it
    // between the binds below would replace one of them.
    // The model's input, this inference and the last (see HOLD_*). The very
    // first has nothing before it, so it is its own predecessor.
    var held = window.__voxalHold !== false && this.maskPrimed && this.segSeen > 0;
    var tn = this.texSegPrev; this.texSegPrev = this.texSegNow; this.texSegNow = tn;
    gl.bindTexture(gl.TEXTURE_2D, this.texSegNow);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.segCanvas);
    this.segSeen++;
    this.maskChain(this, held, dg);
  };

  // From a raw mask to the finished one: temporal blend, core, hole fill,
  // dilate, feather. `S` holds the mask textures and the engine's own edge,
  // cut and blend: the Processor itself for the engine that drives the call,
  // or one of the split view's sets (splitSet) for a compared engine, so that
  // every engine's picture goes through this one chain and none through a
  // copy of it. `held` is the camera-motion hold, for the Processor's own
  // mask only (a guest's mask may arrive frames late); `dg` the diagnostic's
  // hooks, likewise.
  Processor.prototype.maskChain = function (S, held, dg) {
    var gl = this.gl;
    var W = S.segW, H = S.segH;
    gl.useProgram(this.pMix);
    this.bindTex(this.pMix, 'uPrev', 0, S.texMaskS);
    this.bindTex(this.pMix, 'uNext', 1, S.texMaskRaw);
    this.bindTex(this.pMix, 'uCamNow', 2, this.texSegNow);
    this.bindTex(this.pMix, 'uCamPrev', 3, this.texSegPrev);
    gl.uniform2f(uloc(gl, this.pMix, 'uCamTexel'), 1 / this.segW, 1 / this.segH);
    gl.uniform1f(uloc(gl, this.pMix, 'uHold'), held ? 1 : 0);
    // window.__voxalMaskBlend = [up, down]: the matting bench's A/B switch.
    var mbw = maskBlendFor(S.engine);
    var mb = window.__voxalMaskBlend || [mbw, mbw];
    gl.uniform1f(uloc(gl, this.pMix, 'uAlphaUp'), S.maskPrimed ? mb[0] : 1.0);
    gl.uniform1f(uloc(gl, this.pMix, 'uAlphaDown'), S.maskPrimed ? mb[1] : 1.0);
    gl.uniform1f(uloc(gl, this.pMix, 'uCut'), S.maskCut);
    this.drawQuad(S.fbMaskSB, W, H);

    // Swap the state pair: texMaskS is the blend's memory, and nothing
    // downstream ever writes to it.
    var ts = S.texMaskS, fs = S.fbMaskS;
    S.texMaskS = S.texMaskSB; S.fbMaskS = S.fbMaskSB;
    S.texMaskSB = ts; S.fbMaskSB = fs;

    // Everything from here is a fresh derivation of that state into the work
    // pair, discarded and rebuilt next inference.
    //
    // Dilate before feathering. Everything downstream shrinks the subject a
    // little — the feather blur, the smoothstep, and the mask's own lag behind
    // a moving frame — so expand it first and let those take the slack back.
    // Separable, like the blur: two passes of a 3-tap max.
    //
    // First, while a reference is loaded, the core it is never asked about:
    // the blended mask eroded by REF_CORE_ERODE, as two 3-tap min passes per
    // axis at half that stride (taps at 0, ±s, ±2s — no gaps for a sliver to
    // slip through). The work pair is scratch, exactly as for the dilate.
    if (this.refLoaded || this.refOn) {
      var es = REF_CORE_ERODE / 2;
      gl.useProgram(this.pErode);
      this.bindTex(this.pErode, 'uTex', 0, S.texMaskS);
      gl.uniform2f(uloc(gl, this.pErode, 'uDir'), es / W, 0);
      this.drawQuad(S.fbMaskB, W, H);
      this.bindTex(this.pErode, 'uTex', 0, S.texMaskB);
      this.drawQuad(S.fbMaskA, W, H);
      this.bindTex(this.pErode, 'uTex', 0, S.texMaskA);
      gl.uniform2f(uloc(gl, this.pErode, 'uDir'), 0, es / H);
      this.drawQuad(S.fbMaskB, W, H);
      this.bindTex(this.pErode, 'uTex', 0, S.texMaskB);
      this.drawQuad(S.fbCore, W, H);
    }

    // With the empty-room reference in use the band reaches a little further:
    // the reference can only give back what is inside it.
    var dilate = (typeof window.__voxalDilate === 'number' ? window.__voxalDilate : S.edge.dilate) +
      (this.refWeight > 0.5 ? REF_DILATE_EXTRA : 0);
    var dilateSrc = S.texMaskS;
    if (window.__voxalHoleFill !== false) {
      gl.useProgram(this.pHole);
      this.bindTex(this.pHole, 'uTex', 0, S.texMaskS);
      gl.uniform2f(uloc(gl, this.pHole, 'uTexel'), 1 / W, 1 / H);
      this.drawQuad(S.fbMaskSB, W, H);
      dilateSrc = S.texMaskSB;
    }
    gl.useProgram(this.pDilate);
    this.bindTex(this.pDilate, 'uTex', 0, dilateSrc);
    gl.uniform2f(uloc(gl, this.pDilate, 'uDir'), dilate / W, 0);
    this.drawQuad(S.fbMaskB, W, H);

    this.bindTex(this.pDilate, 'uTex', 0, S.texMaskB);
    gl.uniform2f(uloc(gl, this.pDilate, 'uDir'), 0, dilate / H);
    this.drawQuad(S.fbMaskA, W, H);
    // fbMaskA holds the dilated mask until the feather overwrites it below.
    if (dg) this.diagKeepDilated();

    // Feather: blur the dilated mask so the composite's smoothstep has a real
    // gradient to work with instead of the model's staircase. Its own program
    // rather than the background's — coverage is not light, so this one must
    // NOT be gamma-corrected, or the ramp would be bent and the edge would land
    // somewhere other than where MASK_DILATE put it.
    gl.useProgram(this.pFeather);
    this.bindTex(this.pFeather, 'uTex', 0, S.texMaskA);
    gl.uniform2f(uloc(gl, this.pFeather, 'uDir'), S.edge.feather / W, 0);
    this.drawQuad(S.fbMaskB, W, H);

    this.bindTex(this.pFeather, 'uTex', 0, S.texMaskB);
    gl.uniform2f(uloc(gl, this.pFeather, 'uDir'), 0, S.edge.feather / H);
    this.drawQuad(S.fbMaskA, W, H);

    // texMaskA is the finished mask, by construction rather than by a swap —
    // the work pair has a fixed direction now, so there is no way for the
    // feedback above to come back.
    S.maskPrimed = true;
    if (dg) this.diagMarkFresh();
  };

  // RVM's (or BackgroundMattingV2's) foreground colour (RGBA, its input's
  // size), for the composite's uFg.
  Processor.prototype.uploadFg = function (r) {
    var gl = this.gl;
    if (!gl) return;
    if (!this.texFg) this.texFg = texture(gl, 0, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    gl.bindTexture(gl.TEXTURE_2D, this.texFg);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, r.width, r.height, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                  new Uint8Array(r.fg.buffer, r.fg.byteOffset, r.fg.length));
    this.fgReady = true;
  };

  // Re-allocate just the mask ping-pong for a new mask shape, leaving the
  // camera and blur buffers alone.
  Processor.prototype.resizeMaskBuffers = function (w, h) {
    var gl = this.gl;
    [this.texMaskS, this.texMaskSB, this.texMaskA, this.texMaskB, this.texCore].forEach(function (t) {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    });
    this.maskPrimed = false;
    if (this.segCanvas) { this.segCanvas.width = w; this.segCanvas.height = h; }
    if (this.texSoftA) this.allocSoft(w, h);
  };

  Processor.prototype.draw = function (now) {
    var gl = this.gl;
    var w = this.canvas.width, h = this.canvas.height;
    if (now === undefined) now = performance.now();

    // Longpipe's own blurred picture, when it is live and nothing reads our
    // composite (a keyed sender does): drawn as is, no mask, no reference, no
    // composite. Anything short of live is Voxal's blur below.
    var direct = (this.segmenter && this.segmenter.directFrame && !(this.keyed && this.keyed.demand > 0))
      ? this.segmenter.directFrame() : null;
    // The diagnostic's split view (see "Split view" further down) needs the
    // composite even when the call gets Longpipe's own picture, so it runs
    // the whole frame on the camera and puts the direct picture out last.
    var split = _split.on && this === _active;
    gl.bindTexture(gl.TEXTURE_2D, this.texCam);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, (direct && !split) ? direct : this.video);
    } catch (e) {
      return;   // the source can vanish mid-teardown
    }
    if (direct && !split) {
      this.drawDirect(this.texCam, w, h);
      return;
    }
    if (split) this.splitPrepare();

    // The empty-room reference: ease its weight toward whether it should be
    // used, and while it carries any weight, compare this frame to it.
    this.learnStep(now);
    var refSrc = this.referenceSource();
    var refWant = refSrc ? 1 : 0;
    this.refWeight += (refWant - this.refWeight) * REF_FADE;
    if (refWant === 0 && this.refWeight < 0.001) this.refWeight = 0;
    if (this.refWeight > 0) {
      var learned = refSrc !== 'captured';
      gl.useProgram(this.pRef);
      this.bindTex(this.pRef, 'uCam', 0, this.texCam);
      this.bindTex(this.pRef, 'uPlate', 1, learned ? this.texLearnA : this.texPlate);
      this.bindTex(this.pRef, 'uPrev', 2, this.texRefA);
      // The learned picture follows the camera's exposure by itself.
      var rg = learned ? [1, 1, 1] : this.refGain;
      gl.uniform3f(uloc(gl, this.pRef, 'uGain'), rg[0], rg[1], rg[2]);
      gl.uniform2f(uloc(gl, this.pRef, 'uShift'), learned ? this.shift[0] : 0, learned ? this.shift[1] : 0);
      gl.uniform2f(uloc(gl, this.pRef, 'uOff'), 0.25 / this.refW, 0.25 / this.refH);
      gl.uniform1f(uloc(gl, this.pRef, 'uAlpha'), REF_TEMPORAL);
      this.drawQuad(this.fbRefB, this.refW, this.refH);
      // A is always the newest answer, and the next frame's memory.
      var rt = this.texRefA, rf = this.fbRefA;
      this.texRefA = this.texRefB; this.fbRefA = this.fbRefB;
      this.texRefB = rt; this.fbRefB = rf;
    }

    // Segmentation diagnostic: only on the frame that follows an inference
    // (the camera frame just uploaded is the one that inference saw), and
    // only while the panel is open. `dgl` is null otherwise.
    var dgl = (_diag.on && this === _active) ? this.diagBegin(w, h) : null;

    var useScene = !!this.sceneId;
    var useImage = !useScene && this.bgReady && this.mode !== 'blur';
    if (useScene) this.drawScene(now);
    if (!useImage && !useScene) {
      // Box downsample into the blur buffer, then one H+V pair per stride in
      // blurSteps — widening each time, so the whole chain reaches a wide-lens
      // radius while every individual pass is still sampling detail it can see.
      gl.useProgram(this.pDown);
      this.bindTex(this.pDown, 'uTex', 0, this.texCam);
      gl.uniform2f(uloc(gl, this.pDown, 'uOff'), 0.25 / this.blurW, 0.25 / this.blurH);
      this.drawQuad(this.fbBlurA, this.blurW, this.blurH);

      gl.useProgram(this.pBlur);
      for (var pass = 0; pass < this.blurSteps.length; pass++) {
        var step = this.blurSteps[pass];
        this.bindTex(this.pBlur, 'uTex', 0, this.texBlurA);
        gl.uniform2f(uloc(gl, this.pBlur, 'uDir'), step / this.blurW, 0);
        this.drawQuad(this.fbBlurB, this.blurW, this.blurH);

        this.bindTex(this.pBlur, 'uTex', 0, this.texBlurB);
        gl.uniform2f(uloc(gl, this.pBlur, 'uDir'), 0, step / this.blurH);
        this.drawQuad(this.fbBlurA, this.blurW, this.blurH);
      }
    }

    // Every composite bind below is explicit, so the diagnostic's own texture
    // units cannot leak into the frame.
    if (dgl) this.diagPanes(dgl, false);
    gl.useProgram(this.pComp);
    this.bindTex(this.pComp, 'uSharp', 0, this.texCam);
    this.bindTex(this.pComp, 'uBlur', 1, this.texBlurA);
    this.bindTex(this.pComp, 'uImage', 2, this.texImg);
    this.bindTex(this.pComp, 'uMask', 3, this.texMaskA);
    this.bindTex(this.pComp, 'uRef', 4, this.texRefA);
    this.bindTex(this.pComp, 'uCore', 5, this.texCore);
    // Bound in every mode — a sampler with nothing behind it is an error on
    // some drivers even in a branch that never reads it.
    this.bindTex(this.pComp, 'uScene', 6,
                 (this.texSceneOut && this.texSceneOut[this.sceneOut]) || this.texScene || this.texImg);
    this.bindTex(this.pComp, 'uSceneEnv', 9, this.texScene || this.texImg);
    this.bindTex(this.pComp, 'uSoft', 7, this.texSoftA || this.texMaskA);
    gl.uniform1f(uloc(gl, this.pComp, 'uRefOn'), this.refWeight);
    this.bindTex(this.pComp, 'uSilP', 11, this.texSilP);
    this.bindTex(this.pComp, 'uSilC', 12, this.texSilC);
    gl.uniform1f(uloc(gl, this.pComp, 'uSilStrength'), this.silStrength);
    var sb = this.silBody;
    gl.uniform4f(uloc(gl, this.pComp, 'uBody'), sb ? sb[0] : 0, sb ? sb[1] : 0, sb ? sb[2] : 0, sb ? sb[3] : 0);
    gl.uniform1f(uloc(gl, this.pComp, 'uBodyOn'), sb ? 1 : 0);
    gl.uniform1f(uloc(gl, this.pComp, 'uSil'), (this.silhouette && this.silOn && this.refOn && !this.paused) ? 1 : 0);
    gl.uniform1f(uloc(gl, this.pComp, 'uBgMode'), useScene ? 2 : useImage ? 1 : 0);
    var sh = this.shadowPlan();
    gl.uniform2f(uloc(gl, this.pComp, 'uShadowOff'), sh.offX, sh.offY);
    // __voxalShadowScale / __voxalWrapScale: bench switches (scripts/integration-bench.mjs)
    // that scale the scene's shadow on you and its light on you, 0 = off.
    var shS = typeof window.__voxalShadowScale === 'number' ? window.__voxalShadowScale : 1;
    var wrS = typeof window.__voxalWrapScale === 'number' ? window.__voxalWrapScale : 1;
    gl.uniform2f(uloc(gl, this.pComp, 'uShadow'), sh.cast * shS, sh.contact * shS);
    gl.uniform1f(uloc(gl, this.pComp, 'uWrap'), useScene && this.scene ? this.scene.wrap * wrS : 0);
    gl.uniform2f(uloc(gl, this.pComp, 'uEdge'), this.edge.lo, this.edge.hi);
    gl.uniform1f(uloc(gl, this.pComp, 'uDecon'), typeof window.__voxalDecon === 'number' ? window.__voxalDecon : this.decon);
    gl.uniform1f(uloc(gl, this.pComp, 'uMotion'), window.__voxalNoEdgeMotion ? 0 : Math.min(1, Math.max(0, this.look.motion || 0)));
    gl.uniform1f(uloc(gl, this.pComp, 'uHair'), window.__voxalNoHairRefine ? 0 : HAIR_MIX);
    // RVM: mix in linear light with its own foreground colour in the band
    // (together they took the old room's share of its edge from ~6% to ~2%).
    // Both are switches for the bench on any engine.
    var lin = typeof window.__voxalLinearComposite === 'boolean' ? window.__voxalLinearComposite : this.engine === 'rvm';
    gl.uniform1f(uloc(gl, this.pComp, 'uLinear'), lin ? 1 : 0);
    var fgOn = !!(this.fgReady && ((this.engine === 'rvm' && window.__voxalRvmFg !== false) ||
                                   (this.engine === 'bgm' && window.__voxalBgmFg !== false)));
    this.bindTex(this.pComp, 'uFg', 10, fgOn ? this.texFg : this.texImg);
    gl.uniform1f(uloc(gl, this.pComp, 'uFgOn'), fgOn ? 1 : 0);
    filmUniform(gl, this.pComp, this.look.exposure);
    var x = this.bgXform();
    gl.uniform4f(uloc(gl, this.pComp, 'uBgXform'), x[0], x[1], x[2], x[3]);
    // The panes that need the composite's state, then the copy out. The real
    // frame is drawn over all of it just below, full viewport, so what is
    // published is exactly what it is without the diagnostic.
    if (dgl) this.diagPanes(dgl, true);
    if (split) this.splitDraw(w, h, direct, fgOn, lin);
    if (direct) {
      // Only with the split view up (the early return above otherwise).
      gl.bindTexture(gl.TEXTURE_2D, this.texCam);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, direct);
      } catch (e) { return; }
      this.drawDirect(this.texCam, w, h);
      return;
    }
    if (this.keyed && this.keyed.demand > 0) this.drawKeyed(w, h);
    else this.drawQuad(null, w, h);
  };

  // Longpipe's own picture, as is: the downsample program with a
  // quarter-texel offset is a copy.
  Processor.prototype.drawDirect = function (tex, w, h) {
    var gl = this.gl;
    gl.useProgram(this.pDown);
    this.bindTex(this.pDown, 'uTex', 0, tex);
    gl.uniform2f(uloc(gl, this.pDown, 'uOff'), 0.25 / w, 0.25 / h);
    gl.uniform1f(uloc(gl, this.pDown, 'uFlip'), 1);
    this.drawQuad(null, w, h);
    gl.uniform1f(uloc(gl, this.pDown, 'uFlip'), 0);
  };

  // --- the keyed output -----------------------------------------------------
  //
  // A second track from the same pipeline: the person over the key colour,
  // for the peers who draw the scene themselves. It is a plain 2D canvas,
  // filled by copying the GL canvas between two draws of the composite
  // program in one task — keyed first, copied out, then the composite drawn
  // over it, so the GL canvas (and every peer on the composite track) ends
  // the frame exactly as it always did. With preserveDrawingBuffer off the
  // back buffer only holds the keyed frame until the task ends, which is why
  // the copy must happen right there.
  //
  // It lives as long as the processor and costs nothing until main.js says
  // how many senders are on it (setKeyedDemand): no keyed draw, no copy, no
  // capture while nobody is watching.
  Processor.prototype.keyedOutput = function () {
    if (this.keyed) return this.keyed.track;
    if (this.stopped || !this.stream) return null;
    var c = document.createElement('canvas');
    c.width = this.canvas.width || 2;
    c.height = this.canvas.height || 2;
    var ctx = c.getContext('2d', { alpha: false });
    if (!ctx || typeof c.captureStream !== 'function') return null;
    var cs = c.captureStream(0);
    var track = cs.getVideoTracks()[0];
    var manual = true;
    if (!track || typeof track.requestFrame !== 'function') {
      // Safari, as in start(): no requestFrame, so the browser pulls frames.
      try { cs.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      cs = c.captureStream(this.targetFps());
      track = cs.getVideoTracks()[0];
      manual = false;
    }
    if (!track) return null;
    // A camera suspended in the background has its tracks disabled; one made
    // in the meantime must not be the exception.
    track.enabled = !this.paused;
    if (_keyedTracks) _keyedTracks.add(track);
    track._voxalKeyed = true;
    this.keyed = {
      canvas: c, ctx: ctx, capture: cs, track: track, manual: manual,
      demand: 0, pending: false, tilt: false,
      checked: false, failed: false,
      copyTimes: [], slow: false,
      sent: null, sentAt: 0
    };
    // What main.js is about to read anyway, so the first frame does not
    // announce it back.
    this.keyed.sent = this.keyedSnapshot();
    this.keyed.sentAt = performance.now();
    return track;
  };

  // Why keying is withheld right now, or null when it is not. The keyed canvas
  // still carries a frame while withheld — the composite, unmarked — so a
  // peer on the keyed track passes it through and needs no swap.
  Processor.prototype.keyedReason = function () {
    var k = this.keyed;
    if (k && k.failed) return 'self-check';
    if (k && k.slow) return 'slow-copy';
    if (this.mode.indexOf('preset:') !== 0) return 'mode';
    // A scene somebody added is a file only this device has.
    if (this.scene && this.scene.custom) return 'custom';
    if (!this.sceneId) return this.sceneCompiling ? 'compiling' : 'mode';
    if (this.keyGreen) return 'green';
    if (this.keyCorner) return 'corner';
    return null;
  };

  function round3(v) { return Math.round(v * 1000) / 1000; }

  Processor.prototype.keyedSnapshot = function () {
    if (!this.keyed) return null;
    var reason = this.keyedReason();
    // The look as measured, not as eased: the receiver eases toward it on its
    // own clock, as this end does.
    var L = this.lookTarget;
    return {
      scene: reason ? null : this.sceneId,
      reason: reason,
      size: [this.canvas.width, this.canvas.height],
      look: {
        tint: L.tint.map(round3),
        exposure: round3(L.exposure),
        dirX: round3(L.dirX),
        dirY: round3(L.dirY),
        hard: round3(L.hard),
        side: L.side < 0 ? -1 : 1
      },
      edgeE: round3(this.edgeE),
      tilt: !!this.keyed.tilt
    };
  };

  // Tell main.js when what it would put in an offer has changed. A new scene,
  // a new reason, a new size or the light moving to the other side is news
  // at once; the look drifting a little is news at most every KEY_STATE_MS,
  // because every announcement is a message to every peer. Held back while
  // setSource() rebuilds the context: the scene goes away for the length of a
  // compile and comes back, and the peers need to hear about neither.
  Processor.prototype.checkKeyedState = function (now) {
    var k = this.keyed;
    if (!k || this.rebuilding || this.stopped) return;
    var s = this.keyedSnapshot(), last = k.sent;
    var urgent = !last || last.scene !== s.scene || last.reason !== s.reason ||
                 last.look.side !== s.look.side || last.tilt !== s.tilt ||
                 last.size[0] !== s.size[0] || last.size[1] !== s.size[1];
    if (!urgent) {
      if (now - k.sentAt < KEY_STATE_MS) return;
      var a = last.look, b = s.look;
      var moved = Math.abs(a.exposure - b.exposure) > 0.03 ||
                  Math.abs(a.dirX - b.dirX) > 0.08 || Math.abs(a.dirY - b.dirY) > 0.08 ||
                  Math.abs(a.hard - b.hard) > 0.08 || Math.abs(last.edgeE - s.edgeE) > 0.02 ||
                  a.tint.some(function (t, i) { return Math.abs(t - b.tint[i]) > 0.02; });
      if (!moved) return;
    }
    k.sent = s;
    k.sentAt = now;
    if (_onKeyedState && this.stream) {
      try { _onKeyedState(this.stream); } catch (e) { /* ignore */ }
    }
  };

  // The composite program's two passes, from draw(), with its uniforms set.
  Processor.prototype.drawKeyed = function (w, h) {
    var gl = this.gl, k = this.keyed;
    var reason = this.keyedReason();
    var Z = KEY_MARKER.zone * Math.min(w, h);
    gl.uniform2f(uloc(gl, this.pComp, 'uZone'), Z / w, Z / h);
    gl.uniform1f(uloc(gl, this.pComp, 'uKeyOut'), reason ? 0 : 1);
    gl.uniform1f(uloc(gl, this.pComp, 'uTiltOn'), (!reason && k.tilt) ? 1 : 0);
    if (!reason && k.tilt) gl.uniform1ui(uloc(gl, this.pComp, 'uTiltBits'), encodeTilt(_tilt));
    this.drawQuad(null, w, h);
    this.copyKeyed(w, h);
    if (!reason && !k.checked) {
      k.checked = true;
      if (!this.keyedSelfCheck(w, h)) k.failed = true;
    }
    if (!reason) {
      gl.uniform1f(uloc(gl, this.pComp, 'uKeyOut'), 0);
      gl.uniform1f(uloc(gl, this.pComp, 'uTiltOn'), 0);
      this.drawQuad(null, w, h);
      // A keyed frame that failed its own check never goes out: the keyed
      // canvas gets the composite instead, from now on.
      if (k.failed) this.copyKeyed(w, h);
    }
    k.pending = true;
  };

  // The copy's budget. A test may raise it with `window.__voxalKeyCopyBudgetMs`,
  // read at every call like the canKeyIn() overrides: the real-peer mesh test
  // renders in software, where this copy is a read-back queued behind every
  // other peer's scene in one shared GPU process, and would always be judged
  // too slow to key at all.
  function keyCopyBudget() {
    var o = (typeof window !== 'undefined') ? Number(window.__voxalKeyCopyBudgetMs) : NaN;
    return o > 0 ? o : KEY_COPY_BUDGET_MS;
  }

  Processor.prototype.copyKeyed = function (w, h) {
    var k = this.keyed;
    if (k.canvas.width !== w || k.canvas.height !== h) {
      k.canvas.width = w;
      k.canvas.height = h;
    }
    var t0 = performance.now();
    try { k.ctx.drawImage(this.canvas, 0, 0, w, h); } catch (e) { return; }
    // Where the 2D canvas is not GPU-backed, this copy is a synchronous
    // read-back of the whole frame, every frame — milliseconds that come
    // straight out of the pipeline's own budget, on a device that may already
    // be close to giving the effect up. If it is that dear, keying is not
    // worth it here.
    if (k.copyTimes) {
      k.copyTimes.push(performance.now() - t0);
      if (k.copyTimes.length >= KEY_COPY_SAMPLES) {
        var sorted = k.copyTimes.slice().sort(function (a, b) { return a - b; });
        if (sorted[sorted.length >> 1] > keyCopyBudget()) k.slow = true;
        k.copyTimes = null;
      }
    }
  };

  // Read back the first keyed frame at the two places a receiver looks first:
  // the top-left zone must be the key, the top-right patch black. A browser
  // whose canvas copy, colour management or capture path disagrees would send
  // frames no receiver can detect — passed through, which is to say green —
  // so keying is withheld for good rather than trusted.
  Processor.prototype.keyedSelfCheck = function (w, h) {
    var k = this.keyed;
    var Z = KEY_MARKER.zone * Math.min(w, h);
    var cy = Math.floor(Z / 2);
    try {
      var tl = k.ctx.getImageData(Math.floor(Z / 2), cy, 1, 1).data;
      var tr = k.ctx.getImageData(Math.min(w - 1, Math.floor(w - Z / 2)), cy, 1, 1).data;
      var near = function (px, want) {
        return Math.abs(px[0] - want[0]) <= 8 && Math.abs(px[1] - want[1]) <= 8 && Math.abs(px[2] - want[2]) <= 8;
      };
      return near(tl, KEY_COLOR) && near(tr, [0, 0, 0]);
    } catch (e) {
      return false;
    }
  };

  Processor.prototype.requestKeyedFrame = function () {
    var k = this.keyed;
    if (!k || !k.pending) return;
    k.pending = false;
    if (k.manual && k.track.requestFrame) {
      try { k.track.requestFrame(); } catch (e) { /* track ended */ }
    }
  };

  // Rising demand draws a keyed frame at once, so a sender switched onto the
  // keyed track never starts on a canvas that has not been drawn.
  Processor.prototype.setKeyedDemand = function (n) {
    var k = this.keyed;
    if (!k) return;
    n = Math.max(0, Math.floor(Number(n) || 0));
    var was = k.demand;
    k.demand = n;
    if (was || !n || this.stopped || !this.gl) return;
    if (this.video.readyState < 2 || !this.video.videoWidth) return;
    try { this.draw(performance.now()); } catch (e) { return; }
    this.requestKeyedFrame();
  };

  // Where your shadow falls and how dark it is, from the measured light.
  //
  // The soft mask is sampled TOWARD the light: a shadow falls away from its
  // light, so the point it darkens is lit by way of you. A light from your
  // right throws your shadow to the left; a light from above drops it a little.
  // A light that is strongly to one side is a hard light (the window, the
  // sun) and gets the darker shadow; a frontal, diffuse one barely casts any.
  // In flip space, so +y is down the picture.
  Processor.prototype.shadowPlan = function () {
    var sc = this.scene, L = this.look;
    if (!sc || !sc.shadow) return { offX: 0, offY: 0, cast: 0, contact: 0 };
    return {
      offX: L.dirX * SHADOW_REACH,
      offY: -(0.015 + 0.035 * Math.max(0, Math.min(1, L.dirY))),
      cast: sc.shadow * (0.35 + 0.65 * L.hard),
      contact: SHADOW_AO
    };
  };

  // --- staying within budget ------------------------------------------------
  //
  // A phone that cannot keep up must degrade visibly-but-gracefully rather than
  // ship a 6 fps call. Step the segmentation rate down first, since that is
  // where nearly all the cost is; only give up once there is nothing left to
  // trade.

  Processor.prototype.measure = function (now) {
    this.frames++;
    if (!this.windowStart) { this.windowStart = now; return; }
    var elapsed = now - this.windowStart;
    if (elapsed < 5000) return;

    var achieved = this.frames * 1000 / elapsed;
    this.frames = 0;
    this.windowStart = now;
    this.achievedFps = achieved;

    if (achieved >= this.targetFps() * 0.6) { this.slowWindows = 0; return; }
    this.slowWindows++;

    // Before giving up anything of its own, ask whether the load can come off
    // somewhere else. Drawing other people's scenes (key-in) shares this GPU
    // and this main thread, and it is the user's OWN background that would be
    // stepped down, and finally switched off, to pay for it. If main.js shed
    // something, this window is not held against the pipeline.
    if (_onPressure) {
      var shed;
      try { shed = !!_onPressure(); } catch (e) { shed = false; }
      if (shed) return;
    }

    if (this.segStep < this.segHzSteps.length - 1) {
      this.segStep++;
      this.segInterval = 1000 / this.segHzSteps[this.segStep];
      this.slowWindows = 0;
      if (typeof console !== 'undefined' && console.info) {
        console.info('[VideoEffects] ' + Math.round(achieved) + ' fps — segmentation stepped to ' +
                     this.segHzSteps[this.segStep] + ' Hz');
      }
      return;
    }
    // Then the scene's resolution, back to SCENE_LONG: the buffer is
    // reallocated and the picture starts over, so a pick of another scene
    // does not undo it (the ladder is the processor's, not the scene's).
    if (this.sceneId && this.sceneScaleSteps && this.sceneScaleStep < this.sceneScaleSteps.length - 1) {
      this.sceneScaleStep++;
      this.slowWindows = 0;
      var keep = this.sceneStep;
      try { this.ensureScene(this.sceneId); } catch (e) { /* the old buffer stands */ }
      this.sceneStep = keep;
      if (typeof console !== 'undefined' && console.info) {
        console.info('[VideoEffects] ' + Math.round(achieved) + ' fps — scene buffer stepped to ' +
                     this.sceneScaleSteps[this.sceneScaleStep] + 'x');
      }
      return;
    }
    // Then the scene: half the redraws, the same picture moving less smoothly.
    if (this.sceneId && this.sceneStep < this.sceneHzSteps.length - 1) {
      this.sceneStep++;
      this.slowWindows = 0;
      if (typeof console !== 'undefined' && console.info) {
        console.info('[VideoEffects] ' + Math.round(achieved) + ' fps — scene stepped to ' +
                     this.sceneHzSteps[this.sceneStep] + ' Hz');
      }
      return;
    }
    this.giveUp('device cannot sustain the effect (' + Math.round(achieved) + ' fps)');
  };

  Processor.prototype.giveUp = function (why) {
    if (this.stopped || this.gaveUp) return;
    this.gaveUp = true;
    if (_onOverload) { try { _onOverload(why); } catch (e) { /* ignore */ } }
  };

  // --- lifecycle ------------------------------------------------------------

  // Swap the camera behind a running pipeline — used by flipCamera(). The
  // canvas track is unchanged, so there is nothing to replaceTrack and nothing
  // to renegotiate: the far side never sees the swap at all.
  Processor.prototype.setSource = function (rawStream) {
    this.raw = rawStream;
    if (this.stream) this.stream._effectsOriginal = rawStream;
    if (this.segmenter && this.segmenter.setSource) this.segmenter.setSource(rawStream);
    var self = this;
    return this.repoint(rawStream).then(function () {
      var size = self.sizeFromTrack();
      // Another camera is another room: a reference taken by the front camera
      // must not be compared with the back one. initGL() re-checks on its own.
      self.refLoaded = false;
      if (!self.gl || (size.w === self.canvas.width && size.h === self.canvas.height)) {
        self.syncReference();
        return;
      }
      // A different capture size needs new buffers; rebuilding the whole GL
      // state is simpler and rarer than resizing every attachment in place.
      // The keyed state is held back meanwhile (checkKeyedState()), and the
      // keyed canvas follows the new size on its next copy.
      self.rebuilding = true;
      self.releaseGL();
      self.initGL();
      self.applyBackground(self.mode).then(function () {
        self.rebuilding = false;
      }, function () {
        self.rebuilding = false;
      });
    });
  };

  Processor.prototype.setPaused = function (paused) {
    this.paused = !!paused;
    if (this.keyed) {
      try { this.keyed.track.enabled = !this.paused; } catch (e) { /* track ended */ }
    }
  };

  Processor.prototype.releaseGL = function () {
    var gl = this.gl;
    if (!gl) return;
    this.diagRelease();
    this.splitRelease();
    [this.texCam, this.texImg, this.texBlurA, this.texBlurB, this.texMaskRaw,
     this.texMaskS, this.texMaskSB, this.texMaskA, this.texMaskB, this.texSegNow, this.texSegPrev,
     this.texPlate, this.texRefA, this.texRefB, this.texLearnA, this.texLearnB, this.texSilP, this.texSilC,
     this.texCore, this.texFg].forEach(function (t) {
      if (t) try { gl.deleteTexture(t); } catch (e) { /* ignore */ }
    });
    this.texFg = null;
    this.fgReady = false;
    [this.fbBlurA, this.fbBlurB, this.fbMaskS, this.fbMaskSB,
     this.fbMaskA, this.fbMaskB, this.fbRefA, this.fbRefB, this.fbLearnA, this.fbLearnB,
     this.fbCore].forEach(function (f) {
      if (f) try { gl.deleteFramebuffer(f); } catch (e) { /* ignore */ }
    });
    [this.pDown, this.pBlur, this.pFeather, this.pMix, this.pDilate, this.pComp,
     this.pRef, this.pLearn, this.pShift, this.pErode].forEach(function (p) {
      if (p) try { gl.deleteProgram(p); } catch (e) { /* ignore */ }
    });
    [this.texScene, this.texSoftA, this.texSoftB].concat(this.texSceneOut || []).forEach(function (t) {
      if (t) try { gl.deleteTexture(t); } catch (e) { /* ignore */ }
    });
    [this.fbScene, this.fbSoftA, this.fbSoftB].concat(this.fbSceneOut || []).forEach(function (f) {
      if (f) try { gl.deleteFramebuffer(f); } catch (e) { /* ignore */ }
    });
    if (this.pResolve) try { gl.deleteProgram(this.pResolve); } catch (e) { /* ignore */ }
    this.pResolve = undefined;
    var made = this.sceneRenderers;
    Object.keys(made).forEach(function (k) {
      try { made[k].dispose(); } catch (e) { /* ignore */ }
    });
    VideoScenes.releaseContext(gl);
    this.sceneRenderers = {};
    // A rebuilt context compiles its scene again (applyBackground); until it
    // lands, the blur shows rather than a scene with no program behind it.
    this.sceneId = null;
    this.scene = null;
    this.texScene = this.texSoftA = this.texSoftB = null;
    this.fbScene = this.fbSoftA = this.fbSoftB = null;
    this.texSceneOut = this.fbSceneOut = null;
    if (this.quad) try { gl.deleteBuffer(this.quad); } catch (e) { /* ignore */ }
    if (this.vao) try { gl.deleteVertexArray(this.vao); } catch (e) { /* ignore */ }
    this.gl = null;
    this.refLoaded = false;
  };

  Processor.prototype.destroy = function () {
    if (this.stopped) return;
    this.stopped = true;
    if (this.refCapture) this.finishCapture({ ok: false, reason: 'unavailable' });
    this.unpump();
    if (this.segmenter) { try { this.segmenter.close(); } catch (e) { /* ignore */ } this.segmenter = null; }
    if (this.keyed) {
      try { this.keyed.capture.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      this.keyed.canvas.width = 0;
      this.keyed.canvas.height = 0;
      this.keyed = null;
    }
    // Lose the context outright rather than leave it for the garbage
    // collector. A page may hold only so many live WebGL contexts (16 in
    // Chromium, fewer in WebKit) and the browser frees room by killing the
    // OLDEST — which, after a few camera restarts or key-in receivers come
    // and gone, is the camera pipeline that is running now.
    var lose;
    try { lose = this.gl && this.gl.getExtension('WEBGL_lose_context'); } catch (e) { lose = null; }
    this.releaseGL();
    if (lose) { try { lose.loseContext(); } catch (e) { /* ignore */ } }
    this.canvas.width = 0;
    this.canvas.height = 0;
    try { this.video.pause(); } catch (e) { /* ignore */ }
    this.video.srcObject = null;
    if (this.stream) {
      this.stream._effectsOriginal = null;
      this.stream._effectsProcessor = null;
    }
    if (_active === this) {
      cmpStop();
      _active = null;
      if (_onReference) { try { _onReference(referenceState()); } catch (e) { /* ignore */ } }
    }
  };

  // --- the receiving end: key-in -------------------------------------------
  //
  // A peer that sends a keyed stream sends the person over the key colour and
  // an offer: which scene, how it is lit, how green its edge is, how big its
  // picture. Each such peer gets a KeyInProcessor here, which cuts the person
  // out of every incoming frame and puts them over THIS device's render of
  // the same scene, into a canvas whose capture is what the peer's tile shows.
  //
  // It is not a Processor, and must never be mistaken for one: it is never
  // `_active` (wrap() would destroy the user's own camera pipeline), never
  // reports through `_onOverload` (that switches the user's OWN background
  // off) or `_onProgress` (the picker's download bar), never loads the
  // segmentation runtime, and never sees `_plate` — the empty-room picture is
  // of the user's room, and a remote track's empty deviceId would otherwise
  // match it. It borrows the scene half of Processor (ensureScene, drawScene,
  // resolveScene, buildSoft, the shadow) and nothing else.

  // The CPU half of detection, a few times a second: the two zones of the
  // newest frame drawn into a 40x20 canvas and read at exactly the taps the
  // shader uses. It is what tells main.js, without a GPU read-back, when a
  // peer's frames are keyed and when they stopped being — lastKeyed and
  // lastUnkeyed are the performance.now() of the last frame seen each way.
  function MarkerProbe(video) {
    this.video = video;
    this.canvas = document.createElement('canvas');
    this.canvas.width = KEY_TAP_GRID * 2;
    this.canvas.height = KEY_TAP_GRID;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.expect = false;
    this.lastKeyed = 0;
    this.lastUnkeyed = 0;
    this.lastStrict = 0;
    this.lastProbe = 0;
  }

  // "A keyed frame was seen lately" — what lets the relaxed detector stand in
  // for a receiver that is not expecting keyed frames (it has withdrawn, and
  // they are still arriving). Only a frame that passed the STRICT test counts:
  // a relaxed pass renewing the very window that allows it would latch for as
  // long as somebody's ordinary picture happened to have a green top-left
  // corner.
  MarkerProbe.prototype.recent = function (now) {
    return !!this.lastStrict && now - this.lastStrict <= KEYIN_RECENT_MS;
  };

  function keyLikeRgb(c) { return c[1] > 0.75 && c[0] < 0.25 && c[2] < 0.25; }
  function keyERgb(c) { return c[1] - Math.max(c[0], c[2]); }

  // -> null when it is not time yet (or there is nothing to read), else
  // { keyed, kd } with kd the decoded key colour, 0-1.
  MarkerProbe.prototype.tick = function (now) {
    if (now - this.lastProbe < KEYIN_PROBE_MS) return null;
    var v = this.video, vw = v.videoWidth, vh = v.videoHeight;
    if (!this.ctx || !vw || !vh || v.readyState < 2) return null;
    this.lastProbe = now;
    var G = KEY_TAP_GRID, Z = KEY_MARKER.zone * Math.min(vw, vh), d;
    try {
      this.ctx.drawImage(v, 0, 0, Z, Z, 0, 0, G, G);
      this.ctx.drawImage(v, vw - Z, 0, Z, Z, G, 0, G, G);
      d = this.ctx.getImageData(0, 0, 2 * G, G).data;
    } catch (e) { return null; }
    var px = function (side, p) {
      var o = (p[1] * 2 * G + side * G + p[0]) * 4;
      return [d[o] / 255, d[o + 1] / 255, d[o + 2] / 255];
    };
    var avg = function (side, taps) {
      var s = [0, 0, 0];
      taps.forEach(function (p) { var c = px(side, p); s[0] += c[0]; s[1] += c[1]; s[2] += c[2]; });
      return s.map(function (x) { return x / taps.length; });
    };
    var tl = KEY_TAPS.tl.every(function (p) { return keyLikeRgb(px(0, p)); });
    var kd = avg(0, KEY_TAPS.tl), patch = avg(1, KEY_TAPS.patch);
    var strict = tl && KEY_TAPS.ring.every(function (p) { return keyLikeRgb(px(1, p)); }) &&
                 Math.max(patch[0], patch[1], patch[2]) < 0.25;
    var keyed = (this.expect || this.recent(now)) ? (tl && keyERgb(patch) < 0.35) : strict;
    if (strict) this.lastStrict = now;
    if (keyed) this.lastKeyed = now; else this.lastUnkeyed = now;
    return { keyed: keyed, kd: kd };
  };

  function capKeyInSize(w, h) {
    var wide = w >= h;
    var maxW = wide ? KEYIN_MAX_LONG : KEYIN_MAX_SHORT, maxH = wide ? KEYIN_MAX_SHORT : KEYIN_MAX_LONG;
    var s = Math.min(1, maxW / w, maxH / h);
    return { w: Math.max(2, Math.round(w * s / 2) * 2), h: Math.max(2, Math.round(h * s / 2) * 2) };
  }

  function finiteIn(v, lo, hi, dflt) {
    v = Number(v);
    if (!isFinite(v)) return dflt;
    return Math.min(hi, Math.max(lo, v));
  }

  function KeyInProcessor(remote, offer, onGiveUp) {
    this.raw = remote;
    this.onGiveUp = typeof onGiveUp === 'function' ? onGiveUp : null;
    this.stopped = false;
    this.dead = false;        // gave up: the probe keeps running, the GL does not
    this.resolved = false;
    this.paused = false;
    this.expectKeyed = false;
    this.tiltStrip = false;   // the offer says the frames carry a tilt strip
    this.view = null;         // the sender's turn, as last read off it: { yaw, pitch, roll }
    this.viewAt = 0;
    this.tiltCanvas = null;
    this.tiltCtx = null;
    this.video = hiddenVideo(remote);
    this.canvas = document.createElement('canvas');
    this.gl = null;
    this.capture = null;
    this.track = null;
    this.manualFrames = false;
    this.zone = [KEY_MARKER.zone, KEY_MARKER.zone];   // the marker zone in UV, (Z / width, Z / height)
    this.srcW = 1280;                                   // the incoming frame's width
    this.segW = 0;
    this.segH = 0;
    this.picW = 0;            // the incoming picture's shape; the canvas may be wider or taller
    this.picH = 0;
    this.stageAspect = 0;     // the tile's width / height, or 0 for "the picture's own"
    this.maskPrimed = false;
    this.drawTimes = [];
    this.lastBudget = 0;
    this.warm = null;

    // The scene, kept exactly as Processor keeps it: its methods are borrowed.
    this.sceneId = null;
    this.scene = null;
    this.sceneRenderers = {};
    this.pResolve = undefined;
    this.texSceneOut = null;
    this.fbSceneOut = null;
    this.sceneOut = 0;
    this.sceneAge = 0;
    this.sceneLook = 0;
    this.sceneHzSteps = SCENE_HZ.slice();
    this.sceneStep = 0;
    this.sceneScaleSteps = KEYIN_SCENE_SCALE.slice();   // until the picture's size is known
    this.sceneScaleStep = 0;
    this.lastScene = 0;
    this.lastDraw = 0;
    this.sceneStart = 0;
    this.wantScene = null;
    this.look = VideoScenes.defaultLook();
    this.lookTarget = VideoScenes.defaultLook();
    this.lookPrev = null;
    this.lookCanvas = null;
    this.lookCtx = null;

    this.offer = { scene: null, edgeE: 0, size: null };
    this.edgeE = 0;
    this.applyOffer(offer);
    this.probe = new MarkerProbe(this.video);

    var self = this;
    this.canvas.addEventListener('webglcontextlost', function (ev) {
      ev.preventDefault();
      self.giveUp('context-lost');
    });
    this.handle = {
      stream: null,
      processor: this,
      setSource: function (s) { self.setSource(s); },
      setOffer: function (o) { return self.setOffer(o); },
      scene: function () { return self.sceneId; },
      setExpectKeyed: function (on) { self.expectKeyed = !!on; },
      setStageAspect: function (a) { self.setStageAspect(a); },
      pictureAspect: function () { return self.pictureAspect(); },
      setPaused: function (on) { self.paused = !!on; },
      lastKeyedAt: function () { return self.probe.lastKeyed; },
      lastUnkeyedAt: function () { return self.probe.lastUnkeyed; },
      alive: function () { return !self.stopped && !self.dead; },
      destroy: function () { self.destroy(); }
    };
  }

  ['drawQuad', 'bindTex', 'ensureScene', 'allocSoft', 'buildSoft', 'drawScene',
   'resolveScene', 'shadowPlan', 'pump', 'unpump', 'repoint', 'sceneDue'].forEach(function (name) {
    KeyInProcessor.prototype[name] = Processor.prototype[name];
  });

  // The offer's numbers, taken defensively even though main.js has already
  // sanitised them: a NaN in a uniform is a black tile.
  KeyInProcessor.prototype.applyOffer = function (offer) {
    offer = offer || {};
    var o = this.offer;
    o.scene = VideoScenes.resolveId(offer.scene) || null;
    var sz = offer.size;
    if (sz && sz.length === 2 && isFinite(sz[0]) && isFinite(sz[1]) && sz[0] > 0 && sz[1] > 0) {
      o.size = [Math.round(finiteIn(sz[0], 16, 4096, 640)), Math.round(finiteIn(sz[1], 16, 4096, 360))];
    }
    if (offer.edgeE !== undefined && offer.edgeE !== null) o.edgeE = finiteIn(offer.edgeE, -1, 0, o.edgeE);
    this.edgeE = o.edgeE;
    this.tiltStrip = offer.tilt === true;
    if (!this.tiltStrip) this.view = null;
    if (offer.look) this.applyLook(offer.look);
  };

  // The scene turns the way the sender's phone has, as the strip on the
  // frame says; none when it does not carry one.
  KeyInProcessor.prototype.sceneView = function () { return this.view; };
  // A peer's scene: drawn on this device for someone else's picture, so it
  // spends less (smaller shadow map and reflections).
  KeyInProcessor.prototype.sceneOpts = function () { return { quality: 'receiver', mobile: IS_MOBILE }; };

  // Read the strip off the newest frame: 32 cells along the top edge, sampled
  // at their centres into a 32x1 canvas. Called only when the scene is about
  // to be redrawn, so it is at most as often as that (20 a second) and never
  // for a frame the scene would not use. A frame that does not decode (a
  // composite passing through, a mangled one) keeps the last turn for half a
  // second and then eases back to a still camera.
  KeyInProcessor.prototype.readTilt = function (now) {
    var v = this.video, vw = v.videoWidth, vh = v.videoHeight, n = KEY_TILT.cells, got;
    if (!vw || !vh || v.readyState < 2) return;
    try {
      if (!this.tiltCtx) {
        this.tiltCanvas = document.createElement('canvas');
        this.tiltCanvas.width = n; this.tiltCanvas.height = 1;
        this.tiltCtx = this.tiltCanvas.getContext('2d', { willReadFrequently: true });
      }
      var Z = KEY_MARKER.zone * Math.min(vw, vh), sh = Math.max(2, Z * KEY_TILT.rows);
      // The middle half of the strip's height: its edges bleed into the
      // picture below and the top row.
      this.tiltCtx.drawImage(v, Z, sh * 0.25, Math.max(n, vw - 2 * Z), sh * 0.5, 0, 0, n, 1);
      var d = this.tiltCtx.getImageData(0, 0, n, 1).data, bits = 0;
      for (var i = 0; i < n; i++) {
        var lum = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) / 255;
        if (lum > 0.5) bits |= (1 << i);
      }
      got = decodeTilt(bits >>> 0);
    } catch (e) { got = null; }
    if (got) {
      this.view = got;
      this.viewAt = now;
    } else if (this.view && now - this.viewAt > 500) {
      var k = 0.85;
      this.view = { yaw: this.view.yaw * k, pitch: this.view.pitch * k, roll: this.view.roll * k };
      if (Math.abs(this.view.yaw) + Math.abs(this.view.pitch) + Math.abs(this.view.roll) < 1e-4) this.view = null;
    }
  };

  // The look is the SENDER's: exposure, white balance and the light's
  // direction can only be measured where the room still is, and a keyed
  // frame has no room left in it. So they are taken whole from the offer
  // (the first one is applied at once — easeLook takes a first measurement
  // whole — and later ones are eased into), and only where the person is
  // in the picture is measured here (sampleGeometry()).
  KeyInProcessor.prototype.applyLook = function (look) {
    var t = this.lookTarget, cfg = VideoScenes._lookConfig;
    if (look.tint && look.tint.length === 3) {
      t.tint = [0, 1, 2].map(function (i) { return finiteIn(look.tint[i], 0.5, 2, 1); });
    }
    t.exposure = finiteIn(look.exposure, cfg.expMin, cfg.expMax, t.exposure);
    t.dirX = finiteIn(look.dirX, -1, 1, t.dirX);
    t.dirY = finiteIn(look.dirY, -1, 1, t.dirY);
    t.hard = finiteIn(look.hard, 0, 1, t.hard);
    if (look.side === 1 || look.side === -1) t.side = look.side;
    t.measured = true;
  };

  // The canvas: the sender's own size, capped at 1280x720 — not the size the
  // frames happen to arrive at, which climbs through two or three steps in a
  // call's first twenty seconds as the encoder finds its bitrate. The camera
  // texture is sampled by UV, so it may be any size at all; only a new SHAPE
  // (a phone turned) is worth a resize.
  KeyInProcessor.prototype.sizeFor = function (vw, vh) {
    var sz = this.offer.size;
    var base = capKeyInSize(sz ? sz[0] : vw, sz ? sz[1] : vh);
    var aspect = vw / vh;
    if (Math.abs(aspect / (base.w / base.h) - 1) <= KEYIN_ASPECT_TOL) return base;
    var long = Math.max(base.w, base.h);
    return aspect >= 1 ? capKeyInSize(long, long / aspect) : capKeyInSize(long * aspect, long);
  };

  // The canvas for a picture of this size. Normally the picture's own shape.
  // When the tile showing it is a different shape (setStageAspect), the canvas
  // takes the TILE's: the picture stays whole and the scene — drawn here, so it
  // has no edge — continues past it, where the tile would otherwise show bars.
  KeyInProcessor.prototype.outputSize = function (pw, ph) {
    var A = this.resolved ? this.stageAspect : 0, pa = pw / ph;
    if (!(A > 0) || Math.abs(A / pa - 1) <= KEYIN_ASPECT_TOL) return { w: pw, h: ph };
    return A > pa ? capKeyInSize(ph * A, ph) : capKeyInSize(pw, pw / A);
  };

  KeyInProcessor.prototype.initGL = function (w, h) {
    this.picW = w;
    this.picH = h;
    var out = this.outputSize(w, h);
    this.canvas.width = out.w;
    this.canvas.height = out.h;
    var gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: false,
      preserveDrawingBuffer: false
    });
    if (!gl) throw new Error('WebGL2 unavailable');
    this.gl = gl;
    fullScreenTriangle(gl, this);
    this.softwareGL = softwareScenes(gl);
    if (!this.sceneScaleStep) this.sceneScaleSteps = sceneScaleLadder(Math.max(out.w, out.h), KEYIN_SCENE_SCALE, this.softwareGL);
    this.pKeyMask = program(gl, FRAG_KEY_MASK);
    this.pKeyComp = program(gl, FRAG_KEYIN);
    this.pFeather = program(gl, FRAG_FEATHER);
    this.texCam = texture(gl, 1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    var seg = segSizeFor(w, h);
    this.segW = seg.width;
    this.segH = seg.height;
    this.texMaskA = texture(gl, this.segW, this.segH, gl.RG8, gl.RG, gl.UNSIGNED_BYTE);
    this.fbMaskA = framebuffer(gl, this.texMaskA);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  };

  // The light resize: the canvas, the matte (if its shape changed) and the
  // scene's buffers. The programs stay — a recompile is seconds of somebody's
  // tile showing nothing — and so does the context.
  KeyInProcessor.prototype.resize = function (w, h) {
    var gl = this.gl;
    this.picW = w;
    this.picH = h;
    var out = this.outputSize(w, h);
    this.canvas.width = out.w;
    this.canvas.height = out.h;
    if (!this.sceneScaleStep) this.sceneScaleSteps = sceneScaleLadder(Math.max(out.w, out.h), KEYIN_SCENE_SCALE, this.softwareGL);
    var seg = segSizeFor(w, h);
    if (seg.width !== this.segW || seg.height !== this.segH) {
      this.segW = seg.width;
      this.segH = seg.height;
      gl.bindTexture(gl.TEXTURE_2D, this.texMaskA);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, this.segW, this.segH, 0, gl.RG, gl.UNSIGNED_BYTE, null);
      this.maskPrimed = false;
      if (this.texSoftA) this.allocSoft(this.segW, this.segH);
    }
    if (this.texSceneOut) {
      this.texSceneOut.forEach(function (t) { gl.deleteTexture(t); });
      this.fbSceneOut.forEach(function (f) { gl.deleteFramebuffer(f); });
      this.texSceneOut = this.fbSceneOut = null;
    }
    if (this.sceneId) {
      try { this.ensureScene(this.sceneId); } catch (e) { this.giveUp('scene'); }
    }
  };

  KeyInProcessor.prototype.openOutput = function () {
    var cs = this.canvas.captureStream(0);
    var track = cs.getVideoTracks()[0];
    if (!track || typeof track.requestFrame !== 'function') {
      try { cs.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
      cs = this.canvas.captureStream(30);
      track = cs.getVideoTracks()[0];
      this.manualFrames = false;
    } else {
      this.manualFrames = true;
    }
    this.capture = cs;
    this.track = track;
    this.handle.stream = cs;
  };

  KeyInProcessor.prototype.check = function () {
    if (this.stopped) throw new Error('key-in was destroyed');
    if (this.dead) throw new Error('key-in gave up');
  };

  // Frames flowing means a real picture size. Unlike the camera's own
  // waitForFrame(), no timeout is taken as "good enough": a stalled remote
  // stream is a reason not to key, not a 1280x720 guess.
  KeyInProcessor.prototype.waitForFrames = function () {
    var self = this, v = this.video, t0 = performance.now();
    return new Promise(function (resolve, reject) {
      (function poll() {
        if (self.stopped) { reject(new Error('key-in was destroyed')); return; }
        if (v.readyState >= 2 && v.videoWidth && v.videoHeight) { resolve(); return; }
        if (performance.now() - t0 > KEYIN_FRAME_WAIT_MS) { reject(new Error('no frames from the remote stream')); return; }
        setTimeout(poll, 50);
      })();
    });
  };

  // Frames flow → the scene compiles → the self-test → the warm-up. Only
  // then is the handle given out, and only then does main.js tell the
  // sender it is ready: a receiver that cannot do the job says so by never
  // saying yes, which leaves the peer on the composite.
  KeyInProcessor.prototype.start = function () {
    var self = this, id = this.offer.scene;
    if (!id) return Promise.reject(new Error('key-in needs a scene'));
    return this.video.play().catch(function () { /* muted autoplay */ })
      .then(function () { return self.waitForFrames(); })
      .then(function () {
        self.check();
        var s = self.sizeFor(self.video.videoWidth, self.video.videoHeight);
        self.initGL(s.w, s.h);
        return VideoScenes.createRenderer(self.gl, id, self.sceneOpts());
      })
      .then(function (r) {
        if (self.stopped || self.dead) r.dispose();
        self.check();
        self.sceneRenderers[id] = r;
        self.wantScene = id;
        self.ensureScene(id);
        self.openOutput();
        var why = self.selfTest();
        if (why) throw new Error('key-in self-test failed: ' + why);
        return self.warmUp();
      })
      .then(function () {
        self.check();
        self.resolved = true;
        // A tile shape told to us while starting is applied now.
        if (self.stageAspect) self.resize(self.picW, self.picH);
        return self.handle;
      });
  };

  // How long the warm-up may wait for its frames. A test may lengthen it with
  // `window.__voxalKeyInWarmWaitMs`, read at every start like the canKeyIn()
  // overrides: the unit suite runs receivers on a software GPU that canKeyIn()
  // refuses, several browsers to a machine, where frames arrive at a rate no
  // receiver this wait is meant for would ever see — a wait that measured
  // the machine and not the code under test.
  function keyInWarmWait() {
    var o = (typeof window !== 'undefined') ? Number(window.__voxalKeyInWarmWaitMs) : NaN;
    return o > 0 ? o : KEYIN_WARM_WAIT_MS;
  }

  KeyInProcessor.prototype.warmUp = function () {
    var self = this;
    return new Promise(function (resolve, reject) {
      self.warm = {
        times: [], resolve: resolve, reject: reject,
        timer: setTimeout(function () {
          var w = self.warm;
          if (!w) return;
          self.warm = null;
          reject(new Error('key-in warm-up timed out (' + w.times.length + ' frames)'));
        }, keyInWarmWait())
      };
      self.pump();
    });
  };

  // Check the whole path on this engine before anybody relies on it.
  //
  // First, that the GPU sees the incoming frame the way a 2D canvas does — a
  // webview that uploads remote video flipped, black or not at all would key
  // nonsense. Then two synthetic frames through the real passes: a keyed one,
  // whose subject must come out as itself and whose background and zones must
  // come out as anything but the key; and an unmarked one with a green
  // top-left corner, which must come out untouched. Returns null when all is
  // well, or what failed.
  KeyInProcessor.prototype.selfTest = function () {
    var gl = this.gl, v = this.video, vw = v.videoWidth, vh = v.videoHeight;
    gl.bindTexture(gl.TEXTURE_2D, this.texCam);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v); } catch (e) { return 'upload'; }
    var pts = [[0.1, 0.1], [0.9, 0.1], [0.5, 0.5], [0.1, 0.9], [0.9, 0.9]].map(function (f) {
      return [Math.min(vw - 1, Math.floor(f[0] * vw)), Math.min(vh - 1, Math.floor(f[1] * vh))];
    });
    var gpu = [], texel = new Uint8Array(4);
    var fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texCam, 0);
    // Rows as stored: the camera texture keeps the picture's top row first,
    // and so does a framebuffer's row 0.
    pts.forEach(function (p) {
      gl.readPixels(p[0], p[1], 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, texel);
      gpu.push([texel[0], texel[1], texel[2]]);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    var probe = document.createElement('canvas');
    probe.width = pts.length; probe.height = 1;
    var pc = probe.getContext('2d', { willReadFrequently: true });
    var cpu;
    try {
      pts.forEach(function (p, i) { pc.drawImage(v, p[0], p[1], 1, 1, i, 0, 1, 1); });
      cpu = pc.getImageData(0, 0, pts.length, 1).data;
    } catch (e) { return 'probe'; }
    // Generous: the two paths may convert YUV a little differently, and a
    // moving picture may even have moved on by a frame. What this is for is a
    // flipped, black or garbage upload, which misses by far more.
    var agree = 0;
    gpu.forEach(function (g, i) {
      var d = Math.max(Math.abs(g[0] - cpu[i * 4]), Math.abs(g[1] - cpu[i * 4 + 1]), Math.abs(g[2] - cpu[i * 4 + 2]));
      if (d <= 48) agree++;
    });
    if (agree < pts.length - 1) return 'texture';

    var W = 160, H = 90, Z = KEY_MARKER.zone * Math.min(W, H), P = KEY_MARKER.patch * Z;
    var syn = document.createElement('canvas');
    syn.width = W; syn.height = H;
    var sx = syn.getContext('2d', { alpha: false });
    var C = [200, 120, 90];
    var zoneUv = [Z / 2 / W, Z / 2 / H];
    sx.fillStyle = 'rgb(0,255,0)';
    sx.fillRect(0, 0, W, H);
    sx.fillStyle = 'rgb(' + C.join(',') + ')';
    sx.fillRect(W * 0.3, H * 0.3, W * 0.4, H * 0.7);
    sx.fillStyle = '#000';
    sx.fillRect(W - Z + (Z - P) / 2, (Z - P) / 2, P, P);
    var keyed = this.synthPass(syn, [[0.5, 0.75], [0.12, 0.6], zoneUv]);
    sx.fillStyle = 'rgb(128,128,128)';
    sx.fillRect(0, 0, W, H);
    sx.fillStyle = 'rgb(0,255,0)';
    sx.fillRect(0, 0, Z, Z);
    var plain = this.synthPass(syn, [[0.5, 0.75], zoneUv]);
    if (!keyed || !plain) return 'synthetic';
    var near = function (px, want, tol) {
      return Math.abs(px[0] - want[0]) <= tol && Math.abs(px[1] - want[1]) <= tol && Math.abs(px[2] - want[2]) <= tol;
    };
    var notKey = function (px) { return !near(px, KEY_COLOR, 60); };
    if (!near(keyed[0], C, 12)) return 'subject';
    if (!notKey(keyed[1]) || !notKey(keyed[2])) return 'background';
    if (!near(plain[0], [128, 128, 128], 8) || !near(plain[1], KEY_COLOR, 8)) return 'passthrough';
    return null;
  };

  // One synthetic frame through the matte, the soft mask and the composite,
  // read back at UV points (image coordinates) from the canvas in the same
  // task — or, with no points, the whole canvas as RGBA bytes, top row first.
  // Strict detection unless `expect` (the self-test never expects; the codec
  // tests use both).
  KeyInProcessor.prototype.synthPass = function (src, points, expect) {
    var gl = this.gl;
    if (!this.texSynth) this.texSynth = texture(gl, 1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    gl.bindTexture(gl.TEXTURE_2D, this.texSynth);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    var Z = KEY_MARKER.zone * Math.min(src.width, src.height);
    this.zone = [Z / src.width, Z / src.height];
    this.srcW = src.width;
    this.keyMask(this.texSynth, !!expect, false);
    this.buildSoft();
    this.composite(this.texSynth, !!expect, false);
    var cw = this.canvas.width, ch = this.canvas.height;
    var probe = document.createElement('canvas');
    if (!points) {
      probe.width = cw; probe.height = ch;
      var fc = probe.getContext('2d', { willReadFrequently: true });
      try {
        fc.drawImage(this.canvas, 0, 0);
        return fc.getImageData(0, 0, cw, ch).data;
      } catch (e) { return null; }
    }
    probe.width = points.length; probe.height = 1;
    var pc = probe.getContext('2d', { willReadFrequently: true });
    try {
      var self = this;
      points.forEach(function (p, i) {
        var x = Math.min(cw - 1, Math.floor(p[0] * cw)), y = Math.min(ch - 1, Math.floor(p[1] * ch));
        pc.drawImage(self.canvas, x, y, 1, 1, i, 0, 1, 1);
      });
      var d = pc.getImageData(0, 0, points.length, 1).data;
      return points.map(function (p, i) { return [d[i * 4], d[i * 4 + 1], d[i * 4 + 2]]; });
    } catch (e) {
      return null;
    }
  };

  KeyInProcessor.prototype.keyMask = function (tex, expect, recent) {
    var gl = this.gl, p = this.pKeyMask;
    gl.useProgram(p);
    this.bindTex(p, 'uCam', 0, tex);
    gl.uniform2f(uloc(gl, p, 'uZone'), this.zone[0], this.zone[1]);
    gl.uniform1f(uloc(gl, p, 'uExpectKeyed'), expect ? 1 : 0);
    gl.uniform1f(uloc(gl, p, 'uKeyedRecently'), recent ? 1 : 0);
    gl.uniform1f(uloc(gl, p, 'uTiltStrip'), this.tiltStrip ? 1 : 0);
    gl.uniform2f(uloc(gl, p, 'uOff'), 0.25 / this.segW, 0.25 / this.segH);
    // The same distance in pixels down the picture as across it: the zone is
    // square in pixels, so zone.y / zone.x is the frame's width over height.
    var aspect = this.zone[1] / this.zone[0];
    var reach = Math.max(KEYIN_BAND_REACH, KEYIN_BAND_MIN_PX / this.srcW);
    gl.uniform2f(uloc(gl, p, 'uReach'), reach, reach * aspect);
    this.drawQuad(this.fbMaskA, this.segW, this.segH);
    this.maskPrimed = true;
  };

  KeyInProcessor.prototype.composite = function (tex, expect, recent) {
    var gl = this.gl, p = this.pKeyComp;
    var hasScene = !!(this.sceneId && this.scene);
    gl.useProgram(p);
    this.bindTex(p, 'uCam', 0, tex);
    this.bindTex(p, 'uMask', 3, this.texMaskA);
    // Bound whether or not there is a scene: a sampler with nothing behind it
    // is an error on some drivers even in a branch that never reads it.
    this.bindTex(p, 'uScene', 6, (this.texSceneOut && this.texSceneOut[this.sceneOut]) || this.texScene || this.texCam);
    this.bindTex(p, 'uSceneEnv', 9, this.texScene || this.texCam);
    this.bindTex(p, 'uSoft', 7, this.texSoftA || this.texMaskA);
    gl.uniform2f(uloc(gl, p, 'uZone'), this.zone[0], this.zone[1]);
    gl.uniform1f(uloc(gl, p, 'uExpectKeyed'), expect ? 1 : 0);
    gl.uniform1f(uloc(gl, p, 'uKeyedRecently'), recent ? 1 : 0);
    gl.uniform1f(uloc(gl, p, 'uTiltStrip'), this.tiltStrip ? 1 : 0);
    gl.uniform1f(uloc(gl, p, 'uEdgeE'), this.edgeE);
    var sh = this.shadowPlan();
    gl.uniform2f(uloc(gl, p, 'uShadowOff'), sh.offX, sh.offY);
    gl.uniform2f(uloc(gl, p, 'uShadow'), sh.cast, sh.contact);
    gl.uniform1f(uloc(gl, p, 'uWrap'), hasScene ? this.scene.wrap : 0);
    gl.uniform1f(uloc(gl, p, 'uHasScene'), hasScene ? 1 : 0);
    gl.uniform3f(uloc(gl, p, 'uFlat'), KEYIN_FLAT[0], KEYIN_FLAT[1], KEYIN_FLAT[2]);
    filmUniform(gl, p, this.look.exposure);
    var f = this.fit();
    gl.uniform2f(uloc(gl, p, 'uFit'), f[0], f[1]);
    this.drawQuad(null, this.canvas.width, this.canvas.height);
  };

  // How much bigger than the picture the output is, per axis (>= 1): the
  // factor that maps an output coordinate onto the picture's.
  KeyInProcessor.prototype.fit = function () {
    var oa = this.canvas.width / this.canvas.height, pa = this.picW && this.picH ? this.picW / this.picH : oa;
    return [Math.max(1, oa / pa), Math.max(1, pa / oa)];
  };

  // Tell the receiver what shape its tile is. 0 (or anything unusable) means
  // the picture's own shape. Cheap to repeat; a real change re-sizes the canvas
  // and so is the caller's to debounce. Held until the handle is out, so the
  // self-test's synthetic frames are read off a canvas of the picture's shape.
  KeyInProcessor.prototype.setStageAspect = function (a) {
    a = Number(a);
    a = (isFinite(a) && a > 0) ? Math.min(4, Math.max(0.25, a)) : 0;
    var was = this.stageAspect;
    if (was === a || (was && a && Math.abs(a / was - 1) < 0.03)) return;
    this.stageAspect = a;
    if (!this.resolved || this.stopped || this.dead || !this.gl || !this.picW) return;
    this.resize(this.picW, this.picH);
  };

  KeyInProcessor.prototype.pictureAspect = function () {
    return this.picW && this.picH ? this.picW / this.picH : 0;
  };

  KeyInProcessor.prototype.draw = function (now) {
    var gl = this.gl, v = this.video;
    var vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return false;
    if (Math.abs((vw / vh) / (this.picW / this.picH) - 1) > KEYIN_ASPECT_TOL) {
      var s = this.sizeFor(vw, vh);
      this.resize(s.w, s.h);
      if (this.dead) return false;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.texCam);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
    } catch (e) {
      return false;   // the source can vanish mid-teardown
    }
    var Z = KEY_MARKER.zone * Math.min(vw, vh);
    this.zone = [Z / vw, Z / vh];
    this.srcW = vw;
    var recent = this.probe.recent(now);
    this.keyMask(this.texCam, this.expectKeyed, recent);
    // Drawn in passthrough too: its history stays warm, and what the
    // receiver pays now is what it will pay once keyed frames arrive.
    if (this.sceneId) {
      if (this.tiltStrip && this.sceneDue(now)) this.readTilt(now);
      this.drawScene(now);
    }
    this.buildSoft();
    this.composite(this.texCam, this.expectKeyed, recent);
    return true;
  };

  KeyInProcessor.prototype.onFrame = function () {
    if (this.stopped) return;
    this.pump();
    var now = performance.now();
    // The probe runs paused and even after a give-up: main.js still needs to
    // know when this peer's frames stop being keyed.
    this.probe.expect = this.expectKeyed;
    var seen = this.probe.tick(now);
    if (seen && seen.keyed && !this.dead) this.sampleGeometry(seen.kd);
    if (this.dead || this.paused || !this.gl || this.video.readyState < 2 || !this.video.videoWidth) return;
    var t0 = performance.now(), drew;
    try { drew = this.draw(now); } catch (e) { drew = false; }
    if (!drew) return;
    var ms = performance.now() - t0;
    if (this.manualFrames && this.track && this.track.requestFrame) {
      try { this.track.requestFrame(); } catch (e) { /* track ended */ }
    }
    this.noteDraw(now, ms);
  };

  // The frame budget, warm-up and running alike. A test may raise it with
  // `window.__voxalKeyInFrameBudgetMs`, read at every call like the canKeyIn()
  // overrides: the real-peer mesh test renders in software, where one scene
  // redraw is tens of milliseconds and every peer shares one GPU process, so
  // no receiver there could ever pass the budget a real GPU is held to.
  function keyInFrameBudget(ms) {
    var o = (typeof window !== 'undefined') ? Number(window.__voxalKeyInFrameBudgetMs) : NaN;
    return o > 0 ? o : ms;
  }

  // The warm-up's 30 frames, then the running budget: a rolling median over
  // five seconds. Over budget is a give-up ('budget'), which main.js answers
  // by putting the peer back on the composite — never by touching the user's
  // own camera pipeline.
  KeyInProcessor.prototype.noteDraw = function (now, ms) {
    var w = this.warm;
    if (w) {
      w.times.push(ms);
      if (w.times.length < KEYIN_WARM_FRAMES) return;
      this.warm = null;
      clearTimeout(w.timer);
      var m = median(w.times);
      if (m < keyInFrameBudget(KEYIN_WARM_MS)) w.resolve();
      else if (this.stepSceneScale()) { w.times = []; this.warm = w; }
      else w.reject(new Error('key-in over budget (' + m.toFixed(1) + ' ms a frame)'));
      return;
    }
    var t = this.drawTimes;
    t.push([now, ms]);
    while (t.length && now - t[0][0] > KEYIN_BUDGET_WINDOW_MS) t.shift();
    if (now - this.lastBudget < 1000) return;
    this.lastBudget = now;
    if (t.length < 10 || now - t[0][0] < KEYIN_BUDGET_WINDOW_MS * 0.9) return;
    if (median(t.map(function (x) { return x[1]; })) <= keyInFrameBudget(KEYIN_BUDGET_MS)) return;
    if (this.stepSceneScale()) t.length = 0;
    else this.giveUp('budget');
  };

  // Over budget, the scene's buffer steps down before the cut-out gives up:
  // a softer backdrop beats the peer falling back to its own composite.
  // Reallocated at the new size, its redraw rate kept. A step that leaves the
  // buffer the size it was (a canvas already smaller than the step) buys
  // nothing and is walked past; false once no step is left that would.
  KeyInProcessor.prototype.stepSceneScale = function () {
    if (!this.sceneId) return false;
    var w = this.sceneW, h = this.sceneH, keep = this.sceneStep;
    while (this.sceneScaleStep < this.sceneScaleSteps.length - 1) {
      this.sceneScaleStep++;
      try { this.ensureScene(this.sceneId); } catch (e) { return false; }
      this.sceneStep = keep;
      if (this.sceneW === w && this.sceneH === h) continue;
      if (typeof console !== 'undefined' && console.info) {
        console.info('[VideoEffects] key-in over budget — scene buffer stepped to ' +
                     this.sceneScaleSteps[this.sceneScaleStep] + 'x');
      }
      return true;
    }
    return false;
  };

  // Where the person is in the picture, from the key itself: the geometry
  // the scene reacts to (the light's falloff around you, the dust you stir)
  // and nothing else — see applyLook() for the rest.
  KeyInProcessor.prototype.sampleGeometry = function (kd) {
    var v = this.video, vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return;
    var pw = LOOK_PROBE_W, ph = Math.max(2, Math.round(pw * vh / vw));
    if (!this.lookCtx || this.lookCanvas.height !== ph) {
      this.lookCanvas = document.createElement('canvas');
      this.lookCanvas.width = pw; this.lookCanvas.height = ph;
      this.lookCtx = this.lookCanvas.getContext('2d', { willReadFrequently: true });
      this.lookPrev = null;
    }
    try {
      this.lookCtx.drawImage(v, 0, 0, pw, ph);
      var rgba = this.lookCtx.getImageData(0, 0, pw, ph).data;
      var eK = Math.max(keyERgb(kd), 0.3);
      var Z = KEY_MARKER.zone * Math.min(vw, vh), zx = Z / vw * pw, zy = Z / vh * ph;
      var grid = new Uint8Array(pw * ph);
      for (var y = 0; y < ph; y++) {
        for (var x = 0; x < pw; x++) {
          var i = y * pw + x;
          if (y + 0.5 < zy && (x + 0.5 < zx || x + 0.5 > pw - zx)) continue;
          if (this.tiltStrip && y + 0.5 < zy * KEY_TILT.rows) continue;
          var e = rgba[i * 4 + 1] / 255 - Math.max(rgba[i * 4] / 255, rgba[i * 4 + 2] / 255);
          var a0 = Math.min(1, Math.max(0, 1 - e / eK));
          grid[i] = a0 < KEY_ALPHA_FLOOR ? 0 : a0 > KEYIN_SATURATE ? 255 : Math.round(a0 * 255);
        }
      }
      var stats = VideoScenes.measureSubject(rgba, pw, ph, grid, this.lookPrev);
      this.lookPrev = grid;
      var t = this.lookTarget;
      if (stats) {
        // Measured in the picture; the scene is drawn in the (maybe larger) output.
        var f = this.fit();
        t.cx = (stats.cx - 0.5) / f[0] + 0.5; t.cy = (stats.cy - 0.5) / f[1] + 0.5;
        t.sx = stats.sx / f[0]; t.sy = stats.sy / f[1];
        t.motion = Math.min(1, Math.max(0, (stats.motion - 0.03) * 4));
      } else {
        t.motion = 0;
      }
    } catch (e) { /* a frame that cannot be read leaves the last geometry standing */ }
  };

  // A new offer: the look and the edge at once, the scene once it compiles.
  // The scene being drawn keeps drawing until then, and a compile that fails
  // leaves it drawing and rejects — main.js decides what a scene this device
  // cannot draw means for the peer.
  KeyInProcessor.prototype.setOffer = function (offer) {
    var self = this;
    this.applyOffer(offer);
    var id = this.offer.scene;
    if (!id || id === this.sceneId) {
      this.wantScene = this.sceneId;
      return Promise.resolve(this.sceneId);
    }
    if (this.stopped || this.dead || !this.gl) return Promise.reject(new Error('key-in is not running'));
    this.wantScene = id;
    var gl = this.gl;
    var ready = this.sceneRenderers[id] ? Promise.resolve(this.sceneRenderers[id]) : VideoScenes.createRenderer(gl, id, this.sceneOpts());
    return ready.then(function (r) {
      if (self.stopped || self.gl !== gl) {
        if (r !== self.sceneRenderers[id]) r.dispose();
        throw new Error('key-in went away');
      }
      self.sceneRenderers[id] = r;
      if (self.wantScene !== id) return self.sceneId;   // a later offer won
      self.ensureScene(id);
      return self.sceneId;
    });
  };

  // The peer's stream object changed (a re-call). The canvas, and so the
  // track the tile shows, stays: no flash.
  KeyInProcessor.prototype.setSource = function (remote) {
    if (this.stopped || !remote) return;
    this.raw = remote;
    this.repoint(remote);
  };

  KeyInProcessor.prototype.giveUp = function (why) {
    if (this.stopped || this.dead) return;
    this.dead = true;
    if (this.warm) {
      var w = this.warm;
      this.warm = null;
      clearTimeout(w.timer);
      w.reject(new Error('key-in gave up: ' + why));
    }
    if (this.resolved && this.onGiveUp) {
      try { this.onGiveUp(why); } catch (e) { /* ignore */ }
    }
  };

  KeyInProcessor.prototype.releaseGL = function () {
    var gl = this.gl;
    if (!gl) return;
    [this.texCam, this.texMaskA, this.texSynth, this.texScene, this.texSoftA, this.texSoftB]
      .concat(this.texSceneOut || []).forEach(function (t) {
        if (t) try { gl.deleteTexture(t); } catch (e) { /* ignore */ }
      });
    [this.fbMaskA, this.fbScene, this.fbSoftA, this.fbSoftB].concat(this.fbSceneOut || []).forEach(function (f) {
      if (f) try { gl.deleteFramebuffer(f); } catch (e) { /* ignore */ }
    });
    [this.pKeyMask, this.pKeyComp, this.pFeather, this.pResolve].forEach(function (p) {
      if (p) try { gl.deleteProgram(p); } catch (e) { /* ignore */ }
    });
    var made = this.sceneRenderers;
    Object.keys(made).forEach(function (k) {
      try { made[k].dispose(); } catch (e) { /* ignore */ }
    });
    VideoScenes.releaseContext(gl);
    if (this.quad) try { gl.deleteBuffer(this.quad); } catch (e) { /* ignore */ }
    if (this.vao) try { gl.deleteVertexArray(this.vao); } catch (e) { /* ignore */ }
    this.sceneRenderers = {};
    this.pResolve = undefined;
    this.sceneId = null;
    this.scene = null;
    this.texCam = this.texMaskA = this.texSynth = this.texScene = this.texSoftA = this.texSoftB = null;
    this.fbMaskA = this.fbScene = this.fbSoftA = this.fbSoftB = null;
    this.texSceneOut = this.fbSceneOut = null;
    this.gl = null;
  };

  // Stops ITS OWN canvas tracks and nothing else: the remote tracks belong to
  // the call. Loses the context at once — see Processor.destroy() for why a
  // context left to the garbage collector is a threat to the user's camera.
  KeyInProcessor.prototype.destroy = function () {
    if (this.stopped) return;
    this.stopped = true;
    this.unpump();
    if (this.warm) {
      var w = this.warm;
      this.warm = null;
      clearTimeout(w.timer);
      w.reject(new Error('key-in was destroyed'));
    }
    if (this.capture) {
      try { this.capture.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
    }
    var lose;
    try { lose = this.gl && this.gl.getExtension('WEBGL_lose_context'); } catch (e) { lose = null; }
    this.releaseGL();
    if (lose) { try { lose.loseContext(); } catch (e) { /* ignore */ } }
    this.canvas.width = 0;
    this.canvas.height = 0;
    try { this.video.pause(); } catch (e) { /* ignore */ }
    this.video.srcObject = null;
    var i = _keyIns.indexOf(this);
    if (i >= 0) _keyIns.splice(i, 1);
  };

  // --- the segmentation diagnostic -------------------------------------------
  //
  // "Why is a piece of the room still sharp around me?" has five possible
  // answers, one per stage between the model and the screen: the model's own
  // mask, the resize/interpretation of it, the temporal blend, the
  // dilate/feather/smoothstep, or the composite. This shows each stage's
  // output for ONE inference, side by side, so the stage that first shows the
  // fragment is the one to look at.
  //
  // Off by default and costless when off: one boolean test per frame and per
  // inference. It is opened by `VideoEffects.openDiagnostic()`, by `?segdiag=1`
  // in the URL, or by localStorage['seg-diagnostic'] = '1' (diagnosis only,
  // never written by the app), and closed by its ✕ button or
  // `VideoEffects.closeDiagnostic()`. Its Engines tab (see Live engine
  // comparison and Split view, further down) runs every engine on the same
  // frames and splits your own video by engine.
  //
  // How it keeps the comparison honest:
  //   * It adds NO inference. It reads the mask the one existing
  //     segmentForVideo() call already returned (MediaPipe's callback form runs
  //     the callback synchronously, so the camera frame uploaded by draw() a
  //     moment later is the frame that inference saw — and the skew between
  //     the two reads of the video's clock is printed, not assumed).
  //   * Panes are drawn only on the frame that follows an inference, from the
  //     textures of THAT inference: the raw mask is texMaskRaw before anything
  //     touched it, the blend is the state the mix just wrote, the dilated mask
  //     is copied out of the work texture before the feather overwrites it, and
  //     the matte is the composite shader itself printing its own `m` (uDbg) —
  //     no second implementation of the maths to drift from the real one.
  //   * The panes are drawn into the processor's canvas, copied to a 2D canvas
  //     in the panel in the same task (the keyed frame's trick), and then the
  //     real composite is drawn over the whole canvas. What the call publishes
  //     is therefore identical with the panel open, bar the cost.
  //   * Nothing is logged per frame. One console line when the first inference
  //     arrives, with the model's label list and the mask's shape.

  var DIAG_KEY = 'seg-diagnostic';
  // '1' = the panel opens in a window of its own rather than over the room
  // (see Its own window, below). Written by the panel's ⧉ button and by
  // Settings → Advanced → Segmentation debug.
  var DIAG_WINDOW_KEY = 'seg-diagnostic-window';
  var DIAG_WINDOW_NAME = 'voxal-seg-diagnostic';
  // Silhouette prior (see SIL_*): absent = the default (on for phones, off
  // elsewhere), 'on' / 'off' force it; strength is how far the colour model may
  // take the matte away, 0-1. Diagnosis only, set from the diagnostic panel or
  // Settings → Advanced → Segmentation debug.
  var SIL_KEY = 'silhouette-prior';
  var SIL_STRENGTH_KEY = 'silhouette-strength';
  function readSilMode() {
    try {
      var v = localStorage.getItem(SIL_KEY);
      return v === 'on' || v === 'off' ? v : 'default';
    } catch (e) { return 'default'; }
  }
  function readSilStrength() {
    try {
      var v = parseFloat(localStorage.getItem(SIL_STRENGTH_KEY));
      if (isFinite(v)) return Math.max(0, Math.min(1, v));
    } catch (e) { /* storage unavailable */ }
    return SIL_STRENGTH;
  }
  var DIAG_OVERLAY_MAX = 960;   // the panel's canvas, in px of its long side
  var DIAG_INFO_MS = 250;       // the numbers repaint at most this often
  var DIAG_CHANGED = 26;        // |delta| of 26/255 (~10%) counts as "changed"
  var DIAG_EMA = 0.2;

  var DIAG_VIEWS = [
    ['grid',      'A B C D — side by side'],
    ['stages',    'Every stage: B → C1 → C2 → C3 → C4 → D'],
    ['original',  'A — original camera frame'],
    ['input',     "A′ — what the model was given"],
    ['raw',       'B — raw MediaPipe mask'],
    ['blend',     'C1 — after temporal blend'],
    ['dilated',   'C2 — after dilate'],
    ['feathered', 'C3 — after feather (fed to the composite)'],
    ['matte',     'C4 — matte used (smoothstep + reference + hair)'],
    ['final',     'D — final render'],
    ['heat',      'Stability map (raw mask, successive inferences)'],
    ['compare',   'Engines — every model live, on your own video']
  ];
  var DIAG_PANE = {
    original:  { label: 'A camera',                    src: 'cam' },
    input:     { label: "A' model input",              src: 'in' },
    raw:       { label: 'B raw mask',                  src: 'raw' },
    blend:     { label: 'C1 blended',                  src: 'blend' },
    dilated:   { label: 'C2 dilated',                  src: 'dil' },
    feathered: { label: 'C3 feathered',                src: 'fea' },
    matte:     { label: 'C4 matte used',               src: 'matte' },
    final:     { label: 'D final',                     src: 'final' },
    heat:      { label: 'stability (bright = changing)', src: 'heat' }
  };
  var DIAG_GRIDS = {
    grid:   { ids: ['original', 'raw', 'feathered', 'final'], cols: 2, rows: 2 },
    stages: { ids: ['raw', 'blend', 'dilated', 'feathered', 'matte', 'final'], cols: 3, rows: 2 }
  };

  var _diag = {
    on: false, view: 'grid', lastPipe: 'grid', tint: false, frozen: false, collapsed: false, size: 1,
    error: '', lastInfo: 0, text: ''
    // plus the panel's DOM references (DIAG_UI), set while it is open
  };

  function diagViewValid(v) {
    return DIAG_VIEWS.some(function (x) { return x[0] === v; });
  }

  // Which panes, in which grid, at which size, for a canvas of w x h. The
  // panes keep the camera's aspect (a stages grid uses a third of the height
  // per row, not half), so the region used is not always the whole canvas.
  function diagLayout(view, w, h) {
    var g = DIAG_GRIDS[view] || { ids: [view], cols: 1, rows: 1 };
    // A pane is 1/cols of the canvas on BOTH sides, which is what keeps the
    // camera's aspect.
    return {
      ids: g.ids, cols: g.cols, rows: g.rows,
      pw: Math.floor(w / g.cols), ph: Math.floor(h / g.cols),
      skewMs: 0
    };
  }

  function diagPct(x) { return (x * 100).toFixed(1) + '%'; }

  // --- the panel ---------------------------------------------------------------
  //
  // Two tabs. "Engines" compares the engines on your own picture (the split
  // view, see Split view below) and lists their numbers; "Pipeline" shows the
  // stages of one inference of the engine driving the call. Tuning and the
  // full report fold away under both. The panel is built once per opening and
  // its numbers are repainted in place, so a control never moves or loses
  // focus under the pointer.

  var DIAG_SIZES = [['S', 380], ['M', 460], ['L', 640]];
  var DIAG_COLOR = { ok: '#3ecf8e', warn: '#f5b942', bad: '#ff6b6b', muted: '#8b93a1', accent: '#5aa9ff' };
  // The pipeline's views as the panel offers them: the two overviews as
  // buttons, every single stage in one list.
  var DIAG_OVERVIEWS = [['grid', 'Overview'], ['stages', 'All stages']];
  var DIAG_STAGE_NAMES = {
    original: 'Camera', input: 'Model input', raw: 'Raw mask', blend: 'Blend', dilated: 'Dilate',
    feathered: 'Feather', matte: 'Matte', final: 'Final', heat: 'Stability'
  };
  // Every DOM reference the panel keeps, dropped together when it closes.
  var DIAG_UI = ['el', 'main', 'chip', 'canvas', 'ctx', 'info', 'freezeBtn', 'copyBtn', 'sizeBtn', 'popBtn',
    'tabEngines', 'tabPipeline', 'pageEngines', 'pagePipeline', 'statsBox', 'cmpShow', 'cmpNote',
    'cmpBody', 'cmpRows', 'pipeBtns', 'stageSel', 'engBadge', 'hzBadge', 'engineSelect', 'lay'];

  // Scoped to the panel's id, so nothing here can reach the app's own styles.
  var DIAG_CSS = [
    '#seg-diagnostic{position:fixed;left:max(8px,env(safe-area-inset-left));bottom:max(8px,env(safe-area-inset-bottom));',
    'z-index:2147483000;max-height:calc(100vh - 16px);',
    'max-height:calc(100dvh - 16px - env(safe-area-inset-top) - env(safe-area-inset-bottom));',
    'display:flex;flex-direction:column;box-sizing:border-box;overflow:hidden;',
    'background:#0f1115;color:#e8eaed;border:1px solid #2a2e36;border-radius:14px;',
    'box-shadow:0 14px 44px rgba(0,0,0,.55);font:13px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;',
    'touch-action:manipulation;-webkit-font-smoothing:antialiased}',
    '#seg-diagnostic *{box-sizing:border-box}',
    '#seg-diagnostic [hidden]{display:none!important}',
    '#seg-diagnostic .sd-main{display:flex;flex-direction:column;min-height:0;flex:1 1 auto}',
    '#seg-diagnostic .sd-head{display:flex;align-items:center;gap:6px;padding:6px 6px 6px 12px;cursor:grab;',
    'touch-action:none;user-select:none;-webkit-user-select:none;border-bottom:1px solid #22262d}',
    '#seg-diagnostic .sd-title{font-weight:600;letter-spacing:.01em;margin-right:2px}',
    '#seg-diagnostic .sd-badge{font:11px/1 ui-monospace,Menlo,Consolas,monospace;padding:4px 7px;border-radius:999px;',
    'border:1px solid currentColor;color:#8b93a1;white-space:nowrap;max-width:9em;overflow:hidden;text-overflow:ellipsis}',
    '#seg-diagnostic .sd-badge+.sd-badge{flex:0 0 auto;max-width:none}',
    '#seg-diagnostic .sd-sp{flex:1 1 auto}',
    '#seg-diagnostic button{font:inherit;color:#e8eaed;background:#1c1f26;border:1px solid #2c313a;border-radius:8px;',
    'padding:5px 11px;min-height:32px;cursor:pointer;white-space:nowrap}',
    '#seg-diagnostic button:hover:not(:disabled){background:#252a33;border-color:#3a404b}',
    '#seg-diagnostic button:disabled{opacity:.45;cursor:default}',
    '#seg-diagnostic button[aria-pressed="true"]{background:#1b3556;border-color:#5aa9ff;color:#fff}',
    '#seg-diagnostic :focus-visible{outline:2px solid #5aa9ff;outline-offset:1px}',
    '#seg-diagnostic .sd-icon{min-width:32px;padding:4px 6px;background:transparent;border-color:transparent;color:#aab1bd}',
    '#seg-diagnostic .sd-icon:hover:not(:disabled){background:#1c1f26;border-color:#2c313a;color:#fff}',
    '#seg-diagnostic .sd-tabs{display:flex;gap:4px;margin:8px 12px 0;padding:3px;background:#171a20;border-radius:10px}',
    '#seg-diagnostic .sd-tabs button{flex:1 1 0;border-color:transparent;background:transparent;border-radius:8px}',
    '#seg-diagnostic .sd-tabs button[aria-pressed="true"]{background:#262b35;border-color:#353b47}',
    '#seg-diagnostic .sd-body{overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:10px;min-height:0;flex:1 1 auto}',
    '#seg-diagnostic .sd-page{display:flex;flex-direction:column;gap:10px}',
    '#seg-diagnostic .sd-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
    '#seg-diagnostic .sd-seg{display:inline-flex;gap:0}',
    '#seg-diagnostic .sd-seg button{border-radius:0;margin-left:-1px}',
    '#seg-diagnostic .sd-seg button:first-child{border-radius:8px 0 0 8px;margin-left:0}',
    '#seg-diagnostic .sd-seg button:last-child{border-radius:0 8px 8px 0}',
    '#seg-diagnostic .sd-seg button[aria-pressed="true"]{position:relative;z-index:1}',
    '#seg-diagnostic .sd-label{color:#8b93a1;margin-right:4px}',
    '#seg-diagnostic .sd-hint{color:#8b93a1;font-size:12px}',
    '#seg-diagnostic .sd-note{padding:8px 10px;border-radius:8px;background:#141821;border:1px solid #232937;font-size:12px}',
    '#seg-diagnostic table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}',
    '#seg-diagnostic th{text-align:left;font-weight:500;color:#8b93a1;font-size:11px;padding:0 8px 6px 0;',
    'border-bottom:1px solid #22262d;white-space:nowrap}',
    '#seg-diagnostic td{padding:5px 8px 5px 0;border-bottom:1px solid #1a1d23;white-space:nowrap;vertical-align:middle}',
    '#seg-diagnostic .r{text-align:right}',
    '#seg-diagnostic .sd-num{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}',
    '#seg-diagnostic .sd-eng{display:flex;align-items:center;gap:6px}',
    '#seg-diagnostic .sd-eng input{width:16px;height:16px;margin:0;accent-color:#5aa9ff}',
    '#seg-diagnostic .sd-dot{flex:0 0 8px;width:8px;height:8px;border-radius:50%;background:#8b93a1}',
    '#seg-diagnostic .sd-name{background:transparent;border-color:transparent;padding:4px 6px;font-weight:600}',
    '#seg-diagnostic .sd-use{padding:3px 10px;min-height:30px;font-size:12px}',
    '#seg-diagnostic tr.sd-sub td{border-bottom:1px solid #1a1d23;padding:0 0 6px 30px;white-space:normal;',
    'word-break:break-word;font-size:11px;color:#8b93a1}',
    '#seg-diagnostic tr.sd-hasub td{border-bottom:0}',
    '#seg-diagnostic canvas{display:block;width:100%;height:auto;max-height:46vh;max-height:46dvh;',
    'object-fit:contain;background:#000;border-radius:8px}',
    '#seg-diagnostic select{font:inherit;color:#e8eaed;background:#1c1f26;border:1px solid #2c313a;border-radius:8px;',
    'padding:5px 8px;min-height:32px;max-width:100%}',
    '#seg-diagnostic details{border-top:1px solid #22262d;padding-top:8px}',
    '#seg-diagnostic summary{cursor:pointer;color:#aab1bd;padding:2px 0;font-weight:500}',
    '#seg-diagnostic summary:hover{color:#fff}',
    '#seg-diagnostic pre{margin:6px 0 0;white-space:pre-wrap;word-break:break-word;',
    'font:11px/1.45 ui-monospace,Menlo,Consolas,monospace;color:#c4cad3}',
    '#seg-diagnostic .sd-foot{display:flex;gap:6px;padding:8px 12px;border-top:1px solid #22262d;background:#0f1115}',
    '#seg-diagnostic.sd-collapsed{width:auto!important;border-radius:999px}',
    '#seg-diagnostic .sd-chip{border:0;border-radius:999px;padding:8px 14px;min-height:36px;background:#1c1f26}',
    // In its own window the panel IS the page: no frame, no drag, no size or
    // chip (the window has its own), and the picture may take the height.
    'html.sd-window-doc,html.sd-window-doc body{margin:0;height:100%;background:#0f1115;color-scheme:dark}',
    '#seg-diagnostic.sd-window{position:static;width:100%!important;height:100vh;height:100dvh;max-height:none!important;',
    'border:0;border-radius:0;box-shadow:none}',
    '#seg-diagnostic.sd-window .sd-head{cursor:default}',
    '#seg-diagnostic.sd-window .sd-dockonly{display:none}',
    '#seg-diagnostic.sd-window canvas{max-height:72vh;max-height:72dvh}',
    // A phone has no second window to give, and its title bar no room for one
    // more button.
    '@media (max-width:480px),(hover:none) and (pointer:coarse){#seg-diagnostic:not(.sd-window) .sd-pop{display:none}}'
  ].join('');

  function diagStyle(doc) {
    doc = doc || document;
    if (doc.getElementById('seg-diag-style')) return;
    var s = doc.createElement('style');
    s.id = 'seg-diag-style';
    s.textContent = DIAG_CSS;
    (doc.head || doc.documentElement).appendChild(s);
  }

  function dEl(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function dButton(text, fn, label, cls) {
    var b = dEl('button', cls || '', text);
    b.type = 'button';
    if (label) b.setAttribute('aria-label', label);
    b.addEventListener('click', fn);
    return b;
  }

  function dPress(b, on) {
    if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function diagWidth() {
    return (DIAG_SIZES[_diag.size] || DIAG_SIZES[1])[1];
  }

  function diagBuildPanel() {
    diagStyle();
    var el = dEl('div');
    el.id = 'seg-diagnostic';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Segmentation diagnostic');
    el.style.width = 'min(calc(100vw - 16px), ' + diagWidth() + 'px)';

    // The panel shrinks to this chip: on a phone it is otherwise over the
    // room's own controls (mic, camera), which are underneath it.
    var chip = dButton('Seg ▴', function () { diagCollapse(false); }, null, 'sd-chip');
    el.appendChild(chip);

    var main = dEl('div', 'sd-main');

    // The title bar: what drives the call, how often, and the window's own
    // buttons. Dragging it moves the panel.
    var head = dEl('div', 'sd-head');
    head.appendChild(dEl('span', 'sd-title', 'Segmentation'));
    var engBadge = dEl('span', 'sd-badge', '–'); engBadge.id = 'seg-diag-engine';
    var hzBadge = dEl('span', 'sd-badge', '– Hz');
    head.appendChild(engBadge);
    head.appendChild(hzBadge);
    head.appendChild(dEl('span', 'sd-sp'));
    _diag.sizeBtn = dButton('⤢', function () {
      _diag.size = (_diag.size + 1) % DIAG_SIZES.length;
      if (!_diag.collapsed) el.style.width = 'min(calc(100vw - 16px), ' + diagWidth() + 'px)';
      _diag.sizeBtn.title = 'Panel size: ' + DIAG_SIZES[_diag.size][0];
    }, 'Panel size', 'sd-icon sd-dockonly');
    _diag.sizeBtn.title = 'Panel size: ' + DIAG_SIZES[_diag.size][0];
    head.appendChild(_diag.sizeBtn);
    _diag.popBtn = dButton('⧉', diagTogglePopOut, 'Open in its own window', 'sd-icon sd-pop');
    head.appendChild(_diag.popBtn);
    var hide = dButton('–', function () { diagCollapse(true); }, 'Hide', 'sd-icon sd-dockonly');
    hide.title = 'Shrink to a chip';
    head.appendChild(hide);
    head.appendChild(dButton('✕', diagClose, 'Close', 'sd-icon'));
    diagMakeDraggable(el, head);
    main.appendChild(head);

    var tabs = dEl('div', 'sd-tabs');
    _diag.tabEngines = dButton('Engines', function () { diagSetView('compare'); });
    _diag.tabEngines.title = 'Every engine at once, on your own video';
    _diag.tabPipeline = dButton('Pipeline', function () { diagSetView(_diag.lastPipe || 'grid'); });
    _diag.tabPipeline.title = 'Each stage of one inference, from the model to the picture';
    tabs.appendChild(_diag.tabEngines);
    tabs.appendChild(_diag.tabPipeline);
    main.appendChild(tabs);

    var body = dEl('div', 'sd-body');
    body.appendChild(diagBuildEngines());
    body.appendChild(diagBuildPipeline());
    body.appendChild(diagBuildTuning());
    var full = dEl('details');
    full.appendChild(dEl('summary', '', 'Full report'));
    var info = dEl('pre', '', 'waiting for the first inference…');
    full.appendChild(info);
    body.appendChild(full);
    main.appendChild(body);

    var foot = dEl('div', 'sd-foot');
    _diag.copyBtn = dButton('Copy report', diagCopy);
    _diag.copyBtn.title = 'This device, what is running and every number here, ready to paste into an issue';
    foot.appendChild(_diag.copyBtn);
    var save = dButton('Save PNG', diagSave);
    save.title = 'Save the picture: the split view on the Engines tab, the stages on the Pipeline tab';
    foot.appendChild(save);
    main.appendChild(foot);
    el.appendChild(main);

    _diag.el = el; _diag.main = main; _diag.chip = chip;
    _diag.info = info; _diag.engBadge = engBadge; _diag.hzBadge = hzBadge;
    _diag.lay = null;
    document.body.appendChild(el);
    diagCollapse(_diag.collapsed);
    diagSyncPop();
    diagSyncView();
  }

  // The Engines tab: what the split view shows, and one row per engine.
  function diagBuildEngines() {
    var page = dEl('section', 'sd-page');
    var show = dEl('div', 'sd-row');
    show.appendChild(dEl('span', 'sd-label', 'Your video shows'));
    var seg = dEl('div', 'sd-seg');
    _diag.cmpShow = {};
    [['result', 'Result', 'Each engine with your background, as the call would get it'],
     ['matte', 'Matte', 'Each engine\'s matte: white is you, black is the room']].forEach(function (v) {
      var b = dButton(v[1], function () { cmpSetView(v[0]); });
      b.title = v[2];
      seg.appendChild(b);
      _diag.cmpShow[v[0]] = b;
    });
    show.appendChild(seg);
    page.appendChild(show);

    _diag.cmpNote = dEl('div', 'sd-note');
    page.appendChild(_diag.cmpNote);

    var table = dEl('table');
    var thead = dEl('thead'), hr = dEl('tr');
    [['Engine', ''], ['Inference', 'r'], ['Rate', 'r'], ['Match', 'r'], ['', 'r']].forEach(function (h) {
      var th = dEl('th', h[1], h[0]);
      if (h[0] === 'Match') th.title = 'Overlap (IoU) of its mask with the engine driving the call';
      if (h[0] === 'Inference') th.title = 'Time per mask, p50';
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);
    _diag.cmpBody = dEl('tbody');
    _diag.cmpRows = {};
    table.appendChild(_diag.cmpBody);
    page.appendChild(table);
    page.appendChild(dEl('div', 'sd-hint',
      'Every engine is handed the same frames at once, so each is faster alone: untick the others to time one. ' +
      'Tap a name to show only that engine; Use moves the call to it.'));
    _diag.pageEngines = page;
    return page;
  }

  // The Pipeline tab: one inference, stage by stage, and the numbers on it.
  function diagBuildPipeline() {
    var page = dEl('section', 'sd-page');
    var row = dEl('div', 'sd-row');
    var seg = dEl('div', 'sd-seg');
    _diag.pipeBtns = {};
    DIAG_OVERVIEWS.forEach(function (v) {
      var b = dButton(v[1], function () { diagSetView(v[0]); });
      b.title = (DIAG_VIEWS.filter(function (x) { return x[0] === v[0]; })[0] || [])[1] || '';
      seg.appendChild(b);
      _diag.pipeBtns[v[0]] = b;
    });
    row.appendChild(seg);
    var sel = dEl('select');
    sel.setAttribute('aria-label', 'One stage');
    var ph = dEl('option', '', 'One stage…'); ph.value = ''; ph.disabled = true;
    sel.appendChild(ph);
    Object.keys(DIAG_STAGE_NAMES).forEach(function (k) {
      var o = dEl('option', '', DIAG_STAGE_NAMES[k]);
      o.value = k;
      o.title = (DIAG_VIEWS.filter(function (x) { return x[0] === k; })[0] || [])[1] || '';
      sel.appendChild(o);
    });
    sel.addEventListener('change', function () { if (sel.value) diagSetView(sel.value); });
    row.appendChild(sel);
    _diag.stageSel = sel;
    // Above the picture, not under it: on a short screen the picture is what
    // scrolls away, never the controls.
    _diag.freezeBtn = dButton('Freeze', function () {
      _diag.frozen = !_diag.frozen;
      _diag.freezeBtn.textContent = _diag.frozen ? 'Resume' : 'Freeze';
      dPress(_diag.freezeBtn, _diag.frozen);
    });
    _diag.freezeBtn.title = 'Keep this inference on screen';
    row.appendChild(_diag.freezeBtn);
    page.appendChild(row);

    var canvas = dEl('canvas');
    canvas.width = 16; canvas.height = 9;
    canvas.addEventListener('click', diagCanvasClick);
    page.appendChild(canvas);
    _diag.canvas = canvas; _diag.ctx = canvas.getContext('2d');

    var tintLabel = dEl('label', 'sd-hint');
    tintLabel.style.cssText = 'display:inline-flex;align-items:center;gap:6px';
    var tint = dEl('input');
    tint.type = 'checkbox';
    tint.checked = !!_diag.tint;
    tint.addEventListener('change', function () { _diag.tint = !!tint.checked; });
    tintLabel.appendChild(tint);
    tintLabel.appendChild(document.createTextNode('Tint the undecided band (the mask between the edge thresholds)'));
    page.appendChild(tintLabel);

    _diag.statsBox = dEl('div');
    page.appendChild(_diag.statsBox);
    _diag.pagePipeline = page;
    return page;
  }

  // Everything that changes how the camera behaves, folded away.
  function diagBuildTuning() {
    var tune = dEl('details');
    tune.id = 'seg-diag-tune';
    tune.appendChild(dEl('summary', '', 'Tuning'));
    var box = dEl('div', 'sd-row');
    box.style.marginTop = '6px';

    // The engine that drives the call, switchable under the running camera.
    // Offered only where the Longpipe script is present; the choice is stored,
    // so it survives a reload exactly like ?segengine=longpipe would.
    if (typeof LongpipeEngine !== 'undefined') {
      var eng = dEl('select');
      eng.style.flex = '1 1 100%';
      eng.setAttribute('aria-label', 'Segmentation engine');
      var visionHere = typeof VisionEngine !== 'undefined' && VisionEngine.available();
      var engs = visionHere
        ? [['vision', 'Engine: Apple Vision (default on ' + VisionEngine.deviceName() + ')'], ['longpipe', 'Engine: Longpipe'], ['mediapipe', 'Engine: MediaPipe']]
        : [['longpipe', 'Engine: Longpipe (default)'], ['mediapipe', 'Engine: MediaPipe']];
      if (typeof RvmEngine !== 'undefined') engs.push(['rvm', 'Engine: RVM (experimental, GPL weights: previews and make rvm-assets)']);
      if (typeof P3mEngine !== 'undefined') engs.push(['p3m', 'Engine: P3M-Net (experimental, 78 MB download)']);
      if (typeof BgmEngine !== 'undefined') engs.push(['bgm', 'Engine: BackgroundMattingV2 (experimental, needs a picture of the empty room)']);
      if (typeof LabEngine !== 'undefined') engs.push(['lab', 'Engine: matting lab (candidates; make lab-assets)']);
      engs.forEach(function (v) {
        var o = dEl('option', '', v[1]); o.value = v[0]; eng.appendChild(o);
      });
      eng.value = engine();
      eng.addEventListener('change', function () {
        eng.disabled = true;       // one swap at a time
        diagUseEngine(eng.value);
      });
      box.appendChild(eng);
      _diag.engineSelect = eng;
    }

    var silSel = dEl('select');
    silSel.style.flex = '1 1 auto';
    silSel.setAttribute('aria-label', 'Silhouette prior');
    [['default', 'Silhouette: default'], ['on', 'Silhouette: on'], ['off', 'Silhouette: off']].forEach(function (v) {
      var o = dEl('option', '', v[1]); o.value = v[0]; silSel.appendChild(o);
    });
    silSel.value = readSilMode();
    silSel.addEventListener('change', function () { setDebug(SIL_KEY, silSel.value === 'default' ? null : silSel.value); });
    box.appendChild(silSel);
    var silStr = dEl('input');
    silStr.style.cssText = 'flex:1 1 120px;min-width:80px';
    silStr.type = 'range'; silStr.min = '0'; silStr.max = '1'; silStr.step = '0.05';
    silStr.setAttribute('aria-label', 'Silhouette prior strength');
    silStr.title = 'Silhouette prior strength';
    silStr.value = String(readSilStrength());
    var silVal = dEl('span', 'sd-num', Number(silStr.value).toFixed(2));
    silVal.style.cssText = 'min-width:34px;text-align:right';
    silStr.addEventListener('input', function () {
      silVal.textContent = Number(silStr.value).toFixed(2);
      setDebug(SIL_STRENGTH_KEY, silStr.value);
    });
    box.appendChild(silStr);
    box.appendChild(silVal);
    tune.appendChild(box);
    return tune;
  }

  // Move the call to another engine, from the tuning list or an engine's Use
  // button; every control that can do it waits for the swap to land.
  var _diagSwapping = false;
  function diagUseEngine(name) {
    if (_diagSwapping) return Promise.resolve(engine());
    _diagSwapping = true;
    diagSyncEngineControls();
    function done() {
      _diagSwapping = false;
      diagSyncEngineControls();
      return engine();
    }
    return setEngine(name).then(done, done);
  }

  function diagSyncEngineControls() {
    if (_diag.engineSelect) {
      _diag.engineSelect.value = engine();
      _diag.engineSelect.disabled = _diagSwapping;
    }
    if (_diag.on && _diag.view === 'compare') cmpRenderTable();
  }

  // Move the panel by its title bar. A drag leaves it where it was dropped,
  // pinned by top/left (the bottom anchor is dropped), and never off screen.
  function diagMakeDraggable(el, handle) {
    var drag = null;
    handle.addEventListener('pointerdown', function (ev) {
      if (el.classList.contains('sd-window')) return;
      if (ev.target.closest && ev.target.closest('button, select, input')) return;
      var r = el.getBoundingClientRect();
      drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
      try { handle.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      handle.style.cursor = 'grabbing';
    });
    handle.addEventListener('pointermove', function (ev) {
      if (!drag) return;
      var r = el.getBoundingClientRect();
      var x = Math.max(0, Math.min(innerWidth - Math.min(r.width, innerWidth), ev.clientX - drag.dx));
      var y = Math.max(0, Math.min(innerHeight - 40, ev.clientY - drag.dy));
      el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.bottom = 'auto';
      el.style.maxHeight = 'calc(100dvh - ' + (y + 8) + 'px)';
    });
    function end() { drag = null; handle.style.cursor = ''; }
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  // What the panel shows follows the view: the tab that is up, its page, and
  // which of the pipeline's views is marked.
  function diagSyncView() {
    if (!_diag.el) return;
    var c = _diag.view === 'compare';
    dPress(_diag.tabEngines, c);
    dPress(_diag.tabPipeline, !c);
    _diag.pageEngines.hidden = !c;
    _diag.pagePipeline.hidden = c;
    Object.keys(_diag.pipeBtns).forEach(function (k) { dPress(_diag.pipeBtns[k], _diag.view === k); });
    _diag.stageSel.value = DIAG_STAGE_NAMES[_diag.view] ? _diag.view : '';
    Object.keys(_diag.cmpShow).forEach(function (k) { dPress(_diag.cmpShow[k], _cmp.view === k); });
    dPress(_diag.freezeBtn, _diag.frozen);
    _diag.canvas.style.cursor = DIAG_GRIDS[_diag.view] ? 'pointer' : 'default';
    if (c) cmpRenderTable();
  }

  // Shrink the panel to a chip, or bring it back. A hidden panel takes no
  // pictures (diagBegin), so it costs nothing while it is out of the way; the
  // split view on your own video carries on.
  function diagCollapse(on) {
    _diag.collapsed = !!on;
    if (!_diag.el) return;
    _diag.main.hidden = !!on;
    _diag.chip.hidden = !on;
    _diag.el.classList.toggle('sd-collapsed', !!on);
    if (!on) _diag.el.style.width = 'min(calc(100vw - 16px), ' + diagWidth() + 'px)';
  }

  function diagOpen(view) {
    if (_diag.on) {
      if (view && diagViewValid(view)) diagSetView(view);
      return diagState();
    }
    if (view && diagViewValid(view)) _diag.view = view;
    if (typeof document === 'undefined' || !document.body) return null;
    _diag.on = true;
    _diag.frozen = false;
    _diag.collapsed = false;
    _diag.error = '';
    if (_diag.view !== 'compare') _diag.lastPipe = _diag.view;
    diagBuildPanel();
    // Without a click to open it, a browser would block the window and say
    // so: there the panel stays over the room, and its ⧉ moves it. The Mac
    // app lets this webview open windows on its own (lib.rs).
    if (diagWantsWindow() && diagMayOpenWindow()) diagPopOut();
    if (_diag.view === 'compare') cmpStart();
    return diagState();
  }

  function diagClose() {
    if (!_diag.on) return;
    _diag.on = false;
    cmpStop();
    if (_active) _active.diagRelease();
    var win = _diag.win;
    diagForgetWindow();
    if (_diag.el && _diag.el.parentNode) _diag.el.parentNode.removeChild(_diag.el);
    var style = document.getElementById('seg-diag-style');
    if (style && style.parentNode) style.parentNode.removeChild(style);
    DIAG_UI.forEach(function (k) { _diag[k] = null; });
    try { if (win && !win.closed) win.close(); } catch (e) { /* already gone */ }
  }

  // --- its own window ----------------------------------------------------------
  //
  // The panel can leave the room for a window of its own: a second screen, or
  // simply out from over the picture it is diagnosing. It is the SAME panel —
  // this window still builds it, keeps its state and draws into its canvas on
  // every inference; only its DOM moves, into a blank same-origin window
  // opened with window.open. Nothing is posted between windows and nothing is
  // duplicated, so the numbers cannot drift from the docked panel's.
  //
  // In the Mac app, window.open answers only because lib.rs gives the main
  // webview a handler that creates the window from the opener's own WebKit
  // configuration — otherwise it returns null, as it does for anything but
  // this blank page.
  //
  // Closing the window closes the panel, exactly like its ✕; the ⇲ button
  // puts it back over the room instead. Either way the window is watched by
  // polling `closed`, not by its unload events: the blank page can be
  // replaced once while it opens (a late load of about:blank), and that
  // fires the same events as a close.
  function diagWantsWindow() { return readDebug(DIAG_WINDOW_KEY) === '1'; }

  function diagMayOpenWindow() {
    if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
    if (window.__TAURI__) return true;
    var ua = typeof navigator !== 'undefined' && navigator.userActivation;
    return !ua || !!ua.isActive;
  }

  function diagWindowDoc(w) {
    try { return w && !w.closed && w.document && w.document.body ? w.document : null; } catch (e) { return null; }
  }

  // Put the panel into `doc`, with its styles. Also the repair after the page
  // under it was replaced, so it is safe to call again.
  function diagMountIn(doc) {
    if (!_diag.el) return;
    diagStyle(doc);
    doc.documentElement.classList.add('sd-window-doc');
    try { doc.title = 'Segmentation diagnostic'; } catch (e) { /* ignore */ }
    _diag.el.classList.add('sd-window');
    doc.body.appendChild(_diag.el);
  }

  function diagPopOut() {
    if (!_diag.el) return false;
    if (diagWindowDoc(_diag.win)) {
      try { _diag.win.focus(); } catch (e) { /* ignore */ }
      return true;
    }
    var w;
    try {
      var h = Math.max(520, Math.min(900, ((window.screen && window.screen.availHeight) || 900) - 80));
      w = window.open('about:blank', DIAG_WINDOW_NAME,
        'popup=yes,width=' + (diagWidth() + 40) + ',height=' + h);
    } catch (e) { w = null; }
    var doc = diagWindowDoc(w);
    if (!doc) {
      try { if (w) w.close(); } catch (e) { /* ignore */ }
      return false;
    }
    _diag.win = w;
    // A drag left it pinned by top/left; in a window it is the whole page.
    var st = _diag.el.style;
    st.left = st.top = st.bottom = st.maxHeight = '';
    diagCollapse(false);
    diagMountIn(doc);
    diagSyncPop();
    _diag.winTimer = setInterval(diagWatchWindow, 250);
    try { w.focus(); } catch (e) { /* ignore */ }
    return true;
  }

  function diagWatchWindow() {
    var w = _diag.win;
    if (!w) return;
    var gone = true;
    try { gone = w.closed; } catch (e) { /* treat as closed */ }
    if (gone) { diagForgetWindow(); diagClose(); return; }
    var doc = diagWindowDoc(w);
    if (doc && _diag.el && !doc.body.contains(_diag.el)) diagMountIn(doc);
  }

  function diagForgetWindow() {
    if (_diag.winTimer) clearInterval(_diag.winTimer);
    _diag.winTimer = 0;
    _diag.win = null;
  }

  // Back over the room, where it was before it left.
  function diagDock() {
    var w = _diag.win;
    diagForgetWindow();
    if (_diag.el) {
      _diag.el.classList.remove('sd-window');
      diagStyle(document);
      document.body.appendChild(_diag.el);
      diagCollapse(_diag.collapsed);
      diagSyncPop();
    }
    try { if (w && !w.closed) w.close(); } catch (e) { /* ignore */ }
  }

  // The ⧉ / ⇲ button. The choice is remembered for the next opening.
  function diagTogglePopOut() {
    if (_diag.win) {
      writeDebug(DIAG_WINDOW_KEY, null);
      diagDock();
      return;
    }
    writeDebug(DIAG_WINDOW_KEY, '1');
    if (!diagPopOut() && _diag.popBtn) {
      _diag.popBtn.title = 'The window could not be opened (blocked?) — click to try again';
    }
  }

  function diagSyncPop() {
    var b = _diag.popBtn;
    if (!b) return;
    var out = !!_diag.win;
    b.textContent = out ? '⇲' : '⧉';
    b.title = out ? 'Put it back over the room' : 'Open in its own window';
    b.setAttribute('aria-label', b.title);
  }

  // The settings toggle, applied here: move a panel that is open.
  function diagApplyWindowPref() {
    if (!_diag.on || !_diag.el) return;
    if (diagWantsWindow()) { if (!_diag.win && diagMayOpenWindow()) diagPopOut(); }
    else if (_diag.win) diagDock();
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    // A window left behind by the page that drew it would be a frozen panel.
    window.addEventListener('pagehide', function () {
      try { if (_diag.win && !_diag.win.closed) _diag.win.close(); } catch (e) { /* ignore */ }
    });
  }

  function diagSetView(view) {
    if (!diagViewValid(view)) return false;
    _diag.view = view;
    if (view !== 'compare') _diag.lastPipe = view;
    // A frozen picture was drawn in the old layout; the next inference redraws.
    if (_diag.frozen) {
      _diag.frozen = false;
      if (_diag.freezeBtn) _diag.freezeBtn.textContent = 'Freeze';
    }
    // Comparing is the one view that costs something: leaving it frees the
    // engines it loaded and gives your video back.
    if (view === 'compare') cmpStart(); else cmpStop();
    diagSyncView();
    return true;
  }

  // A click on one picture of an overview opens that stage on its own.
  function diagCanvasClick(ev) {
    var cv = _diag.canvas, lay = _diag.lay;
    if (!cv || !lay || lay.ids.length < 2) return;
    var r = cv.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var col = Math.min(lay.cols - 1, Math.floor((ev.clientX - r.left) / r.width * lay.cols));
    var row = Math.min(lay.rows - 1, Math.floor((ev.clientY - r.top) / r.height * lay.rows));
    var id = lay.ids[row * lay.cols + col];
    if (id) diagSetView(id);
  }

  // The report to paste into an issue: what this device is, what is running,
  // and every number the panel shows.
  function diagReport() {
    var lines = ['Voxal segmentation report · ' + new Date().toISOString()];
    try {
      lines.push(navigator.userAgent);
      lines.push('window ' + innerWidth + 'x' + innerHeight + ' @' + (window.devicePixelRatio || 1) + 'x');
    } catch (e) { /* ignore */ }
    var p = _active && _active._dg;
    if (p && p.st) lines.push('', diagInfoText(p));
    else lines.push('', 'no inference yet');
    var cs = cmpState();
    if (cs.on) {
      lines.push('', 'engines compared (split view: ' + cs.view + (cs.focus ? ', only ' + cs.focus : '') + '):');
      cs.entries.forEach(function (e) {
        lines.push('  ' + e.name + (e.primary ? ' (drives the picture)' : '') + ': ' + e.state +
          (e.error ? ' — ' + e.error : '') +
          ' · ' + (e.ms === null ? '–' : e.ms.toFixed(1) + ' ms') +
          ' · ' + (e.hz ? e.hz.toFixed(1) + ' Hz' : '–') +
          ' · person ' + (e.person === null ? '–' : (e.person * 100).toFixed(1) + '%') +
          ' · vs ' + (cs.reference || '–') + ' ' + (e.iou === null ? '–' : e.iou.toFixed(3)) +
          (e.note ? ' · ' + e.note : ''));
      });
    }
    return lines.join('\n');
  }

  function diagCopy() {
    var text = diagReport();
    var btn = _diag.copyBtn;
    // The document the panel is in — its own window's, once popped out: the
    // clipboard answers only the document that has the focus.
    var doc = (_diag.el && _diag.el.ownerDocument) || document;
    var nav = (doc.defaultView && doc.defaultView.navigator) || navigator;
    function flash(msg) {
      if (!btn) return;
      btn.textContent = msg;
      setTimeout(function () { if (btn) btn.textContent = 'Copy report'; }, 1500);
    }
    function fallback() {
      try {
        var ta = dEl('textarea');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0';
        ta.value = text;
        doc.body.appendChild(ta);
        ta.select();
        var ok = doc.execCommand && doc.execCommand('copy');
        doc.body.removeChild(ta);
        flash(ok ? 'Copied ✓' : 'Copy failed');
      } catch (e) { flash('Copy failed'); }
    }
    try {
      if (nav.clipboard && nav.clipboard.writeText) {
        nav.clipboard.writeText(text).then(function () { flash('Copied ✓'); }, fallback);
      } else fallback();
    } catch (e) { fallback(); }
    return text;
  }

  // The picture of the tab that is up: the split view, or the stages.
  function diagSave() {
    try {
      var c = _diag.view === 'compare' ? _split.canvas : _diag.canvas;
      if (!c || !c.width) return;
      c.toBlob(function (blob) {
        if (!blob) return;
        var url = URL.createObjectURL(blob);
        var doc = (_diag.el && _diag.el.ownerDocument) || document;
        var a = doc.createElement('a');
        a.href = url; a.download = 'voxal-seg-' + (_diag.view === 'compare' ? 'engines' : _diag.view) + '.png';
        doc.body.appendChild(a); a.click(); doc.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      }, 'image/png');
    } catch (e) { /* a long-press on the picture still saves it */ }
  }

  function diagAutoOpen() {
    if (_diag.on) return;
    var want = false;
    try {
      want = /[?&]segdiag=(1|compare)(&|$)/.test(location.search) || localStorage.getItem(DIAG_KEY) === '1';
    } catch (e) { /* storage blocked */ }
    if (want) diagOpen(/[?&]segdiag=compare(&|$)/.test(location.search) ? 'compare' : undefined);
  }

  // The numbers, for the panel and for tests. Null when the panel is closed or
  // no inference has arrived since it opened.
  function diagState() {
    var p = _active && _active._dg;
    return {
      on: _diag.on, view: _diag.view, frozen: _diag.frozen, error: _diag.error,
      inWindow: !!_diag.win,
      inference: p ? p.n : 0,
      stats: p && p.st ? {
        width: p.w, height: p.h, masks: _active._maskCount || 0,
        person: p.st.person, mid: p.st.mid,
        meanDelta: p.st.mean, changed: p.st.changed, flips: p.st.flips,
        hz: p.hz, skewMs: p.skewMs, compared: p.compared, last: p.last
      } : null
    };
  }

  // The running engine's own account of itself, refreshed at most once a
  // second (Longpipe's pipeline stats are asynchronous) and printed from the
  // last answer.
  var _engLine = '', _engAt = 0;
  function diagEngineText() {
    var now = performance.now();
    if (now - _engAt > 1000) {
      _engAt = now;
      engineStats().then(function (s) {
        var t = 'engine: ' + s.engine;
        if (s.engine === 'longpipe') {
          var pl = s.pipeline || {};
          t += ' · key ' + s.key + ' (' + s.keySwitches + ' switch' + (s.keySwitches === 1 ? '' : 'es') + ')' +
            ' · preset ' + (pl.preset || '–') + ' · its model ' + (pl.modelMs ? pl.modelMs.toFixed(1) + ' ms' : '–') +
            '\nour read-back + mask ' + (s.ourMsP50 === null ? '–' : s.ourMsP50.toFixed(2) + ' ms p50 / ' + s.ourMsP95.toFixed(2) + ' p95') +
            ' · masks ' + (s.maskHz === null ? '–' : s.maskHz + ' Hz') + ' · held ' + s.heldFrames +
            ' · init ' + (s.initMs === null ? '–' : s.initMs + ' ms') + ' · edgeE ' + s.edgeE +
            '\nthe mask is read from Longpipe\'s OUTPUT stream, so it lags the camera by that pipeline\'s latency (not measured here)';
          if (s.errors && s.errors.length) t += '\nlongpipe errors: ' + s.errors.join(' | ');
        }
        if (s.engine === 'rvm') {
          t += ' · ' + s.model + ' on ' + s.ep + ' · input ' + s.input + ' @ ' + s.ratio +
            '\ninference ' + (s.inferMsP50 === null ? '–' : s.inferMsP50.toFixed(1) + ' ms p50 / ' + s.inferMsP95.toFixed(1) + ' p95') +
            ' · masks ' + (s.maskHz === null ? '–' : s.maskHz + ' Hz') + ' · init ' + (s.initMs === null ? '–' : s.initMs + ' ms') +
            '\nthe matte trails the camera by about one inference';
          if (s.errors && s.errors.length) t += '\nrvm errors: ' + s.errors.join(' | ');
        }
        if (s.engine === 'lab') {
          t += ' · ' + s.label + ' [' + s.licence + '] (' + s.modelMB + ' MB) on ' + s.ep + ' · input ' + s.input +
            '\ninference ' + (s.inferMsP50 === null ? '–' : s.inferMsP50.toFixed(1) + ' ms p50 / ' + s.inferMsP95.toFixed(1) + ' p95') +
            ' · masks ' + (s.maskHz === null ? '–' : s.maskHz + ' Hz') + ' · init ' + (s.initMs === null ? '–' : s.initMs + ' ms');
          if (s.errors && s.errors.length) t += '\nlab errors: ' + s.errors.join(' | ');
        }
        if (s.engine === 'vision') {
          t += ' · input ' + s.input +
            '\nround trip ' + (s.inferMsP50 === null ? '–' : s.inferMsP50.toFixed(1) + ' ms p50 / ' + s.inferMsP95.toFixed(1) + ' p95') +
            ' (Vision ' + (s.visionMsP50 === null ? '–' : s.visionMsP50.toFixed(1)) + ' · IPC ' + (s.ipcMsP50 === null ? '–' : s.ipcMsP50.toFixed(1)) + ')' +
            ' · masks ' + (s.maskHz === null ? '–' : s.maskHz + ' Hz') + ' · init ' + (s.initMs === null ? '–' : s.initMs + ' ms') +
            '\nthe mask trails the camera by about one round trip';
          if (s.errors && s.errors.length) t += '\nvision errors: ' + s.errors.join(' | ');
        }
        if (s.engine === 'p3m') {
          t += ' · ' + s.model + ' (' + s.modelMB + ' MB' + (s.cached ? ', cached' : '') + ') on ' + s.ep + ' · input ' + s.input +
            '\ninference ' + (s.inferMsP50 === null ? '–' : s.inferMsP50.toFixed(1) + ' ms p50 / ' + s.inferMsP95.toFixed(1) + ' p95') +
            ' · masks ' + (s.maskHz === null ? '–' : s.maskHz + ' Hz') +
            '\nload ' + (s.loadMs === null ? '–' : s.loadMs + ' ms') + ' · session ' + (s.sessionMs === null ? '–' : s.sessionMs + ' ms') +
            ' · first run ' + (s.firstRunMs === null ? '–' : s.firstRunMs + ' ms') + ' · init ' + (s.initMs === null ? '–' : s.initMs + ' ms') +
            '\nthe matte trails the camera by about one inference';
          if (s.errors && s.errors.length) t += '\np3m errors: ' + s.errors.join(' | ');
        }
        if (s.engine === 'bgm') {
          t += ' · ' + s.model + ' s' + s.scale + ' (' + s.modelMB + ' MB' + (s.cached ? ', cached' : '') + ') on ' + s.ep +
            ' · input ' + s.input + ' · plate ' + (s.plate || 'none') + (s.plateGain ? ' x' + s.plateGain.join('/') : '') +
            '\ninference ' + (s.inferMsP50 === null ? '–' : s.inferMsP50.toFixed(1) + ' ms p50 / ' + s.inferMsP95.toFixed(1) + ' p95') +
            ' · masks ' + (s.maskHz === null ? '–' : s.maskHz + ' Hz') +
            ' · init ' + (s.initMs === null ? '–' : s.initMs + ' ms') +
            '\nthe matte trails the camera by about one inference';
          if (s.errors && s.errors.length) t += '\nbgm errors: ' + s.errors.join(' | ');
        }
        if (s.fallback) t += '\nfell back to MediaPipe: ' + s.fallback;
        _engLine = t;
      }, function () { /* keep the last line */ });
    }
    return _engLine;
  }

  function diagInfoText(p) {
    var st = p.st, lines = [];
    var eng = diagEngineText();
    if (eng) lines.push(eng);
    lines.push('inference #' + p.n + ' · ' + (p.hz ? p.hz.toFixed(1) : '–') + ' Hz · mask ' +
      p.w + 'x' + p.h + ' · ' + (_active._maskCount || 0) + ' mask(s)' +
      (p.labels ? ' · labels ' + p.labels : ''));
    lines.push('same frame? video clock skew between inference and draw: ' +
      (p.skewMs === null ? '–' : p.skewMs.toFixed(1) + ' ms'));
    lines.push(_active.maskCut > 0
      ? 'mask cut: raw values <= ' + Math.round(_active.maskCut * 100) + '% are background (?maskcut=0 to compare without)'
      : 'mask cut: OFF');
    lines.push('raw mask: person (>=50%) ' + diagPct(st.person) +
      ' · mid-confidence (' + Math.round(_active.edge.lo * 100) + '-' +
      Math.round(_active.edge.hi * 100) + '%) ' + diagPct(st.mid));
    if (p.compared) {
      lines.push('vs previous inference: mean |delta| ' + diagPct(st.mean) +
        ' · pixels changed >10% ' + diagPct(st.changed) +
        ' · crossing 50% ' + diagPct(st.flips));
    }
    var ap = _active;
    lines.push('silhouette prior: ' + ap.silMode + (ap.silhouette ? ' (running' : ' (not running') +
      (ap.silhouette && !ap.refOn ? ', Fixed camera is off' : '') + ')' +
      (ap.silhouette ? ' · colour model ' + (ap.silOn ? 'ready' : 'learning') +
        ' · person ' + (ap.silNf || 0) + ' px, room ' + (ap.silNg || 0) + ' px · strength ' +
        ap.silStrength.toFixed(2) + ' · head ' +
        (ap.silBody ? 'found at ' + Math.round(ap.silBody[0] * 100) + '%/' + Math.round(ap.silBody[1] * 100) + '%, body expected under it' : 'not found') : ''));
    lines.push('person pixels = high mask values. Sitting still, "crossing 50%" ' +
      'should be close to 0; speckle there is the model, not the pipeline.');
    if (_diag.error) lines.push('diagnostic error: ' + _diag.error);
    return lines.join('\n');
  }

  // --- the processor's half --------------------------------------------------

  // Lazily make what the panes need: the program, and three mask-sized
  // textures (the model's input, the dilated mask, the stability map). Reshaped
  // when the mask is.
  Processor.prototype.diagEnsure = function () {
    var gl = this.gl, W = this.segW, H = this.segH;
    var d = this._dg || (this._dg = {
      prog: null, texIn: null, texDil: null, texHeat: null, w: 0, h: 0,
      prev: null, heat: null, fresh: false, n: 0, st: null, last: null,
      compared: 0, hz: 0, lastAt: 0, vt: 0, skewMs: null, labels: ''
    });
    if (!d.prog) d.prog = program(gl, FRAG_DIAG);
    if (d.w !== W || d.h !== H) {
      [d.texIn, d.texDil, d.texHeat].forEach(function (t) {
        if (t) try { gl.deleteTexture(t); } catch (e) { /* ignore */ }
      });
      d.texIn = texture(gl, W, H, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      d.texDil = texture(gl, W, H, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
      d.texHeat = texture(gl, W, H, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
      d.w = W; d.h = H;
      d.prev = null;
      d.heat = new Uint8Array(W * H);
      d.n = 0; d.st = null; d.last = null; d.compared = 0;
    }
    return d;
  };

  Processor.prototype.diagRelease = function () {
    var gl = this.gl, d = this._dg;
    this._dg = null;
    if (!d || !gl) return;
    [d.texIn, d.texDil, d.texHeat].forEach(function (t) {
      if (t) try { gl.deleteTexture(t); } catch (e) { /* ignore */ }
    });
    if (d.prog) try { gl.deleteProgram(d.prog); } catch (e) { /* ignore */ }
  };

  // Called from uploadMask() with the raw mask, before anything has touched
  // it: what the model was given, how stable the mask is against the previous
  // inference, and the stability map. The mask's lifetime ends with the
  // segmenter's callback, so it is read here and not kept.
  Processor.prototype.diagIngest = function (data, w, h) {
    try {
      var gl = this.gl, n = w * h;
      if (!data || data.length < n) return;
      var d = this.diagEnsure();

      // The model's input, as it is right now: the downscaled (and, in a dim
      // room, brightened) canvas the segmenter was handed a moment ago.
      gl.bindTexture(gl.TEXTURE_2D, d.texIn);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, this.segCanvas);

      var lo = this.edge.lo * 255, hi = this.edge.hi * 255;
      var prev = d.prev, heat = d.heat;
      var hadPrev = !!prev;
      var person = 0, mid = 0, changed = 0, flips = 0, sum = 0, i, v, q, dl;
      if (prev) {
        for (i = 0; i < n; i++) {
          v = data[i]; q = prev[i];
          if (v >= 128) person++;
          if (v > lo && v < hi) mid++;
          dl = v > q ? v - q : q - v;
          sum += dl;
          if (dl >= DIAG_CHANGED) changed++;
          if ((v >= 128) !== (q >= 128)) flips++;
          dl = dl * 4; if (dl > 255) dl = 255;
          heat[i] = (heat[i] * 7 + dl) >> 3;
        }
      } else {
        for (i = 0; i < n; i++) {
          v = data[i];
          if (v >= 128) person++;
          if (v > lo && v < hi) mid++;
        }
        d.prev = prev = new Uint8Array(n);
      }
      prev.set(data.subarray ? data.subarray(0, n) : data);

      // `last` is this inference alone, `st` a short moving average of it.
      // The change figures need two inferences: the first has nothing to be
      // compared with, so it must not seed them with a fake zero.
      var cur = { person: person / n, mid: mid / n };
      if (!d.st) d.st = { person: cur.person, mid: cur.mid, mean: 0, changed: 0, flips: 0 };
      else {
        d.st.person += (cur.person - d.st.person) * DIAG_EMA;
        d.st.mid += (cur.mid - d.st.mid) * DIAG_EMA;
      }
      if (hadPrev) {
        cur.mean = sum / n / 255; cur.changed = changed / n; cur.flips = flips / n;
        if (!d.compared) {
          d.st.mean = cur.mean; d.st.changed = cur.changed; d.st.flips = cur.flips;
        } else {
          d.st.mean += (cur.mean - d.st.mean) * DIAG_EMA;
          d.st.changed += (cur.changed - d.st.changed) * DIAG_EMA;
          d.st.flips += (cur.flips - d.st.flips) * DIAG_EMA;
        }
        d.compared++;
      }
      d.last = cur;

      gl.bindTexture(gl.TEXTURE_2D, d.texHeat);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.UNSIGNED_BYTE, heat);

      var now = performance.now();
      if (d.lastAt) {
        var hz = 1000 / Math.max(1, now - d.lastAt);
        d.hz = d.hz ? d.hz + (hz - d.hz) * DIAG_EMA : hz;
      }
      d.lastAt = now;
      d.vt = this.video.currentTime;
      d.n++;

      if (d.n === 1) {
        var labels = '';
        try { labels = JSON.stringify(this.segmenter.getLabels()); } catch (e) { labels = 'n/a'; }
        d.labels = labels;
        // One line per opening, never per frame.
        if (typeof console !== 'undefined' && console.info) {
          console.info('[voxal seg-diagnostic] mask ' + w + 'x' + h + ', ' + (this._maskCount || 0) +
            ' mask(s), labels ' + labels + ', input canvas ' + this.segCanvas.width + 'x' +
            this.segCanvas.height + ', video ' + this.video.videoWidth + 'x' + this.video.videoHeight);
        }
      }
    } catch (e) {
      _diag.error = String(e && e.message || e);
    }
  };

  // The dilated mask lives in fbMaskA for exactly one step. Copy it out.
  Processor.prototype.diagKeepDilated = function () {
    try {
      var gl = this.gl, d = this._dg;
      if (!d || !d.texDil) return;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbMaskA);
      gl.bindTexture(gl.TEXTURE_2D, d.texDil);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, this.segW, this.segH);
    } catch (e) {
      _diag.error = String(e && e.message || e);
    }
  };

  Processor.prototype.diagMarkFresh = function () {
    if (this._dg) this._dg.fresh = true;
  };

  // Is this frame the one right after an inference, and is the panel taking
  // new pictures? Returns the layout to draw, or null. A frame that is not
  // fresh draws nothing: the panel keeps the last inference's picture.
  Processor.prototype.diagBegin = function (w, h) {
    var d = this._dg;
    if (!d || !d.fresh) return null;
    d.fresh = false;
    if (_diag.frozen || _diag.collapsed || !_diag.ctx || _diag.view === 'compare') return null;
    var lay = diagLayout(_diag.view, w, h);
    // The same frame, checked rather than assumed: the video clock when the
    // inference read it against now, when the picture is about to be uploaded
    // into the same panes.
    d.skewMs = Math.abs(this.video.currentTime - d.vt) * 1000;
    lay.skewMs = d.skewMs;
    return lay;
  };

  Processor.prototype.drawQuadRect = function (x, y, w, h) {
    var gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(x, y, w, h);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  };

  // Draw the panes of one kind: those that only read textures (composite
  // false), or those that are the composite itself and so need its state
  // (composite true, after which the picture is copied out).
  Processor.prototype.diagPanes = function (lay, composite) {
    var gl = this.gl, d = this._dg, self = this;
    if (!d || !d.prog) return;
    var h = this.canvas.height;
    var dbg = this.pComp && uloc(gl, this.pComp, 'uDbg');
    try {
      lay.ids.forEach(function (id, i) {
        var pane = DIAG_PANE[id], src = pane.src;
        var isComp = src === 'matte' || src === 'final';
        if (isComp !== composite) return;
        var x = (i % lay.cols) * lay.pw;
        var y = h - (Math.floor(i / lay.cols) + 1) * lay.ph;
        if (isComp) {
          gl.uniform1f(dbg, src === 'matte' ? 1 : 0);
          self.drawQuadRect(x, y, lay.pw, lay.ph);
          return;
        }
        var tex, kind = 1;
        if (src === 'cam') { tex = self.texCam; kind = 0; }
        else if (src === 'in') { tex = d.texIn; kind = 0; }
        else if (src === 'raw') tex = self.texMaskRaw;
        else if (src === 'blend') tex = self.texMaskS;
        else if (src === 'dil') tex = d.texDil;
        else if (src === 'fea') tex = self.texMaskA;
        else { tex = d.texHeat; kind = 2; }
        gl.useProgram(d.prog);
        self.bindTex(d.prog, 'uTex', 0, tex);
        gl.uniform1f(uloc(gl, d.prog, 'uKind'), kind);
        gl.uniform1f(uloc(gl, d.prog, 'uTint'), _diag.tint ? 1 : 0);
        gl.uniform2f(uloc(gl, d.prog, 'uBand'), self.edge.lo, self.edge.hi);
        self.drawQuadRect(x, y, lay.pw, lay.ph);
      });
      if (composite) this.diagPublish(lay);
    } catch (e) {
      _diag.error = String(e && e.message || e);
    } finally {
      // Whatever happened above, the real frame must never print the matte.
      if (composite && dbg) gl.uniform1f(dbg, 0);
    }
  };

  // Copy the finished panes out of the GL canvas, in the task that drew them,
  // label them, and repaint the numbers.
  Processor.prototype.diagPublish = function (lay) {
    var ctx = _diag.ctx, cv = _diag.canvas, d = this._dg;
    if (!ctx || !cv || !d) return;
    var rw = lay.cols * lay.pw, rh = lay.rows * lay.ph;
    var ow = Math.min(rw, DIAG_OVERLAY_MAX), oh = Math.max(1, Math.round(rh * ow / rw));
    if (cv.width !== ow || cv.height !== oh) { cv.width = ow; cv.height = oh; }
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.canvas, 0, 0, rw, rh, 0, 0, ow, oh);
    ctx.font = '12px ui-monospace, Menlo, monospace';
    ctx.textBaseline = 'top';
    lay.ids.forEach(function (id, i) {
      var x = (i % lay.cols) * (ow / lay.cols), y = Math.floor(i / lay.cols) * (oh / lay.rows);
      var text = DIAG_PANE[id].label;
      ctx.fillStyle = 'rgba(0,0,0,.65)';
      ctx.fillRect(x, y, ctx.measureText(text).width + 8, 16);
      ctx.fillStyle = '#fff';
      ctx.fillText(text, x + 4, y + 2);
    });
    var now = performance.now();
    if (_diag.info && d.st && now - _diag.lastInfo >= DIAG_INFO_MS) {
      _diag.lastInfo = now;
      _diag.info.textContent = diagInfoText(d);
      diagRenderStats(d);
      diagRefreshBadges(d);
    }
    _diag.lay = lay.ids.length > 1 ? { ids: lay.ids, cols: lay.cols, rows: lay.rows } : null;
  };

  // --- Live engine comparison --------------------------------------------------
  //
  // Every engine at once, on the same camera, to compare them where it
  // matters: in the room, on the device, in the light you actually have, and
  // on your own picture with your own background (Split view, below).
  //
  // How it keeps the comparison honest:
  //   * ONE camera, ONE downscaled frame. runSegment() hands the frame it
  //     already made (segCanvas) to the engine that drives the picture, and
  //     then to every other engine in the same task. Nothing is sampled
  //     twice, so a difference between two tiles is a difference between the
  //     models, not between the frames they were shown.
  //   * The engine that DRIVES the picture is untouched: it is still the
  //     Processor's segmenter, and what is published is what it produced. The
  //     others are guests — they never reach the published frame — and any of
  //     them can fail or be unticked without the call noticing.
  //   * A failing engine is REPORTED, never replaced by another model: a tile
  //     that quietly shows another model is exactly the wrong thing to compare.
  //   * The numbers are with everything running together (the models share one
  //     GPU and one JS thread). Unticking an engine stops feeding it, which is
  //     how you measure one alone.
  //   * It costs nothing off: no engine is created, no frame is copied, and
  //     leaving the Engines tab closes every guest.

  // The matting lab (lab-engine.js) is not here: it is one engine standing for
  // many models, chosen in its own setting, and it is local measurement only.
  var CMP_ENGINES = ['mediapipe', 'longpipe', 'rvm', 'p3m', 'bgm', 'vision'];
  var CMP_NAMES = { mediapipe: 'MediaPipe', longpipe: 'Longpipe', rvm: 'RVM', p3m: 'P3M-Net', bgm: 'BGMv2', vision: 'Vision' };
  var CMP_GW = 96, CMP_GH = 54;   // the grid two masks are compared on
  var CMP_TABLE_MS = 250;         // the engine table repaints at most this often
  var CMP_POLL_MS = 1000;         // the engines' own stats, asked this often
  // What each tile of the split view shows: the composite, or its matte.
  var CMP_VIEWS = ['result', 'matte'];

  var _cmp = {
    on: false, view: 'result', focus: null,
    entries: {}, order: [], raf: 0, lastTable: 0, lastPoll: 0
  };

  // The engines this build can offer (a script that is not on the page is not
  // an engine). Whether one can START is learned by trying it.
  function cmpAvailable() {
    return CMP_ENGINES.filter(function (n) {
      if (n === 'longpipe') return typeof LongpipeEngine !== 'undefined';
      if (n === 'rvm') return typeof RvmEngine !== 'undefined';
      if (n === 'p3m') return typeof P3mEngine !== 'undefined';
      if (n === 'vision') return typeof VisionEngine !== 'undefined' && VisionEngine.available();
      // BackgroundMattingV2 has nothing to compare with until the empty room
      // is photographed: offered only while that picture is usable (a swap
      // to it re-syncs the comparison, adoptSegmenter()).
      if (n === 'bgm') return typeof BgmEngine !== 'undefined' && !!_active && _active.bgmPlateReady();
      return true;
    });
  }

  // createSegmenter(), without its kindness: an engine that cannot start is
  // REPORTED here, not swapped for MediaPipe.
  function cmpCreate(name, raw, video) {
    var own = { longpipe: window.__voxalLongpipeStub, rvm: window.__voxalRvmStub, p3m: window.__voxalP3mStub,
                bgm: window.__voxalBgmStub, vision: window.__voxalVisionStub }[name];
    // Tests: a function that hands each engine its own stand-in.
    if (typeof window.__voxalCompareStub === 'function') {
      var made = window.__voxalCompareStub(name);
      if (made) return Promise.resolve(made);
    }
    if (name === 'mediapipe') return createMediaPipeSegmenter();
    if (window.__voxalSegStub && !own) return stubSegmenter();   // tests: a stand-in for every model
    if (name === 'p3m' && typeof P3mEngine !== 'undefined') return P3mEngine.create(raw, video);
    if (name === 'bgm' && typeof BgmEngine !== 'undefined') return BgmEngine.create(raw, video);
    if (name === 'vision' && typeof VisionEngine !== 'undefined') return VisionEngine.create(raw, video);
    if (name === 'rvm' && typeof RvmEngine !== 'undefined') return RvmEngine.create(raw, video);
    if (name === 'longpipe' && typeof LongpipeEngine !== 'undefined') return LongpipeEngine.create(raw, video);
    return Promise.reject(new Error(CMP_NAMES[name] + ' is not part of this build'));
  }

  function cmpNewEntry(name, primary) {
    return {
      name: name, primary: !!primary, state: primary ? 'running' : 'loading', error: '',
      since: performance.now(), readyMs: null, seg: null, paused: false,
      mask: null, fg: null, w: 0, h: 0, n: 0, stamps: [], hz: 0, lastAt: 0, lastTs: 0, errs: 0,
      times: [], ms: null, msP95: null, note: '',
      person: null, soft: null, grid: new Uint8Array(CMP_GW * CMP_GH), iou: null, measured: -1
    };
  }

  function cmpPercentile(list, q) {
    if (!list.length) return null;
    var s = list.slice().sort(function (a, b) { return a - b; });
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  }

  // Make the entries match the engine that is driving the picture now: it is
  // the primary, every other engine a guest. Called when the compare starts and
  // whenever the Processor adopts a segmenter.
  function cmpResync() {
    var p = _active;
    if (!_cmp.on || !p || p.stopped || !p.segmenter) return;
    var prim = p.engine || 'mediapipe';
    var want = cmpAvailable();
    if (want.indexOf(prim) < 0) want.unshift(prim);
    Object.keys(_cmp.entries).forEach(function (name) {
      var e = _cmp.entries[name];
      // The old primary is now a guest and the new primary no longer one.
      if (want.indexOf(name) < 0 || e.primary !== (name === prim)) cmpDrop(name);
    });
    want.forEach(function (name) {
      if (_cmp.entries[name]) return;
      if (name === prim) { _cmp.entries[name] = cmpNewEntry(name, true); return; }
      cmpAddGuest(p, name);
    });
    _cmp.order = want.slice().sort(function (a, b) {
      if (a === prim) return -1;
      if (b === prim) return 1;
      return CMP_ENGINES.indexOf(a) - CMP_ENGINES.indexOf(b);
    });
    if (_cmp.focus && !_cmp.entries[_cmp.focus]) _cmp.focus = null;
  }

  function cmpAddGuest(p, name) {
    var e = _cmp.entries[name] = cmpNewEntry(name, false);
    cmpCreate(name, p.raw, p.video).then(function (seg) {
      if (!_cmp.on || _cmp.entries[name] !== e || p.stopped) {
        try { seg.close(); } catch (x) { /* ignore */ }
        return;
      }
      e.seg = seg;
      e.state = 'running';
      e.readyMs = performance.now() - e.since;
      // An engine that dies mid-comparison is marked, not replaced.
      seg.onFail = function (err) { cmpFail(e, err); };
    }, function (err) { cmpFail(e, err); });
  }

  function cmpFail(e, err) {
    if (e.state === 'failed') return;
    e.state = 'failed';
    e.error = String((err && err.message) || err || 'failed');
    if (e.seg) {
      try { e.seg.onFail = null; e.seg.close(); } catch (x) { /* ignore */ }
      e.seg = null;
    }
    if (_cmp.focus === e.name) _cmp.focus = null;
  }

  function cmpDrop(name) {
    var e = _cmp.entries[name];
    delete _cmp.entries[name];
    if (e && e.seg && !e.primary) { try { e.seg.onFail = null; e.seg.close(); } catch (x) { /* ignore */ } }
  }

  function cmpStart() {
    if (_cmp.on) return true;
    if (!_active || _active.stopped) return false;
    _cmp.on = true;
    _cmp.lastPoll = 0;
    cmpResync();
    if (!_cmp.raf && typeof requestAnimationFrame === 'function') _cmp.raf = requestAnimationFrame(cmpLoop);
    splitOpen();
    if (!_diag.on) diagOpen('compare');
    else if (_diag.view !== 'compare') diagSetView('compare');
    return true;
  }

  function cmpStop() {
    if (!_cmp.on && !Object.keys(_cmp.entries).length && !_split.on) return;
    _cmp.on = false;
    Object.keys(_cmp.entries).forEach(cmpDrop);
    _cmp.entries = {};
    _cmp.order = [];
    _cmp.focus = null;
    if (_cmp.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(_cmp.raf);
    _cmp.raf = 0;
    splitClose();
  }

  function cmpPause(name, paused) {
    var e = _cmp.entries[name];
    if (!e || e.primary) return false;
    e.paused = !!paused;
    if (e.paused && _cmp.focus === name) _cmp.focus = null;
    return true;
  }

  function cmpSetView(v) {
    if (CMP_VIEWS.indexOf(v) < 0) return false;
    _cmp.view = v;
    if (_diag.cmpShow) Object.keys(_diag.cmpShow).forEach(function (k) { dPress(_diag.cmpShow[k], k === v); });
    return true;
  }

  // One engine alone on your video (null: all of them again).
  function cmpFocus(name) {
    var e = name && _cmp.entries[name];
    _cmp.focus = e && e.state !== 'failed' && !e.paused ? name : null;
    if (_diag.on && _diag.view === 'compare') cmpRenderTable();
    return _cmp.focus;
  }

  // A mask came back from an engine: keep a copy (the engine's own buffer may be
  // reused or lost with its callback) and count it.
  function cmpTake(e, data, w, h, syncMs) {
    var n = w * h;
    if (!data || data.length < n) return;
    if (!e.mask || e.mask.length !== n) e.mask = new Uint8Array(n);
    e.mask.set(data.subarray ? data.subarray(0, n) : data);
    e.w = w; e.h = h;
    var now = performance.now();
    e.n++;
    e.lastAt = now;
    e.stamps.push(now);
    if (e.stamps.length > 24) e.stamps.shift();
    if (e.stamps.length > 1) {
      var span = (e.stamps[e.stamps.length - 1] - e.stamps[0]) / 1000;
      e.hz = span > 0 ? (e.stamps.length - 1) / span : 0;
    }
    // A synchronous engine (MediaPipe) is timed here; the others report their
    // own inference time through stats().
    if (syncMs !== null && syncMs !== undefined) {
      e.times.push(syncMs);
      if (e.times.length > 30) e.times.shift();
      e.ms = cmpPercentile(e.times, 0.5);
      e.msP95 = cmpPercentile(e.times, 0.95);
    }
  }

  // The engine that drives the picture, from runSegment()'s own callback.
  Processor.prototype.cmpPrimary = function (data, w, h, syncMs) {
    var e = _cmp.entries[this.engine || 'mediapipe'];
    if (e && e.primary) cmpTake(e, data, w, h, this.engine === 'mediapipe' ? syncMs : null);
  };

  // The others, in the same task as the primary's call and on the same frame.
  Processor.prototype.cmpFeed = function (now) {
    var self = this;
    _cmp.order.forEach(function (name) {
      var e = _cmp.entries[name];
      if (!e || e.primary || e.state !== 'running' || e.paused || !e.seg) return;
      var ts = Math.max(Math.round(now), e.lastTs + 1);
      e.lastTs = ts;
      var t0 = performance.now();
      try {
        // A BackgroundMattingV2 guest compares with the same picture of the
        // room; without one it shows nothing (it has nothing to compare with).
        if (name === 'bgm' && e.seg.setPlate) {
          e.seg.setPlate(_plate && self.refOn && self.refLoaded && !self.refStale
            ? { w: _plate.w, h: _plate.h, rgba: _plate.rgba, gain: self.refGain } : null);
        }
        e.seg.segmentForVideo(self.segCanvas, ts, function (result) {
          var masks = result && result.confidenceMasks;
          var mask = masks && (masks.length > 1 ? masks[1] : masks[0]);
          if (!mask) return;
          cmpTake(e, mask.getAsUint8Array(), mask.width, mask.height,
            name === 'mediapipe' ? performance.now() - t0 : null);
          // RVM's own foreground colour, which its tile composites with.
          var fg = result.rvm && result.rvm.fg;
          if (fg) {
            if (!e.fg || e.fg.data.length !== fg.length) e.fg = { data: new Uint8Array(fg.length), width: 0, height: 0, n: 0 };
            e.fg.data.set(fg);
            e.fg.width = result.rvm.width; e.fg.height = result.rvm.height; e.fg.n = e.n;
          }
        });
      } catch (err) {
        e.errs++;
        if (e.errs > 30) cmpFail(e, err);
      }
    });
  };

  // What the engines say about themselves: inference time for the ones that
  // run off the main thread, plus a one-line description of the model.
  function cmpPoll() {
    var p = _active;
    Object.keys(_cmp.entries).forEach(function (name) {
      var e = _cmp.entries[name];
      var seg = e.primary ? (p && p.segmenter) : e.seg;
      if (!seg || !seg.stats || e.state !== 'running') return;
      var asked;
      try { asked = seg.stats(); } catch (x) { return; }
      Promise.resolve(asked).then(function (s) {
        if (!s) return;
        var own = s.inferMsP50 !== undefined ? s.inferMsP50
          : (s.pipeline && s.pipeline.modelMs ? s.pipeline.modelMs : null);
        if (own !== null && own !== undefined) {
          e.ms = own;
          e.msP95 = s.inferMsP95 !== undefined ? s.inferMsP95 : null;
        }
        var bits = [];
        if (s.model) bits.push(s.model);
        if (s.ep) bits.push(s.ep);
        if (s.input) bits.push(s.input);
        if (s.modelMB) bits.push(s.modelMB + ' MB');
        if (s.engine === 'longpipe') bits.push('key ' + s.key);
        if (s.initMs !== undefined && s.initMs !== null) bits.push('init ' + Math.round(s.initMs) + ' ms');
        e.note = bits.join(' · ');
        if (s.errors && s.errors.length) e.error = s.errors[s.errors.length - 1];
      }, function () { /* keep the last */ });
    });
  }

  function cmpLoop() {
    _cmp.raf = 0;
    if (!_cmp.on) return;
    _cmp.raf = requestAnimationFrame(cmpLoop);
    var now = performance.now();
    if (now - _cmp.lastPoll >= CMP_POLL_MS) { _cmp.lastPoll = now; cmpPoll(); }
    if (!_diag.on || _diag.collapsed || _diag.view !== 'compare') return;
    if (now - _cmp.lastTable < CMP_TABLE_MS) return;
    _cmp.lastTable = now;
    cmpRenderTable();
    var d = _active && _active._dg;
    diagRefreshBadges(d);
    if (_diag.info && d && d.st && now - _diag.lastInfo >= DIAG_INFO_MS) {
      _diag.lastInfo = now;
      _diag.info.textContent = diagInfoText(d);
    }
  }

  // Person share, soft-edge share and the coarse grid two masks are compared on.
  function cmpMeasure(e) {
    if (!e.mask || e.measured === e.n) return;
    e.measured = e.n;
    var m = e.mask, w = e.w, h = e.h, n = w * h, i, v, person = 0, soft = 0;
    for (i = 0; i < n; i++) {
      v = m[i];
      if (v >= 128) person++;
      if (v > 24 && v < 232) soft++;
    }
    e.person = person / n;
    e.soft = soft / n;
    var g = e.grid, x, y, sy;
    for (y = 0; y < CMP_GH; y++) {
      sy = Math.min(h - 1, ((y + 0.5) * h / CMP_GH) | 0) * w;
      for (x = 0; x < CMP_GW; x++) g[y * CMP_GW + x] = m[sy + Math.min(w - 1, ((x + 0.5) * w / CMP_GW) | 0)] >= 128 ? 1 : 0;
    }
  }

  function cmpIou(a, b) {
    var inter = 0, uni = 0, i, x, y;
    for (i = 0; i < a.length; i++) {
      x = a[i]; y = b[i];
      if (x && y) inter++;
      if (x || y) uni++;
    }
    return uni ? inter / uni : null;
  }

  // The engine every other is measured against: the one driving the call.
  function cmpReference() {
    var found = null;
    Object.keys(_cmp.entries).forEach(function (n) { if (_cmp.entries[n].primary) found = _cmp.entries[n]; });
    if (found) cmpMeasure(found);
    return found && found.mask ? found : null;
  }

  function cmpState() {
    var ref = cmpReference();
    var now = performance.now();
    return {
      on: _cmp.on, view: _cmp.view, focus: _cmp.focus,
      reference: ref ? ref.name : null,
      split: {
        on: _split.on, mirror: _split.mirror, frames: _split.frames,
        width: _split.canvas ? _split.canvas.width : 0, height: _split.canvas ? _split.canvas.height : 0,
        tiles: _split.tiles.map(function (t) { return { name: t.name, x: t.x, y: t.y, w: t.w, h: t.h, ready: t.ready }; })
      },
      entries: _cmp.order.map(function (name) {
        var e = _cmp.entries[name];
        if (!e) return null;
        cmpMeasure(e);
        return {
          name: name, primary: e.primary, state: e.paused && e.state === 'running' ? 'paused' : e.state,
          error: e.error, masks: e.n, hz: e.hz || null, ms: e.ms, msP95: e.msP95,
          person: e.person, soft: e.soft, size: e.w ? e.w + 'x' + e.h : null,
          iou: ref && e.mask && ref.mask && e !== ref ? cmpIou(e.grid, ref.grid) : (e === ref ? 1 : null),
          loadedMs: e.readyMs, ageMs: e.lastAt ? Math.round(now - e.lastAt) : null, note: e.note
        };
      }).filter(Boolean)
    };
  }

  function cmpLevel(v, good, fair, higherIsBetter) {
    if (v === null || v === undefined) return 'muted';
    if (higherIsBetter) return v >= good ? 'ok' : (v >= fair ? 'warn' : 'bad');
    return v <= good ? 'ok' : (v <= fair ? 'warn' : 'bad');
  }

  // One row per engine, made once and updated in place: a tick box that
  // feeds it or not, its state, its numbers, and Use (move the call to it).
  function cmpRow(name) {
    var r = _diag.cmpRows[name];
    if (r) return r;
    var tr = dEl('tr');
    tr.setAttribute('data-engine', name);
    var c0 = dEl('td'), cell = dEl('div', 'sd-eng');
    var cb = dEl('input');
    cb.type = 'checkbox'; cb.checked = true;
    cb.setAttribute('aria-label', 'Run ' + CMP_NAMES[name]);
    cb.addEventListener('change', function () { cmpPause(name, !cb.checked); cmpRenderTable(); });
    var dot = dEl('span', 'sd-dot');
    var nm = dButton(CMP_NAMES[name], function () { cmpFocus(_cmp.focus === name ? null : name); },
      'Show only ' + CMP_NAMES[name], 'sd-name');
    cell.appendChild(cb); cell.appendChild(dot); cell.appendChild(nm);
    c0.appendChild(cell);
    var ms = dEl('td', 'r sd-num'), hz = dEl('td', 'r sd-num'), iou = dEl('td', 'r sd-num'), act = dEl('td', 'r');
    var use = dButton('Use', function () { diagUseEngine(name); }, 'Use ' + CMP_NAMES[name] + ' for the call', 'sd-use');
    act.appendChild(use);
    tr.appendChild(c0); tr.appendChild(ms); tr.appendChild(hz); tr.appendChild(iou); tr.appendChild(act);
    var sub = dEl('tr', 'sd-sub'), subTd = dEl('td');
    subTd.colSpan = 5;
    sub.appendChild(subTd);
    r = _diag.cmpRows[name] = { tr: tr, sub: sub, subTd: subTd, cb: cb, dot: dot, nm: nm, ms: ms, hz: hz, iou: iou, use: use };
    return r;
  }

  function cmpRenderTable() {
    var body = _diag.cmpBody;
    if (!body) return;
    var st = cmpState(), p = _active;
    var prim = st.entries.filter(function (e) { return e.primary; })[0];
    // The line above the table: what you are looking at.
    if (_diag.cmpNote) {
      _diag.cmpNote.textContent = !p || p.stopped
        ? 'Start the camera with a background effect to compare engines.'
        : 'Your own video is split by engine, with your background — only you see it. The call still gets ' +
          (prim ? '★ ' + CMP_NAMES[prim.name] : 'the engine driving it') + '.' +
          (st.focus ? ' Showing only ' + CMP_NAMES[st.focus] + ': tap its name again for all.' : '');
    }
    var seen = {};
    st.entries.forEach(function (e) {
      seen[e.name] = true;
      var r = cmpRow(e.name);
      var running = e.state === 'running';
      body.appendChild(r.tr);
      r.nm.textContent = CMP_NAMES[e.name] + (e.primary ? ' ★' : '');
      dPress(r.nm, st.focus === e.name);
      r.cb.checked = e.state !== 'paused';
      r.cb.disabled = e.primary || e.state === 'failed';
      r.cb.title = e.primary ? 'This engine drives the call' : '';
      r.dot.style.background = DIAG_COLOR[e.state === 'failed' ? 'bad' : running ? 'ok' : e.state === 'paused' ? 'warn' : 'accent'];
      r.dot.title = e.state;
      // An engine that is not running says so where its time would be.
      r.ms.textContent = !running ? (e.state === 'loading' ? 'loading…' : e.state)
        : e.ms === null || e.ms === undefined ? '–' : e.ms.toFixed(1) + ' ms';
      r.ms.title = running && e.msP95 !== null && e.msP95 !== undefined ? 'p95 ' + e.msP95.toFixed(1) + ' ms' : '';
      r.ms.style.color = e.state === 'failed' ? DIAG_COLOR.bad
        : e.state === 'paused' ? DIAG_COLOR.warn
        : DIAG_COLOR[cmpLevel(running ? e.ms : null, 25, 60, false)];
      r.hz.textContent = running && e.hz ? e.hz.toFixed(1) + ' Hz' : '–';
      r.hz.style.color = DIAG_COLOR[cmpLevel(running ? e.hz : null, 12, 6, true)];
      r.iou.textContent = e.primary ? '★' : (e.iou === null ? '–' : e.iou.toFixed(2));
      r.iou.style.color = DIAG_COLOR[e.primary ? 'muted' : cmpLevel(running ? e.iou : null, 0.9, 0.8, true)];
      r.use.textContent = e.primary ? 'In call' : 'Use';
      r.use.disabled = e.primary || e.state !== 'running' || _diagSwapping;
      var sub = e.state === 'failed' ? e.error
        : e.state === 'loading' ? 'starting for ' + Math.round((performance.now() - ((_cmp.entries[e.name] || {}).since || 0)) / 1000) + ' s'
        : e.state === 'paused' ? 'not fed, not on your video'
        : e.note;
      r.subTd.textContent = sub || '';
      r.subTd.style.color = e.state === 'failed' ? DIAG_COLOR.bad : '';
      r.tr.classList.toggle('sd-hasub', !!sub);
      if (sub) body.appendChild(r.sub);
      else if (r.sub.parentNode) r.sub.parentNode.removeChild(r.sub);
    });
    Object.keys(_diag.cmpRows).forEach(function (name) {
      if (seen[name]) return;
      var r = _diag.cmpRows[name];
      [r.tr, r.sub].forEach(function (n) { if (n.parentNode) n.parentNode.removeChild(n); });
      delete _diag.cmpRows[name];
    });
  }

  // --- Split view -------------------------------------------------------------------
  //
  // The comparison on the picture you actually look at. While the Engines tab
  // is up, your self-view shows the camera split into one tile per engine,
  // each tile the FULL frame — blur, picture or animated scene, light, shadow
  // and all — drawn with that engine's mask. One engine alone fills it; two
  // stand side by side, each showing the middle of the frame; three or four
  // share a 2x2 grid.
  //
  // How it keeps it honest:
  //   * Each guest's raw mask goes through maskChain(), the very chain the
  //     engine driving the call goes through, with a set of mask textures of
  //     its own (splitSet) and its own edge, cut and blend — what that engine
  //     would get if it drove the call.
  //   * The tiles are drawn by the composite program itself, once its state
  //     for the real frame is set, into the GL canvas; copied to a 2D canvas in
  //     the same task (the keyed frame's trick); and then the real frame is
  //     drawn over the whole canvas. The call is sent exactly what it is sent
  //     without the split — byte for byte.
  //   * The split is a stream of its own, which only the self-view shows
  //     (selfView()): nobody in the call sees it.
  //   * What is learned over time — the empty-room reference, the silhouette
  //     prior's colour model, a scene's light and the subject's shadow — is
  //     the driving engine's. A tile changes the mask, its edge and (RVM) the
  //     foreground colour, which is where engines differ.
  //   * With Longpipe's own blur published (its direct picture), Longpipe's
  //     tile shows that picture, since that is what the call gets.

  var SPLIT_MAX_W = 1280;   // the split canvas's width at most, in px

  var _split = { on: false, canvas: null, ctx: null, stream: null, mirror: false, tiles: [], frames: 0, listeners: [] };

  function splitNotify() {
    _split.listeners.slice().forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
  }

  function splitOpen() {
    if (_split.on) return;
    _split.on = true;
    if (!_split.canvas) {
      _split.canvas = document.createElement('canvas');
      _split.ctx = _split.canvas.getContext('2d');
    }
    var p = _active;
    _split.canvas.width = Math.max(2, Math.min(SPLIT_MAX_W, (p && p.canvas.width) || 640));
    _split.canvas.height = Math.max(2, Math.round(_split.canvas.width * (((p && p.canvas.height) || 360) / ((p && p.canvas.width) || 640))));
    _split.ctx.fillStyle = '#000';
    _split.ctx.fillRect(0, 0, _split.canvas.width, _split.canvas.height);
    _split.tiles = [];
    _split.frames = 0;
    try { _split.stream = _split.canvas.captureStream(); } catch (e) { _split.stream = null; }
    splitNotify();
  }

  function splitClose() {
    if (!_split.on) return;
    _split.on = false;
    if (_split.stream) {
      try { _split.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
    }
    _split.stream = null;
    _split.tiles = [];
    if (_split.canvas) { _split.canvas.width = 0; _split.canvas.height = 0; }
    if (_active) _active.splitRelease();
    splitNotify();
  }

  // What the self-view should show for `stream`: the split while it is up and
  // `stream` is the camera pipeline's output, else `stream` itself. `mirror`
  // says the self-view is drawn mirrored (a front camera), so the split puts
  // its tiles and labels the right way round for it.
  function selfView(stream, mirror) {
    if (typeof mirror === 'boolean') _split.mirror = mirror;
    if (_split.on && _split.stream && _active && stream && stream === _active.stream) return _split.stream;
    return stream;
  }

  // Called whenever selfView() would answer differently.
  function onSelfViewChange(fn) {
    if (typeof fn !== 'function') return function () {};
    _split.listeners.push(fn);
    return function () {
      var i = _split.listeners.indexOf(fn);
      if (i >= 0) _split.listeners.splice(i, 1);
    };
  }

  // A compared engine's own mask textures, at its mask's size, with its own
  // edge, cut and blend: the shape maskChain() reads off the Processor.
  Processor.prototype.splitSet = function (name, w, h) {
    var sets = this._splitSets || (this._splitSets = {});
    var S = sets[name];
    if (S && S.segW === w && S.segH === h) return S;
    if (S) this.splitFree(name);
    var gl = this.gl;
    S = { engine: name, segW: w, segH: h, maskCut: isMatteEngine(name) ? 0 : readMaskCut(),
          edge: edgeProfileFor(name), maskPrimed: false, n: -1, texFg: null, fgN: -1 };
    ['texMaskRaw', 'texMaskS', 'texMaskSB', 'texMaskA', 'texMaskB', 'texCore'].forEach(function (k) {
      S[k] = texture(gl, w, h, gl.R8, gl.RED, gl.UNSIGNED_BYTE);
    });
    S.fbMaskS = framebuffer(gl, S.texMaskS);
    S.fbMaskSB = framebuffer(gl, S.texMaskSB);
    S.fbMaskA = framebuffer(gl, S.texMaskA);
    S.fbMaskB = framebuffer(gl, S.texMaskB);
    S.fbCore = framebuffer(gl, S.texCore);
    sets[name] = S;
    return S;
  };

  Processor.prototype.splitFree = function (name) {
    var gl = this.gl, sets = this._splitSets, S = sets && sets[name];
    if (!S) return;
    delete sets[name];
    if (!gl) return;
    ['texMaskRaw', 'texMaskS', 'texMaskSB', 'texMaskA', 'texMaskB', 'texCore', 'texFg'].forEach(function (k) {
      if (S[k]) try { gl.deleteTexture(S[k]); } catch (e) { /* ignore */ }
    });
    ['fbMaskS', 'fbMaskSB', 'fbMaskA', 'fbMaskB', 'fbCore'].forEach(function (k) {
      if (S[k]) try { gl.deleteFramebuffer(S[k]); } catch (e) { /* ignore */ }
    });
  };

  Processor.prototype.splitRelease = function () {
    var self = this;
    Object.keys(this._splitSets || {}).forEach(function (n) { self.splitFree(n); });
    this._splitSets = null;
    if (this._splitDirect && this.gl) try { this.gl.deleteTexture(this._splitDirect); } catch (e) { /* ignore */ }
    this._splitDirect = null;
  };

  // The engines that get a tile, the driving one first: running or still
  // loading, not unticked. A failed engine is in the table, not on your video.
  function splitNames() {
    if (_cmp.focus && _cmp.entries[_cmp.focus]) return [_cmp.focus];
    return _cmp.order.filter(function (n) {
      var e = _cmp.entries[n];
      return e && !e.paused && (e.primary || e.state === 'running' || e.state === 'loading');
    });
  }

  // Where each tile goes, in canvas pixels (top-left origin) and in GL's
  // (bottom-left), and which part of the frame it shows (uTile).
  function splitLayout(n, w, h, mirror) {
    var cols, rows, tw, th, crop = 0;
    if (n <= 1) { cols = 1; rows = 1; tw = w; th = h; }
    else if (n === 2) { cols = 2; rows = 1; tw = Math.floor(w / 2); th = h; crop = 0.5; }
    else { cols = 2; rows = Math.ceil(n / 2); tw = Math.floor(w / 2); th = Math.floor(h / rows); }
    var tiles = [], y0 = Math.floor((h - rows * th) / 2);
    for (var i = 0; i < n; i++) {
      var r = Math.floor(i / cols), c = i % cols;
      var inRow = Math.min(cols, n - r * cols);
      var x0 = Math.floor((w - inRow * tw) / 2);     // a short last row is centred
      var x = x0 + (mirror ? inRow - 1 - c : c) * tw, top = y0 + r * th;
      tiles.push({ x: x, top: top, y: h - top - th, w: tw, h: th, u0: crop / 2, du: crop });
    }
    return tiles;
  }

  // Bring every guest's finished mask up to its latest inference. Run at the
  // top of draw(), before the composite's state is set.
  Processor.prototype.splitPrepare = function () {
    var self = this, gl = this.gl, keep = {};
    try {
      _cmp.order.forEach(function (name) {
        var e = _cmp.entries[name];
        if (!e || e.primary || e.state !== 'running' || e.paused || !e.mask || !e.w) return;
        keep[name] = true;
        var S = self.splitSet(name, e.w, e.h);
        if (S.n === e.n) return;
        S.n = e.n;
        gl.bindTexture(gl.TEXTURE_2D, S.texMaskRaw);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, e.w, e.h, gl.RED, gl.UNSIGNED_BYTE, e.mask);
        S.edge = edgeProfileFor(name);
        self.maskChain(S, false, false);
        if (e.fg && e.fg.n !== S.fgN && e.fg.width) {
          S.fgN = e.fg.n;
          if (!S.texFg) S.texFg = texture(gl, 0, 0);
          gl.bindTexture(gl.TEXTURE_2D, S.texFg);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, e.fg.width, e.fg.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, e.fg.data);
        }
      });
      Object.keys(this._splitSets || {}).forEach(function (n) { if (!keep[n]) self.splitFree(n); });
    } catch (err) {
      _diag.error = String((err && err.message) || err);
    }
  };

  // The tiles, drawn by the composite program with its state for the real
  // frame already set (see draw()), then copied out; the real frame's own
  // per-engine state is put back before draw() draws it. `fgOn` and `lin`
  // are the real frame's own RVM switches.
  Processor.prototype.splitDraw = function (w, h, direct, fgOn, lin) {
    var gl = this.gl, self = this, prog = this.pComp;
    var names = splitNames();
    var tiles = splitLayout(names.length, w, h, _split.mirror);
    var matte = _cmp.view === 'matte';
    var directTile = null;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(uloc(gl, prog, 'uDbg'), matte ? 1 : 0);
      names.forEach(function (name, i) {
        var t = tiles[i], e = _cmp.entries[name];
        var S = e.primary ? self : (self._splitSets && self._splitSets[name]);
        t.name = name;
        t.ready = !!(S && S.maskPrimed);
        if (!t.ready) return;                         // its state is printed instead
        if (e.primary && direct && !matte) { directTile = t; return; }
        var rvm = name === 'rvm';
        var sLin = S === self ? lin : (typeof window.__voxalLinearComposite === 'boolean' ? window.__voxalLinearComposite : rvm);
        var sFg = S === self ? fgOn : !!(S.texFg && rvm && window.__voxalRvmFg !== false);
        self.bindTex(prog, 'uMask', 3, S.texMaskA);
        self.bindTex(prog, 'uCore', 5, S.texCore);
        self.bindTex(prog, 'uFg', 10, sFg ? (S === self ? self.texFg : S.texFg) : self.texImg);
        gl.uniform1f(uloc(gl, prog, 'uFgOn'), sFg ? 1 : 0);
        gl.uniform2f(uloc(gl, prog, 'uEdge'), S.edge.lo, S.edge.hi);
        gl.uniform1f(uloc(gl, prog, 'uLinear'), sLin ? 1 : 0);
        gl.uniform4f(uloc(gl, prog, 'uTile'), t.u0, 0, t.du, 0);
        self.drawQuadRect(t.x, t.y, t.w, t.h);
      });
      // Longpipe's own picture, last: it needs a texture unit of its own.
      if (directTile) {
        if (!this._splitDirect) this._splitDirect = texture(gl, 0, 0);
        gl.useProgram(this.pDown);
        this.bindTex(this.pDown, 'uTex', 0, this._splitDirect);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, direct);
        gl.uniform2f(uloc(gl, this.pDown, 'uOff'), 0.25 / w, 0.25 / h);
        gl.uniform1f(uloc(gl, this.pDown, 'uFlip'), 1);
        gl.uniform4f(uloc(gl, this.pDown, 'uTile'), directTile.u0, 0, directTile.du, 0);
        this.drawQuadRect(directTile.x, directTile.y, directTile.w, directTile.h);
        gl.uniform4f(uloc(gl, this.pDown, 'uTile'), 0, 0, 0, 0);
        gl.uniform1f(uloc(gl, this.pDown, 'uFlip'), 0);
      }
      this.splitPublish(tiles, w, h, !!direct);
    } catch (err) {
      _diag.error = String((err && err.message) || err);
    } finally {
      // The real frame: the driving engine's own state, the whole picture.
      gl.useProgram(prog);
      gl.uniform4f(uloc(gl, prog, 'uTile'), 0, 0, 0, 0);
      gl.uniform1f(uloc(gl, prog, 'uDbg'), 0);
      this.bindTex(prog, 'uSharp', 0, this.texCam);
      this.bindTex(prog, 'uMask', 3, this.texMaskA);
      this.bindTex(prog, 'uCore', 5, this.texCore);
      this.bindTex(prog, 'uFg', 10, fgOn ? this.texFg : this.texImg);
      gl.uniform1f(uloc(gl, prog, 'uFgOn'), fgOn ? 1 : 0);
      gl.uniform2f(uloc(gl, prog, 'uEdge'), this.edge.lo, this.edge.hi);
      gl.uniform1f(uloc(gl, prog, 'uLinear'), lin ? 1 : 0);
    }
  };

  // Copy the tiles out of the GL canvas, in the task that drew them, and
  // label each: who, how fast, and the state of one that is not ready.
  Processor.prototype.splitPublish = function (tiles, w, h, direct) {
    var cv = _split.canvas, ctx = _split.ctx;
    if (!cv || !ctx) return;
    var ow = Math.max(2, Math.min(SPLIT_MAX_W, w)), s = ow / w, oh = Math.max(2, Math.round(h * s));
    if (cv.width !== ow || cv.height !== oh) { cv.width = ow; cv.height = oh; }
    ctx.drawImage(this.canvas, 0, 0, w, h, 0, 0, ow, oh);
    var mirror = _split.mirror;
    _split.tiles = tiles.map(function (t) {
      var x = t.x * s, y = t.top * s, tw = t.w * s, th = t.h * s;
      var e = _cmp.entries[t.name];
      if (!e) return { name: t.name, x: x, y: y, w: tw, h: th, ready: false };
      var fs = Math.max(12, Math.min(30, Math.round(Math.min(tw, th * 1.6) / 22)));
      ctx.save();
      // Seen mirrored, the label must still read left to right from the
      // tile's top-left corner on screen: draw it flipped, from the right.
      if (mirror) { ctx.translate(x + tw, y); ctx.scale(-1, 1); } else ctx.translate(x, y);
      if (tiles.length > 1) {
        ctx.strokeStyle = 'rgba(0,0,0,.85)';
        ctx.lineWidth = Math.max(2, fs / 6);
        ctx.strokeRect(0, 0, tw, th);
      }
      var bits = [CMP_NAMES[t.name] + (e.primary ? ' ★' : '')];
      if (e.state === 'running' && t.ready) {
        if (e.ms !== null && e.ms !== undefined) bits.push(e.ms.toFixed(0) + ' ms');
        if (e.hz) bits.push(e.hz.toFixed(0) + ' Hz');
        if (e.primary && direct && _cmp.view !== 'matte') bits.push('its own blur');
      }
      var text = bits.join(' · ');
      ctx.font = '600 ' + fs + 'px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
      ctx.textBaseline = 'middle';
      var pad = Math.round(fs * 0.5), bw = Math.min(tw - 2 * pad, ctx.measureText(text).width + 2 * pad), bh = Math.round(fs * 1.7);
      ctx.fillStyle = e.primary ? 'rgba(27,53,86,.88)' : 'rgba(0,0,0,.66)';
      ctx.fillRect(pad, pad, bw, bh);
      ctx.fillStyle = '#fff';
      ctx.fillText(text, pad * 2, pad + bh / 2, Math.max(10, bw - 2 * pad));
      if (!t.ready) {
        var msg = e.state === 'loading'
          ? 'loading… ' + Math.round((performance.now() - e.since) / 1000) + ' s'
          : 'waiting for its first mask';
        ctx.fillStyle = '#9aa3b0';
        ctx.textAlign = 'center';
        ctx.fillText(msg, tw / 2, th / 2, tw - 2 * pad);
      }
      ctx.restore();
      return { name: t.name, x: x, y: y, w: tw, h: th, ready: !!t.ready };
    });
    _split.frames++;
  };

  // The header's two badges: the engine that drives the picture and its rate.
  function diagRefreshBadges(d) {
    if (_diag.engBadge && _active) {
      _diag.engBadge.textContent = (CMP_NAMES[engine()] || engine()) + ' ★';
      var c = _engineFallback ? DIAG_COLOR.warn : DIAG_COLOR.accent;
      _diag.engBadge.style.color = c;
      _diag.engBadge.title = _engineFallback ? 'fell back to MediaPipe: ' + _engineFallback : 'the engine driving the call';
    }
    if (_diag.hzBadge) {
      var hz = d && d.hz;
      _diag.hzBadge.textContent = (hz ? hz.toFixed(1) : '–') + ' Hz';
      _diag.hzBadge.style.color = DIAG_COLOR[cmpLevel(hz || null, 12, 6, true)];
      _diag.hzBadge.title = 'masks per second from the engine driving the call';
    }
  }

  // The few numbers worth a glance, coloured: green is fine, amber is worth a
  // look, red is the problem. The full report has the rest.
  function diagRenderStats(p) {
    var box = _diag.statsBox;
    if (!box || !p.st) return;
    var st = p.st, a = _active;
    var rows = [
      ['Person', diagPct(st.person), 'muted', 'share of the frame the model calls person (>= 50%)'],
      ['Uncertain', diagPct(st.mid), cmpLevel(st.mid, 0.03, 0.08, false), 'mid-confidence pixels: where the edge is decided'],
      ['Flicker', p.compared ? diagPct(st.flips) : '–', p.compared ? cmpLevel(st.flips, 0.01, 0.03, false) : 'muted',
        'pixels crossing 50% between inferences; sitting still it should be near 0'],
      ['Mean change', p.compared ? diagPct(st.mean) : '–', 'muted', 'mean |delta| against the previous inference'],
      ['Inference rate', p.hz ? p.hz.toFixed(1) + ' Hz' : '–', cmpLevel(p.hz || null, 12, 6, true), 'how often a new mask arrives'],
      ['Frame skew', p.skewMs === null ? '–' : p.skewMs.toFixed(1) + ' ms', cmpLevel(p.skewMs, 40, 100, false),
        'video clock between the inference and the picture drawn from it'],
      ['Mask', p.w + 'x' + p.h + ' · ' + (a._maskCount || 0) + ' mask(s)', 'muted', ''],
      ['Silhouette prior', a.silMode + (a.silhouette ? ' · running' + (a.silOn ? '' : ' (learning)') : ' · off'),
        a.silhouette ? 'ok' : 'muted', 'the colour model that corrects the matte']
    ];
    var html = ['<table><tbody>'];
    rows.forEach(function (r) {
      html.push('<tr title="' + r[3].replace(/"/g, '&quot;') + '"><td style="color:' + DIAG_COLOR.muted + '">' + r[0] +
        '</td><td class="r sd-num" style="color:' + (DIAG_COLOR[r[2]] || '#e8eaed') + '">' + r[1] + '</td></tr>');
    });
    html.push('</tbody></table>');
    var eng = diagEngineText();
    if (eng) {
      html.push('<div class="sd-hint" style="margin-top:6px;white-space:pre-wrap;word-break:break-word;font-size:11px">' +
        eng.replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }) + '</div>');
    }
    box.innerHTML = html.join('');
  }

  // --- public surface -------------------------------------------------------

  // Wrap a raw camera stream. Resolves with the processed stream, which carries
  // `_effectsOriginal` so teardown can find the real camera behind it — exactly
  // the contract applyRNNoise()/stopMicStreamFully() use for the microphone.
  function wrap(rawStream, mode) {
    mode = normalizeMode(mode || readMode());
    if (mode === 'off') return Promise.resolve(rawStream);
    if (!isSupported()) return Promise.reject(new Error('video effects unsupported here'));
    if (_active) { _active.destroy(); _active = null; }

    var p = new Processor(rawStream, mode);
    _active = p;
    diagAutoOpen();
    return p.start().then(function (stream) {
      if (!stream) throw new Error('video effects were torn down while starting');
      return stream;
    }, function (err) {
      p.destroy();
      throw err;
    });
  }

  function setMode(mode) {
    mode = normalizeMode(mode);
    if (!_active) return Promise.resolve(mode);
    return _active.applyBackground(mode).then(function () { return mode; });
  }

  function setSource(rawStream) {
    return _active ? _active.setSource(rawStream) : Promise.resolve();
  }

  function setPaused(paused) {
    if (_active) _active.setPaused(paused);
  }

  // stop(stream) tears down the pipeline behind a processed stream;
  // stop() with no argument tears down whatever is running.
  function stop(stream) {
    var p = stream ? stream._effectsProcessor : _active;
    if (p) p.destroy();
  }

  // --- segmentation engine (experimental) ----------------------------------
  //
  // Longpipe is the engine unless the user chose MediaPipe. Both calls are
  // safe at any moment: with no camera running they only store the choice;
  // with one they swap the engine under it, keeping the canvas track.
  function setEngine(name) {
    name = name === 'longpipe' || name === 'rvm' || name === 'p3m' || name === 'bgm' || name === 'lab' || name === 'vision' ? name : 'mediapipe';
    var experimental = name === 'rvm' || name === 'p3m' || name === 'bgm' || name === 'lab' || name === 'vision';
    if (typeof LongpipeEngine !== 'undefined') LongpipeEngine.setSelected(experimental ? 'longpipe' : name);
    if (typeof LabEngine !== 'undefined') LabEngine.setSelected(name === 'lab');
    if (typeof RvmEngine !== 'undefined') RvmEngine.setSelected(name === 'rvm');
    if (typeof P3mEngine !== 'undefined') P3mEngine.setSelected(name === 'p3m');
    if (typeof BgmEngine !== 'undefined') BgmEngine.setSelected(name === 'bgm');
    if (typeof VisionEngine !== 'undefined') VisionEngine.setSelected(name === 'vision');
    _engineFallback = null;
    if (!_active) return Promise.resolve(name);
    _active.bgmGaveUp = false;   // chosen again: worth another try
    return _active.swapSegmenter(name).then(function () { return name; }, function (e) {
      _engineFallback = (e && e.message) || String(e);
      return _active ? _active.engine : 'mediapipe';
    });
  }

  function engine() { return _active && _active.engine ? _active.engine : selectedEngine(); }

  // What the running engine can say about itself (timings, key colour, errors);
  // MediaPipe's callback form gives no model timing, so it reports the cadence
  // the Processor measures itself.
  function engineStats() {
    var seg = _active && _active.segmenter;
    var base = { engine: engine(), fallback: _engineFallback };
    if (seg && seg.stats) return seg.stats().then(function (s) { s.fallback = _engineFallback; return s; });
    return Promise.resolve(base);
  }

  // --- Settings → Advanced → Segmentation debug -----------------------------
  //
  // The switches that used to be URL parameters and localStorage keys, in one
  // card both documents render. Each is stored, then applied to the running
  // camera; another window (the preferences window) only stores, and the
  // `storage` listener below applies it here. A URL parameter (?segengine=,
  // ?maskcut=, ?segdiag=1) still outranks the stored value for that visit.
  var DEBUG_KEYS = ['segmentation-engine', 'longpipe-blur', 'longpipe-preset',
                    'longpipe-dilate', 'mask-cut', SIL_KEY, SIL_STRENGTH_KEY, DIAG_KEY, DIAG_WINDOW_KEY,
                    'p3m-size', 'p3m-model', 'p3m-dilate',
                    'bgm-size', 'bgm-model', 'bgm-scale', 'bgm-dilate', 'vision-size', 'vision-dilate'];

  function readDebug(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function writeDebug(key, value) {
    try {
      if (value === null || value === undefined || value === '') localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch (e) { /* private mode: it still applies for this session */ }
  }

  function applyDebug(key) {
    if (key === DIAG_KEY) {
      if (readDebug(DIAG_KEY) === '1') { if (_active) diagOpen(); } else diagClose();
      return;
    }
    if (key === DIAG_WINDOW_KEY) { diagApplyWindowPref(); return; }
    var p = _active;
    if (!p) return;
    try {
      if (key === 'segmentation-engine') {
        p.bgmGaveUp = false;
        p.swapSegmenter(selectedEngine()).catch(function (e) {
          _engineFallback = (e && e.message) || String(e);
        });
      } else if (key === 'longpipe-blur') {
        p.syncDirect();
      } else if (key === 'longpipe-preset') {
        // The preset is read when the pipeline is built: reopen it.
        if (p.engine === 'longpipe' && p.segmenter && p.segmenter.setSource) p.segmenter.setSource(p.raw);
      } else if (key === 'longpipe-dilate' || key === 'p3m-dilate' || key === 'bgm-dilate' || key === 'lab-dilate' || key === 'vision-dilate') {
        p.applyEdge();
      } else if (key === SIL_KEY || key === SIL_STRENGTH_KEY) {
        p.applySilhouette();
      } else if (key === 'p3m-size' || key === 'p3m-model') {
        // Read when the session is built: build a new one, the old one keeps
        // feeding the picture until it is up.
        if (p.engine === 'p3m') p.swapSegmenter('p3m', true).catch(function (e) {
          _engineFallback = (e && e.message) || String(e);
        });
      } else if (key === 'vision-size') {
        if (p.engine === 'vision') p.swapSegmenter('vision', true).catch(function (e) {
          _engineFallback = (e && e.message) || String(e);
        });
      } else if (key === 'lab-model' || key === 'lab-size') {
        if (p.engine === 'lab') p.swapSegmenter('lab', true).catch(function (e) {
          _engineFallback = (e && e.message) || String(e);
        });
      } else if (key === 'bgm-size' || key === 'bgm-model' || key === 'bgm-scale') {
        if (p.engine === 'bgm') p.swapSegmenter('bgm', true).catch(function (e) {
          _engineFallback = (e && e.message) || String(e);
        });
      } else if (key === 'mask-cut') {
        p.maskCut = isMatteEngine(p.engine) ? 0 : readMaskCut();
      }
    } catch (e) { /* a bad value must never take the camera down */ }
  }

  function setDebug(key, value) {
    writeDebug(key, value);
    applyDebug(key);
  }

  function renderDebugOptions(el) {
    if (!el) return null;
    el.innerHTML = '';
    var syncs = [];

    function field(label, hint) {
      var d = document.createElement('div');
      d.className = 'settings-field';
      d.style.marginTop = '12px';
      var l = document.createElement('label');
      l.textContent = label;
      l.style.display = 'block';
      d.appendChild(l);
      var holder = document.createElement('div');
      d.appendChild(holder);
      if (hint) {
        var h = document.createElement('p');
        h.className = 'settings-hint';
        h.style.marginTop = '4px';
        h.textContent = hint;
        d.appendChild(h);
      }
      el.appendChild(d);
      return holder;
    }
    function select(label, hint, key, options, current, onPick) {
      var holder = field(label, hint);
      var sel = document.createElement('select');
      sel.className = 'org-select';
      sel.setAttribute('aria-label', label);
      options.forEach(function (o) {
        var opt = document.createElement('option');
        opt.value = o[0]; opt.textContent = o[1];
        sel.appendChild(opt);
      });
      sel.addEventListener('change', function () { onPick(sel.value); });
      holder.appendChild(sel);
      syncs.push(function () { sel.value = current(); });
      sel.value = current();
    }
    function number(label, hint, key, min, max, step, placeholder) {
      var holder = field(label, hint);
      var inp = document.createElement('input');
      inp.type = 'number';
      inp.className = 'org-select';
      inp.min = String(min); inp.max = String(max); inp.step = String(step);
      inp.placeholder = placeholder;
      inp.setAttribute('aria-label', label);
      inp.addEventListener('change', function () {
        var v = inp.value === '' ? null : Math.max(min, Math.min(max, Number(inp.value)));
        if (v !== null && !isFinite(v)) v = null;
        setDebug(key, v);
        inp.value = v === null ? '' : String(v);
      });
      holder.appendChild(inp);
      syncs.push(function () { var v = readDebug(key); inp.value = v === null ? '' : v; });
      inp.value = readDebug(key) === null ? '' : readDebug(key);
    }
    function toggle(label, hint, id, key, onByDefault) {
      var holder = field(label, hint);
      var t = renderToggle(holder, {
        id: id, label: label,
        read: function () { return onByDefault ? readDebug(key) !== '0' : readDebug(key) === '1'; },
        apply: function (on) { setDebug(key, onByDefault ? (on ? null : '0') : (on ? '1' : null)); }
      });
      syncs.push(function () { t.sync(); });
    }

    if (typeof LongpipeEngine !== 'undefined') {
      var visionDefault = typeof VisionEngine !== 'undefined' && VisionEngine.available();
      select('Segmentation engine',
        visionDefault
          ? 'Apple Vision is the default on ' + VisionEngine.deviceName() + ': the system\'s own model, sent a small copy of each frame (macOS 14+ / iOS 17+). Without it, Longpipe takes over, and MediaPipe if Longpipe cannot start.'
          : 'Longpipe is the default: it runs its own model on the GPU and its output is turned into a mask (see the diagnostic). MediaPipe is the fallback, and what a Longpipe that cannot start ends up on.',
        'segmentation-engine',
        (visionDefault
          ? [['vision', 'Apple Vision (default on ' + VisionEngine.deviceName() + ')'], ['longpipe', 'Longpipe'], ['mediapipe', 'MediaPipe']]
          : [['longpipe', 'Longpipe (default)'], ['mediapipe', 'MediaPipe']]).concat(
          typeof RvmEngine !== 'undefined' ? [['rvm', 'RVM (experimental; needs make rvm-assets or a preview deploy with PREVIEW_ENGINES=1)']] : [],
          typeof P3mEngine !== 'undefined' ? [['p3m', 'P3M-Net (experimental; 78 MB download, needs WebGPU)']] : [],
          typeof BgmEngine !== 'undefined' ? [['bgm', 'BackgroundMattingV2 (experimental; needs WebGPU and a picture of the empty room)']] : [],
          typeof LabEngine !== 'undefined' ? [['lab', 'Matting lab (candidate models; make lab-assets, needs WebGPU)']] : []),
        function () { return engine(); },
        function (v) { setEngine(v); });
      toggle('Longpipe blur',
        'On by default. With Longpipe, plain blur is Longpipe\'s own picture instead of ours. Virtual backgrounds still use our compositing. Until Longpipe is running, our blur is shown.',
        'toggle-longpipe-blur', 'longpipe-blur', true);
      select('Longpipe quality preset',
        'Auto lets Longpipe benchmark the device. Applies by restarting its pipeline.',
        'longpipe-preset',
        [['auto', 'Auto'], ['fast', 'Fast'], ['balanced', 'Balanced'], ['quality', 'Quality']],
        function () { var v = readDebug('longpipe-preset'); return v === 'fast' || v === 'balanced' || v === 'quality' ? v : 'auto'; },
        function (v) { setDebug('longpipe-preset', v === 'auto' ? null : v); });
      number('Longpipe edge dilate (texels)',
        'How far the Longpipe mask is grown before feathering. Blank = automatic (about 1). Raise it if a thin line of the old room shows; 0 for none.',
        'longpipe-dilate', 0, 4, 0.1, 'auto');
    }
    if (typeof VisionEngine !== 'undefined' && VisionEngine.available()) {
      select('Apple Vision input size',
        'The long side of the frame sent to Apple Vision. 512 is as good as full size on the matting bench (docs/apple-vision-evaluation.md); smaller is less to send each frame. Applies at once.',
        'vision-size',
        [['', 'Auto (' + VisionEngine.DEFAULT_SIZE + ')']].concat(VisionEngine.SIZES.map(function (n) { return [String(n), String(n)]; })),
        function () { var v = readDebug('vision-size'); return VisionEngine.SIZES.map(String).indexOf(v) >= 0 ? v : ''; },
        function (v) { setDebug('vision-size', v || null); });
      number('Apple Vision edge dilate (texels)',
        'How far the Vision mask is grown before feathering. Blank = automatic (0).',
        'vision-dilate', 0, 4, 0.1, 'auto');
    }
    if (typeof P3mEngine !== 'undefined') {
      select('P3M-Net input size',
        'The long side of the picture P3M-Net sees (multiples of 32). Larger is finer hair and a slower matte: see docs/p3m-evaluation.md. Applies by rebuilding its session.',
        'p3m-size',
        [['', 'Auto (' + P3mEngine.DEFAULT_SIZE + ')'], ['256', '256'], ['320', '320'], ['384', '384'], ['512', '512'], ['640', '640']],
        function () { var v = readDebug('p3m-size'); return ['256', '320', '384', '512', '640'].indexOf(v) >= 0 ? v : ''; },
        function (v) { setDebug('p3m-size', v || null); });
      select('P3M-Net model file',
        'Half-float weights (78 MB, float32 arithmetic) is the default; float32 weights are 156 MB for the same picture. Half-float arithmetic needs make p3m-assets ARGS=--fp16 and changes the alpha.',
        'p3m-model',
        [['', 'Half-float weights (default)'], ['fp32', 'Float32 (156 MB)'], ['fp16', 'Half-float arithmetic']],
        function () { var v = readDebug('p3m-model'); return v === 'fp32' || v === 'fp16' ? v : ''; },
        function (v) { setDebug('p3m-model', v || null); });
      number('P3M-Net edge dilate (texels)',
        'How far the P3M-Net matte is grown before feathering. Blank = automatic (0).',
        'p3m-dilate', 0, 4, 0.1, 'auto');
    }
    if (typeof BgmEngine !== 'undefined') {
      select('BackgroundMattingV2 input size',
        'The long side of the picture BackgroundMattingV2 sees (multiples of 8). It runs on MediaPipe until the empty room is photographed (Fixed camera), and again whenever that picture stops matching. See docs/bgm-evaluation.md. Applies by rebuilding its session.',
        'bgm-size',
        [['', 'Auto (' + BgmEngine.DEFAULT_SIZE + ')'], ['480', '480'], ['640', '640'], ['960', '960'], ['1280', '1280']],
        function () { var v = readDebug('bgm-size'); return ['480', '640', '960', '1280'].indexOf(v) >= 0 ? v : ''; },
        function (v) { setDebug('bgm-size', v || null); });
      select('BackgroundMattingV2 base scale',
        'The share of the input its base network sees: a quarter (the authors\' choice for HD) or half (finer, slower).',
        'bgm-scale',
        [['', 'Quarter (default)'], ['50', 'Half']],
        function () { return readDebug('bgm-scale') === '50' ? '50' : ''; },
        function (v) { setDebug('bgm-scale', v || null); });
      select('BackgroundMattingV2 model file',
        'Half-float weights (10 MB, float32 arithmetic) is the default; float32 weights are 20 MB for the same picture.',
        'bgm-model',
        [['', 'Half-float weights (default)'], ['fp32', 'Float32 (20 MB)']],
        function () { return readDebug('bgm-model') === 'fp32' ? 'fp32' : ''; },
        function (v) { setDebug('bgm-model', v || null); });
      number('BackgroundMattingV2 edge dilate (texels)',
        'How far its matte is grown before feathering. Blank = automatic (0).',
        'bgm-dilate', 0, 4, 0.1, 'auto');
    }
    if (typeof LabEngine !== 'undefined') {
      select('Matting lab model',
        'The candidate the lab engine runs (docs/matting-candidates.md). Some carry licences Voxal cannot ship: they are for measuring only. Applies by rebuilding its session.',
        'lab-model',
        Object.keys(LabEngine.MODELS).map(function (k) { var m = LabEngine.MODELS[k]; return [k, m.label + ' — ' + m.licence]; }),
        function () { return LabEngine.config().model; },
        function (v) { setDebug('lab-model', v || null); });
      number('Matting lab edge dilate (texels)',
        'How far the lab candidate\'s mask is grown before feathering. Blank = the candidate\'s own default.',
        'lab-dilate', 0, 4, 0.1, 'auto');
    }
    number('MediaPipe mask cut (0-0.94)',
      'MediaPipe values at or under this are background. Blank = 0.78; 0 turns the cut off. Not used by Longpipe.',
      'mask-cut', 0, 0.94, 0.01, '0.78');
    select('Silhouette prior',
      'Where you usually are in the picture plus the colours you have against the room\'s, used to clean the matte\'s edge band (no room picture needed). Default = on for phones, off elsewhere. Needs Fixed camera on.',
      SIL_KEY,
      [['default', 'Default (phones)'], ['on', 'On'], ['off', 'Off']],
      function () { return readSilMode(); },
      function (v) { setDebug(SIL_KEY, v === 'default' ? null : v); });
    number('Silhouette prior strength (0-1)',
      'How far the colour model may take the matte away in the band. Blank = ' + SIL_STRENGTH + '.',
      SIL_STRENGTH_KEY, 0, 1, 0.05, String(SIL_STRENGTH));
    toggle('Segmentation diagnostic panel',
      'Shows each stage of the cut-out (camera, raw mask, dilated, feathered, final) with the engine\'s own numbers. Opens when the camera is on.',
      'toggle-seg-diagnostic', DIAG_KEY);
    toggle('Open the diagnostic in its own window',
      'Instead of over the room. Same as the panel\'s ⧉ button; closing that window closes the panel.',
      'toggle-seg-diagnostic-window', DIAG_WINDOW_KEY);

    var note = document.createElement('p');
    note.className = 'settings-hint';
    note.style.marginTop = '10px';
    note.textContent = '?segengine=mediapipe, ?maskcut=0.5 and ?segdiag=1 in the page address override these for one visit.';
    el.appendChild(note);

    return { sync: function () { syncs.forEach(function (f) { f(); }); } };
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', function (e) {
      if (e.key !== null && DEBUG_KEYS.indexOf(e.key) < 0) return;
      (e.key === null ? DEBUG_KEYS : [e.key]).forEach(applyDebug);
    });
  }


  // Store a new blur strength and push it at whatever is running. Safe to call
  // on every `input` event of a dragged slider: it writes one small string and
  // rebuilds an array of at most six numbers.
  function setStrength(v) {
    v = writeStrength(v);
    if (_active) { try { _active.applyStrength(); } catch (e) { /* ignore */ } }
    return v;
  }

  // The other three preferences, stored and pushed at whatever is running.
  // Each one is uniforms or a timer — never a reallocation and never a track
  // swap — so all three are safe to call on every event of a dragged slider or
  // a hammered toggle, mid-call included.
  function setSharpness(v) {
    v = writeSharpness(v);
    if (_active) { try { _active.applyEdge(); } catch (e) { /* ignore */ } }
    return v;
  }

  function setQuality(q) {
    q = writeQuality(q);
    if (_active) { try { _active.applyQuality(); } catch (e) { /* ignore */ } }
    return q;
  }

  function setLightAdapt(on) {
    on = writeLightAdapt(on);
    if (_active) { try { _active.applyLightAdapt(); } catch (e) { /* ignore */ } }
    return on;
  }

  // --- the empty-room reference: the public half ----------------------------

  // 'off' (the setting is off), 'inactive' (on, but no camera effect is
  // running), or the running processor's 'none' / 'capturing' / 'ready' /
  // 'stale'.
  function referenceState() {
    if (!readReference()) return 'off';
    if (!_active) return 'inactive';
    return _active.referenceState();
  }

  // Re-read the preference and push it at whatever is running. Switching it
  // off FORGETS the picture, not just stops using it: an opt-in that keeps a
  // photo of your room after you opted out is not an opt-out. Called by the
  // main window's `storage` listener when the preferences window flips it.
  function refreshReference() {
    if (!readReference()) _plate = null;
    if (_active) { try { _active.applyReference(); } catch (e) { /* ignore */ } }
    else if (_onReference) { try { _onReference(referenceState()); } catch (e) { /* ignore */ } }
  }

  function setReference(on) {
    on = writeReference(on);
    refreshReference();
    return on;
  }

  function captureReference() {
    if (!_active) return Promise.resolve({ ok: false, reason: 'unavailable' });
    return _active.captureReference();
  }

  // Forget the picture, keeping the setting on.
  function clearReference() {
    _plate = null;
    if (_active) { _active.refLoaded = false; _active.syncReference(); }
    else if (_onReference) { try { _onReference(referenceState()); } catch (e) { /* ignore */ } }
  }

  function hasReference() { return !!_plate; }

  function onReferenceState(fn) { _onReference = fn; }

  function active() { return _active; }
  // The camera pipeline's scene and what it costs (Processor.sceneStats()), or
  // null when this document runs no camera with a scene.
  function sceneStats() {
    try { return _active && _active.sceneStats ? _active.sceneStats() : null; } catch (e) { return null; }
  }

  function onOverload(fn) { _onOverload = fn; }

  // --- the keyed stream: the public half ------------------------------------
  //
  // Sending. Every call names the stream: the published, processed stream
  // (main.js's localVideoStream), never an implicit `_active` — so the
  // settings preview, which also runs a Processor, can never grow a keyed
  // output by accident.

  function processorOf(stream) {
    var p = stream && stream._effectsProcessor;
    return (p && p instanceof Processor && !p.stopped) ? p : null;
  }

  // The keyed track, created on first ask, alive as long as the processor.
  function keyedTrack(stream) {
    var p = processorOf(stream);
    return p ? p.keyedOutput() : null;
  }

  function isKeyedTrack(track) {
    if (!track) return false;
    return _keyedTracks ? _keyedTracks.has(track) : track._voxalKeyed === true;
  }

  // How many senders are on the keyed track right now. 0 stops the keyed
  // pass and the copy entirely.
  function setKeyedDemand(stream, n) {
    var p = processorOf(stream);
    if (p) p.setKeyedDemand(n);
  }

  // null while there is no keyed output; else { scene, reason, size, look,
  // edgeE }. `scene` is non-null only while marked keyed frames are being
  // produced, and `reason` says why not otherwise.
  function keyedState(stream) {
    var p = processorOf(stream);
    return p ? p.keyedSnapshot() : null;
  }

  // Whether the keyed frames carry the tilt strip. main.js turns it on only
  // when its offer will say so and every peer that can be keyed reads it (and
  // the epoch changes with it, so nobody is on the keyed track meanwhile).
  function setKeyedTilt(stream, on) {
    var p = processorOf(stream);
    if (p && p.keyed) p.keyed.tilt = !!on;
  }

  function onKeyedState(fn) { _onKeyedState = fn; }

  function onPressure(fn) { _onPressure = fn; }

  // Receiving. Resolves with a handle once the scene is compiled and the
  // path has proved itself (see KeyInProcessor.start()); rejects otherwise,
  // with the context already released.
  function keyIn(remoteStream, offer, opts) {
    opts = opts || {};
    if (!remoteStream || typeof remoteStream.getVideoTracks !== 'function') {
      return Promise.reject(new Error('key-in needs a stream'));
    }
    var p;
    try { p = new KeyInProcessor(remoteStream, offer, opts.onGiveUp); } catch (e) { return Promise.reject(e); }
    _keyIns.push(p);
    return p.start().catch(function (err) {
      p.destroy();
      throw err;
    });
  }

  function keyInCount() { return _keyIns.length; }

  // Just the CPU half: is this peer's stream carrying keyed frames? For a
  // peer with no live key-in handle, so main.js can show a placeholder rather
  // than a green screen while keyed frames are still arriving. No GL at all.
  function keyProbe(remoteStream) {
    var video = hiddenVideo(remoteStream);
    var probe = new MarkerProbe(video);
    var stopped = false, held = false, rvfc = 0, timer = 0, gen = 0;
    // One callback in flight, and none while held, as Processor.pump() keeps it.
    function schedule() {
      if (stopped || held || rvfc || timer) return;
      if (video.requestVideoFrameCallback) rvfc = video.requestVideoFrameCallback(onFrame);
      else timer = setTimeout(onFrame, KEYIN_PROBE_MS);
    }
    function hold() {
      held = true;
      cancel();
    }
    function rearm() {
      held = false;
      schedule();
    }
    function cancel() {
      if (rvfc && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(rvfc); } catch (e) { /* ignore */ }
      }
      if (timer) clearTimeout(timer);
      rvfc = timer = 0;
    }
    function onFrame() {
      rvfc = timer = 0;
      if (stopped) return;
      schedule();
      probe.tick(performance.now());
    }
    video.play().catch(function () { /* muted autoplay */ });
    schedule();
    return {
      lastKeyedAt: function () { return probe.lastKeyed; },
      lastUnkeyedAt: function () { return probe.lastUnkeyed; },
      setSource: function (remote) {
        if (stopped || !remote) return;
        var mine = ++gen;
        repointVideo(video, remote, hold, rearm, function () { return !stopped && gen === mine; });
      },
      destroy: function () {
        if (stopped) return;
        stopped = true;
        cancel();
        try { video.pause(); } catch (e) { /* ignore */ }
        video.srcObject = null;
      }
    };
  }

  // --- the picker -----------------------------------------------------------
  //
  // One definition of the chip row, rendered into the room's popover, the
  // in-page settings modal and the desktop preferences window alike. Anything
  // else means three copies drifting apart.

  function chip(cls, label, mode) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'bg-chip ' + cls;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', 'false');
    b.setAttribute('aria-label', label);
    b.title = label;
    b.dataset.mode = mode;
    return b;
  }

  // An exponential average of a cost in milliseconds; the first reading is
  // taken whole.
  function easeMs(prev, v) { return prev == null ? v : prev * 0.85 + v * 0.15; }

  // Times GPU work where the browser lets a page do so
  // (EXT_disjoint_timer_query_webgl2: Chromium on a computer; not Safari, and
  // not most phones). A result is read a few frames after the work, never
  // waited for, so begin()/end() cost nothing the frame would notice. Returns
  // null where there is no such extension: the caller falls back to timing
  // its own thread, and says so.
  function gpuTimer(gl) {
    var ext = null;
    try { ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); } catch (e) { ext = null; }
    if (!ext) return null;
    var pending = [], open = null, ms = null;
    return {
      gl: gl,
      begin: function () {
        // One query at a time per target, and a few in flight at most: a GPU
        // that falls behind is measured less often, not queued up.
        if (open || pending.length >= 3) return false;
        try { open = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, open); } catch (e) { open = null; return false; }
        return true;
      },
      end: function () {
        if (!open) return;
        try { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(open); } catch (e) { /* lost */ }
        open = null;
      },
      poll: function () {
        try {
          // A disjoint event (the GPU's clock jumped: power state, another
          // app) spoils every result in flight.
          var disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
          while (pending.length) {
            var q = pending[0];
            if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
            pending.shift();
            if (!disjoint) ms = easeMs(ms, gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
            gl.deleteQuery(q);
          }
        } catch (e) { /* lost */ }
        return ms;
      }
    };
  }

  // --- Looking around a scene with the mouse ----------------------------------
  //
  // A phone turns its scene with the phone (setTilt()); a computer has no sensor,
  // so the same turn comes from dragging the picture, like a 3D viewer: pull the
  // room and it follows the hand, double-click and it settles back. It is the same
  // { yaw, pitch, roll } the sensor publishes, so everything downstream — every
  // local pipeline, and the tilt strip of the keyed frame — takes it unchanged.
  //
  // The range is the phone's, which is also what the strip can carry
  // (KEY_TILT): a turn beyond it would be drawn here and clipped for everyone who
  // draws the scene themselves, and what you set must be what they see. Past the
  // knee it rolls off instead of stopping dead.
  var ORBIT_LIMIT = { yaw: 28 * Math.PI / 180, pitch: 14 * Math.PI / 180 };
  // Walking round an avatar (opts.around): nobody else sees it, so there is no end
  // to the sides. Over the top the picture would be upside down, and from further
  // below the body is hollow (docs/avatar-camera.md).
  var WALK_LIMIT = { yaw: Infinity, up: 45 * Math.PI / 180, down: 80 * Math.PI / 180 };
  var WALK_TURN = 200 * Math.PI / 180;   // a drag of the picture's whole width
  var WALK_NEAREST = 0.5;     // of the usual distance, which is the furthest: the bust ends at the picture's edge
  var ORBIT_KNEE = 0.6;
  var ORBIT_WIND = 1.5;       // how far past the limit the hand may wind up
  var ORBIT_SPAN = 0.6;       // a drag of this share of the picture's width = the whole yaw range
  var ORBIT_SLOP = 4;         // px of travel that makes a press a drag (a click still pins a tile)
  var ORBIT_KEY_STEP = 3 * Math.PI / 180;
  var ORBIT_RECENTRE_MS = 260;
  var ORBIT_DOUBLE_TAP_MS = 320;   // a finger has no dblclick worth the name

  function orbitSoften(a, max) {
    var k = ORBIT_KNEE * max, m = Math.abs(a);
    if (m <= k) return a;
    var over = (m - k) / (max - k);
    return (a < 0 ? -1 : 1) * (k + (max - k) * Math.tanh(over));
  }

  // opts: {
  //   enabled()   — may this press start a turn? (default: always)
  //   mirrored()  — is the picture on screen a mirror of the published frame? A
  //                 self-view is, and a drag must follow the hand on what is shown.
  //   onChange(v) — { yaw, pitch, roll } in radians, or null once back at rest
  //   ignore      — selector of children that keep their own presses
  //   touch       — also turn on a finger (default false: a phone has its sensor
  //                 and a finger on a tile is a scroll or a pin)
  //   keys        — arrow keys turn it while `el` has focus
  //   around      — walk round who is in the picture instead of turning the room:
  //                 the hand holds the head, all the way round and up and down as far
  //                 as WALK_LIMIT; the wheel, or two fingers, come nearer. The view then has a `zoom` too: the share
  //                 of the usual distance.
  // }
  // Returns { view(), moved(), reset(animate), destroy() }.
  function attachOrbit(el, opts) {
    opts = opts || {};
    var raw = { yaw: 0, pitch: 0, zoom: 1 };
    var shown = null;
    var drag = null;
    var pinch = null;
    var walk = !!opts.around;
    var max = walk ? WALK_LIMIT : { yaw: ORBIT_LIMIT.yaw, up: ORBIT_LIMIT.pitch, down: ORBIT_LIMIT.pitch };
    function pitchMax(v) { return v < 0 ? max.down : max.up; }
    // The same place, as a turn of half a circle at most.
    function wrap(a) { return Math.abs(a) <= Math.PI ? a : Math.atan2(Math.sin(a), Math.cos(a)); }
    var swallow = 0;
    var anim = 0;
    var hover = false;
    var lastTap = 0;

    function on() {
      try { return opts.enabled ? !!opts.enabled() : true; } catch (e) { return false; }
    }
    function publish() {
      var v = { yaw: walk ? wrap(raw.yaw) : orbitSoften(raw.yaw, max.yaw), pitch: orbitSoften(raw.pitch, pitchMax(raw.pitch)), roll: 0 };
      if (walk) v.zoom = raw.zoom;
      shown = (v.yaw || v.pitch || raw.zoom !== 1) ? v : null;
      if (opts.onChange) { try { opts.onChange(shown); } catch (e) { /* a listener must not break the drag */ } }
    }
    function wind(v, max) { var m = max * ORBIT_WIND; return Math.min(m, Math.max(-m, v)); }
    function setRaw(yaw, pitch) {
      raw.yaw = wind(yaw, max.yaw);
      raw.pitch = wind(pitch, pitchMax(pitch));
      publish();
    }
    function setZoom(z) {
      raw.zoom = Math.min(1, Math.max(WALK_NEAREST, z));
      publish();
    }
    function mirror() {
      try { return opts.mirrored ? !!opts.mirrored() : false; } catch (e) { return false; }
    }
    function cancelAnim() { if (anim) { cancelAnimationFrame(anim); anim = 0; } }

    function reset(animate) {
      cancelAnim();
      if (!raw.yaw && !raw.pitch && raw.zoom === 1) return;
      if (!animate || typeof requestAnimationFrame !== 'function') { raw.zoom = 1; setRaw(0, 0); return; }
      // The short way back, however many times round.
      var from = { yaw: walk ? wrap(raw.yaw) : raw.yaw, pitch: raw.pitch, zoom: raw.zoom };
      var t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      (function step() {
        var now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        var t = Math.min(1, (now - t0) / ORBIT_RECENTRE_MS);
        var k = 1 - Math.pow(1 - t, 3);
        raw.zoom = 1 - (1 - from.zoom) * (1 - k);
        setRaw(from.yaw * (1 - k), from.pitch * (1 - k));
        anim = t < 1 ? requestAnimationFrame(step) : 0;
      })();
    }

    function fingersApart() { return Math.max(1, Math.hypot(pinch.x - drag.at.x, pinch.y - drag.at.y)); }

    function onDown(e) {
      if (drag && walk && !pinch && e.pointerType === 'touch' && drag.touch && e.pointerId !== drag.id) {
        pinch = { id: e.pointerId, x: e.clientX, y: e.clientY };
        pinch.k = raw.zoom * fingersApart();
        drag.active = true;      // two fingers are never a tap
        return;
      }
      if (drag) return;
      if (e.pointerType === 'touch' && !opts.touch) return;
      if (e.button !== undefined && e.button !== 0) return;
      if (opts.ignore && e.target && e.target.closest && e.target.closest(opts.ignore)) return;
      if (!on()) return;
      var r = el.getBoundingClientRect();
      cancelAnim();
      drag = {
        id: e.pointerId, x: e.clientX, y: e.clientY, active: false,
        touch: e.pointerType === 'touch', at: { x: e.clientX, y: e.clientY },
        yaw: raw.yaw, pitch: raw.pitch,
        w: Math.max(1, r.width), h: Math.max(1, r.height),
        sign: mirror() ? -1 : 1
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    }
    function onMove(e) {
      if (drag && pinch) {
        var finger = e.pointerId === pinch.id ? pinch : e.pointerId === drag.id ? drag.at : null;
        if (!finger) return;
        finger.x = e.clientX; finger.y = e.clientY;
        setZoom(pinch.k / fingersApart());
        return;
      }
      if (!drag || (e.pointerId !== undefined && e.pointerId !== drag.id)) return;
      drag.at.x = e.clientX; drag.at.y = e.clientY;
      var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.active) {
        if (Math.abs(dx) < ORBIT_SLOP && Math.abs(dy) < ORBIT_SLOP) return;
        drag.active = true;
        el.classList.add('orbit-drag');
        // Only now: capturing at the press would take the tile's own click away.
        try { el.setPointerCapture(drag.id); } catch (err) { /* the pointer is gone */ }
      }
      e.preventDefault();
      // The room follows the hand. Positive yaw is the camera turned RIGHT (the
      // room slides left, as when a phone is turned that way), so pulling the
      // picture right is a smaller yaw.
      // Walking, the head's front follows the hand: pulled down, it is seen from above.
      setRaw(drag.yaw - drag.sign * dx * (walk ? WALK_TURN : 2 * max.yaw / ORBIT_SPAN) / drag.w,
             drag.pitch + (walk ? -1 : 1) * dy * (max.up + max.down) / (ORBIT_SPAN * drag.h));
    }
    function end() {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      el.classList.remove('orbit-drag');
      try { if (drag) el.releasePointerCapture(drag.id); } catch (err) { /* already released */ }
      pinch = null;
    }
    // Another finger's, or another button's: not the end of this.
    function foreign(e) { return !!(e && drag && e.pointerId !== undefined && e.pointerId !== drag.id && !(pinch && e.pointerId === pinch.id)); }
    function onUp(e) {
      if (foreign(e)) return;
      var was = drag && drag.active;
      end();
      drag = null;
      // Two taps of a finger in quick succession recentre, as a double-click
      // does: mobile browsers do not reliably send dblclick to a page.
      if (!was && e && e.pointerType === 'touch') {
        var t = Date.now();
        if (t - lastTap < ORBIT_DOUBLE_TAP_MS) { lastTap = 0; if (on()) reset(true); }
        else lastTap = t;
      }
      // The click that follows a drag belongs to the drag, not to whatever the
      // tile does with a click. It may never come (the pointer moved off), so
      // the flag expires on its own.
      if (was) { swallow = setTimeout(function () { swallow = 0; }, 60); }
    }
    function onCancel(e) {
      if (foreign(e)) return;
      // A cancelled gesture hands the picture back rather than leave it half-turned.
      if (drag && drag.active && !pinch) { setRaw(drag.yaw, drag.pitch); }
      end();
      drag = null;
    }
    function onClick(e) {
      if (!swallow) return;
      clearTimeout(swallow);
      swallow = 0;
      e.stopPropagation();
      e.preventDefault();
    }
    function onDbl() { if (on()) reset(true); }
    // A touchpad's pinch comes as a wheel too, with ctrlKey and small steps.
    function onWheel(e) {
      if (!on()) return;
      e.preventDefault();
      cancelAnim();
      var px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      setZoom(raw.zoom * Math.exp(Math.max(-100, Math.min(100, px)) * (e.ctrlKey ? 0.01 : 0.0015)));
    }
    function onHover(e) {
      if (drag) return;
      if (e.pointerType === 'touch' && !opts.touch) return;
      var now = on();
      // Said again at every move: another orbit on this element may just have let go of it.
      if (now) el.classList.add('orbit-ready'); else if (hover) el.classList.remove('orbit-ready');
      hover = now;
    }
    function onLeave() { if (hover) { hover = false; el.classList.remove('orbit-ready'); } }
    function onKey(e) {
      if (!opts.keys || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (!on()) return;
      var dy = 0, dp = 0;
      if (e.key === 'ArrowLeft') dy = -1;
      else if (e.key === 'ArrowRight') dy = 1;
      else if (e.key === 'ArrowUp') dp = -1;
      else if (e.key === 'ArrowDown') dp = 1;
      else if (e.key === 'Home' || e.key === '0') { e.preventDefault(); reset(true); return; }
      else return;
      e.preventDefault();
      cancelAnim();
      setRaw(raw.yaw + dy * ORBIT_KEY_STEP, raw.pitch + dp * ORBIT_KEY_STEP);
    }

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onHover);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('click', onClick, true);
    el.addEventListener('dblclick', onDbl);
    el.addEventListener('keydown', onKey);
    if (walk) el.addEventListener('wheel', onWheel, { passive: false });

    return {
      view: function () { return shown; },
      moved: function () { return !!shown; },
      reset: reset,
      destroy: function () {
        cancelAnim();
        end();
        drag = null;
        el.removeEventListener('pointerdown', onDown);
        el.removeEventListener('pointermove', onHover);
        el.removeEventListener('pointerleave', onLeave);
        el.removeEventListener('click', onClick, true);
        el.removeEventListener('dblclick', onDbl);
        el.removeEventListener('keydown', onKey);
        el.removeEventListener('wheel', onWheel);
        el.classList.remove('orbit-ready', 'orbit-drag');
      }
    };
  }

  // --- The background on its own ----------------------------------------------
  //
  // The picker shows small stills and the camera shows YOU in front of one;
  // there was nowhere to just look at the room. This draws the chosen scene
  // alone — no camera, no segmentation — in Settings, and lets you turn it with
  // the mouse or a finger (the same attachOrbit() the live camera uses), so a
  // scene can be judged before a call and its look-around tried on its own.
  // The full-window button takes the picture out of the card and over the
  // whole window, at the window's own shape — upright on a phone, as the
  // camera would send it — with the scenes at the top right, one click each,
  // and the scene light under them.
  //
  // Under it: the scene's name, what is in it, and what it costs. Upload is
  // the encoder's measured price (`kbps` in the catalogue); the cost on THIS
  // device is measured here, every couple of seconds, by drawing one redraw at
  // the size a 720p call draws it (see measure()); in a call, the camera
  // pipeline's own numbers are shown as well (sceneStats(), and opts.live()).
  //
  // It works only while it is on screen: a scene that nobody can see is a GPU
  // spent on nothing (Settings is also open over a running call). Its WebGL
  // context is released the moment it stops — a page may hold only a handful,
  // and the camera pipeline needs one.
  var PREVIEW_FPS = 20;
  var PREVIEW_FULL_FPS = 30;
  var PREVIEW_MAX_W = 960;          // device pixels, in the settings card
  var PREVIEW_FULL_LONG = 2560;     // device pixels, the long side, full window
  var PREVIEW_SOFT_FPS = 2;         // a software rasteriser (only reachable by the tests): the page must stay responsive
  var PREVIEW_PROBE_MS = 2000;      // how often the cost on this device is re-measured
  var PREVIEW_INFO_MS = 1000;
  // The camera size the cost on this device is measured for: what a call
  // sends without Full HD.
  var PREVIEW_CALL_SIZE = [1280, 720];

  // The buffer a scene is redrawn into for a camera picture of cw x ch, at
  // `scale` on the pipeline's ladder, by `engine` (the renderer's: 'three',
  // or 'shader' for the ray-marched fallback, which is drawn at its catalogue
  // `res`). ensureScene() allocates exactly this.
  function sceneBufferSize(cw, ch, scale, sc, engine, software) {
    var res = engine === 'shader' || software ? ((sc && sc.res) || 1) : 1;
    var k = Math.min(1, SCENE_LONG * scale * res / Math.max(cw, ch));
    return [Math.max(2, Math.round(cw * k)), Math.max(2, Math.round(ch * k))];
  }

  function fmtMs(v) { return v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2); }
  function fmtBps(bps) {
    if (!(bps > 0)) return '0 kb/s';
    return bps >= 1e6 ? (bps / 1e6).toFixed(1) + ' Mb/s' : Math.round(bps / 1000) + ' kb/s';
  }
  // A share of one second of a processor's time, from a cost per redraw and
  // the redraws a second.
  function fmtShare(ms, hz) {
    var pct = ms * hz / 10;
    return pct < 1 ? 'under 1%' : pct < 10 ? pct.toFixed(1) + '%' : Math.round(pct) + '%';
  }

  var EXPAND_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
  var CLOSE_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
    'stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

  // opts: { live()       — { sendingBps } of this window's call, or null
  //         onPick(mode) — a scene picked in the full window (default: writeMode) }
  // Returns { sync(), destroy(), orbit, setFull(on), isFull(), cost() }.
  function renderScenePreview(el, opts) {
    if (!el) return null;
    opts = opts || {};
    el.innerHTML = '';
    el.classList.add('scene-preview');

    var stage = document.createElement('div');
    stage.className = 'scene-preview-stage';
    stage.tabIndex = 0;
    stage.setAttribute('role', 'img');
    stage.setAttribute('aria-label', 'Background preview. Drag, or use the arrow keys, to look around the room; Home recentres.');

    var note = document.createElement('p');
    note.className = 'scene-preview-note';
    note.setAttribute('aria-live', 'polite');

    var hud = document.createElement('div');
    hud.className = 'scene-preview-hud hidden';
    // The full window's line about the scene: its name and what it costs.
    var hudText = document.createElement('span');
    hudText.className = 'scene-preview-hud-text';
    var title = document.createElement('span');
    title.className = 'scene-preview-title hidden';
    var titleName = document.createElement('strong');
    var titleCost = document.createElement('span');
    title.appendChild(titleName);
    title.appendChild(titleCost);
    var hint = document.createElement('span');
    hint.className = 'scene-preview-hint';
    hudText.appendChild(title);
    hudText.appendChild(hint);
    var fine;
    try { fine = !window.matchMedia || window.matchMedia('(pointer: fine)').matches; } catch (e) { fine = true; }
    function hintText() {
      return fine ? 'Drag to look around · double-click to recentre'
                  : (full ? 'Drag to look around · double-tap to recentre' : 'Swipe sideways to look around');
    }
    var buttons = document.createElement('span');
    buttons.className = 'scene-preview-buttons';
    function hudButton(cls, text, label, host) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'scene-preview-btn ' + cls;
      b.textContent = text;
      if (label) { b.setAttribute('aria-label', label); b.title = label; }
      // A real button inside the drag surface keeps its own press.
      b.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
      (host || buttons).appendChild(b);
      return b;
    }
    // A panorama you added: make the way you are looking its starting view.
    var keepView = hudButton('scene-preview-keep hidden', 'Keep this view', 'Start this panorama looking this way');
    var fullBtn = hudButton('scene-preview-icon scene-preview-full', '', 'Show the scene over the whole window');
    fullBtn.innerHTML = EXPAND_SVG;
    hud.appendChild(hudText);
    hud.appendChild(buttons);

    // The full window's top: a close button on the left; on the right the
    // scenes, one click each, and the scene light under them (the same
    // setting as Settings → Video → Scene light, out of reach from here).
    var closeBtn = hudButton('scene-preview-icon scene-preview-close hidden', '', 'Back to Settings', stage);
    closeBtn.innerHTML = CLOSE_SVG;
    var side = document.createElement('div');
    side.className = 'scene-preview-side hidden';
    side.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    var pickHost = document.createElement('div');
    pickHost.className = 'scene-preview-scenes';
    var lightHost = document.createElement('div');
    lightHost.className = 'scene-preview-light';
    side.appendChild(pickHost);
    side.appendChild(lightHost);
    var lightView = renderSceneLight(lightHost, { compact: true });
    var picker = null;   // built the first time the full window opens

    stage.appendChild(note);
    stage.appendChild(hud);
    stage.appendChild(side);
    el.appendChild(stage);

    // The name, what is in it, and what it costs.
    var info = document.createElement('div');
    info.className = 'scene-preview-info hidden';
    var nameEl = document.createElement('p');
    nameEl.className = 'scene-preview-name';
    var blurbEl = document.createElement('p');
    blurbEl.className = 'scene-preview-blurb';
    var costEl = document.createElement('dl');
    costEl.className = 'scene-preview-cost';
    function costRow(cls, label) {
      var row = document.createElement('div');
      row.className = cls;
      var dt = document.createElement('dt');
      dt.textContent = label;
      var dd = document.createElement('dd');
      row.appendChild(dt);
      row.appendChild(dd);
      costEl.appendChild(row);
      return { row: row, dd: dd };
    }
    var upRow = costRow('scene-cost-upload', 'Upload in a call');
    var devRow = costRow('scene-cost-device', 'On this device');
    var liveRow = costRow('scene-cost-live hidden', 'In your call now');
    info.appendChild(nameEl);
    info.appendChild(blurbEl);
    info.appendChild(costEl);
    el.appendChild(info);

    var canvas = null, gl = null, prog = null, progId = null;
    var raf = 0, loadToken = 0, lastDraw = 0, t0 = 0, lastInfo = 0;
    var visible = false, destroyed = false, failed = '';
    var view = null, full = false, placeholder = null, prevFocus = null;
    // The cost on this device: one redraw at a call's size, every so often.
    var probe = null, gpuMs = null, cpuMs = null, lastProbe = 0, samples = [], soft = false;
    var px = new Uint8Array(4);

    var orbit = attachOrbit(stage, {
      keys: true,
      // A finger turns it too: sideways in the card, where up and down is the
      // page's scroll (touch-action: pan-y), every way in the full window.
      touch: true,
      ignore: '.scene-preview-btn, .scene-preview-side',
      enabled: function () { return !!prog; },
      onChange: function (v) {
        view = v;
        var sc = VideoScenes.byId(sceneId());
        keepView.classList.toggle('hidden', !(v && sc && sc.custom && sc.kind === 'panorama'));
      }
    });
    keepView.addEventListener('click', function () {
      var id = sceneId(), sc = VideoScenes.byId(id);
      if (!view || !sc || !sc.custom) return;
      var o = sc.meta.options || {};
      var deg = 180 / Math.PI;
      // The engine's turn and the panorama's own yaw and pitch run opposite
      // ways (checked by drawing both: unit-custom-scenes.spec.js).
      updateCustomScene(id, { options: {
        yaw: Math.round(((o.yaw || 0) - view.yaw * deg) * 10) / 10,
        pitch: Math.max(-30, Math.min(30, Math.round(((o.pitch || 0) - view.pitch * deg) * 10) / 10))
      } }).then(function () {
        orbit.reset(false);
        // Built again from the stored options.
        try { if (prog) prog.dispose(); } catch (e) { /* lost */ }
        prog = null; progId = null;
        refresh();
      });
    });
    fullBtn.addEventListener('click', function () { setFull(true); });
    closeBtn.addEventListener('click', function () { setFull(false); });

    function sceneId() {
      var m = readMode();
      return m.indexOf('preset:') === 0 ? VideoScenes.resolveId(m.slice(7)) : null;
    }
    function say(text) {
      note.textContent = text || '';
      note.classList.toggle('hidden', !text);
    }

    function freeProbe() {
      if (probe && gl) {
        try { gl.deleteFramebuffer(probe.fb); gl.deleteTexture(probe.tex); } catch (e) { /* lost */ }
      }
      probe = null;
    }
    function resetCost() { gpuMs = cpuMs = null; samples = []; lastProbe = 0; }

    function release() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      loadToken++;
      freeProbe();
      if (gl) {
        try { if (prog) prog.dispose(); } catch (e) { /* lost */ }
        VideoScenes.releaseContext(gl);
        try { var lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); } catch (e) { /* lost */ }
      }
      if (canvas) { canvas.width = canvas.height = 0; if (canvas.parentNode) canvas.parentNode.removeChild(canvas); }
      canvas = gl = prog = null;
      progId = null;
    }

    // The canvas follows the stage: 16:9 in the card, the window's own shape
    // (and its pixels, up to a cap) in the full window.
    function fit() {
      if (!canvas) return;
      var r = stage.getBoundingClientRect();
      var dpr = Math.min(window.devicePixelRatio || 1, full ? 2 : 1.5);
      var w, h;
      if (full) {
        w = Math.max(2, r.width * dpr); h = Math.max(2, r.height * dpr);
        var k = Math.min(1, PREVIEW_FULL_LONG / Math.max(w, h));
        w = Math.round(w * k); h = Math.round(h * k);
      } else {
        w = Math.max(2, Math.round(Math.min(PREVIEW_MAX_W, (r.width || 480) * dpr)));
        h = Math.round(w * 9 / 16);
      }
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    }

    function open() {
      canvas = document.createElement('canvas');
      canvas.className = 'scene-preview-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      try { gl = canvas.getContext('webgl2', { alpha: false, antialias: false }); } catch (e) { gl = null; }
      if (!gl) { failed = 'Couldn’t draw the preview on this device.'; canvas = null; return false; }
      // Compiling a scene on a software GPU freezes the page for seconds; the
      // thumbnails make the same call, and the same test hook lifts it.
      if (!window.__voxalThumbsOnSoftwareGL && VideoScenes.isSoftwareGL(gl)) {
        failed = 'The preview needs graphics acceleration, which this device doesn’t have.';
        release();
        return false;
      }
      stage.insertBefore(canvas, stage.firstChild);
      fit();
      soft = softwareScenes(gl);
      var mine = canvas;
      canvas.addEventListener('webglcontextlost', function (e) {
        e.preventDefault();
        // Our own release() loses the context too, and the event arrives after
        // a newer canvas may already stand in this one's place.
        if (!destroyed && mine === canvas) { release(); failed = 'The preview was interrupted. Open Settings again to restart it.'; refresh(); }
      });
      t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      return true;
    }

    // A neutral light and nobody in front of it: the subject box is put below
    // the picture, small, so there is no shadow or light wrap to explain.
    var look = VideoScenes.defaultLook();
    look.cx = 0.5; look.cy = 3; look.sx = 0.01; look.sy = 0.01;
    function previewLook() {
      look.dirX = 0.6;
      // The scene light chosen in Settings, or a neutral day for 'match my room'
      // (there is no camera here to match).
      var L = sceneLight();
      look.exposure = L ? L.exposure : 1;
      look.tint = L ? L.tint.slice() : [1, 1, 1];
      return look;
    }

    function load(id) {
      var token = ++loadToken;
      VideoScenes.createRenderer(gl, id, { quality: 'preview', mobile: IS_MOBILE }).then(function (p) {
        if (destroyed || token !== loadToken || !gl) { try { p.dispose(); } catch (e) { /* lost */ } return; }
        // The old scene keeps being drawn until the new one is ready.
        try { if (prog) prog.dispose(); } catch (e) { /* lost */ }
        prog = p; progId = id;
        resetCost();
        lastProbe = performance.now();   // the first redraws warm caches: not a measurement
        say('');
        hud.classList.remove('hidden');
        paintInfo();
        if (!raf) raf = requestAnimationFrame(frame);
      }, function () {
        if (destroyed || token !== loadToken) return;
        release();
        failed = 'Couldn’t draw the preview on this device.';
        refresh();
      });
    }

    // One redraw of the scene at the size a 720p call draws it, into a buffer
    // of its own, timed by waiting for it: gl.finish() first (nothing else of
    // the preview's is still in flight), then the redraw and a one-pixel read.
    // An upper bound — the issuing is included — and a median of the last
    // few. Not the GPU's timer query: on ANGLE over Metal it also counted the
    // preview's own full-window frame (11 ms for a redraw a fence puts at 1).
    // Three redraws back to back, the fastest kept: a GPU that idles between
    // the preview's light frames clocks down, and the first redraw of a burst
    // paid for that (15 ms against 5 on an M5) — a call keeps it busy.
    var PROBE_BURST = 3;
    function measure(time) {
      var sc = VideoScenes.byId(progId);
      var size = sceneBufferSize(PREVIEW_CALL_SIZE[0], PREVIEW_CALL_SIZE[1],
                                 sceneScaleLadder(Math.max(PREVIEW_CALL_SIZE[0], PREVIEW_CALL_SIZE[1]), null, soft)[0],
                                 sc, prog.engine, soft);
      if (!probe || probe.w !== size[0] || probe.h !== size[1]) {
        freeProbe();
        var tex = texture(gl, size[0], size[1], gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
        probe = { tex: tex, fb: framebuffer(gl, tex), w: size[0], h: size[1] };
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      var lk = previewLook(probe.w, probe.h);
      var frameInfo = { jitter: [0, 0], detail: PREVIEW_CALL_SIZE[1] };
      var best = Infinity;
      for (var i = 0; i < PROBE_BURST; i++) {
        try { gl.finish(); } catch (e) { /* lost */ }
        var c0 = performance.now();
        prog.draw(probe.fb, probe.w, probe.h, time, lk, frameInfo, view);
        var c1 = performance.now();
        gl.bindFramebuffer(gl.FRAMEBUFFER, probe.fb);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        var ms = performance.now() - c0;
        if (ms < best) { best = ms; cpuMs = c1 - c0; }
      }
      samples.push(best);
      if (samples.length > 5) samples.shift();
      var sorted = samples.slice().sort(function (a, b) { return a - b; });
      gpuMs = sorted[sorted.length >> 1];
    }

    function frame(now) {
      raf = 0;
      if (destroyed || !gl || !prog || !visible) return;
      raf = requestAnimationFrame(frame);
      if (now - lastDraw < 1000 / (soft ? PREVIEW_SOFT_FPS : full ? PREVIEW_FULL_FPS : PREVIEW_FPS)) return;
      lastDraw = now;
      var w = canvas.width, h = canvas.height;
      var t = VideoScenes.THUMB_TIME + (now - t0) / 1000;
      prog.draw(null, w, h, t, previewLook(w, h), null, view);
      // The probe is three more redraws plus a gl.finish(): on a software GPU
      // that is seconds of frozen page, for a number nobody is shown.
      if (!soft && now - lastProbe >= PREVIEW_PROBE_MS) {
        lastProbe = now;
        try { measure(t); } catch (e) { /* the preview carries on unmeasured */ }
      }
      if (now - lastInfo >= PREVIEW_INFO_MS) paintInfo();
    }

    // The words under the picture, from what is known now.
    function liveText(sc) {
      var parts = [];
      var st = sceneStats();
      if (st && st.id === sc.id) {
        var drawn = 'drawn at ' + st.buffer[0] + '×' + st.buffer[1] + ', ' + st.hz + ' times a second';
        if (st.gpuMs != null) drawn += ', ' + fmtMs(st.gpuMs) + ' ms of graphics time each';
        else if (st.cpuMs != null) drawn += ', ' + fmtMs(st.cpuMs) + ' ms of processor time each';
        if (st.stepped) drawn += ' (stepped down to keep up)';
        parts.push(drawn);
        if (st.fps) parts.push('camera at ' + Math.round(st.fps) + ' fps');
      }
      var lv;
      try { lv = opts.live ? opts.live() : null; } catch (e) { lv = null; }
      if (lv && lv.sendingBps != null) parts.push('your camera is sending ' + fmtBps(lv.sendingBps));
      return parts.join('; ');
    }
    function paintInfo() {
      lastInfo = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      var id = sceneId(), sc = id && VideoScenes.byId(id);
      info.classList.toggle('hidden', !sc);
      title.classList.toggle('hidden', !(sc && full));
      if (!sc) return;
      nameEl.textContent = sc.name || sc.label;
      blurbEl.textContent = sc.blurb || '';
      titleName.textContent = sc.name || sc.label;
      upRow.dd.textContent = sc.kbps
        ? 'about ' + sc.kbps[0] + ' kb/s while you move, ' + sc.kbps[1] + ' kb/s while you hold still'
        : sc.custom ? 'not measured: it depends on your file' : 'not measured yet';
      var hz = (sc.hz || SCENE_HZ)[0];
      var size = sceneBufferSize(PREVIEW_CALL_SIZE[0], PREVIEW_CALL_SIZE[1],
                                 sceneScaleLadder(Math.max(PREVIEW_CALL_SIZE[0], PREVIEW_CALL_SIZE[1]), null, soft)[0],
                                 sc, prog ? prog.engine : 'three', soft);
      var dev;
      if (progId === id && gpuMs != null) {
        dev = fmtMs(gpuMs) + ' ms of graphics time per redraw at ' + size[0] + '×' + size[1] +
              ', redrawn ' + hz + ' times a second in a call: ' + fmtShare(gpuMs, hz) + ' of the graphics processor';
        if (cpuMs != null) dev += '; ' + fmtMs(cpuMs) + ' ms of it on the main processor';
        titleCost.textContent = fmtMs(gpuMs) + ' ms a redraw here' + (sc.kbps ? ' · about ' + sc.kbps[0] + ' kb/s up' : '');
      } else {
        dev = progId === id ? (soft ? 'not measured: this device draws scenes in software' : 'measuring…') : failed ? 'not measured: the preview could not be drawn' : 'measured while the preview is drawn';
        titleCost.textContent = sc.kbps ? 'about ' + sc.kbps[0] + ' kb/s up' : '';
      }
      devRow.dd.textContent = dev;
      var live = liveText(sc);
      liveRow.dd.textContent = live;
      liveRow.row.classList.toggle('hidden', !live);
    }

    // --- the full window ---------------------------------------------------
    function onFullKey(e) {
      if (e.key !== 'Escape') return;
      // Before the settings modal hears it: Escape closes the picture first.
      e.preventDefault();
      e.stopPropagation();
      setFull(false);
    }
    function setFull(on) {
      on = !!on;
      if (on === full || destroyed) return;
      if (on && !sceneId()) return;
      full = on;
      if (on) {
        // Out of the card and onto the page: a settings modal may be
        // transformed or clipped, and a fixed box inside it would be too.
        prevFocus = document.activeElement;
        placeholder = document.createElement('div');
        placeholder.className = 'scene-preview-placeholder';
        el.insertBefore(placeholder, stage);
        document.body.appendChild(stage);
        stage.classList.add('is-full');
        document.documentElement.classList.add('scene-preview-open');
        document.addEventListener('keydown', onFullKey, true);
        window.addEventListener('resize', fit);
        try { stage.focus({ preventScroll: true }); } catch (e) { stage.focus(); }
      } else {
        stage.classList.remove('is-full');
        if (placeholder && placeholder.parentNode) placeholder.parentNode.replaceChild(stage, placeholder);
        else el.insertBefore(stage, info);
        placeholder = null;
        document.documentElement.classList.remove('scene-preview-open');
        document.removeEventListener('keydown', onFullKey, true);
        window.removeEventListener('resize', fit);
        try { if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); } catch (e) { /* gone */ }
        prevFocus = null;
      }
      if (on && !picker) {
        picker = renderPicker(pickHost, {
          scenesOnly: true,
          onPick: function (mode) {
            if (opts.onPick) opts.onPick(mode);
            else writeMode(mode);
          }
        });
      }
      if (picker) picker.sync();
      fullBtn.classList.toggle('hidden', on);
      closeBtn.classList.toggle('hidden', !on);
      side.classList.toggle('hidden', !on);
      hint.textContent = hintText();
      fit();
      paintInfo();
      setVisible(true);
    }

    // Level-triggered, like the rest of the settings controls: work out from
    // what is true now whether a scene should be running.
    function refresh() {
      if (destroyed) return;
      var id = sceneId();
      var want = !!id && visible && !failed;
      paintInfo();
      if (picker) picker.sync();
      if (!id) {
        if (full) setFull(false);
        release();
        hud.classList.add('hidden');
        orbit.reset(false);
        say('Pick one of the animated scenes above to preview it here.');
        return;
      }
      if (failed) { release(); hud.classList.add('hidden'); say(failed); return; }
      if (!want) {
        // Out of sight: stop drawing, hand the GPU context back.
        release();
        hud.classList.add('hidden');
        return;
      }
      if (!gl && !open()) { hud.classList.add('hidden'); say(failed); return; }
      if (progId !== id) {
        if (!prog) say('Loading the scene…');
        load(id);
      } else if (!raf) {
        raf = requestAnimationFrame(frame);
      }
    }

    // On screen = the observer says so (or the picture fills the window) AND
    // the page is not in a background tab.
    var inView = true, io = null;
    function setVisible(force) {
      var v = (full || inView) && document.visibilityState !== 'hidden';
      if (v === visible && force !== true) return;
      var was = visible;
      visible = v;
      // Coming back is a fresh start: whatever stopped it last time may not hold.
      if (v && !was) failed = '';
      refresh();
    }
    if (typeof IntersectionObserver === 'function') {
      inView = false;
      io = new IntersectionObserver(function (entries) {
        inView = entries.some(function (e) { return e.isIntersecting; });
        setVisible();
      });
      io.observe(el);
    }
    visible = inView && document.visibilityState !== 'hidden';
    hint.textContent = hintText();
    document.addEventListener('visibilitychange', setVisible);
    var offMode = onModeWritten(function () { refresh(); });
    function onStorage(e) { if (e.key === STORAGE_KEY) refresh(); }
    window.addEventListener('storage', onStorage);

    refresh();

    return {
      sync: refresh,
      orbit: orbit,
      setFull: setFull,
      isFull: function () { return full; },
      // What the info line was built from: { gpuMs, cpuMs, timer } (tests).
      cost: function () { return { gpuMs: gpuMs, cpuMs: cpuMs, probe: probe ? [probe.w, probe.h] : null }; },
      // Test hook: n probes now, back to back; the samples they took.
      measureNow: function (n) {
        if (!prog || !gl) return null;
        var out = [];
        for (var i = 0; i < (n || 5); i++) {
          measure(VideoScenes.THUMB_TIME);
          out.push(samples[samples.length - 1]);
        }
        return out;
      },
      destroy: function () {
        if (full) setFull(false);
        destroyed = true;
        release();
        if (io) io.disconnect();
        document.removeEventListener('visibilitychange', setVisible);
        window.removeEventListener('storage', onStorage);
        offMode();
        orbit.destroy();
        if (lightView) lightView.destroy();
        if (pickHost._offCustomScenes) pickHost._offCustomScenes();
        el.innerHTML = '';
        el.classList.remove('scene-preview');
      }
    };
  }

  // What the picker says when a scene cannot be added (addCustomScene()).
  function sceneErrorText(e) {
    switch (e && e.code) {
      case 'not-panorama': return 'That picture is not a 360° panorama: it should be twice as wide as it is tall. For a flat picture, use “Use my own image”.';
      case 'not-glb': return 'That file is not a 3D model Voxal can read: export it as glTF binary (.glb).';
      case 'too-big': return 'That model is over 64 MB: export it lighter (fewer polygons, smaller textures).';
      case 'full': return 'You already have ' + VideoScenes.CUSTOM_MAX + ' scenes of your own: remove one first.';
      case 'draw-failed': return 'This device could not draw that file. Compressed models (Draco, Meshopt, KTX2) are not supported.';
      default: return 'Could not add that file as a scene.';
    }
  }

  var CUBE_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
    'stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 7.5v9L12 21l8-4.5v-9z"/>' +
    '<path d="M4 7.5 12 12l8-4.5M12 12v9"/></svg>';

  // --- a tooltip that also works on a phone ---------------------------------
  //
  // A `title` is a hover, and a phone has none. attachTip() shows one small
  // card for the page: after a beat of hover, on keyboard focus, or on a
  // touch screen after a long press — whose click is then swallowed, so a
  // press that asked "what is this?" does not also do it.
  var TIP_HOVER_MS = 400, TIP_PRESS_MS = 450, TIP_SLOP = 10, TIP_SHOW_MS = 6000;
  var _tipEl = null, _tipFor = null, _tipTimer = 0;
  function tipEl() {
    if (_tipEl) return _tipEl;
    _tipEl = document.createElement('div');
    _tipEl.className = 've-tip hidden';
    _tipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(_tipEl);
    document.addEventListener('pointerdown', function (e) {
      if (_tipFor && !_tipFor.contains(e.target)) hideTip();
    }, true);
    window.addEventListener('scroll', function () { hideTip(); }, true);
    return _tipEl;
  }
  function hideTip(anchor) {
    if (anchor && anchor !== _tipFor) return;
    clearTimeout(_tipTimer);
    _tipTimer = 0;
    if (_tipEl) _tipEl.classList.add('hidden');
    _tipFor = null;
  }
  function showTip(anchor, text) {
    if (!text || !anchor.isConnected) return;
    var t = tipEl();
    t.textContent = text;
    t.classList.remove('hidden');
    _tipFor = anchor;
    // Above the anchor, inside the window; below it when there is no room.
    var r = anchor.getBoundingClientRect(), w = t.offsetWidth, h = t.offsetHeight;
    var x = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    var y = r.top - h - 8;
    if (y < 8) y = Math.min(window.innerHeight - h - 8, r.bottom + 8);
    t.style.left = Math.round(x) + 'px';
    t.style.top = Math.round(y) + 'px';
    clearTimeout(_tipTimer);
    _tipTimer = setTimeout(function () { hideTip(anchor); }, TIP_SHOW_MS);
  }
  // text: a string, or a function returning one (read each time it shows).
  // opts.click: a click (a tap) shows and hides it too — for an (i) that
  // does nothing else.
  function attachTip(el, text, opts) {
    var get = typeof text === 'function' ? text : function () { return text; };
    var hover = 0, press = null, swallow = false;
    function txt() { try { return get() || ''; } catch (e) { return ''; } }
    // The card replaces the browser's own: two at once would say it twice.
    el.removeAttribute('title');
    if (typeof text === 'string') el.setAttribute('aria-description', text);
    function endPress() { if (press) { clearTimeout(press.timer); press = null; } }
    el.addEventListener('pointerenter', function (e) {
      if (e.pointerType !== 'mouse') return;
      clearTimeout(hover);
      hover = setTimeout(function () { showTip(el, txt()); }, TIP_HOVER_MS);
    });
    el.addEventListener('pointerleave', function (e) {
      if (e.pointerType !== 'mouse') return;
      clearTimeout(hover);
      hideTip(el);
    });
    el.addEventListener('focus', function () {
      try { if (el.matches(':focus-visible')) showTip(el, txt()); } catch (e) { /* no :focus-visible */ }
    });
    el.addEventListener('blur', function () { hideTip(el); });
    el.addEventListener('pointerdown', function (e) {
      clearTimeout(hover);
      endPress();
      if (e.pointerType === 'mouse') { hideTip(el); return; }
      press = { x: e.clientX, y: e.clientY, timer: setTimeout(function () {
        press = null;
        swallow = true;
        showTip(el, txt());
      }, TIP_PRESS_MS) };
    });
    el.addEventListener('pointermove', function (e) {
      if (press && (Math.abs(e.clientX - press.x) > TIP_SLOP || Math.abs(e.clientY - press.y) > TIP_SLOP)) endPress();
    });
    el.addEventListener('pointerup', function () {
      endPress();
      // The click a long press ends with, if the browser sends one at all.
      if (swallow) setTimeout(function () { swallow = false; }, 400);
    });
    el.addEventListener('pointercancel', endPress);
    el.addEventListener('click', function (e) {
      if (!swallow) return;
      swallow = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
    // The platform's own long-press menu would land on top of the card.
    el.addEventListener('contextmenu', function (e) { if (swallow || press) e.preventDefault(); });
    if (opts && opts.click) {
      el.addEventListener('click', function () {
        clearTimeout(hover);
        if (_tipFor === el) hideTip(el);
        else showTip(el, txt());
      });
    }
  }

  // The picture a scene chip wears: its preview over the swatch (a scene of
  // your own has its thumbnail in the swatch already).
  function sceneChipImage(sc) {
    return sc.thumb ? 'url("' + sc.thumb + '"), ' + sc.swatch : sc.swatch;
  }

  // A chip inside a closed popover or an unopened settings card is not painted,
  // so its background is not fetched until the first time it is shown — and the
  // first opening then shows the swatches while the pictures arrive. Fetch them
  // as soon as a picker exists instead, once per page, and keep them referenced
  // so the cache holds them.
  var _thumbsPreloaded = null;
  function preloadSceneThumbs() {
    if (_thumbsPreloaded || typeof Image !== 'function') return;
    _thumbsPreloaded = PRESETS.map(function (p) {
      if (!p.thumb) return null;
      var img = new Image();
      img.decoding = 'async';
      img.src = p.thumb;
      return img;
    });
  }

  // What a scene chip says on hover or a long press: what it is, then when it
  // looks best and what it costs this device to draw.
  function sceneTip(sc) {
    var lines = [(sc.name || sc.label) + ' — ' + sc.blurb];
    if (sc.best) lines.push('Best for: ' + sc.best);
    if (sc.load) lines.push('Performance: ' + sc.load);
    return lines.join('\n');
  }

  // opts: { onPick(mode), onError(text), allowCustom (default true),
  //         addScene (default true: the chip that adds a 360° photo or a 3D model),
  //         scenesOnly (the scenes and nothing else: the preview's full window) }
  function renderPicker(el, opts) {
    if (!el) return null;
    opts = opts || {};
    el.innerHTML = '';
    el.classList.add('bg-picker');
    el.setAttribute('role', 'radiogroup');
    el.setAttribute('aria-label', 'Background');

    var chips = [];
    // The scenes alone (the preview's full window): no "none", no blur, no
    // flat picture, nothing to add.
    var scenesOnly = !!opts.scenesOnly;

    if (!scenesOnly) {
      var none = chip('bg-chip-none', 'No background effect', 'off');
      none.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/>' +
        '<line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/></svg>';
      chips.push(none);

      var blur = chip('bg-chip-blur', 'Blur my background', 'blur');
      blur.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 8h16"/><path d="M4 12h16"/>' +
        '<path d="M4 16h16"/></svg>';
      chips.push(blur);
    }

    // The scenes. Each chip shows its preview picture (a small JPEG shipped
    // with the app, src/assets/scenes/, rendered from the scene's own shader by
    // scripts/scene-preview.mjs), with the gradient swatch behind it for the
    // moment before it has loaded.
    preloadSceneThumbs();
    PRESETS.forEach(function (p) {
      var c = chip('bg-chip-image bg-chip-scene', p.name || p.label, 'preset:' + p.id);
      c.dataset.scene = p.id;
      c.style.backgroundImage = sceneChipImage(p);
      attachTip(c, function () { return sceneTip(p); });
      chips.push(c);
    });

    // The chip that adds a scene of your own, and the input behind it.
    var addScene = null, sceneInput = null;
    if (opts.addScene !== false && !scenesOnly) {
      addScene = document.createElement('button');
      addScene.type = 'button';
      addScene.className = 'bg-chip bg-chip-add-scene';
      addScene.setAttribute('aria-label', 'Add a scene: a 360° photo or a 3D model (.glb)');
      addScene.innerHTML = CUBE_SVG;
      attachTip(addScene, 'Add a scene of your own: a 360° photo (twice as wide as it is tall) ' +
        'or a 3D model (.glb). It stays on this device.');
      sceneInput = document.createElement('input');
      sceneInput.type = 'file';
      sceneInput.accept = '.glb,model/gltf-binary,image/jpeg,image/png,image/webp';
      sceneInput.className = 'bg-file-input bg-scene-input';
    }

    var custom = null, clearBtn = null, fileInput = null;
    if (opts.allowCustom !== false && !scenesOnly) {
      custom = chip('bg-chip-custom', 'Use my own image', 'custom');
      custom.innerHTML = '<span class="bg-chip-plus" aria-hidden="true">+</span>';
      chips.push(custom);
      // What the "+" can do, and where the rest is.
      attachTip(custom, function () {
        if (hasCustom) return 'Your own picture, as a still background. ✕ removes it.';
        return 'Use a photo of your own as a still background (JPEG, PNG or WebP). ' +
          (addScene ? 'For a 360° photo or a 3D model, use the cube.'
                    : 'For a 360° photo or a 3D model, add it in Settings → Video → Background.');
      });

      clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'bg-chip-clear hidden';
      clearBtn.title = 'Remove my image';
      clearBtn.setAttribute('aria-label', 'Remove my image');
      clearBtn.textContent = '✕';

      fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = 'image/*';
      // Visually hidden rather than display:none — WKWebView will not open a
      // picker for an input that is not rendered.
      fileInput.className = 'bg-file-input';
    }

    chips.forEach(function (c) {
      if (c !== custom) { el.appendChild(c); return; }
      // The clear badge is positioned against this wrapper, not the picker: in
      // the settings card the row is much wider than its chips, and anchoring
      // to the row would strand the ✕ at the far right.
      var wrap = document.createElement('span');
      wrap.className = 'bg-chip-wrap';
      wrap.appendChild(c);
      if (clearBtn) wrap.appendChild(clearBtn);
      el.appendChild(wrap);
    });
    if (fileInput) el.appendChild(fileInput);

    // Scenes people added (VideoScenes.customScenes()), after the built-in
    // ones, each with a ✕ that removes it, then the chip that adds one. Built
    // again whenever the list changes, here or in another window.
    var customChips = [], customWraps = [];
    var customAnchor = custom ? custom.parentNode : (fileInput || null);
    if (addScene) el.insertBefore(addScene, customAnchor);
    if (sceneInput) el.appendChild(sceneInput);
    function allChips() { return chips.concat(customChips); }
    function renderCustomScenes() {
      customWraps.forEach(function (w) { if (w.parentNode) w.parentNode.removeChild(w); });
      customWraps = [];
      customChips = [];
      VideoScenes.customScenes().forEach(function (m) {
        var sc = VideoScenes.byId(m.id);
        var c = chip('bg-chip-image bg-chip-scene bg-chip-own', m.name, 'preset:' + m.id);
        c.dataset.scene = m.id;
        c.style.backgroundImage = sceneChipImage(sc);
        attachTip(c, function () { return sceneTip(sc); });
        var x = document.createElement('button');
        x.type = 'button';
        x.className = 'bg-chip-clear';
        x.title = 'Remove ' + m.name;
        x.setAttribute('aria-label', x.title);
        x.textContent = '✕';
        x.addEventListener('click', function (ev) {
          ev.stopPropagation();
          var was = readMode() === 'preset:' + m.id;
          removeCustomScene(m.id).then(function () { if (was) pick('blur'); });
        });
        c.addEventListener('click', function () { pick(c.dataset.mode); });
        var wrap = document.createElement('span');
        wrap.className = 'bg-chip-wrap';
        wrap.appendChild(c);
        wrap.appendChild(x);
        el.insertBefore(wrap, addScene || customAnchor);
        customChips.push(c);
        customWraps.push(wrap);
      });
    }
    renderCustomScenes();
    if (el._offCustomScenes) el._offCustomScenes();
    el._offCustomScenes = VideoScenes.onCustomChange(function () { renderCustomScenes(); sync(); });

    if (addScene) {
      addScene.addEventListener('click', function () {
        // Synchronously, as for the image: a file dialog opens only inside the
        // user's gesture.
        sceneInput.click();
      });
      sceneInput.addEventListener('change', function () {
        var file = sceneInput.files && sceneInput.files[0];
        sceneInput.value = '';
        if (!file) return;
        addScene.classList.add('is-busy');
        addCustomScene(file).then(function (meta) {
          addScene.classList.remove('is-busy');
          pick('preset:' + meta.id);
        }, function (e) {
          addScene.classList.remove('is-busy');
          if (opts.onError) opts.onError(sceneErrorText(e));
        });
      });
    }

    // Whether a custom image is stored, kept as a plain flag rather than read
    // from IndexedDB at click time. See the click handler: the read is async,
    // and an async hop before input.click() loses the user activation, which is
    // why the "+" chip silently did nothing on iOS and Android.
    var hasCustom = false;

    function paintCustom() {
      if (!custom) return Promise.resolve();
      return getCustomImage().then(function (blob) {
        hasCustom = !!blob;
        if (blob) {
          if (custom._url) URL.revokeObjectURL(custom._url);
          custom._url = URL.createObjectURL(blob);
          custom.style.backgroundImage = 'url("' + custom._url + '")';
          custom.classList.add('bg-chip-image');
          custom.innerHTML = '';
          if (clearBtn) clearBtn.classList.remove('hidden');
        } else {
          if (custom._url) { URL.revokeObjectURL(custom._url); custom._url = null; }
          custom.style.backgroundImage = '';
          custom.classList.remove('bg-chip-image');
          custom.innerHTML = '<span class="bg-chip-plus" aria-hidden="true">+</span>';
          if (clearBtn) clearBtn.classList.add('hidden');
        }
        return !!blob;
      });
    }

    function sync(mode) {
      mode = normalizeMode(mode === undefined ? readMode() : mode);
      allChips().forEach(function (c) {
        var on = c.dataset.mode === mode;
        c.setAttribute('aria-checked', on ? 'true' : 'false');
        c.classList.toggle('is-active', on);
        c.tabIndex = on ? 0 : -1;
      });
      if (!allChips().some(function (c) { return c.dataset.mode === mode; }) && allChips()[0]) allChips()[0].tabIndex = 0;
    }

    function pick(mode) {
      sync(mode);
      if (opts.onPick) opts.onPick(mode);
    }

    chips.forEach(function (c) {
      c.addEventListener('click', function () {
        var mode = c.dataset.mode;
        if (mode === 'custom' && !hasCustom) {
          // Synchronous, deliberately: a file picker only opens while the
          // browser still considers itself inside a user gesture, and even one
          // resolved promise in between is enough to lose that on WebKit.
          fileInput.click();
          return;
        }
        pick(mode);
      });
    });

    if (fileInput) {
      fileInput.addEventListener('change', function () {
        var file = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        if (!file) return;
        custom.classList.add('is-busy');
        setCustomImage(file).then(function () {
          custom.classList.remove('is-busy');
          return paintCustom();
        }).then(function () {
          pick('custom');
        }).catch(function () {
          custom.classList.remove('is-busy');
          if (opts.onError) opts.onError('Could not use that image');
        });
      });
    }

    if (clearBtn) {
      clearBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        hasCustom = false;
        clearCustomImage().then(paintCustom).then(function () {
          if (readMode() === 'custom') pick('blur');
        });
      });
    }

    paintCustom().then(function () { sync(); });

    return { sync: sync, refreshCustom: paintCustom, element: el };
  }

  // --- the sliders ----------------------------------------------------------
  //
  // One definition, rendered into the in-page settings modal and the desktop
  // preferences window alike — the same bargain renderPicker() strikes, for the
  // same reason. settings.html has no capture pipeline, so there they are
  // write-only: they store the value and the main window's `storage` listener
  // applies it.
  //
  // Blur strength and edge sharpness are the same control with different
  // arithmetic behind it, so they are built by the same function and styled by
  // the same rules. The class prefix differs so the two can be told apart in
  // CSS and in a test.
  function renderSlider(el, cfg) {
    if (!el) return null;
    el.innerHTML = '';
    el.classList.add(cfg.cls);

    var slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '1';
    slider.className = cfg.cls + '-slider';
    slider.setAttribute('aria-label', cfg.ariaLabel);

    var out = document.createElement('output');
    out.className = cfg.cls + '-value';

    var row = document.createElement('div');
    row.className = cfg.cls + '-row';
    row.appendChild(slider);
    row.appendChild(out);
    el.appendChild(row);

    function paint(v) {
      out.textContent = cfg.label(v);
      slider.setAttribute('aria-valuetext', cfg.label(v));
    }

    function sync(v) {
      v = (v === undefined || v === null) ? cfg.read() : cfg.clamp(v);
      slider.value = String(cfg.toSlider(v));
      paint(v);
    }

    slider.addEventListener('input', function () {
      var v = cfg.fromSlider(slider.value);
      paint(v);
      if (cfg.onChange) cfg.onChange(v);
      else cfg.apply(v);
    });

    sync();
    return { sync: sync, element: el, slider: slider };
  }

  function renderStrength(el, opts) {
    opts = opts || {};
    return renderSlider(el, {
      cls: 'blur-strength',
      ariaLabel: 'Background blur strength',
      read: readStrength,
      clamp: clampStrength,
      toSlider: sliderFromStrength,
      fromSlider: strengthFromSlider,
      label: strengthLabel,
      onChange: opts.onChange,
      apply: setStrength
    });
  }

  function renderSharpness(el, opts) {
    opts = opts || {};
    return renderSlider(el, {
      cls: 'edge-sharpness',
      ariaLabel: 'Cut-out edge sharpness',
      read: readSharpness,
      clamp: clampSharpness,
      toSlider: sliderFromSharpness,
      fromSlider: sharpnessFromSlider,
      label: sharpnessLabel,
      onChange: opts.onChange,
      apply: setSharpness
    });
  }

  // --- the accuracy picker --------------------------------------------------
  //
  // A segmented control rather than a slider: there are three rungs, they are
  // not a continuum, and each one is a different bargain between how well the
  // cut-out tracks a moving head and how much of the device it costs.
  function renderQuality(el, opts) {
    if (!el) return null;
    opts = opts || {};
    el.innerHTML = '';
    el.classList.add('fx-seg');
    el.setAttribute('role', 'radiogroup');
    el.setAttribute('aria-label', 'Detection accuracy');

    var buttons = QUALITIES.map(function (q) {
      var b = document.createElement('button');
      b.type = 'button';
      b.dataset.quality = q.id;
      b.textContent = q.label;
      b.title = q.hint;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      el.appendChild(b);
      return b;
    });

    function sync(q) {
      q = normalizeQuality(q === undefined ? readQuality() : q);
      buttons.forEach(function (b) {
        var on = b.dataset.quality === q;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
      });
    }

    buttons.forEach(function (b) {
      b.addEventListener('click', function () {
        var q = b.dataset.quality;
        sync(q);
        if (opts.onChange) opts.onChange(q);
        else setQuality(q);
      });
    });

    sync();
    return { sync: sync, element: el, buttons: buttons };
  }

  // --- the scene light -------------------------------------------------------
  //
  // A select (nine choices do not fit a segmented row on a phone), with a line
  // under it saying what 'clock' and 'screen' amount to right now. Rendered by
  // both documents; a write here reaches the main window's pipeline through
  // the `storage` event (see readSceneLight()), and every control on the page
  // re-syncs from writeSceneLight(). opts: { id, compact (no line) }.
  var SCENE_LIGHT_LABELS = {
    auto: 'Match my room',
    clock: 'Follow the clock',
    screen: 'Follow light / dark mode'
  };
  function sceneLightLabel(m) {
    if (SCENE_LIGHT_LABELS[m]) return SCENE_LIGHT_LABELS[m];
    var L = VideoScenes.LIGHTS.filter(function (l) { return l.id === m; })[0];
    return L ? L.label : m;
  }
  function renderSceneLight(el, opts) {
    if (!el) return null;
    opts = opts || {};
    el.innerHTML = '';
    el.classList.add('scene-light');
    var sel = document.createElement('select');
    sel.className = 'org-select scene-light-select';
    if (opts.id) sel.id = opts.id;
    sel.setAttribute('aria-label', 'Scene light');
    SCENE_LIGHT_MODES.forEach(function (m) {
      var o = document.createElement('option');
      o.value = m;
      o.textContent = sceneLightLabel(m);
      sel.appendChild(o);
    });
    el.appendChild(sel);
    var now = null;
    if (!opts.compact) {
      now = document.createElement('p');
      now.className = 'settings-hint scene-light-now';
      now.setAttribute('aria-live', 'polite');
      el.appendChild(now);
    }
    // Pressed in the full-window preview, a key must not also turn the scene.
    sel.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    sel.addEventListener('keydown', function (e) { e.stopPropagation(); });
    sel.addEventListener('change', function () {
      var m = writeSceneLight(sel.value);
      if (opts.onChange) opts.onChange(m);
    });
    function paintNow(m) {
      if (!now) return;
      var text = '';
      if (m === 'clock') {
        var d = new Date();
        var name = VideoScenes.clockLightName(d.getHours() + d.getMinutes() / 60).split('>').map(sceneLightLabel);
        var hhmm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
        text = 'Now (' + hhmm + '): ' + (name.length > 1 ? 'between ' + name[0].toLowerCase() + ' and ' + name[1].toLowerCase()
                                                            : name[0].toLowerCase()) + '.';
      } else if (m === 'screen') {
        text = screenIsDark() ? 'Now: dark mode, so the evening.' : 'Now: light mode, so the middle of the day.';
      }
      now.textContent = text;
      now.classList.toggle('hidden', !text);
    }
    var view = {
      element: el,
      select: sel,
      sync: function (m) {
        m = normalizeSceneLight(m === undefined ? readSceneLight() : m);
        sel.value = m;
        paintNow(m);
      },
      destroy: function () {
        var i = _sceneLightViews.indexOf(view);
        if (i !== -1) _sceneLightViews.splice(i, 1);
        el.innerHTML = '';
      }
    };
    _sceneLightViews.push(view);
    view.sync();
    return view;
  }

  // --- the low-light toggle -------------------------------------------------

  var _onBackgroundTilt = null;
  function onBackgroundTiltChange(fn) { _onBackgroundTilt = fn; }
  function setBackgroundTilt(on) {
    on = writeBackgroundTilt(on);
    if (_onBackgroundTilt) { try { _onBackgroundTilt(on); } catch (e) { /* ignore */ } }
    return on;
  }
  function renderBackgroundTilt(el, opts) {
    opts = opts || {};
    return renderToggle(el, {
      id: opts.id,
      label: opts.label || 'Move the background with my phone',
      title: opts.title,
      read: readBackgroundTilt,
      onChange: opts.onChange,
      apply: setBackgroundTilt
    });
  }

  function renderFullHD(el, opts) {
    opts = opts || {};
    return renderToggle(el, {
      id: opts.id,
      label: opts.label || 'Full HD video',
      title: opts.title,
      read: readFullHD,
      onChange: opts.onChange,
      apply: setFullHD
    });
  }

  function renderLightAdapt(el, opts) {
    opts = opts || {};
    return renderToggle(el, {
      id: opts.id,
      label: opts.label || 'Adapt the detector to low light',
      title: opts.title,
      read: readLightAdapt,
      onChange: opts.onChange,
      apply: setLightAdapt
    });
  }

  // --- the fixed-camera toggle ----------------------------------------------

  function renderReference(el, opts) {
    opts = opts || {};
    return renderToggle(el, {
      id: opts.id,
      label: opts.label || 'Fixed camera: compare with the empty room',
      title: opts.title,
      read: readReference,
      onChange: opts.onChange,
      apply: setReference
    });
  }

  // --- the keyed-stream toggle ----------------------------------------------

  function renderSubjectOnly(el, opts) {
    opts = opts || {};
    return renderToggle(el, {
      id: opts.id,
      label: opts.label || 'Let others draw my scene',
      title: opts.title,
      read: readSubjectOnly,
      onChange: opts.onChange,
      apply: setSubjectOnly
    });
  }

  // An ON/OFF switch over one boolean preference. cfg: { id, label, title,
  // read(), apply(on), onChange(on) } — onChange, when given, replaces apply
  // (settings.html stores and lets the main window apply).
  function renderToggle(el, opts) {
    if (!el) return null;
    el.innerHTML = '';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toggle-btn';
    btn.setAttribute('role', 'switch');
    // The id is what the row's <label for=...> points at, and the aria-label is
    // the fallback for a caller that renders no label of its own.
    if (opts.id) btn.id = opts.id;
    btn.setAttribute('aria-label', opts.label);
    if (opts.title) btn.title = opts.title;

    function sync(on) {
      on = (on === undefined) ? opts.read() : !!on;
      btn.textContent = on ? 'ON' : 'OFF';
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
      return on;
    }

    btn.addEventListener('click', function () {
      var on = !(btn.getAttribute('aria-checked') === 'true');
      sync(on);
      if (opts.onChange) opts.onChange(on);
      else opts.apply(on);
    });

    el.appendChild(btn);
    sync();
    return { sync: sync, element: el, button: btn };
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    STRENGTH_KEY: STRENGTH_KEY,
    STRENGTH_DEFAULT: STRENGTH_DEFAULT,
    SHARPNESS_KEY: SHARPNESS_KEY,
    SHARPNESS_DEFAULT: SHARPNESS_DEFAULT,
    QUALITY_KEY: QUALITY_KEY,
    QUALITY_DEFAULT: QUALITY_DEFAULT,
    QUALITIES: QUALITIES,
    LIGHT_ADAPT_KEY: LIGHT_ADAPT_KEY,
    FULLHD_KEY: FULLHD_KEY,
    REFERENCE_KEY: REFERENCE_KEY,
    PRESETS: PRESETS,
    SEG_LONG: SEG_LONG,
    segSizeFor: segSizeFor,
    isSupported: isSupported,
    normalizeMode: normalizeMode,
    readMode: readMode,
    writeMode: writeMode,
    warmup: warmup,
    onLoadProgress: onLoadProgress,
    // The MediaPipe vision runtime itself, and where its assets are served
    // from — for face-avatar.js, which tracks faces on the same runtime.
    loadVisionRuntime: loadRuntime,
    // The ON/OFF switch every toggle here is drawn with — face-avatar.js draws
    // its own with it, so the two documents' rows look and behave alike.
    renderToggle: renderToggle,
    visionAssetBase: runtimeBase,
    // Test hook: drives the progress reporter without a 12 MB fetch.
    _reportForTest: report,
    // Test hook: the blur/feather kernel. A pass that does not sum to 1 dims
    // whatever it touches — that was the original "why is the blur grey".
    _gaussianHalfKernel: gaussianHalfKernel,
    // Test hook: the per-iteration strides, and the geometry they come from.
    _blurPlan: blurPlan,
    // Test hooks: the edge profile (pinned at its midpoint against the tuned
    // constants), the segmentation ladders, and the low-light response curve.
    _edgeProfile: edgeProfile,
    _segHzFor: segHzFor,
    _lightPlan: lightPlan,
    _lightConfig: {
      target: LIGHT_TARGET, maxGain: LIGHT_GAIN_MAX,
      sampleMs: LIGHT_SAMPLE_MS, smooth: LIGHT_SMOOTH
    },
    _maskCut: { cut: MASK_CUT, ramp: MASK_CUT_RAMP, read: readMaskCut },
    _edgeConfig: {
      dilate: MASK_DILATE, feather: MASK_FEATHER,
      lo: MASK_EDGE_LO, hi: MASK_EDGE_HI, def: SHARPNESS_DEFAULT
    },
    _blurConfig: {
      long: BLUR_LONG, sigma: BLUR_SIGMA, maxPasses: BLUR_PASSES_MAX,
      min: STRENGTH_MIN, max: STRENGTH_MAX, def: STRENGTH_DEFAULT
    },
    _runtimeBaseForTest: runtimeBase,
    // Test hook: the numbers the scenes' shadow and pacing are built from.
    _sceneConfig: {
      long: SCENE_LONG, hz: SCENE_HZ, softLong: SOFT_LONG,
      shadowReach: SHADOW_REACH, shadowAo: SHADOW_AO, lookSampleMs: LOOK_SAMPLE_MS
    },
    readStrength: readStrength,
    writeStrength: writeStrength,
    setStrength: setStrength,
    strengthFromSlider: strengthFromSlider,
    sliderFromStrength: sliderFromStrength,
    strengthLabel: strengthLabel,
    renderStrength: renderStrength,
    readSharpness: readSharpness,
    writeSharpness: writeSharpness,
    setSharpness: setSharpness,
    sharpnessFromSlider: sharpnessFromSlider,
    sliderFromSharpness: sliderFromSharpness,
    sharpnessLabel: sharpnessLabel,
    renderSharpness: renderSharpness,
    readQuality: readQuality,
    writeQuality: writeQuality,
    setQuality: setQuality,
    normalizeQuality: normalizeQuality,
    qualityLabel: qualityLabel,
    renderQuality: renderQuality,
    BACKGROUND_TILT_KEY: BACKGROUND_TILT_KEY,
    readBackgroundTilt: readBackgroundTilt,
    writeBackgroundTilt: writeBackgroundTilt,
    setBackgroundTilt: setBackgroundTilt,
    onBackgroundTiltChange: onBackgroundTiltChange,
    renderBackgroundTilt: renderBackgroundTilt,
    readFullHD: readFullHD,
    writeFullHD: writeFullHD,
    setFullHD: setFullHD,
    onFullHDChange: onFullHDChange,
    renderFullHD: renderFullHD,
    readLightAdapt: readLightAdapt,
    writeLightAdapt: writeLightAdapt,
    setLightAdapt: setLightAdapt,
    renderLightAdapt: renderLightAdapt,
    readReference: readReference,
    writeReference: writeReference,
    setReference: setReference,
    refreshReference: refreshReference,
    referenceState: referenceState,
    captureReference: captureReference,
    clearReference: clearReference,
    hasReference: hasReference,
    onReferenceState: onReferenceState,
    renderReference: renderReference,
    // Test hooks: the difference score both the shader and the probe use, and
    // the numbers the reference is judged by.
    _refScore: refScore,
    _refConfig: {
      long: REF_LONG, frames: REF_CAPTURE_FRAMES, presentMax: REF_PRESENT_MAX,
      staleBelow: REF_STALE_BELOW, freshAbove: REF_FRESH_ABOVE,
      matchMax: REF_MATCH_MAX, scoreLo: REF_SCORE_LO, scoreHi: REF_SCORE_HI
    },
    // The keyed stream ("let others draw my scene"): the setting, the
    // capability, the sending half and the receiving half.
    SUBJECT_ONLY_KEY: SUBJECT_ONLY_KEY,
    readSubjectOnly: readSubjectOnly,
    writeSubjectOnly: writeSubjectOnly,
    onSubjectOnlyChange: onSubjectOnlyChange,
    setSubjectOnly: setSubjectOnly,
    renderSubjectOnly: renderSubjectOnly,
    KEYED_CAP: KEYED_CAP,
    canKeyIn: canKeyIn,
    keyedTrack: keyedTrack,
    setKeyedTilt: setKeyedTilt,
    setTilt: setTilt,
    getTilt: getTilt,
    encodeTilt: encodeTilt,
    decodeTilt: decodeTilt,
    KEY_TILT: KEY_TILT,
    isKeyedTrack: isKeyedTrack,
    setKeyedDemand: setKeyedDemand,
    keyedState: keyedState,
    onKeyedState: onKeyedState,
    onPressure: onPressure,
    // The segmentation diagnostic (see the section of that name above).
    DIAGNOSTIC_KEY: DIAG_KEY,
    DIAGNOSTIC_WINDOW_KEY: DIAG_WINDOW_KEY,
    setEngine: setEngine,
    renderDebugOptions: renderDebugOptions,
    setDebug: setDebug,
    DEBUG_KEYS: DEBUG_KEYS,
    engine: engine,
    engineStats: engineStats,
    DIAGNOSTIC_VIEWS: DIAG_VIEWS.map(function (v) { return v[0]; }),
    openDiagnostic: diagOpen,
    closeDiagnostic: diagClose,
    popOutDiagnostic: diagPopOut,
    dockDiagnostic: diagDock,
    collapseDiagnostic: diagCollapse,
    setDiagnosticView: diagSetView,
    diagnosticState: diagState,
    diagnosticReport: diagReport,
    // Every engine at once (see Live engine comparison).
    CMP_VIEWS: CMP_VIEWS,
    compareStart: cmpStart,
    compareStop: cmpStop,
    compareState: cmpState,
    compareSetView: cmpSetView,
    compareFocus: cmpFocus,
    comparePause: cmpPause,
    // The self-view's picture: the split view while it is up (see Split view).
    selfView: selfView,
    onSelfViewChange: onSelfViewChange,
    keyIn: keyIn,
    keyProbe: keyProbe,
    keyInCount: keyInCount,
    KEY_COLOR: KEY_COLOR,
    KEY_MATTE_EDGE: KEY_MATTE_EDGE,
    KEY_MARKER: KEY_MARKER,
    KEY_ALPHA_FLOOR: KEY_ALPHA_FLOOR,
    cancelLoad: cancelLoad,
    isLoading: isLoading,
    isLoaded: isLoaded,
    isAbort: isAbort,
    wrap: wrap,
    setMode: setMode,
    setSource: setSource,
    setPaused: setPaused,
    stop: stop,
    active: active,
    onOverload: onOverload,
    renderPicker: renderPicker,
    onModeWritten: onModeWritten,
    attachOrbit: attachOrbit,
    attachTip: attachTip,
    renderScenePreview: renderScenePreview,
    sceneStats: sceneStats,
    SCENE_LIGHT_KEY: SCENE_LIGHT_KEY,
    SCENE_LIGHT_MODES: SCENE_LIGHT_MODES,
    readSceneLight: readSceneLight,
    screenIsDark: screenIsDark,
    writeSceneLight: writeSceneLight,
    sceneLight: sceneLight,
    sceneLightLabel: sceneLightLabel,
    renderSceneLight: renderSceneLight,
    ORBIT_LIMIT: ORBIT_LIMIT,
    WALK_LIMIT: WALK_LIMIT,
    getCustomImage: getCustomImage,
    setCustomImage: setCustomImage,
    clearCustomImage: clearCustomImage,
    addCustomScene: addCustomScene,
    removeCustomScene: removeCustomScene,
    updateCustomScene: updateCustomScene
  };
})();
