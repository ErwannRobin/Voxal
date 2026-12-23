#!/bin/sh
#
# What Vercel runs to build the web deploy (vercel.json's `buildCommand`).
#
# It lives here rather than inline in vercel.json because Vercel caps
# `buildCommand` at 256 characters — and because shell wedged into a JSON string
# is unreadable and unreviewable. Keep the JSON side a bare `sh vercel-build.sh`
# and add steps here.

set -e

# The ~12 MB segmentation runtime, copied out of node_modules (Vercel installs
# devDependencies before running this).
sh seg-assets.sh

# The avatar camera prototype's Face Landmarker model (3.6 MB, sha256-pinned).
# Never fatal: without it, picking an avatar turns the camera off with a message.
sh scripts/face-fetch.sh || { rm -f src/assets/seg/face_landmarker.task; echo "⚠ Face Landmarker model unavailable; deploying without it"; }

# The experimental matting engines (docs/matting-evaluation.md, docs/p3m-evaluation.md),
# staged for EVALUATION so the diagnostic panel's "compare every engine live" can
# run on a real device. They weigh ~355 MB, and every deployment is stored by
# Vercel, so a preview carries them ONLY when PREVIEW_ENGINES=1 is set (project
# env var scoped to Preview, or the Git branch you are evaluating). A production
# deploy carries neither unless RVM_ASSETS=1 / P3M_ASSETS=1 is set on purpose.
#
# RVM: the weights are GPL-3.0 (never shipped from production). ~100 MB of ONNX
# Runtime Web + the MobileNetV3 models.
if { [ "${VERCEL_ENV:-}" = "preview" ] && [ "${PREVIEW_ENGINES:-}" = "1" ]; } || [ "${RVM_ASSETS:-}" = "1" ]; then
  sh scripts/rvm-assets.sh
else
  rm -rf src/assets/rvm
fi

# P3M-Net (MIT): the model (78 MB) and ONNX Runtime Web (29 MB), downloaded and
# sha256-checked. Served same-origin and fetched by a browser only when someone
# picks P3M-Net. Never fatal: without the files P3M-Net falls back to MediaPipe,
# and an experiment must not be able to break a deploy.
if { [ "${VERCEL_ENV:-}" = "preview" ] && [ "${PREVIEW_ENGINES:-}" = "1" ]; } || [ "${P3M_ASSETS:-}" = "1" ]; then
  if ! sh scripts/p3m-fetch.sh; then
    rm -rf src/assets/p3m
    echo "⚠ P3M-Net files unavailable; deploying without them (it falls back to MediaPipe)"
  fi
else
  rm -rf src/assets/p3m
fi

# Google's face landmarks (Apache-2.0 / MIT, 45 MB) for the photo of the avatar that
# looks like you (docs/avatar-lookalike.md, Landmarks). On request for the same
# reason: every deployment is stored. A browser fetches them only while that photo is
# made, on a computer. Never fatal: without them MediaPipe's landmarks are used.
if { [ "${VERCEL_ENV:-}" = "preview" ] && [ "${PREVIEW_ENGINES:-}" = "1" ]; } || [ "${TONGUE_ASSETS:-}" = "1" ]; then
  sh scripts/tongue-fetch.sh || { rm -rf src/assets/tongue; echo "⚠ Google's landmarks unavailable; deploying without them"; }
else
  rm -rf src/assets/tongue
fi

# BackgroundMattingV2 (MIT, docs/bgm-evaluation.md): not deployed yet. Its model
# is converted locally (make bgm-assets) and has no published download, so a
# deploy never carries it; the engine then falls back to MediaPipe.
rm -rf src/assets/bgm

# The matting candidates (src/lab-engine.js, docs/matting-candidates.md) are
# local measurement only — some carry licences Voxal cannot ship — so no deploy
# carries them, preview or production.
rm -rf src/assets/lab

# Stamp the commit and build time for the about panel. Mirrors the Makefile's
# gen-build-info target, but reads Vercel's env var — the deploy is built from a
# shallow checkout where `git rev-parse` is not dependable.
COMMIT=$(echo "${VERCEL_GIT_COMMIT_SHA:-unknown}" | cut -c1-7)
BUILD_DATE=$(date -u +%FT%TZ)
echo "window.VOXAL_COMMIT='$COMMIT';window.VOXAL_WEB_BUILD_DATE='$BUILD_DATE';" \
  > src/build-info.js

echo "→ Build info stamped: $COMMIT at $BUILD_DATE"
