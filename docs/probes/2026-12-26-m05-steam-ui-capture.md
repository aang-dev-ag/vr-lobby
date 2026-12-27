# Milestone M0.5 — Live Steam Frame Steam UI Capture & `iris` H.264 Smoke Test

**Date:** `2026-12-26` · **Device:** Valve Steam Frame (`SteamOS 0.5.12`, Linux `7.2.0-g72c2485b7cd2`, `glibc 2.43`, Turnip Adreno 750 Vulkan `1.4.363`, `iris_driver 7.2.0`) · **Binary:** `vr-lobby/frame/crates/capture` (`steam_ui_smoke`, `1.7 MB` `aarch64`, max `GLIBC_2.34`)

## Verdict

- **Winner for M3 Steam UI Sharing: Path B — `XComposite` + `DRI3 v1.2` UBWC DMA-BUF → Turnip Vulkan NV12 → direct Qualcomm `iris` `/dev/video-enc0` H.264.**
  - Passed end-to-end on the first run: **60/60 frames @ `30.51 fps`**, **`0.388 ms` avg / `0.296 ms` p95** GPU NV12 compute, all WebRTC H.264 controls accepted (`CBR`, `prepend_sps_and_pps_to_idr=1`, `force_key_frame=1`, `Constrained Baseline`, `bt709`), **both IDRs contain inline SPS+PPS (`[7, 8, 5]`)**, and decoded frames (`f30`/`f40`) show **razor-sharp, color-accurate 1920×1080 Steam UI** with zero passthrough leakage.
- **Path A — OpenVR `IVROverlayView_003::AcquireOverlayView("valve.steam.gamepadui.main")`: FAIL (`VROverlayError_RequestFailed` = 23).**
  - Even while awake (`activity_level: 1`) with `visible=true` and `IsViewingPermitted=true`, `vrcmd --overlays` reports `size=0x0` for `valve.steam.gamepadui.main` and `AcquireOverlayView` immediately returns error `23` (`VROverlayError_RequestFailed`).
- **One real bug caught by visual inspection (to fix in M3):**
  - Frames **`f0` and `f1`** contained scattered **64-byte-aligned horizontal zero dashes** (`64 px` wide × `1–2 px` tall, green in dark areas / black on white search bar), while **`f2`..`f59` (including forced IDR `f30` and `f40`) were completely clean**. Must eliminate before M3 production streaming (see §4).

---

## 1. Test Conditions & Build Verification

- **Developer Mode & keep-awake:** Verified `developer_mode_enabled: true`, `sshd`, `xrdp`, and `steamvr.service` active. Started temporary 30-min `vr-lobby-keep-awake.service` (`systemd-inhibit --what=sleep:idle:handle-suspend-key:handle-power-key`) during battery-powered testing (`99%` discharging, `system_idle_suspend_battery_sec=300`).
- **On-head simulation (using a synthetic-proximity/compositor-awake test harness):**
  - `session begin --timeout 300`, `compositor awake`, `worn on`, `pose set --position 0 1.6 0 --rotation 0 0 0`.
  - Confirmed `activity_level: 1`, `pauseCompositorOnStandby: false`, `worn_override: true`, `pose_override: true`.
- **Build container:** OrbStack **`ubuntu:24.04` ARM64** (`vr-lobby-frame-dev`, native Apple Silicon speed, `frame/Dockerfile.dev`).
  - `cargo test --lib`: `2 passed; 0 failed` (`h264_level_selection`, `annex_b_nal_parsing`).
  - `cargo build --release --bin steam_ui_smoke`: `6.49 s`, **`1.7 MB`**, `Machine: AArch64`, max required libc symbol **`GLIBC_2.34`** (well below Frame's `glibc 2.43`).
- **Deploy:** copied with `rsync -avz` to `/home/steamos/Applications/vr-lobby/bin/steam_ui_smoke`.
- **Clean teardown confirmed:** test harness `release` + `compositor auto` (`pauseCompositorOnStandby: true`, `worn_override: null`, `pose_override: false`, `session.active: false`), `vr-lobby-keep-awake` stopped (`inactive`), `/tmp/vr-lobby-m05` removed.

---

## 2. Results by Capture Path

### Path A — `IVROverlayView_003::AcquireOverlayView`

- `vrcmd --overlays` (awake, `activity_level: 1`):
  - `'valve.steam.gamepadui.main' -- 'SteamVR', size=0x0 visible VROverlayType_Dashboard_Main ... overlayhandle=0x0000002400000019`
- `steam_ui_smoke`:
  - `visible=true`, `permitted=true`
  - `AcquireOverlayView attempt 1: ERROR AcquireOverlayView returned overlay error 23` (`VROverlayError_RequestFailed`).
- **Takeaway:** `IsViewingPermitted=true` alone does not guarantee `AcquireOverlayView` works on gamescope/CEF-backed Steam dashboard overlays (unlike `system.HeadsetView`). Do not block M3 on `AcquireOverlayView`.

### Path B — `XComposite` + `DRI3 v1.2` UBWC DMA-BUF → Turnip Vulkan → `iris` H.264

- **Window matching:** Automatically matched `:0` window **`0x2400005`** via `STEAM_GAMESCOPE_VROVERLAY_TARGET=(25, 36)`.
- **DMA-BUF & Turnip modifier properties:**
  - `1920x1080`, depth `32`, bpp `32`, `nfd=1`, `strides=[7680]`, `offsets=[0]`
  - DRM modifier: **`0x500000000000001`** (`DRM_FORMAT_MOD_QCOM_COMPRESSED` / Adreno UBWC)
  - Turnip `VkDrmFormatModifierPropertiesEXT`: `plane_count: 1`, `tiling_features: SAMPLED_IMAGE | STORAGE_IMAGE | COLOR_ATTACHMENT | COLOR_ATTACHMENT_BLEND | BLIT_SRC | BLIT_DST | SAMPLED_IMAGE_FILTER_LINEAR | SAMPLED_IMAGE_FILTER_CUBIC_EXT | TRANSFER_SRC | TRANSFER_DST | SAMPLED_IMAGE_FILTER_MINMAX`.
- **Direct Qualcomm `iris` `/dev/video-enc0` H.264 controls:**
  - NV12 layout: `1920x1088`, `stride=1920`, `uv_offset=2088960`, `size=3133440`
  - `video_b_frames=0`: **OK**
  - `video_gop_size=60`: **OK**
  - `sequence_header_mode=1`: **OK**
  - **`prepend_sps_and_pps_to_idr=1`**: **OK**
  - `h264_profile=1` (`Constrained Baseline`): **OK**
  - `h264_level=12` (`4.1`): **OK**
  - `frame_level_rate_control_enable=1`: **OK**
  - **`video_bitrate_mode(CBR)=1`**: **OK** (`video_bitrate=6000000`, `video_peak_bitrate=9000000`)
  - **`force_key_frame=1`** (at frame 30): **OK**
  - *(Benign)* `VIDIOC_S_PARM` returned `EINVAL` on capture queue `9` (output queue `10` succeeded).
- **Encoding & performance summary:**
  - `captured_frames: 60`, `encoded_packets: 60`, `wall_s: 1.967`, **`achieved_fps: 30.51`**
  - `gpu_ms_avg: 0.388`, **`gpu_ms_p95: 0.296`** *(first-dispatch outlier raised avg slightly above p95)*
  - `bytes_total: 843,770` (`824 KB` / `~3.4 Mbps` static Steam UI)
  - `keyframes: 2`, `idrs_seen: 2`, **`idrs_with_sps_pps: 2`**:
    - Pkt #1 (`pts_us=0`): `39,580 B`, `nals=[7, 8, 5]` (`sps=true`, `pps=true`)
    - Pkt #31 (`pts_us=1000000`, forced): `114,436 B`, `nals=[7, 8, 5]` (`sps=true`, `pps=true`)
  - `frame0_luma` (GPU-side `cmd_copy_buffer` readback of `targets[0]`): `samples=129600`, `nonzero_pct=100.00%`, `min=16`, `max=235`, `mean=40.05`.
- **`ffprobe` verification:**
  - `codec_name: "h264"`, `profile: "Constrained Baseline"`, `level: 41`, `pix_fmt: "yuv420p"`, `1920x1080`, `color_range: "tv"`, `color_space: "bt709"`, `nb_read_frames: "60"`.

---

## 3. Visual Inspection Findings (Local Gitignored `artifacts/m05/`)

Decoded frames were copied to gitignored `artifacts/m05/` (never committed, since live screen captures may contain private content) and visually inspected:

- **`f30` & `f40`:** Spotless, full `1920×1080` Steam Frame Steam UI — crisp small UI text, accurate dark-blue/white/cyan colors (no R/B swap, no UBWC tiling corruption, no clipping, zero passthrough camera leakage).
- **`f0` & `f1` (artifact caught!):**
  - Scattered **exact 64-byte-aligned horizontal segments** (`64 px` wide × `1–2 px` tall):
    - `f0`: `white_bar_R=0.0` (`x=896..959, y=8` and `x=640..703, y=26`, `rgb=(0,0,0)`), dark-area green dashes (`x=704..767, y=274..275`, `rgb=(0,107,0)`, `x=1728..1791, y=420`, `rgb=(0,104,0)`). `tot_green_artifact_samples=512`, `wb_dark_px=128`.
    - `f1`: `tot_green_artifact_samples=3798`, `wb_dark_px=0` (green dashes across both dark chat area and white search bar).
    - `f2..f13`: `1–2` tiny residual samples (P-frame bleed settling).
    - `f14..f59`: **`0`** artifacts (completely clean).

---

## 4. Root-Cause Hypothesis & M3 Fix Checklist

- **Evidence:** GPU-side `cmd_copy_buffer` readback on `targets[0]` (`f0`) reported **`min=16`** (zero `0` bytes across 129,600 samples covering `y=8, x=896..959`), proving the compute shader wrote valid pixels into `targets[0]` — yet `iris_encoder` read **exact 64-byte-aligned `0x00` cache lines** on the very first use of `targets[0]` (`f0`) and `targets[1]` (`f1`), then zero artifacts on `f2..f59`.
- **Leading hypothesis:** First-use DMA-BUF / L2 cache-coherency race between Turnip (`DEVICE_LOCAL` `STORAGE_BUFFER` write + `BOTTOM_OF_PIPE` release barrier) and `iris_encoder`'s initial DMA-BUF attachment/IOMMU mapping on freshly allocated zeroed kernel pages.
- **M3 action items (re-test `f0` and `f1` specifically):**
  1. Test removing `sample_nv12_target_stats` (which inserted an extra `TRANSFER_READ` foreign-queue acquire/release between `SHADER_WRITE` and `VIDIOC_QBUF`) and using an explicit `COMPUTE_SHADER` → `ALL_COMMANDS` release barrier (plus checking `DMA_BUF_IOCTL_SYNC` or `HOST_COHERENT` memory flags if needed).
  2. Test priming/encoding 1–2 silent warmup passes or calling `gl`/`vk` memory barrier flush before emitting the first WebRTC IDR frame.
  3. Verify `0` green/black 64-byte segments across `f0..f10` in the decoded PNGs.

---

## 5. Resolution Note (2026-12-27 — M3 Fix Verified)

- **Actual root cause (verified from Steam Frame device tree):**
  - `/sys/devices/platform/soc@0/3d00000.gpu` (Adreno 750 / Turnip): **`dma-coherent=NO`** (writes directly to DRAM).
  - `/sys/devices/platform/soc@0/aa00000.video-codec` (Qualcomm `iris`): **`dma-coherent=YES`** (snoops CPU cache).
  - Because `iris` snoops CPU caches, freshly zeroed `0x00` CPU cache lines overrode Turnip's DRAM writes. On write-combining `memoryTypes[0]` (`DEVICE_LOCAL | HOST_VISIBLE | HOST_COHERENT`), `DMA_BUF_IOCTL_SYNC` did not invalidate CPU cache lines (`f00=1,568,256`, `f01=2,050,304`, `f02=32,640`, `f03=128` green zero-NV12 pixels; `IDR #1 = 48,971 B` vs `IDR #31 = 8,214 B`).
- **Fix applied (`frame/crates/capture/src/gpu.rs`):**
  - Prefer `memoryTypes[1]` (`DEVICE_LOCAL | HOST_VISIBLE | HOST_COHERENT | HOST_CACHED`) for exported NV12 DMA-BUF targets, keep target mapped, emit `MemoryBarrier(SHADER_WRITE → MEMORY_READ)` + queue-family release, and call `vkInvalidateMappedMemoryRanges` + `DMA_BUF_IOCTL_SYNC` (`START|READ` + `END|READ`) after `submit_and_time()`.
  - Also removed `--sample-luma` from the default `steam_ui_smoke` path (kept as opt-in diagnostic flag).
- **Verified live (2026-12-27, `steam_ui_smoke --mode dri3 --frames 60`, `0x2400005`):**
  - `NV12 DMA-BUF target memory type=1 flags=DEVICE_LOCAL | HOST_VISIBLE | HOST_COHERENT | HOST_CACHED`
  - `IDR #1`: `8,213 B`, `nals=[7, 8, 5]`; forced `IDR #31`: `8,212 B`, `nals=[7, 8, 5]`
  - `gpu_ms_avg`: `0.144–0.258 ms`, `achieved_fps`: `30.51`
  - `frame0_luma` (`--sample-luma`): `{"samples":129600,"nonzero_pct":0.00,"min":16,"max":16,"mean":16.00}` (valid BT.709 limited-range black)
  - `ffmpeg` raw RGB24 decode check: **`green_nv12_zero=0` AND `dark_in_bright_vs_f10=0` on every frame `f00..f10` and `f30`**.
  - **Caveat:** `valve.steam.gamepadui.main` (`0x2400005`) remained `visible=false` (solid `Y=16` black) during the unattended run; re-verify with lit dashboard UI content during a human-worn Frame↔Windows Chrome session.
