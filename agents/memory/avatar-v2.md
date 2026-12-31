# Avatar v2: neural face and realistic head

Built 2026-12-31, both opt-in and off by default (Settings → Room → Faces). Full numbers and method:
[docs/research/07-avatar-v2-performance.md](../../docs/research/07-avatar-v2-performance.md).

Everything below was **measured on an RTX 3090 desktop in headless Chromium 148 (Windows, ANGLE D3D11, WebGPU)** on
2026-12-31. Not the reference GPU, not a headset, not a Steam Frame.

## Facts that cost time to find

- `LAM_Audio2Expression` **INT8 is unusable in a browser**: 350–430 ms a run on WebGPU (the quantized operators have
  no WebGPU kernel) and 190–1240 ms in single-threaded WASM. **FP32 on WebGPU is 24–26 ms** a run, whatever the
  window length from 0.5 to 2 s. Research 06 recommended INT8; that was from research, not measured.
- The FP32 build is two files (graph + 402 MB of external data); ONNX Runtime Web takes them as
  `externalData: [{ path, data }]`, where `path` must be the name the graph refers to.
- The page is not cross-origin isolated (GitHub Pages), so WASM gets one thread. With isolation the WASM session
  hung for 5 minutes in the benchmark; not looked into.
- The model's output order is alphabetical ARKit names, not the wire order (`neural/config.ts` maps it).
- The last 100 ms of a window are poorly predicted (correlation 0.6 with the same frames seen mid-window; 0.92 from
  100 ms in). Hence the look-ahead, and hence a mouth about 250 ms behind the voice. Do not "fix" the lag by
  removing the look-ahead.
- The model's jaw opening is small (max 0.19 on synthetic speech). No gain is applied (`GAIN` in
  `neuralFaceLayer.ts` is all ones); tune it by watching a real voice on the realistic head, which nobody has done.
- OPFS belongs to an origin, port included: a benchmark that should find the kept model needs a fixed port
  (`bench-avatar.mjs --profile` does that).
- three.js makes one morph-target texture per morphed geometry: the head's 5 morphed meshes plus 4 pictures are 9
  textures. Two heads share nothing (each parses its own copy).
- The realistic head is 13,062 triangles. The gate scene has 11,692 without a friend, so with the head a scene
  would be about 25,000 against the ceiling of 16,000. The gate does not see it (no friend in its scene). The
  ceiling was left alone; whether to change it is the owner's decision, with headset evidence.
- The head was made without Blender: `web/scripts/avatar/build-realistic-head.py` (Python + `gltfpack`), from the
  CC0 `mpfb.glb` of `met4citizen/TalkingHead`. `gltfpack` drops texture coordinates of meshes without a texture
  unless told `-kv`, and merges meshes unless told `-kn -km`.
- `src/ui/reuse.test.ts` fails on any `createElement('canvas')` outside `src/ui/`, a benchmark page included: let
  `THREE.WebGLRenderer` make its own canvas.
- A Vite dev server reloads the page the first time it meets a new dependency (here `onnxruntime-web`), which
  looks like settings changing by themselves in a scripted test. Run the flow twice.
- `src/minimalBridge/assistant/runsOn.test.ts` failed twice in full `pnpm test` runs while a GPU benchmark was
  running on the same PC (different tests each time), and passed alone and in three later full runs.

## Checking a change here

- `pnpm bench:avatar` in `web/` (needs a GPU; `--only render` needs no model). Not part of the gate.
- With both features off, `pnpm check:perf` must read as before: the ONNX runtime (28.7 MB WASM), the worker, the
  glTF loader and `realisticHead.ts` must stay out of `index-*.js`. `avatar/index.ts` may import only the two
  switching wrappers and the settings store statically.
- `web/src/main.ts` stood at exactly its limit of 3,279 code lines on 2026-12-31 (this work adds one line to it,
  an import). The next line added there makes its reorganization due (AGENTS.md, file length limits).
- `bundle.indexGzipBytes` read 200,463 B of 204,800 B on 2026-12-31 after the rebase onto `b1fea52`; about 1.4 KB
  of it is this work.
