# Steam Frame visuals

Budget (Valve's guidance, from `docs/research/01-*`): at least 72 fps (13.9 ms), 1728×1728 per eye,
never below 1440×1440. Adreno 750, a tile-based mobile GPU: per-pixel shader work costs most.

## Web client, drawn by the headset itself (`web/src/scene/graphicsProfile.ts`)

The `steam-frame` profile is chosen by GPU name (Linux, not Android, "Adreno" or "Turnip").
`?gfx=frame` and `?gfx=full` force it; `__vrLobbyDiag().graphics` in the console says which is active.
A Frame streaming from a PC runs the page on the PC and correctly gets `full`.

- **Eye resolution:** its browser was measured defaulting to 1440 per eye (Chromium 156, 2026-09), the
  bare minimum. WebXR takes only a factor of that default, so a throwaway `XRWebGLLayer` reveals the
  default and the factor is computed to reach 1728.
- **Skies are baked** (`skyBaker.ts`): the noise-heavy skies are drawn once into a 1536 px cube map, one
  face per frame, then cost one texture read per pixel. They stand still as a result. Night Void is
  cheap and stays live (`cheapSky`). Mark a new sky `cheapSky` only if it uses no noise or loops.
- **Cartridges** are 3 draw calls each, not 6 (all platforms). Two full racks in VR: 480 calls a frame,
  still the biggest draw-call cost. Next step if needed: a label atlas plus instancing.

Tried and dropped: Lambert shading for the floor. It made the floor visibly darker.

Already at maximum, nothing to gain: three.js requests full fixed foveation by default.

**Not yet verified on a Frame:** the GPU name Chromium reports there, frame rate at 1728, comfort.
If it misses 72 fps, lower `eyeWidthPx` first (1440 at the least).

## Native renderer (M2), not written yet

- Vulkan through `XR_KHR_vulkan_enable2`; OpenGL goes through Zink.
- Eye-tracked foveation: `XR_FB_foveation*` with `XR_META_foveation_eye_tracked`.
- Submit depth (`XR_KHR_composition_layer_depth`) for reprojection.
- Shared screens go on Quad/Cylinder compositor layers, not into the eye buffer, so text stays sharp.
- Draw both eyes in one multiview pass with 4x MSAA resolved in tile memory; do not store the MSAA image.
- Bake skies the same way as the web client. The GLSL is in `web/src/scene/backdrops.ts`.

The last two are design advice, not measured here.
