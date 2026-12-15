#!/usr/bin/env bash
# Rebuilds vendor/libav (the add-on's own H.264 + AAC decoder: see vendor/libav/README.md)
# from libav.js's source, in the emscripten/emsdk:6.0.5 container (Docker or Podman).
#   scripts/build-libav.sh <work dir>      → <work dir>/libav.js/dist/libav-6.11.9.0.2-h264-aac-play.*
set -euo pipefail
WORK="${1:?usage: build-libav.sh <work dir>}"
TAG=v6.11.9.0.2
VARIANT=h264-aac-play
CONFIG='["avformat","avcodec","demuxer-mp4","parser-h264","decoder-h264","parser-aac","decoder-aac"]'
RUNNER=$(command -v podman || command -v docker)
mkdir -p "$WORK"
cd "$WORK"
[ -d libav.js ] || git clone --depth 1 --branch "$TAG" https://github.com/Yahweasel/libav.js.git
cd libav.js
(cd configs && node mkconfig.js "$VARIANT" "$CONFIG")
"$RUNNER" run --rm -v "$PWD:/src:Z" -w /src docker.io/emscripten/emsdk:6.0.5 bash -c "
  set -e
  apt-get update -qq && apt-get install -y -qq pkg-config >/dev/null
  npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 || npm install --ignore-scripts --no-audit --no-fund >/dev/null
  make dist/libav-6.11.9.0.2-$VARIANT.mjs dist/libav-6.11.9.0.2-$VARIANT.wasm.mjs
"
sha256sum dist/libav-6.11.9.0.2-$VARIANT.*
