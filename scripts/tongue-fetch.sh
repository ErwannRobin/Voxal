#!/bin/sh
#
# Stage Google's face landmarks into src/assets/tongue/ (45 MB): GLR-small and the
# ONNX Runtime Web build that runs it, for the photo of the avatar that looks like
# you. Optional: without them MediaPipe's are used (docs/avatar-lookalike.md,
# Landmarks). The avatar's tongue used them once, hence the names.
#
#   * The model: google/glr-v4, v4_0/tflite/glr_head_small (Apache-2.0, 33 MB),
#     from Hugging Face at a fixed revision, converted here by
#     scripts/tongue-convert.mjs (17 MB). Input and output are both sha256-pinned.
#   * ONNX Runtime Web: the build scripts/p3m-fetch.sh pins.
#
# Never committed. Desktop and mobile builds strip it; the web deploy carries it
# only when asked to (vercel-build.sh).

set -e

DST="src/assets/tongue"
URL="https://huggingface.co/google/glr-v4/resolve/e7139c988ea7c1c6f0fc481fc0a5d7198f0f217a/v4_0/tflite/glr_head_small/model.tflite"
SHA_IN="3bc19356b095dd4973e9781c771eb0838787f7dc5c3e1544b56c7670d01cb174"
SHA_OUT="296284afaed9ccbb735c94f4fd94fe31476e9cc2c9a402cfad131ef333512177"

if command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  sum() { sha256sum "$1" | cut -d' ' -f1; }
fi

mkdir -p "$DST"
FETCH_DST="$DST" sh scripts/p3m-fetch.sh --runtime-only >/dev/null

out="$DST/glr-small.onnx"
if [ ! -f "$out" ] || [ "$(sum "$out")" != "$SHA_OUT" ]; then
  echo "  ↓ glr_head_small (33 MB)"
  # Hugging Face turns a busy build machine away now and then.
  curl -sfL --retry 4 --retry-delay 5 -o "$out.in" "$URL" || { rm -f "$out.in"; echo "✗ glr_head_small: download failed" >&2; exit 1; }
  got="$(sum "$out.in")"
  if [ "$got" != "$SHA_IN" ]; then rm -f "$out.in"; echo "✗ glr_head_small: sha256 $got, expected $SHA_IN" >&2; exit 1; fi
  node scripts/tongue-convert.mjs "$out.in" "$out.part"
  rm -f "$out.in"
  got="$(sum "$out.part")"
  if [ "$got" != "$SHA_OUT" ]; then rm -f "$out.part"; echo "✗ glr-small.onnx: sha256 $got, expected $SHA_OUT" >&2; exit 1; fi
  mv "$out.part" "$out"
fi
cat > "$DST/NOTICE.txt" <<'N'
glr-small.onnx: GLR Head Small v4.0 by Google (https://huggingface.co/google/glr-v4),
Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Changed by Voxal:
converted from TFLite to ONNX, weights stored as float16 (scripts/tongue-convert.mjs).
ort*: ONNX Runtime Web by Microsoft, MIT License.
N
echo "→ Google's face landmarks staged in $DST"
