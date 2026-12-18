#!/bin/sh
#
# Download MediaPipe's Face Landmarker model into src/assets/seg/ for the
# avatar camera prototype (src/face-avatar.js, docs/avatar-camera.md).
#
# It sits next to the segmentation runtime because it runs on that runtime and
# is served from the same place (VideoEffects.visionAssetBase()): same-origin on
# web and Tauri, https://web.voxal.app/assets/seg/ from the mobile apps, which
# never bundle it (make cap-sync strips it).
#
# Not committed: 3.6 MB for a prototype. Pinned by sha256; a mismatch deletes
# the download and fails. Already present with the right digest = no network.
#
# Source: Google's published MediaPipe model (Apache-2.0),
#   storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/

set -e

DST="src/assets/seg"
NAME="face_landmarker.task"
URL="https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/$NAME"
SHA="64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"

if command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  sum() { sha256sum "$1" | cut -d' ' -f1; }
fi

mkdir -p "$DST"
out="$DST/$NAME"
if [ -f "$out" ] && [ "$(sum "$out")" = "$SHA" ]; then
  echo "→ Face Landmarker model already in $DST"
  exit 0
fi
echo "  ↓ $NAME"
curl -sfL --retry 3 -o "$out.part" "$URL"
got="$(sum "$out.part")"
if [ "$got" != "$SHA" ]; then
  rm -f "$out.part"
  echo "✗ $NAME: sha256 $got, expected $SHA" >&2
  exit 1
fi
mv "$out.part" "$out"
echo "→ Face Landmarker model staged in $DST"
