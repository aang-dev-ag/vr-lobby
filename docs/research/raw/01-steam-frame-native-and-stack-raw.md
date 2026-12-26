# Steam Frame Native VR Development & Cross-Platform Architecture — Raw Research Reference

**Date Compiled:** 2026-12-26  
**Target Scope:**
1. True native VR application running on **Valve Steam Frame** (SteamOS aarch64 `holo`, Snapdragon 8 Gen 3, Adreno 750, Mesa Turnip Vulkan, SteamVR / OpenXR).
2. Companion client running in a **Windows desktop web browser** using **WebGL2 + WebXR** for a **Valve Index** headset, deployed as **static JS + assets** (e.g. GitHub Pages, no always-on dynamic server).

---

## 1. Steam Frame Hardware, OS, and Runtime Anatomy (Device-Verified + Specs)

### 1.1 Hardware Specifications & Physical Interfaces
- **SoC:** Qualcomm Snapdragon 8 Gen 3 (4 nm, 8-core ARM64 / `aarch64`).
- **GPU & Driver Stack:** Adreno 750 driven by **Mesa Turnip** (Vulkan 1.4, GLES 3.2 in Lepton / Zink for GL).
- **Memory:** 16 GB unified LPDDR5X RAM.
- **Displays & Optics:** 2160 × 2160 LCD per eye, custom pancake lenses (~110° FOV). Refresh rates: **72 Hz – 120 Hz** native, **144 Hz** experimental mode (observed in hardware notes: SteamVR selects `4320×2160 @ 144 Hz` mode when worn/woken).
- **Cameras & Passthrough:**
  - Built-in tracking/passthrough cameras are **monochrome (grayscale)** out of the box.
  - User-accessible **front expansion port** in the nose piece exposing dual MIPI camera interfaces + PCIe data lanes for modular add-ons (e.g., third-party color passthrough modules).
- **Controllers (`frame_controller`):** 6-DoF tracked controllers with ABXY, D-pad, triggers, bumpers, dual-stage grip buttons, haptic feedback, and **magnetic TMR thumbsticks with capacitive touch and finger tracking**.
- **Wireless & Wired Networking:**
  - Wi-Fi 7 + dedicated 6 GHz USB wireless dongle for PCVR host (`Realtek 8832CU Wireless LAN WiFi 6 USB NIC For Valve` on Windows host; measured ~270–300 Mbit/s path ceiling, `vrlink` pins `232 Mbit/s`).
  - **USB-C host networking:** When cabled to a host, the host enumerates a `"Steam Frame"` network interface (a `/29` link) and the Frame's `usb0` gets the peer address, ping ~0.9 ms, SSH works with a standard host key. Steam Remote Play discovery also broadcasts over `usb0`.
  - Wi-Fi power saving is enabled by default (`iw … get power_save`).

### 1.2 SteamOS Image, Versioning, Filesystem & Userland (Locally Verified)
- **OS Identification:** SteamOS aarch64, `VARIANT_ID=vr` (`holo`).
  - Observed builds across Sep–Oct 2026:
    - SteamOS `0.3.0`, `BUILD_ID=20260922.6101926`, Linux kernel `6.18`, SteamVR `2.17.10` (verified 2026-09-25/26).
    - SteamOS `0.4.1`, `BUILD_ID=20260925.6191901`, SteamVR `2.18.1`, Proton `11.0-2c ARM64` (verified 2026-09-28/29; auto-updated overnight from 0.3.0 while preserving `~`).
    - SteamOS `0.5.6 beta`, `BUILD_ID=20261015.6141207` and `BUILD_ID=20261022.6153909`, SteamVR `2.18.2` (verified 2026-10-24/25).
    - SteamOS `0.5.7 beta` (Nov 2026) → `0.5.8` / `0.5.9` betas → SteamOS `0.5` stable (late 2026) + SteamVR `2.19` (`2.19.7` observed on Windows host).
  - **Important versioning distinction:** SteamOS `3.9.5` is the **PC host / Steam Machine** OS, *not* the Frame headset OS (`0.5.x`).
- **Base Libraries & Preinstalled Tooling (Verified 2026-09-26/27):**
  - **glibc:** `2.39`
  - **Preinstalled libraries/runtimes:** `libfuse.so.2`, GTK 3, NSS, `libsecret`, `libei 1.4.1`, `libXtst`, `C.utf8` locale.
  - **Preinstalled CLI tools:** `python3` (`3.12.3`), `ffmpeg`, `openssl`, `curl`, `rsync`, `zip`/`unzip`, `git`, `flatpak` (Flathub configured as a system remote; `--user` installs work without sudo), `podman`, `qdbus6`, `wpctl`, `xrdp`, `xprop`, `xwininfo`, `xterm`, `konsole`, `dolphin`, `gamescopectl`, `pacman` (`pacman -Si` / `pacman -Sp` work read-only as `steamos` without root).
  - **Missing from image:** `adb`, `node`, `wl-copy`, `xclip`, `xsel`, `kdeconnect-cli`, `tailscale` (user-installable in `~/.local/share/tailscale`), `krfb`, `wayvnc`, GStreamer `pipewiresrc`.
- **Filesystem & Permissions:**
  - `/` is **10 GB read-only** (btrfs inside Valve recovery images, A/B auto-updating slots).
  - `/home` is **929 GB read-write** (survives SteamOS A/B updates; wiped only by recovery `Erase User Data`).
  - User: `steamos` (`uid=1000`), member of `wheel` and `input` (`/dev/uinput` is `root:input 660`, so virtual input injection works without root). **No passwordless `sudo`** (`sudo -S` requires Developer Mode password; interactive `systemctl reboot` and `systemd-inhibit` from plain SSH require auth unless invoked via `systemd-run --user`).
  - **SSH server:** OpenSSH `9.7p1` offering `publickey,password` (keyboard-interactive off, PAM on, also queries `userdbctl ssh-authorized-keys`). Rejects SHA-1 `ssh-rsa` signatures by default (use `ed25519`).
- **Script Name Migration:**
  - `steamos-session-select` → `holo-session-select`
  - `steamos-nested-desktop` → `holo-nested-desktop`
  - `steamos-prepare-upload` / `steamos-delete` → `holo-prepare-upload` / `holo-delete`
  - mDNS service name `_steamos-devkit._tcp` remains unchanged, **but SteamOS 0.5.6 stopped publishing the headset's `<hostname>.local` mDNS name**.
- **Recovery Images & Boot Menu:**
  - Hosted at `https://steamdeck-images.steamos.cloud/recovery/` (e.g., `steamframe-oobe-repair-<build>.img.bz2` and `steamframe-oobe-repair-qdl-<build>.tar.gz`, ~3.8 GiB each).
  - Recovery menu: Hold Power ~10 s until LED off, power on holding **AUX button (above Power)**; Vol Up/Down move, AUX selects (`Current`, `Previous`, `Boot from USB`, `Repair Steam Installation`, `Erase User Data`, `ADB mode`, `Battery Ship Mode`).

### 1.3 Display, Compositor, and Layer-Cake Architecture (Verified 2026-09-25)
```text
SteamVR (vrserver, vrcompositor, vrdashboard)         ← renders 3D VR scene + room + overlays/panels
 └─ gamescope --backend openvr                        ← one SteamVR overlay per STEAM_GAME app ID
     ├─ Xwayland :0  (Steam UI, tagged panels)        ← ignores XTest pointer motion; takes STEAM_GAME tags
     ├─ Xwayland :1  (Steam-launched apps, Chromium)  ← accepts XTest pointer motion
     ├─ Wayland socket gamescope-0
     ├─ libei socket /run/user/1000/gamescope-0-ei    ← "Gamescope Virtual Input" (abs/rel pointer, keys, scroll)
     └─ steamos-nested-desktop / holo-nested-desktop  ← "Linux Desktop" flat panel
         └─ dbus-run-session startplasma-wayland
             └─ kwin_wayland (hard-coded 1280×800), XDG_RUNTIME_DIR=/run/user/1000/nested_plasma,
                WAYLAND_DISPLAY=wayland-0, DISPLAY=:2, own D-Bus session (Klipper clipboard via qdbus6)
Lepton (Android 11 / API 30, rootless podman container) ← separate overlay panel(s)
```

Exact `gamescope` invocation observed on Frame:
```sh
--backend openvr --xwayland-count 2 --virtual-connector-strategy PerAppId \
--vr-overlay-key valve.steam.gamepadui.fallback \
--vr-app-overlay-key valve.steam.desktopgame \
--vr-overlay-physical-width 2.67 --vr-overlay-enable-control-bar \
--nested-width 1280 --nested-height 720
```

- **Panel Creation Mechanics:**
  - Setting X11 property `STEAM_GAME` (`xprop -id <win> -f STEAM_GAME 32c -set STEAM_GAME <id>`) on any mapped window on `DISPLAY=:0` spawns SteamVR overlay `valve.steam.desktopgame.<id>` (plus `.layer1`…`.layer7`), logged in `journalctl --user` / `~/.local/share/Steam/logs/vrwebhelper_systemui.txt` as `[Overlays] Created: valve.steam.desktopgame.<id>`.
  - Root properties on `:0`: `GAMESCOPE_FOCUSABLE_APPS`, `GAMESCOPE_FOCUSABLE_WINDOWS` (triples: window, app id, pid), `GAMESCOPE_FOCUSED_APP`.
  - Untagged windows on `:0` get app ID `0` (shared default panel, where Plasma lives).
  - Gamescope renders per-app panels at 1280×720 or 1920×1080 (Chromium `--app --window-size=1280,720` was sized to 1920×1080 by gamescope).
- **SteamVR Dashboard Docking Controls (inferred from `/opt/steamvr/resources/webinterface/dashboard/localization/dashboard_english.json` & `systemui.js`):**
  - Dock locations: `Dashboard`, `World`, `Theater`, `LeftController`, `RightController`.
  - Controls: **Float in World** (detaches from dashboard so panel remains visible after dashboard closes), **Move** / grab handle (with *Grab Handle Acceleration*), **Size**, **Toggle Curvature**, **Dock on Left/Right Controller**, **Dock on Dashboard / Return to Dashboard**, **View in Theater**, **Multitasking View** (`VRHTML.BSupportsMultitaskingView()`).
- **External Overlay API Limits (`FnTable:IVROverlay_028` via `/opt/steamvr/bin/linuxarm64/libopenvr_api.so`, verified 2026-09-28 & 2026-10-24):**
  - `FindOverlay("valve.steam.desktopgame.<id>")` → Success.
  - `GetOverlayWidthInMeters` / `SetOverlayWidthInMeters` → Success (`2.67 m`).
  - `GetOverlayTransformType` → Success, type `5` (`VROverlayTransform_DashboardTab`).
  - `GetOverlayTransformAbsolute` → Error `18` (`WrongTransformType`).
  - `SetOverlayTransformAbsolute` → Error `12` (`PermissionDenied`).
  - `ShowOverlay` on a gamescope-owned overlay → Error `12` (`PermissionDenied`).
  - `GetTransformForOverlayCoordinates` (center) → Succeeds in standing space only; seated/raw return `23` (`RequestFailed`).
  - `vrcmd --dock-overlay world <key>` logged `Failed to get SGTransform in setInitialTransformForLocation. Invalid transform ID`.
  - **Behavior of 2D panels during a 3D OpenXR Scene App (verified 2026-09-28):** Running shipped `helloxr -g Vulkan` (`system.generated.openxr.helloxr.helloxr`, 242–257 frame submissions) kept existing Chromium/stream panels alive in the overlay list and kept background video streams decoding, but OpenVR changed their state from `visible` to `not_visible` during the OpenXR scene session.
- **SteamVR Settings & Internal Paths:**
  - Settings file: `~/.config/openvr/config/steamvr.vrsettings` (NOT `~/.local/share/Steam/config/`). Never edit while `vrserver` is running (overwritten on exit).
  - SteamVR binaries: `/opt/steamvr/bin/linuxarm64/` (`vrcmd`, `vrclient.so`, `libopenvr_api.so`, `v4l2cam`).
  - OpenXR active runtime pointer: `~/.config/openxr/1/active_runtime.json` → `/opt/steamvr/bin/linuxarm64/vrclient.so` (`VALVE_runtime_is_steamvr`).

### 1.4 Steam Client DevTools (CEF CDP) & Process Management
- Steam on Frame runs with `-cef-enable-debugging`, exposing Chrome DevTools Protocol on loopback **`127.0.0.1:8080`** (unauthenticated; reachable from tailnet if userspace Tailscale is active!).
- Page title **`SharedJSContext`** exposes:
  - `appStore.allApps` (`local_per_client_data.installed`, `vr_supported`, `vr_only`, `steam_hw_compat_category_packed` where Steam Frame rating is `(packed >> 8) & 3`: `0`=unknown, `1`=unsupported, `2`=playable, `3`=verified; Steam Deck `& 3`, SteamOS `>> 4 & 3`, Steam Machine `>> 6 & 3`).
  - Public store endpoint (no auth): `store.steampowered.com/saleaction/ajaxgetdeckappcompatibilityreport?nAppID=<id>` → `frame_resolved_category`.
  - `SteamClient.Apps.AddShortcut(name, exe, "", "")`, `SetShortcutName`, `SetShortcutStartDir` — adds non-Steam library shortcuts **without restarting Steam** (`steam steam://addnonsteamgame/<path>` is a no-op).
  - Non-Steam shortcut game ID formula: `(appid << 32) | 0x02000000`, launchable via `steam steam://rungameid/<gameid>`.
  - `SteamClient.Apps.TerminateApp(gameId, false)` — graceful stop.
  - `SteamClient.OpenVR.VROverlay.HideDashboard()` — dismisses dashboard remotely.
  - `SteamClient.Apps.ContinueGameAction(actionId, appid, task)` — unblocks stalled standby Steam launches (`ShowInterstitials` / `CreatingProcess`).
  - `SteamClient.Apps.StreamGame(250820, clientId, -1)` & `StopRemoteClientStream(...)` — PCVR VR Link control (`frame-vrlink`).
  - `SteamClient.Settings.SetSetting("<base64>")` — protobuf `CMsgClientSettings` fields `24003` (`system_idle_suspend_battery_sec`, default `900`) and `24004` (`system_idle_suspend_ac_sec`, default `3600`; `0` = never). Note: Steam UI migrated off webpack (`webpackChunksteamui` is now `undefined`).
- **Steam Process Launching:** Steam launches every game/shortcut under `reaper SteamLaunch AppId=<id> -- <command>`.

### 1.5 Power, Thermals, Video Mirror/Hardware Codecs & Wi-Fi Benchmarks (Locally Verified)
- **Sysfs Sensors:**
  - Battery fuel gauge: `/sys/class/power_supply/max1720x_bat_7-36` (`µV`, `µA` positive=charging, `time_to_full_now`, `time_to_empty_now`, `temp` in tenths °C). At 99–100% on charger, fuel gauge may read `Discharging` at ~0.0 W (treat `< 0.5 W` on USB-C PD as not charging).
  - Charger: `tcpm-source-psy-*` (`type=USB`, `usb_type=C PD [PD_PPS]`, e.g., `12 V × 1.67 A`).
  - Power rails (hwmon): `vph` (system rail), `apc*` (CPU rails), `gfx` (GPU rail) — do not sum as independent consumers.
  - Fan: RPM + raw `pwm1` (observed ~8,350 RPM / raw `pwm1=41`).
  - Known broken/absent firmware sensors: right-display thermistor reads `−16 °C`, one charger-lite die sensor reads `−60 °C`.
- **Idle Baseline (off-head, charging, build `20260925.6191901`):**
  - ~**4.71 W** system draw, CPU thermal zones **40–45 °C**, fan ~**8,350 RPM**. (An uninvestigated 95 °C spike was also logged 2026-09-28.)
- **Standby & Sleep Behavior (Critical Dev Gotcha):**
  - `vrcmd --stats` reports `activity_level` (`1` = worn/active, `3` = standby).
  - Unworn headset throttles flat panels to 58 fps (~6 s) → 28 fps → ~15 fps in standby (`vrcmd --handlewakeup` gives 137–144 fps for ~2 s then 36 fps).
  - In standby with `power.pauseCompositorOnStandby = 1`, OpenXR scene sessions remain hidden (render 1 frame and pause).
  - When Steam's idle timer fires (`k_ESystemPowerState_Sleep`), **the Frame suspends completely off the network** (LAN IP, mDNS, and Tailscale all fail with `Host is down` / timeout; SSH cannot wake it).
- **Capture & Hardware Video Codecs:**
  - **Stereo headset screenshot:** OpenVR `IVRScreenshots::RequestScreenshot(VRScreenshotType_Stereo)` via `/opt/steamvr/bin/linuxarm64/libopenvr_api.so` writes 1920×1080 SBS PNG (960×1080/eye) + left-eye preview in ~0.3 s (blank in standby).
  - **Live mirror:** `steamvr-v4l2cam.service` (`/opt/steamvr/bin/linuxarm64/v4l2cam --output=99`) writes undistorted `system.HeadsetView` 1920×1080 RGB24 into v4l2loopback `/dev/video99` at ~70 fps (includes grayscale room passthrough behind panels on SteamOS 0.5.6 / SteamVR 2.18.2).
  - **Hardware Video Decoder (Qualcomm Iris `/dev/video-dec0`):** Usable natively from Linux ARM64 OpenXR/Vulkan apps via V4L2 → zero-copy `dmabuf` import (NV12 / P010) directly into Vulkan fragment shaders (proven by `simplysanatori/moonlight-xr-steam-frame` and `jfbobier/AirFrameXR`).
  - **Hardware Video Encoder Bug (Qualcomm Iris `/dev/video-enc0`):** Locally verified (2026-09-26) that `iris_encoder` (`/dev/video-enc0`) **crashes** `ffmpeg`'s `h264_v4l2m2m`. Software fallback `libx264 -preset ultrafast -tune zerolatency` uses ~0.7 core (of 8) at 720p30 and ~1.7 cores at 1080p60.
  - **Chromium Software Video Decode Cost:** Chromium XR decodes 1920×1290 @ ~9 Mbps H.264 in **software** at **4–6.4 ms/frame**.
- **Network Latency & Wi-Fi Jitter Measurements (Verified 2026-09-28):**
  - **USB-C vs Wi-Fi (Tailscale):**
    - Test pattern content latency p50/p95: **6.9–7.3 / 8.4–8.8 ms** (USB-C) vs **9.8–10.1 / 12.1–12.3 ms** (Wi-Fi Tailscale).
    - Click-to-drawn p50: **16.6–16.9 ms** (USB-C) vs **26.4–27.8 ms** (Wi-Fi Tailscale).
    - Scrolling (1920×1290, 9 Mbps) p95: **23.0–23.5 ms** (USB-C) vs **31.4–36.9 ms** (Wi-Fi Tailscale).
  - **Worn-Headset Wi-Fi Jitter:** While worn (`activity_level: 1`), home Wi-Fi experienced **56–364 ms queuing** and intermittent **240–580 ms stalls** (on both Tailscale and direct LAN), causing scrolling content p95 to jump to **141 ms** and fps to drop from 56 to 37.7 fps.
  - **Userspace Tailscale CPU Overhead:** `tailscaled --tun=userspace-networking` cost **~8% of a CPU core** at 9 Mbps vs **~0.5%** over direct LAN IP.

---

## 2. Valve Official Steam Frame OpenXR & Native Development Standards

Source: Valve Steamworks Partner Docs (`partner.steamgames.com/doc/steamframe`, `/engines`, `/engines/godot`, `/engines/unity`, `/engines/custom`) & SteamOS/SteamVR 2026 updates.

### 2.1 Standalone Execution Targets & Verification Criteria
- **Official Standalone Formats:**
  1. **Native Linux ARM64 binaries** (recommended for custom engines, performance-critical titles, and Godot; packaged against **Steam Linux Runtime 3.0 `sniper` ARM64** for Steam Store distribution).
  2. **Android APKs via Lepton** (recommended by Valve specifically for rapid ports of existing Quest Unity/Android titles).
  3. **Windows x86_64/ARM64 via Proton ARM64 + FEX** (compatibility path for legacy PC libraries).
- **Steam Frame Standalone Verified Guardrails:**
  - **Minimum VR Framerate:** Solid **72 fps** during normal play (30 fps for flat 2D titles).
  - **Resolution Baseline:** **1728 × 1728 per eye** target; titles scaling below **1440 × 1440 per eye** risk being marked *Unsupported* for Standalone.
  - **SDK Requirement:** **Steamworks SDK 1.63+** (1.64+ `libsteam_api.so` / `GodotSteam` 4.17+) bundles native `linuxarm64` and Android `arm64` libraries.

### 2.2 OpenXR Extension Matrix on Steam Frame

| Capability | OpenXR Extension(s) / Enum | Steam Frame Status (Late 2026) | Notes |
|---|---|---|---|
| **Core Graphics Binding** | `XR_KHR_vulkan_enable2` | **Primary / Native** | Directly targets Mesa Turnip Vulkan 1.4. Strongly preferred over `XR_KHR_opengl_enable` (which incurs Zink translation overhead). |
| **Async Reprojection / Synthesis** | `XR_KHR_composition_layer_depth`, `XR_EXT_frame_synthesis` | **Supported & Recommended** | Valve explicitly recommends submitting depth + motion vectors for smooth reprojection. |
| **Eye Gaze Tracking** | `XR_EXT_eye_gaze_interaction` | **Supported (Primary)** | Standard Khronos binocular gaze vector (origin + direction). Drives DFR and gaze UI/avatar look. |
| **Social Eye Expressions (Meta)** | `XR_FB_eye_tracking_social` | **NOT Native** | Meta proprietary extension; Steam Frame uses `XR_EXT_eye_gaze_interaction`. Note: OpenVR internal driver `IVRDriverInput_005` exposes `flEyeOpenness[2]` + `bEyeOpennessValid` (verified on hardware), but standard OpenXR apps only get gaze ray via `XR_EXT_eye_gaze_interaction`. |
| **Dynamic Foveated Rendering (DFR)** | `XR_FB_foveation`, `XR_FB_foveation_configuration`, `XR_FB_foveation_vulkan`, `XR_FB_swapchain_update_state`, `XR_META_foveation_eye_tracked`, `XR_META_vulkan_swapchain_create_info` | **Supported** | Valve adopted Meta/FB Vulkan foveation extensions + eye-tracked DFR on Snapdragon/Adreno 750. |
| **Passthrough / Mixed Reality** | `XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND` | **Supported (SteamOS 0.5.8/0.5.9 + SteamVR 2.19+)** | Per-pixel alpha blends grayscale room passthrough behind virtual geometry. (Valve also added passthrough chroma-key for PC VR streaming.) Raw camera reads via OpenVR `IVRTrackedCamera_006::GetCameraFrameSize` return error `100` (`OperationFailed`) and `ReleaseVideoStreamingService` returns `101` (`InvalidHandle`). |
| **Controller Profile** | Steam Frame Controller OpenXR Interaction Profile (fallback: `/interaction_profiles/oculus/touch_controller`) | **Supported** | Native profile maps ABXY, D-pad, triggers, bumpers, dual-stage grips, capacitive finger sensors; unmapped apps auto-fallback to Oculus Touch emulation. |
| **OpenXR Overlays** | `XR_EXTX_overlay` | **NOT Supported in SteamVR** | Stalled provisional extension. SteamVR still requires legacy OpenVR `IVROverlay` (`/opt/steamvr/bin/linuxarm64/libopenvr_api.so`, `IVROverlay_028`) or custom OpenXR API layers (`xrEndFrame` interception) to overlay over other VR apps. |
| **Android Time Extension (Lepton only)** | `XR_KHR_convert_timespec_time` | **MISSING in Lepton Android runtime** | Verified 2026-09-28: breaks WiVRn 26.9 and ALVR 20.14.1 APKs during `xrCreateInstance`. Native Linux ARM64 OpenXR is unaffected. |

---

## 3. Deep Dive: Browser WebXR on Steam Frame (Late-2026 Reality Check)

### 3.1 Exact Chromium Linux OpenXR Port Timeline (Bug `506004811`)
- **M154–M155 (Sep 2026 — verified against Chromium source & Flathub `org.chromium.Chromium` `154.0.8037.57` aarch64):**
  - `device/vr/buildflags/buildflags.gni` added `is_linux` to `enable_openxr`, and Flathub tarballs set `checkout_openxr = true`.
  - **Root cause of failure in M154–M155:** `content/services/isolated_xr_device/xr_runtime_provider.cc` guarded OpenXR device creation under `#if BUILDFLAG(ENABLE_OPENXR) && BUILDFLAG(IS_WIN)`. Nothing on Linux instantiated OpenXR, so the linker dead-stripped `XR_RUNTIME_JSON` / `xrGetInstanceProcAddr` completely, even though `chrome://flags#webxr-runtime` listed OpenXR.
- **The Two Upstream Gerrit CLs (Bug `506004811`, contributor `utzcoz` + Valve):**
  1. **CL `8441736`** (`https://chromium-review.googlesource.com/c/chromium/src/+/8441736`, merged ~2026-09-27): Runs Chromium's isolated XR device service in a Linux sandbox allowing SteamVR sockets, `/dev/shm`, and `flock`.
  2. **CL `8132979`** (`https://chromium-review.googlesource.com/c/chromium/src/+/8132979`, merged late Sep 2026 for **Chromium 157**): Wires `xr_runtime_provider.cc` to `OpenXrPlatformHelperLinux` using Vulkan (`XR_KHR_vulkan_enable2`) behind `--enable-features=OpenXR`.
- **Two Sandbox Bugs Observed in Early Prototype Build (`156.0.8071.0`, `saphid/chromium-webxr-steam-frame`, `utzcoz/chromium-webxr-linux#7`):**
  1. **Seccomp `SO_PEERCRED` crash:** SteamVR's `vrclient.so` invokes `getsockopt(SOL_SOCKET, SO_PEERCRED)` inside `xrCreateInstance`, triggering an arm64 `syscall 209` seccomp kill unless explicitly allowed.
  2. **`/proc/self/status` broker PID mismatch:** Under the XR seccomp file broker, reading `/proc/self/status` returned the broker process PID rather than the XR service PID, causing SteamVR to fail `xrCreateInstance` with `Unable to init path manager: VRInitError_Init_Internal`. Early builds required `--disable-seccomp-filter-sandbox`.
  3. **Steam Overlay `LD_PRELOAD` crash:** Launching Chromium via Steam shortcut preloaded `gameoverlayrenderer.so`, crashing Chromium's zygote ~30 s after launch; wrapper had to strip `LD_PRELOAD`.
- **Verified Measurements on Chromium 156 XR on Steam Frame (2026-09-26/27):**
  - `navigator.xr.isSessionSupported('immersive-vr')` → `true`; `requestSession('immersive-vr')` switches SteamVR to `VRApplication_OpenXRScene`.
  - Default WebGL layer framebuffer: **2880 × 1440** (**1440 × 1440 per eye**).
  - Frame pacing (minimal red clear session): **72–75 fps** (`13.9–14.0 ms/frame` steady over 16 s; drops only at startup).
  - Graphics pipeline: OpenXR uses Vulkan (`XR_KHR_vulkan_enable2`), while Chromium's GPU process ran **ANGLE on GL → Zink → Turnip Vulkan** (Chromium Vulkan backend disabled).
  - Input: Right controller exposed as `oculus-touch` `tracked-pointer` with `xr-standard` gamepad + **25-joint hand poses** every frame (`squeezestart`/`squeeze` verified), **no haptic actuators exposed**.
  - Passthrough: Outside playspace, transparent pixels in WebXR showed SteamVR passthrough.
- **Late-2026 Production Status (Nov–Dec 2026):**
  - **SteamOS 0.5.7 beta** (Nov 2026) → **0.5.8 / 0.5.9 betas** → **SteamOS 0.5 stable** shipped OS-level hooks for **Chromium 157+** WebXR (`navigator.xr.requestSession`) on Steam Frame, smoothing out initial Flatpak/sandbox permissions.
- **Why Native ARM64 Still Decisively Beats Chromium WebXR on Steam Frame:**
  1. Native direct Vulkan vs Chromium ANGLE → Zink → Turnip + Chromium multi-process memory/GC overhead.
  2. Native zero-copy V4L2 `/dev/video-dec0` → `dmabuf` → Vulkan hardware video decode vs Chromium's **software** H.264 decode (4–6 ms/frame CPU).
  3. Access to `XR_EXT_eye_gaze_interaction`, `XR_META_foveation_eye_tracked` / `XR_FB_foveation_vulkan`, native haptics, `XR_KHR_composition_layer_depth` / `XR_EXT_frame_synthesis`, and `XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND`.
  4. Unrestricted networking: direct LAN UDP/mDNS, Tailscale, local sockets, and **no HTTPS mixed-content blocking** (whereas an HTTPS GitHub Pages web app cannot open `ws://` to a LAN IP).
  5. Lower power draw & better battery/thermal headroom on the Snapdragon 8 Gen 3.
  - **Best role for Frame Chromium 157+ WebXR:** Zero-install v0 prototype / instant testbed / fallback for visitors who haven't sideloaded the native binary.

---

## 4. Exhaustive Engine, Framework, and Runtime Evaluation (Verified 2025/2026 Status)

### 4.1 Godot 4 (4.6 / 4.7)
- **Steam Frame Native Status — First-Class (2026):**
  - Official Valve docs: `partner.steamgames.com/doc/steamframe/engines/godot`.
  - **Godot 4.6 (Beta 1+):** Added core **OpenXR 1.1** support (with automatic 1.0 fallback, local floor space, standardized palm/grip poses), official **Steam Frame Controller OpenXR Interaction Profile**, embedded OpenXR loader for Android APKs, and **`linux_release.arm64`** native export templates.
  - **Godot 4.7 (2026):** Designates Steam Frame (alongside Android XR) as a production-ready first-class target.
  - **Vendor Extensions (`GodotVR/godot_openxr_vendors`):** GDExtension providing eye-tracked foveated rendering (`XR_FB_foveation*` / `XR_META_foveation_eye_tracked`), `XR_EXT_eye_gaze_interaction`, and an automated XR Project Setup Wizard.
  - **GodotSteam:** `GodotSteam` 4.17+ / Steamworks SDK 1.63–1.64+ supports native `linux/arm64`.
  - *(Side note on Lepton: Godot 4.3 APKs crashed in Lepton due to missing Android clipboard service; Godot 4.6.1+ APKs work, though native Linux ARM64 is strictly superior.)*
- **Windows Browser WebGL2 + WebXR Status — Works with Real Caveats:**
  - **Renderer:** Must use the **Compatibility** renderer (OpenGL ES 3.0 / WebGL 2.0); *Forward+* and *Mobile* Vulkan renderers are unavailable on the web.
  - **Single-Threaded Export (Default since Godot 4.3) & GitHub Pages:**
    - Disabling **Thread Support** in the Web export preset eliminates `SharedArrayBuffer` requirements, allowing direct deployment to **GitHub Pages** without custom `Cross-Origin-Opener-Policy` (COOP) / `Cross-Origin-Embedder-Policy` (COEP) headers or `coi-serviceworker` hacks.
    - Trade-off: Single-threaded web runtime imposes strict CPU ceilings on physics/procedural work and runs synchronous audio mixing.
  - **Verified Windows Chrome + SteamVR / Valve Index WebXR Bugs:**
    - **WebXR Layers crash/freeze:** Desktop Chrome + SteamVR frequently throws `Unable to make WebGL context compatible with WebXR` or freezes with `"Page Unresponsive"` when WebXR Layers are enabled; requires setting `disable_webxr_layers = true` or using the WebXR Layers Polyfill.
    - **SteamVR branch regressions & context loss:** Intermittent SteamVR beta/stable OpenXR handshake hangs (`Next up / Allow permissions`) and `device context lost` errors under Windows 11 with overlay tools active.
    - **Input mapping quirks:** `XRInputSource` discrepancies require translation layers in *Godot XR Tools*; continuous stick deadzones/vector normalization can throw `The axis Vector3 must be normalized`.
    - **Bundle footprint:** Barebones Godot 4 WebAssembly export starts around **25–40 MB** before textures/models/audio (hurts instant-load WebXR ergonomics unless aggressively optimized with WebP/BasisU and async HTTP streaming).
- **WebRTC Multiplayer on Linux ARM64 (`godotengine/webrtc-native`):**
  - Built on **`libdatachannel`** + **`mbedTLS`** submodules.
  - **Gotcha:** Official GitHub release binaries target Windows, macOS (`x86_64`/`arm64`), and Linux `x86_64` — **NOT prebuilt Linux `arm64`**. You must compile from source (trivially done in an ARM64 Linux OrbStack container):
    ```sh
    git clone --recurse-submodules https://github.com/godotengine/webrtc-native.git
    cd webrtc-native
    scons platform=linux arch=arm64 target=release
    ```
  - Alternatives: **Godot LiveKit** GDExtension (ships prebuilt `linux/arm64` binaries, though designed around a LiveKit SFU server) or C# **SIPSorcery**.

### 4.2 TypeScript + Three.js / Babylon.js (WebGL2 + WebXR) — Web Client Champion
- **Role:** Pure static browser client for Windows Chrome/Edge + Valve Index (and zero-install fallback on Steam Frame Chromium 157+).
- **Why it dominates the Web side:**
  - **Three.js** (`WebXRManager`) and **Babylon.js** (built-in WebXR experience helpers, hand tracking, teleportation, pointer rays, controller models) treat WebGL2 + WebXR as first-class citizens.
  - **Bundle size:** ~150–500 KB gzipped JS (loads in <1 s on GitHub Pages) vs 25–80 MB WASM for game engines.
  - **Zero threading/header friction:** Standard ES modules + WebGL2 + WebAudio + native browser `RTCPeerConnection` work out of the box on GitHub Pages with zero COOP/COEP headers.
  - **Valve Index on Windows Chrome/Edge:** Uses Windows active OpenXR runtime (SteamVR); exposes `xr-standard` gamepad profile (triggers, grip squeeze, thumbsticks, A/B buttons, capacitive touch) + optional WebXR hand-tracking joints + native browser Opus spatial audio (`PannerNode` + `MediaStreamAudioSourceNode`).

### 4.3 Rust Native (`openxrs` + `wgpu` / `ash` + `str0m` / `libdatachannel`) & Bevy (`bevy_mod_openxr`)
- **Native Steam Frame Linux ARM64 Status — Strong:**
  - Direct Rust OpenXR (`openxrs`) + Vulkan (`ash` or `wgpu` importing OpenXR swapchain images via `wgpu::hal`) compiles cleanly to `aarch64-unknown-linux-gnu` with tiny binaries (<15 MB), zero GC pauses, low CPU/battery draw, and unrestricted access to all Steam Frame OpenXR extensions (`XR_KHR_vulkan_enable2`, `XR_EXT_eye_gaze_interaction`, `XR_FB_foveation_vulkan`, `XR_META_foveation_eye_tracked`, `XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND`) plus Linux V4L2 `/dev/video-dec0` `dmabuf` zero-copy video decoding.
  - **Bevy XR Ecosystem (`bevy_mod_xr`, `bevy_mod_openxr` / `github.com/awtterpip/bevy_oxr`, `bevy_xr_utils`):** Modular architecture decoupling core XR math/transforms (`bevy_mod_xr`) from OpenXR Vulkan runtime (`bevy_mod_openxr`). Production-viable for native Linux ARM64 OpenXR if you want an ECS engine in Rust.
- **Why Rust/Bevy/wgpu Fails as a Unified WebGL2+WebXR Engine in 2026:**
  - **`bevy_mod_webxr` is NOT production-ready:** Native OpenXR receives the vast majority of active maintenance; bridging `bevy_winit` + `wgpu` to browser WebXR swapchains requires experimental/custom glue.
  - **`wgpu` + WebXR (`XRGPUBinding`) is WebGPU-centric and early:** The W3C **WebXR WebGPU Binding** (`navigator.xr.requestSession('immersive-vr', { requiredFeatures: ['webgpu'] })`, `GPUAdapter` with `xrCompatible: true`, `XRGPUBinding`, `XRGPUSubImage`) is still experimental/behind flags across browsers and requires patched `wgpu` forks (e.g., `wxr` / `wxr_webxr` + `wxr_openxr`) to expose `xrCompatible`. It does **not** solve portable **WebGL2** WebXR cleanly.
  - **Verdict:** Great candidate for the **Native Steam Frame client** in a Dual-Client (Shared Protocol) architecture; **disqualified** as a single unified engine targeting Windows WebGL2 WebXR.

### 4.4 C++ + OpenXR (Vulkan) + Emscripten (`emscripten-webxr` / WebGL2)
- **Native Steam Frame Status — Bare-Metal Gold Standard:** Used by community reference apps (`simplysanatori/moonlight-xr-steam-frame`, `jfbobier/AirFrameXR`). Direct Vulkan + OpenXR + V4L2 `/dev/video-dec0` + `libdatachannel`.
- **WebGL2 + WebXR Status (`github.com/WonderlandEngine/emscripten-webxr`):**
  - Header-only C/C++ wrapper **`webxr.h`** + JS glue (`--js-library emscripten-webxr/library_webxr.js`, CMake `add_subdirectory(emscripten-webxr)` → `target_link_libraries(... webxr)`).
  - Used in Wonderland Engine and C++ Magnum projects; maps OpenGL ES 3.0 calls to WebGL2 via Emscripten.
- **Why Rarely Worth It for a Small Team / Lobby App:**
  - Forces maintaining **two distinct graphics backends** (Vulkan `XR_KHR_vulkan_enable2` on Steam Frame vs GLES3/WebGL2 on Emscripten) unless you build over an abstraction like Sokol/bgfx/Magnum, plus DIY spatial UI, glTF animation, audio spatialization, and Emscripten JS interop for browser microphone/WebAudio permissions.

### 4.5 Disqualified / Rejected Unified Engine Alternatives (With Evidence)

#### A. Unity 6 (`com.valvesoftware.openxr.utils`)
- **Disqualification reason:** Does **not** provide a supported out-of-the-box native **Linux ARM64 OpenXR** desktop/standalone player.
- **Evidence:**
  - Official Valve Unity guide (`partner.steamgames.com/doc/steamframe/engines/unity`) and Valve's Unity package (`github.com/ValveSoftware/Unity` → `com.valvesoftware.openxr.utils`) explicitly target **Android APKs running inside Lepton** (the package even ships a *Lepton Validation* scanner and deploys via `adb`).
  - Native Linux ARM64 in Unity requires commercial *Embedded Linux* licenses or unsupported community shims.
  - WebXR in Unity is **not first-party** (requires third-party `De-Panther/unity-webxr-export`), produces 30–80+ MB WebGL2 WASM bundles, and suffers extra `com.unity.webrtc` cross-platform friction.

#### B. LÖVR (`0.16` – `0.18`, C11 / LuaJIT)
- **Disqualification reason:** **Dropped WebGL and WebXR completely.**
- **Evidence:**
  - Starting in **v0.16.0** and continuing through **v0.17 / v0.18**, LÖVR rewrote its graphics backend from OpenGL to **Vulkan**, removing the WebGL/WebAssembly renderer and browser **WebXR** target. (A future WebGPU backend is planned but unavailable in 0.17/0.18.)
  - Official prebuilt Linux releases are `x86_64` AppImages + Android `arm64` APKs (though Linux `arm64` can be compiled from source via CMake).
  - Could only be used as a minimal native-only Steam Frame client, with DIY C FFI for WebRTC.

#### C. StereoKit (C# / `.NET`, `sk_renderer` / `sk_gpu.h`)
- **Disqualification reason:** **No production-ready WebXR / WASM target.**
- **Evidence:**
  - Native Linux ARM64 support is actually **excellent**: ships `linux-arm64` NuGet binaries, uses `sk_renderer` (C11 Vulkan 1.1 + HLSL→SPIR-V via `skshaderc`), dynamically `dlopen`s X11/Wayland/headless display servers (`dotnet new sk-multi`), and includes best-in-class built-in XR UI widgets and hand tracking.
  - However, StereoKit is strictly architected around native **OpenXR**; WebAssembly/WebXR remains experimental/secondary (32-bit WASM limits, missing full input/audio/WebXR runtime bridge).
  - **Verdict:** Strong candidate for the **native-only Steam Frame client** in a two-client architecture if the developer prefers C#, but disqualified as a unified engine.

#### D. Wonderland Engine
- **Disqualification reason:** **No native Linux ARM64 OpenXR binary export.**
- **Evidence:**
  - Wonderland Engine is WebXR-first (WASM + WebGL2/WebGPU inside browsers). Its Linux Flathub/tarball packages are for the **Editor**, not a native Linux ARM64 OpenXR runtime.
  - Could serve as the static WebXR client, though plain Three.js/Babylon.js avoids proprietary editor lock-in.

#### E. Android APK via Lepton (Waydroid / LineageOS 18.1) on Steam Frame
- **Disqualification reason:** Severe verified platform limits on Steam Frame hardware (2026-09-25/28):
  - Frozen at **Android 11 (API 30)**, `arm64-v8a` only (`minSdkVersion > 30` fails with `INSTALL_FAILED_OLDER_SDK`).
  - **Missing Android OpenXR extension `XR_KHR_convert_timespec_time`** (confirmed breaking WiVRn 26.9 and ALVR 20.14.1 at `xrCreateInstance`).
  - **Software-only video decoding** (`OMX.google.h264.decoder` observed in Wolvic; confirmed bottleneck driving native Linux ARM64 streaming ports).
  - **Missing Android system services:** no `clipboard` service (`getSystemService(CLIPBOARD_SERVICE)` returns `null` → crashes Jetpack Compose `< 1.11`, SDL2/Kivy, Godot 4.3, and Wolvic URL bar selection menu), no IME on-screen keyboard, no Google Play Services, no file picker (`OPEN_DOCUMENT`/`GET_CONTENT`), no `vibrator`/`accessibility`/`bluetooth_le`.
  - **Container isolation & instability:** Runs in rootless Podman with `pasta --map-gw` networking (separate loopback; host loopback reachable only via gateway IP), intermittent `android.hardware.graphics.composer@2.1-service` / SurfaceFlinger HAL crashes that can cascade into `steamvr.service` restart and gamescope crash-looping (`rendervulkan.cpp:2181 Assertion '!modifiers.empty()'`).
  - **Data wipe trap:** `Lepton Development` deletes all ADB-installed APKs on exit (`clear_baked_app_data "non steamlaunch container"`) unless `LEPTON_NO_CLEANUP=1` or packaged as a dedicated `steamlaunch` container with `STEAM_COMPAT_DATA_PATH` inside `~/.local/share/Steam/steamapps/compatdata/<id>`.

#### F. Wolvic VR Browser APK in Lepton (Verified 2026-09-25)
- Stock Quest APK fails `XR_ERROR_API_VERSION_UNSUPPORTED`; stock Lynx APK aborts demanding `GL_RGBA8` swapchain (must binary-patch `DeviceDelegateOpenXR::GetSwapChainCreateInfo` in `libnative-lib.so` to `GL_SRGB8_ALPHA8` `0x8C43` and re-sign).
- Gecko build segfaults in `libxul`; Chromium build (`Lynx v1.3-chromium`) enters WebXR at ~36 rAF/s but renders **solid black / stuck spinner** in headset, decodes video on software `OMX.google.h264.decoder`, and crashes on URL selection menu (no clipboard service). Completely unusable.

#### G. SteamVR Home Environment (Source 2 Workshop) & SteamVR Overlays (`IVROverlay`)
- **SteamVR Home:** Closed Source 2 asset pipeline; cannot run custom WebRTC P2P netcode or interoperate with a static Windows WebGL2/WebXR browser client.
- **SteamVR Overlay (`IVROverlay_028`):** Designed for 2D/quad HUD panels layered over other VR apps, not full 3D multiplayer rooms with depth/spatialized avatars; and SteamVR lacks `XR_EXTX_overlay`, locking overlays to legacy OpenVR C API.

---

## 5. Multiplayer WebRTC & Static-Hosting Signaling Architecture

### 5.1 Transport Constraints with Static Hosting (GitHub Pages)
- **Browser Hard Limits:** Static pages served over `https://<user>.github.io/...` can **only** initiate outbound `https://`, `wss://`, or **WebRTC (`RTCPeerConnection`)** connections. Browsers strictly block `ws://` / `http://` requests to LAN IPs (`192.168.x.x`) due to **mixed-content security policies**.
- **WebRTC P2P Fit for a Multiplayer VR Lobby (2–6 Peers):**
  - **Unreliable, unordered DataChannel** (`ordered: false, maxRetransmits: 0`): 30–60 Hz compact binary 6-DoF head/left-hand/right-hand/eye-gaze/finger transforms. Eliminates TCP/WebSocket head-of-line blocking (crucial given the locally measured 240–580 ms worn-headset Wi-Fi stalls on Steam Frame).
  - **Reliable DataChannel** (`ordered: true`): Lobby membership, avatar selection, room state diffs, chat/emotes, shared media URLs/playback sync.
  - **WebRTC Audio MediaTrack (Opus):** Native low-latency voice chat, spatialized in 3D via WebAudio `PannerNode` (browser) and OpenAL / PipeWire / Godot `AudioStreamPlayer3D` (native Frame).
  - **Optional Video MediaTrack (H.264/HEVC/VP8):** Screen or media sharing directly into a virtual lobby screen.

### 5.2 Native WebRTC Libraries Interoperating with Browser `RTCPeerConnection`

| Library | Language | Architecture | Browser Interop | Linux ARM64 Build | Best Fit |
|---|---|---|---|---|---|
| **`paullouisageneau/libdatachannel`** | C++17 (C API + Rust/Godot wrappers) | Event-driven, manages own sockets/threads; mirrors browser `RTCPeerConnection` API; also backs `godotengine/webrtc-native` & `datachannel-wasm` | **Excellent** (ICE, DTLS, SCTP DataChannels, SRTP/RTP Opus/H.264/VP9) | Clean CMake / SCons on `aarch64-linux-gnu` (`mbedTLS` or `OpenSSL`) | Godot 4 (`webrtc-native`), C++, or Rust wrappers wanting minimal boilerplate |
| **`algesten/str0m`** | Pure Rust | **Sans I/O** state machine (zero hidden threads/async runtimes; caller drives raw UDP sockets & clock `Instant`) | **Excellent** (ICE, DTLS, SCTP DataChannels, Opus/H.264/VP9) | Pure Cargo build (`aarch64-unknown-linux-gnu`) | Native Rust Steam Frame client needing deterministic VR frame-loop integration & zero hidden thread jitter |

### 5.3 Signaling Patterns Without an Always-On Dynamic Server
1. **Serverless Copy-Paste / QR SDP Exchange (Zero external infra):**
   - Wait for `pc.iceGatheringState === 'complete'` (non-trickle full SDP containing ICE candidates), serialize Offer JSON → pass out-of-band → Responder produces full Answer JSON → pass back → direct P2P ICE connectivity completes. Works completely offline/LAN, though awkward inside VR without a companion browser/phone helper.
2. **Public Zero-Infra WSS Relays (Best static-site UX):**
   - Use public WebSocket relays (e.g., public **Nostr relays**, public MQTT-over-WSS brokers like *Trystero* uses, or PeerJS cloud) strictly to exchange short encrypted SDP offer/answer blobs keyed by a user-entered room code + shared secret; once ICE connects, relays are disconnected and all pose/audio traffic is direct P2P.
3. **Ephemeral Edge Signaling (Zero-maintenance free tier):**
   - A tiny (~50-line) Cloudflare Worker + Durable Object provides deterministic low-latency room codes over `wss://` while keeping the entire app frontend statically hosted on GitHub Pages.
4. **NAT Traversal (STUN vs TURN):**
   - Public STUN (`stun:stun.l.google.com:19302` or Cloudflare STUN) suffices for LAN, Tailscale, and ~80–85% of consumer NATs.
   - Peers behind dual **symmetric NATs** require a TURN relay fallback (e.g., Cloudflare Calls TURN / Metered free tier).

---

## 6. Cross-Compilation, Packaging & Local Iteration Workflow (Apple Silicon macOS → Steam Frame)

### 6.2 ABI & Linking Constraints (`glibc ≤ 2.39` vs `musl`)
- **CRITICAL TRAP — Do NOT link static `musl` (`aarch64-unknown-linux-musl`) for Vulkan/OpenXR binaries:**
  - Steam Frame runs **glibc 2.39**.
  - Both the Vulkan ICD loader (`libvulkan.so.1` → Mesa Turnip `libvulkan_freedreno.so`) and the OpenXR runtime (`~/.config/openxr/1/active_runtime.json` → `/opt/steamvr/bin/linuxarm64/vrclient.so`) are **glibc ELF shared objects loaded dynamically via `dlopen`**.
  - Static `musl` executables cannot reliably `dlopen` glibc shared libraries that depend on glibc symbols, TLS layouts, or `libpthread`/`libdl`.
- **Correct Target:** **`aarch64-unknown-linux-gnu`** linked against **glibc ≤ 2.39** (or **Steam Linux Runtime 3.0 `sniper` ARM64** SDK for Steam Store builds).
- **RPATH Packaging for Self-Contained Deployment under `~/Applications/<app>/`:**
  - Bundle app-private shared libraries (e.g. `libopenxr_loader.so`, `libdatachannel.so`, `libopus.so`) in `./lib/` and link the executable with `-Wl,-rpath,'$ORIGIN/lib'`.
  - Keep system GPU/audio/libc libs dynamically linked against the host OS (`libc.so.6`, `libm.so.6`, `libvulkan.so.1`, `libasound.so.2` / PipeWire).
  - Never install anything into `/` (10 GB read-only, overwritten by SteamOS A/B updates).

### 6.3 Cross-Compilation Recipes from Apple Silicon macOS

1. **OrbStack ARM64 Linux Container (Recommended for C++, Godot GDExtensions, & complex Rust C-sys crates):**
   - Runs at **native ARM64 speed** on Apple Silicon (zero QEMU emulation) and `ubuntu:24.04` ships **exact glibc 2.39** matching SteamOS on Frame:
   ```sh
   docker run --platform linux/arm64 -it --rm -v "$(pwd)":/workspace ubuntu:24.04
   # Inside container:
   apt-get update && apt-get install -y build-essential cmake pkg-config \
       libvulkan-dev libopenxr-dev libx11-dev libwayland-dev libasound2-dev
   ```
   - For Steam Store distribution compatibility, substitute Valve's **Steam Linux Runtime 3.0 (`sniper`) ARM64** SDK container image.

2. **Direct macOS Rust Cross-Compile (`cargo-zigbuild`):**
   - For pure-Rust or minimal-C OpenXR apps (e.g., `openxrs` dynamic loader + `wgpu`/`ash` + `str0m`):
   ```sh
   rustup target add aarch64-unknown-linux-gnu
   cargo zigbuild --release --target aarch64-unknown-linux-gnu.2.39
   ```

3. **Direct macOS CMake Cross-Compile (if using `aarch64-linux-gnu-gcc` + extracted sysroot):**
   ```cmake
   set(CMAKE_SYSTEM_NAME Linux)
   set(CMAKE_SYSTEM_PROCESSOR aarch64)
   set(CMAKE_C_COMPILER aarch64-linux-gnu-gcc)
   set(CMAKE_CXX_COMPILER aarch64-linux-gnu-g++)
   set(CMAKE_SYSROOT /path/to/aarch64-linux-sysroot)
   set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
   set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
   set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
   set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
   ```

4. **Godot 4.6/4.7 Native Export:**
   - Export `linux_release.arm64` directly from macOS Godot editor; build `godotengine/webrtc-native` (`scons platform=linux arch=arm64 target=release`) inside the `ubuntu:24.04` ARM64 container.

### 6.4 Fast Deploy, Steam Library Registration & Hands-Free Verification Loop
- **Transfer:**
  ```sh
  rsync -avz ./dist/my-lobby/ steamos@<frame-ip>:/home/steamos/Applications/my-lobby/
  # Or use scp / your remote file-sync tool for single files.
  ```
- **Why NOT Flatpak during development:** Flatpak sandboxing blocks `/opt/steamvr`, SteamVR Unix sockets, and `~/.config/openxr/1/active_runtime.json` unless manually punched through, adding unnecessary failure modes over a standalone `~/Applications/` binary.
- **Steam Library Non-Steam Shortcut (No Steam Restart):**
  - Register via Steam's CEF CDP (`127.0.0.1:8080`, `SharedJSContext`): `SteamClient.Apps.AddShortcut(name, exe, "", "")` → `SetShortcutName` → `SetShortcutStartDir`.
  - Or deploy via Valve's **SteamOS Devkit Client** selecting **Steam Linux Runtime 3.0 ARM64 (Sniper)**.
  - Watch out for Steam's preloaded `gameoverlayrenderer.so` in `LD_PRELOAD` if a binary or embedded WebView crashes ~30 s after Steam launch (strip `gameoverlayrenderer.so` from `LD_PRELOAD` in a small wrapper script if affected).
- **Hands-Free Automated Testing Without Wearing the Headset:**
  - Unworn headsets in standby keep OpenXR sessions hidden; use a test harness that can acquire a wake lease, wake the compositor, and set synthetic worn proximity.
  - Launch your ARM64 OpenXR binary over SSH, verify frames with `/opt/steamvr/bin/linuxarm64/vrcmd --stats` or your harness's capture tool, and always release overrides + restore compositor standby afterwards (never wear the headset while synthetic poses are active).
  - **Test-harness driver-header note:** `vendor/openvr_driver.h` may need `IVRDriverInput_Version` updated from `004` → `005` (adding `flEyeOpenness[2]` and `bEyeOpennessValid` to `VREyeTrackingData_t`) to match Frame's `driver_cv.so` so `proximity_ready` is `true`.

---

## 7. Critical Edge Cases, Traps & Failure Modes Catalog

1. **SteamVR Health-Check Boot-Loop & Data-Wipe Trap (verified 2026-09-26 & 2026-09-28):**
   - `steamvr.service` executes `/usr/share/deckard/steamvr-health-check`, appending `frog:glasses:` to `$XDG_RUNTIME_DIR/steamvr-short-session-tracker` on every failed or `< 10 s` SteamVR session.
   - At **3 entries**, it runs `steam-health-check --repair-now`, **deleting all of `~/.local/share/Steam` (games, login, Developer Mode) and `~/.steam`**, retaining only `registry.vdf`. At 4 entries it attempts `steamos-bootconf set-mode reboot-other` (fails unprivileged with `bootenv: Permission denied`).
   - **Rule:** Never crash-loop or repeatedly kill `vrserver` / `steam` during app testing. If stuck in a boot loop without SSH, connect over USB-C ADB (`adb -s frame shell`), truncate `/run/user/1000/steam{,vr}-short-session-tracker`, `chmod 444` both tmpfs files, and if the Steam updater deadlocks in `drm_syncobj_array_wait_timeout`, kill only `-child-update-ui`.
2. **Gamescope Crash-Loop After Compositor Kill (2026-09-25):**
   - Killing gamescope while SteamVR processes remain orphaned can loop `rendervulkan.cpp:2181 Assertion '!modifiers.empty()'`. Recovery without sudo: `for p in vrdashboard vrcompositor vrserver; do pkill -TERM -x $p; done`.
3. **Never Run `pkill -f` Over SSH:**
   - `ssh host 'sh -c "pkill -f pattern"'` can match its own remote shell command line and kill itself. Use `pkill -x` (≤15 chars), `[p]attern`, or `/proc`.
4. **Never Edit `steamvr.vrsettings` While `vrserver` Runs:**
   - `vrserver` overwrites on-disk edits; also `vrcmd --set-settings-bool` parses literal `true` as `false` — always pass `1` / `0`, and `vrcmd --set-settings-*` can hang when the compositor is stopped.
5. **Headset Sleep Disconnects All Remote Access:**
   - SSH traffic does **not** reset Steam's idle suspend timer (`system_idle_suspend_ac_sec=3600`, `battery=900`). Set protobuf fields `24003`/`24004` via CDP or run `systemd-run --user systemd-inhibit` before long unattended tests.
6. **Shell `~` Expansion & mDNS Resolution Traps:**
   - Unquoted `~` in remote commands is expanded locally by your shell; always use `/home/steamos/...` or single-quoted `sh -c '~/...'`.
   - SteamOS 0.5.6 dropped mDNS announcements for the headset hostname; use its LAN IP, Tailscale, or USB-C (`usb0`).
   - Avoid copying large files into a small `tmpfs` `/tmp`; leave enough free space for the transfer tool.
7. **Worn Wi-Fi Stalls (240–580 ms) & Tailscale Userspace Overhead (~8% core @ 9 Mbps):**
   - Never run 6-DoF VR pose updates over reliable/ordered channels (TCP/WebSocket/ordered SCTP); always use unreliable/unordered WebRTC DataChannels with sequence numbers + dead-reckoning/interpolation and pacing gates so stale frames drop before queuing.
8. **GitHub Pages Mixed-Content & WebRTC NAT Traversal:**
   - Static HTTPS pages cannot contact `ws://` LAN servers; signaling must be `wss://` or out-of-band SDP. Always budget STUN + optional TURN fallback for non-LAN Valve Index users behind symmetric NATs.
9. **Godot 4 WebXR Desktop Chrome + SteamVR Freeze:**
   - Must disable WebXR Layers (`disable_webxr_layers = true`) or apply layers polyfill on Windows Chrome + SteamVR to prevent `Unable to make WebGL context compatible with WebXR` / `"Page Unresponsive"`.
10. **Valve Index vs Steam Frame Input Mapping Parity:**
    - Steam Frame has ABXY + D-pad + dual-stage grips + capacitive thumbsticks (`frame_controller`, fallback `oculus-touch`); Valve Index Knuckles have pill trackpads + force-sensing full-finger grip + A/B buttons (exposed via WebXR `xr-standard` gamepad + optional `hand-tracking`). Abstract lobby controls around logical actions (`select/trigger`, `grab/squeeze`, `move_2d`, `turn_2d`, `menu`, optional finger-curl floats `[0..1]`).

---

## 8. Annotated Bibliography & Source Provenance

### External Documentation, Repositories & Community Sources

| URL / Identifier | What It Specifically Proved / Provided |
|---|---|
| `https://partner.steamgames.com/doc/steamframe` | Valve official Steam Frame overview: standalone SteamOS ARM64 architecture, OpenXR/SteamVR parity, Standalone Verified program (72 fps VR floor, 1728×1728 target, 1440×1440 minimum), SteamOS Devkit Client, Steam Linux Runtime 3.0 ARM64 (Sniper). |
| `https://partner.steamgames.com/doc/steamframe/engines` | Valve engine integration hub & supported OpenXR extension suite (`XR_EXT_eye_gaze_interaction`, `XR_FB_foveation*`, `XR_META_foveation_eye_tracked`, `XR_META_vulkan_swapchain_create_info`, `XR_KHR_vulkan_enable2`, `XR_KHR_composition_layer_depth`, `XR_EXT_frame_synthesis`). |
| `https://partner.steamgames.com/doc/steamframe/engines/godot` | Official Valve Godot setup for Steam Frame: native `linux_release.arm64` + Android targets, Steam Frame Controller interaction profile (Godot 4.6+), `godot_openxr_vendors` for foveated rendering & eye gaze. |
| `https://partner.steamgames.com/doc/steamframe/engines/unity` | Official Valve Unity setup for Steam Frame: confirms Unity officially targets **Android APKs via Lepton** (`adb` + `com.valvesoftware.openxr.utils`), not native Linux ARM64 OpenXR. |
| `https://partner.steamgames.com/doc/steamframe/engines/custom` | Official Valve custom engine guidelines: recommends native Linux ARM64 or Android 10+, SteamOS Devkit Client deployment, Steamworks SDK 1.63+ ARM64 libs, OpenXR + Vulkan. |
| `https://github.com/ValveSoftware/Unity` | Valve's `com.valvesoftware.openxr.utils` Unity package (Steam Frame controller profile, foveated rendering / multiview regions, Lepton Validation tool). |
| `https://github.com/ValveSoftware/openvr/blob/master/headers/openvr_capi.h` | OpenVR C API reference (`IVROverlay_028`, `IVRTrackedCamera_006`, `IVRScreenshots`, `VREyeTrackingData_t` / `flEyeOpenness`). |
| `https://steamcommunity.com/app/4165890/allnews/` | Steam Frame OS release notes (SteamOS 0.5.6–0.5.9 / 0.5 stable: Chromium 157 WebXR integration, `XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND` passthrough in SteamVR 2.19). |
| `https://chromium-review.googlesource.com/c/chromium/src/+/8441736` | Chromium CL enabling Linux XR device service sandbox (SteamVR sockets, `/dev/shm`, `flock`). |
| `https://chromium-review.googlesource.com/c/chromium/src/+/8132979` | Chromium CL wiring `OpenXrPlatformHelperLinux` (`XR_KHR_vulkan_enable2`) in `xr_runtime_provider.cc` (merged for Chromium 157). |
| `https://github.com/saphid/chromium-webxr-steam-frame` | Reference Steam Frame Chromium XR build scripts, `SO_PEERCRED` seccomp patch, `LD_PRELOAD` wrapper, and technical WebXR measurements. |
| `https://github.com/utzcoz/chromium-webxr-linux/issues/5` & `#7` | Upstream tracking issues for Valve + Chromium Linux OpenXR on Steam Frame and the `SO_PEERCRED` / `/proc/self/status` broker sandbox fixes. |
| `https://github.com/simplysanatori/moonlight-xr-steam-frame` | Reference native Linux ARM64 OpenXR + Vulkan client on Steam Frame proving direct Qualcomm Iris `/dev/video-dec0` V4L2 hardware video decode → zero-copy `dmabuf` Vulkan import. |
| `https://github.com/jfbobier/AirFrameXR` | Reference native low-overhead OpenXR + Vulkan streaming client targeting Steam Frame hardware pipelines. |
| `https://github.com/GodotVR/godot_openxr_vendors` | Official Godot OpenXR Vendors GDExtension enabling foveated rendering (`XR_FB_foveation*` / `XR_META_foveation_eye_tracked`) and eye gaze on Steam Frame. |
| `https://github.com/godotengine/webrtc-native` | Official Godot WebRTC GDExtension (`libdatachannel` + `mbedTLS`); confirmed `SConstruct` supports `scons platform=linux arch=arm64 target=release`, while official prebuilt releases omit Linux ARM64. |
| `https://github.com/awtterpip/bevy_oxr` | `bevy_mod_openxr` / `bevy_mod_xr` ecosystem; confirmed native Vulkan OpenXR maturity vs immature/experimental WebXR (`bevy_mod_webxr`) status. |
| `https://github.com/StereoKit/StereoKit` | Confirmed Linux ARM64 NuGet support, `sk_renderer` Vulkan 1.1 + dynamic X11/Wayland `dlopen`, and secondary/experimental status of WASM/WebXR. |
| `https://github.com/bjornbytes/lovr` | Confirmed v0.16–0.18 Vulkan rewrite dropped WebGL/WebXR browser support; Linux ARM64 requires source build via CMake. |
| `https://github.com/WonderlandEngine/emscripten-webxr` | `webxr.h` + `library_webxr.js` C/C++ Emscripten WebXR binding over WebGL2/GLES3. |
| `https://github.com/paullouisageneau/libdatachannel` | C++17 WebRTC library (C/Rust/WASM/Godot bindings) with browser-aligned `RTCPeerConnection` API for DataChannels + media tracks. |
| `https://github.com/algesten/str0m` | Pure-Rust Sans-I/O WebRTC implementation (ICE/DTLS/SCTP/Opus/H.264) interoperating directly with browser `RTCPeerConnection`. |
| `https://www.gamingonlinux.com/2026/09/lepton-from-valve-to-run-android-games-on-linux-is-now-open-source/` | Valve open-sourcing Lepton (Waydroid-based Android compatibility container designed for games, not general Android). |
| `https://vr.org/articles/steam-frame-lepton-android-runtime-52-of-130-certified-2026` | Context on Steam Frame Lepton runtime adoption and Valve's `recommended_runtime` (`lepton-stable`) certification model. |
| `https://help.steampowered.com/en/faqs/view/1B71-EDF2-EB6D-2BB3` | Valve SteamOS Recovery FAQ (A/B slot boot menu, USB & QDL/EDL recovery). |
| WebXR / Godot / SteamVR Ecosystem Findings (2025–2026) | Verified: (1) SteamVR does not implement `XR_EXTX_overlay`; (2) Godot 4.6/4.7 Steam Frame first-class OpenXR 1.1 support; (3) Godot 4 single-threaded WebGL2 export eliminates `SharedArrayBuffer`/COOP+COEP for GitHub Pages; (4) Chrome + SteamVR Godot WebXR Layers bug (`Unable to make WebGL context compatible with WebXR`, `disable_webxr_layers = true`); (5) W3C WebXR WebGPU Binding (`XRGPUBinding` / `XRGPUSubImage`) experimental status; (6) Steam Frame hardware specs (2160×2160/eye, 72–144 Hz, 16 GB LPDDR5X, Snapdragon 8 Gen 3, monochrome passthrough + front MIPI/PCIe expansion port, capacitive finger-tracking TMR controllers). |