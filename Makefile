.PHONY: help run run-web gen-build-info dev debug build build-debug build-signed build-web install clean lint i18n-check i18n-write agent-skills agent-skills-check hooks check test \
        test-rust test-api test-e2e test-e2e-changed test-mesh coverage coverage-rust coverage-e2e \
        coverage-api coverage-summary coverage-badge bench bench-app bench-audio bench-video \
        bench-report bench-publish bench-history \
        cap-sync cap-ios cap-android build-android docs release release-official release-core sync-version \
        seg-assets face-assets rvm-assets rvm-clean p3m-assets p3m-fetch p3m-clean bgm-assets bgm-clean lab-assets lab-clean matting-footage matting-bench integration-footage integration-bench emoji-data promo-assets promo-voice scene-preview three-vendor gnm-head gnm-photo likeness-test tongue-assets tongue-clean tongue-test

# Default target
help:
	@echo "voxal — available targets:"
	@echo ""
	@echo "  run          Start the Tauri desktop app (release)"
	@echo "  run-web      Serve the web version locally on http://localhost:8080"
	@echo "  dev          Start Tauri in dev mode (hot reload, no URL scheme)"
	@echo "  debug        Build debug bundle if needed, then launch it"
	@echo "  build        Build the Tauri desktop app (release binary, unsigned — no key needed)"
	@echo "  build-signed Build release with updater signing (requires key)"
	@echo "  build-debug  Build the Tauri desktop app (debug bundle — registers voxal:// scheme)"
	@echo "  build-web    Bundle the web version into dist/"
	@echo "  seg-assets   Stage the background-effects runtime into src/assets/seg"
	@echo "  face-assets  Fetch the avatar camera's face and hand models (prototype)"
	@echo "  likeness-test  Local page to test the look-like-me 3D head on a real face (docs/avatar-likeness.md)"
	@echo "  tongue-assets  Download Google's face landmarks (45 MB, optional: the look-like-me photo) into src/assets/tongue"
	@echo "  tongue-test  Local page: is your tongue followed, and how fast on this computer?"
	@echo "  gnm-head     Re-bake the avatar camera's 3D head from Google's GNM (needs Python)"
	@echo "  gnm-photo    Re-bake what the look-like-me avatar's photo needs (needs Python)"
	@echo "  rvm-assets   Stage the EXPERIMENTAL RVM matting engine (GPL-3.0; local + web previews only) into src/assets/rvm"
	@echo "  p3m-fetch    Download the EXPERIMENTAL P3M-Net engine (model + ONNX Runtime, sha256-pinned) into src/assets/p3m"
	@echo "  p3m-assets   Convert P3M-Net from its official checkpoint yourself (needs PyTorch) into src/assets/p3m"
	@echo "  bgm-assets   Convert the EXPERIMENTAL BackgroundMattingV2 engine (MIT; needs PyTorch) into src/assets/bgm"
	@echo "  lab-assets   Download + convert the matting CANDIDATES (local measurement only, never deployed) into src/assets/lab"
	@echo "  matting-footage Build the matting benchmark's footage (known alpha) into bench-results/matting"
	@echo "  matting-bench Score MediaPipe / Longpipe / RVM on it through the real pipeline; ARGS=... passes options"
	@echo "  integration-footage Fetch the real clips of tests/bench/integration/clips.csv (Pexels) as frames"
	@echo "  integration-bench Real clips into the scenes, per compositing variant + a blind A/B judging page; ARGS=..."
	@echo "  promo-assets Re-embed the icon and fonts in docs/promo.html (the films page)"
	@echo "  promo-voice  Record the films' voice-over; ENGINE=say (drafts) | openai, FILMS=, LANGS= narrow it"
	@echo "  scene-preview Render the animated backgrounds to PNG (scene-previews/); ARGS=... passes options"
	@echo "  three-vendor Rebuild src/assets/three/three.min.js from the pinned three version"
	@echo "  cap-sync     Sync web assets to iOS & Android"
	@echo "  cap-ios      Open Xcode (iOS)"
	@echo "  cap-android  Open Android Studio"
	@echo "  build-android Build signed release AAB for Google Play"
	@echo "  install      Check prereqs, then install npm + Rust dependencies"
	@echo "  release      Build signed release and publish to GitHub (ad-hoc DMG signature allowed)"
	@echo "  release-official Same as release, but refuses an ad-hoc-signed DMG (requires Developer ID)"
	@echo "  sync-version Sync package.json/Cargo.toml/version.js/Android/iOS to tauri.conf.json's version (no bump, no commit)"
	@echo "  docs         Serve architecture flow docs on http://localhost:8090"
	@echo "  check        Run Rust type-check (no binary)"
	@echo "  lint         ESLint over all JS + rustfmt check (what the pre-commit hook runs on staged files)"
	@echo "  hooks        (Re)install the git hooks in .githooks/ (npm install does this automatically)"
	@echo "  test         Run all test suites (check + Rust tests + Playwright)"
	@echo "  test-rust    Run Rust unit tests"
	@echo "  test-e2e     Run fast Playwright E2E tests (unit project)"
	@echo "  test-e2e-changed Run only the E2E spec files you edited since main (what pre-push used to run)"
	@echo "  test-mesh    Run multi-peer WebRTC E2E tests (mesh project)"
	@echo "  coverage     Generate Rust + E2E + API coverage reports"
	@echo "  coverage-rust Generate Rust coverage report (cargo-llvm-cov)"
	@echo "  coverage-e2e Generate E2E JS coverage report (Playwright + monocart)"
	@echo "  coverage-api Generate API handler coverage (node --test)"
	@echo "  coverage-summary Print one markdown summary of whatever has been measured"
	@echo "  coverage-badge Re-measure main.js and rewrite the README coverage badge"
	@echo "  bench        Run the performance benchmark (voice + video + app), then write an HTML dashboard + CSV"
	@echo "  bench-app    Run only the app benchmark: startup, time to connect, memory"
	@echo "  bench-report Re-render the newest run (HTML + CSV + markdown), without re-measuring"
	@echo "  bench-publish Publish the newest run to docs/benchmarks.md + docs/benchmark.html"
	@echo "  bench-history Print how the app's numbers have moved across published versions"
	@echo "  clean        Remove build artifacts"
	@echo ""

# ── Desktop (Tauri) ───────────────────────────────────────────────────────────

run: seg-assets face-assets
	npm run tauri build -- --no-bundle
	./src-tauri/target/release/voxal

dev: seg-assets face-assets
	npm run tauri dev

# Build and run the debug .app bundle (registers voxal:// URL scheme).
# Rebuilds only when Rust sources or config have changed.
debug:
	@APP="src-tauri/target/debug/bundle/macos/Voxal.app"; \
	NEEDS_BUILD=0; \
	if [ ! -d "$$APP" ]; then \
		NEEDS_BUILD=1; \
	elif [ "src-tauri/src/lib.rs"         -nt "$$APP" ] || \
	     [ "src-tauri/src/main.rs"        -nt "$$APP" ] || \
	     [ "src-tauri/Cargo.toml"         -nt "$$APP" ] || \
	     [ "src-tauri/tauri.conf.json"    -nt "$$APP" ] || \
	     [ "src-tauri/entitlements.plist" -nt "$$APP" ] || \
	     [ "src-tauri/Info.plist"         -nt "$$APP" ] || \
	     find src/ -newer "$$APP" | grep -q .; then \
		NEEDS_BUILD=1; \
	fi; \
	if [ "$$NEEDS_BUILD" = "1" ]; then \
		echo "→ Building debug bundle..."; \
		$(MAKE) gen-build-info; \
		npm run tauri build -- --debug || exit 1; \
	else \
		echo "→ Bundle up to date, skipping build."; \
	fi; \
	echo "→ Launching Voxal (debug)..."; \
	open "$$APP"

build: gen-build-info seg-assets face-assets rvm-clean p3m-clean bgm-clean lab-clean tongue-clean
	@echo "→ Building release (unsigned, no updater artifacts). Use 'make build-signed' to sign."
	npm run tauri build -- --config '{"bundle":{"createUpdaterArtifacts":false}}'

build-signed: gen-build-info seg-assets face-assets rvm-clean p3m-clean bgm-clean lab-clean tongue-clean
	@export TAURI_SIGNING_PRIVATE_KEY="$${TAURI_SIGNING_PRIVATE_KEY:-$$(cat ~/.tauri/voxal.key 2>/dev/null)}"; \
	if [ -z "$$TAURI_SIGNING_PRIVATE_KEY" ]; then \
		echo "Error: No signing key found."; exit 1; \
	fi; \
	if [ -z "$$TAURI_SIGNING_PRIVATE_KEY_PASSWORD" ]; then \
		printf "Signing key password: "; \
		read -s TAURI_SIGNING_PRIVATE_KEY_PASSWORD; echo; \
		export TAURI_SIGNING_PRIVATE_KEY_PASSWORD; \
	fi; \
	npm run tauri build

build-debug: gen-build-info seg-assets face-assets rvm-clean p3m-clean bgm-clean lab-clean tongue-clean
	npm run tauri build -- --debug
	@echo ""
	@echo "Debug bundle: src-tauri/target/debug/bundle/macos/Voxal.app"
	@echo "Open it once to register the voxal:// URL scheme with macOS."

# ── Web ───────────────────────────────────────────────────────────────────────

# Stamps src/build-info.js with the real commit + build timestamp, consumed
# by about.html / settings.html / the in-page about modal. Used by the web
# build (mirroring what Vercel generates via vercel.json's buildCommand, since
# deployed src/ is served as-is with no `make` step) and by every native
# build (Tauri via build/build-debug/build-signed, Capacitor via cap-sync).
gen-build-info:
	@COMMIT=$$(git rev-parse --short HEAD); \
	BUILD_DATE=$$(date -u +%FT%TZ); \
	echo "window.VOXAL_COMMIT='$$COMMIT';window.VOXAL_WEB_BUILD_DATE='$$BUILD_DATE';" > src/build-info.js

# Regenerates src/emoji-data.js (the chat picker's catalog) from Unicode's own
# emoji-test.txt. Committed output — this is not part of any build; run it when
# a new Unicode emoji release is worth picking up.
emoji-data:
	@node scripts/gen-emoji-data.mjs

# Re-embeds the app icon and the two fonts at the end of docs/promo.html (the
# films page, a single self-contained file). Run it after the icon changes.
promo-assets:
	@node scripts/promo-assets.mjs

# Records the voice-over of docs/promo.html from the narration block inside it:
# one track per film and language. ENGINE=say (macOS, the default) makes local
# drafts in docs/promo-voice/draft/, which git ignores — Apple's licence does
# not allow publishing its voices; ENGINE=openai (needs OPENAI_API_KEY) makes
# the tracks to publish, in docs/promo-voice/. FILMS= and LANGS= take
# comma-separated lists (LANGS, not LANG: that one is the shell's locale).
promo-voice:
	@node scripts/promo-voice.mjs --engine $(or $(ENGINE),say) $(if $(FILMS),--film $(FILMS)) $(if $(LANGS),--lang $(LANGS))

# Renders the six animated background scenes to PNG files (and a contact sheet)
# in scene-previews/, so a change to src/video-scenes.js can be looked at.
# Options go through ARGS, e.g.  make scene-preview ARGS="mountain --person"
# (see the header of scripts/scene-preview.mjs).
scene-preview:
	@node scripts/scene-preview.mjs $(ARGS)

# Rebuilds src/assets/three/three.min.js, the Three.js the animated backgrounds
# load, from the version pinned in package.json plus the addons named in
# scripts/three-entry.mjs (one file: the app has no import map). Committed,
# like peerjs.min.js; run it only when that version or that list changes.
# Bake the avatar camera's 3D head from Google's GNM (Apache-2.0) into the one
# file the app draws, src/assets/avatar/gnm-head.bin — committed, so this is
# only for changing scripts/gnm-convert.py. See docs/avatar-camera.md.
gnm-head:
	@sh scripts/gnm-head.sh

# And what the photo of the "looks like me" avatar needs besides (head shapes, the
# skin's layout, the landmarks' places): src/assets/avatar/gnm-photo.bin, committed
# too. Only for changing scripts/gnm-photo.py. See docs/avatar-lookalike.md.
gnm-photo:
	@sh scripts/gnm-photo.sh

# A page, for this computer only, to check on a REAL face whether a 3D head
# shaped from the camera looks like its owner (docs/avatar-likeness.md). Not
# part of the app; sends and stores nothing.
likeness-test: seg-assets face-assets
	@node scripts/avatar-likeness/test-page.mjs

# Google's GLR-small face landmarks on ONNX Runtime, 45 MB, for the photo of the
# avatar that looks like you (docs/avatar-lookalike.md; the tongue used it once,
# hence the names). Optional: without it MediaPipe's landmarks are used. Gitignored,
# deleted before every desktop build and stripped from build-web and the mobile
# apps; the web deploy takes it only on request.
tongue-assets:
	@sh scripts/tongue-fetch.sh

tongue-clean:
	@rm -rf src/assets/tongue

# A page, for this computer only, that shows how your tongue is read and what a
# look costs. Not part of the app; sends and stores nothing.
tongue-test: seg-assets face-assets
	@node scripts/tongue-test/server.mjs

three-vendor:
	@npx --yes esbuild@0.25.10 scripts/three-entry.mjs --bundle --minify --format=esm \
	  --legal-comments=inline --outfile=src/assets/three/three.min.js --log-level=warning
	@npx --yes esbuild@0.25.10 scripts/three-gltf-entry.mjs --bundle --minify --format=esm --external:three \
	  --legal-comments=inline --outfile=src/assets/three/gltf-loader.min.js --log-level=warning
	@sed -i.bak -E 's#from ?"three"#from"./three.min.js"#g' src/assets/three/gltf-loader.min.js && rm -f src/assets/three/gltf-loader.min.js.bak
	@cp node_modules/three/LICENSE src/assets/three/LICENSE

# Stages the ~12 MB MediaPipe vision runtime into src/assets/seg/. The copy
# itself lives in seg-assets.sh so this target and the Vercel deploy
# (vercel-build.sh) share one definition of it — see docs/video-effects.md.
seg-assets:
	@sh seg-assets.sh

# The avatar camera prototype's Face Landmarker model (3.6 MB, sha256-pinned,
# gitignored) into src/assets/seg/. Never fatal for the targets that use it:
# without it, picking an avatar turns the camera off with a message.
face-assets:
	@sh scripts/face-fetch.sh || echo "⚠ Face Landmarker model unavailable; avatars will not work"

# The matting evaluation's RVM engine (docs/matting-evaluation.md). GPL-3.0
# weights: staged for local benchmarking and for web PREVIEW deploys
# (vercel-build.sh; previews only with PREVIEW_ENGINES=1, production only with RVM_ASSETS=1), gitignored, deleted before every
# desktop build (rvm-clean) and stripped from the mobile apps (cap-sync).
rvm-assets:
	@sh scripts/rvm-assets.sh $(ARGS)

rvm-clean:
	@rm -rf src/assets/rvm

# The P3M-Net evaluation's engine (docs/p3m-evaluation.md). MIT, but 78-156 MB
# of converted weights, never committed. The web deploy downloads them
# (vercel-build.sh → p3m-fetch); locally either download the published model
# (p3m-fetch) or convert the official checkpoint yourself (p3m-assets). Deleted
# before every desktop build (p3m-clean) and stripped from build-web and the
# mobile apps: the web deploy is the only build that carries them.
p3m-fetch:
	@sh scripts/p3m-fetch.sh

p3m-assets:
	@sh scripts/p3m-assets.sh $(ARGS)

p3m-clean:
	@rm -rf src/assets/p3m

# The BackgroundMattingV2 evaluation's engine (docs/bgm-evaluation.md). MIT,
# 10-20 MB per converted model plus ONNX Runtime Web, never committed and in no
# build yet: converted locally from the official checkpoint (needs PyTorch).
# Deleted before every desktop build (bgm-clean) and stripped from build-web
# and the mobile apps.
bgm-assets:
	@sh scripts/bgm-assets.sh

bgm-clean:
	@rm -rf src/assets/bgm

# The matting candidates (docs/matting-candidates.md): MODNet, PP-HumanSeg,
# PP-MattingV2, SGHM, BiRefNet lite, RMBG-1.4, MediaPipe multiclass, run by
# src/lab-engine.js. Downloaded and converted locally for the matting bench
# only — some carry licences Voxal cannot ship (RMBG-1.4) — so they are deleted
# before every desktop build (lab-clean) and stripped from every other build
# and deploy. Needs uv (Python venvs under .cache/lab).
lab-assets:
	@sh scripts/lab-assets.sh $(ARGS)

lab-clean:
	@rm -rf src/assets/lab

# The matting evaluation: footage with a known alpha (public-domain clip and CC0
# rooms, downloaded once into bench-results/), then every engine through the
# real pipeline on it. ARGS=... passes options (see scripts/matting-bench.mjs).
matting-footage:
	@node scripts/matting-footage.mjs $(ARGS)

matting-bench: seg-assets
	@node scripts/matting-bench.mjs $(ARGS)

# Real webcam-style clips (tests/bench/integration/clips.csv, fetched from Pexels
# into bench-results/integration/footage) through the real pipeline into the
# scenes, under compositing variants, plus a blind A/B judging page.
# See docs/integration-evaluation.md. ARGS=... passes options.
integration-footage:
	@node scripts/integration-footage.mjs $(ARGS)

integration-bench: seg-assets
	@node scripts/integration-bench.mjs $(ARGS)

run-web: gen-build-info seg-assets face-assets
	@command -v npx >/dev/null 2>&1 || { echo "npx not found — install Node.js"; exit 1; }
	@mkdir -p src/.well-known/appspecific
	@[ -f .devtools-workspace-uuid ] || uuidgen > .devtools-workspace-uuid
	@printf '{"workspace":{"root":"%s","uuid":"%s"}}\n' "$$(pwd)" "$$(cat .devtools-workspace-uuid)" \
		> src/.well-known/appspecific/com.chrome.devtools.json
	@echo "Serving web app on http://localhost:8080"
	npx --yes serve src -l 8080

build-web: gen-build-info seg-assets face-assets
	mkdir -p dist
	cp -r src/* dist/
	@rm -rf dist/assets/rvm dist/assets/p3m dist/assets/bgm dist/assets/lab dist/assets/tongue
	@echo "Web app copied to dist/"

# ── Mobile (Capacitor) ────────────────────────────────────────────────────────

cap-sync: gen-build-info
	npx cap sync
	@# The vision runtime is fetched from the service at runtime, not shipped:
	@# 12 MB of WASM in every App Store / Play download, for a feature most
	@# users never turn on, is not a trade worth making. The 250 KB model stays
	@# bundled — it is small and saves a round-trip. (The scenes are shaders:
	@# there is no background artwork to ship at all.)
	@rm -f ios/App/App/public/assets/seg/vision_* \
	      android/app/src/main/assets/public/assets/seg/vision_* \
	      ios/App/App/public/assets/seg/face_landmarker.task \
	      android/app/src/main/assets/public/assets/seg/face_landmarker.task \
	      ios/App/App/public/assets/seg/hand_landmarker.task \
	      android/app/src/main/assets/public/assets/seg/hand_landmarker.task \
	      ios/App/App/public/assets/seg/hair_segmenter.tflite \
	      android/app/src/main/assets/public/assets/seg/hair_segmenter.tflite
	@rm -rf ios/App/App/public/assets/rvm android/app/src/main/assets/public/assets/rvm
	@rm -rf ios/App/App/public/assets/p3m android/app/src/main/assets/public/assets/p3m
	@rm -rf ios/App/App/public/assets/bgm android/app/src/main/assets/public/assets/bgm ios/App/App/public/assets/lab android/app/src/main/assets/public/assets/lab ios/App/App/public/assets/tongue android/app/src/main/assets/public/assets/tongue

cap-ios: cap-sync
	npx cap open ios

cap-android: cap-sync
	npx cap open android

build-android: cap-sync
	@JAVA_HOME="$$( /usr/libexec/java_home 2>/dev/null || echo /opt/homebrew/Cellar/openjdk/26.0.1/libexec/openjdk.jdk/Contents/Home )"; \
	export JAVA_HOME; \
	cd android && ./gradlew bundleRelease
	@echo ""
	@echo "Signed AAB: android/app/build/outputs/bundle/release/app-release.aab"
	@echo "Upload this file to Google Play Console."

# ── Misc ──────────────────────────────────────────────────────────────────────

install:
	@missing=0; \
	if ! command -v npm >/dev/null 2>&1; then \
		echo "Error: npm not found."; \
		echo "Install Node.js 18+ first: https://nodejs.org/"; \
		echo "Or, if you have Homebrew: brew install node"; \
		missing=1; \
	fi; \
	if ! command -v cargo >/dev/null 2>&1; then \
		echo "Error: cargo not found."; \
		echo "Install Rust with rustup: curl https://sh.rustup.rs -sSf | sh"; \
		missing=1; \
	fi; \
	if ! xcode-select -p >/dev/null 2>&1; then \
		echo "Error: Xcode Command Line Tools are missing."; \
		echo "Install them with: xcode-select --install"; \
		missing=1; \
	fi; \
	if [ "$$missing" -ne 0 ]; then \
		echo ""; \
		echo "After installing the missing tools, rerun: make install"; \
		exit 1; \
	fi
	@echo "→ Installing npm dependencies..."
	npm install
	@echo "→ Fetching Rust crates..."
	cd src-tauri && cargo fetch
	@$(MAKE) --no-print-directory seg-assets

# Build a signed release and publish it as a GitHub Release.
# If VERSION is set (for example: make release VERSION=1.2.3), it syncs:
# - package.json version
# - src-tauri/tauri.conf.json version
# - src-tauri/Cargo.toml version
# - src/version.js VOXAL_VERSION + VOXAL_BUILD_DATE
# - android/app/build.gradle versionName
# and increments android/app/build.gradle versionCode by 1.
# Without VERSION, it auto-bumps patch version from tauri.conf.json.
#
# main is protected (PR only, no bypass), so the bump is committed on
# release/vX.Y.Z and opened as a PR; the build waits until it is merged, then
# tags the merged commit on main. RELEASE_MERGE=1 merges that PR for you.
# Run it from an up-to-date main.
#
# "release" allows an ad-hoc-signed DMG (ALLOW_ADHOC_DMG=1 by default).
# "release-official" refuses ad-hoc signing — use it once Developer ID
# signing/notarization is configured.
release:
	@$(MAKE) release-core ALLOW_ADHOC_DMG=1

release-official:
	@$(MAKE) release-core ALLOW_ADHOC_DMG=

release-core:
	@command -v gh >/dev/null 2>&1 || { echo "Error: gh CLI not installed (https://cli.github.com)"; exit 1; }
	@git diff --quiet && git diff --cached --quiet || { \
		echo "Error: working tree has uncommitted changes. Commit or stash before releasing."; \
		exit 1; \
	}
	@# main only changes through a PR, so the version bump travels as one. It must start
	@# from main as it is on GitHub, or the release PR would carry unrelated commits.
	@git fetch -q origin main && [ "$$(git rev-parse --abbrev-ref HEAD)" = "main" ] && [ "$$(git rev-parse HEAD)" = "$$(git rev-parse origin/main)" ] || { \
		echo "Error: release from an up-to-date main (git switch main && git pull --ff-only)."; \
		exit 1; \
	}
	@if [ -z "$$TAURI_SIGNING_PRIVATE_KEY" ] && [ ! -f ~/.tauri/voxal.key ]; then \
		echo "Error: No signing key found."; \
		echo "Set TAURI_SIGNING_PRIVATE_KEY or place key at ~/.tauri/voxal.key"; \
		exit 1; \
	fi
	@CURRENT_VERSION=$$(grep '"version"' src-tauri/tauri.conf.json | head -1 | sed 's/.*: *"//;s/".*//'); \
	NEW_VERSION="$(VERSION)"; \
	if [ -z "$$NEW_VERSION" ]; then \
		NEW_VERSION=$$(node --input-type=module -e "const v='$$CURRENT_VERSION'; const m=v.match(/^([0-9]+)\.([0-9]+)\.([0-9]+)$$/); if (!m) { process.exit(1); } console.log(m[1] + '.' + m[2] + '.' + (Number(m[3]) + 1));") || { \
			echo "Error: could not auto-bump version from '$$CURRENT_VERSION'. Use make release VERSION=x.y.z"; \
			exit 1; \
		}; \
	fi; \
	echo "$$NEW_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$$' || { \
		echo "Error: VERSION must be semver x.y.z (got '$$NEW_VERSION')"; \
		exit 1; \
	}; \
	if [ "$$NEW_VERSION" != "$$CURRENT_VERSION" ]; then \
		echo "→ Syncing release version $$CURRENT_VERSION → $$NEW_VERSION"; \
	else \
		echo "→ Using existing version $$NEW_VERSION"; \
	fi; \
	BUILD_DATE=$$(date +%F); \
	NEW_VERSION="$$NEW_VERSION" perl -i -pe 's/("version"\s*:\s*")[^"]+(")/$$1.$$ENV{NEW_VERSION}.$$2/e' package.json; \
	NEW_VERSION="$$NEW_VERSION" perl -i -pe 's/("version"\s*:\s*")[^"]+(")/$$1.$$ENV{NEW_VERSION}.$$2/e' src-tauri/tauri.conf.json; \
	NEW_VERSION="$$NEW_VERSION" perl -i -pe 's/^(version\s*=\s*")[^"]+(")/$$1.$$ENV{NEW_VERSION}.$$2/e' src-tauri/Cargo.toml; \
	NEW_VERSION="$$NEW_VERSION" perl -i -pe "s/^(const VOXAL_VERSION\\s*=\\s*')[^']+(';)/\$$1.\$$ENV{NEW_VERSION}.\$$2/e" src/version.js; \
	BUILD_DATE="$$BUILD_DATE" perl -i -pe "s/^(const VOXAL_BUILD_DATE\\s*=\\s*')[^']+(';)/\$$1.\$$ENV{BUILD_DATE}.\$$2/e" src/version.js; \
	NEW_VERSION="$$NEW_VERSION" perl -i -pe 's/^(\s*versionName\s+)"[^"]+"/$$1 . "\"" . $$ENV{NEW_VERSION} . "\""/e' android/app/build.gradle; \
	if [ "$$NEW_VERSION" != "$$CURRENT_VERSION" ]; then \
		perl -i -pe 's/^(\s*versionCode\s+)(\d+)/$$1.($$2+1)/e' android/app/build.gradle; \
	fi; \
	NEW_VERSION="$$NEW_VERSION" perl -i -pe 's/(MARKETING_VERSION = )[^;]+;/$$1.$$ENV{NEW_VERSION}.";"/e' ios/App/App.xcodeproj/project.pbxproj; \
	if [ "$$NEW_VERSION" != "$$CURRENT_VERSION" ]; then \
		perl -i -pe 's/(CURRENT_PROJECT_VERSION = )(\d+);/$$1.($$2+1).";"/e' ios/App/App.xcodeproj/project.pbxproj; \
	fi; \
	echo "→ Updated package.json, tauri.conf.json, Cargo.toml, version.js, Android, and iOS version fields"; \
	VERSION="$$NEW_VERSION"; \
	if ! git diff --quiet -- package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src/version.js android/app/build.gradle ios/App/App.xcodeproj/project.pbxproj; then \
		BRANCH="release/v$$VERSION"; \
		echo "→ Opening a release PR for the version bump ($$BRANCH)…"; \
		git switch -c "$$BRANCH" || exit 1; \
		git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src/version.js android/app/build.gradle ios/App/App.xcodeproj/project.pbxproj; \
		git commit -m "publish new release $$VERSION" || exit 1; \
		git push origin "$$BRANCH:refs/heads/$$BRANCH" || exit 1; \
		gh pr create --base main --head "$$BRANCH" --title "Release v$$VERSION" \
			--body "Version bump for v$$VERSION, opened by \`make release\`. The release build continues once this is merged." || exit 1; \
		if [ "$(RELEASE_MERGE)" = "1" ]; then \
			echo "→ RELEASE_MERGE=1: merging the release PR now…"; \
			gh pr merge "$$BRANCH" --squash --delete-branch || exit 1; \
		fi; \
		echo "→ Waiting for the release PR to be merged (Ctrl-C to abort)…"; \
		while :; do \
			STATE=$$(gh pr view "$$BRANCH" --json state -q .state); \
			[ "$$STATE" = "MERGED" ] && break; \
			[ "$$STATE" = "CLOSED" ] && { echo "Error: release PR was closed without merging."; exit 1; }; \
			sleep 10; \
		done; \
		git switch main && git pull --ff-only || exit 1; \
		git branch -D "$$BRANCH" >/dev/null 2>&1; \
	fi; \
	echo "→ Building Voxal v$$VERSION (signed release)…"; \
	export TAURI_SIGNING_PRIVATE_KEY="$${TAURI_SIGNING_PRIVATE_KEY:-$$(cat ~/.tauri/voxal.key)}"; \
	if [ -z "$$TAURI_SIGNING_PRIVATE_KEY_PASSWORD" ]; then \
		printf "Signing key password: "; \
		read -s TAURI_SIGNING_PRIVATE_KEY_PASSWORD; echo; \
		export TAURI_SIGNING_PRIVATE_KEY_PASSWORD; \
	fi; \
	npm run tauri build || exit 1; \
	BUNDLE_DIR="src-tauri/target/release/bundle"; \
	APP_DIR=$$(find $$BUNDLE_DIR/macos -maxdepth 1 -name '*.app' -type d 2>/dev/null | head -1); \
	if [ -n "$$APP_DIR" ]; then \
		if codesign -dv --verbose=2 "$$APP_DIR" 2>&1 | grep -q 'Signature=adhoc'; then \
			if [ "$(ALLOW_ADHOC_DMG)" = "1" ]; then \
				echo "Warning: $$APP_DIR is ad-hoc signed; continuing because ALLOW_ADHOC_DMG=1."; \
			else \
				echo "Error: $$APP_DIR is ad-hoc signed."; \
				echo "Configure Developer ID signing/notarization before publishing a DMG,"; \
				echo "or run: make release ALLOW_ADHOC_DMG=1"; \
				exit 1; \
			fi; \
		fi; \
	fi; \
	DMG=$$(find $$BUNDLE_DIR/dmg -name '*.dmg' 2>/dev/null | head -1); \
	APP_TAR=$$(find $$BUNDLE_DIR/macos -name '*.app.tar.gz' 2>/dev/null | head -1); \
	SIG=$$(find $$BUNDLE_DIR/macos -name '*.app.tar.gz.sig' 2>/dev/null | head -1); \
	if [ -z "$$APP_TAR" ] || [ -z "$$SIG" ]; then \
		echo "Error: Signed bundle not found."; \
		exit 1; \
	fi; \
	SIG_CONTENT=$$(cat "$$SIG"); \
	APP_TAR_NAME=$$(basename "$$APP_TAR"); \
	echo '{ "version": "'$$VERSION'", "platforms": { "darwin-aarch64": { "url": "https://github.com/ErwannRobin/Voxal/releases/download/v'$$VERSION'/'$$APP_TAR_NAME'", "signature": "'$$SIG_CONTENT'" }, "darwin-x86_64": { "url": "https://github.com/ErwannRobin/Voxal/releases/download/v'$$VERSION'/'$$APP_TAR_NAME'", "signature": "'$$SIG_CONTENT'" } } }' > $$BUNDLE_DIR/latest.json; \
	echo "→ Creating signed git tag v$$VERSION…"; \
	git tag -s "v$$VERSION" -m "Voxal v$$VERSION" 2>/dev/null || git tag -f -s "v$$VERSION" -m "Voxal v$$VERSION"; \
	git push origin "v$$VERSION" --force; \
	echo "→ Creating GitHub release v$$VERSION…"; \
	MOBILE_ZIP="src-tauri/target/release/bundle/voxal-mobile-$$VERSION.zip"; \
	(cd src && zip -qr "../$$MOBILE_ZIP" .); \
	MOBILE_CHECKSUM=$$(shasum -a 256 "$$MOBILE_ZIP" | cut -d' ' -f1); \
	echo '{"version":"'$$VERSION'","url":"https://github.com/ErwannRobin/Voxal/releases/download/v'$$VERSION'/voxal-mobile-'$$VERSION'.zip","checksum":"'$$MOBILE_CHECKSUM'"}' > src-tauri/target/release/bundle/mobile-update.json; \
	ASSETS="$$APP_TAR $$SIG $$BUNDLE_DIR/latest.json $$MOBILE_ZIP src-tauri/target/release/bundle/mobile-update.json"; \
	if [ -n "$$DMG" ]; then ASSETS="$$ASSETS $$DMG"; fi; \
	gh release create "v$$VERSION" $$ASSETS \
		--title "Voxal v$$VERSION" \
		--generate-notes; \
	echo "✓ Published v$$VERSION to GitHub Releases (desktop + mobile OTA)"

sync-version:
	@CURRENT_VERSION=$$(grep '"version"' src-tauri/tauri.conf.json | head -1 | sed 's/.*: *"//;s/".*//'); \
	echo "→ Syncing all platforms to version $$CURRENT_VERSION"; \
	NEW_VERSION="$$CURRENT_VERSION" perl -i -pe 's/("version"\s*:\s*")[^"]+(")/$$1.$$ENV{NEW_VERSION}.$$2/e' package.json; \
	NEW_VERSION="$$CURRENT_VERSION" perl -i -pe 's/^(version\s*=\s*")[^"]+(")/$$1.$$ENV{NEW_VERSION}.$$2/e' src-tauri/Cargo.toml; \
	NEW_VERSION="$$CURRENT_VERSION" perl -i -pe "s/^(const VOXAL_VERSION\\s*=\\s*')[^']+(';)/\$$1.\$$ENV{NEW_VERSION}.\$$2/e" src/version.js; \
	NEW_VERSION="$$CURRENT_VERSION" perl -i -pe 's/^(\s*versionName\s+)"[^"]+"/$$1 . "\"" . $$ENV{NEW_VERSION} . "\""/e' android/app/build.gradle; \
	NEW_VERSION="$$CURRENT_VERSION" perl -i -pe 's/(MARKETING_VERSION = )[^;]+;/$$1.$$ENV{NEW_VERSION}.";"/e' ios/App/App.xcodeproj/project.pbxproj; \
	echo "✓ Synced package.json, Cargo.toml, version.js, Android, and iOS to $$CURRENT_VERSION"

check:
	cd src-tauri && cargo check

lint: i18n-check agent-skills-check
	npm run lint
	cd src-tauri && cargo fmt --check

# Every src/locales/*.json carries exactly en.json's keys and placeholders, and
# en.json matches the tr('key', 'English') calls in the code.
i18n-check:
	@node scripts/i18n-check.mjs

# src/.well-known/agent-skills/index.json carries a sha256 of each SKILL.md;
# rewrite it after editing one (agent-skills-check fails until you do).
agent-skills:
	@node scripts/agent-skills-index.mjs --write

agent-skills-check:
	@node scripts/agent-skills-index.mjs

# Refresh en.json's js.* keys from the tr() calls after adding or editing one.
i18n-write:
	@node scripts/i18n-check.mjs --write

hooks:
	git config core.hooksPath .githooks
	@echo "✓ Git hooks enabled (.githooks/). Bypass once with --no-verify."

test: check test-rust test-api test-e2e

test-rust:
	npm run test:rust

test-api:
	npm run test:api

test-e2e:
	npm run test:e2e

# The spec files edited on this branch (plus uncommitted ones), unit project only.
# pre-push no longer runs these itself; it points here. BASE=<ref> moves the start.
test-e2e-changed:
	@./scripts/e2e-changed.sh

test-mesh:
	npm run test:mesh

# ── Coverage ──────────────────────────────────────────────────────────────────

coverage: coverage-rust coverage-e2e coverage-api
	@echo ""
	@echo "→ Coverage reports generated:"
	@echo "    Rust : src-tauri/target/llvm-cov/html/index.html"
	@echo "    E2E  : coverage/index.html"
	@echo "    API  : coverage-api/lcov.info"
	@$(MAKE) --no-print-directory coverage-summary

# Rust line/region coverage via cargo-llvm-cov.
coverage-rust:
	@if ! cargo llvm-cov --version >/dev/null 2>&1; then \
		echo "✗ cargo-llvm-cov is not installed. Install it once with:"; \
		echo ""; \
		echo "    rustup component add llvm-tools-preview"; \
		echo "    cargo install cargo-llvm-cov"; \
		echo ""; \
		exit 1; \
	fi
	cd src-tauri && cargo llvm-cov --no-report && \
		cargo llvm-cov report --html && \
		cargo llvm-cov report --lcov --output-path target/llvm-cov/lcov.info
	@echo "→ Rust coverage: src-tauri/target/llvm-cov/html/index.html (lcov: src-tauri/target/llvm-cov/lcov.info)"

# Frontend (main.js) V8 coverage collected through Playwright (COVERAGE=1 turns
# on the monocart collector wired into the fixtures). Runs both the unit and
# mesh projects so the multi-peer/migration glue is included in the report.
# The projects are named explicitly: `npx playwright test` with no --project
# would also collect the `bench` project, turning a 3-minute coverage run into a
# 20-minute one and writing benchmark results nobody asked for.
coverage-e2e:
	COVERAGE=1 NODE_OPTIONS=--disable-warning=DEP0205 npx playwright test --project=unit --project=mesh
	@echo "→ E2E coverage: coverage/index.html (lcov: coverage/lcov.info)"

# API handler coverage, straight out of node:test. Its own directory because
# monocart CLEARS coverage/ on every E2E report.
coverage-api:
	npm run test:api:coverage
	@echo "→ API coverage: coverage-api/lcov.info"

# One markdown table over whatever reports exist on disk — the same text the CI
# job puts in its run summary. Safe to run with only some of them present.
coverage-summary:
	@node scripts/coverage-report.mjs

# Refresh the README coverage badge. Deliberately manual, and deliberately
# re-measures first: CI cannot do this (`main` takes no direct push, and a
# workflow's own GITHUB_TOKEN can neither open the pull request nor produce one
# that is mergeable — see KNOWLEDGE/learning.md), so the badge is only ever as
# honest as the last person to run this. Depending on coverage-e2e is what stops
# it publishing a number off a stale report; run the script directly if you know
# the report on disk is current and want to skip the ~3 minutes.
coverage-badge: coverage-e2e
	@node scripts/coverage-report.mjs --write-badge
	@echo "→ README badge updated. Commit README.md to publish it."

# ── Benchmark ─────────────────────────────────────────────────────────────────
#
# Deliberately NOT part of `make test`: it takes minutes, it measures the
# machine as much as the code, and it asserts no thresholds — a number that
# fails a build on a shared CI runner teaches nobody anything. Read
# docs/benchmarking.md before drawing a conclusion from the output.
#
# Tunable without editing anything:
#   BENCH_SIZES=2,4,8        room sizes, voice sweep   (default 2,3,4,6)
#   BENCH_VIDEO_SIZES=2,3    room sizes, camera sweep  (default 2,3,4 — video is
#                            heavier: every peer encodes N-1 copies of 720p in
#                            one browser, so the sweep stops sooner)
#   BENCH_HOLD_MS=60000      steady-state window per run  (default 30000)
#   BENCH_REPS=5             repeats for the join and startup scenarios (default 3)
#   BENCH_CHURN_CYCLES=10    join/leave cycles in the memory scenario (default 5)
#   BENCH_LABEL=...          records the network conditions of this run
#
# Three specs, and the app one runs first by name: startup and memory are the
# scenarios most affected by a machine that has already been encoding video for
# twenty minutes, so they are measured on a cold one.
#
# To run one part only, use `make bench-app` or name the spec:
#   npx playwright test --project=bench tests/bench/video-bench.spec.js
#
# One worker, always: two scenarios measured side by side would be competing
# for the same cores and both numbers would be wrong.
bench: bench-audio bench-video
	@BENCH_RUN_ID=$${BENCH_RUN_ID:-$$(date +%Y%m%d-%H%M%S)}; \
	export BENCH_RUN_ID; \
	NODE_OPTIONS=--disable-warning=DEP0205 npx playwright test --project=bench --workers=1; \
	echo ""; \
	node scripts/bench-report.mjs "bench-results/$$BENCH_RUN_ID.ndjson" \
		--html "bench-results/$$BENCH_RUN_ID.html" \
		--csv  "bench-results/$$BENCH_RUN_ID.csv"; \
	echo ""; \
	echo "→ open bench-results/$$BENCH_RUN_ID.html to read it as charts"; \
	echo "→ make bench-publish  to put this run in docs/benchmarks.md"

# The app half on its own: startup, the cold path into a call, and the memory
# footprint (tests/bench/app-bench.spec.js). Minutes rather than tens of
# minutes, and the only part of the benchmark that is worth running on every
# change to the shell — a script added to index.html moves these numbers and
# nothing else in the suite would notice.
#
# Depends on the microphone input but NOT on the 80 MB camera scene: these
# scenarios never start a video capture, and Chromium opens the file-backed
# fake camera when a capture starts, not when the flag is parsed.
#
# Publishing works the same as a full run — the report says which scenarios are
# absent, and the history row leaves them as gaps rather than zeroes.
bench-app: bench-audio
	@BENCH_RUN_ID=$${BENCH_RUN_ID:-app-$$(date +%Y%m%d-%H%M%S)}; \
	export BENCH_RUN_ID; \
	NODE_OPTIONS=--disable-warning=DEP0205 npx playwright test --project=bench --workers=1 \
		tests/bench/app-bench.spec.js; \
	echo ""; \
	node scripts/bench-report.mjs "bench-results/$$BENCH_RUN_ID.ndjson" \
		--html "bench-results/$$BENCH_RUN_ID.html"; \
	echo ""; \
	echo "→ open bench-results/$$BENCH_RUN_ID.html to read it as charts"

# The speech-shaped WAV Chromium's fake microphone reads. Seeded, so it is
# byte-identical everywhere and two runs stay comparable; regenerated only when
# it is missing, so a run never silently changes its own input.
bench-audio: tests/bench/assets/bench-speech.wav

tests/bench/assets/bench-speech.wav: scripts/gen-bench-audio.mjs
	@node scripts/gen-bench-audio.mjs $@

# The same decision one layer up: the scene Chromium's fake CAMERA reads.
# Chromium's built-in fake camera is a flat gradient with a bouncing ball, which
# an encoder predicts almost perfectly — measured against it a camera would look
# like it costs a fraction of what it costs. ~80 MB of raw Y4M, gitignored, and
# regenerated only when missing.
bench-video: tests/bench/assets/bench-scene.y4m

tests/bench/assets/bench-scene.y4m: scripts/gen-bench-video.mjs
	@node scripts/gen-bench-video.mjs $@

# Re-render the newest run. Writes the dashboard beside its NDJSON so the two
# never drift apart, and prints the markdown for pasting into a pull request.
bench-report:
	@set -e; \
	LATEST=$$(ls -1 bench-results/*.ndjson 2>/dev/null | tail -1); \
	if [ -z "$$LATEST" ]; then node scripts/bench-report.mjs; exit 0; fi; \
	node scripts/bench-report.mjs "$$LATEST" \
		--html "$${LATEST%.ndjson}.html" --csv "$${LATEST%.ndjson}.csv"

# Publish a run into the public documentation: the tables go into
# docs/benchmarks.md between its markers, and the dashboard becomes
# docs/benchmark.html, which GitHub Pages serves.
#
# Manual, like `make coverage-badge`, and for the same two reasons: CI cannot
# commit to `main`, and numbers measured on a shared CI runner would publish the
# runner's noise as the product's performance. Publish from a machine you can
# name, and commit the two files afterwards.
#
#   make bench-publish                              # the newest run on disk
#   make bench-publish RUN=bench-results/x.ndjson   # a particular one
bench-publish:
	@set -e; \
	RUN=$${RUN:-$$(ls -1 bench-results/*.ndjson 2>/dev/null | tail -1)}; \
	if [ -z "$$RUN" ]; then \
		echo "No benchmark run to publish. Run \`make bench\` first." >&2; exit 1; \
	fi; \
	echo "→ publishing $$RUN"; \
	node scripts/bench-report.mjs "$$RUN" --publish > /dev/null; \
	echo "→ commit docs/benchmarks.md, docs/benchmark.html and docs/bench-history.ndjson"

# How the app's numbers have moved across published versions. Reads
# docs/bench-history.ndjson — one line per `make bench-publish` — and reports
# nothing else: it never measures and never writes.
#
# The history is the reason the raw runs can stay gitignored. It is also the
# reason the publish step carries the machine and the network label: rows
# measured somewhere else are kept but left out of the trend, because a line
# drawn through two different laptops shows the laptops.
bench-history:
	@node scripts/bench-history.mjs

clean:
	cd src-tauri && cargo clean
	rm -rf dist node_modules/.cache

# ── Documentation ─────────────────────────────────────────────────────────────

docs:
	@echo "Serving architecture docs on http://localhost:8090"
	@echo "  flows: /architecture.html   topology diagrams: /topology.html"
	@open http://localhost:8090/architecture.html 2>/dev/null || true
	python3 -m http.server 8090 -d docs
