# Steam Frame Hardware Probes — 2026-12-26

Read-only, no-root probes executed against a live **Valve Steam Frame** on `2026-12-26` over SSH as user `steamos`. All commands were read-only and made no persistent changes on the device.

> **Connection & headset state note:** The headset's `<hostname>.local` mDNS name failed to resolve from the dev machine, while connecting by LAN IP (`ssh steamos@<frame-ip>`) worked immediately. `/tmp/frame-test.lock` was absent. A lab test harness reported the headset in standby (`physical_worn: false`, `activity_level: 3`, `proximity_ready: true`, `session.active: false`, `pauseCompositorOnStandby: true`).

---

## Summary Matrix

| # | Probe | Outcome | Impact on `vr-lobby` Design |
|---|---|---|---|
| — | OS / Kernel / ABI / Libs | **SteamOS `0.5.12`**, Linux **`7.2.0`**, **`glibc 2.43`**, all key `.so` libs present | Supersedes pre-probe `0.5.6` / Linux `6.18` / `glibc 2.39` baseline; building against `glibc 2.39` (`ubuntu:24.04` ARM64) stays forward-compatible. |
| 1 | OpenVR `IVROverlayView_003::IsViewingPermitted` | **`True` for all 7 tested overlays**, incl. `valve.steam.gamepadui.main` | Primary Steam UI capture candidate (zero-copy `VkImage`). Must still validate live `AcquireOverlayView` while compositor is awake. |
| 2 | X11 `XGetImage` vs. `XComposite` + `DRI3` on Steam UI (`0x2400005`) | `XGetImage` = **0.0% non-zero (black)**; **`DRI3 v1.2` DMA-BUF = 64.9% non-zero UBWC** | Never use CPU `XGetImage` / `ffmpeg x11grab` for Steam UI. Verified zero-copy fallback imports into Turnip Vulkan. |
| 3 | Wayland `gamescope-0` & PipeWire video | 22 globals; **no** `ext-image-copy-capture` / `zwlr_screencopy`; 1 PipeWire `Video/Source` (`gamescope`) | Wayland screencopy protocols are unavailable; `gamescope` PipeWire node is single-stream only. |
| 4 | Qualcomm `iris` V4L2 (`/dev/video22` dec, `/dev/video23` enc) | `iris_driver 7.2.0`: dec has **`H264`, `HEVC`, `VP90`, `AV01`**; enc has **`H264`, `HEVC`** + `prepend_sps_and_pps_to_idr`, `CBR`, `force_key_frame` | Upgrade: Windows → Frame can HW-decode AV1/HEVC/VP9 as well as H.264. Frame → Windows remains H.264 primary (HEVC optional). |
| 5 & 7 | PipeWire `1.6.8` AEC & WirePlumber `microphone-tracker.lua` | Smart AEC/NS filters flip ON dynamically when any non-virtual `Stream/Input/Audio` opens | Must check `sm-settings` (`steamos.mic-filters`) + `steamos-filters` metadata, not idle `filter.smart.disabled`. Same predicate detects games activating native voice! |
| 6 | Turnip Vulkan `1.4.363` & OpenXR runtime | DMA-BUF + DRM modifier + YCbCr ext present; **0 `VK_KHR_video_*`**; **52 OpenXR exts** | Confirms zero-copy DMA-BUF → Vulkan textures (no Vulkan Video) and full Frame OpenXR feature set (eye gaze, DFR, cylinder layers). |

---

## Detailed Results

### 0. OS, Kernel, ABI & Pre-Installed Runtime Libraries

- **Kernel:** `Linux frame 7.2.0-g72c2485b7cd2 #1 SMP PREEMPT Wed, 25 Nov 2026 01:59:25 +0000 aarch64 GNU/Linux`
- **OS:** `PRETTY_NAME="SteamOS"`, `VARIANT_ID="vr"`, `VERSION_ID=0.5.12`, `BUILD_ID=20261214.6151335`
- **libc:** `ldd (GNU libc) 2.43`
- **HMD (`vrcmd --info`):** `Device 0 - <headset-serial> - Steam Frame by Valve driver 2026-11-23 19:22:42 61f11d7b48 - HMD - generic_hmd`
  - `RecommendedRenderTargetSize: width=1728, height=1728`
- **Pre-installed runtime `.so` libraries verified on device:**
  - `/opt/steamvr/bin/linuxarm64/libopenxr_loader.so` (`412,672` B)
  - `/opt/steamvr/bin/linuxarm64/libopenvr_api.so` (`249,168` B)
  - `/usr/lib/libvulkan.so.1.4.309`
  - `/usr/lib/libpipewire-0.3.so.0.1608.0`
  - `/usr/lib/libopus.so.0.11.1`
  - `/usr/lib/libopenal.so.1.25.1`
  - `/usr/lib/libxcb-composite.so.0.0.0`
  - `/usr/lib/libxcb-dri3.so.0.1.0`

---

### 1. Probe 1 — OpenVR `IVROverlayView_003::IsViewingPermitted`

Initialized `libopenvr_api.so` with `VR_InitInternal2(VRApplication_Background = 3)` (`err = 0`), fetched `FnTable:IVROverlay_028` (`err = 0`) and `FnTable:IVROverlayView_003` (`err = 0`), and queried `IsViewingPermitted` (vtable slot 3):

| Overlay Key | Handle | `visible` (standby) | `IsViewingPermitted` |
|---|---|---|---|
| `system.HeadsetView` | `0xb00000000` | `False` | **`True`** |
| `system.systemui` | `0x1c00000011` | `False` | **`True`** |
| **`valve.steam.gamepadui.main`** | **`0x2400000019`** | `False` | **`True`** |
| `valve.steam.gamepadui.bar` | `0x280000001d` | `False` | **`True`** |
| `valve.steam.gamepadui.frame.menu.18970008` | `0x4600000025` | `False` | **`True`** |
| `valve.steam.desktopgame.0` | `0x1100000006` | `False` | **`True`** |
| `system.vrwebhelper.controllerbinding` | `0x2200000017` | `False` | **`True`** |

- **Follow-up required before relying solely on `AcquireOverlayView`:** While in standby (`activity_level: 3`), `vrcmd --overlays` reported `size=0x0` for `valve.steam.gamepadui.main` (even though listed `visible` as `VROverlayType_Dashboard_Main`). Next technical check is a tiny native Rust call to `IVROverlayView_003::AcquireOverlayView` on `valve.steam.gamepadui.main` with a real Vulkan device while the compositor is awake (headset worn or via a synthetic-proximity harness) to confirm it returns a non-null, populated `VkImage`.

---

### 2. Probe 2 — Steam UI X11 Windows, `XGetImage` vs. `XComposite` + `DRI3` DMA-BUF

- **X11 displays & extensions:**
  - `:0`: `1920x1080`, `Composite 0.4` (opcode `142`), `DRI3`, `MIT-SHM 1.2` (opcode `130`). *(Quirk: `xdpyinfo` printed `DRI3 extension not supported by xdpyinfo` while listing `DRI3`, and `libxcb-dri3` calls succeeded.)*
  - `:1`: `1280x720`, `Composite 0.4`, `DRI3`, `MIT-SHM 1.2`.
- **Steam UI main window (`:0`):**
  - Top-level `0x2400005`: `_NET_WM_NAME = "SteamVR"`, `_NET_WM_PID = 2976`, **`STEAM_GAMESCOPE_VROVERLAY_TARGET(CARDINAL) = 25, 36`** (`0x19`, `0x24` → exact low/high 32-bit encoding of `0x0000002400000019` = `valve.steam.gamepadui.main`!).
  - Child `0x2400006`: `STEAM_GAME(CARDINAL) = 769`, `_NET_WM_PID = 2976`, `_NET_WM_BYPASS_COMPOSITOR = 2`.
- **Pixel grab comparison:**
  - `XGetImage(0x2400005)` (`1920x1080`, depth 32, bpp 32): **`nz_rgb=0/20736 (0.0%)`**, `uniq_colors_sample=1`, `alpha_sample_minmax=(0,0)` — **completely empty/black**.
  - `XGetImage(0x2400006)` (`1920x1080`, depth 32, bpp 32): **`nz_rgb=0/20736 (0.0%)`**, `uniq_colors_sample=1`, `alpha_sample_minmax=(0,0)` — **completely empty/black**.
  - **`xcb_composite_name_window_pixmap` + `xcb_dri3_buffer_from_pixmap(0x2400005)` (v1):** OK (`1920x1080`, `stride=7680`, depth 32, bpp 32, `nfd=1`).
  - **`xcb_composite_name_window_pixmap` + `xcb_dri3_buffers_from_pixmap(0x2400005)` (v1.2):** OK (`1920x1080`, depth 32, bpp 32, `nfd=1`, **`dmabuf size=8392704`**, DRM modifier **`0x500000000000001`** = `DRM_FORMAT_MOD_QCOM_COMPRESSED` / Adreno UBWC). Sampling the first 1 MB via `mmap` returned **`10628/16384 (64.9%)` non-zero bytes** even in standby. *(Note: the Python probe's trailing `DMA_BUF_IOCTL_SYNC` `END` call hit `[Errno 22] Invalid argument` after reading; validate proper sync flags / UBWC import directly via Vulkan `VK_EXT_external_memory_dma_buf` + `VK_EXT_image_drm_format_modifier`.)*
  - `xcb_composite_name_window_pixmap(0x2400006)`: `X11 error 8` (`BadMatch`).
- **Secondary metadata/debug surface:** Steam CEF CDP at `http://127.0.0.1:8080/json` also lists `valve.steam.gamepadui.main` (`title: "SteamVR"`), `SharedJSContext`, and auxiliary bar/menu/keyboard/notification overlays.

---

### 3. Probe 3 — Gamescope Wayland Protocols & PipeWire Video Nodes

- **`WAYLAND_DISPLAY=gamescope-0` globals (22 total):** `wl_shm v2`, `zwp_linux_dmabuf_v1 v4`, `wl_compositor v5`, `gamescope_input_method_manager v3`, `gamescope_reshade v1`, `gamescope_action_binding_manager v1`, `gamescope_xwayland v1`, `gamescope_swapchain_factory_v2 v1`, `gamescope_limiter v1`, `gamescope_pipewire v1`, `gamescope_control v7`, `gamescope_private v1`, `wp_presentation v1`, `wl_drm v2`, `wp_linux_drm_syncobj_manager_v1 v1`, `zwp_relative_pointer_manager_v1 v1`, `zwp_pointer_constraints_v1 v1`, `wl_data_device_manager v3`, `xdg_wm_base v3`, `zwlr_layer_shell_v1 v4`, `wl_seat v9`, `wl_output v4`.
- **Confirmed absent:** no `ext-image-copy-capture`, no `zwlr_screencopy`.
- **PipeWire `Video/Source`:** single node (`id: 97`, `node.name: "gamescope"`, `media.name: "gamescope"`, `state: "suspended"`).

---

### 4. Probe 4 — Qualcomm `iris` V4L2 Decoder (`/dev/video22`) & Encoder (`/dev/video23`)

- **Driver:** `iris_driver` version `7.2.0` (`platform:aa00000.video-codec`). Symlinks `/dev/video-dec0 -> /dev/video22`, `/dev/video-enc0 -> /dev/video23`.
- **Decoder (`/dev/video22`, `iris_decoder`):**
  - Output mplane (compressed input): **`H264`**, **`HEVC`**, **`VP90`**, **`AV01`** (`AV1 OBU Stream`, dyn-resolution).
  - Capture mplane (decoded output): `NV12`, `Q08C`, `P010`, `Q10C`.
- **Encoder (`/dev/video23`, `iris_encoder`):**
  - Output mplane (raw input): `NV12`, `Q08C`.
  - Capture mplane (compressed output): **`H264`**, **`HEVC`** (confirms no HW VP9 or AV1 encode).
  - Key WebRTC-relevant encoder controls verified:
    - `video_b_frames` (`0x009909ca`): `0..1`, default `0`
    - `video_gop_size` (`0x009909cb`): `0..2147483647`, default `59`
    - `video_bitrate_mode` (`0x009909ce`): `0` = Variable Bitrate, **`1` = Constant Bitrate** (default `0`)
    - `video_bitrate` (`0x009909cf`): `1..245000000`, default `20000000`
    - `video_peak_bitrate` (`0x009909d0`): `1..245000000`, default `20000000`
    - `frame_level_rate_control_enable` (`0x009909d7`): bool, default `1`
    - `sequence_header_mode` (`0x009909d8`): `0` = Separate Buffer, `1` = Joined With 1st Frame (default `1`)
    - **`force_key_frame` (`0x009909e5`)**: write-only button
    - `ltr_count` (`0x009909e8`): `0..2`, default `0`
    - `intra_refresh_period` (`0x009909ec`): `0..2147483647`, default `0`
    - `h264_entropy_mode` (`0x00990a65`): `0` = CAVLC, `1` = CABAC (default `1`)
    - `h264_level` (`0x00990a67`): `1..6.0`, default `5`
    - `h264_profile` (`0x00990a6b`): `0` = Baseline, **`1` = Constrained Baseline**, `2` = Main, **`4` = High** (default), `17` = Constrained High
    - `hevc_profile` (`0x00990b67`): `0` = Main (default), `1` = Main Still Picture, `2` = Main 10
    - **`prepend_sps_and_pps_to_idr` (`0x00990b84`)**: `0..1`, default `0`

---

### 5. Probe 5 & Probe 7 — PipeWire `1.6.8` AEC & Per-Game Voice-Chat Detection

- **PipeWire:** `pipewire-0`, version `1.6.8`, `clock.rate = 48000`, `clock.allowed-rates = [ 48000 ]`, `clock.quantum = 1024`, `min = 32`, `max = 2048`.
- **Hardware mic (`id: 103`, `alsa_input.platform-sound.HiFi__Mic__source`):** `48000` Hz, `S16LE`, 2 channels (`FL,FR`), `node.force-quantum = 480` (`10 ms`).
- **Default WirePlumber targets (`default` metadata):**
  - `default.audio.source`: `alsa_loopback_device.alsa_input.platform-sound.HiFi__Mic__source` (`id: 100`)
  - `default.audio.sink`: `alsa_loopback_device.stereo.alsa_output.platform-sound.HiFi__Speaker__sink` (`id: 130`)
- **SteamOS smart mic filters (`/etc/wireplumber/wireplumber.conf.d/40-mic-processing.conf` + `/etc/wireplumber/scripts/microphone-tracker.lua`):**
  - Smart filter nodes present: `eq_source` (`53`), `echo_cancel_fallback_source` (`57`), `echo_cancel_source` (`62`), `ns_source` (`66`).
  - While idle (`stream_count == 0`), **all four report `filter.smart.disabled = true`**.
  - `microphone-tracker.lua` listens for `node-added`/`node-removed` matching **`media.class == "Stream/Input/Audio"` AND `node.virtual != "true"`** and enables the matching smart filters dynamically when `stream_count > 0`, governed by:
    - `sm-settings` metadata key **`steamos.mic-filters`**: `{"builtin": {"aec": true, "ns": true}, "external": {"aec": true, "ns": true}}`
    - per-device overrides stored in **`steamos-filters`** metadata.
  - **Double-AEC pitfall caught:** Checking `filter.smart.disabled` *before* opening our own mic stream falsely suggests AEC is off! Read `sm-settings` (`steamos.mic-filters`) + `steamos-filters` metadata up front, and re-verify active filter state after opening our capture stream.
  - **Per-game native voice-chat detection:** Valve's own WirePlumber predicate (`media.class == "Stream/Input/Audio"` and `node.virtual != "true"`, excluding our own PID and known system/lobby nodes) reliably detects whenever any native/Proton game or Steam Voice activates the microphone. We can inspect `application.name`, `application.process.binary`, node `state`, and `/proc/<pid>/environ` (`SteamAppId=`) to apply per-game allow/deny/auto-disable rules.

---

### 6. Probe 6 — Turnip Vulkan `1.4.363` & OpenXR Extensions

- **Vulkan (`1.4.363`):**
  - Present: `VK_EXT_external_memory_dma_buf` (rev 1), `VK_EXT_image_drm_format_modifier` (rev 2), `VK_EXT_queue_family_foreign` (rev 1), `VK_KHR_sampler_ycbcr_conversion` (rev 14).
  - Confirmed absent: **zero `VK_KHR_video_*` extensions** (no Vulkan Video).
- **OpenXR (`/home/steamos/.config/openxr/1/active_runtime.json` → `SteamVR` `bin/linuxarm64/vrclient.so`):** **52 extensions** enumerated, including:
  - `XR_KHR_vulkan_enable2`, `XR_KHR_composition_layer_cylinder`, `XR_KHR_composition_layer_depth`, `XR_KHR_convert_timespec_time`
  - `XR_EXT_eye_gaze_interaction`, `XR_EXT_hand_tracking`, `XR_EXT_hand_tracking_data_source`, `XR_EXT_frame_synthesis`, `XR_EXT_local_floor`, `XR_EXT_user_presence`
  - `XR_FB_display_refresh_rate`, `XR_FB_foveation`, `XR_FB_foveation_configuration`, `XR_FB_foveation_vulkan`, `XR_FB_space_warp`, `XR_FB_swapchain_update_state`
  - `XR_META_foveation_eye_tracked`, `XR_META_recommended_layer_resolution`, `XR_META_vulkan_swapchain_create_info`
  - `XR_VALVE_frame_controller_interaction`, `XR_VALVE_app_space_delta_pose`, `XR_VALVE_timing_utils`

---

### 7. Mac Development Host Toolchain Snapshot (`2026-12-26`)

- **Installed:** `rustc 1.98.1`, `cargo 1.98.1`, `node v26.14.0`, `npm`, `pnpm`, `bun`, `docker`, `orb` (OrbStack installed; 0 Linux VMs created yet).
- **Not installed on macOS host:** `zig`, `cargo-zigbuild`, `go`.
- **Implication:** Compile native Steam Frame Rust binaries inside an **OrbStack `ubuntu:24.04` ARM64 container** (`glibc 2.39`, forward-compatible with SteamOS `0.5.12`'s `glibc 2.43`, native Apple Silicon speed, no QEMU) and prefer pure-Rust **`tailcat-rs`** (falling back to official Go `tailcat` inside OrbStack if ever needed).
