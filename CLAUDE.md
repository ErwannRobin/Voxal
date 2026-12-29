# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## KNOWLEDGE folder

Read `KNOWLEDGE/learning.md` at the start of every session — it contains non-obvious platform gotchas for iOS, Android, Tauri, and web that are not derivable from the code alone. Append new learnings as they are discovered (one rule plus the reason it bites — keep it condensed). Update `KNOWLEDGE/todos.md` when items are completed or new ones identified.

`KNOWLEDGE/archive/learning-full.md` is the uncompressed history that `learning.md` was condensed from. It is an archive: **do not read it at session start** and do not append to it; open it (or `grep` it) only when you need the detailed reasoning or measurements behind a rule in `learning.md`.

## Commands

```sh
make install      # First-time setup: npm install + cargo fetch (with preflight checks)
make dev          # Tauri desktop — hot reload (primary dev workflow)
make run-web      # Serve src/ on http://localhost:8080 (web-only testing)
make check        # Rust type-check without building (fast feedback, no tests)
make lint         # i18n-check + ESLint (all JS) + cargo fmt --check — what the pre-commit hook runs on staged files
make i18n-check   # src/locales/*.json all carry en.json's keys + placeholders; en.json matches the tr() calls
make i18n-write   # refresh en.json's js.* keys after adding/editing a tr() call
make agent-skills # regenerate src/.well-known/agent-skills/index.json (sha256 digests) after editing a SKILL.md
make hooks        # (Re)enable the git hooks in .githooks/ — npm install already does it
make test         # Full suite: Rust type-check + Rust unit tests + Playwright E2E
make test-rust    # Rust unit tests only
make test-e2e     # Fast Playwright E2E (unit project: pure-logic + UI flows)
make test-e2e-changed # Only the spec files you edited since main (what pre-push used to run)
make test-mesh    # Multi-peer WebRTC E2E (mesh project: real PeerJS + migration)
make coverage     # Rust + E2E + API coverage reports (see below)
make coverage-rust # Rust coverage via cargo-llvm-cov → src-tauri/target/llvm-cov/html/
make coverage-e2e # main.js V8 coverage via Playwright+monocart → coverage/index.html
make coverage-api # api/ handler coverage via node --test → coverage-api/lcov.info
make coverage-summary # one markdown table over whatever has been measured
make bench        # performance benchmark (bench project) → HTML dashboard + CSV + markdown
make bench-app    # only the app half: startup, time to connect, memory footprint
make bench-report # re-render the newest benchmark run without re-measuring
make bench-publish # put the newest run into docs/benchmarks.md + docs/benchmark.html
make bench-history # how the app's numbers moved across published versions
make integration-footage # fetch the real clips of tests/bench/integration/clips.csv (Pexels) as frames
make integration-bench   # real clips into the scenes per compositing variant + blind A/B judging page (docs/integration-evaluation.md)
make build-debug  # macOS debug bundle — registers voxal:// URL scheme
make build        # Release build
make seg-assets   # Stage the background-effects WASM runtime into src/assets/seg/
make lab-assets   # Download + convert the matting candidates for the lab engine — local measurement only (docs/matting-candidates.md)
make gnm-head     # Re-bake the avatar camera's 3D head from Google's GNM (needs Python; output is committed)
make gnm-photo    # Re-bake what the look-like-me avatar's photo needs (needs Python; output is committed)
make likeness-test # Local page (outside the app): does a 3D head shaped from the camera look like you? (docs/avatar-likeness.md)
make tongue-assets # Google's face landmarks for the look-like-me photo (45 MB, optional; web deploy only with TONGUE_ASSETS=1)
make tongue-test  # Local page: how is your tongue read, and what does a look cost on this computer? (docs/avatar-camera.md)
make emoji-data   # Regenerate src/emoji-data.js (chat's emoji catalog) from Unicode
make promo-assets # Re-embed the icon + fonts in docs/promo.html (the films page)
make promo-voice  # Record the films' voice-over: ENGINE=say (drafts) | openai, FILMS=, LANGS=
make cap-sync     # Sync src/ assets to ios/ and android/ after any src/ change
make cap-ios      # Open Xcode
make cap-android  # Open Android Studio
make build-android # Signed release AAB for Google Play
make release      # Bump version, build signed release, publish GitHub Release
```

**macOS URL scheme:** `make dev` cannot register `voxal://` (needs a real `.app` bundle). Run `make build-debug` once, open the `.app`, then return to `make dev`. The registration persists.

**Git hooks** live in `.githooks/` (plain `sh`, no hook manager), enabled by `core.hooksPath`, which `npm install`'s `prepare` script sets (`scripts/install-hooks.mjs`, a no-op without `.git` or under `CI`). `pre-commit` lints staged files only (ESLint, JSON, rustfmt, `git diff --check`) and reads a partially staged file from the index, not the working tree. `pre-push` runs only what the pushed range touches (API tests / `cargo test` / `swiftc -parse`) — no E2E (many minutes; CI runs it, `PREPUSH_E2E=all` opts in): a push that edits spec files only prints a reminder to run **`make test-e2e-changed`**, which runs the spec files edited since main (committed or not) — and never the mesh suite. `--no-verify` bypasses either. ESLint (`eslint.config.js`) is correctness-only, with no formatting rules. The frontend's cross-file globals are listed there by hand, so a NEW global shared between classic scripts must be added to that list. The `Lint` job in `tests.yml` runs the same checks over the whole tree and is part of `All tests green`.

**E2E tests** use Playwright against `http://127.0.0.1:8080` (config: `playwright.config.js`, tests in `tests/e2e/`). Two projects: `unit` (fast, deterministic — pure-logic + UI flows; excludes `@mesh`) and `mesh` (multi-peer; only `@mesh`). Specs import `test`/`expect` from `tests/e2e/fixtures.js` (not `@playwright/test` directly) so coverage can be layered in transparently.

**Benchmark** (`tests/bench/`, project `bench`) is a third project with its own
`testDir`, so it cannot be collected by `unit` or `mesh` however they are
grepped — `make test` and `make test-mesh` never run it. Three specs:
`app-bench.spec.js` measures the app before any call (`app-startup`,
`app-connect`, `app-memory` — it runs first by name, so startup and memory are
taken on a machine that has not yet spent twenty minutes encoding video, and
`make bench-app` runs it alone); `mesh-bench.spec.js` sweeps room size,
noise-suppression mode, join latency and host migration for **voice**;
`video-bench.spec.js` asks the same four questions
of **camera and screen** (`video-scale`, `video-background`, `screen-share`,
`video-join-latency`), pinned to `p2p-only` so a run states its topology rather
than inheriting one — the SFU side is not in the harness. All three read the
app's OWN instrumentation back out (`networkUsageSnapshot()`,
`conn.webrtcStats`, Navigation/Paint Timing, CDP `Performance.getMetrics`), and
write a self-contained HTML dashboard, NDJSON and CSV to `bench-results/`
(gitignored).

The one thing read straight from `getStats()` is the outgoing
picture (resolution / fps / `qualityLimitationReason`), because the app records
audio stats only — without it a room that buckled to 320x180 would look thrifty. The HTML is the one to open and the one to share — it carries the
machine, the network label and the caveats in the page, so a screenshot of it
cannot be quoted without its conditions. `scripts/bench-data.mjs` builds the one
model that the markdown and the HTML both render, so the two can never disagree
about a number; `scripts/bench-html.mjs` is the renderer (inline SVG, no CDN and
no chart library — it has to open from `file://`).
It asserts **no** performance thresholds — only liveness, so a zero means "cost
nothing", never "never connected". Chromium's fake mic is replaced with a
seeded speech-shaped WAV (`make bench-audio`), because the built-in 440 Hz sine
would put Opus far below its real bitrate and understate every number; its fake
camera is replaced for the same reason with a seeded Y4M scene
(`make bench-video`, ~80 MB, gitignored) — a moving subject over a textured room
with per-frame grain, since the built-in bouncing ball encodes at a fraction of
`CAMERA_MAX_BITRATE`. A run is published to the public docs by
`make bench-publish` (`docs/benchmarks.md` between its `<!-- bench-results -->`
markers, plus `docs/benchmark.html`) — manual, never CI, exactly like
`make coverage-badge` and for the same reasons. Read `docs/benchmarking.md`
before quoting any of it: every peer shares one browser on loopback, so latency
is a floor and CPU/RSS are whole-room totals.

The app half turns on two facts that a refactor could quietly break. Readiness
is `domContentLoadedEventEnd` **because** `main.js` is a classic script at the
end of `<body>` and the bootstrap runs in a `DOMContentLoaded` listener — add
`defer` or make it a module and that mark stops meaning "usable". And heap
figures come from CDP after a forced `HeapProfiler.collectGarbage`, never from
`performance.memory`, which is quantized to 100 KB buckets.

**Across versions**: `make bench-publish` also appends one summary line to
`docs/bench-history.ndjson` — the only benchmark output that IS committed, and
what the *Across versions* section of the report and dashboard is drawn from
(`make bench-history` prints it). Each row carries the version, commit, machine
and network label; rows whose machine or label differ from the newest are kept
but left out of the trend, and an unmeasured scenario is stored as `null` rather
than `0`. `scripts/bench-history.mjs` owns the file; nothing but a publish
writes to it.

**Mesh tests** (`tests/e2e/mesh.spec.js`, tagged `@mesh`) spin up a real local PeerServer (the `peer` dev dep) and drive N isolated Chromium contexts through real PeerJS signaling + WebRTC — covering room formation, rename propagation, audio mesh, and host migration. They use Chromium fake-media flags + `--disable-features=WebRtcHideLocalIpsWithMdns` (loopback ICE) and run with `retries: 2`. The app points PeerJS at the local broker via `localStorage['peerjs-server']` (read by `peerServerOptions()` in `main.js`; defaults to `{}` = cloud broker in production). Kept out of `make test`/`make test-e2e` so the fast suite stays flake-free.

**Coverage:** `make coverage-e2e` sets `COVERAGE=1`, which turns on the monocart V8 collector wired into `tests/e2e/fixtures.js`; the report is written to `coverage/` by `tests/e2e/coverage-teardown.js` — HTML plus lcov, and two machine-readable outputs CI reads (`coverage-summary.md`, `coverage-report.json`). Normal test runs never load the coverage dependency. `make coverage-rust` needs a one-time `cargo install cargo-llvm-cov` + `rustup component add llvm-tools-preview` (the target prints these if missing).

The API suite writes to **`coverage-api/`**, not `coverage/`: monocart *clears* `coverage/` every time it generates, so anything else put there is destroyed by the next E2E run.

`scripts/coverage-report.mjs` folds all three into one markdown table (`make coverage-summary`). Every source is optional — a suite that was not run is reported as such rather than failing — so the same script serves a partial local run and CI. With `--write-badge` (`make coverage-badge`) it also rewrites the README badge between its `<!-- coverage-badge -->` markers, from `main.js`'s own line coverage. That target re-measures first, so the badge cannot be published off a stale report, and it fails loudly rather than no-op'ing when there is nothing to read.

**In CI** (`.github/workflows/scheduled-checks.yml`, weekly + on demand — not on every push), the `coverage` job runs all three, puts the table in the run summary and uploads the HTML as an artifact. It is `continue-on-error`, and so is each measurement leg inside it — coverage is information for the reviewer, never a merge gate, so it stays out of `all-tests-green`'s `needs:` (in `tests.yml`). **It writes nothing back to the repository** — the README badge is refreshed by hand with `make coverage-badge`, never by CI. It was a CI step once and could not be: `main`'s ruleset means the change has to arrive as a pull request, and a workflow's own `GITHUB_TOKEN` can neither open one (without a repository setting) nor produce one that is mergeable (the required check never reports on it). See `KNOWLEDGE/learning.md`. So the badge is as fresh as the last person to run the target — refresh it before a release, or whenever the number has visibly moved.

## Architecture

### Frontend (`src/`)

No framework, no bundler. The frontend is plain HTML/CSS/JS served as static files:
- `index.html` / `main.js` / `styles.css` — main app (~1150 lines of logic in `main.js`)
- `settings.html` — standalone page with its own inline `<script>`. It **duplicates** constants and helpers from `main.js` rather than importing them (no module system).
- `screen-popup.html`, `video-popup.html` — feature popups
- `version.js` — exports `VOXAL_VERSION` and `VOXAL_BUILD_DATE`
- `video-effects.js` — camera background blur / virtual backgrounds (see `docs/video-effects.md`), and both ends of the keyed camera ("Let others draw my scene"): the sender's second output (`keyedTrack()`: the person over flat key green, with two corner markers, drawn by the composite's own program) and the receiver's `KeyInProcessor` (`keyIn()`), which cuts a keyed peer out and draws that peer's scene on this device. Which peer gets which track, and the handshake, are `main.js`'s
- `device-tilt.js` — phones only: reads `deviceorientation` and publishes how far the camera has turned since a slowly-following baseline (yaw/pitch/roll), which `VideoEffects.setTilt()` hands to every local scene so the room stays put while the picture moves over it. With "Let others draw my scene" the same turn rides in the keyed frame as a 32-cell luma strip (`KEY_TILT`) a receiver reads and turns its own scene by. Loads before `video-scenes.js`; declares one global, `DeviceTilt`
- `video-scenes.js` — the catalogue of the six animated backgrounds (office, island, cyber café, mountain, countryside, neon-rain penthouse). All six are drawn by the scene engine (`module: true`, `src/scenes/`, below); this file keeps each one's original ray-marched shader (a pinhole camera, a sun and atmosphere, volumetric clouds, soft shadows, reflection and refraction, a camera tone curve) as its fallback when the module cannot load, and for `localStorage['scene-engine'] = 'legacy'`. Either way: no assets, relit to match the subject's light, with the subject's shadow and light wrap. Each is drawn into a small buffer, a different `JITTER` point per redraw, and the redraws are added up into a picture at the camera's own size (`RESOLVE_FRAG`, run by `resolveScene()` in `video-effects.js`), so a room that holds still is as sharp as the person; each scene says how big (`res`) and how often (`hz`) it is drawn (see *Animated scenes* in `docs/video-effects.md`). A keyed peer's receiver draws the same scene from the scene id and look in the sender's offer, measuring only where the person is from the keyed picture — so anything a scene reads must be one of those. A scene may ask the resolve for a **bloom** (`bloom` in its catalogue entry, read from the redraw's own mip levels; see *Neon rain* in `docs/video-effects.md`). A user can also add **scenes of their own** from a file (a 360° panorama or a `.glb` model): `src/scenes/custom.js` turns one into a scene definition, the list is `VideoScenes.customScenes()` and `byId()` answers for them too (entry marked `custom`); they are never offered to a keyed peer (`keyedReason()` = `custom`). See `docs/custom-scenes.md`
- `face-avatar.js` — the **avatar camera** (prototype, opt-in via `avatar-mode`): sends MediaPipe Face Landmarker's blendshapes + head pose (70 bytes/frame, `avatar-frame` over the data channel, relayed by the host) instead of video, and draws each sender's head on a Canvas 2D (no WebGL: one context per remote avatar would hit the 16-context limit). Borrows `video-effects.js`'s vision runtime (`VideoEffects.loadVisionRuntime()`), so it loads after it; declares one global, `FaceAvatar`. While `avatarSending()`, nothing may publish the camera as video. The sender picks which avatar it wears (`FaceAvatar.AVATARS`, `a` in `avatar-frame`; button on the self tile). `src/avatar/make.js` (ES module) draws all but the cartoon (no longer offered: the stand-in) and `pixel` (a mosaic over your own head, always sent as video): `gnm-head.js` is Google's GNM 3D head (the natural and `film` avatars, the blue head and the wireframe, its net: `coarse.js`), `toon-head.js` the drawn one (anime, manga, comic, painted, sketch; its face is painted by `toon-face.js`); hair (`hair.js`), clothes (`wear.js`) and accessories (`props.js`) are shared. An invented character is a **recipe** (`recipe.js`, 61 bytes; its lists only grow at their end): the ready-made ones are in `catalogue.js`, your own (`custom`) is made in the **avatar studio** (`studio.js`, a dialog both documents open through `FaceAvatar.openStudio()`) and sent as `p`. `me-<style>` ids are *Looks like me* in a style, not chips of their own (`LIKE_STYLES`: natural, film, comic, manga, anime, clear, yellow, blue, paint, sketch, pop, statue; no trademarks as names). The studio's option pictures and the chips: `node scripts/avatar-thumbs.mjs`. *Looks like me* (`me`: ~90 numbers measured on the sender's device by `traits-capture.js`, sent in `p` of `avatar-frame` once a second, drawn by `traits-head.js`; and, unlike every other avatar (`FaceAvatar.wearsPhoto()`; not `me-anime`), **a still picture of the sender's skin and hair**: the guided set-up (`setup.js`, `FaceAvatar.openSetup()`: front, left, right, up, down, the top of the head, then a choice of hair and of style) or, when skipped, the call's own frames give `photo-capture.js` its views, `photo-worker.js` fits GNM's shape (`photo-fit.js`) and paints one 1024x2048 JPEG (skin: `photo-bake.js`; hair: `photo-hair.js` and, all around the head, `photo-cap.js`, which every receiver only READS, to grow real locks from them with `hair.js`: `photo-locks.js`; a mouth that closes: `lips.js`), and `photo-style.js` draws it over in the style worn **before it leaves the device**, how that is lit being `photo-look.js`'s; named by `i` beside `p` and sent only on `avatar-photo-need`. The set-up's result is kept in IndexedDB until deleted (`avatar-me` below). Its hair page (*Change my hair*, also opened alone from the picker: `openSetup(opts, true)`) puts one of `HAIR_STYLES` on instead of the photo's own hair: `haircut.js`, sent as `c` beside `p`; the set-up and the studio share `controls.js`; `docs/avatar-lookalike.md`), all heads on ONE shared WebGL context copied to each 2D canvas; its asset `src/assets/avatar/gnm-head.bin` is baked by `make gnm-head`, the photo's `gnm-photo.bin` by `make gnm-photo`. Opt-in extras of the sender: hands (`avatar-hands`: MediaPipe Hand Landmarker, sent as `h` BESIDE the 70-byte frame because older builds refuse any other frame length; 3D ones in `src/avatar/hands.js` from `src/assets/avatar/hand-left.glb`) and tongue (`avatar-tongue`, MediaPipe has none: `src/avatar/tongue.js` runs a small network of our own in plain JS on 64 px around the mouth, weights in the committed `src/assets/avatar/tongue.bin`, trained by `scripts/tongue-train/`, which must build the same crop; how far it is out is the `tongueOut` byte, its side is sent as `t` and how far up it points as `u`, also beside the frame; the 3D heads' own tongue mesh is `src/avatar/gnm-tongue.js`). With `avatar-head-only` the camera IS sent, as video, with only the head replaced: `startHeadSwap()` wraps the raw camera BEFORE `maybeApplyVideoEffects()` (`wrapHeadSwap()` in `main.js`; `avatarCamera()` says `off`/`voice`/`head`/`full`, and `avatarSending()` is true for `voice` and `full` only). With `avatar-voice` there is **no camera at all**: `src/avatar/voice.js` moves the lips from the sent microphone track, so code in the camera's path must accept that there is no raw stream. An animated scene chosen as background is drawn behind the head by each receiver (`src/avatar/backdrop.js`, one WebGL context for all avatars; `b` in `avatar-frame`) and turned with the sender's phone (`v`, `VideoEffects.getTilt()` as the tilt strip's 32 bits); blur, images and custom scenes are not. A viewer walks round a peer's 3D avatar by dragging its tile (`wireAvatarWalk()` in `main.js`, `renderer.setAround()`, `walkRound()` in `src/avatar/stage.js`, `view.around` in the scene engine): local to that viewer, never sent. Round your own: the button on your tile, `setSelfWalk()`, which takes the drag from the scene. See `docs/avatar-camera.md`
- `src/scenes/` — the **scene engine** (see `docs/scene-engine.md`): ES modules loaded with `import()` the first time a scene marked `module: true` in `VideoScenes.SCENES` is drawn. `engine.js` runs **Three.js r186** (vendored at `src/assets/three/three.min.js`, MIT; rebuilt only by `make three-vendor` from the version pinned in `package.json` + `scripts/three-entry.mjs`) on the camera pipeline's OWN WebGL2 context, renders into a half-float target and ends with a raw-GL output pass that keeps the old scene contract (display-referred rgb, alpha = receiver × nearness from depth; a light on the left is an image flip, one render per redraw). Every draw starts with `renderer.resetState()` and ends with `restoreState()` — the Processor sets its GL state once and relies on it. `kit.js` holds shared generators (sky + IBL bake, planar mirror, terrain, facade windows, rain, glass, foliage); each scene is `src/scenes/<id>.js`. `post.js` is the camera's finish a scene asks for with `post: { ao, bloom, grade }` (ambient occlusion and an HDR bloom, between the render and the output pass; not the catalogue's `bloom`); `clouds.js` ray-marches volumetric cumulus once at build into an atlas (`cumulusAtlas()`, island and countryside). The pipeline only sees `VideoScenes.createRenderer(gl, id, opts)` → `{draw(fb, w, h, time, look, frame, view), dispose(), engine}`; a scene without a module is its old shader behind the same interface, and a module that fails to load falls back to that shader. Before `loseContext()`, call `VideoScenes.releaseContext(gl)`. Scene modules are linted as ES modules (their own block in `eslint.config.js`)
- PeerJS is bundled at `src/assets/peerjs.min.js` — never loaded from a CDN.
- The MediaPipe segmentation runtime (`src/assets/seg/vision_*`, ~12 MB) is the one exception to "everything is vendored": it is gitignored and staged out of `node_modules` by `seg-assets.sh` (run by `make seg-assets`, the desktop build targets, and the Vercel deploy's `vercel-build.sh`). Bundled into the Tauri app and served same-origin on web; `make cap-sync` strips it from the mobile bundles, which fetch it lazily from `web.voxal.app` — never from `presenceBase()`, which is the presence API. The experimental P3M-Net engine (`src/p3m-engine.js`, opt-in in Settings → Advanced) is the second: its 78 MB model and ONNX Runtime are downloaded by `vercel-build.sh` (`scripts/p3m-fetch.sh`, sha256-pinned, model from the `p3m-model-v1` prerelease) for the web deploy only — see `docs/p3m-evaluation.md`. `make cap-sync` strips it from the mobile bundles. The experimental BackgroundMattingV2 engine (`src/bgm-engine.js`) is the third: it is converted locally only (`make bgm-assets` → gitignored `src/assets/bgm/`), stripped from every build and deploy, and needs the fixed-camera reference's picture of the empty room (`Processor.syncBgm()` runs MediaPipe until it has one) — see `docs/bgm-evaluation.md`. The Apple Vision engine (`src/vision-engine.js`, `segmentation-engine=vision`) needs no assets at all and is **the default in the Tauri app on a Mac and in the iOS app** (never offered elsewhere). On the Mac it sends a downscaled RGBA frame to the Rust command `vision_foreground_mask` (`src-tauri/src/vision.rs`, macOS 14+) and gets the mask back as raw bytes; on iOS it sends a base64 JPEG to the Capacitor plugin `VisionMask` (`ios/App/App/VisionMaskPlugin.swift`, iOS 17+), mask back as base64. The app's local Swift plugins are registered by `MainViewController.capacitorDidLoad()` (Capacitor 8 only auto-registers `packageClassList`). Any command error, at start or 5 in a row mid-call, falls back to Longpipe (then MediaPipe). Because an absent `segmentation-engine` means Vision there, an explicit Longpipe choice on a Mac or iPhone is stored as `longpipe` (`VisionEngine.setSelected(false)`, called last by `setEngine()`). See `docs/apple-vision-evaluation.md`.

After any `src/` change, run `make cap-sync` to mirror changes to `ios/App/App/public/` and `android/app/src/main/assets/public/`.

### WebRTC topology

- **Signaling: star** — host maintains a `DataConnection` to every peer via PeerJS.
- **Audio: full mesh, always** — every peer opens a `MediaConnection` directly to every other peer (Opus, 16 kHz mono). Audio is never routed through a media server, under any setting — see `docs/video-routing.md`.
- **Video/screen: full mesh by default, optionally an SFU** — camera and screen-share are their own independent full-mesh `MediaConnection` sets (never audio's). `selectVideoTopology()` in `main.js` can route them through Cloudflare's Realtime SFU instead, gated by the `video-routing-mode` preference and never silently for a user who chose `prefer-p2p`/`p2p-only`. On the mesh a desktop Chromium sender leads its offer with VP9 (camera) / AV1→VP9 (screen) and a phone or WebKit receiver's answer pushes them back (`videoCallOptions()` / `videoAnswerOptions()`); through the SFU a camera is published as simulcast layers (`f`/`h`/`q`, named as `providerRef.rids`) and each receiver pulls one with Cloudflare's `asciibetical` step-down. See *Simulcast* and *Codec choice on the mesh* in `docs/video-routing.md`.
- **Camera: the outgoing track is chosen per peer** — with "Let others draw my scene" on and an animated scene picked, each mesh call's video sender carries either the composite (`localVideoStream`'s track) or the keyed track (`VideoEffects.keyedTrack(localVideoStream)`). `keyedFor(peerId)` decides: the peer advertised `caps: ['keyed-video-1']` and acked THIS call's `connectionId`, the current offer epoch and scene within 25 s. Every new call starts on the composite; only the keyed reconcile (`scheduleKeyedReconcile()`) moves one, and every `replaceTrack` on a video sender goes through `queueVideoSenderMutation()`. **Through the SFU the receiver chooses**: the SFU publish sender always gets the composite; while a receiver acks with `call: 'sfu'` the sender also publishes `<id>-video-keyed` on its own leg (`syncKeyedSfuPublish()`, named in `keyedOffer.ref`), and each capable receiver switches its own pull to it, make-before-break (`syncKeyedSfuPull()`). Needs `keyed-sfu-1` on both ends and on the host; no tilt strip through the relay. See *Keyed camera through the relay* in `docs/video-routing.md`. A phone's tilt rides in the keyed frame, not in a message: a 32-cell luma strip along the top edge, drawn only while every keyable peer advertises `keyed-tilt-1` and announced as `keyedOffer.tilt` (a change of it is a new epoch). Messages: `caps`/`keyedOffer` in `hello` and `peer-list`, `video-keyed`, `video-keyed-ready` (`PROTOCOL_VERSION` 5; table at the top of `main.js`).
- The room code IS the host's PeerJS peer ID.
- **Host migration**: when the host disconnects, all remaining peers follow the authoritative `deputyId`/`successorIds` chain broadcast in every `peer-list` and heartbeat. Migration uses a state machine (`idle`/`connecting`/`connected`/`migrating`) via `connectToHost(hostId, { mode: 'initial' | 'migration' })`. Success = first authoritative `peer-list` from the new host. Audio `MediaConnection`s to non-host peers are never torn down during migration.

### Tauri backend (`src-tauri/src/lib.rs`)

One Rust command: `update_ptt_shortcut` — re-registers the global shortcut. Emits three events to the frontend: `ptt-press`, `ptt-release`, `open-preferences`. Plugins: `tauri-plugin-global-shortcut`, `tauri-plugin-shell`, `tauri-plugin-deep-link`.

Capabilities/permissions are declared in `src-tauri/capabilities/default.json`. macOS entitlements are in `src-tauri/entitlements.plist` and `src-tauri/Info.plist` (not inline JSON in `tauri.conf.json`).

### Translations (`src/i18n.js`, `src/locales/`)

12 languages (en, fr, es, de, pt, ro, ru, uk, id, zh = zh-CN, ja, ar). **English is the markup and the call sites**, so
nothing is needed to render it and a failed locale fetch leaves a working English UI; every other language is
`src/locales/<code>.json`, fetched on demand. Markup: `data-i18n="key"` (text; with child elements only the first text
node changes), `data-i18n-html` (innerHTML, our own strings only), `data-i18n-title|placeholder|aria-label|alt`. Script:
`tr('js.key', 'English default {name}', { name })`, or `tr(key, { one, other }, { n })` for plurals (`Intl.PluralRules`).
A new `tr()` call or markup key needs its English in `en.json` (`make i18n-write` for the code ones; markup keys by hand)
and a value in **every** locale file — `make i18n-check` (part of `make lint`) fails otherwise.

- `tr()` must be called at use time, never at top level (a top-level `const` freezes English before the locale loads):
  use a function (`pttHintMobile()`, `videoRefText()`).
- A tagged element the page later rewrites itself (live status) is left alone by a language switch.
- Language = `localStorage['language']` (absent = follow `navigator.languages`); other windows follow via `storage`.
  `I18N.onChange(fn)` is where `main.js` rebuilds what it renders at runtime (talk hint, roster, rejoin bar).
- Arabic: layout stays LTR (the room geometry is measured in physical px); text gets `html[data-text-dir="rtl"]` +
  `unicode-bidi: plaintext`. Full mirroring is not done. Not translated: dev-mode diagnostics, `settings.html`'s inline
  script messages, `about.html`, `devlog.html`, popups.

### Settings window

On Tauri, settings open as a second `WebviewWindow` loading `settings.html`. On web/mobile, an in-page modal in `index.html` is used. Both share state via `localStorage`; the main window syncs changes via the `storage` event.

### Platform detection

```js
if (window.__TAURI__)                          // Tauri desktop
else if (window.Capacitor?.isNativePlatform()) // iOS / Android
else                                           // plain web
```

Every Tauri/Capacitor-specific feature must be guarded this way.

In CSS, the head inline script tags `<html>`: `is-native` is **Capacitor mobile
only** (portrait-locked, one column), while the Tauri desktop app carries
`is-web` **plus** `is-desktop-app` — it is a resizable desktop window, so it
takes the same layout regimes as desktop web.

### Desktop window shape (Tauri)

The Mac window is part of the layout, not a fixed frame around it.
`applyDesktopWindowShape()` in `main.js` sizes it from the room's configuration:
opening the chat grows the window to the right by exactly the drawer's width
(`body.chat-side`, reserved as `padding-right` on `body`), and a live camera or
screen gives it the landscape shape the desktop web app uses (stage left, roster
+ PTT railed right — the `html.is-web` grid at ≥861px). Both are reversible: the
plain voice column is remembered, including a size the user chose themselves, and
handed back. The chat's share is a **delta** on the window as it is
(`applyDesktopChatGrowth()`, pinned chat only): grow right if the screen has room,
else shift left and grow, else (already full width) open inside; closing gives
back exactly the recorded `{width, shift}`. Called from `toggleChatPanel()`,
`setChatMode()` and the separator's release; it is not part of the shape.
`applyDesktopWindowShape()` is called from `updateVideoStage()` and
`showScreen()`; a no-op off Tauri. It resizes only when the configuration
(`desktopShapeKey()`: stage or voice) changes — `updateVideoStage()`
runs it on every resize, and re-asserting the shape there snapped back every
manual resize, title-bar double-click and tile. Needs `core:window:allow-set-size` (plus the
position/scale permissions for the on-screen nudge) in
`src-tauri/capabilities/default.json`.

**Full screen and macOS window placement** are the user's shape. `lib.rs`
makes the main window a full-screen primary window, adds View → Toggle Full
Screen (⌃⌘F), and registers its Window menu as the app's
(`set_as_windows_menu_for_nsapp`), which is what makes macOS 15 add Fill,
Center, Move & Resize and Full Screen Tile to it. While the window is full
screen, zoomed/filled (`isMaximized()`) or tiled (`desktopFramePlaced()`: the
frame against `currentMonitor().workArea` — three edges, or one corner at half
size each way, within `DESKTOP_TILE_SLACK` for Sequoia's tile margins),
`desktopShapeStandsDown()` is true: `applyDesktopWindowShape()` resizes
nothing, no voice size is recorded, and the chat takes its strip from the room
only if a voice column is left (`chatBesideRoom()`), else it overlays. There is
no tile event — every non-own resize re-reads it. Leaving full screen waits
`DESKTOP_FULLSCREEN_SETTLE_MS` for macOS's restore animation; leaving a tile
records the new frame as the voice column at once. The main window is built in `lib.rs`'s `setup` (`"create": false`
in `tauri.conf.json`) because only a builder takes the `on_new_window` handler
that lets the segmentation diagnostic pop out (`window.open('about:blank')`,
see *Looking at the cutout* in `docs/video-effects.md`); every other URL is
denied, so `window.open` still does nothing in the app.

### Phone video stage — the chrome is one thing

On the immersive (phone) stage the room's chrome is a single state, published as
`body.stage-chrome-hidden` and toggled by a tap on the video (`_onStageTap()` →
`setStageChrome()`): the control row, the edge handles **and the room header**
come and go together. The header is deliberately NOT one of `STAGE_PANELS` — a
pull-down handle for it had to live at the top of the screen, which on a PWA and
in the Capacitor apps is under the system status bar, where the gesture never
reaches the page.

Everything in that chrome **overlays** the picture and reserves nothing, so the
tiles never reflow when it moves: `applyImmersiveStageInsets()` pins the grid's
`padding-top` at 0 and publishes `--stage-inset-top` (the header's measured
height) only for things that must clear it — the self-view badge's top corners
and the self camera tile's own flip/background buttons.

**Sideways, a room with a camera on IS the landscape room.** The landscape
reflow (`@media (orientation: landscape) and (max-height: 600px)`) is the room's
layout whether or not anybody is sharing: same grid, header across the top, talk
column on one side (`data-hand` picks which), participants behind their handle.
It is qualified `:not(.video-stage-desktop)` — the **desktop** stage is the one
regime with a room shape of its own, and `updateVideoStage()` publishes that
class for it. What video adds is a LAYER, not a layout: `#video-stage` is
absolute against the room at `z-index: 0`, so the picture fills the window and
the room's own chrome stands on it (header and talk column at `z-index: 21`,
panels at 40). A control the user has already learned never moves because a
picture arrived.

The talk button is the one deliberate exception, and it earns it: the picture is
the whole window sideways, so it leaves the grid's talk column and takes the
bottom of the room, full width and centred, with its buttons on ONE line
underneath (three labelled buttons do not fit in a 263px column, and wrapped
they walk up the screen). The hint and the status line are `display: none`
there for the same reason — they sit between the mic and that row. So
`--stage-inset-bottom` is the band the controls stand in, in both orientations,
and `--stage-inset-top` is the header's bottom.

In that layout the header is a row of the room's grid, so hiding the chrome
takes its **ink, not its space** (`visibility`), exactly as the control row does
— sliding it by its own height would leave the top of it on screen, and pulling
it out of the flow would reflow the room.

**A picture fills its tile, unless the crop is one you cannot afford.**
`stageVideoFit()` chooses `object-fit` per tile from the picture's own shape
against the tile's, and it uses TWO limits because the two crops differ: a tile
narrower than the picture loses the sides (a face is in the middle — allowed
generously) while a tile wider loses the top and bottom (that is the head —
barely allowed at all). A shared screen is never cropped at any shape.
`applyStageVideoFit()` re-runs on every layout pass and on each video's
`loadedmetadata`, since the intrinsic size arrives with the first frame.

`.room-bottom-bar` itself **paints nothing** in video mode: there is no slab
behind the controls, in either orientation. Each control carries the glass
instead (`--glass-tint` / `--glass-sheen` / `--glass-blur`, declared on the bar),
so the video runs unbroken between them. The talk button's accent **ring** is the
one thing that never changes — only its fill turns to glass. Because the bar
paints nothing, a tap on its bare background is a tap on the picture and toggles
the chrome both ways (`initStagePanelHandles()` hands it to `toggleStageChrome()`
— `#video-stage` does not extend under the bar, so the stage never sees it).

Anything that hides in there takes its **ink, not its space** (`visibility`,
never `display`; a border goes `transparent`, never `none`). The bar is
bottom-anchored, so anything that collapses drags the talk button down — and the
mic has to be on the same pixel in a voice room and a video one. The one
exception is the chrome put away: then the mic is alone on the picture and
slides straight down onto the bar's bottom edge (`translate` by `--ptt-drop`,
measured in `applyImmersiveStageInsets()`), and back up when the chrome returns. Upright the hint
and the status line are therefore reserved; **sideways** they are `display: none`,
because the talk button has left the landscape room's talk column and there is no
line-up left to keep.

`--stage-safe-top` (`:root`, floored at 24px under `html.is-native`) is what
keeps the header's buttons clear of an overlaid status bar. The immersive stage
also lifts `.screen`'s 480px cap — the stage is `inset: 0` on the room, so the
room's width IS the picture's width.

### Promo films (`docs/promo.html`)

Two marketing films that are also their own exporter, in ONE self-contained
page (served by GitHub Pages; opens from `file://` too): `intro` ("Voxal in
30 s", the original cut) and `backgrounds` ("Virtual backgrounds", 48 s — the
camera pipeline of `docs/virtual-backgrounds.md` step by step: segmentation,
edge cleanup, the relit 3D scene, the composite's layers, keyed sending, the
catalogue). `FILMS` is the registry: duration, `layout`, `scenes`, `chapters`,
`hero`, background focus/hits, `score`. `renderFrame(ctx, W, H, t, { film, subs })`
draws any frame from `t` alone — no clock, no state between frames, no
`Math.random()` — in design units where the short side is 1080, so 16:9, 1:1 and
9:16 share one timeline and only the film's layout differs; with no `film` it is
the original, pixel for pixel. In the second film everything inside the camera
tile is in *picture units* (1000 tall, origin centre), and the person is ONE
symmetric width function `personW(y)` from which the outline, the mask test and
the blocky mask are all derived. Each score is synthesised once through an
`OfflineAudioContext` from the shared `synthKit()`. Export encodes with
WebCodecs (H.264 or VP9, AAC or Opus) and writes the MP4/WebM with the page's
own muxers (`MUX`); without WebCodecs it falls back to a real-time
`MediaRecorder` pass. With no narration the export is the original film under
its original name (`voxal-30s-…`). The fonts (Archivo, IBM Plex Mono) and the
app icon sit base64 in the last `<script>`; `make promo-assets` rewrites that
block. Everything else is edited in place — there is no build step.

**Shorter cuts.** "Virtual backgrounds" also comes in 15 s and 30 s
(`FILMS['backgrounds-15' | 'backgrounds-30']`, the page's Length switch,
`?film=backgrounds&cut=15`). A cut owns nothing but its edit — `makeCut(base,
{ edl })` lists stretches of the 48 s timeline; it draws the original's frames
at the mapped time, plays the original's score with every event moved
(`remapKit`), and speaks the original's narration lines that lie wholly inside
a kept stretch, from the original's recording (`cutVoice`, line by line). At a
join the camera tile glides (`glide`) and its picture cross-fades
(`cutJoin`). A join must fall where the captions of both stretches are out of
frame; the spec checks no narration line straddles one. Steps in the copy are
renumbered per cut (`steps`).

**On-screen text** follows the Language menu too: every string the films draw
goes through `TX('English')`, translated by the `screen-text` JSON block
(keyed by the English; `*…*` marks the highlighted run, `{name}`-style
placeholders are filled after lookup). With no language, or English, every
frame is pixel-identical to the original. `RL` holds the frame's language:
system font fallbacks per script (`LANG_FONTS`), Arabic drawn `rtl` without
per-glyph tracking, Chinese/Japanese wrapped on `Intl.Segmenter` words, and
a translation too wide for its place is narrowed (`maxW` / `fitDraw`), never
the English. The spec draws every film through and fails on a line drawn
without all 11 translations, or a translation nothing draws (`TX_SEEN`).

**Narration** is a JSON block in the page (`<script type="application/json"
id="narration">`): per film, cues with a start `t` and a slot `max`, the text
in all 12 app languages, and per-language `spoken` spellings for the voice only.
It drives the burned-in subtitles directly and the voice through
`scripts/promo-voice.mjs` (`make promo-voice`), which records each line, fits
it to its slot (ffmpeg `atempo`, up to 1.25×), places it, and writes one
classic script per film and language that registers itself on `VOX_VOICE`
(the only data loading that works from `file://`). `ENGINE=say` (macOS) writes
**drafts** to `docs/promo-voice/draft/`, gitignored, because Apple's licence
forbids publishing its system voices; `ENGINE=openai` (`OPENAI_API_KEY`) writes
the publishable tracks to `docs/promo-voice/`, which the page prefers. Each
recording carries `narrationHash()` of its lines (computed identically in the
page and the script), so the page flags a stale one. The music ducks under
each line (`mixNarration()`). `tests/e2e/unit-promo.spec.js` pins determinism,
the container layout, the narration's coverage and slots, the mix, subtitle
wrapping, the original file name, the on-screen translations and the cuts.

### Presence (optional)

Auth token + org ID stored in `localStorage`. All API calls go through `presenceBase()` which reads `localStorage['service-url']` with fallback to `https://voxal.app`. Deep links from the auth flow arrive via `voxal://auth?token=…` (desktop) or `postMessage` (web) and are handled by `handleDeepLink()` — always validate the `state` parameter against `sessionStorage`.

## Key conventions

### Adding a Tauri IPC command
1. Define in `lib.rs` with `#[tauri::command]`
2. Add to `tauri::generate_handler![...]`
3. Call via `window.__TAURI__.core.invoke('command_name', { arg })` in JS, guarded with `if (window.__TAURI__)`
4. Add plugin permissions to `src-tauri/capabilities/default.json`

### DOM helpers
`main.js` uses `$('id')` = `document.getElementById('id')`. `settings.html` uses `$id('id')`.

### Microphone access
Always call `getMicStream()`, not `navigator.mediaDevices.getUserMedia` directly. With "join muted" mode, `stream` is `null` until first speak — use `connectOutgoingAudioToPeers()` (not raw `peer.call`) for outgoing audio at join time.

Release a `getMicStream()` result with **`stopMicStreamFully(stream)`**, never `stream.getTracks().forEach(t => t.stop())`. On the RNNoise path the returned stream is a graph *destination*: stopping its tracks leaves the real microphone (`_rnnoiseOriginal`) running and the source node summed into the shared worklet.

A setting that `getMicStream()` reads (`noise-suppression`, `mic-device-id`) is only sampled at acquisition, so changing one mid-call does nothing on its own — call **`reacquireMicForRoom()`** after writing it. It re-acquires and `replaceTrack`s every live sender without renegotiating, and is a no-op outside a room.

### Camera access

`startVideoShare()` wraps the raw `getUserMedia` stream with
**`maybeApplyVideoEffects()`** when a background effect is selected, so
`localVideoStream` may be a *canvas capture* rather than the device. Release it
with **`stopStreamTracks(stream)`**, never `stream.getTracks().forEach(t => t.stop())`
— exactly the `stopMicStreamFully()` rule, for exactly the same reason: the real
camera hangs off the processed stream as `_effectsOriginal`, and stopping only
the visible tracks leaves it capturing with the indicator light on.

Anything that needs the device itself (settings, `enabled` gating) must go
through **`rawCameraStream(stream)`**.

On a phone the camera is a **facing mode** (`_cameraFacing`), never a stored
device id: Settings → Video → Camera lists front/back there
(`syncCameraFacingSelect()`, `chooseCameraFacing()`). It is session state, back to
front on leaving a room. Every self-view, the Settings preview included, is
mirrored by CSS unless `data-facing="environment"`.

On a computer with two or more cameras, a chevron beside the room's Camera
button (`#room-camera-select`, `refreshRoomCameraPicker()`) writes
`camera-device-id` and, on a live camera, swaps it through `swapLiveCamera()`
(the flip's own code path: acquire first, keep the old one on failure).

Changing the background mid-call goes through **`applyVideoBackground(mode)`**.
It only swaps a track when crossing off↔on; blur↔image is a shader uniform, so
no renegotiation reaches the far side. Same for `flipCamera()`, which repoints
the effect via `VideoEffects.setSource()` instead of replacing anything, and for
**`VideoEffects.setStrength(v)`** (the blur-radius slider), which never crosses
off↔on at all. See `docs/video-effects.md`.

With "Let others draw my scene" (`send-subject-only`) the camera sender is
**per peer**, so never assume every video sender holds
`localVideoStream.getVideoTracks()[0]`: a mesh call may be on the pipeline's
keyed track. A track swap goes through `swapLocalVideoTrack()`, which picks per
sender (`keyedFor()`), and nothing may be left on the keyed track when the
pipeline stops — it ends with it, and that peer's picture would freeze
(`stopStreamTracks()` closes any such call first). On the receiving side
**`conn.remoteVideoStream` stays the raw incoming stream**, keyed frames and
all. What a tile, the camera viewer or the pop-out shows comes from
**`displayVideoStreamFor(peerId, conn)`**: the cut-out's canvas stream while one
is ready or closing, `null` (a placeholder) while keyed frames arrive with no
cut-out, otherwise the raw stream. Receiver state lives in `_keyedReceivers`,
never on `conn`, which the host copy-replaces.

### localStorage keys (defined as constants at top of `main.js`, duplicated in `settings.html`)

| Key | Constant | Purpose |
|---|---|---|
| `pseudo` | — | Display name |
| `ptt-shortcut` | — | Keyboard shortcut |
| `presence-api-token` | `PRESENCE_TOKEN_KEY` | Auth token |
| `presence-org-id` | `PRESENCE_ORG_KEY` | Selected org |
| `service-url` | `SERVICE_URL_KEY` | API base URL override |
| `metered-app-name` | `METERED_APP_STORE_KEY` | metered.ca TURN app name |
| `metered-api-key` | `METERED_API_STORE_KEY` | metered.ca TURN API key |
| `turn-fallback` | `TURN_FALLBACK_KEY` | Fallback relay override: JSON `RTCIceServer[]`, or `[]` to disable (Settings → Advanced → Fallback relay) |
| `jitter-buffer` | `JITTER_BUFFER_KEY` | Playout jitter buffer: `auto` (adaptive) or 0–500 ms (Settings → Advanced → Jitter buffer) |
| `anon-turn-url` | `ANON_TURN_URL_KEY` | Override for the anonymous TURN credential endpoint (default: same-origin `/api/ice-servers` on web) |
| `viewport-readout` | `VIEWPORT_READOUT_KEY` | `true` shows the dev-mode viewport readout in a room (window / screen / `dvh` / safe-area measurements + a red bar at `bottom: 0`); absent = off. Needs Dev mode too. Settings → Advanced |
| `peerjs-server` | — | PeerJS broker override (`peerServerOptions()`); test/self-host only |
| `theme` | `THEME_KEY` | `dark` / `light` / `system` |
| `mic-prompt-count` | `MIC_PROMPT_COUNT_KEY` | How many separate visits made the user answer a mic prompt (drives the persistence hint) |
| `mic-hint-dismissed` | `MIC_HINT_DISMISSED_KEY` | Hides that hint. Written by both its ✕ and the Settings → Advanced toggle, via `setMicHintEnabled()` |
| `noise-suppression` | `NOISE_SUPPRESSION_KEY` | `rnnoise` / `browser` / `off`. A change re-acquires the mic live via `reacquireMicForRoom()` |
| `mic-device-id` | `MIC_DEVICE_KEY` | Selected microphone; same live re-acquire on change |
| `video-mode-enabled` | `VIDEO_MODE_KEY` | Whether the room offers the Camera / Screen controls. Absent means "never chosen" = on (`readVideoModeEnabled()`) |
| `video-routing-mode` | `VIDEO_ROUTING_KEY` | `prefer-p2p` / `allow-sfu` (default) / `p2p-only` — camera/screen-share routing ONLY, never audio (Settings → Advanced → Video routing). See `docs/video-routing.md` and `selectVideoTopology()` |
| `seg-assets-url` | `VideoEffects` internal | Override for where the background-effects WASM runtime is fetched from (default: same-origin on web/Tauri, `https://web.voxal.app/assets/seg/` on mobile); self-host/test only |
| `sfu-server` | `SFU_SERVER_OVERRIDE_KEY` | SFU allocation endpoint override (`{sessionUrl, trackUrl}`); test/self-host only |
| `video-background` | `VideoEffects.STORAGE_KEY` | `off` (absent) / `blur` / `preset:<id>` / `custom`. The camera background effect. `<id>` is a scene in `video-scenes.js` (`office` / `island` / `cybercafe` / `mountain` / `countryside`); the old image ids (`aurora` / `dusk` / `studio` / `linen`) still read as the nearest scene via `VideoScenes.LEGACY`. Declared **only** in `video-effects.js` — a second `const` in `main.js` would be a load-time `SyntaxError` (see *Shared classic scripts*). Applied live by `applyVideoBackground()`. See `docs/video-effects.md` |
| `video-resolution` | `VideoEffects.FULLHD_KEY` | Absent (Full HD) / `off` (720p; `fhd`, from the opt-in build, still reads as on) — **desktop only** Full HD, **on by default**: `cameraCaptureCap()` asks for 1920x1080, `cameraMaxBitrate()` rises to `CAMERA_MAX_BITRATE_FHD` (2.5 Mbps) and the scene buffer starts at `SCENE_SCALE_MAX`. Settings → Video → *Full HD video*. A change is a new capture, so `onFullHDChanged()` stops and restarts a running camera (also from the `storage` listener); never read on a phone (`readFullHD()` is false there). Declared only in `video-effects.js` |
| `scene-light` | `VideoEffects.SCENE_LIGHT_KEY` | Absent (`auto`: match my room — the scene is lit like the light the camera measures on you) / `morning` / `midday` / `afternoon` / `evening` / `night` / `clock` (the light of the local hour) / `screen` (light mode a bright day, dark mode the evening). Settings → Video → *Scene light*, and a copy in the full-window preview. Only the look's exposure and tint are chosen (`VideoScenes.chosenLight()`), so the camera pipeline draws and OFFERS it (`Processor.fixLight()`) and a keyed peer sees the same light with nothing added to the protocol; a keyed receiver never applies its own. Cached in `video-effects.js`, which listens to `storage` itself, so the preferences window needs no bridge. Declared only in `video-effects.js` |
| `custom-scenes` | `VideoScenes.CUSTOM_KEY` | The scenes a user added (Settings → Video → Background, the cube chip): a JSON list of at most `CUSTOM_MAX` (12) `{id: 'u-' + 8 hex, kind: 'panorama' \| 'model', name, size, thumb, options}`; the file itself is in IndexedDB `voxal-bg`/`images` under `scene:<id>`, never uploaded. Selected as `video-background` = `preset:<id>`. Written only through `VideoEffects.addCustomScene()` / `removeCustomScene()` / `updateCustomScene()`; every window follows it through `storage` (`VideoScenes.onCustomChange()`). See `docs/custom-scenes.md` |
| `blur-strength` | `VideoEffects.STRENGTH_KEY` | Blur radius as a fraction of the frame's long side, `0.02`–`0.20` (default `0.08`, stored as an absence). Settings → Video → Blur strength (beneath the background picker). Applied live by `VideoEffects.setStrength()` — a uniform change, so it never swaps a track. Declared only in `video-effects.js`, same rule as above |
| `edge-sharpness` | `VideoEffects.SHARPNESS_KEY` | How hard the cut-out's edge is, `0`–`1` (default `0.5`, stored as an absence). Settings → Video → Edge sharpness. One preference drives the feather, the smoothstep window and the dilate together via `_edgeProfile()` — moving one without the others is a hard edge with a wasted uniform. Applied live by `Processor.applyEdge()`; uniforms only, so no track swap |
| `detection-quality` | `VideoEffects.QUALITY_KEY` | `battery` / `balanced` / `high` (default, stored as an absence) — the segmentation-rate ladder, i.e. how often you are picked out of the frame again. Settings → Video → Detection accuracy. The adaptive step-down under load still applies on every rung. Applied live by `Processor.applyQuality()` |
| `light-adapt` | `VideoEffects.LIGHT_ADAPT_KEY` | Absent (on) / `off` — brighten the segmenter's own downscaled copy of the frame in a dim or backlit room, never the published picture. Settings → Video → Adapt to low light. Applied live by `Processor.applyLightAdapt()` |
| `bg-reference` | `VideoEffects.REFERENCE_KEY` | Absent (on) / `off` (`on`, from the opt-in build, still reads as on). **Fixed camera**: compare the cut-out with a picture of the empty room, captured from the room's background popover through the full-window guide `#video-ref-guide` (`startVideoReferenceCapture()`: leave → 5 s countdown, beeps on 3-2-1 → capture → flash + shutter click → "come back, don't move the camera"; `VideoEffects.captureReference()` does the capture). Idle until a picture exists. The picture itself is memory-only, never stored; switching this off forgets it (`refreshReference()`, also run by the main window's `storage` listener). Declared only in `video-effects.js`. See `docs/video-effects.md` |
| `background-tilt` | `VideoEffects.BACKGROUND_TILT_KEY` | Absent (on) / `off` — **phones only**: an animated scene turns with the phone (`DeviceTilt`), behind the camera's picture and behind an avatar. Settings → Video → *Move the background with my phone* (`index.html`'s modal only; hidden off mobile). A change runs `syncBackgroundTilt()`, which starts/stops the sensor from live state. Declared only in `video-effects.js` |
| `send-subject-only` | `VideoEffects.SUBJECT_ONLY_KEY` (mirrored, not re-declared, as `VIDEO_SUBJECT_ONLY_KEY`) | Absent (**on**) / `off` (`on`, from the opt-in build, still reads as on) — same polarity as `light-adapt`. It only acts with an animated scene and a capable, acked peer (mesh, or through the relay with `keyed-sfu-1`). **Let others draw my scene**: with an animated scene, a capable mesh peer is sent the person over key green and draws the scene itself. Settings → Video, under the picker's hint (main-window modal and `settings.html`; the card is hidden on Capacitor), with a live status line from `keyedStatus()`, and per peer in the dev-mode device-info popover (*Drawn scene*: what we send them, what they send us, `_buildKeyedSection()`). A change runs `refreshKeyedSend()` — per-peer `replaceTrack`, never `applyVideoBackground()` — also from the main window's `storage` listener. Receiving is a capability (`localCaps()`), not this setting. Declared only in `video-effects.js`. See *Keyed sending and receiving* in `docs/video-effects.md` |
| `chat-log` | `CHAT_LOG_KEY` | The room's chat transcript: `{roomCode, savedAt, messages}` (a message carries `replyTo`), capped at `CHAT_LOG_MAX` (200) and sharing the rejoin snapshot's `REJOIN_TTL_MS`. Restored by `loadChatLog(code)` only when `roomCode` matches the room being joined, and cleared wherever `clearRejoinSnapshot()` is |
| `chat-width` | `CHAT_WIDTH_KEY` | Width of the chat drawer in px, set by dragging its separator (`#chat-resizer`). Clamped to `CHAT_WIDTH_MIN`–`CHAT_WIDTH_MAX` and to 90% of the window on read, so a narrower window never leaves the drawer hanging off |
| `chat-open` | `CHAT_OPEN_KEY` | Present (`1`) only when the drawer was left open. Absent means shut, the default. Restored on entry by `chatOpensOnEntry()` → `applyChatAutoOpen()` (called from `showScreen('room')`) when the window is wide enough to dock it, never on a phone's immersive stage. Written by the collapse icon, the edge handle, the palette and the shortcut — never by leaving a room. A close that did not go through those still suppresses the restore for the rest of that room, via `_chatCollapsedHere` |
| `chat-panel-mode` | `CHAT_MODE_KEY` | How the chat is shown on a desktop-sized device (never offered on a phone — `chatModesOffered()`): absent = `pinned` (a column: docked beside a stage, `chat-side` in the Mac voice room, the Mac window grows for it), `overlay` (a drawer/card over the room, no reflow, no scrim, never resizes the window), `window` (the panel's own nodes moved into an `about:blank` window, `openChatWindow()`; every lookup inside the panel goes through **`chatEl(id)`**, never `document.getElementById`). Picked from the chat header (`setChatMode()`); `chatLayoutMode()` is what applies (a `window` chat that could not pop out is laid out as pinned) |
| `roster-panel-mode` | `ROSTER_MODE_KEY` | Desktop video stage only: absent = `pinned` (the rail column) / `overlay` (the stage takes the rail's column and the rail floats on it as ONE card, drawn by `#screen-room::before` behind the roster and the talk button). Picked from the rail's header (title, modes, collapse — the chat's header minus the window mode). Published as `body.roster-overlay` by `applyRosterPanel()` only while `body.video-stage-desktop` |
| `roster-panel-hidden` | `ROSTER_HIDDEN_KEY` | `1` = the participants rail is put away on the desktop stage (`body.roster-hidden`); the mic stands alone at the bottom centre of the picture with no card behind it, wearing the phone stage's glass (hint hidden). `#stage-handle-roster` wears an icon like the chat's, is on screen in every desktop-stage state (riding the rail's edge while open) and toggles it — a click button there, a drag only on the phone stage |
| `emoji-recent` | `EMOJI_RECENT_KEY` | The emoji picker's Recent row, most recent first, capped at `EMOJI_RECENT_MAX`. Seeded from `CHAT_REACTIONS` rather than starting empty |
| `self-video-corner` | `SELF_VIDEO_CORNER_KEY` | Where the minimized self-view badge was dragged. An edge of the stage and how far along it, as `<side>:<pos>` (`left` / `right` / `top` / `bottom`, `pos` `0`–`1`) — with `:tuck` appended when it was pushed off that border and left there, showing only `SELF_BADGE_PEEK` of itself. Or the band either side of the mic on a phone (`barl` / `barr`), which exists only while `selfBadgeBarSlots()` measures room for it; a badge parked in one is drawn at an edge meanwhile, without losing the choice (`effectiveSelfBadgePlacement()`). A corner written by an older build (`tl` / `tr` / `bl` / `br`) still reads as the same spot |
| `video-codec` | `VIDEO_CODEC_KEY` | Diagnosis only, never written by the app: `default` leaves the engine's own video codec order (no VP9/AV1 preference on the mesh, no demotion in answers). Read at each call |
| `avatar-mode` | `FaceAvatar.MODE_KEY` (mirrored as `AVATAR_MODE_KEY`) | `1` / absent (off) — the camera goes out as an avatar (face frames, no video, never video as a fallback); Preview shows the avatar. Written with `avatar-style` by one picker (`FaceAvatar.renderPicker()` → `choose()`): the mask button on your own tile (`#avatar-popover`) and Settings → Video → *Avatar* (both documents). A change restarts a running camera (`onAvatarModeChanged()` → `restartCamera()`, also from the `storage` listener). `?avatar=1` turns it on for one page load without writing it. See `docs/avatar-camera.md` |
| `avatar-style` | `FaceAvatar.STYLE_KEY` | The avatar YOU wear, an id of `FaceAvatar.AVATARS`: absent (`3d`, also what a stored `cartoon` reads as) / `me` (looks like you, and sends a still picture of your skin and hair, `docs/avatar-lookalike.md`; `me-film` … `me-statue`: that picture drawn over in that style; `me-anime`: without it; picking it with no pictures yet opens the set-up) / `custom` (yours, from `avatar-custom`; without it reads as `3d`) / `film1`–`film4`, `anime1`–`anime4`, `manga1`–`2`, `comic1`–`3`, `paint1`–`2`, `sketch1` (`src/avatar/catalogue.js`) / `3d` (a face from the peer id) / `face1`–`face4` / `blue` / `wire` / `pixel` (pixelated face: forces `head` mode, so switching to or from it restarts a running camera). Sent as `a` in every `avatar-frame` and drawn by everybody, so an id is never renamed; unknown = the cartoon. Applied live, no camera restart; `face-avatar.js` listens to `storage` itself. `?avatar=3d` picks `3d` (and avatar mode) for one page load. Pictures of the chips: `node scripts/avatar-thumbs.mjs` |
| `avatar-pixel-size` | `FaceAvatar.PIXEL_KEY` | Size of the pixelated face's area in percent, `50`–`120` (default `100`, stored as an absence). Slider in the avatar popover and Settings → Video (both documents, `FaceAvatar.renderPixelSize()`), shown only while `pixel` is worn. Read at every picture, so no restart |
| `avatar-head-only` | `FaceAvatar.HEAD_KEY` (mirrored as `AVATAR_HEAD_KEY`) | `1` / absent (off) — with an avatar on, send the camera's picture with only the head replaced; your real hands stay in front of it (`cutHands()`, always on here, `avatar-hands` or not). Switch in the call's avatar popover and Settings → Video (both documents). A change restarts a running camera, like `avatar-mode`. See *Only your head* in `docs/avatar-camera.md` |
| `avatar-voice` | `FaceAvatar.VOICE_KEY` (mirrored as `AVATAR_VOICE_KEY`) | `1` / absent (off) — *No camera, use my voice*: with an avatar on, its lips follow the microphone track the room is sent (shut while muted) and the camera is never asked for, on any path. Wins over `avatar-head-only`; `pixel`, and *Looks like me* without kept pictures, read as `3d` meanwhile. Switch in the call's avatar popover and Settings → Video (both documents), written through `FaceAvatar.setVoice()`, which also turns `avatar-mode` on. A change restarts a running camera, like `avatar-mode`. See *With your voice only* in `docs/avatar-camera.md` |
| `avatar-seed` | `FaceAvatar.SEED_KEY` | The face the random 3D avatar (`3d`) wears, a uint32: rolled anew at every pick of it in the picker, sent as `s` in `avatar-frame`; absent = from the peer id |
| `avatar-hands`, `avatar-tongue` | `FaceAvatar.HANDS_KEY`, `FaceAvatar.TONGUE_KEY` | `1` / absent (off) — Settings → Video → *Show my hands* / *Show my tongue* (both documents): what YOUR avatar sends besides the face. Read by the tracker at every tick, so a change in either window is live with no bridge and no camera restart. See *Hands* and *Tongue* in `docs/avatar-camera.md` |
| `avatar-custom` | `FaceAvatar.RECIPE_KEY` | The avatar made in the studio, as its wire text (`src/avatar/recipe.js`, 84 characters). Written only through `FaceAvatar.saveRecipe()`, which also wears it (`avatar-style` = `custom`); every window follows through `storage`. Sent as `p` of `avatar-frame` while worn |
| `avatar-me` | `FaceAvatar.ME_KEY` | Present (a timestamp) = the guided set-up's result is on this device: the real picture and the traits, in IndexedDB `voxal-avatar`/`me`. Written only through `FaceAvatar.saveMe()` / `forgetMe()`; every window follows through `storage`. While present the call measures nobody. Never sent as such: only the picture in the style worn |
| `avatar-hair` | `FaceAvatar.CUT_KEY` | The haircut chosen for *Looks like me* in place of the hair of the pictures, as its wire text (`src/avatar/haircut.js`, 20 characters); absent = their own hair. Written only through `FaceAvatar.saveCut()` (`''` removes it); `forgetMe()` removes it too; every window follows through `storage`. Sent as `c` beside `p` of `avatar-frame` |
| `avatar-custom-thumb` | — (`THUMB_KEY` in `face-avatar.js`) | Its small picture (a JPEG `data:` URL) for the picker's chip on this device; never sent |
| `avatar-shading` | — (read in `face-avatar.js`) | Diagnosis only, never written by the app: `plain` draws the 3D head without the finer skin, hair, eyes and cast shadows (`src/avatar/gnm-shading.js`); so does `?shading=plain`. Read at each head's creation. See *Finer shading* in `docs/avatar-camera.md` |
| `scene-engine` | — (read in `video-scenes.js`) | Diagnosis only, never written by the app: `legacy` draws every animated scene with its old fragment shader instead of its Three.js module. Read at each renderer creation |
| `seg-diagnostic` | `VideoEffects.DIAGNOSTIC_KEY` | Diagnosis only, never written by the app: `1` opens the segmentation diagnostic panel (raw mask / blend / dilate / feather / matte / final, one inference at a time) when the camera effect starts; so does `?segdiag=1` in the URL (`?segdiag=compare` opens it on the *Engines* tab: every engine live on the same camera, your self tile split into one tile per engine — local only, via `VideoEffects.selfView()`), or `VideoEffects.openDiagnostic()`. Off = one boolean test per frame. See *Looking at the cutout* in `docs/video-effects.md` |
| `seg-diagnostic-window` | `VideoEffects.DIAGNOSTIC_WINDOW_KEY` | `1` = the segmentation diagnostic opens in its own window (`window.open` of a blank same-origin page this window keeps drawing into) instead of over the room. Written by the panel's ⧉/⇲ button and Settings → Advanced → Segmentation debug; on the web it only auto-opens from a click |
| `room-active` | `ROOM_ACTIVE_KEY` | Transient. Main window → preferences window: a call is live, so `settings.html` must not run its `getUserMedia` device-label probe (it would kill the call). Cleared on leave and on load |
| `echo-test-request` | `ECHO_BRIDGE_REQUEST_KEY` | Transient. Desktop preferences window → main window: `{action:'start'\|'stop', at}` (see below) |
| `echo-test-state` | `ECHO_BRIDGE_STATE_KEY` | Transient. Main window → preferences window: `{running, text, kind, at}` |
| `net-usage-request` | `NETWORK_USAGE_REQUEST_KEY` | Transient. Preferences window → main window: `{watching, at}` — ask to be fed bandwidth samples (see below) |
| `net-usage-state` | `NETWORK_USAGE_STATE_KEY` | Transient. Main window → preferences window: `{inRoom, current, history, at}` |

### Cross-window command bridge (desktop)

`settings.html` cannot run the network ("Test over network") echo test — it has no
module system, so `fetchIceServers()`, `opusSdpTransform()` and the RNNoise
capture path do not exist there. Instead it writes a request to
`echo-test-request`; the main window's `storage` listener runs the real
implementation and publishes progress to `echo-test-state`, which the
preferences window mirrors. Note a `storage` event never fires in the window
that wrote the value, and writing an identical value fires nothing — hence the
`at` timestamp and the writer's optimistic render.

The Settings → Advanced **network usage** panel uses the same channel for the
same reason: `settings.html` has no `connections` map and no `RTCPeerConnection`,
so it cannot measure anything. It writes `net-usage-request` `{watching:true}`;
the main window samples on its 5 s stats tick and publishes `net-usage-state`.
Sampling is *not* gated on a watcher — only publishing is — so the 10-minute
history is already populated when the panel opens.

### Shared classic scripts (`src/net-usage.js`)

Anything both `index.html` and `settings.html` need should go in a plain classic
script both documents load with `<script src>`, the way `version.js` already is —
**not** hand-duplicated into `settings.html`. `net-usage.js` holds the usage
constants, `formatBitrate()` and the chart renderers; `video-effects.js` holds
the camera background pipeline, its mode and strength storage, and the two
controls both documents render (`renderPicker()`, `renderStrength()`).
`video-scenes.js` holds the animated scenes the picker offers and must load
*before* `video-effects.js`, which builds its presets from it; it declares one
global, `VideoScenes`. Its GLSL lives in template literals, so a backtick in a
shader comment ends the string — and `patch`, `cast` and `half` are reserved words
in GLSL ES 3.00. It reads exactly one texture, `uNoise`, a lattice of random bytes
the module generates itself (`noiseTexture()`), on texture unit 8.
`emoji-data.js` is the same *kind* of file but only `index.html` loads it —
`settings.html` has no chat. It is **generated** (`make emoji-data`, from
Unicode's `emoji-test.txt`) and declares exactly one global, `EMOJI_GROUPS`;
everything that reads it lives in `main.js`. Two constraints: such a script must load *before* `main.js`
(which uses its constants), and a `const`/`let` declared there must not also be
declared in `main.js` — classic scripts share one global lexical scope, so a
duplicate declaration is a load-time `SyntaxError`. That is why the background
mode's key is reached as `VideoEffects.STORAGE_KEY` rather than re-declared.

### Chat over the call

A message that arrives surfaces briefly beside the person who sent it
(`showChatPeek()`), whether or not the chat panel is open — anchored, the bubble
is the only thing that says *which person in the room* is talking. `layoutChatPeeks()`
picks the shape every pass: beside the name where there is space, **under** the
name where there is not (a phone), and the old stack over the stage only when
there is no roster row to point at — that last shape stands down while the panel
is open, since it would be a second copy of the transcript.

A reaction peeks as the bare glyph and then **flies** to the message it belongs
to (`flyChatReactPeek()`): one CSS keyframe fed a measured distance, so nothing
runs per frame. It is announced by `noteChatReactionApplied()` *after* the
transcript re-renders — `applyChatReaction()` returns `'added'`/`'removed'`.

The composer understands `@name` (matched against the roster, longest name
first, never sent on the wire), a reply (`replyTo`), `:shortcode` (the emoji
catalog's own Unicode names) and `+:shortcode` (react to the last message). A
body that is nothing but emoji, up to `CHAT_JUMBO_MAX`, is printed large.

`↑` on an empty composer reaches back for your own last message while it is
still yours to correct — `CHAT_EDIT_WINDOW_MS` (5 min) — and falls through to
answering the last thing anyone said when there is nothing of yours in the
window. An edit goes out as `chat-edit` and the **host** enforces both rules: it
stamped `at`, so it owns the clock, and it takes the sender id from the
connection, so a peer can never rewrite somebody else's line. `editedAt` on the
message is what prints "(edited)".

On a touch screen (`@media (hover: none)`) the per-row reply/react strip is
gone: a 450 ms press on a row opens a bottom sheet (`openChatMessageMenu()`)
with Reply / React / Edit / Copy text, and a press on a reaction chip prints who
reacted (`openChatReactionMenu()`) — the chip's `title` is a hover and a phone
has none. `chatPeekViewport()` keeps a bubble from being drawn under the open
drawer, and `fitChatPeekRunWidths()` squeezes a run onto ONE line before letting
it wrap. `body.chat-overlay` (from `chatOverlaysRoom()`) is what publishes the
scrim wherever the drawer covers the room, so tapping away from it works in
landscape too. The scrim covers the whole window; `.room-bottom-bar` is lifted
above it (`z-index: 39` vs the scrim's 38) while one is up, so the talk button is
neither dimmed nor un-tappable.

### Keyboard shortcuts in a room

`⌘/Ctrl+K` opens the quick-actions palette; `⌘/Ctrl+U` camera, `⌘/Ctrl+⇧+U`
screen, `⌘/Ctrl+B` the chat drawer. (`⌘E` was the camera key and never reached
the page — macOS takes it for "Use Selection for Find" — so each entry in
`ROOM_ACCEL_SHORTCUTS` carries a LIST of keys: the first is printed, the rest
still work.) They are handled before the focused-text-field guard (a modifier
combination means the same inside the composer), but
`matchesShortcut(e)` wins — a user who bound push-to-talk to one of them keeps
it. The palette's contents come from the room's own buttons
(`commandPaletteActions()`), so a control that is not on screen is not an action.

### Theme
Applied before first paint via inline `<script>` at the top of both HTML files. `data-theme` on `<html>`. Dark is the default; light overrides via `html[data-theme="light"]`; system uses `@media (prefers-color-scheme: light) { html[data-theme="system"] }`.

### Release versioning
`make release VERSION=x.y.z` syncs version across `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src/version.js`, `android/app/build.gradle` (also increments `versionCode`), and `ios/App/App.xcodeproj/project.pbxproj` (`MARKETING_VERSION`; also increments `CURRENT_PROJECT_VERSION`). Omit `VERSION` to auto-bump the patch.
