#!/bin/sh
#
# The avatar-likeness feasibility study (docs/avatar-likeness.md), start to end.
# Synthetic people only; nothing here is part of the app. Everything it writes
# goes to node_modules/.cache/gnm/likeness.
#
#   scripts/avatar-likeness/run.sh          the full study, ~20 min on 4 cores
#   N=40 scripts/avatar-likeness/run.sh     a smoke run (numbers mean nothing)
#
# Needs: make seg-assets face-assets gnm-head. CHROMIUM=<path> picks a browser.

set -e
cd "$(dirname "$0")/../.."
H=scripts/avatar-likeness
C=node_modules/.cache/gnm
O=$C/likeness
PY=$C/venv/bin/python
N=${N:-500}
T=$((N * 3 / 5))
export OMP_NUM_THREADS=1
mkdir -p "$O"
"$PY" -m pip install -q pillow
# The app's own baked head, but with every identity component.
if [ ! -f "$O/lab.bin" ]; then
  sed 's/^ID_COMPONENTS = 8/ID_COMPONENTS = 113/' scripts/gnm-convert.py > "$O/convert.py"
  "$PY" "$O/convert.py" "$C/gnm_openxr_head.npz" "$O/lab.bin"
fi
node -e "
const s = require('fs').readFileSync('src/avatar/gnm-file.js', 'utf8');
const f = new Function(s.slice(s.indexOf('const both'), s.indexOf('// \`magic\`')).replace('export ', '') + ';return ARKIT_TO_GNM');
require('fs').writeFileSync('$O/map.json', JSON.stringify(f()));"

r() { node "$H/render.mjs" "$O/$1.ndjson" "$2" "$3" "$4" "${5:-0}"; }
for set in train wide; do
  for k in 0 1 2; do r $set$k $((k * N)) "$N" $set & done
  if [ $set = train ]; then r test 0 "$T" test 24 & else r alien 0 "$T" alien 24 & fi
  wait
done
for m in plain light grade noise expr; do r f_$m 0 $((N < 45 ? N : 45)) $m & done
wait
"$PY" "$H/landmark_table.py"
"$PY" "$H/features.py" train0 train1 train2 &
"$PY" "$H/features.py" wide0 wide1 wide2 &
"$PY" "$H/features.py" test alien &
"$PY" "$H/factors.py" &
wait
for ts in known unseen; do for a in 0 1; do "$PY" "$H/geometric.py" $a .008 $ts & done; done
wait
"$PY" "$H/score.py" base
"$PY" "$H/score.py" views
"$PY" "$H/score.py" main
"$PY" "$H/robust.py"
"$PY" "$H/fit_map.py"
"$PY" "$H/fit_head.py"
"$PY" "$H/pictures.py" known test
"$PY" "$H/pictures.py" unseen alien
echo "→ pictures: $O/known.png, $O/unseen.png"
