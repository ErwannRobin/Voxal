#!/bin/sh
#
# Bake src/assets/avatar/gnm-head.bin (the avatar camera's 3D head) from
# Google's GNM Head v4.0, OpenXR variant: download, check, convert.
#
# The output is committed; run this only after changing scripts/gnm-convert.py.
# The 34 MB input and the Python packages stay in a gitignored-by-location
# cache under node_modules/.cache.
#
# Source: https://huggingface.co/google/gnm-v4 (Apache-2.0)

set -e

CACHE="node_modules/.cache/gnm"
IN="$CACHE/gnm_openxr_head.npz"
OUT="src/assets/avatar/gnm-head.bin"
URL="https://huggingface.co/google/gnm-v4/resolve/8d61589a34a9d2edbaf29a36bf280421f3aab632/v4_0/gnm_openxr_head.npz"
SHA="92b12b276fa9612c529ff58ff68847691ba31ec3551f498f8f7e32a5dc544229"

if command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  sum() { sha256sum "$1" | cut -d' ' -f1; }
fi

mkdir -p "$CACHE" "$(dirname "$OUT")"
if [ ! -f "$IN" ] || [ "$(sum "$IN")" != "$SHA" ]; then
  echo "  ↓ gnm_openxr_head.npz (34 MB)"
  curl -sfL --retry 3 -o "$IN.part" "$URL"
  got="$(sum "$IN.part")"
  if [ "$got" != "$SHA" ]; then
    rm -f "$IN.part"
    echo "✗ gnm_openxr_head.npz: sha256 $got, expected $SHA" >&2
    exit 1
  fi
  mv "$IN.part" "$IN"
fi
if [ ! -x "$CACHE/venv/bin/python" ]; then
  python3 -m venv "$CACHE/venv"
fi
"$CACHE/venv/bin/python" -m pip install -q numpy==2.* scipy==1.* trimesh==4.* embreex==2.*
"$CACHE/venv/bin/python" scripts/gnm-convert.py "$IN" "$OUT"
