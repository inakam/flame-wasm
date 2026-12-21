#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LAME_SRC="$ROOT/upstream/flame/lame"
OUT_DIR="$ROOT/dist/wasm"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

if ! command -v emcc >/dev/null 2>&1; then
  echo "error: emcc not found. Install Emscripten (e.g. brew install emscripten or emsdk)." >&2
  exit 1
fi

if [ ! -f "$LAME_SRC/configure" ]; then
  echo "error: upstream/flame is missing. Run: git submodule update --init --recursive" >&2
  exit 1
fi

cp -R "$LAME_SRC" "$BUILD_DIR/lame"
cp "$ROOT/c/wasm_neon_shim.h" "$BUILD_DIR/lame/libmp3lame/"
cd "$BUILD_DIR/lame"
patch -p1 < "$ROOT/patches/flame-wasm-simd128.patch"
chmod +x configure config.guess config.sub install-sh missing depcomp compile

# ARM NEON 最適化パスを wasm_neon_shim.h / WASM SIMD128 へ落とす。
# -O3 は -O2 と同じスループットのまま wasm が約 10% 大きくなるため -O2 を使う
CFLAGS="-O2 -flto -msimd128" \
emconfigure ./configure \
  --host=wasm32-unknown-none \
  --disable-shared \
  --enable-static \
  --disable-frontend \
  --disable-decoder \
  --disable-hardening \
  --disable-analyzer-hooks \
  --disable-dependency-tracking

NCPU="$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
emmake make -j"$NCPU" -C libmp3lame

mkdir -p "$OUT_DIR"

emcc \
  -O2 \
  -flto \
  -msimd128 \
  -I"$BUILD_DIR/lame/include" \
  "$ROOT/c/flame_wasm.c" \
  "$BUILD_DIR/lame/libmp3lame/.libs/libmp3lame.a" \
  -s MODULARIZE=1 \
  -s EXPORT_ES6=1 \
  -s ENVIRONMENT=web,worker,node \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s INITIAL_MEMORY=16777216 \
  -s STACK_SIZE=1048576 \
  -s FILESYSTEM=0 \
  -s MALLOC=emmalloc \
  -s EXPORTED_FUNCTIONS='["_malloc","_free","_flame_version","_flame_flush_buffer_size","_flame_encoder_create","_flame_encoder_encode_int16","_flame_encoder_encode_float","_flame_encoder_flush","_flame_encoder_destroy"]' \
  -s EXPORTED_RUNTIME_METHODS='["UTF8ToString","HEAP16","HEAPF32","HEAPU8"]' \
  -o "$OUT_DIR/flame.mjs"

ls -lh "$OUT_DIR/flame.mjs" "$OUT_DIR/flame.wasm"
