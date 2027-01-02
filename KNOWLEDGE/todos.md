# Voxal — TODO

Things to implement or investigate, ordered roughly by priority.

---

## More realistic 3D heads (#314, #342) — to be timed on real devices

Written from public papers and our own code only. Tick a step in the commit that finishes it.

- [x] Bring over what PR #328 has and `main` has not: tone curve for skin and hair, light under the
      skin by curvature, folds that follow the expression, beard and brows that end in hairs
- [x] Large soft key light (#342)
- [x] Hair light with a second, coloured reflection and a transmitted lobe (#342)
- [x] Skin whose shine and relief follow how an expression stretches it (#342)
- [x] Before/after pictures, cost, `docs/avatar-camera.md`
- [ ] Frame time on a real graphics chip and on a phone (needs real devices:
      `node scripts/avatar-preview.mjs --gpu`)

## 🧪 Avatar camera prototype (`docs/avatar-camera.md`)

Opt-in (the mask button on your own picture, Settings → Video → Avatar, or `?avatar=1`): blendshapes + head pose over the data channel instead of video, ~13 kbps payload. Unit-tested, not yet tried with real faces between devices.
- [ ] Try it between two real devices: tracking quality, left/right of the blendshapes, latency against the voice.
- [ ] Measure it with `make bench` (wire bytes, CPU) against the camera.
- [ ] Unreliable/unordered data channel per pair (no host hop, no head-of-line blocking); timestamps + a playout delay for lip sync.
- [ ] Delta/entropy-code the frame; most blendshapes sit near zero.
- [ ] Switch between picture and avatar without a camera restart (peers see the tile drop for a moment; your own keeps its place).
- [ ] The Linux and Windows release workflows run `npm run tauri build` without `make seg-assets face-assets`: check whether backgrounds and avatars work in those builds.
- [ ] Measure the 3D heads on a phone, several at once: senders now choose them (`FaceAvatar.AVATARS`), and only `HEAD3D_SHARE` limits their cost on a receiver.
- [ ] Hands and tongue (Settings → Video → *Show my hands* / *Show my tongue*, off by default): try on a real person and a phone. Hands: cost of the second model, shaking, crossed hands. Tongue: read by our own 150 KB network everywhere (`src/assets/avatar/tongue.bin`), measured on photos and stock clips only; a tongue pointing up on 14 real photos only (8 drawn up). Open: `make tongue-test` on a real face, a phone, Safari, dark rooms; a tongue pointing up is not read.
- [ ] *Only replace my head* (`avatar-head-only`): try on a real face (long hair, glasses, beard, a turned head, a dim room) and measure on a real chip and a phone, alone and with a scene behind. Real hands in front of the head: done from landmarks; open: the frame rate with both models on a real chip and a phone, objects held in front. Others in view are covered too (5 people on a computer, 3 on a phone): try with real people (side by side, crossing, one turning away, one leaving) and time it on a phone. Faces further back are looked for in the left and right squares on a computer (`src/avatar/far-faces.js`): time it on a real chip, measure its memory, then decide about phones. Then: long hair below the chin.
- [ ] *Face mesh* (`mesh`, `src/avatar/face-mesh.js`): looked at on rendered heads only. Try it on a real face and a phone: does the net shake, is it readable in a small tile and on fair skin?
- [ ] Virtual background behind avatars (animated scenes, `src/avatar/backdrop.js`): measure the cost on a real GPU and a phone with several avatars; try the front/back flip in avatar mode on an iPhone and an Android phone.
- [x] Walk round a peer's avatar by hand, each viewer their own, all the way round. Open: try it on a real GPU and a phone (is 30 redraws a second kept? does the drag fight the long press?); a sign on a phone that it can be done (a computer has the tile's title); the back of a photo's hair with a real photo; scenery behind the camera: mountain #317, countryside #318, neon rain #319, office #320, cyber café #321.
- [x] *Looks like me*: guided set-up (six views, the top of the head too), sharper skin, the person's own hair, twelve styles made from them, pictures kept on the device until deleted (`docs/avatar-lookalike.md`). Open: the set-up with real people, webcams and phones (are 6 s before *Skip this one* right? are the tips clear?); the cost of the larger picture on a phone; anime from the photo too. The hair is now grown as locks from the photo (`src/avatar/photo-locks.js`): measure it on a real GPU and a phone; loose waves, ponytails and buns; short hair too long at the nape. *Change my hair* (`src/avatar/haircut.js`) puts a ready-made haircut on instead: try it on a phone; the shade a fringe leaves on the forehead shows once a cut without one is on (`cleanForehead()`).
- [x] A personal avatar: *Looks like me*, a head fitted to yours with a photo of your skin (`docs/avatar-lookalike.md`). Open: decide on `TONGUE_ASSETS=1` in production (Google's landmarks, 45 MB; MediaPipe's until then) and on the desktop app; keep a microphone or a hand off the painted skin; try it with real webcams, on a phone, and with more kinds of hair; hats (taken for hair), ponytails and buns, fringes to one side.
  - Face shape from MediaPipe's landmarks: measured on synthetic people, **no-go as is** (`docs/avatar-likeness.md`). Open: the owner's real-face check with `make likeness-test`, or shape/colours/hair chosen by hand. (Google's `edge_xxs` landmarks are now used for the photo.)
- [x] New hair, seven styles, sixteen ready-made characters, the avatar studio, *Looks like me* in every style; finer skin, eyes and shadows on by default. Open:
  - Measure on a real GPU and a phone (`node scripts/avatar-preview.mjs --gpu`): in software rendering a natural head costs about twice what it did. Several of them on a phone.
  - Skin, brows, lashes and eyes after the project Nobody: done. Open: look at them on a real screen and phone; lower lashes; the beard as single hairs (still a shell); lashes on a photo head; the hands' skin.
  - The studio on a real phone, and *Start from my face* with a real webcam.
  - Single hairs (`src/avatar/strands.js`): look at them on a real GPU, and see whether a good phone can have them. Still weak: ringlets (ribbon-like), afro (rings show), a bare spot at some partings. Next for realism: finer wrinkles of their own for each expression.
  - Looks: `crop` seen from behind, a headset over big hair; more clothes and accessories (add at the END of the lists in `src/avatar/recipe.js`, then `node scripts/avatar-thumbs.mjs --studio`).

## 🧪 BackgroundMattingV2 experiment (`docs/bgm-evaluation.md`)

Experimental engine (MIT, 10 MB) behind Settings → Advanced → Segmentation debug, `make bgm-assets` locally; runs only while the fixed-camera picture of the empty room is current. Best mask and edges of every engine on the bench footage, at 15 mattes/s. Not deployed, not a default.
- **Try it on a real webcam**: shadows and light the person throws on the wall, webcam noise vs the averaged plate, a laptop lid touched (a 3 px nudge already costs it up to +65% mask error).
- **Feed it the learned room** (`texLearnA`) instead of requiring a capture, and shift the plate by the reference's motion estimate (`shift`).
- If it holds up: publish the converted model as a `bgm-model-v1` prerelease + fetch script (like P3M-Net) so preview deploys carry it; measure on Windows / Safari / a phone.

## 🧪 MODNet (webcam checkpoint) as an engine (`docs/matting-candidates.md`)

Best shippable no-reference matte measured (Apache-2.0, 26 MB / 13 MB fp16, 32 ms WebGPU); runs today as `lab:modnet-webcam` after `make lab-assets`.
- [ ] Try it on real webcams against Longpipe (glasses, dark hair on dark room, hands, backlight).
- [ ] Publish an fp16 webcam export as a prerelease asset (like `p3m-model-v1`) and give it its own engine path so previews can carry it.
- [ ] GPU pre/post-processing (7 ms main thread now vs RVM's 3.4).
- [ ] Foreground colour in the edge band (leak 4.8% vs RVM 0.9%); temporal smoothing tuned for an image model (dtSSD 1.92 vs RVM 1.46).
- [ ] Phone numbers (nothing measured off an M5).

---

## 📡 WebRTC tuning follow-ups (`docs/video-routing.md`, *Simulcast* / *Codec choice on the mesh*)

Shipped: VP9 / AV1 codec preference on the mesh, simulcast on the SFU camera, `jitterBufferTarget`, a 40 ms buffer on clean direct links.
- [ ] **Simulcast against a live Cloudflare app**: a three-layer publish, a pull with `preferredRid`, the step-down on a throttled receiver, and a mixed room (a pull with no `simulcast` object of a layered track). Only request bodies and a local SDP round trip are tested.
- [ ] **Per-receiver layer switching** mid-call (tile size, `tracks/update` through a new `api/` route) — today a receiver keeps its first choice and only the SFU steps down.
- [ ] **Measure VP9 vs VP8 on a real camera** (`make bench`, video rows): bits, picture size and `qualityLimitationReason` at the same caps, and CPU per encode on a laptop in a 2-peer mesh. If VP9 holds the picture at less, lower its caps — that is where the bandwidth saving would come from; today the caps are unchanged.
- [ ] **AV1 screen share CPU** on a modest laptop at 1440p+; fall back to VP9 if it stalls.
- [ ] **Mouth-to-ear on a clean direct link** with the 40 ms buffer vs 80 ms (acoustic method in `docs/benchmarking.md`), and whether it chops on real Wi-Fi.
- [ ] **Keyed edge through VP9**: the keyed numbers were taken through VP8; `mesh-keyed.spec.js` passes with VP9 negotiated, but the band-colour error was not re-measured.

---

## 🍎 Apple Vision foreground mask on the Mac app (`docs/apple-vision-evaluation.md`)

Measured offline only: `VNGenerateForegroundInstanceMaskRequest` (macOS 14+) scored composite error 0.66 at a 512 px input (MODNet 0.74, Longpipe 0.80), 12 ms/frame. Nothing is wired into the app.
- [ ] Measure the IPC round trip in the real app (512x288 RGBA frame to Rust and the mask back, 15-30 Hz) before building anything.
- [ ] Prototype the Tauri command (macOS-only, `window.__TAURI__` guard, Longpipe fallback) and run it on a live camera: auto-exposure, a moving subject, a held object (an "instance" is any salient foreground).
- [ ] Check macOS 14 vs 15/26 and an Intel Mac; Vision's models change with the OS.

## 🧪 P3M-Net matting experiment (`docs/p3m-evaluation.md`)

Experimental engine behind Settings → Advanced → Segmentation debug; live on the web deploy (model fetched at build), `make p3m-fetch` locally. Not a default candidate as is.
- **Try it on a real webcam**: glasses, dark hair on a dark room, hands over the face, lighting changes — none are in the bench footage.
- **Device numbers**: Safari 26 (enable *Allow remote automation* to script it), an iPhone/iPad with WebGPU, an Android phone. Nothing measured off an M5.
- If pursued: temporal prior / trimap smoothing for its region flips, hybrid global-384 / local-512 inference, a cheaper unpool (~30% of its GPU time), start on MediaPipe and hand over when loaded.
- Better bet: a permissively licensed recurrent matting model with RVM's shape.

---

## 🎬 Scene engine v2 (Three.js scenes) — what is left

The six scenes were rebuilt on Three.js in PR #210 (`docs/scene-engine.md`).
Checked only in headless Chromium (SwiftShader, and an Apple M5 through ANGLE
Metal). Found while building and reviewing them:

**Visual weak points, per scene**
- **Neon rain (penthouse):** facade windows are chunky; the day look reads too
  much like night; GPU 4–5 ms with the resolve on an M5 (the dearest scene).
- **Island:** a heavy roof band across the top of an upright (9:16) picture.
- **Mountain:** 2.9x the bits it used to cost, about a third of it near trees.
- **Countryside:** the casale and cypresses are backlit and too dark; the
  umbrella pine sits low in portrait; distant wheat is flat.
- **Office:** the window leaves the frame in portrait.
- **Cyber café:** the pendants cast no shadows; the tram is a plain slab; little
  of the bar shows in portrait; night portrait luma is ~31 (just over the
  25 floor).

**Engine requests the scene authors made**
- Multisampling in the engine's own target (office and café each built one).
- A `k.quality.software` flag, so a scene can drop its costliest layers on
  SwiftShader without sniffing the renderer string itself.
- Fading a shadow by pixel footprint (contact shadows shimmer when small).
- A `vertexHead` option on `k.shader`.
- Smooth alpha by position (nearness from depth is per pixel, so a thin
  railing in front of the sky gives a jagged shadow edge).

**Cost**
- First pick on a warm GPU blocks the page 40–420 ms while a scene builds its
  geometry in JavaScript (countryside worst). Build lazily or in chunks.
- SwiftShader redraws: cyber café 1.4–3× and mountain up to 1.9× slower than
  the old shaders.

**Validation not done yet**
- Post chain, baked clouds and the reworked scenes (2026-12): drawn on
  SwiftShader only. On a real GPU, measure a redraw (`scene-bench.mjs --gpu`)
  and the catalogue's `kbps` (estimates now, see `docs/scene-engine.md`),
  and on a phone the first frame (the cloud bake) and the heat.
- Real devices: iOS, Android, the macOS app (`make dev`), an integrated GPU.
- The mesh suite with keyed receivers drawing the new scenes.
- Decide when the ray-marched fallback shaders in `video-scenes.js` can go.

---

## 🧪 What is still untested in `main.js`

**Status:** the E2E `unit` project covers ~84% of `main.js`'s lines (see
`make coverage-e2e`, and the README badge). The remainder splits three ways:

- **Platform branches, most of which turned out to be reachable after all.**
  A fake `window.__TAURI__` installed with `page.addInitScript` — i.e. *before*
  `main.js` runs, since `IS_TAURI_DESKTOP` is a load-time const — takes the
  desktop path for real: `tests/e2e/unit-video-popout.spec.js`,
  `unit-tauri-desktop.spec.js`, `unit-devlog-window.spec.js` and
  `unit-connect-account.spec.js` cover the `WebviewWindow` plumbing, the
  loopback signalling, the preferences/about/dev-log windows, the global PTT
  shortcut and `tauriFetch`. The same trick works for `window.Capacitor` and
  for `navigator.userAgent` (`cameraFlipAvailable`). What is genuinely left is
  what the fake cannot stand in for: the Capacitor audio-route and PushToTalk
  native plugins, and the mobile capture caps.
- **RNNoise's success path.** `initRNNoise()` is covered only through its
  failure branch: the worklet needs `assets/rnnoise.wasm` plus a 48 kHz
  AudioWorklet, which the container's headless audio stack will not sustain.
  `tests/e2e/unit-rnnoise-worklet.spec.js` loads the real processor file
  separately; the two together are as close as this environment gets.
- **The SFU's happy path.** Minting, publishing and subscribing are covered
  against stubbed endpoints (`tests/e2e/unit-video-routing.spec.js`), and the
  two failure ladders in `unit-sfu-resilience.spec.js`, but no test talks to
  Cloudflare Realtime, so `sfuNegotiate`/`sfuRenegotiate`'s real responses are
  never exercised.

The `api/` handlers are at 100% line coverage (`make coverage-api`): every
endpoint has handler-level tests that stub `fetch` and assert on the outbound
Cloudflare request, not just on its pure helpers.

Worth doing if the number needs to go higher: a `mesh`-style project for the
Tauri build, driven by `tauri-driver`, for the parts a faked bridge cannot
prove — that Tauri really does deliver these events and open these windows.

---

## 🎥 Camera background effects — follow-ups

Shipped: blur, five animated generated scenes (office, island, cyber café,
mountain, countryside — ray-marched 3D worlds, relit to the subject, with shadow,
light wrap and motion response), custom image, blur strength, edge sharpness, detection
accuracy, the low-light adaptation, and the experimental fixed-camera empty-room
reference. See `docs/video-effects.md`.

Deliberately left for later:

- **Tune the scenes' lighting match on a real webcam.** Tooling now exists: `make integration-bench` (real clips, blind A/B page, `docs/integration-evaluation.md`). `LOOK_DIR_GAIN`,
  `LOOK_SIDE_FLIP`, the exposure curve, the tint clamp, `SHADOW_REACH` and the
  per-scene shadow/wrap strengths are reasoned and checked only on synthetic
  subjects. Try: a window to one side, an overhead office light, a desk lamp at
  night, a face lit only by the screen.
- **Benchmark a scene on a real GPU.** `video-bench.spec.js` now sweeps
  `preset:office` and `preset:island` beside `off` and `blur`, and
  `make scene-preview ARGS='--bits --person'` measures each scene's encoder cost
  offline (see *Sharp at the size it is shown* in `docs/video-effects.md`).
  Neither has been run on real hardware: in the container the effect gives up
  under SwiftShader. Run `make bench` on a laptop with a GPU and compare the
  scene rows' "Picture sent" against `blur`. The 3D scenes make this
  more pressing: their `res` / `hz` budgets (see *Cost, and the step-down* in
  `docs/video-effects.md`) are measured only on a software GPU, where the mountain
  is the dearest. Time each on a real low-end Android and an integrated laptop GPU
  before trusting them, and consider per-device defaults (e.g. a lower `res` on
  mobile than the global `SCENE_LONG` already gives).
- **Compile the scenes once, ahead of use, where it is cheap.** A scene shader is a
  second or more to compile on a software GPU (and long enough on ANGLE over
  Direct3D to need `KHR_parallel_shader_compile`). Warming the program for the
  background the user chose last time, while the camera permission prompt is up,
  would hide it entirely.
- **A software-GL quality tier.** `WEBGL_debug_renderer_info` names SwiftShader,
  llvmpipe and the like. A `#define LOWQ` (fewer cloud steps, octaves and frond
  triangles) for those would let a remote desktop or a locked-down VM keep the
  effect instead of giving up under load — and would let the test suite run the
  real shaders faster.
- **Relight the subject, not just the scene.** The light wrap only adds the
  scene's light at your edge. A full relight (shading the face toward the
  scene's key light) needs normals the selfie model does not give.
- **Check the sharp scenes on a real call.** The resolve (`RESOLVE_FRAG`) makes
  a still scene as sharp as the camera, and that detail costs the encoder: a
  keyframe 1.2–1.6x the old blurred one, and 1.2–2.1x the motion bits, the
  island (167 kb/s) and the mountain (90 kb/s) the dearest (offline VP9, fixed
  quantizer; see *Sharp at the size it is shown*). A third to two thirds of
  that is paid even when the scene is frozen in time (`--still`: 14–72 kb/s),
  so the next lever is the resolve's own churn, not the scenes' motion: find
  out how much is thin detail flickering into the movement test and how much
  is cloud grain, before touching either. In a call the encoder
  works to `CAMERA_MAX_BITRATE`, so the cost shows as a softer picture of the
  person. Look at a capped call on a phone and a desktop. If the face suffers,
  calm the motion (slower sea, less frond sway) before blurring anything.
  Also time the resolve pass on a real low-end phone (one pass at the camera's
  size per scene redraw).
- **Optional switch for the interactions.** Shadow, light wrap and the motion
  response are always on with a scene. If anyone finds them distracting, a
  Settings → Video toggle is a uniform each — no track swap.

- **Tune the fixed-camera reference on a real webcam, then decide its fate.**
  Every threshold (`REF_SCORE_LO/HI`, `REF_MATCH_MAX`, the core window and
  `REF_CORE_ERODE`, the stale/fresh hysteresis) is reasoned, and only checked
  against a synthetic striped room. Try: hair against a plain wall, a white
  shirt against a white wall, a desk lamp switched on mid-call, and a laptop
  lid nudged. It is now on by default (no longer "experimental") with a guided
  capture, so this tuning matters more; if it does not help, remove it.

- **Share the WebGL context with MediaPipe.** The mask currently crosses the CPU
  as a 37 KB `Uint8Array` per inference. Keeping it a GPU texture would remove
  the readback, at the cost of saving/restoring GL state around every inference
  on five webviews. Worth measuring on a low-end Android before attempting.
- **Native `applyConstraints({ backgroundBlur: true })` as a free tier 0.** Where
  the platform exposes it, the OS blurs at zero CPU and zero bytes. Gate on
  `getSupportedConstraints().backgroundBlur` *and* the track's capabilities, and
  fall through to the WASM path everywhere else. Only covers blur — never
  images — so it is an optimisation, not a replacement.
- **Tune the low-light response on a real dark room.** `LIGHT_TARGET` (0.42),
  the 2.6x gain cap and the contrast bump that rides along with it are reasoned
  from how the model degrades, not measured against a face in a dim room. The
  centre-box probe is the part most worth checking: it is right for a webcam
  framing and could be wrong for a phone held at arm's length.
- **Consider a "match my lighting" auto-sharpness.** The edge that reads best in
  a bright room is not the one that reads best in a dim one, and the pipeline
  now measures the light anyway. Only worth doing if the manual slider turns out
  to be a knob people fiddle with rather than set once.
- **Real-device thermal testing.** The adaptive step-down (15 → 10 → 6 Hz, then
  give up) is tuned by reasoning, not by measurement. Needs a sustained call on
  a mid-range Android and an older iPhone to confirm the thresholds are right.
- **`watchVideoTrackEnded()`.** Pre-existing gap, surfaced while doing this: a
  dead camera track is never detected or re-acquired, unlike the microphone's
  `watchMicTrackEnded()`. Now slightly more visible, since a camera behind a
  canvas fails less obviously.
- **`selectedCameraConstraints()` is forked** between `main.js:6232` and
  `settings.html`, and the copies already disagree (the settings one has no
  resolution cap and no mobile `facingMode` branch).

---

## 🟩 Keyed camera ("Let others draw my scene") — follow-ups

Shipped: with an animated scene and the setting on, each capable mesh peer that
has acked is sent the person over flat key green and draws the scene itself
(`docs/video-effects.md`, *Keyed sending and receiving*). Pinned by
`unit-video-keyed.spec.js`, `unit-video-keyin.spec.js`,
`unit-video-keyed-wiring.spec.js` and `mesh-keyed.spec.js` — all on Chromium,
mostly on a software GPU, with a synthetic person. Left for later:

- **Verify receiving on WebKit** (Safari, every iOS browser, the iOS app's
  WKWebView). `canKeyIn()` refuses non-Chromium engines because the receive
  path — an off-DOM remote `<video>` driving `requestVideoFrameCallback`, a
  remote frame uploaded with `texImage2D`, a captured GL canvas — was only
  verified in Chromium. `KeyInProcessor`'s self-test would catch a flipped or
  black upload, so lifting the gate for a test build behind
  `window.__voxalKeyInAnyEngine` is safe to try on a device. Check the WebKit
  context limit too (lower than Chromium's 16).
- **H.264 and Safari senders.** Every codec number (marker survival, band
  colour error, the switch) is VP8 or VP9; Playwright's Chromium cannot encode
  H.264, which Safari and iOS send. Check the black patch and the flat green
  through H.264 at the frugal tier. A Safari sender also takes the
  `captureStream(fps)` fallback for the keyed canvas (no `requestFrame`), which
  nothing has exercised.
- **Keyed through the SFU against a live Cloudflare account.** Shipped behind
  `keyed-sfu-1` (second relay track + per-receiver pull, see
  `docs/video-routing.md`), unit-tested through stand-ins for
  `sfuPublishKeyedTrack()` / `sfuPullTrack()` only. Not yet verified: a real
  two-track publish on a live app, the `unmute` wait on a Cloudflare pull, and
  whether dropping the composite pull while keyed (rather than keeping both)
  holds up on a starved downlink. The sender's ~1.75x relay upload in a mixed
  room is unmeasured; a bench row would settle it.
- **A bench scenario to re-derive the bitrate share on a real call.**
  `KEYED_BITRATE_SHARE` (0.75, not on the frugal tier) rests on fixed-quantizer
  VP9 (26–67% fewer bits) and the resolution-step thresholds; under rate control
  the real saving is that cap reduction, and whether the person holds up at it
  has not been measured. Add a keyed row to `video-bench.spec.js` (picture sent,
  resolution, `qualityLimitationReason` for composite vs keyed at the same
  scene) and run it on a real GPU. Time the receiver too: a scene per keyed peer.
- **One shared GL context for several receivers.** Each keyed peer is its own
  WebGL context, its own scene compile and its own scene render, which is why a
  desktop caps at three and a phone at one. One context could compile each scene
  once for every sender drawn in it (the render stays per sender, since each has
  its own look and its own resolve history), and would take the 16-context limit
  out of the picture.
- **Orphaned camera re-calls after migration (pre-existing).** A re-call after a
  migration overwrites `conn.videoMediaOut` without closing the old call, which
  keeps uploading. Keying never touches an orphan (only the latest call is ever
  moved, and a new call starts on the composite), but `tuneVideoSenders()` and
  the reconcile cannot see it either. Close the old call when a new one replaces
  it.

---

## 🧩 Revisit glib security update unblock

**Goal:** Remove temporary Dependabot ignore for `glib` and upgrade to `glib >= 0.20` once upstream supports it.

Current blocker:
- `tauri 2.11.x` pulls `gtk 0.18.x`, which requires `glib ^0.18`.
- Forced update (`cargo update -p glib --precise 0.20.0`) fails with resolver conflict.

Exit criteria:
- Tauri/gtk-rs chain allows `glib 0.20+`
- Remove `glib` ignore from `.github/dependabot.yml`
- Run `make check` and commit lockfile updates

---

## 🧩 Revisit rand 0.7 security update unblock

**Goal:** Eliminate `rand 0.7.3` from the lockfile once upstream dependencies stop requiring `rand ^0.7`.

Current state:
- `rand 0.8.5` was updated to `0.8.6` in `src-tauri/Cargo.lock`.
- `rand 0.7.3` still comes from `tauri-utils -> kuchikiki -> selectors 0.24 -> phf_codegen 0.8 -> phf_generator 0.8`.
- Forcing `rand@0.7.3` to `0.8.6` fails due semver constraints in that upstream chain.

Exit criteria:
- Upstream `tauri-utils` / `kuchikiki` / `selectors` chain no longer pulls `phf_generator 0.8` (`rand ^0.7`)
- `cargo tree --target all -i rand@0.7.3` returns nothing
- Run `make check` and commit lockfile updates

---

## 🔗 Universal Links for room sharing

**Goal:** Make shared room links clickable in WhatsApp, iMessage, etc.

Custom scheme URLs (`voxal://`) are treated as plain text in most messaging apps.
The fix is to share `https://web.voxal.app/?room=<uuid>` instead.

See [universal-links-aasa.md](./universal-links-aasa.md) for full setup instructions.

**Status:** ✅ Implemented
- AASA file at `src/.well-known/apple-app-site-association` (Team `RFJ383NTK7`, app `com.erwann.voxal.app`)
- Xcode bundle ID updated to `com.erwann.voxal.app` (now matches `capacitor.config.json`)
- Vercel header added to serve AASA as `application/json`
- `ios/App/App/App.entitlements` — `applinks:web.voxal.app` associated domain
- `src/main.js` — native invite links now use `https://web.voxal.app/` as base
- `src/main.js` — `handleDeepLink()` handles `https://web.voxal.app/?room=` Universal Links
  (`ptt.voxal.app` is still accepted, for invites shared before that host was retired)
- **Requires:** deploy to Vercel to publish AASA, then rebuild iOS app in Xcode on a real device

⚠️ **The host moved.** All of the above named `ptt.voxal.app` until that name
lost its DNS record. The iOS entitlement and the Android intent-filter live in
the binary, so both apps need a **rebuild and a re-verify**: Universal Links and
App Links stay broken on every build already in the wild until it is replaced.

---

## 🎙️ iOS Lock-Screen Push-to-Talk — verify on device

**Goal:** Talk into a Voxal room from the Lock Screen / Dynamic Island via Apple's PushToTalk framework.

**Status:** ✅ Implemented (compiles clean; needs on-device verification)
- `ios/App/App/PTTPlugin.swift` rewritten against the real SDK: all required `PTChannelManagerDelegate` methods, correct `didActivate`/`didDeactivate` Swift names, `didBeginTransmittingFrom`/`didEndTransmittingFrom` → `ptt-press`/`ptt-release` (ignoring `.developerRequest` echo), `.fullDuplex` transmission mode, async-init race guarded with a 5s cap, system "Leave" button → `ptt-left` → `leaveRoom()`.
- `PTTPlugin.swift` was **missing from `project.pbxproj`** (never compiled / `Plugins.PTTPlugin` was `undefined`) — now registered in PBXBuildFile / PBXFileReference / App group / Sources phase.
- JS: `nativePTTJoin()` now shows the friendly channel name (`activeChannel`) in the system UI; `ptt-left` listener leaves the room.
- Verified: `xcodebuild -sdk iphonesimulator … CODE_SIGNING_ALLOWED=NO` → **BUILD SUCCEEDED**.

**⚠️ Blocked on a paid Apple Developer Program membership ($99/yr).** Free
"personal team" signing cannot grant the `com.apple.developer.push-to-talk`
or `com.apple.developer.associated-domains` capabilities ("Personal
development teams … do not support the Associated Domains and Push to Talk
capabilities") — this also means Universal Links never actually worked on a
personal team. `CODE_SIGN_ENTITLEMENTS` was therefore left unset so on-device
builds keep working; re-add `CODE_SIGN_ENTITLEMENTS = App/App.entitlements`
(or add the capability via Xcode → Signing & Capabilities) once enrolled.
The plugin degrades gracefully meanwhile (PTChannelManager init throws →
`join()` returns `supported:false` → in-app PTT fallback).

**Needs a real device (simulator can't run PushToTalk):**
- System PTT UI appears on room join; Lock-Screen Talk button transmits to peers.
- Receiving still works after a transmit (confirm `didDeactivate`'s `setActive(false)` doesn't kill WebRTC playback — if it does, drop that call).
- Background JS stays alive (keep-alive oscillator) long enough to handle button events.
- Requires the `com.apple.developer.push-to-talk` entitlement in the provisioning profile.

---

## ✅ Fixed multi-survivor host-migration split-brain (found by mesh harness)

When a host vanished and 2+ peers survived, the room could split into two hosts.
Fixed via two changes in `main.js`:
1. A host tearing down its own Peer no longer broadcasts `peer-left`/a shrunken
   `peer-list` during the close cascade — the broadcast is deferred one tick and
   skipped once `peer.destroyed`/`!inRoom` (it read `false` inside the close
   handler, hence the defer). Stops survivors' successor chain being poisoned.
2. Survivors are more patient reaching the elected deputy before self-promoting
   (`HOST_MAX_RETRIES` 3→8, `HOST_RETRY_DELAY` 2000→1500), so they outlast the
   deputy's promotion window (~7s heartbeat timeout + `becomeHost`).
3. **Host + deputy (or deeper) failing together**: the ordered successor chain
   already walks to the next successor via `_migrationExcluded`, but the wider
   retry budget made a *dead* deputy slow to skip. `handlePeerRuntimeError` now
   fast-fails on `peer-unavailable` for the current `_migrationCandidateId`
   (broker says it's gone) → `initiateHostMigration(id)` re-elects immediately,
   while a slow-but-alive deputy still gets the full budget.

Regression-guarded in `tests/e2e/mesh.spec.js`: the two `multi-survivor host
migration does not split-brain — …` cases (crash + graceful) and `host and
deputy crashing together converges on the next successor`.

---

## 🕸️ Multi-peer E2E harness (real PeerJS + WebRTC + host migration)

**Status:** ✅ Implemented — `tests/e2e/mesh.spec.js` (tag `@mesh`), run with
`make test-mesh`.

- Local PeerServer (`peer` dev dep) per worker (`generateClientId` → UUIDs);
  each peer is its own browser context pointed at the broker via
  `localStorage['peerjs-server']` (read by `peerServerOptions()` in `main.js`,
  defaults to `{}` = cloud broker in prod).
- Chromium fake-media flags + `--disable-features=WebRtcHideLocalIpsWithMdns`
  (loopback ICE) in a dedicated `mesh` Playwright project (`retries: 2`,
  90s timeout); the `unit` project `grepInvert`s `@mesh` so the fast suite is
  untouched. `make coverage-e2e` runs both projects so the mesh glue lands in
  the report.
- **Scenarios (all green):** 3-peer formation (one host, agreed deputy); rename
  propagation (both directions); audio mesh after speaking; single-survivor
  crash migration; new peer joins a migrated room; multi-survivor migration
  (crash + graceful kill paths); host + deputy crashing together → walks the
  successor chain. The migration cases regression-guard the split-brain fix above.

## ✅ Fixed: RNNoise chop, settings not applying live, and Preferences killing calls

Three reported bugs, four root causes, all in the microphone pipeline:

1. **"Remote peers hear heavy chop on RNNoise, whatever the device."**
   `rnnoise-processor.js` had no output FIFO. RNNoise emits 480-sample frames,
   `process()` must deliver 128-sample blocks, and 480 isn't a multiple of 128 —
   so it ran dry every few blocks and zero-filled: **5.07% of the outgoing audio
   was silence, in 75 dropouts/second**, identical on every device and audible
   only to the *listener*. Replaced with a ring FIFO + 2-frame (20 ms) pre-fill →
   measured 0 dropouts. This also **supersedes the "RNNoise sizzles on mobile
   because WebViews lack headroom" diagnosis** — see `learning.md`.
2. **"Changing the noise setting only applies next session."** Both the
   `noise-suppression` and `mic-device-id` handlers just wrote `localStorage`,
   and those values are only read inside `getMicStream()` (once per join). Added
   `reacquireMicForRoom()` + `replaceOutgoingAudioTrack()` (`sender.replaceTrack`,
   no renegotiation), wired to both windows, and added the two keys to the
   `storage` listener's `relevantKeys`.
3. **"Opening Settings during a call stops audio and video."** `settings.html`'s
   device-label probe ran `getUserMedia({audio:true, video:true})` from the
   *separate* preferences WebView at window load; on macOS that reconfigures and
   then tears down the shared capture session, taking the main window's live
   tracks with it. Now skipped while `room-active` is set, and narrowed to only
   the device kinds whose labels are missing.
4. **(Found while tracing) The RNNoise graph was never torn down.**
   `_rnnoiseSource`/`_rnnoiseDest`/`_rnnoiseOriginal` had one write site and zero
   read sites repo-wide, so the raw mic behind the graph kept running after every
   call and each acquisition summed another source into the shared worklet node.
   Added `stopMicStreamFully()` and wired every discard site.

Regression-guarded by `tests/e2e/unit-rnnoise-worklet.spec.js` (loads the real
worklet, stubs only the WASM surface — 3 of 6 cases fail against the pre-fix
file), `tests/e2e/unit-mic-hotswap.spec.js` (15 cases), and two new `@mesh` cases.

**Follow-up worth doing:** re-test RNNoise on a real phone/tablet. The
`IS_MOBILE_DEVICE → 'browser'` default in `getNoiseSuppressionMode()` was a
workaround for cause #1; if mobile is clean now, RNNoise can be the default
everywhere again.

---

## 📈 Scaling to large audiences (deferred — only if needed)

A full WebRTC mesh can't do one→many broadcast: a single speaker uploads one
Opus stream per listener, which caps practical room size regardless of how many
peers are "only listening". For now we just **warn** (`updateRoomSizeWarning`,
soft at 8 / hard at 12 — no hard cap). If large town-hall/audience rooms become a
real goal, the path is:
- an **optional SFU/relay** (server forwards one upload to many) — the only thing
  that actually scales one→many; conflicts with the "no server" default, so make
  it opt-in; **✅ done for video/screen-share** — see `docs/video-routing.md` and
  `selectVideoTopology()`/`api/sfu-session.js`/`api/sfu-track.js`. **Audio fan-out
  is explicitly NOT addressed by that work** — voice stays mesh-only, uncapped,
  permanently (see the "do not re-litigate" entry in `KNOWLEDGE/learning.md`).
  If one→many *voice* ever becomes a real goal, it needs its own separate
  design and decision, not a silent extension of the video/screen SFU;
- an **explicit listen-only role** (skip mic permission, a speaker-aware cap, an
  "audience" roster) — modest UX wins but does NOT remove the speaker fan-out.
  Still not built.
- a **P2P/audio ICE-restart or reconnection path** — confirmed absent for both
  audio and P2P video/screen (`main.js` has no `oniceconnectionstatechange`
  handler anywhere). The video/screen SFU work above added reconnection
  *only* for its own new `RTCPeerConnection`s; this pre-existing mesh gap is
  untouched and still open.
Decided **not** to build audio-side scaling now; the mesh + size warning is
enough for the small-room voice product.

## 🩺 Device-info diagnostics panel (dev mode)

**Status:** ✅ Implemented — `collectDeviceInfo()` + host-side "i" panel in `main.js`,
sharing opt-out in Settings → Advanced (both `index.html` modal and `settings.html`).

When a room host has dev mode on, an "i" button appears next to each roster name
showing 📱 Device / 🎤 Audio / 🌐 Network diagnostics. Snapshots are collected on
demand only (host relays a `device-info-request`/`-response` round-trip) and each
peer can opt out (`debug-share-device-info`, default on). Regression-tested in
`tests/e2e/unit-device-info.spec.js`.

**Native desktop stats:** ✅ Done — the Tauri command `get_device_stats`
(`sysinfo` + `starship-battery`) surfaces real process/total memory, process/
system CPU %, and battery level/charging on the desktop app (WKWebView exposes
none of these). `collectDeviceInfo()` merges it in.

**Remote debug logs:** ✅ Done — the same "i" panel can ask a peer for its live
log stream (`log-session-request` → explicit prompt on that device → backfilled
ring buffer + captured console/errors streamed back into `#remote-log-panel`).
Authorization is per session, never implicit, auto-expires after 10 minutes and
is revocable from a banner on the sharing device. Tested in
`tests/e2e/unit-remote-logs.spec.js`.

**Remaining follow-up (Capacitor native mobile):** connection type, battery, and
memory on the iOS/Android *native* apps still fall back to web APIs. Adding
`@capacitor/device` + `@capacitor/network` would fill these, but needs a native
rebuild (not OTA). Battery low-power mode and connection type on iOS/desktop
WebKit remain unavailable regardless — the panel renders "—" for them.

## 🔊 CONFIRMED DEAD: the built-in fallback TURN relay (high priority)

**Goal:** Ship a default relay that actually works, or stop pretending to have one.

**Status: confirmed broken.** metered.ca has **retired** the shared
`openrelayproject` credentials in favour of per-account API keys, so every entry
in `DEFAULT_FALLBACK_TURN` fails. Anonymous users have **no working TURN at
all** — direct/STUN peers connect, but anyone behind symmetric NAT or a strict
firewall cannot. Surfaced by Settings → Audio → *Test over network*, which now
names the retired default explicitly.

**Mitigated:** `api/ice-servers.js` now mints short-lived Cloudflare TURN
credentials for anonymous users (step 2.5 of `fetchIceServers()`). Set
`CF_TURN_TOKEN_ID` and `CF_TURN_TOKEN_SECRET` on the deployment and anonymous
users have a working relay again — see `docs/turn-and-ice.md`.

**Still open:** `DEFAULT_FALLBACK_TURN` remains in the code as a last resort even
though it is known dead, so every peer that reaches step 3 still spends ICE
gathering time on four corpses. Decide whether to drop it entirely now that a
working path exists.

`fetchIceServers()` step 3 returns `DEFAULT_FALLBACK_TURN` — four allocations
against `openrelay.metered.ca` with public credentials Open Relay has been
retiring in favour of per-account keys. Nothing verifies they still work, and a
peer that genuinely needs a relay has no alternative.

The outgoing-audio tuning work mitigates the symptoms (a relayed path
immediately gets the wide jitter buffer, Opus FEC is on, the uplink is no longer
wasted on duplicate streams) but cannot manufacture relay capacity.

Exit criteria:
- Either a self-hosted coturn behind a rate-limited short-lived-credential
  endpoint, or a funded metered.ca tier, reachable without a Voxal account
- `DEFAULT_FALLBACK_TURN` points at it (TCP/443 + `turns:` included)
- A liveness probe so a dead relay is visible in the TURN badge instead of
  silently degrading calls

---

## 🖥️ Network echo test is missing from the Tauri preferences window

**Goal:** Offer Settings → Audio → *Test over network* on the desktop app's
standalone preferences window, not just the in-page modal.

`settings.html` duplicates its logic by hand (no module system) and has none of
`fetchIceServers()`, `opusSdpTransform()` or the RNNoise capture path — porting
the echo test means ~400 duplicated lines including a WASM worklet, into the
file that already caused the noise-suppression default to drift. For now it
shows a hint pointing at the main window.

Exit criteria (either):
- `settings.html` and `main.js` share a real module for ICE + Opus + capture, or
- the preferences window can ask the main window to run the test and show the
  result where the user is looking

---

## 🎙️ Eliminate the audio-connection glare duplicate (3+ peer rooms)

**Goal:** Exactly one MediaConnection carrying our mic per remote peer, always.

`connectOutgoingAudioToPeers` skips a peer that can already be *seen* to receive
our mic, but when two peers call each other simultaneously neither has answered
yet, so both connections survive and that speaker uploads twice to that peer.
Bounded at one outgoing call per peer, so it is waste rather than a leak.

The fix is a deterministic tie-break (lower peer ID closes its own redundant
`audioMediaOut`), but it is **blocked on audio continuity**: closing it fires the
remote's `clearPeerMedia`, which `detachAudio`s the peer and nulls `media`,
killing playback the surviving connection had already attached. So:

Exit criteria:
- `clearPeerMedia` re-attaches from the surviving connection's remote stream
  (needs the remote stream kept on the connection entry) instead of detaching
- Lower-ID-closes tie-break added to the stats reconciliation pass
- The `@mesh` case `a speaker opens at most one outgoing audio call per listener`
  tightened from "at most 2 senders" back to "exactly 1"

---

## 📣 Ring a friend — reachability (design proposal)

**Goal:** Make Voxal something you can be *reached* on, rather than something both
people must already have open.

Today nobody can be reached — there is no service worker anywhere in `src/` and no
notification path on any platform — and nothing persists, since named rooms expire
1 h after the last heartbeat and rot after host migration. So using Voxal requires
first using another app to say "open this link".

Full design, including the two problems that decide whether it works (push-token
rotation across a client-held address book, and the fact that a stateless
forwarder is an open push relay): **[docs/ring-a-friend.md](../docs/ring-a-friend.md)**.

Phases 1–2 (identity + contacts, then ring over the PeerJS broker) need no
backend, no push, and no paid Apple membership — so they are not blocked by the
iOS PushToTalk item above.

**Status:** proposal only, nothing implemented.

---

## 🔈 Speaker ⇄ earpiece switch — native half needs a store release

**Status:** ✅ Implemented, ⏳ blocked on a store release for native users.

One `#btn-audio-route` toggle in the room control row, hidden unless a routing
backend answers. Backends: the new `AudioRoute` Capacitor plugin
(`ios/App/App/AudioRoutePlugin.swift`, `android/…/AudioRoutePlugin.java`) on
native, `navigator.audioSession` on iOS web. Every room starts on the
loudspeaker; the choice is session state and never persisted.

**Android web gets nothing, permanently** — `setSinkId` is unimplemented on the
platform and there is no alternative API, so the button is hidden there rather
than dead. That is the honest ceiling, not a gap to close.

**Blocked:** the Swift/Kotlin half cannot ship over Capgo OTA. Until an App Store
/ Play Store build goes out, native users see no button (the probe rejects on an
old binary and falls through). The JS half is already live.

**Needs on-device verification** (nothing here can be tested in the container):
- iOS: room joins on the loudspeaker; toggle reaches the receiver and back; the
  route survives a PTT press, a hands-free toggle and an audio interruption;
  plugging a headset overrides both modes. Confirm `overrideOutputAudioPort`
  actually takes effect under WKWebView — it is documented as resetting on route
  changes, which is what the `routeChangeNotification` observer is for.
- Android: same, on both an API ≥31 and an API <31 device (different code paths).
  Confirm `MODE_IN_COMMUNICATION` actually reroutes the *WebView's* WebRTC
  playback, not just the voice-call stream.
- iOS Safari: confirm `navigator.audioSession.type` still governs the route
  **after** the mic is acquired on first speak — `reassertAudioRoute()` re-applies
  it, but only device testing shows whether WebKit honours it at all there.

---

## 📹 Video conference UX — stage shipped on web desktop, other surfaces pending

**Status:** ✅ Implemented for web desktop (≥861px). See `KNOWLEDGE/learning.md`
→ "Video stage".

The video prototype (`KNOWLEDGE/video-prototype-plan.md`) worked but was a
peep-hole: a camera glyph in the roster opened **one** 320×260 floating panel at
a time, with no self-view, and the room never stopped being an audio roster. It
is now a tile grid that takes over the room's main area while any camera or
screen is live, with the voice UI (roster + PTT + controls) stacked into a
right-hand rail. Screen shares take a focus slot with the cameras as a
filmstrip; tiles carry the talking ring, a live-mic chip and the ICE quality
dot. Video mode is a real setting (Settings → Video), no longer force-enabled
and no longer dev-gated. Capture is capped at 720p30 and video senders finally
get `maxBitrate`/`degradationPreference`/`contentHint`/`scaleResolutionDownBy`.

Regression-guarded by `tests/e2e/unit-video-stage.spec.js` (45 cases), the most
important of which is that an **audio-only room never gets `body.video-stage`**
and keeps the original flex stack.

Follow-up pass (same file, "the roster keeps a camera icon…" / "the self-view
badge"): every participant with a live camera keeps a **camera icon on their
roster row**, which decides what *you* see and never what anyone transmits — on
someone else's row it shows/hides their tile (their camera is untouched and
nothing is signalled), on your own it shows/hides your self-view, while the
footer Camera button keeps sole ownership of the stream. And your **self-view is
a small badge floating over the stage** that can be dragged to any of its
borders and glues itself there, maximising into a real tile only when nobody
else has a camera on. (Corners at first — it now pins anywhere along an edge,
and tucks off the screen if you push it past one. See `KNOWLEDGE/learning.md`.)
The same pass gave the debug-consent banner its own grid row on the stage — it
shared `header` with `.room-header` and its buttons sat on the room's own.

**Not done — deliberately out of scope for this pass:**
- **Keyboard access to the badge.** Dragging is pointer-only; there is no
  arrow-key nudge or edge picker for keyboard users. Clicking it still pins, and
  the placement is remembered, so this is a comfort gap rather than a lockout.
  It now also covers the tuck: a badge pushed off the edge can only be brought
  back by tapping the sliver.
- ~~**Mobile / narrow web (<861px)** keeps the floating viewer panel.~~ ✅ **Done**
  — see the section below.
- **Tauri desktop** still short-circuits to the WebviewWindow pop-out
  (`popOutVideoViewer`). The stage and the pop-out are alternatives, and which
  one desktop should get is a product call — the pop-out is genuinely better for
  a second monitor.
- **Adaptive quality.** `scaleResolutionDownBy` steps on peer count only; it does
  not react to measured loss the way the audio jitter buffer does, and tile size
  does not feed back into the sender. A peer watching a 160px filmstrip tile
  still receives a full-size encode. **A minimized ribbon thumbnail is now the
  clearest case of this** — it is 120×68 on screen and still receives whatever
  the sender encodes for everyone.
- **Active-speaker auto-focus.** Focus is a screen share or an explicit pin;
  it does not follow whoever is talking. (Speaking order now decides *grid
  membership* — see the conference-layout section below — but the big focus slot
  still does not follow the voice.)

---

## 🪟 Conference layout — the split adapts, and the overflow has somewhere to go

**Status:** ✅ Implemented. See `KNOWLEDGE/learning.md` → "Conference layout".

The tile grid is now divided from a metric that matches what is actually on
screen (tiles fill their cell and `cover`-crop, so the score is cell area × the
surviving fraction of the frame, charging a vertical crop in full and a
horizontal one at the square root), then balanced (`|cols - rows|` smallest) and
finally biased toward the extra column — so a tie becomes a vertical split
rather than a stack. An incomplete last row is centred. Everything is recomputed
on every roster change and every resize.

Past a bounded number of tiles — a hard **4 on a phone**, 12 on desktop, plus a
measured floor on cell size — the rest are minimized into a **bottom ribbon**
ordered by most recent speaker, which scrolls horizontally and carries a "+N"
pill for whatever is still off its end. A minimized peer who starts speaking is
promoted into the grid, displacing exactly one incumbent.

Regression-guarded by `tests/e2e/unit-video-layout.spec.js` (28 cases).

**Not done — deliberately out of scope for this pass:**
- **Encoding for the ribbon.** See the adaptive-quality item above: a 120×68
  thumbnail still receives a full-size encode. Simulcast or a per-viewer
  `scaleResolutionDownBy` request is the real fix.
- **Reordering the ribbon by hand**, or pinning someone *into* the grid without
  using the focus slot. Clicking a thumbnail pins it as the focus, which is the
  only way to force a specific person large.
- **A keyboard path to the ribbon.** It scrolls with a pointer or a trackpad;
  the thumbnails are clickable but there is no roving focus through the strip.

---

## 📱 Video on mobile web + native — shipped, Android needs a store release

**Status:** ✅ Implemented. See `KNOWLEDGE/learning.md` → "Video stage on mobile".

Phones (mobile web **and** the iOS/Android apps) now get an **immersive** stage:
tiles fill the screen edge to edge with the voice UI overlaid, instead of the
one-peer-at-a-time floating viewer. Which shape applies is decided by
`videoStageMode()` (`'none' | 'desktop' | 'immersive'`) and published as body
classes; Tauri and the tiny embed still resolve to `'none'` and keep the
floating viewer / pop-out. The header and the participant list slide off-screen
and are pulled back over the tiles by drag handles (top-centre / right-centre),
keeping the app's own colours — turning a camera on never restyles the room.
Also in this pass: front/back camera flip **on the self-view tile** (so it
follows the self-view into the minimized badge for free), 360p24 capture and a
300 kbps cap on mobile (150 kbps on save-data or 2g/3g), a screen wake lock
while the stage is up, and capture paused (`track.enabled = false`, never
`stop()`) when the app backgrounds.

Regression-guarded by `tests/e2e/unit-video-mobile.spec.js` (38 cases), plus two
rewritten cases in `unit-video-stage.spec.js` that had been using "narrow
viewport" as a stand-in for "no stage".

**⏳ Blocked on a Play Store release:** `android.permission.CAMERA` is a manifest
change and cannot ship via Capgo OTA. Existing Android installs get the new
layout over the air and can watch other people's cameras, but their own camera
stays dark until a build carrying the permission ships. Exit criteria: bump
`versionCode`, `make build-android`, upload. iOS needs no native change.

**Not done — deliberately out of scope:**
- **Landscape on native.** Both apps stay hard portrait-locked; the stage is
  designed for portrait rather than unlocking rotation, which would need
  `Info.plist` + `AndroidManifest` changes *and* a landscape review of every
  other screen.
- **Screen sharing on mobile.** No mobile browser implements `getDisplayMedia`;
  Android would need a native MediaProjection bridge.
- **A swipe anywhere on the video** to reveal the panels. Today the gesture has
  to start on one of the two drag handles; a swipe from anywhere on the stage
  would be nicer but competes with the tile's click-to-pin.

## 🔗 `?video=1` — a conference-style invite link (shipped)

**Status:** ✅ Implemented. `?video=1` (aliases `camera` / `cam` / `autoVideo`,
values `1` / `true` / `yes` / `on`) makes the room open the way a
video-conference link does: hands-free audio latched and the camera already
sharing, instead of the push-to-talk default.

`AUTO_VIDEO_JOIN` is read at load from `window.location.search`;
`autoStartVideoOnJoin()` runs from both join paths (`createRoom`'s `peer.on('open')`
and `finishJoin`), right after `autoAcquireMicOnJoin()`. It is **one-shot per page
load** — leaving and re-joining from the same page is an ordinary join, so the
parameter can never keep switching a camera back on for a user who turned it off.
It turns `videoModeEnabled` on in memory only (never `VIDEO_MODE_KEY`), and a
denied camera still leaves the room with an open microphone.

Web hands the flag on to the native app (`voxal://join?room=…&video=1`), and
`handleDeepLink()` re-arms it on both the custom-scheme and Universal-Link
branches, so an already-running desktop/mobile app honours the link too.

Covered by `tests/e2e/unit-auto-video.spec.js` (10 cases).

The invite link propagates it: `roomInviteUrl()` appends `video=1` while
`localVideoActive` — so "Copy invite link" / "Share invite" hands the room on as
it is actually being used, and an audio-only room still hands out an audio-only
link. `tinyPopoutUrl()` does the same, so a pop-out keeps the camera it was
sharing. The rule is deliberately the *camera's* state and not `AUTO_VIDEO_JOIN`:
a link must describe the room, not how the sender's window happened to be opened.

**Not done — deliberately out of scope:**
- **A matching `?screen=1`.** Screen capture needs a user gesture in every
  browser, so it cannot be auto-started the way the camera can.

---

## 💬 In-room text chat

Shipped: a right-hand drawer with plain text + autolinked URLs, typing
indicators, six emoji reactions, an unread badge and a ping. Four message types
on the existing star signaling (`chat`, `chat-history`, `chat-react`,
`chat-typing`), `PROTOCOL_VERSION` bumped to 2 — and a fifth, `chat-edit`, at
version 3. The transcript is in memory, mirrored to `localStorage` under
`chat-log` with the rejoin snapshot's key and TTL, and capped at 200 messages. Covered by `tests/e2e/unit-chat.spec.js` (30
cases) and four `@mesh` tests.

The transcript is dense on purpose: the name and its message are one line, a
run from one person is named once, and the timestamp lives in a hover strip
rather than on every row — the stamp for a stretch of conversation is carried by
a separator, inserted on a day change or a gap over `CHAT_BREAK_MS`.

The emoji picker offers all 1914 of them, from `src/emoji-data.js` — generated
from Unicode's own `emoji-test.txt` by `make emoji-data`, with the skin-tone
variants dropped. It serves both the composer and reactions, and a reaction may
be any emoji in that catalog rather than one of six.

The drawer's width is dragged on its own separator and remembered in
`chat-width`. On a wide screen with a live stage it stops being a drawer at all:
`applyChatDock()` publishes `body.chat-docked` and the room becomes
participants | stage | chat, the shape every video call has. Docking still only
decides WHERE an open chat goes; whether it is open is `chatOpensOnEntry()`'s
call.

On a desktop the chat **starts expanded**: a room at least `CHAT_DOCK_MIN_WIDTH`
wide, outside the immersive/native stage, opens it on entry to the room screen
(`applyChatAutoOpen()`, from `showScreen('room')`). Below that width the drawer
would cover the call, so it stays shut. Auto-opening never focuses the composer
— a focused text field takes the keyboard away from push-to-talk. A deliberate
collapse is remembered in `chat-collapsed` and any close at all suppresses the
auto-open for the rest of that room (`_chatCollapsedHere`), so a resize never
pushes the drawer back over a call. While it is shut, a new message surfaces for
a few seconds over the call (`#chat-peek`) and the count rides on the edge
handle.

That peek has three shapes, chosen by `layoutChatPeeks()` on every pass rather
than once at arrival. Where there is clear space beside the participants panel —
a desktop, in short — the bubble opens at the last character of the sender's
name, over whatever else the roster row holds, with a comic-strip tail running
back into that name; the name itself is left out of the bubble, because the tail
has already said it. Where there is no space either side — a phone, whose roster
is the whole width of the screen — the bubble opens **under** the name instead,
with the tail pointing back up into it (`peek-tail-up`, `--peek-tail-x`): the
same idea in the one direction still free, which is what gives a phone the
anchored shape rather than an anonymous stack. Only when there is nothing on
screen to point at at all — the sender has no visible roster row — does it fall
back to the original stack low over the stage, and there the name comes back,
since nothing else says who sent it. The choice is geometry, not a breakpoint,
and it is all-or-nothing across the set: one bubble that cannot be anchored puts
all of them back in the stack, because a set split between shapes reads as two
unrelated notifications.

The peek is **not** the panel's stand-in, so it is no longer suppressed while
the chat is open: anchored, it is the only thing that says which person in the
room is talking, which the transcript cannot. The *stacked* shape is the one
that would only be a second copy of the transcript, and that is what stands down
(`.chat-peek-muted`, set by `unanchorChatPeeks()`).

A **reaction** peeks the same way, as the bare glyph with no bubble and no tail,
and then flies to the message it belongs to — the peek of that message if it is
still up, the row in the panel if the panel is open, otherwise the name of
whoever wrote it. That flight is the whole "which message?" answer, and it costs
one CSS keyframe: `flyChatReactPeek()` measures the distance once, hands it to
`--react-fly-x/y` (plus a lifted midpoint, so it reads as a throw), and the
compositor does the rest. It is announced *after* the transcript re-renders —
`applyChatReaction()` now returns `'added'`/`'removed'` and the callers call
`noteChatReactionApplied()` — because a render that came after would replace the
row the glyph had just aimed at.

A message is **yours to correct for five minutes** (`CHAT_EDIT_WINDOW_MS`).
`↑` on an empty composer loads your own last message back into the box — the
gesture Slack, Discord and every shell already have — with a strip over it
saying so, and sending replaces the row rather than adding one. With nothing of
your own still inside the window the key falls through to answering the last
thing anyone said, which is what it did before. The window is enforced at the
**host**: it stamped `at`, so it is the only clock every peer has already agreed
to, and it is also what proves the editor is the author (`fanOutChatEdit()`
takes the sender id from the connection, never from the packet). The wire type
is `chat-edit`; the message carries `editedAt`, which is what prints "(edited)".

The composer speaks four more things:

- **`@name`** — a mention is matched against the roster, longest name first,
  never parsed as "@ plus one word": display names contain spaces. Nothing about
  it goes on the wire, so `@you` is resolved on each reader's own roster and is
  correctly different on every screen. `chatMentionNames()` is memoised and
  invalidated by `updatePeerList()`.
- **A reply** — `replyTo` on the wire, a quote above the message that jumps back
  to the original, and a strip over the composer while it is pending. `↑` on an
  empty composer answers the last message; `Esc` drops it.
- **`:shortcode`** — the emoji catalog's own Unicode names with spaces folded to
  underscores, so there is no second dataset. Suggested from two characters in.
- **`+:shortcode`** — reacts to the last message instead of sending anything.

A message that is nothing but emoji (up to `CHAT_JUMBO_MAX`) is printed large,
in the transcript and in the peek.

Anchored, everything one person said is one **run**, laid out along their name
rather than down the screen: three messages from one person is one line coming
out of that name, and only the bubble the run starts at carries a tail. A run
wraps onto a second line when the window runs out before it does, and moves as
a whole when it has to clear somebody else's.

### On a phone

Everything here follows from a screen with no hover, no spare width and —
turned on its side — no spare height:

- **The row's actions live behind a long press.** `.chat-msg-tools` used to be
  permanently visible under `@media (hover: none)`, which in a conversation of
  any length is a column of chrome running down the side of the words. On touch
  the strip is gone and a 450 ms press on the row opens a bottom sheet with
  Reply / React / Edit / Copy text (`openChatMessageMenu()`). Text selection in
  the transcript is turned off on touch with it — the press would otherwise open
  the sheet over a half-highlighted message — which is why Copy is in the sheet;
  the transcript stays selectable wherever there is a pointer. A press on a
  **reaction chip** answers the other question a touch screen cannot ask: the
  chip's `title` lists who reacted, and a title is a hover, so the same sheet
  prints the names (`openChatReactionMenu()`).
- **A run peeks sideways before it stacks.** `fitChatPeekRunWidths()` measures a
  run's natural widths and, when they overrun the line, takes the space back
  from the WIDE ones (max-min fair, floored at `CHAT_PEEK_RUN_MIN_WIDTH`), so a
  message and the reaction chasing it sit side by side instead of the glyph
  being pushed under a bubble that took all 320px. Wrapping is what happens when
  even that does not fit — the "impossible horizontally" case. It applies to the
  **under-the-name** shape only: beside the roster there is real room to run
  into, and wrapping a long run onto a second line there is still the right
  answer rather than squeezing three bubbles that each had space.
- **Nothing is drawn under the open drawer.** `chatPeekViewport()` clips the
  anchored layout to the window minus the drawer, so a sender whose row is still
  visible keeps an anchored bubble and one the drawer covers has no anchor at
  all — and falls back to the stacked shape, which is already muted while the
  panel is open.
- **A tap anywhere off the drawer puts it away, in every regime.** The scrim was
  published only by the immersive video stage, so a phone turned on its side had
  a drawer that could only be closed from its handle. `chatOverlaysRoom()`
  measures whether the drawer is sitting ON the room (rather than docked, or
  beside the Mac's own window) and publishes `body.chat-overlay`, which is what
  the scrim now reads. The scrim still stops above the talk button — in the
  immersive stage from `--stage-inset-bottom`, everywhere else from
  `--room-bar-inset` (`publishRoomBarInset()`). The black band around the mic
  dismisses too, from its own background only.
- **In landscape the drawer gets a column instead of covering the mic.** The
  landscape reflow puts the talk button in the right-hand third — the same edge
  the drawer comes from — so an overlaying drawer hid the one control this app
  is for. The strip is reserved on `body` (the mechanism `body.chat-side`
  already uses), capped at 42vw, and the room's grid compresses into what is
  left. With the strip reserved there is nothing behind the drawer, so no scrim
  is published there either. Everything in the panel that asserted a height in
  pixels (the emoji grid's 190px floor above all) is relative to the viewport
  under `@media (max-height: 600px)`, and the composer's ceiling is a share of
  the window height, enforced in `autoGrowChatInput()` so it still decides
  whether the box scrolls. In landscape **video** mode the control stack itself
  becomes a row — the mic with the buttons beside it rather than under it — so
  the tiles, the self-view badge and the scrim all get back the third of the
  screen it was taking (they are all measured from `--stage-inset-bottom`,
  which is measured from that stack).
- **The self-view can park beside the mic.** On an upright phone the talk button
  is a circle in the middle of a wide black band, and that band is the only part
  of the screen that is not somebody's face — so `barl` / `barr` join the four
  corners as places to drop the badge (`selfBadgeBarSlots()` measures the band;
  `selfBadgePlacementFor()` takes it as a third argument). Whether the slots
  exist is measured, never inferred from orientation: below
  `SELF_BADGE_BAR_MIN_SIDE` there is no band, and a badge parked in one is
  handed back to a bottom edge without losing the stored choice
  (`effectiveSelfBadgePlacement()`), so turning the phone back returns it. The
  badge lives inside the stage, which paints under the control bar, so the bar
  forwards a press that lands on it (`selfBadgeAtPoint()`) rather than losing
  the gesture.

The chat is reached from a handle on the right edge — the chat icon, the unread
count, and a drag — in **every** room, voice-only ones included. There is no
button for it in the header. That handle is wired by `initChatUI()` rather than
by the immersive stage, so it is a live control on a desktop too; folding the
drawer away is the collapse icon in its header (`#btn-chat-close`), which is the
same toggle from the other side. On the immersive phone stage it is one of three
edges: participants from the left, the conversation from the right, the room
header from the top. The chat borrows `STAGE_PANELS`' drag gesture through
`CHAT_DRAG_PANEL` without joining it — see [[chat-drawer-not-a-stage-panel]] in
`learning.md`.

## ⌨️ Quick actions (⌘/Ctrl+K)

One key to every room control, because they are not all on screen at once: the
participants are behind an edge handle on a phone, the chat is a drawer, and the
camera row is off the bottom of an immersive stage. `commandPaletteActions()`
reads the room's own **buttons** rather than re-deriving what is available, so a
control the room does not offer is not an action.

Direct keys, and why these: `⌘/Ctrl+K` the palette (Slack, Linear, Notion,
Discord), `⌘/Ctrl+U` camera, `⌘/Ctrl+⇧+U` screen share, `⌘/Ctrl+B` the chat
drawer. The camera was `⌘E` (Google Meet's own key) and never arrived: on macOS
`⌘E` is the system's "Use Selection for Find", taken above the page in both
WebKit and Chromium, so the room never saw the event. Each entry now carries a
LIST of keys — the first is the one the palette prints, the rest still work — so
`⌘/Ctrl+E` keeps working for anyone who learned it where it did reach us.

They are handled *before* the focused-text-field
guard, since a modifier combination means the same thing inside the composer as
out of it — but `matchesShortcut(e)` is checked first, so a user who bound
push-to-talk to one of them keeps their own binding. Everything else stays in
the palette: a single letter cannot be a shortcut here (Space is push-to-talk
and any letter may be being typed), and `⌘/Ctrl+`​`T W N L D J ⇧J ⇧C` belong to
the browser whatever the page does with the event.

Hands-free and push-to-talk are listed at the bottom as their own group. The
push-to-talk row is a `note`, not an action — a key you hold cannot be a menu
item — and the arrow keys skip it.

Deliberately left for later:

- **A palette outside a room.** Everything it offers today is a room control.
- **User-rebindable accelerators.** Only push-to-talk is rebindable; the rest
  are fixed, which is what lets the palette print them.
- **Skin-tone variants.** Dropping them is what keeps the catalog at 43 KB. A
  tone picker would need the modifier sequences back plus a stored preference,
  and a reaction's identity would stop being a single string.
- **File and image sharing.** Chunking over the DataConnection with backpressure,
  progress UI and a size cap is its own feature, not a bigger text box.
- **Read receipts.** Would need a per-peer ack for every message; the room is
  small enough that "who is in the room" already answers most of it.
- **A message that outlives the room.** The transcript dies with the rejoin
  snapshot on purpose — chat is a room feature, not a message store. Async text
  between contacts is `docs/ring-a-friend.md`'s problem, and has a completely
  different delivery model.
- **Chat while the app is backgrounded on mobile.** The ping is a WebAudio cue,
  so it needs the page alive. A real notification needs the same FCM/APNs work
  ring-a-friend is waiting on.

## 🧪 Flaky: the quick-actions "run one" test races its own typing

`tests/e2e/unit-command-palette.spec.js` → "running one does the thing and puts
the palette away" types `chat` and presses Enter immediately. Under a loaded
parallel run it has been seen to fail about once in eight: Enter lands before
the filtered list has settled, so a different row runs and `chatPanelOpen()`
comes back `false`. It passes every time in isolation and at `--repeat-each=16`
on its own, so nothing is wrong with the palette itself — the test needs to wait
for the highlighted row to read "Show the chat" before pressing Enter, rather
than assuming the keystrokes arrive in order.

## 📱 Phone stage chrome — deliberately left for later

- **An auto-hide timer.** Every video player puts its chrome away by itself
  after a few seconds. Here the chrome only moves when you tap, which is
  predictable and has no timer to fight when you are reaching for a control.
  Worth revisiting once the tap gesture has been lived with.
- **Hiding the tile name bars with the rest of the chrome.** They are cheap and
  they answer "who is that", so they stay up for now.
- **The roster panel still covers the talk button on a 390px phone.** It is
  `min(300px, 82vw)` of a 390px screen and full height, so an open participant
  list sits squarely on the mic — which quietly breaks "the PTT button is always
  available". Pre-existing, and not the scrim (the scrim is now handled: it
  covers the screen and the bar is lifted over it). The fix is a design call:
  lift the bar over the *panels* too and let the mic float on the list, or stop
  the panels above the control stack. Left alone deliberately rather than picked
  blind. The test that claimed to guard this was only passing because it read
  `elementFromPoint` while the panel was still sliding in; it now asserts what is
  actually true — the scrim does not swallow the bar — and the panel question is
  this item.
- **Screen share still latches hands-free.** The camera's auto-latch is gone (a
  camera says nothing about your microphone); `startScreenShare()` kept its own
  on the grounds that nobody has complained about it. Same argument applies, so
  it should probably go the same way — but not without being asked.
- ~~**The dock has a band of empty glass under the mic upright.**~~ **Done, by
  deletion.** The slab is gone entirely — every control carries the glass itself
  and the video runs unbroken between them — so the reserved hint line costs
  nothing to look at and the mic keeps the position it was reserved for.

---

## 📊 Benchmark harness — what it does not cover yet

`make bench` (see `docs/benchmarking.md`) sweeps room size, noise-suppression
mode, join latency and host migration for voice; room size, background effect,
screen share and join latency for video; and startup, the cold path into a call
and the memory footprint for the app itself. Results are published to
`docs/benchmarks.md` + `docs/benchmark.html` by `make bench-publish`, which also
appends one summary line to `docs/bench-history.ndjson` — the trend across
versions (`make bench-history`). Gaps, in rough priority order:

- ~~**Nothing measures the app itself — startup, time to connect, memory.**~~
  **Done.** `tests/bench/app-bench.spec.js` covers cold and warm startup with
  the shell's asset budget (`app-startup`), the link-recipient journey from
  opening the app to hearing a live room (`app-connect`), and idle / in-room /
  join-leave-churn memory read from CDP after a forced collection
  (`app-memory`). Two things it still cannot see: **the desktop and mobile
  apps**, since it measures the web shell in Chromium — a Tauri cold start pays
  for a process launch and a WebView, and a Capacitor one for an app launch,
  neither of which is in these numbers; and **a real network**, since the shell
  is served off disk on loopback, so the transfer half of every startup figure
  is a floor rather than a download time.
- ~~**Video is not measured at all.**~~ **Done.**
  `tests/bench/video-bench.spec.js` covers the camera mesh (`video-scale`), the
  background effect (`video-background`), screen share (`screen-share`) and
  "how long until I see the room" (`video-join-latency`), with the picture the
  encoder actually sustained recorded beside every bandwidth figure. It measures
  the **mesh** side only — see the next item.
- **The version history has no guard against being published from two
  different machines.** `docs/bench-history.ndjson` records the machine and the
  network label of every row and leaves the non-matching ones out of the trend,
  which is honest but quiet: publish from a second laptop and the trend simply
  gets shorter, with a line of prose saying so. A warning at publish time —
  "this machine has no history; the trend will not include this row" — would be
  a few lines in `scripts/bench-history.mjs`.
- **Nothing keeps the published page honest about its own age.** `make
  bench-publish` writes the run's date, machine and label into
  `docs/benchmarks.md`, and a human is expected to notice when that is old. A
  check that fails CI when the page predates a release, or a release-checklist
  line, would be cheap — the release flow already syncs half a dozen files.
- **The camera scene is a synthetic subject, not a face.** `gen-bench-video.mjs`
  draws an ellipse head over a textured room, which is enough to keep the
  encoder busy and to give MediaPipe something to segment — but a real face has
  detail the model responds to differently, so the background-effect *quality*
  (not its cost) is not represented at all.
- **Screen share captures a headless virtual screen.** What it encodes is not a
  real desktop with text, a moving window and a cursor, so it is the video
  number most worth re-measuring by hand on a real machine.
- **The SFU asymmetry is the most interesting thing we cannot yet show.**
  `selectVideoTopology()` routes camera/screen through Cloudflare's Realtime SFU
  while audio stays full mesh. The whole point is that upload steps *down* when
  video moves to the relay while audio stays flat — that is a two-line chart
  that would make the design self-explanatory, and it needs a reachable SFU in
  the harness (or a stub that is honest about being one).
- **No network shaping.** Runs are on unshaped loopback, so RTT is ~1 ms and
  every latency number is a floor. `BENCH_LABEL` records the conditions but
  nothing enforces them. `docs/benchmarking.md` has a `tc netem` recipe that has
  **not** been verified end to end — it may need a `veth` pair rather than `lo`,
  since the PeerServer broker is in-process.
- **Mouth-to-ear latency is documented but not automated.** It is the number
  users feel and `getStats()` cannot produce it (it omits capture, encode, the
  80 ms `AUDIO_PLAYOUT_DELAY_BASE` jitter buffer and playout). Automating the
  click-and-cross-correlate method needs a loopback audio device, which the
  container does not have.
- **No audio-quality score.** Comparing codecs and concealment under loss needs
  ViSQOL or PESQ against the source WAV. Whether either installs cleanly in the
  CI image is unknown — it may need its own container.
- **CPU needs repeats before it is worth plotting.** Two runs of the same sweep
  on the same machine gave 30/60/110% and 30/45/90% of one core, while the
  bandwidth columns reproduced to the kilobit (48/97/145 kb/s both times). The
  dashboard prints the caveat on the card, but the honest fix is to run each
  configuration three times and plot the median — the harness does not do that
  yet, and `BENCH_REPS` currently only applies to join latency.
- **CPU is a whole-room total, never per-peer**, because one Chromium serves
  every context. Per-peer attribution would need one browser per peer, which
  costs far more than the number is worth — but the limitation has to stay
  printed on the report, not just known.

## 🎬 Promo film — checks the container cannot make

`docs/promo.html` exports were verified here in VP9/Opus (WebM and MP4) and the
H.264/AAC MP4 layout with ffmpeg-made streams (see `KNOWLEDGE/learning.md`,
"Promo film"). Still to do on real hardware:

- [ ] Export MP4 from Chrome and Safari on macOS and from Chrome/Edge on Windows
      (H.264 + AAC there) and open the file in QuickTime, VLC and a social
      upload (Instagram / LinkedIn / X) — the formats this film is for.
- [ ] Listen to the soundtrack. It was only checked by level meter and
      spectrogram in the container (no audio device).
- [ ] Firefox: confirm which of its WebCodecs encoders answer `supported`, and
      that the real-time `MediaRecorder` fallback produces a playable file.

### Narration (voice-over in 12 languages)

Built and tested with macOS `say` drafts only (`docs/promo-voice/draft/`, gitignored).

- [ ] Record the publishable tracks: `OPENAI_API_KEY=… make promo-voice ENGINE=openai`, listen, commit `docs/promo-voice/*.js`. The OpenAI path (`gpt-4o-mini-tts`, voice `coral`) was written but never run — no key here. OpenAI's usage policy wants AI voices disclosed: the page's voice status line says "Synthetic voice".
- [ ] Have a native speaker read each language's lines (`docs/promo.html`, narration block) — they were written here, using the app's own locale terms, not reviewed.
- [ ] Listen to the mix (`mixNarration()`: music 0.85, 0.3 under a line): balance was set by level arithmetic, not by ear.
- [ ] Subtitles in ru/uk/zh/ja/ar use the system's fallback fonts (the page embeds Latin Archivo only), so those exports differ by machine. Embed a subset font if that matters.

### On-screen text (both films, 12 languages) and the 15 s / 30 s cuts

The films' own words follow the Language menu (`SCREEN_TEXT` block, `TX()`); the two shorter "Virtual backgrounds" cuts are edits of the 48 s timeline (`makeCut`). Checked here by contact sheets of rendered frames (de/ru/uk/ar/ja/zh, all three shapes) and the promo spec.

- [ ] Native-speaker review of the on-screen lines (`screen-text` block in `docs/promo.html`) — written here, app terms reused where the app has them (Create Room, Join, Room code, Host/Deputy…), not reviewed. Scene names (Office, Island…) are translated in the film although the app's picker still shows them in English.
- [ ] Arabic keeps the left-to-right layout (copy blocks left-aligned, catalogue chips in picker order), like the app; only the text runs right to left. Mirror it if a reviewer wants it.
- [ ] Watch and listen to the 15 s and 30 s cuts end to end: the joins (tile glide + 0.3 s cross-fade + a whoosh) and the remapped score were judged on still frames and level envelopes only.

## 📱 Background tilt (phones) — verify on devices

Shipped on web/JS (OTA); `NSMotionUsageDescription` needs a store build. Everything below was only exercised with synthetic `DeviceOrientationEvent`s.

- [ ] **iOS Safari and the Capacitor app:** does `requestPermission()` prompt on the first tap, and do events arrive in the WKWebView? If the app never prompts, `Info.plist` may need more than the usage string.
- [ ] **Android Chrome / WebView:** confirm `deviceorientation` is the relative (gyro) one and not the magnetometer-jumpy absolute; if it jumps, use `RelativeOrientationSensor` where present.
- [ ] **Sign and gain:** on a real phone, tilt left/right/up/down in both cameras and in landscape-held — the background must slide the way the person does. `LIMIT`, `BASE_TAU_S` and the scene's field of view against the real lens (a gain constant) are guesses.
- [ ] **The strip through a real encoder** at starved bitrates on the smallest portrait frame (cells are 4–5 px). The check rejects a mangled strip (the room holds its last turn), so the failure is a stiff background, not a broken picture.
- [ ] **Lag:** the scene is redrawn at ≤20 Hz, so the room can trail the person by a frame or two in a quick turn. Raise the scene's rate while the phone moves, or re-project the resolve history by the rotation (also keeps it sharp in motion).
- [ ] Settings preview does not tilt (it runs no published camera); the picker's chips never do.
- [ ] **Behind an avatar** (`src/avatar/backdrop.js`): does the room move with the head on a real phone, by the same amount? Measure the 15 redraws a second (`MOVING_MS`) beside the face tracker and the 3D head, on the sender and on a phone that watches several.

## 🔬 Cutout fragments — find the stage (segmentation diagnostic)

The diagnostic is built and tested with a stubbed model plus one run of the real model on a synthetic figure; the cause of the *reported* fragments is **not yet identified** — that needs a real person on a real camera.

- [ ] Open `?segdiag=1`, sit still, *Freeze* on an inference with a fragment, view *stages*: which pane shows it first (B raw / C1 blend / C2 dilate / C3 feather / C4 matte / D)? Record the stability numbers (crossing 50%, changed >10%) and take a *Save PNG* of the stages view.
- [ ] If B itself has it: look at A′ (is the 256-wide downscale aliased? `imageSmoothingQuality` is the default `low` — unmeasured) and test a higher-quality downscale only then.
- [ ] iPhone / Capacitor: open the panel on a device (`?segdiag=1` in Safari, `localStorage['seg-diagnostic']='1'` in the app) — plain DOM + the pipeline's own GL ops, never run on a device.

---

_Add new items above this line._

## Longpipe experiment (branch `claude/longpipe-experiment`)

- [ ] Real-device validation: iPhone Safari (does the pipeline start, WebGPU or WebGL2 path, fps, memory) — nothing here has run on iOS.
- [ ] Same-frame A/B in the diagnostic (still → MediaPipe, then Longpipe, sequential) with ground-truth alpha from black/white renders.
- [ ] Longpipe's own blur as the final picture (skips Voxal's compositing; no scenes/keyed camera).
- [ ] Paint the person's colour from Longpipe's despilled frame instead of the camera (removes the pipeline-latency skew between mask and colour).
- [ ] Self-host the weights (CDN sends no Cache-Control) and decide on CC BY attribution for the training data.
