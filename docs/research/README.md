# Research Index & Cross-Report Synthesis

Phase 0 research completed **2026-12-26** across six parallel tracks combining hardware-verified Steam Frame notes with late-2026 upstream/web findings.

The `0X-*.md` files below are the **concise synthesized reports**. Their companion files under `raw/0X-*-raw.md` contain the **full verbose raw research dossiers** dumped verbatim from each research subagent session (exact APIs, struct/flag names, bug IDs, CLs, rejected alternatives, measurements, and annotated bibliographies) for future reference without browsing session transcripts.

## Reports

| # | Summary Report | Raw Dossier | Headline Takeaway |
|---|---|---|---|
| 01 | [01-steam-frame-native-and-stack.md](01-steam-frame-native-and-stack.md) | [01-steam-frame-native-and-stack-raw.md](raw/01-steam-frame-native-and-stack-raw.md) | Build native Linux ARM64 (`glibc ≤ 2.39`, **not** `musl`) OpenXR + Vulkan; skip Lepton APKs. Best cross-platform path: **shared protocol + `.glb` assets + two thin clients** (Three.js WebGL2/WebXR + native Rust or Godot 4). |
| 02 | [02-prior-art-and-inspiration.md](02-prior-art-and-inspiration.md) | [02-prior-art-and-inspiration-raw.md](raw/02-prior-art-and-inspiration-raw.md) | Steal minimalism from Steam Frame Home, `SpatialTemplate` seating & bottom grab bar from visionOS, strict `Userspace`/`Worldspace` privacy split from Resonite/Immersed, `Travel Together` Steam URLs from Horizon, and PipeWire + flatscreen dev mode from WayVR/Stardust XR. |
| 03 | [03-p2p-networking-tailscale-tailcat.md](03-p2p-networking-tailscale-tailcat.md) | [03-p2p-networking-tailscale-tailcat-raw.md](raw/03-p2p-networking-tailscale-tailcat-raw.md) | **`tailscale/tailcat`** is real (Aug 2026) with **`tailcatchat`** GitHub Pages blueprint! Use `tailcat` WASM strictly for E2E-encrypted signaling/control (avoids DERP throttling & Chrome 147 LNA prompts & host loopback exposure); upgrade to direct **WebRTC** + optional host-minted Cloudflare TURN (1 TB/mo free). |
| 04 | [04-windows-webxr-and-screen-share.md](04-windows-webxr-and-screen-share.md) | [04-windows-webxr-and-screen-share-raw.md](raw/04-windows-webxr-and-screen-share-raw.md) | Stock Windows **Chrome/Edge 147+** ship OpenXR + **WebXR Layers** (`XRQuadLayer`, plus `XRCylinderLayer` in SteamVR 2.19+) for razor-sharp Steam UI text via underlay alpha punch-through. Chrome 141+ adds `restrictOwnAudio` & `windowAudio`. `getDisplayMedia()` cannot show its picker inside `immersive-vr`. |
| 05 | [05-steam-frame-window-share-and-codecs.md](05-steam-frame-window-share-and-codecs.md) | [05-steam-frame-window-share-and-codecs-raw.md](raw/05-steam-frame-window-share-and-codecs-raw.md) | XWayland window grab (`XComposite`/DRI3 or `MIT-SHM`) works today without root; `IVROverlayView_003::AcquireOverlayView` is the key probe for universal capture. Direct **V4L2 `iris`** is required (stock ffmpeg encode & GStreamer decode SIGSEGV). **NEON `libopus`** (<1–2% of 1 core) + inspect **PipeWire built-in AEC** to avoid double-AEC. |
| 07 | [07-avatar-v2-performance.md](07-avatar-v2-performance.md) | – (measured, 2026-12-31; no raw dossier) | **Avatar v2 built and measured on an RTX 3090 desktop, not in a headset.** `LAM_Audio2Expression` runs in a worker at 25 ms a step, but only as FP32 on WebGPU (404 MB); 06's INT8 pick is 0.3–1.2 s a step in a browser. The mouth is 250 ms behind the voice. A CC0 MPFB head with 52 morphs (1.5 MB, 13k triangles) costs +0.08 ms GPU there but would pass the 16,000-triangle ceiling. Both are opt-in and off. |
| 06 | [06-avatars-and-speech-facial-animation.md](06-avatars-and-speech-facial-animation.md) | [06-avatars-and-speech-facial-animation-raw.md](raw/06-avatars-and-speech-facial-animation-raw.md) | **Spatial Persona** feathered 3D bust + `SpatialTemplate` clamped seats + 19 B/pkt 30 Hz pose sync. Use canonical **ARKit-52 wire schema** from day 1: v1 voxel bust + `@met4citizen/headaudio` / `talking-avatar` CNN (<50 ms) → v2 MPFB2/MetaHuman/VRM `.glb` + sender-side `LAM_Audio2Expression` INT8 ONNX (no NNAPI on SteamOS). RPM shut down Jan 2026. |

---

## Cross-Report Reconciliations

Where individual research tracks surfaced general platform options alongside hardware-verified Steam Frame constraints, the reconciled ground truth for `vr-lobby` is:

1. **Native Steam Frame WebRTC Video Pipeline (Report 03 vs. Report 05):**
   - Report 03 notes GStreamer `webrtcbin` as a strong general Linux ARM64 option for hardware V4L2 decode.
   - **Reconciliation (Report 05 hardware verification wins):** On tested Steam Frame hardware, stock GStreamer (`1.24.2`) `v4l2h264dec` **SIGSEGVs (exit 139)** after frame 1 (and lacks `pipewiresrc`), and stock `ffmpeg` (`n7.0`) `h264_v4l2m2m` / `hevc_v4l2m2m` **encode** also SIGSEGVs on `iris_encoder`.
   - **Adopted baseline:** **`str0m` (Rust)** or **`libdatachannel` (C++/Rust)** paired with **direct Qualcomm `iris` V4L2 mplane ioctls** (proven in `framecorder/src/encoder.rs` & `moonlight-xr-steam-frame`) + DMABUF ↔ Vulkan zero-copy textures.

2. **Cross-Platform Video Codec (Report 04 vs. Report 05):**
   - Report 04 ranks AV1 and HEVC ahead of H.264 on Windows Chromium for screen-content text efficiency.
   - **Reconciliation (Report 05 SM8650 `iris` hardware limits win):** Qualcomm `iris` on Steam Frame hardware-encodes **H.264 and HEVC only** — it has **no hardware VP9 or AV1 encoder**. (Chrome's WebRTC HEVC also requires GPU HW support with no software fallback.)
   - **Adopted baseline:** **H.264** (`bf=0`, in-band SPS/PPS on IDR, PLI→`FORCE_KEY_FRAME`, `maintain-resolution`, 4–8 Mbps) as the **universal primary codec in both directions**; **HEVC** as an optional SDP-negotiated upgrade when both ends support HW HEVC; **VP9/AV1** strictly receive-only on Frame if Probe 4 confirms HW decode in kernel 6.18.

3. **Chromium WebXR on Steam Frame (Report 01 vs. Native Goal):**
   - Report 01 confirms Chromium 157+ / SteamOS 0.5.7+ unlocked immersive WebXR on Steam Frame.
   - **Reconciliation:** Treat Frame Chromium WebXR strictly as a **Phase 1 smoke-test / fallback** to validate multiplayer/WebRTC before writing native code. It does **not** replace the native ARM64 app because of ANGLE→Zink→Turnip GL translation, software H.264 decode (4–6 ms/frame CPU), higher battery/thermal draw, missing DFR / `XR_EXT_eye_gaze_interaction` / haptics, and lack of native floating-window capture.

---

## Consolidated Read-Only Steam Frame Probes (Completed 2026-12-26)

All 6 read-only, no-root probes (+ Probe 7 WirePlumber per-game voice detection) were executed on a Steam Frame (`SteamOS 0.5.12`, Linux `7.2.0`, `glibc 2.43`) over SSH. Full output and analysis live in [../probes/2026-12-26-steam-frame-probes.md](../probes/2026-12-26-steam-frame-probes.md), and the resulting design is in [../ARCHITECTURE.md](../ARCHITECTURE.md).

| Probe | Status | Headline Result |
|---|---|---|
| **Probe 1** — `IVROverlayView_003::IsViewingPermitted` | **Done** | **`True`** for all 7 tested overlays incl. `valve.steam.gamepadui.main` (live `AcquireOverlayView` while awake still to verify in M0.5/M2). |
| **Probe 2** — X11 `XGetImage` vs. `XComposite` + `DRI3` | **Done** | `XGetImage` is **0.0% non-zero (black)** on Steam UI (`0x2400005`); **`DRI3 v1.2` DMA-BUF** works (`8,392,704` B, UBWC `0x500000000000001`, 64.9% non-zero). |
| **Probe 3** — Gamescope Wayland & PipeWire video | **Done** | No `ext-image-copy-capture` / `zwlr_screencopy`; single PipeWire `Video/Source` (`gamescope`, id `97`). |
| **Probe 4** — Qualcomm `iris` V4L2 (`/dev/video22`/`23`) | **Done** | `iris_driver 7.2.0`: dec has **`H264`/`HEVC`/`VP90`/`AV01`**; enc has **`H264`/`HEVC`**, `prepend_sps_and_pps_to_idr`, `CBR`, `force_key_frame`. |
| **Probe 5 & 7** — PipeWire `1.6.8` AEC & per-game voice detection | **Done** | Smart AEC/NS filters toggle ON dynamically via `microphone-tracker.lua` (`sm-settings` `steamos.mic-filters`); non-virtual `Stream/Input/Audio` detects games using mic. |
| **Probe 6** — Turnip Vulkan & OpenXR | **Done** | Vulkan `1.4.363` has DMA-BUF/modifier/YCbCr exts & **0 `VK_KHR_video_*`**; OpenXR has **52 extensions** (eye gaze, DFR, cylinder layers). |
