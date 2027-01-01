# VR performance gate (>72 FPS)

Target: **>72 FPS** (`<= 13.89 ms` @ 72 Hz, `<= 12.50 ms` @ 80 Hz VRLink, `< 2.0 ms` GPU fast-spin
work, `<= 1.5 ms/frame` JS page work) on an **NVIDIA GeForce RTX 3060 Laptop GPU (6 GB, 75 W)**
driving SteamVR 80 Hz VRLink, and **>= 72 FPS** standalone on Steam Frame (Adreno 750 @ 72 Hz).

Single source of truth for numeric ceilings: [`web/perf-budgets.json`](../../web/perf-budgets.json).
Never loosen a ceiling to silence a regression — optimize the code; only change a ceiling
intentionally with measured headset/GPU evidence.

## Why `< 2.0 ms` GPU work matters on Windows 11

Measured on live hardware (RTX 3060 Laptop GPU, Chrome OpenXR, SteamVR 80 Hz VRLink, 2026-12-29):
Chrome's `kFinish` stays in busy-spin mode when GPU completion is under `~2 ms`, holding
**79.6 fps** with **0%** slow frames at `5376×2688`, `0.83 ms` GPU wait, `1.0 ms` page work, and
`0` DOM churn. When GPU work crosses `~2 ms`, `kFinish` sleeps onto Windows 11's `15.625 ms`
per-process timer tick (beating against `12.5 ms` / 80 Hz), dropping into a **48–51 fps** sawtooth
and triggering GPU idle downclocking.

## Two-tier gate & commands

Run from `web/`:

- Tier 1 (runs in `pnpm test`): `src/perf/perfGate.test.ts` guards target floor, graphics profile,
  sky-baking, crisp-shader limits, zero idle churn invariants, and fastest-of-many-batches (so that a loaded machine does not fail them) CPU hot-path
  microbenchmarks.
- Tier 2 (runs after `pnpm build`): `pnpm check:perf` (`node scripts/check-perf.mjs`) launches
  headless Chromium with SwiftShader + `scripts/fake-webxr.js` (`synthwave` baked sky, 3 pinned
  panels, tracked hands). Also supports `--self-test` and `--json`. Exit codes: `0` pass, `1`
  ceiling failed, `2` missing `web/dist/`, `3` Chromium not found.

## Emulator baseline (2026-12-29, SwiftShader — timing != GPU FPS)

Measured in headless Chromium on macOS arm64 (SwiftShader software rendering; structural counts and
deltas are enforced, wall-clock FPS is NOT comparable to real GPUs):

- `bundle.indexGzipBytes`: `194184 B` (ceiling `204800 B`)
- `backdropBaked`: `true`
- `render.calls` (peak): `44` (ceiling `60`)
- `render.triangles` (peak): `11395` (ceiling `16000`)
- `memory.textures` / `memory.geometries` (peak): `17` / `43` (ceilings `24` / `60`), leaks `0` / `0`
- `dom.Nodes` / `dom.LayoutObjects` / `dom.LayoutCount` / `dom.RecalcStyleCount` deltas: `0`
- `gl.texUploadsPerSec` / `canvas.drawsPerSec`: `0.75–0.76/s` / `0.75–0.76/s` (ceilings `3/s` / `4/s`)
- `gl.shaderCompiles` (steady): `0` (ceiling `0`)
- `js.scriptMsPerFrame`: `0.93–0.99 ms` (ceiling `15 ms` under SwiftShader)
- `errors.console` / `errors.page`: `0` / `0`

## Checklist for new `web/` features

- Bake non-trivial skies (`cheapSky: true` only for shaders without `noise()`, `fbm()`, or loops).
- Dirty-key 2D canvases and skip idle/private keepalive uploads.
- Do not write flatscreen DOM while `inVR` is true.
- Reuse scratch buffers/matrices in per-frame XR loops and avoid steady-state shader compiles.
- Dispose every texture and geometry created dynamically (`0` leaks across steady-state frames).

`bundle.indexGzipBytes` counts only `index-*.js`, not the chunks it imports statically (about 180 KiB more, mostly
`three`). Removing a lazy module's import can move such a chunk into `index` with no more downloaded: compare the
static imports before and after. Seen 2026-12-29, when `worldView` moved in (+2 KiB) and the total fell.
- **The first download had 0.1 KiB left** (2027-01-01: 199.9 of 200.0 KiB gzipped on `main`), so any new line in
  the entry chunk failed `check-bundle`. What decides whether bytes may be an asset, with the reader of model files
  (`world/assets/inspect.ts`, `glb.ts`), is now fetched when the first asset comes (`inspector` in
  `worldAssets.ts`), which left 197.1 KiB used. Measured with `pnpm build` in the cloud container. Before adding to
  a module `main.ts` imports statically, look for what of it can come with a chunk that is fetched later, as the
  windows' kept places do (`live/keptStore.ts` is the door, `live/keptWindows.ts` comes with what draws them).

