# Steam Frame Technical Research: Floating-Window Sharing, Hardware Video Codecs & Real-Time Voice Stack

*Research track 05 · Completed 2026-12-26 · See [README.md](README.md) for cross-report reconciliations.*

> **Evidence legend:** **Verified on Frame** = proven on Steam Frame hardware in hardware-verified notes/code; **Web/Upstream** = corroborated from 2025–2026 upstream docs/kernel/Chrome/community reports; **Needs Probe** = must be verified with a read-only probe on `frame` before building.

---

## 1. Steam Frame Windowing Architecture & Floating-Window Capture Feasibility

### 1.1 Ground-Truth Display Stack (**Verified on Frame**)

```text
SteamVR (vrserver, vrcompositor, vrdashboard)   ← composites 3D scene + panels + passthrough
 └─ gamescope --backend openvr --xwayland-count 2 --virtual-connector-strategy PerAppId
     ├─ Xwayland :0   (Steam UI `valve.steam.gamepadui.*`, custom tagged apps, nested Plasma)
     ├─ Xwayland :1   (Steam-launched flat apps / Chromium / Proton games)
     ├─ Wayland `gamescope-0`  (native Wayland clients + Lepton Android HWC HAL)
     └─ steamos-nested-desktop (`kwin_wayland` 1280×800, `XDG_RUNTIME_DIR=/run/user/1000/nested_plasma`,
                                `WAYLAND_DISPLAY=wayland-0`, `DISPLAY=:2`, private D-Bus)
Lepton (Android 11 / LineageOS 18.1, rootless podman `lepton-steamlaunch-<id>`, ADB on 127.0.0.1:5555+N)
  └─ Android HWC connects directly as a native Wayland client to `gamescope-0` (no X11 window)
```

- Every distinct `STEAM_GAME` app ID on gamescope becomes its own SteamVR overlay: `valve.steam.desktopgame.<appid>` (plus `.layer1..7`), of type `VROverlayType_Dashboard_Main` (`VROverlayTransform_DashboardTab` = type 5).
- Untagged windows on `:0` share app ID `0` (including the single 1280×800 nested Plasma desktop panel). Apps launched inside Plasma stay trapped inside that single desktop rectangle unless launched directly on `DISPLAY=:0` and tagged with `STEAM_GAME`.
- Gamescope publishes window metadata on `:0`'s X11 root properties (`GAMESCOPE_FOCUSABLE_WINDOWS` triples `(window, app_id, pid)`, `GAMESCOPE_FOCUSABLE_APPS`, `GAMESCOPE_FOCUSED_WINDOW`, `GAMESCOPE_FOCUS_DISPLAY`), and `vrcmd --overlays` lists all `VROverlayType_Dashboard_Main` keys, titles, and visibility.

### 1.2 Do Floating 2D Panels Survive When Our Native OpenXR VR Lobby Runs?
**Yes — with a crucial distinction between Dashboard-docked vs. "Float in World":**
- **Docked on Dashboard (default):** Launching an OpenXR scene app (`helloxr -g Vulkan`) hides the dashboard, flipping the panel overlay from `visible` to `not_visible`, **but the app process, overlay handle, and video streams stay alive** (**Verified on Frame**). Calling `IVROverlay::ShowOverlay` or `SetOverlayTransformAbsolute` on a gamescope-owned overlay returns error `12` (`PermissionDenied`).
- **"Float in World" (detached via SteamVR dashboard):** Detached panels **stay anchored and visible in 3D room space** even after the dashboard closes while an active VR app runs (**Web/Upstream**, Steam Frame 2026 multitasking behavior + SteamVR dashboard `chunk~8012d0c89.js` `dockLocation = World`).
- **Input caveat:** While focused on the OpenXR VR app, floated panels become **view-only** (so gameplay input doesn't click them accidentally); pressing the Steam button restores laser interaction. Note also that our app can inject mouse/keyboard input into the *focused* gamescope panel without root via gamescope's EIS socket `/run/user/1000/gamescope-0-ei` (`libei.so.1`, **Verified on Frame**), though focus only moves via SteamVR laser/overlay events.

### 1.3 Capture Feasibility Matrix (Strict NO-ROOT Constraint on `steamos`)

| Capture Mechanism | No Root? | Per-Window? | Covers What? | Status & Key Details |
|---|---|---|---|---|
| **1. X11/XWayland window grab (`XComposite` + `MIT-SHM` / `DRI3` / `ffmpeg -f x11grab -window_id <id> -i :<disp>`)** | **Yes** | **Yes** | XWayland apps on `:0` & `:1`: Chromium, Firefox, Electron (T3 Code), Konsole, nested Plasma desktop (as 1 panel), GL/SW apps | **WORKS — Verified on Frame**. Root grab is black; per-window grab works (~30–60 fps). **Zero-copy upgrade (`Needs Probe`):** `xcb_composite_name_window_pixmap` + `xcb_dri3_buffer_from_pixmap` → DMA-BUF fd → Vulkan → `iris` encoder. **Hard limits:** Shows **black** for Vulkan apps using `VkLayer_FROG_gamescope_wsi` (swapchain bypasses XWayland pixmap, verified with `xwd`); **cannot see** pure Wayland apps or **Lepton Android panels**. |
| **2. OpenVR `IVROverlayView_003::AcquireOverlayView` / `IsViewingPermitted`** | **Yes** | **Yes** | *Potentially* **EVERY** SteamVR panel (`valve.steam.desktopgame.*`, X11, Vulkan WSI, Wayland, Lepton, Steam UI) as a **zero-copy Vulkan `VkImage`** | **HIGH-VALUE UNKNOWN — Needs Probe!** Proven working without root for `system.HeadsetView` in `framecorder/src/headset_view.rs` (`VRApplication_Background` type 3). However, SteamVR gates cross-process texture access via `IsViewingPermitted()` and returns error `12` (`PermissionDenied`) for restricted/dashboard overlays. Because `ShowOverlay`/`SetOverlayTransformAbsolute` return error 12 on `valve.steam.desktopgame.*`, `AcquireOverlayView` *may* also be denied. **Run Probe 1 immediately** — if permitted, this is the cleanest possible universal zero-copy path! |
| **3. PipeWire per-application audio capture (`libpipewire` / `target.object` / monitor ports)** | **Yes** | **Yes** (audio only) | Isolated audio of the chosen window's PID/process tree (no friend voice or lobby echo!) | **WORKS — Web/Upstream + Verified PipeWire access on Frame** (`framecorder/src/audio.rs` connects directly with `pipewire-rs`). Match `GAMESCOPE_FOCUSABLE_WINDOWS` PID (and child processes, e.g., Chromium audio utility process) to PipeWire `Stream/Output/Audio` nodes and tap their monitor ports. **Caveat:** PipeWire restarts occasionally on Frame when launching games (`audio.rs:88`) — must auto-reconnect. |
| **4. Gamescope PipeWire video source (`gamescope` node)** | **Yes** | **No** (1 stream only) | Focused/primary composited flat layer from gamescope | **PARTIAL — Verified node exists on Frame** ("gamescope also publishes a PipeWire `gamescope` video source, but the Frame's GStreamer has no `pipewiresrc`"). Native `libpipewire` can read it directly, but `gamescope/src/pipewire.cpp` publishes a single flat output stream, not per-panel streams. |
| **5. Lepton Android ADB / `podman exec` (`scrcpy-server` / `screenrecord`)** | **Yes** | **Yes** (Android panels) | Individual Lepton Android 2D panels (`lepton-steamlaunch-<id>`, ADB `127.0.0.1:5555+N`) | **WORKAROUND — Verified ADB/podman access on Frame**. If `IVROverlayView` denies Lepton overlays, you can push/run a lightweight `scrcpy-server` or capture via `podman exec` to stream that container's SurfaceFlinger H.264 feed without root. |
| **6. `xdg-desktop-portal` Screencast + PipeWire** | **Yes** | Nested Plasma only | Windows **inside** the nested Plasma desktop (`kwin_wayland` on `nested_plasma` D-Bus) | **IMPOSSIBLE in Game Mode (gamescope)** — gamescope has no portal backend. Only exists inside `steamos-nested-desktop` (`xdg-desktop-portal-kde` on the private `nested_plasma` session bus) and prompts a KDE picker dialog inside the desktop panel. |
| **7. Wayland capture protocols (`zwlr_screencopy`, `ext-image-copy-capture`, `gamescopectl screenshot`)** | **Yes** | **No** | `gamescopectl screenshot` captures one flat gamescope layer to PNG file | **UNSUITABLE.** Gamescope does not expose `zwlr_screencopy` or `ext-image-copy-capture` per-window capture. `gamescopectl screenshot` writes asynchronously to disk and can grab the wrong layer (e.g. Lepton instead of the focused app). |
| **8. `v4l2loopback` `/dev/video99` (`steamvr-v4l2cam.service`)** | **Yes** | **No** (Full HMD eye) | Single-eye 1920×1080 RGB24 mirror of `system.HeadsetView` (~70 fps) | **WRONG UX + PRIVACY HAZARD — Verified on Frame**. Moves with head, cannot isolate a single window, and **includes real room passthrough pixels** on SteamOS 0.5.6+. **Never use as silent fallback.** |
| **9. KMS/DRM scanout (`framecorder-grab`)** | **NO (`CAP_SYS_ADMIN`)** | **No** (Full panel) | Lens-warped stereo scanout framebuffer | **IMPOSSIBLE without root** (`framecorder/docs/how-it-works.md`). |

### 1.4 Recommended Window-Sharing Architecture & Fallback UX
1. **Primary (if Probe 1 passes):** Enumerate panels via `vrcmd --overlays` + `GAMESCOPE_FOCUSABLE_WINDOWS` → capture selected overlay zero-copy via `IVROverlayView_003::AcquireOverlayView` → Vulkan compute NV12 → Qualcomm `iris` V4L2 H.264 encoder → WebRTC + per-app PipeWire audio.
2. **Primary (if Probe 1 returns `PermissionDenied`):** Enumerate XWayland panels on `:0`/`:1` via `GAMESCOPE_FOCUSABLE_WINDOWS` + `_NET_WM_NAME` → capture selected X11 window via **`XComposite` + `DRI3` DMA-BUF** (if Probe 2 passes) or **`XShmGetImage` (`MIT-SHM`)** (fast in-process replacement for `ffmpeg x11grab`) → Vulkan NV12 → `iris` V4L2 H.264 encoder + per-app PipeWire audio. (Optionally add Lepton ADB/`scrcpy` capture for Android panels.)
3. **Clean Fallback UX (and best option for shared interactive browsing/watch-parties):** Provide an **"Open Shared Browser / App in Lobby"** button that spawns an owned Chromium/CEF (or X11 app on a dedicated virtual display/offscreen Vulkan texture) directly inside our VR lobby. This guarantees 100% capture reliability (even for GPU-accelerated/Vulkan content), isolated audio, shared 3D screen placement with co-op cursors/lasers, and direct interaction without opening the Steam dashboard.

---

## 2. Hardware Video Acceleration & WebRTC Codec Interop (Frame ↔ Windows Chrome)

### 2.1 Steam Frame (Snapdragon 8 Gen 3 / SM8650 / Kernel 6.18 / Mesa Turnip) Ground Truth
- **Hardware VPU (`qcom/iris` stateful V4L2 M2M driver):**
  - **Decoder (`/dev/video22`, `iris_decoder`):** Hardware decode for **H.264, HEVC/H.265, VP9** (**Verified H.264 & HEVC on Frame**: stock `ffmpeg` `h264_v4l2m2m` decoded 150 frames of 1080p H.264 in **0.128 s = ~0.85 ms/frame**). Upstream Linux 6.18–6.19 added `V4L2_PIX_FMT_AV1` stateful decode patches for Gen2 `iris` (**Web/Upstream**; **Needs Probe** on the exact kernel).
  - **Encoder (`/dev/video23` → `/dev/video-enc0`, `iris_encoder`):** Hardware encode for **H.264 and HEVC/H.265 ONLY** (**Verified on Frame** in `framecorder/src/encoder.rs`: zero CPU/GPU encode cost at 1080p72–90, ~0.6 ms GPU for NV12 shader, ~5–7% of 1 core total). **NO hardware VP9 or AV1 encoder exists on SM8650.**
- **Mesa Turnip Vulkan Video (`VK_KHR_video_decode_queue` / `VK_KHR_video_encode_queue`):**
  - **NOT SUPPORTED on Adreno 750 / Mesa Turnip in 2025–2026** (**Web/Upstream**). Video encode/decode lives in Qualcomm's separate Iris VPU block, not Adreno GPU shaders. Use **V4L2 M2M + DMABUF ↔ Vulkan** (`VK_EXT_external_memory_dma_buf` + `VK_KHR_sampler_ycbcr_conversion`), NOT Vulkan Video.
- **Verified Landmines on SteamOS Frame:**
  - ❌ **Stock `ffmpeg` (`n7.0`) `h264_v4l2m2m` / `hevc_v4l2m2m` ENCODE:** **SIGSEGV (exit 139)** every time on `iris_encoder`, even with synthetic `testsrc`, NV12/YUV420P, `-threads 1` (**Verified on Frame**).
  - ❌ **Stock GStreamer (`1.24.2`) `v4l2h264dec`:** **SIGSEGV (exit 139)** after 1st frame (**Verified on Frame**), and GStreamer also lacks `pipewiresrc`. Do NOT rely on stock GStreamer `webrtcbin` + `v4l2h264*` on Frame.
  - ❌ **Chromium XR on Frame:** Decodes H.264 in **software** (4–6 ms/frame at 1080p, **Verified on Frame**).
  - ✅ **Direct V4L2 mplane (`v4l2r` / raw ioctls):** Works rock-solidly (`framecorder/src/encoder.rs`, MIT-licensed, ~571 lines of Rust proven on Steam Frame!).

### 2.2 WebRTC Codec Interop Matrix (Steam Frame ↔ Windows Chromium 2025–2026)

| Codec | Frame HW Encode | Frame HW Decode | Windows Chrome 2025–2026 | Verdict |
|---|---|---|---|---|
| **H.264 (AVC)** — High (`64002a`, `bf=0`) & Constrained Baseline (`42e028`) | **Yes (`iris`, 0% CPU)** | **Yes (`iris`, <1 ms/frame)** | **Universal HW decode (`D3D11VideoDecoder`) + HW encode (`MFVideoEncoder`)** + software fallbacks (`FFmpeg`/`OpenH264`) | **PRIMARY RECOMMENDED CODEC (both directions).** Best latency, zero CPU load on Frame, 100% browser interop. |
| **HEVC / H.265** (`profile-id=1` Main) | **Yes (`iris`, 0% CPU)** | **Yes (`iris`)** | **Native WebRTC in Chrome 136+ (default on)** — **STRICTLY HW-ONLY** (no software fallback; requires GPU HW support + Windows HEVC Video Extensions) | **OPTIONAL UPGRADE** if SDP negotiates it (sharper text/lower bitrate), never sole codec. |
| **VP9** | **No** (SW only — burns multiple cores) | **Yes (`iris`)** | Native HW/SW in Chrome | **Avoid for Frame → Chrome.** Viable receive-only backup (Chrome → Frame). |
| **AV1** | **No** (SW only — prohibitive on VR SoC) | **Maybe** (`Needs Probe` on kernel 6.18) | Native HW/SW in Chrome | **Avoid for Frame → Chrome.** |

### 2.3 Critical `qcom/iris` V4L2 Implementation Rules for Real-Time WebRTC
Directly derived from `framecorder/src/encoder.rs` & `live.rs` plus upstream `qcom/iris` behavior:
1. **In-band SPS/PPS on every IDR:** `iris` with `CID_HEADER_MODE=0` emits SPS/PPS **only once on the very first output packet** (`live.rs:58`). Either enable `V4L2_CID_MPEG_VIDEO_PREPEND_SPSPPS_TO_IDR` (verify in Probe 4) **or** cache SPS/PPS from packet 0 and prepend them to every keyframe before RTP packetization (`packetization-mode=1`).
2. **Zero B-frames & PLI/FIR keyframes:** Set `V4L2_CID_MPEG_VIDEO_B_FRAMES = 0`, and wire incoming WebRTC RTCP PLI/FIR directly to `V4L2_CID_MPEG_VIDEO_FORCE_KEY_FRAME = 1`.
3. **NV12 stride/alignment quirk:** `iris` pads luma height to 32 rows (`uv_offset = y_stride * got_h.next_multiple_of(32)` in `encoder.rs:283`) and requires `VIDIOC_S_SELECTION` (`SEL_TGT_CROP`) whenever buffer dims are rounded up to macroblock boundaries.
4. **Dynamic bitrate (GCC/TWCC):** Use `CID_BITRATE_MODE` (CBR if supported; fallback VBR with tight `CID_BITRATE_PEAK`) and update `CID_BITRATE` dynamically via `VIDIOC_S_CTRL` on WebRTC REMB/TWCC feedback.
5. **Session lifecycle stability:** Upstream `qcom/iris` had kernel use-after-free bugs (`iris_close` / `fmt_src`) on rapid open/close or mid-DRC teardowns (**Web/Upstream**). Always drain cleanly (`V4L2_ENC_CMD_STOP` → drain `BUF_FLAG_LAST` → `STREAMOFF`) and avoid thrashing V4L2 sessions.
6. **Recommended WebRTC stack for our native ARM64 app:** **`libdatachannel`** (C++/Rust) or **`webrtc-rs` / `str0m`** (Rust) driving our direct V4L2 `iris` encoder/decoder (adapted from `framecorder/src/encoder.rs`), OR native **`libwebrtc`** with a custom V4L2 `VideoEncoderFactory`/`VideoDecoderFactory`.

---

## 3. Real-Time Voice Chat Codecs & Audio Pipeline on Steam Frame

### 3.1 Voice Codec Recommendation: Software NEON `libopus` (Unanimous Winner)
- **Why software Opus strictly beats any hardware DSP offload:**
  - **Mandatory WebRTC MTI codec** — zero transcoding with Windows Chrome.
  - **CPU/power cost on Snapdragon 8 Gen 3 (ARMv9 NEON/ASIMD) is negligible:** ~0.3–0.8 ms encode + ~0.1–0.3 ms decode per 20 ms frame at 48 kHz (`complexity=5`) = **<1–2% of ONE core** out of 8 (<0.25% total CPU; for context, local PipeWire DSP benchmarks measured far heavier stereo phase-vocoder DSP at 0.7% of 1 core on ARM64).
  - Qualcomm Hexagon/ADSP offload is inaccessible from unprivileged Linux PipeWire and offers zero meaningful power/latency gain over NEON `libopus`.
- **Recommended Dual-Track Opus Configuration:**
  - **Voice chat track:** 48 kHz **mono**, 20 ms frames, `OPUS_APPLICATION_VOIP`, VBR **32–48 kbps** (fullband speech), `complexity=5`, **in-band FEC ON** (`OPUS_SET_INBAND_FEC(1)` + `OPUS_SET_PACKET_LOSS_PERC`), **DTX ON** (`OPUS_SET_DTX(1)`), native PLC.
  - **Shared window audio track (separate RTP track):** 48 kHz **stereo**, 20 ms frames, `OPUS_APPLICATION_AUDIO`, **96–128 kbps**, FEC ON, **DTX OFF** (keeps music/UI tails clean, allows independent spatialization/volume in lobby).

### 3.2 Steam Frame Speakers, Mic Array & PipeWire AEC Pitfalls
- **Hardware (**Web/Upstream**):** Dual opposed vibration-canceling speaker drivers per ear (open near-field in headstrap) + dual-microphone array.
- **CRITICAL FINDING — SteamOS ALREADY runs PipeWire AEC + Noise Suppression by default on Steam Frame!**
  - SteamOS wires the default mic through a PipeWire filter chain (`echo_cancel_fallback` / `steamos.filters.echo-cancellation`, WebRTC-based AEC + NS). Starting in **SteamOS 0.5.7**, Valve added user settings toggles to disable AEC/NS (e.g., for external earbuds/headphones) (**Web/Upstream**).
  - **Pitfall 1 — Double AEC:** Stacking in-app WebRTC APM echo cancellation on top of SteamOS's PipeWire AEC causes robotic pumping, clipped whispers, and wasted CPU.
  - **Pitfall 2 — External USB-C audio hijack bug:** Known SteamOS Frame issue where opening the mic while an external USB-C DAC/sink is active causes `echo_cancel_fallback` to break output routing (**Web/Upstream**).
  - **Pitfall 3 — Unworn mic auto-mute (**Verified on Frame**, `framecorder/README.md`):** Steam Frame mutes its mic whenever the headset is off your head (desk tests without synthetic worn proximity capture silence).
  - **Pitfall 4 — PipeWire restarts (**Verified on Frame**, `framecorder/src/audio.rs`):** Launching games can restart PipeWire; our native `libpipewire` client must watch core errors and reconnect cleanly.
  - **Pitfall 5 — No system `rnnoise` (**Verified on Frame** via local PipeWire DSP benchmarks):** SteamOS does not package `rnnoise`; `webrtc-audio-processing-2` builds cleanly on SteamOS ARM64 if needed.
- **Recommended Audio Pipeline Strategy:**
  1. Connect natively via `libpipewire` (same pattern as `framecorder/src/audio.rs`, 48 kHz F32LE).
  2. **Inspect PipeWire's default source metadata at startup** (`pw-dump` / registry properties).
     - If SteamOS's PipeWire AEC filter (`echo_cancel` / `steamos.filters.echo-cancellation`) is active on the default source → **do NOT run a second AEC/NS**; feed directly into Opus (with optional light HPF / soft limiter).
     - If system AEC is disabled/bypassed AND built-in open speakers are active → run in-app **WebRTC APM (`webrtc-audio-processing-2`, AEC3 + NS + AGC2)** using our lobby's mixed render stream (friend voice + shared window audio + SFX) as the far-end reference signal.

---

## 4. Concrete Read-Only Probes to Run on a Steam Frame

All probes below are **100% read-only, no-root**, and safe while respecting `/tmp/frame-test.lock`:

1. **Probe 1 — OpenVR `IVROverlayView_003::IsViewingPermitted` & `AcquireOverlayView` on a floating panel** *(highest leverage!)*:
   - With a Chromium/Konsole panel and (optionally) a Lepton panel open, list keys via `/opt/steamvr/bin/linuxarm64/vrcmd --overlays`.
   - Run a small read-only `VRApplication_Background` (type 3) Python/Rust script (modeled on `framecorder/src/headset_view.rs`) calling `IVROverlay_028::FindOverlay` → `IVROverlayView_003::IsViewingPermitted(handle)` (slot 3) on `valve.steam.desktopgame.<appid>` and `valve.steam.gamepadui.main`. If `true`, test `AcquireOverlayView` with a Vulkan device!
2. **Probe 2 — X11 `XComposite` + `DRI3` (`buffer_from_pixmap`) + `MIT-SHM` while an OpenXR app runs:**
   - Check `DISPLAY=:0 xdpyinfo -ext Composite -ext DRI3 -ext MIT-SHM` and test `xcb_composite_name_window_pixmap` + `xcb_dri3_buffer_from_pixmap` on a Chromium panel window ID from `GAMESCOPE_FOCUSABLE_WINDOWS` both normally and while `helloxr` is running with the panel Floated in World (checks zero-copy DMA-BUF availability & frame pacing while OpenXR is active).
3. **Probe 3 — Gamescope Wayland protocols & PipeWire video nodes:**
   - Run `WAYLAND_DISPLAY=gamescope-0 wayland-info` (or inspect globals) to confirm whether `ext-image-copy-capture` / `zwlr_screencopy` are absent, and run `pw-dump` filtering for `media.class == "Video/Source"` to inspect gamescope's PipeWire video stream(s) when 2+ panels are open.
4. **Probe 4 — Qualcomm `iris` V4L2 decoder & encoder exact capabilities:**
   - `v4l2-ctl -d /dev/video22 --list-formats-ext` (verify H264/HEVC/VP9 and check whether **AV1** is present in the kernel 6.18 build).
   - `v4l2-ctl -d /dev/video23 --list-formats-ext --list-ctrls-menus` (verify `h264_profile` Constrained Baseline vs High, `video_bitrate_mode` CBR vs VBR, `prepend_spspps_to_idr`, `repeat_sequence_header`, `force_key_frame`, and mid-stream bitrate update).
5. **Probe 5 — PipeWire Audio Graph, AEC Nodes & Per-App Stream Metadata:**
   - Run `wpctl status` and `pw-dump` while Chromium/a panel plays audio: inspect default source/sink names, `steamos.filters.echo-cancellation` / `echo_cancel*` nodes, mic sample rate/channel count, and verify `application.process.id` on Chromium's `Stream/Output/Audio` node for per-window audio isolation.
6. **Probe 6 — Turnip Vulkan Extensions Check:**
   - `vulkaninfo` filtered for `VK_KHR_sampler_ycbcr_conversion`, `VK_EXT_external_memory_dma_buf`, `VK_EXT_image_drm_format_modifier`, and `VK_KHR_video` (confirms zero-copy NV12 decode → Vulkan quad texturing and confirms no Vulkan Video).

---

## 5. Pitfalls & Assumptions to Confirm with the User

1. **Which floating windows does the user actually want to share?**
   - Web browsers (Chromium/Firefox), Electron/Linux desktop apps (Konsole, T3 Code), and the nested Plasma desktop are **guaranteed capturable today without root** via XWayland (`:0`/`:1`).
   - If the user also wants **Lepton Android 2D panels** or **Vulkan flat games**, we depend on Probe 1 (`IVROverlayView`) passing — or else need the Lepton ADB/`scrcpy` path (for Android) or an in-lobby browser/app launcher.
2. **Viewing & Interaction UX inside the VR Lobby:**
   - Steam Frame's native "Float in World" panels are **view-only** while an OpenXR scene app has focus (requiring the Steam button to interact). Ask the user: should sharing a floating window **(a)** just mirror it to the friend while the local user keeps their SteamVR floated panel, OR **(b)** also display it on a shared 3D screen inside the VR lobby (with optional pointer/click injection via gamescope EIS `/run/user/1000/gamescope-0-ei` or an in-lobby CEF browser)?
3. **Window Audio Isolation:**
   - Confirm whether sharing a window should share **only that window's audio** (recommended — feasible via PipeWire per-node capture, avoids echoing friend's voice/lobby SFX) vs. silent video only.
4. **Native Linux ARM64 OpenXR App Assumption:**
   - Confirm our Steam Frame VR lobby client is a **native Linux ARM64 OpenXR binary** (Rust/C++ + Vulkan). Running the lobby under Proton/FEX would cut it off from direct V4L2 `/dev/video22`/`23`, native `libpipewire`, and clean X11/OpenVR interop.
5. **Friend's Windows Browser / GPU Constraints:**
   - Confirm whether the friend runs modern Chrome/Edge (136+) on Windows with a GPU (NVIDIA/AMD/Intel) — H.264 works universally regardless; HEVC is strictly opt-in if their GPU + Windows HEVC Extensions support it.
6. **Passthrough Privacy Guardrail:**
   - Explicitly never fall back to `/dev/video99` (`system.HeadsetView`), as SteamOS 0.5.6+ composites live room passthrough behind panels into `/dev/video99`.

---

## 6. Sources Cited

### Web & Upstream References
- Valve OpenVR SDK (`IVROverlay_028`, `IVROverlayView_003`, `IsViewingPermitted`): `https://github.com/ValveSoftware/openvr/blob/v2.12.14/headers/openvr.h` & `https://github.com/ValveSoftware/openvr/blob/v2.12.14/headers/openvr_capi.h`
- Valve Gamescope (`OpenVRBackend.cpp`, `pipewire.cpp`, `--virtual-connector-strategy PerAppId`): `https://github.com/ValveSoftware/gamescope`
- Framecorder upstream: `https://github.com/coah80/framecorder`
- Valve Steam Frame debugging docs: `https://partner.steamgames.com/doc/steamhardware/steamframe/debugging`
- Chrome H.265/HEVC WebRTC support (default-enabled in Chrome 136, HW-only on Windows): Chrome Platform Status (`chromestatus.com`) & WebRTC H.264/H.265 docs
- Linux Kernel `drivers/media/platform/qcom/iris` (SM8650 V4L2 M2M driver, AV1 stateful decoder patch series for Linux 6.18–6.19, `iris_close` / `fmt_src` UAF fixes): mainline Linux kernel / LWN / Patchew
- PipeWire echo-cancellation & per-node audio routing (`libpipewire-module-echo-cancel`, `libspa-aec-webrtc`, `pw-record --target`): PipeWire / Arch Wiki / SteamOS 0.5.7 Frame audio reports
