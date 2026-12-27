# Project state (2026-12-27)

- The native Steam Frame client (`frame/`: `vr-lobby-daemon` + `vr-lobby-xr` + `iris_decode_smoke` +
  `steam_ui_smoke`) is built and smoke-verified on hardware (Milestone 2 complete). M3 (native Steam UI
  capture & H.264 encode wired into WebRTC) is next.
- On the Frame hardware (measured 2026-12-27 with synthetic proximity/pose, not human-worn):
  `iris_decode_smoke` decoded `60/60` `1920×1088` NV12 frames at `1.26 ms/frame` with Turnip DMA-BUF
  import; `vr-lobby-daemon --host --self-check` persisted the same `tc...` link across runs, enabled
  OpenAL Soft HRTF, parsed PipeWire `steamos.mic-filters`, and reported `handoff_paused=false`;
  `vr-lobby-xr` rendered `1728×1728` multiview 4× MSAA at `71.8–72.4 fps` (`void`, 120 frames) and
  `74.7 fps` (baked `nebula`, 30 frames) with `depth_layer`, `hand_tracking`, `eye_gaze`,
  `cylinder_layer`, `foveation_eye_tracked`, and `dmabuf_import` enabled.
- **Not yet verified on hardware:** human-worn visual check of the native scene, a live 2-peer
  Frame↔Windows WebRTC session (including voice and incoming H.264 video on the Quad underlay layer),
  and live external game voice handoff triggering.
- Web changes made after commit `8e27342` have not been re-checked on a real headset. NOTES.md says so
  per entry; keep that up.
- Pushing to `main` deploys `web/` to GitHub Pages at once.
