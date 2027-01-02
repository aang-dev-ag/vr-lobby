#!/usr/bin/env bash
# Builds box3d.wasm beside this file from Box3D's source and shim.c. Needs git and the Emscripten SDK on PATH.
set -euo pipefail

BOX3D_COMMIT=804557eb957ae77454c33f09b34a23bd4ffb0708 # main on 2026-12-15, after v0.1.0
EMSCRIPTEN=6.0.2

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
emcc --version | grep -q " $EMSCRIPTEN " || { echo "Needs Emscripten $EMSCRIPTEN" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git -C "$work" init -q
git -C "$work" fetch -q --depth 1 https://github.com/erincatto/box3d "$BOX3D_COMMIT"
git -C "$work" checkout -q FETCH_HEAD

emcc -O3 -flto -DNDEBUG -msimd128 -msse2 \
  -I"$work/include" -I"$work/src" "$work"/src/*.c "$here/shim.c" \
  -sSTANDALONE_WASM --no-entry -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=16MB -sMAXIMUM_MEMORY=1GB -sSTACK_SIZE=1MB \
  -sEXPORTED_FUNCTIONS=_malloc,_free \
  -o "$here/box3d.wasm"
ls -l "$here/box3d.wasm"
