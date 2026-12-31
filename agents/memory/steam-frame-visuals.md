# Steam Frame visuals

Budget (Valve's guidance, from `docs/research/01-*`): at least 72 fps (13.9 ms), 1728×1728 per eye,
never below 1440×1440. Adreno 750, a tile-based mobile GPU: per-pixel shader work costs most.

## Web client, drawn by the headset itself (`web/src/scene/graphicsProfile.ts`)

The `steam-frame` profile is chosen by GPU name (Linux, not Android, "Adreno" or "Turnip").
`?gfx=frame` and `?gfx=full` force it; `__vrLobbyDiag().graphics` in the console says which is active.
A Frame streaming from a PC runs the page on the PC and correctly gets `full`.

- **Eye resolution:** the Frame's browser was measured defaulting to 1440 per eye (Chromium 156,
  2026-09), the bare minimum, so `steam-frame` targets 1728 px. On 2026-12-29 a Windows RTX 3060
  Laptop running SteamVR at 150% supersampling gave Chrome a `6072×3036` WebGL buffer (1.44 GB Chrome
  GPU VRAM and 100% GDDR6 bus load). Capping `full` at 2160 px undersampled below SteamVR's ~2480 px
  distortion-compensated 100% baseline and made desktop stream text unreadable, while uncapped
  `3036 px` (150% SS) with 16× anisotropy and an 8-tap RGSS+CAS shader ran at ~74.8 fps (8% slow
  frames, 2.07 GB Chrome GPU VRAM). So `full` now caps at `2688 px` (~108% linear / 118% area of
  100% native; overrideable via `?eye=full` or `?eye=<px>`), disables fixed foveation (`foveation:
  0`), keeps skies baked (`2048 px`), and uses 8× anisotropy plus a 5-tap zero-`pow` CAS shader on
  `VirtualScreen`. WebXR takes only a factor of the browser's default, so a throwaway `XRWebGLLayer`
  (without antialias/depth/stencil) reveals it and computes the factor.
- **Skies are baked** (`skyBaker.ts`): on both `steam-frame` (1536 px) and `full` (2048 px), the
  noise-heavy skies are drawn once into a cube map, one face per frame, then cost one texture read
  per pixel. They stand still as a result. Night Void is cheap and stays live (`cheapSky`). Mark a
  new sky `cheapSky` only if it uses no noise or loops.
- **UI `CanvasTexture` format and hover (`web/src/ui/canvasMaterial.ts`):** measured on `msi-win`
  (Windows Chrome 159 / ANGLE D3D11 / RTX 3060, 2026-12-29), `CanvasTexture` with
  `THREE.SRGBColorSpace` (`GL_SRGB8_ALPHA8`) falls back to synchronous GPU→CPU readback on
  `CrGpuMain` (`33–41 ms` for `1696×1184`, with or without mipmaps), pushing `XRCompositing`
  (`kFinish`) onto Windows' `15.625 ms` sleep cliff. Using `THREE.NoColorSpace` (`GL_RGBA8`) with
  a display-sRGB `ShaderMaterial` stays on the GPU-to-GPU blit path (`0.15–0.30 ms`), and the worn
  `WristMenu` draws hover highlights via shader uniforms (`uHoverRect` / `uHoverStyle`) so pointer
  sweeps trigger zero Canvas2D redraws or texture uploads.
- **Cartridges** are 3 draw calls each, not 6 (all platforms). Two full racks in VR: 480 calls a frame,
  still the biggest draw-call cost. Next step if needed: a label atlas plus instancing.

Tried and dropped: Lambert shading for the floor. It made the floor visibly darker.

Already at maximum, nothing to gain: three.js requests full fixed foveation by default.

**Not yet verified on a Frame:** the GPU name Chromium reports there, frame rate at 1728, comfort.
If it misses 72 fps, lower `eyeWidthPx` first (1440 at the least).

## Per-player Display settings (2026-12-31)

Quality-compromising optimizations are now optional and configurable per player in **All settings → Graphics** (keys `display.*`)
(`vr-lobby.display`, `web/src/scene/displaySettings.ts`, never synced). `GRAPHICS_PROFILES` remains the hardware
reference baseline; on PC (`full`) the default preset is `quality` (native eye resolution, 16× anisotropy,
`-0.65` UI mip bias, smooth anti-aliased `fwidth()` floor grid & cutout `alphaToCoverage` / soft panel edges,
4-tap linear-light RGSS + CAS screen shader, high world detail, `baked-2k` sky so the headless perf gate passes,
with `live` and `baked-4k` selectable). On `steam-frame` the default preset is `performance`. Verified in unit
tests, typecheck, lint, dep-check, bundle build, and hygiene check (not yet run through live `check:perf` on
this machine because no Chrome/Chromium binary is installed, and not yet re-checked on a worn headset).

## Native renderer (M2, removed 2026-12-30)

The native client is gone. Kept for what it showed about the Steam Frame. It was implemented and smoke-tested on a
live Steam Frame on 2026-12-27 (synthetic pose, not human-worn):

- Vulkan 1.2 via `XR_KHR_vulkan_enable2` (`Turnip Adreno (TM) 750`, `dmabuf_import=true`).
- Recommended stereo swapchain `1728×1728`, multiview (`array_size = 2`) with 4× MSAA transient color
  and depth resolved in tile memory via `RenderPassCreateInfo2` (`STORE_OP_DONT_CARE` on MSAA images).
- Submits `CompositionLayerDepthInfoKHR` for reprojection.
- Runtime reports `hand_tracking=true`, `eye_gaze=true`, `local_floor=true`, `cylinder_layer=true`,
  and `foveation_eye_tracked=true`; foveation profile creation succeeds (eye-tracked binding not yet
  verified human-worn).
- Skies: `void` draws live; the 7 noise-heavy skies bake once into a `1024×1024` `RGBA8_SRGB` cubemap.
- Remote video: background `iris` `/dev/video-dec0` DMA-BUF import (`StorageBuffer` → `nv12_to_rgba.comp`
  into `R8G8B8A8_UNORM` OpenXR Quad/Cylinder underlay swapchain with explicit `UNDEFINED → GENERAL →
  SHADER_READ_ONLY_OPTIMAL` barriers) + alpha=0 depth-writing punch-through quad.
- Measured on hardware (2026-12-27, synthetic pose): `void` 120 frames @ `71.8–72.4 fps`; baked
  `nebula` 30 frames @ `74.7 fps`. Live incoming Quad video and human-worn visual check are pending.
