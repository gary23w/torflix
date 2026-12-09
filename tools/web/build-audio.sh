#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
#
# Builds the web app's audio converter (src/web/audio/tfaudio.c) to WebAssembly:
#
#   dist/wasm/tfaudio.js     the module's loader, for the worker (src/web/audio-worker.js)
#   dist/wasm/tfaudio.wasm   FFmpeg's decoders for Dolby Digital, Dolby Digital Plus, TrueHD and
#                            DTS, its AAC encoder, and the converter
#   dist/wasm/FFmpeg-LGPL-2.1.txt   FFmpeg's licence, which goes on the site with them
#
# tools/web/build.mjs copies them into the site when they are there; without them the web app
# works, and videos with that sound play silent, as on a computer without FFmpeg.
#
# FFmpeg is built with those parts only and none of its GPL or nonfree ones, so it is under the
# LGPL 2.1 or later: the same source and the same choice as the TV app's decoders
# (tools/android/build-ffmpeg.sh). Run on Linux (on Windows, inside WSL), from the project folder,
# with an activated Emscripten SDK in ~/torflix-wasm/emsdk (or EMSDK set to one):
#
#   bash tools/web/build-audio.sh
#
# A few minutes. Sources and builds stay in ~/torflix-wasm.

set -euo pipefail

FFMPEG_VERSION=6.0.1
# Checked against the release signature (FFmpeg release signing key FCF986EA15E6E293A5644F10B4322F04D67658D8).
FFMPEG_SHA256=9b16b8731d78e596b4be0d720428ca42df642bb2d78342881ff7f5bc29fc9623
DECODERS=(ac3 eac3 dca truehd mlp)
PARSERS=(ac3 dca mlp)
DEMUXERS=(matroska mov mpegts avi)

PROJECT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${TORFLIX_WASM_WORK:-$HOME/torflix-wasm}"
EMSDK_DIR="${EMSDK:-$WORK/emsdk}"
JOBS="${JOBS:-$(nproc)}"

# shellcheck disable=SC1091
EMSDK_QUIET=1 source "$EMSDK_DIR/emsdk_env.sh"
command -v emcc > /dev/null || { echo "no emcc: install the Emscripten SDK in $EMSDK_DIR" >&2; exit 1; }

mkdir -p "$WORK"
cd "$WORK"

# The source the TV app's build already fetched and checked, if it is there.
FFMPEG_SRC="$WORK/ffmpeg-$FFMPEG_VERSION"
if [ ! -d "$FFMPEG_SRC" ]; then
  TARBALL="$HOME/torflix-ffmpeg/ffmpeg-$FFMPEG_VERSION.tar.xz"
  if [ ! -f "$TARBALL" ]; then
    TARBALL="$WORK/ffmpeg-$FFMPEG_VERSION.tar.xz"
    [ -f "$TARBALL" ] || curl -fL -o "$TARBALL" "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
  fi
  echo "$FFMPEG_SHA256  $TARBALL" | sha256sum -c -
  tar -xJf "$TARBALL" -C "$WORK"
fi

BUILD="$WORK/build-wasm"
PREFIX="$WORK/out-wasm"
if [ ! -f "$PREFIX/lib/libavcodec.a" ] || [ "${REBUILD_FFMPEG:-0}" = 1 ]; then
  rm -rf "$BUILD" "$PREFIX"
  mkdir -p "$BUILD"
  enabled=()
  for d in "${DECODERS[@]}"; do enabled+=(--enable-decoder="$d"); done
  for p in "${PARSERS[@]}"; do enabled+=(--enable-parser="$p"); done
  for d in "${DEMUXERS[@]}"; do enabled+=(--enable-demuxer="$d"); done
  (cd "$BUILD" && emconfigure "$FFMPEG_SRC/configure" \
    --prefix="$PREFIX" \
    --target-os=none --arch=x86_32 --enable-cross-compile \
    --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
    --disable-asm --disable-inline-asm --disable-x86asm --disable-stripping \
    --enable-static --disable-shared --disable-debug --enable-small \
    --disable-doc --disable-programs --disable-everything --disable-autodetect \
    --disable-pthreads --disable-w32threads --disable-os2threads --disable-network \
    --disable-avdevice --disable-swscale --disable-postproc --disable-avfilter \
    --enable-avformat --enable-avcodec --enable-swresample \
    --enable-encoder=aac --enable-muxer=adts \
    "${enabled[@]}" > configure.log)
  grep -q '^License: LGPL' "$BUILD/configure.log" || { echo "FFmpeg is not configured as LGPL" >&2; exit 1; }
  emmake make -C "$BUILD" -j"$JOBS" > "$BUILD/make.log" 2>&1
  emmake make -C "$BUILD" install-libs install-headers > /dev/null
fi

OUT="$PROJECT/dist/wasm"
mkdir -p "$OUT"
# Built beside the sources' work folder, then copied: the project may be on a Windows drive.
emcc -O3 "$PROJECT/src/web/audio/tfaudio.c" \
  -I"$PREFIX/include" -L"$PREFIX/lib" -lavformat -lavcodec -lswresample -lavutil \
  -sMODULARIZE=1 -sEXPORT_NAME=TfAudio -sENVIRONMENT=worker \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=33554432 -sSTACK_SIZE=1048576 \
  -sEXPORTED_FUNCTIONS=_tf_open,_tf_probe,_tf_convert \
  -sEXPORTED_RUNTIME_METHODS=UTF8ToString,HEAPU8 \
  -o "$WORK/tfaudio.js"
cp "$WORK/tfaudio.js" "$WORK/tfaudio.wasm" "$OUT/"
# The licence the site must carry with FFmpeg's code (src/web/licenses.html links it).
cp "$FFMPEG_SRC/COPYING.LGPLv2.1" "$OUT/FFmpeg-LGPL-2.1.txt"
ls -l "$OUT"
echo "[audio] FFmpeg $FFMPEG_VERSION ($(grep '^License:' "$BUILD/configure.log" 2>/dev/null || echo 'LGPL, built earlier')), $(emcc --version | head -1)"
