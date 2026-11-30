#!/bin/zsh
# Builds the single-file hubsync the hub serves at /sync/hubsync.py: a Python zipapp (modules + manifest.json),
# runnable as `python3 hubsync.py ...` like a plain script.
# Usage: agent/hubsync/build.sh [output]   (default agent/hubsync/dist/hubsync.py)
# It also renders bootstrap.sh into the same folder with the hub origin (scripts/render-public.mjs, RT-1541): upload that
# copy to R2 sync/public/bootstrap.sh, never the committed one (it holds only the placeholder and refuses to run).
set -euo pipefail
here="${0:A:h}"
out="${1:-$here/dist/hubsync.py}"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp "$here"/hs_*.py "$here/hubsync.py" "$here/manifest.json" "$stage/"
printf 'import sys\n\nfrom hubsync import main\n\nsys.exit(main())\n' > "$stage/__main__.py"
mkdir -p "${out:h}"
python3 -m zipapp "$stage" -o "$out" -p '/usr/bin/env python3'
echo "built $out ($(wc -c < "$out" | tr -d ' ') bytes)"
node "$here/../../scripts/render-public.mjs" --file "$here/bootstrap.sh" --out "${out:h}/bootstrap.sh"
