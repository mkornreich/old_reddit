# libav.js (FFmpeg in WebAssembly): the add-on's own video decoder

`softvideo.mjs` uses these files to play H.264 + AAC MP4 videos in a browser that can't
decode them itself, for example Firefox on Linux without the system's FFmpeg libraries.

- **What:** [libav.js](https://github.com/Yahweasel/libav.js) 6.11.9.0.2 (commit `2baa971`),
  FFmpeg 9.0.2. It is built with only an MP4 demuxer and H.264 and AAC decoders. The variant is
  named `h264-aac-play` and its config is
  `["avformat","avcodec","demuxer-mp4","parser-h264","decoder-h264","parser-aac","decoder-aac"]`.
- **Files:**
  - `libav-6.11.9.0.2-h264-aac-play.mjs`: the loader.
  - `libav-6.11.9.0.2-h264-aac-play.wasm.mjs`: the Emscripten glue.
  - `libav-6.11.9.0.2-h264-aac-play.wasm.wasm`: the compiled code.

  They are unmodified build output.
- **License:** FFmpeg and libav.js are LGPL 2.1 or later. The license text is in the header of
  `libav-6.11.9.0.2-h264-aac-play.wasm.mjs`. Source:
  - libav.js: https://github.com/Yahweasel/libav.js/tree/v6.11.9.0.2
  - FFmpeg: https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz (downloaded by libav.js's build).

## Rebuilding

`scripts/build-libav.sh <work dir>` does this:

1. Clones libav.js at tag `v6.11.9.0.2`.
2. Runs its `configs/mkconfig.js` with the config above.
3. Builds the wasm target in the `emscripten/emsdk:6.0.5` container (Docker or Podman):

   ```
   make dist/libav-6.11.9.0.2-h264-aac-play.mjs dist/libav-6.11.9.0.2-h264-aac-play.wasm.mjs
   ```

The 2026-12-15 build produced these SHA-256 hashes:

```
4500cbb4cceda18550ef6ddb8defa85fb67a00f5c9fbcc0410e9efe351f46acc  libav-6.11.9.0.2-h264-aac-play.mjs
f6b8a36890b06e7a2c065396c18e131cc28626e5af8bfab42b513ce8aac2dffa  libav-6.11.9.0.2-h264-aac-play.wasm.mjs
e0eed6fe5320291cce597cc6d16204df6b3cedf20bcc6def4ba4ff15ba6663e1  libav-6.11.9.0.2-h264-aac-play.wasm.wasm
```
