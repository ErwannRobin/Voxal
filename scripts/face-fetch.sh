#!/bin/sh
#
# Download MediaPipe's Face Landmarker, Hand Landmarker and Hair Segmenter models into
# src/assets/seg/ for the avatar camera prototype (src/face-avatar.js, docs/avatar-camera.md).
#
# They sit next to the segmentation runtime because they run on that runtime and
# are served from the same place (VideoEffects.visionAssetBase()): same-origin on
# web and Tauri, https://web.voxal.app/assets/seg/ from the mobile apps, which
# never bundle it (make cap-sync strips it).
#
# Not committed: 3.6 + 7.8 + 0.8 MB for a prototype. Pinned by sha256; a mismatch deletes
# the download and fails. Already present with the right digest = no network.
#
# Source: Google's published MediaPipe models (Apache-2.0),
#   storage.googleapis.com/mediapipe-models/

set -e

DST="src/assets/seg"
BASE="https://storage.googleapis.com/mediapipe-models"

if command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  sum() { sha256sum "$1" | cut -d' ' -f1; }
fi

mkdir -p "$DST"

fetch() {
  out="$DST/$1"
  if [ -f "$out" ] && [ "$(sum "$out")" = "$3" ]; then
    echo "→ $1 already in $DST"
    return 0
  fi
  echo "  ↓ $1"
  curl -sfL --retry 3 -o "$out.part" "$BASE/$2/$1" || { rm -f "$out.part"; return 1; }
  got="$(sum "$out.part")"
  if [ "$got" != "$3" ]; then
    rm -f "$out.part"
    echo "✗ $1: sha256 $got, expected $3" >&2
    return 1
  fi
  mv "$out.part" "$out"
  echo "→ $1 staged in $DST"
}

# Hands are optional: without their model the avatar has a face and no hands.
fetch hand_landmarker.task hand_landmarker/hand_landmarker/float16/1 \
  fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1 || echo "⚠ Hand Landmarker model unavailable; avatars will have no hands"
# So is hair: without it nobody can wear the avatar that looks like them.
fetch hair_segmenter.tflite image_segmenter/hair_segmenter/float32/1 \
  2628cf3ce5f695f604cbea2841e00befcaa3624bf80caf3664bef2656d59bf84 || echo "⚠ Hair Segmenter model unavailable; no avatar will look like its owner"
fetch face_landmarker.task face_landmarker/face_landmarker/float16/1 \
  64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff
