#!/bin/sh
#
# Bake src/assets/avatar/gnm-photo.bin, what the "looks like me" avatar's photo needs
# besides gnm-head.bin (docs/avatar-lookalike.md): head shapes, the skin's layout, and
# which point of the head each face landmark is. From Google's GNM Head v4.0 (OpenXR
# variant) and the landmark table of GLR v4.0, both Apache-2.0.
#
# The output is committed; run this only after changing scripts/gnm-photo.py or
# gnm-head.bin. The input and the Python packages stay under node_modules/.cache.

set -e

CACHE="node_modules/.cache/gnm"
OUT="src/assets/avatar/gnm-photo.bin"
HEAD_URL="https://huggingface.co/google/gnm-v4/resolve/8d61589a34a9d2edbaf29a36bf280421f3aab632/v4_0/gnm_openxr_head.npz"
HEAD_SHA="92b12b276fa9612c529ff58ff68847691ba31ec3551f498f8f7e32a5dc544229"
META_URL="https://huggingface.co/google/glr-v4/resolve/e7139c988ea7c1c6f0fc481fc0a5d7198f0f217a/v4_0/tflite/glr_head_small/metadata.json"
META_SHA="6e3426d4e9d84eeef0fc6fd29b00ed01ce7ea57d7da85e729a00c16bf41102b2"

if command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  sum() { sha256sum "$1" | cut -d' ' -f1; }
fi

# get FILE URL SHA256
get() {
  if [ -f "$CACHE/$1" ] && [ "$(sum "$CACHE/$1")" = "$3" ]; then return; fi
  echo "  ↓ $1"
  curl -sfL --retry 3 -o "$CACHE/$1.part" "$2"
  got="$(sum "$CACHE/$1.part")"
  if [ "$got" != "$3" ]; then
    rm -f "$CACHE/$1.part"
    echo "✗ $1: sha256 $got, expected $3" >&2
    exit 1
  fi
  mv "$CACHE/$1.part" "$CACHE/$1"
}

mkdir -p "$CACHE"
get gnm_openxr_head.npz "$HEAD_URL" "$HEAD_SHA"
get glr-metadata.json "$META_URL" "$META_SHA"
if [ ! -x "$CACHE/venv/bin/python" ]; then
  python3 -m venv "$CACHE/venv"
fi
"$CACHE/venv/bin/python" -c 'import numpy, scipy' 2>/dev/null || "$CACHE/venv/bin/python" -m pip install -q numpy==2.* scipy==1.*
"$CACHE/venv/bin/python" scripts/gnm-photo.py "$CACHE/gnm_openxr_head.npz" "$CACHE/glr-metadata.json" scripts/avatar-likeness/fit-map.bin src/assets/avatar/gnm-head.bin "$OUT"
