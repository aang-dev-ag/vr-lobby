# Project state (2026-12-30)

- **What exists:** the web client `web/`; the Minimal Bridge `minimal-bridge/` with its tray `minimal-bridge-tray/`
  and the page's side of it, `web/src/minimalBridge/`; the Moonlight sidecar `sidecars/moonlight/`; the Frame
  Communicator `communicator/`; the shared Rust crates `crates/{proto,net,voice,updater}`; the Windows helper
  `tools/desktop-agent/`.
- **Removed on 2026-12-30:** the native Steam Frame VR client (`frame/`: a voice daemon and an OpenXR app, milestones
  M2 and M3) and the Rust bridge `bridge/` (`vr-lobby-bridge`, protocol v2, its extensions and shared pack). Do not
  look for them or bring them back. The bullets below marked "native client" are what it measured on the Frame,
  kept because the hardware facts still hold.
- On the Frame hardware, native client (measured 2026-12-27 with synthetic proximity/pose, not human-worn):
  an `iris` decoder decoded `60/60` `1920×1088` NV12 frames at `1.26 ms/frame` with Turnip DMA-BUF
  import; the voice daemon persisted the same `tc...` link across runs, enabled
  OpenAL Soft HRTF, parsed PipeWire `steamos.mic-filters`, and reported `handoff_paused=false`;
  the OpenXR app rendered `1728×1728` multiview 4× MSAA at `71.8–72.4 fps` (`void`, 120 frames) and
  `74.7 fps` (baked `nebula`, 30 frames) with `depth_layer`, `hand_tracking`, `eye_gaze`,
  `cylinder_layer`, `foveation_eye_tracked`, and `dmabuf_import` enabled.
- **DMA-BUF between GPU and encoder, native client (measured 2026-12-27):** `3d00000.gpu` (Adreno 750 / Turnip) is
  `dma-coherent=NO` while `aa00000.video-codec` (`iris`) is `dma-coherent=YES` (snoops CPU cache).
  Moving exported NV12 targets to `memoryTypes[1]` (`HOST_CACHED`) + mapping once +
  `vkInvalidateMappedMemoryRanges` + `DMA_BUF_IOCTL_SYNC` (`START|READ` + `END|READ`) after submit
  dropped `green_nv12_zero` from `1.56M / 2.05M` (`WC` type 0) to **`0` across `f00..f10` and `f30`**
  (`IDR #1 = 8213 B` vs `IDR #31 = 8212 B`, `frame0_luma min=16, max=16, mean=16.00`, `0.144–0.258 ms`
  avg GPU, `30.51 fps`). `OpenVr::connect_background()` in a process with a live OpenXR session tore that session
  down in `vrclient.so`.
- **Panels pulled off the wrist (2026-12-29):** the wrist menu, any one of its pages and the hosted agent's panel can stand in the room
  as one of the player's screens (`web/src/screen/pinnedPanels.ts`; ids `w-…`, private until shared, sent to the friend as
  video, so no protocol change). Seen in headless Chromium with the fake WebXR session, two pages; not on a headset.
- **Many movable screens in `web/` (2026-12-28/29, peer protocol v2):** up to 16 per player, moved
  and resized by their owner, shared by default. A v1 friend gets the first
  screen only.
  - **Seen in desktop Chromium only:** two browsers, new/new, new/old and old/new, a live update while
    connected, and VR grab/resize with a fake WebXR session.
  - **Not checked:** a headset, the XR quad-layer path (the fake session has no layers), a second real
    streaming source.
- **Two decoded screens on the Frame, and the Moonlight sidecar (2026-12-27):**
  - **Measured on Steam Frame hardware (synthetic proximity/pose, not human-worn):**
    two `iris` decoders at once decoded `60/60` `1920×1088` NV12 frames on
    `/dev/video-dec0` at `1.96–1.97 ms/frame` each with Turnip Adreno 750 DMA-BUF import (`100%` luma
    nonzero). Dual OpenXR Quad (`150` frames) and
    Cylinder (`60` frames) layers ran at `71.2 fps` with a compute-scratch image +
    `cmd_copy_image` (OpenXR quad swapchains reject `VK_IMAGE_USAGE_STORAGE_BIT`).
  - The standalone GPL-3.0-or-later sidecar `sidecars/moonlight/` (`vr-lobby-moonlight`, own
    empty `[workspace]` + lockfile, pinning `moonlight-common-rust` `985997ce`) has `info`, `pair`,
    `apps`, `stream`, `cancel` CLI commands, `0600` per-host cert storage, H.264 Annex-B AU assembly
    + SPS/PPS caching. Today the Minimal Bridge runs it (`sidecars/moonlight/README.md`). It was run on the Frame
    against an Apollo `7.1.431.-1` server (`vr-lobby-moonlight info`).
  - `docs/SCREEN-AUDIO-ARCHITECTURE.md` is about the sound of shared screens.
- **Worn headset timing of the native renderer (2026-12-27, with live `1920×1080 @ 30 fps` Steam UI H.264 capture
  active):** SteamVR `vrcmd --stats` reported
  `average_application_cpu_time_ms` **`0.65 ms`** after submission was pipelined (double-buffered command
  buffers and fences instead of a post-submit `wait_for_fences()` stall; `13.21–13.57 ms` before),
  `average_application_gpu_time_ms` **`3.61 ms`**, `71.88 Hz` steady-state (`362/362`
  presents/submits over 5 s), `0` post-startup dropped frames across `3,615` frames (`8` startup),
  `2` reprojected (`0.06%`, during backdrop cubemap bakes), with Adreno 750 at `366–500 MHz` (`36.6–38.5 °C`,
  `8.33 W` total battery draw).
- **Moonlight idle-gap fix (2026-12-27):** `moonlight-common-proto` is vendored and patched inside
  `sidecars/moonlight/vendor/moonlight-common-proto/` via `[patch]` so idle desktop gaps
  (`IDLE_FRAME_TIMEOUT = 2000 ms`) no longer trigger the upstream `100 ms`
  `FULL_FRAME_RECEIVE_TIMEOUT` unsync/IDR loop. Verified then with live paired `1920×1080 @ 30 fps` H.264
  streaming from Apollo into the native client (`4,320+` frames, `0` dropped, `0` IDR
  unsyncs after the first video packet).
- **Human-worn visual check, native client (2026-12-27):** a separate OpenXR `CompositionLayerQuad` underlay
  floated/lagged relative to its 3D bezel in `CompositionLayerProjection`. It was replaced with inline mipmapped
  textured quads inside the main render pass, which was not looked at worn.
- **Not verified on hardware when the native client was removed:** lit `valve.steam.gamepadui.main` frames (window stayed `visible=false` / valid `Y=16` black during the
  unattended run), and live external game voice handoff triggering.
- Web changes made after commit `8e27342` have not been re-checked on a real headset. NOTES.md says so
  per entry; keep that up.
- Pushing to `main` deploys `web/` to GitHub Pages at once.
