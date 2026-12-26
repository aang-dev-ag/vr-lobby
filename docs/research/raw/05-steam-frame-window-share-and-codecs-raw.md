# Steam Frame Window Sharing, Hardware Video Codecs & Real-Time Voice Stack — Raw Research Reference

**Scope:** Deep technical ground-truth analysis for building a native OpenXR VR lobby on the **Valve Steam Frame** (Snapdragon 8 Gen 3 / SM8650, Adreno 750, Mesa Turnip, SteamOS aarch64 `holo`, Linux kernel 6.18, PipeWire, Qualcomm `iris` V4L2 VPU) capable of:
1. Letting a wearer select a floating window from their Steam Frame environment and share its live video (and isolated audio) with a remote friend on **Windows Chromium (WebRTC)** without root privileges (`steamos`, uid 1000, no passwordless `sudo`, read-only 10 GB `/`, writable 929 GB `/home`).
2. Hardware-accelerated real-time video encoding/decoding with optimal WebRTC interoperability between Steam Frame and Windows Chrome (2025–2026).
3. Low-latency real-time voice chat (codec choice, NEON CPU budget, Steam Frame dual-speaker / dual-mic array acoustics, and PipeWire AEC/NS routing).

**Confidence & Provenance Labels Used Throughout:**
- **[Verified on Frame]** — Directly measured or observed on Steam Frame hardware (SteamOS `0.3.0` build `20260922.6101926`, `0.4.1` build `20260925.6191901` / SteamVR `2.18.1`, `0.5.6` builds `20261015.6141207` & `20261022.6153909` / SteamVR `2.18.2`, kernel `6.18`, aarch64), recorded in hardware-verified notes and reference code (`framecorder`).
- **[Web / Upstream]** — Corroborated from upstream kernel/Mesa/OpenVR/Gamescope/Chrome/SteamOS 2025–2026 documentation, source trees, patch series, and community hardware reports.
- **[Needs Probe]** — Plausible mechanism whose exact runtime behavior on the current SteamOS build is unverified and requires a read-only on-device check (Section 6).

---

## 1. Steam Frame Windowing & Compositor Architecture

### 1.1 The Runtime Layer Cake `[Verified on Frame]`

Derived from hardware-verified Steam Frame notes:

```text
SteamVR (vrserver, vrcompositor, vrdashboard, SteamVR 2.18.1–2.18.2)
 │  ← owns DRM master (/dev/dri/card0), composites 3D OpenXR/OpenVR scenes,
 │    room passthrough, controller models, and VR overlays (4320×2160 @ up to 144 Hz worn)
 ├─ OpenXR runtime: ~/.config/openxr/1/active_runtime.json → /opt/steamvr/bin/linuxarm64/vrclient.so
 ├─ OpenVR API lib: /opt/steamvr/bin/linuxarm64/libopenvr_api.so
 ├─ CLI tool:       /opt/steamvr/bin/linuxarm64/vrcmd
 ├─ Mirror daemon:  steamvr-v4l2cam.service → /opt/steamvr/bin/linuxarm64/v4l2cam --output=99
 │                  copies system.HeadsetView → /dev/video99 ("SteamVR", v4l2loopback-099, 1920×1080 RGB3)
 │
 └─ gamescope --backend openvr (process comm: `gamescope-wl`)
     ├─ Flags (verified 2026-09-25, hardware notes):
     │    --backend openvr --xwayland-count 2 --virtual-connector-strategy PerAppId
     │    --vr-overlay-key valve.steam.gamepadui.fallback
     │    --vr-app-overlay-key valve.steam.desktopgame
     │    --vr-overlay-physical-width 2.67 --vr-overlay-enable-control-bar
     │    --nested-width 1280 --nested-height 720
     ├─ Wayland compositor socket: /run/user/1000/gamescope-0
     ├─ Input injection EIS socket: /run/user/1000/gamescope-0-ei (libei 1.4.1 on image)
     ├─ PipeWire video node: publishes a `gamescope` Video/Source node (hardware notes)
     ├─ Xwayland :0  — Steam UI (`valve.steam.gamepadui.*`), custom-tagged apps (`STEAM_GAME`),
     │                 and nested Plasma container window (app id 0). Ignores XTest pointer motion.
     ├─ Xwayland :1  — `STEAM_GAME_DISPLAY_0`, apps launched by Steam (Chromium, Proton flat games).
     │                 Accepts XTest pointer motion (clamped to 1280×720 root).
     └─ steamos-nested-desktop ("the Linux desktop" single panel, app id 0)
         └─ dbus-run-session startplasma-wayland
             └─ kwin_wayland (hard-coded 1280×800 in read-only /usr/bin/steamos-nested-desktop)
                 ├─ XDG_RUNTIME_DIR=/run/user/1000/nested_plasma (private D-Bus bus)
                 ├─ WAYLAND_DISPLAY=wayland-0
                 ├─ DISPLAY=:2 (nested XWayland inside KWin)
                 └─ plasmashell, Konsole, Dolphin, Flatpaks launched from Plasma menu

Lepton (Android 11 / API 30 / LineageOS 18.1 `lepton_arm64_only`, arm64-v8a only)
 └─ Rootless podman container (`lepton-dev` app 3056000, or per-APK `lepton-steamlaunch-<id>`)
     ├─ Android HWC HAL connects directly as a native Wayland client to host `gamescope-0`
     │  (no X11 window on :0 or :1; Qualcomm gralloc buffers map directly over Wayland) [Web / Upstream]
     ├─ Separate pasta network namespace (`--map-gw` maps gateway IP to host 127.0.0.1)
     └─ Per-container ADB listener on host loopback 127.0.0.1:5555, 5556, 5557, ... (`podman ps --format '{{.Names}} {{.Labels.adb_port}}'`)
```

### 1.2 How Floating Panels Are Created & Identified `[Verified on Frame]`

1. **Per-App-ID SteamVR Overlays (`PerAppId`):**
   - Because gamescope runs with `--virtual-connector-strategy PerAppId --vr-app-overlay-key valve.steam.desktopgame`, each distinct 32-bit X11 `STEAM_GAME` property on an XWayland window (or Wayland client app ID) spawns an independent SteamVR overlay:
     - Main overlay key: `valve.steam.desktopgame.<appid>` (`VROverlayType_Dashboard_Main`)
     - Sub-layers: `valve.steam.desktopgame.<appid>.layer1` … `.layer7`
   - Verified in `~/.local/share/Steam/logs/vrwebhelper_systemui.txt` and `journalctl --user`:
     `[Overlays] Created: valve.steam.desktopgame.7777777` (hardware notes).
   - Any X11 app launched on `DISPLAY=:0` (with `WAYLAND_DISPLAY` unset and `QT_QPA_PLATFORM=xcb`, `GDK_BACKEND=x11`, `SDL_VIDEODRIVER=x11`, `MOZ_ENABLE_WAYLAND=0`, or Chromium `--ozone-platform=x11`) and tagged via `xprop -id <win> -f STEAM_GAME 32c -set STEAM_GAME <id>` becomes a first-class floating SteamVR panel (hardware notes).
   - Untagged windows on `:0` default to app ID `0` (`valve.steam.desktopgame.0`), which is also where the nested Plasma desktop (`kwin_wayland`) lives (hardware notes).

2. **Enumerating Active Panels Without Root (lab tooling & lab tooling):**
   - **Gamescope X11 Root Properties on `DISPLAY=:0`** (`ui/lab tooling, verified SteamOS 0.3.0–0.5.6):
     - `GAMESCOPE_FOCUSABLE_WINDOWS`: flat list of integer triples `(x11_window_id, app_id, pid)`.
     - `GAMESCOPE_FOCUSABLE_APPS`: list of active app IDs.
     - `GAMESCOPE_FOCUSED_WINDOW`: single integer window ID currently holding SteamVR laser focus.
     - `GAMESCOPE_FOCUS_DISPLAY`: 32-bit little-endian packed ASCII display name (e.g., `12602` = `0x313A` → `":1"`, lab tooling).
     - `GAMESCOPE_FOCUSED_APP`: currently focused app ID.
     - *Window ID disambiguation:* X11 window IDs are per X server (`:0` and `:1` can collide); lab tooling scans sockets in `/tmp/.X11-unix/X*` and abstract sockets `@/tmp/.X11-unix/X*` in `/proc/net/unix`, checks `xwininfo -id <win>` for `IsViewable` + non-zero geometry, and disambiguates collisions via `_NET_WM_PID` against the triple's `pid`. Window titles are read via `_NET_WM_NAME` (`xprop`) rather than `xwininfo` because `xwininfo` mangles non-ASCII titles under the Frame's `C.utf8` locale (hardware notes).
     - *Diagnostic distinction (hardware notes):* In Game Mode with no panels open on SteamOS 0.5.6 (`20261015.6141207`), `:0` has `GAMESCOPE_FOCUSABLE_WINDOWS` and `GAMESCOPE_FOCUSED_WINDOW` **present but empty**, while `:1` reports them **not found**. If `GAMESCOPE_FOCUSABLE_WINDOWS` lists window IDs that do not exist on any X11 display, those are pure Wayland surfaces on `gamescope-0` (lab tooling).
   - **SteamVR Overlay Enumeration (`ui/lab tooling, verified SteamVR 2.18.1–2.18.2):**
     - `/opt/steamvr/bin/linuxarm64/vrcmd --overlays` prints a `---- OVERLAYS ----` section with lines matching:
       `'([^']+)' -- '(.*)', (.*?) VROverlayType_Dashboard_Main`
     - Gives exact overlay key (e.g. `valve.steam.desktopgame.2000999030`, `valve.steam.gamepadui.main`), human-readable title, and whether `not_visible` is present. (Note: `vrcmd --listoverlays` returns `Unknown command`; `--overlays` is the real flag, hardware notes.)
     - Can also query directly in-process via `FnTable:IVROverlay_028` from `/opt/steamvr/bin/linuxarm64/libopenvr_api.so` initialized with `VRApplication_Background` (`3`), which never starts `vrserver` if it isn't running (`framecorder/src/openvr.rs:14–16`, lab tooling).

### 1.3 OpenVR `IVROverlay_028` Permission & Transform Boundaries `[Verified on Frame]`

Probed on Steam Frame (SteamOS 0.4.1 / SteamVR 2.18.1) and rechecked read-only (SteamOS 0.5.6 / build `20261015.6141207` / SteamVR 2.18.2, ABI verified against `ValveSoftware/openvr` v2.12.14 `headers/openvr_capi.h` SHA-256 `d58a2b149e434b2b8ee25cb4253ca6157feed8092f621e78ecfed6846d35d3e4`):

| `IVROverlay_028` Call (FnTable Slot) | Target Overlay | Return Code & Value | Implication |
|---|---|---|---|
| `FindOverlay` (slot 0) | `valve.steam.desktopgame.*`, `valve.steam.gamepadui.main` | `0` (`Success`) | External process can obtain handles to any gamescope/Steam panel. |
| `GetOverlayRenderingPid` (slot 10) | Both | `gamescope-wl` PID | Confirms gamescope owns rendering for all app panels. |
| `GetOverlayWidthInMeters` (slot 23) | `desktopgame.0` / `gamepadui.main` | `0` (`2.67 m` / `2.667 m`) | Readable. |
| `SetOverlayWidthInMeters` | `desktopgame.2000999031` | `0` (`Success`) | Width setter allowed (2026-09-28 test). |
| `GetOverlayCurvature` (slot 25) | Both | `0` (`0.0`) | Readable. |
| `GetOverlayTransformType` (slot 32) | Both | `0`, type `5` (`VROverlayTransform_DashboardTab`) | Owned by SteamVR's dashboard scene graph, not an absolute overlay. |
| `GetOverlayTransformAbsolute` (slot 34) | Both | **`18` (`WrongTransformType`)** | Cannot read absolute room pose via this getter. |
| `GetOverlayTransformTrackedDeviceRelative` (slot 36) | Both | **`18` (`WrongTransformType`)** | Cannot read controller-relative pose via this getter. |
| `SetOverlayTransformAbsolute` | `desktopgame.2000999031` | **`12` (`PermissionDenied`)** | Cannot move/restore gamescope-owned panels externally. |
| `ShowOverlay` | `desktopgame.2000999030` | **`12` (`PermissionDenied`)** | Cannot force a hidden gamescope panel visible externally (hardware notes). |
| `GetTransformForOverlayCoordinates` (slot 46) at `(0.5, 0.5)` | Both | Standing (`1`): **`0` (`Success`)**; Seated (`0`) & Raw (`2`): **`23` (`RequestFailed`)** | Returns standing-space 3×4 matrix (identity when hidden on `desktopgame.0`, basis scale ~0.369 on `gamepadui.main`); does not report dock mode. |
| `IsOverlayVisible` (slot 45), `IsDashboardVisible` (slot 68), `IsActiveDashboardOverlay` (slot 69) | Both | `bool` | Readable. |

**SteamVR Dashboard Internals:**
Read-only inspection of `/opt/steamvr/resources/webinterface/dashboard/chunk~8012d0c89.js` (SHA-256 `937ec62c67a481f030a416099ceb98b0fe2a702aea5a0705601c6c40d4969f6d`) and `dashboard_english.json` shows:
- Dock locations: `dashboard`, `world` ("Float in World"), `theater`, `lefthand`, `righthand`.
- Internal state lives in `_getDockLocation(frameID)` and `m_mapLastRelativeTransformForDockLocation`; world docking calls `requestSGTransform` to populate `xfTransform`.
- `vrcmd --dock-overlay world <key>` triggers `vrcmd_dock_overlay`, which (a) falls back to the **active frame** if the key isn't matched (dangerous on stale keys) and (b) failed in testing with `Failed to get SGTransform in setInitialTransformForLocation. Invalid transform ID` (hardware notes).

### 1.4 Behavior of Floating 2D Panels While a Native OpenXR 3D VR App Runs

1. **Dashboard-Docked Panels (`[Verified on Frame]`):**
   - Verified in two controlled runs against `helloxr -g Vulkan` (`system.generated.openxr.helloxr.helloxr`, 242 and 257 submitted OpenXR scene frames):
     - Both a local Chromium panel (`2000999030`) and a live 60 fps Mac-streamed H.264 Chromium panel (`2000999032`) **remained alive in OpenVR's overlay list** before, during, and after the OpenXR session.
     - Frame count on the live H.264 stream continued advancing (35 → 232 frames, 29.5 fps afterwards).
     - However, OpenVR transitioned panel `2000999032` from `visible` before launch to `not_visible` during and after the OpenXR scene, because it was dashboard-docked rather than floated.
2. **"Float in World" Panels (`[Web / Upstream]` + SteamVR dashboard JS):**
   - Users open the Steam button dashboard, click **"Float in World"** under a panel, grab its bar to position/resize/curve it, and close the dashboard.
   - Detached "Float in World" panels **stay anchored and visibly composited in 3D room space** on top of the active VR game/OpenXR scene.
   - **Input mode while in VR app:** To prevent accidental clicks during VR gameplay/lobby interaction, floated panels become **view-only** while focus is in the 3D VR app; pressing the Steam button restores laser interaction with the floating panels.
   - **Compositing limitation:** SteamVR composites floated overlays directly in its compositor layer stack *above* the OpenXR scene — they do not participate in our lobby's 3D depth buffer or appear to remote WebRTC friends unless our lobby captures their pixels and streams them (and optionally mirrors them onto an in-scene 3D virtual monitor for shared spatial pointers/co-presence).
3. **Unworn / Standby Throttling Trap (hardware notes, hardware notes `[Verified on Frame]`):**
   - When the headset is unworn (`vrcmd --stats` `activity_level != 1`), SteamVR throttles panel apps regardless of what they draw: a local canvas ran at ~58 fps for ~6 s, then 28 fps, then ~15 fps in standby (`power.pauseCompositorOnStandby = 1`). Even after `vrcmd --handlewakeup`, panels hit 137–144 fps for ~2 s then drop to ~36 fps.
   - OpenXR sessions stay hidden in standby (`vrserver` renders 1 frame and stops) unless woken with synthetic worn proximity + compositor awake.
   - All capture FPS / latency benchmarks **must** be taken either while wearing the headset or under synthetic worn proximity.

---

## 2. Complete Window Capture Feasibility Matrix (Strict No-Root on `steamos`)

### 2.1 Summary Comparison Matrix

| # | Capture Path | No Root? | Per-Window? | Supported Window Types | Zero-Copy GPU? | Verdict & Status |
|---|---|---|---|---|---|---|
| **A** | **X11/XWayland Window Grab** (`XComposite` + `MIT-SHM` or `ffmpeg -f x11grab -window_id <id> -i :<disp>`) | **Yes** | **Yes** | XWayland apps on `:0` & `:1`: Chromium, Firefox, Electron (T3 Code), Konsole, nested Plasma desktop (1 whole panel), GL/ANGLE/SW/WPF/DXVK | CPU copy (`XShmGetImage` ~1–2 ms) | **WORKS TODAY `[Verified on Frame]`**. Fails (black) on Vulkan games using `VkLayer_FROG_gamescope_wsi`; misses pure Wayland & Lepton Android apps. |
| **B** | **X11 `XComposite` + `DRI3` DMA-BUF** (`xcb_composite_name_window_pixmap` + `xcb_dri3_buffer_from_pixmap`) | **Yes** | **Yes** | Same XWayland windows as (A) | **Yes** (DMA-BUF → Vulkan → `iris`) | **PROMISING ZERO-COPY UPGRADE `[Needs Probe]`**. Eliminates CPU pixel copy on XWayland windows if XWayland exposes DRI3 pixmap fds on `:0`/`:1`. |
| **C** | **OpenVR `IVROverlayView_003::AcquireOverlayView`** | **Yes** | **Yes** | *Potentially ALL panels*: X11, Vulkan WSI, native Wayland, Lepton Android, Steam UI | **Yes** (`VkImage` on shared Vulkan device) | **HIGHEST-LEVERAGE UNKNOWN `[Needs Probe]`**. Proven no-root on `system.HeadsetView` (`framecorder/src/headset_view.rs`), but SteamVR enforces `IsViewingPermitted()` and may return error `12` (`PermissionDenied`) on `valve.steam.desktopgame.*`. |
| **D** | **PipeWire Per-App Audio Capture** (`libpipewire` / `target.object` / monitor ports) | **Yes** | **Yes** (Audio) | Any Linux/XWayland/Wayland/Flatpak/Lepton audio stream in user PipeWire graph | N/A (PCM) | **WORKS `[Web/Upstream + PipeWire verified on Frame]`**. Isolates shared window audio cleanly from voice chat & lobby SFX. Must handle PipeWire restarts. |
| **E** | **Lepton Android Capture** (loopback ADB `127.0.0.1:5555+N` or `podman exec` + `scrcpy-server`) | **Yes** | **Yes** (Android) | Individual Lepton Android 2D panels (`lepton-steamlaunch-<id>`) | On-container HW encode | **VIABLE WORKAROUND `[Verified ADB/podman on Frame]`**. Only needed if (C) denies Lepton overlays and user wants Android app sharing. |
| **F** | **Lobby-Owned Embedded Browser / Sub-Compositor** (CEF/WebView or private XWayland/Wayland sub-compositor) | **Yes** | **Yes** | Any web app or app launched from inside our VR lobby | **Yes** (direct Vulkan texture / DMA-BUF) | **GUARANTEED FALLBACK & BEST INTERACTIVE UX**. 100% reliable video+audio+shared cursor/laser input, zero gamescope/WSI edge cases. |
| **G** | **Gamescope PipeWire Video Source** (`gamescope` `Video/Source` node via `libpipewire`) | **Yes** | **No** | Single composited flat layer from gamescope | Yes (SPA DMA-BUF) | **UNSUITABLE FOR MULTI-PANEL PICKING**. Exposes one stream, not per-`PerAppId` selectable streams (`gamescope/src/pipewire.cpp`). |
| **H** | **`xdg-desktop-portal` Screencast + PipeWire** | **Yes** | Nested Plasma only | Windows inside `steamos-nested-desktop` (`kwin_wayland` on `nested_plasma` bus) | Yes | **IMPOSSIBLE in Game Mode (gamescope)** — gamescope has no portal backend. Only reachable inside the nested Plasma desktop panel with KDE picker UI. |
| **I** | **Wayland `zwlr_screencopy` / `ext-image-copy-capture` / `gamescopectl screenshot`** | **Yes** | **No** | Single flat layer PNG (`gamescopectl` only) | No | **UNSUITABLE / ABSENT**. Gamescope does not expose per-window Wayland screencopy; `gamescopectl screenshot` is slow file I/O and captured wrong layer (Lepton instead of T3 Code, hardware notes). |
| **J** | **`v4l2loopback` `/dev/video99`** (`steamvr-v4l2cam.service`) | **Yes** | **No** | Full single-eye undistorted `system.HeadsetView` (1920×1080 RGB24 @ ~70 fps) | No (CPU RGB24) | **REJECTED — WRONG UX + PRIVACY LEAK `[Verified on Frame]`**. Moves with head, includes SteamVR UI, and **leaks live room passthrough camera pixels** on SteamOS 0.5.6+. |
| **K** | **KMS/DRM Scanout (`framecorder-grab` style)** | **NO** (`CAP_SYS_ADMIN`) | **No** | Full stereo lens-warped panel scanout | Yes | **IMPOSSIBLE WITHOUT ROOT** (`framecorder/docs/how-it-works.md:30–35`). |

### 2.2 Deep Dive Into Viable Capture Paths

#### Path A & B: XWayland Window Capture (`:0` / `:1`) — Hardware-Verified Baseline + Zero-Copy Upgrade
- **What is already proven on Steam Frame:**
  - Capturing the root window on `:0` or `:1` returns **solid black** under gamescope.
  - Capturing a specific redirected window ID succeeds at 30–60 fps:
    ```sh
    DISPLAY=:0 ffmpeg -hide_banner -loglevel error -nostdin \
      -f x11grab -framerate 30 -window_id <win_id> -i :0 \
      -vf "scale=-2:'trunc(min(720,ih)/2)*2',format=yuv420p" \
      -c:v libx264 -preset ultrafast -tune zerolatency ...
    ```
  - Verified working on: Chromium panels (`:0` and `:1`), T3 Code Electron AppImage (`:0`, 1920×1080 via `xwd -id`), nested KDE Plasma compositor (`kwin_wayland`, window `62914560` on `:0`, 1920×1080 nonblank PNG `1,209,980` bytes on SteamOS 0.5.6 `20261015.6141207`), and WPF/DXVK Proton windows (hardware notes).
- **Why NOT shell out to `ffmpeg -f x11grab` in our lobby:**
  - Stock `ffmpeg` cannot use the hardware encoder (SIGSEGV, Section 3.3), and `libx264` burns 70%–170% CPU (hardware notes, hardware notes).
  - Instead, our native app should capture directly in-process via `libxcb`:
    1. **Attempt zero-copy DRI3 first (`[Needs Probe]`):**
       - `xcb_composite_query_version` + `xcb_composite_name_window_pixmap(conn, win_id, pixmap_id)` (gamescope already redirects top-level XWayland windows, so no destructive `RedirectSubwindows` needed).
       - `xcb_dri3_buffers_from_pixmap` (DRI3 v1.2, returns modifier + stride + DMA-BUF fd) or `xcb_dri3_buffer_from_pixmap` (DRI3 v1.0).
       - Import the DMA-BUF fd straight into our Vulkan device via `VK_EXT_external_memory_dma_buf` + `VK_EXT_image_drm_format_modifier` (identical to `framecorder/src/gpu.rs:344–430`) — **zero CPU copies**, usable both as a textured 3D screen in our OpenXR scene AND as input to a ~0.5 ms Vulkan compute RGB→NV12 shader feeding Qualcomm `iris` `/dev/video-enc0`!
       - Use `XDamage` (`xcb_damage_create` + `XDamageReportNonEmpty`) to encode/upload **only when the window actually updates** (huge battery/bandwidth win on static browser/code windows!).
    2. **Guaranteed fallback (`XShmGetImage` / `MIT-SHM`):**
       - If DRI3 `buffer_from_pixmap` fails or returns an unimportable modifier, `xcb_shm_get_image` on the named pixmap or window copies BGRA pixels into a shared-memory ring buffer (~1–2 ms at 1080p) → upload to Vulkan staging buffer → GPU compute NV12 → `iris` hardware encoder. Still **zero CPU encoding**.
- **Known Hard Failures of XWayland Capture:**
  1. **Vulkan games/apps on XWayland (`VkLayer_FROG_gamescope_wsi`):** Gamescope injects `VkLayer_FROG_gamescope_wsi` to intercept Vulkan X11 swapchains and push buffers straight to gamescope's Wayland surface, bypassing the XWayland X11 backing pixmap (hardware notes: `xwd` shows Vulkan game windows as black).
  2. **Pure Wayland clients on `gamescope-0`:** Including **Lepton Android 2D panels** (Android HWC talks directly to `gamescope-0` over Wayland) and native Wayland apps launched with `WAYLAND_DISPLAY=gamescope-0`. They have no X11 window on `:0` or `:1` (lab tooling).
  3. **Nested Plasma sub-windows:** Plasma's `kwin_wayland` is one X11 window (`app_id=0`) on `:0`. Capturing it shares the entire 1280×800 desktop unless we either connect to Plasma's private `DISPLAY=:2` (XWayland inside KWin) or `nested_plasma` portal.

#### Path C: OpenVR `IVROverlayView_003::AcquireOverlayView` — Potential Universal Zero-Copy Holy Grail `[Needs Probe]`
- **Proven Mechanics on Steam Frame (`framecorder/src/headset_view.rs:1–212` `[Verified on Frame]`):**
  - Connects to `/opt/steamvr/bin/linuxarm64/libopenvr_api.so` as `VRApplication_Background` (`3`) — **no root required, does not disturb active OpenXR scene apps**.
  - Queries required Vulkan extensions via `IVRCompositor_029` (slot 41 instance extensions, slot 42 device extensions) and creates (or shares our OpenXR app's!) Vulkan instance/device/queue.
  - Resolves overlay handle via `IVROverlay_028::FindOverlay(key, &handle)` (slot 0).
  - Calls `IVROverlayView_003` (C++ header `ValveSoftware/openvr` `openvr.h`):
    - Slot 0: `AcquireOverlayView(VROverlayHandle_t handle, VRNativeDevice_t *nativeDev, VROverlayView_t *view, uint32_t size)` (`DEVICE_VULKAN = 1`)
    - Slot 1: `ReleaseOverlayView(VROverlayView_t *view)`
    - Slot 2: `PostOverlayEvent(VROverlayHandle_t handle, const VREvent_t *ev)`
    - Slot 3: `IsViewingPermitted(VROverlayHandle_t handle) -> bool`
  - On success, `view.texture.handle` points to `VRVulkanTextureData_t` containing a native `VkImage` on our Vulkan device, its `width`/`height`/`format`/`sample_count`, and UV `VRTextureBounds_t`.
  - **Why this could be revolutionary:** Every single Steam Frame panel — XWayland, Vulkan WSI flat games, native Wayland apps, Lepton Android panels, and Steam UI — is composited by gamescope into a `valve.steam.desktopgame.<appid>` SteamVR overlay. If SteamVR allows `AcquireOverlayView` on those overlays, **one single zero-copy Vulkan code path captures every floating window type on the headset with zero root and zero CPU copy!**
- **Why it is uncertain (and must be probed first):**
  - OpenVR explicitly defines `IsViewingPermitted(handle)` as a security gate to stop arbitrary background processes from scraping sensitive desktop/dashboard overlays.
  - On `valve.steam.desktopgame.*` overlays, SteamVR already returned `VROverlayError_PermissionDenied` (`12`) to `SetOverlayTransformAbsolute` and `ShowOverlay` (hardware notes).
  - `system.HeadsetView` is explicitly whitelisted by SteamVR for mirror/recording clients (`v4l2cam`, `framecorder`); `valve.steam.desktopgame.*` dashboard tabs may return `IsViewingPermitted() == false` and error `12` on `AcquireOverlayView`.
  - **Probe 1 (Section 6) settles this definitively in <5 seconds.**

#### Path D: Per-Window Isolated Audio Capture via PipeWire `[Works Without Root]`
- PipeWire runs per-user in `/run/user/1000/pipewire-0`; unprivileged processes have full graph inspection & link control (already proven by `framecorder/src/audio.rs` using `pipewire = "0.10"`).
- Unlike recording `@DEFAULT_MONITOR@` (which mixes lobby SFX + remote friend's voice chat → terrible feedback/echo!), capturing a **single window's audio** works by:
  1. Starting from the selected window's `pid` (from `GAMESCOPE_FOCUSABLE_WINDOWS` triple or `_NET_WM_PID`), walking its **process tree** via `/proc/<pid>/task/*/children` (crucial because Chromium/Electron/Firefox emit audio from a child utility/audio subprocess, NOT the main browser window PID!).
  2. Watching the PipeWire registry (`pw_registry`) for nodes with `media.class == "Stream/Output/Audio"` whose `application.process.id` matches any PID in that process tree (or matching `pipewire.access.portal.app_id` / Flatpak cgroup / Lepton container PID namespace for Android apps).
  3. Opening a `pw_stream` capture node targeting that stream's `object.serial` (`target.object`) or linking the target stream's `output_FL`/`output_FR` monitor ports directly to our capture stream (`pw-link` / `PW_TYPE_INTERFACE_Link`).
  4. Streaming this isolated stereo audio as a **second independent Opus WebRTC track** (Section 4.1) so the remote friend gets clean window audio with independent volume control and zero voice-echo loop.
- **Mandatory Steam Frame resilience pattern (`framecorder/src/audio.rs:88–112` `[Verified on Frame]`):** PipeWire occasionally restarts on Steam Frame (e.g., when launching a game), silently silencing old connections. Attach a `core.error` listener for `PW_ID_CORE` and stream `StreamState::Error` handler with a 1-second reconnect timer.

#### Path E: Lepton Android Panel Capture Fallback `[Verified ADB/podman on Frame]`
- Each Lepton instance runs in its own rootless podman container `lepton-steamlaunch-<id>` with its own loopback ADB port (`5555`, `5556`, `5557`…) discoverable via `podman ps --format '{{.Names}} {{.Labels.adb_port}}'` (hardware notes, hardware notes).
- Note that `adb` binary is **not** preinstalled on SteamOS (hardware notes), **but** `podman` IS preinstalled, and `podman exec <container> /system/bin/sh -c '...'` executes directly inside Android without ADB (hardware notes).
- If `IVROverlayView` denies Lepton overlays and Android panel sharing is desired, our lobby can push/run a tiny `scrcpy-server` JAR inside the target Lepton container via `podman exec` / loopback ADB protocol (talking directly to Android's SurfaceFlinger/MediaCodec) to get a hardware-encoded H.264 stream of just that Android panel.

#### Path F: Lobby-Owned Browser / App Launcher Fallback (Guaranteed UX)
- For situations where a window cannot be captured cleanly (Vulkan WSI game, DRM/protected surface, nested Plasma sub-window) OR when users want **interactive co-browsing** (shared cursor/laser without hitting the Steam button to leave the VR lobby):
  - Embed a headless/offscreen **CEF / Chromium** instance (or launch an app into a lobby-owned Wayland sub-compositor / private Xvfb/XWayland) whose frames land directly in our lobby's Vulkan texture + dedicated PipeWire virtual audio sink.
  - Also note: for existing XWayland panels that *are* focused, our lobby can optionally forward VR laser clicks/scrolls/keys via gamescope's EIS socket `/run/user/1000/gamescope-0-ei` (`libei.so.1`, `ui/lab tooling), remembering two verified limits (hardware notes):
    - EIS only reaches `GAMESCOPE_FOCUSED_WINDOW` (focus only moves via SteamVR laser/overlay events, not X11 focus or `gamescopectl`).
    - Keyboard bursts must be paced **≥8 ms apart** or keys arrive out of order (lab tooling).
    - Coordinates map through display-fit scaling: `s = min(root_w / win_w, root_h / win_h)` (lab tooling, e.g., a 1920×1080 window on 1280×720 `:1` takes 2/3-scaled pointer coords).

---

## 3. Hardware Video Codecs & WebRTC Interoperability (Snapdragon 8 Gen 3 ↔ Windows Chrome)

### 3.1 Steam Frame Video Hardware Inventory `[Verified on Frame + Web / Upstream]`

| Hardware Block | Linux Interface / Device | Capabilities on SM8650 (Snapdragon 8 Gen 3, Kernel 6.18) | Verified Status on Steam Frame |
|---|---|---|---|
| **Qualcomm Iris VPU — Decoder** | V4L2 stateful M2M: `/dev/video22` (`iris_decoder`, `platform:iris_bus`, HFI Gen2) | **H.264 (AVC), HEVC (H.265), VP9** core-supported. **AV1 stateful decode (`V4L2_PIX_FMT_AV1`)** added in Linux 6.18–6.19 upstream patch series (v5/v6 by Deepa Guthyappa Madivalara, Qualcomm; Gen2+ only). | **H.264 & HEVC Verified Working** (hardware notes: stock `ffmpeg h264_v4l2m2m` decoded 150 frames of 1080p in **0.128 s = 0.85 ms/frame**; 0.242 s with RGBA conversion; 1080p HEVC 60/180 frames exit 0). **VP9 & AV1: `[Needs Probe]`**. |
| **Qualcomm Iris VPU — Encoder** | V4L2 stateful M2M: `/dev/video23` (symlink `/dev/video-enc0`, card `iris_encoder`, driver `iris_driver`, mplane mode) | **H.264 (AVC) and HEVC (H.265) ONLY.** **NO hardware VP9 encoder. NO hardware AV1 encoder.** | **H.264 & HEVC Verified Working via Direct V4L2** (`framecorder/src/encoder.rs`: 1080p72–90 HEVC/H.264, **0% CPU/GPU encode cost**, ~0.6 ms GPU for NV12 shader at 500 MHz, ~5–7% of 1 core total CPU, ~10 MB RAM). |
| **Adreno 750 GPU (Mesa Turnip)** | Vulkan 1.4 (`VK_EXT_external_memory_dma_buf`, `VK_EXT_image_drm_format_modifier`, `VK_EXT_global_priority`, `VK_KHR_sampler_ycbcr_conversion`) | Compute RGB↔NV12 conversion, UBWC zero-copy import, DMABUF export to `iris`. **NO `VK_KHR_video_decode_queue` or `VK_KHR_video_encode_queue`** in Mesa Turnip (2025–2026). | DMABUF export/import + Vulkan compute NV12 **Verified Working** (`framecorder/src/gpu.rs`). `VK_KHR_sampler_ycbcr_conversion` & absence of `VK_KHR_video_*`: **`[Needs Probe]`**. |
| **Snapdragon 8 Gen 3 CPU (8 cores)** | Software fallback (`libx264`, `OpenH264`, `dav1d`, `libvpx`) | 8-core ARMv9 (Cortex-X4/A720/A520) | **Software H.264 encode is expensive:** `libx264 ultrafast zerolatency` costs ~70% of 1 core at 720p30 and **~170% (1.7 of 8 cores)** at 1080p60 (hardware notes); Stream Frame's `libx264 crf 23` at 1080p20 cost **150–170% CPU (~20% of total SoC)** + 144 MB RAM (hardware notes). **Software H.264 decode in Chromium XR:** 4–6.4 ms/frame at 1920×1290 @ 9.4 Mbit/s (hardware notes). |

### 3.2 Exact `qcom/iris` V4L2 Mplane Encoder Protocol (Battle-Tested on Steam Frame)

Derived from the reference `framecorder` implementation (`src/encoder.rs`, `src/live.rs`):

1. **Device Open & Queue Types:**
   - Open `/dev/video-enc0` (fallback: scan `/sys/class/video4linux/*/name` for `"encoder"` → `/dev/video23`) with `O_RDWR | O_NONBLOCK | O_CLOEXEC`.
   - Coded bitstream output queue: `V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE = 9`, `V4L2_MEMORY_MMAP = 1`, `4` buffers.
   - Raw NV12 frame input queue: `V4L2_BUF_TYPE_VIDEO_OUTPUT_MPLANE = 10`, `V4L2_MEMORY_DMABUF = 4` (directly consumes Vulkan-allocated `VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT` buffers — zero CPU copy).
2. **Mandatory Format Negotiation Order:**
   - **Set `CAPTURE_MPLANE` coded format FIRST** (`pixelformat = "H264"` or `"HEVC"`, `field = V4L2_FIELD_NONE (1)`, `num_planes = 1`) — the raw input queue's stride/alignment constraints depend on the coded format (`encoder.rs:248–258`).
   - **Set `OUTPUT_MPLANE` raw format SECOND:** `pixelformat = "NV12"`, `num_planes = 1`, `colorspace = REC709 (3)`, `ycbcr_enc = YCBCR_ENC_709 (2)`, `quantization = LIM_RANGE (2)`, `xfer_func = XFER_FUNC_709 (1)`.
3. **Critical NV12 Memory Layout & Crop Quirk (`encoder.rs:274–289`):**
   - `iris` pads raw dimensions upward to macroblock multiples. If `(got_w, got_h) != (req_w, req_h)`, **must** call `VIDIOC_S_SELECTION` with `target = V4L2_SEL_TGT_CROP (0)` (trying `BUF_TYPE_OUTPUT = 10` first, falling back to `BUF_TYPE_OUTPUT_SINGLE = 2` since some drivers require single-planar type for selection).
   - **Luma-to-chroma plane offset is 32-row aligned:**
     ```rust
     let uv_offset = y_stride * got_h.next_multiple_of(32);
     let expected_size = uv_offset + y_stride * (got_h / 2).next_multiple_of(16);
     ```
     Writing UV rows immediately at `y_stride * got_h` without 32-row alignment will produce corrupted/green-shifted chroma on non-32-multiple heights (like 1080 → padded to 1088!).
4. **Framerate & Key V4L2 Controls (`CID_CODEC_BASE = 0x0099_0900`):**
   - Set `VIDIOC_S_PARM` (`timeperframe = 1/fps`) on both queues.
   - `V4L2_CID_MPEG_VIDEO_B_FRAMES (+202) = 0` — **mandatory for WebRTC** (zero reordering delay).
   - `V4L2_CID_MPEG_VIDEO_GOP_SIZE (+203)` — e.g., `fps * 2` (or longer for screen share, relying on RTCP PLI for recovery).
   - `V4L2_CID_MPEG_VIDEO_HEADER_MODE (+216) = 0` (`SEPARATE`) in `framecorder`, **CRITICAL WEBRTC GOTCHA (`live.rs:58–62`)**: with `HEADER_MODE = 0`, `iris` emits SPS/PPS (or VPS/SPS/PPS) **only once on the very first encoded packet and NEVER repeats them in-band**! For WebRTC:
     - Probe `V4L2_CID_MPEG_VIDEO_PREPEND_SPSPPS_TO_IDR` (and `HEADER_MODE = 1` `JOINED_WITH_1ST_FRAME`) in Probe 4.
     - **Regardless**, implement `framecorder/src/live.rs`'s defensive pattern: parse and cache parameter-set NALUs (H.264 NAL types 7 SPS / 8 PPS; HEVC NAL types 32 VPS / 33 SPS / 34 PPS) from the first output packet, and prepend them in-band before every IDR keyframe sent to the RTP packetizer!
   - **On-Demand Keyframe (RTCP PLI / FIR):** `VIDIOC_S_CTRL` with `V4L2_CID_MPEG_VIDEO_FORCE_KEY_FRAME (+229) = 1` (verified working in `encoder.rs:437–439` and `live.rs:212`).
   - **Rate Control & Congestion Adaptation (WebRTC GCC/TWCC):**
     - `V4L2_CID_MPEG_VIDEO_FRAME_RC_ENABLE (+215) = 1`
     - `V4L2_CID_MPEG_VIDEO_BITRATE_MODE (+206)`: `0` = VBR (verified working in `encoder.rs:341`), `1` = CBR (**[Needs Probe]** — preferred for smooth WebRTC pacing if `iris` accepts it without overshoot).
     - `V4L2_CID_MPEG_VIDEO_BITRATE (+207)` & `V4L2_CID_MPEG_VIDEO_BITRATE_PEAK (+208)` (capped at `min(bitrate * 3/2, 245_000_000)` in `encoder.rs:179`). Test dynamic mid-stream `VIDIOC_S_CTRL(CID_BITRATE)` updates in Probe 4.
   - **Profiles & Levels:**
     - H.264: `CID_H264_PROFILE (+363)` — `4` = High (verified working in `encoder.rs:326`), `1` = Constrained Baseline (**[Needs Probe]**); `CID_H264_LEVEL (+359)` (`12` = 4.1, `13` = 4.2, `14` = 5.0, `15` = 5.1, `16` = 5.2).
     - HEVC: `CID_HEVC_PROFILE (+615) = 0` (Main), `CID_HEVC_TIER (+618)` (`0` Main / `1` High), `CID_HEVC_LEVEL (+616)` (`4` = L4, `6` = L4.1, `7` = L5, `8` = L5.1).
5. **Clean Drain & Kernel Oops Prevention (`[Web / Upstream]` + `encoder.rs:514–536`):**
   - Upstream `qcom/iris` has documented kernel oops / use-after-free bugs when sessions are rapidly opened/closed or torn down mid-stream / during Dynamic Resolution Changes (DRC): specifically list-poison corruption inside `iris_close` → `v4l2_ctrl_handler_free` and `fmt_src` UAF (addressed by mainline patches `8fc707d13df5` *"media: iris: remove v4l2_m2m_ioctl_{de,en}coder_cmd API usage during STOP handling"* and `3d9593ad1a58` *"media: iris: fix use-after-free of fmt_src during MBPF check"*).
   - **Defensive engineering rules:**
     - Never rapidly spawn/destroy V4L2 encoder/decoder fds on window resize or brief pauses — reuse a single pooled session per stream or scale/letterbox inside the Vulkan compute shader to a stable encoder resolution (e.g., 1920×1080 or 1280×720).
     - Always stop cleanly: send `VIDIOC_ENCODER_CMD` (`V4L2_ENC_CMD_STOP = 1`), poll until `V4L2_BUF_FLAG_LAST (0x0010_0000)` or `EPIPE` (bounded 3 s timeout), then `VIDIOC_STREAMOFF` on both queues before unmapping and closing the fd.
     - Drop packets flagged with `V4L2_BUF_FLAG_ERROR (0x40)` (`encoder.rs:497`).

### 3.3 WebRTC Codec Interoperability Matrix (Steam Frame ↔ Windows Chrome 2025–2026)

| Codec & SDP Parameters | Frame HW Encode (`/dev/video23`) | Frame HW Decode (`/dev/video22`) | Windows Chrome (2025–2026) | Recommendation |
|---|---|---|---|---|
| **H.264 High (`profile-level-id=64002a` / `64001f`, `packetization-mode=1`, `bf=0`)** | **Yes (`iris`, verified)** | **Yes (`iris`, <1 ms/frame)** | HW decode via `D3D11VideoDecoder` (DXVA/MediaFoundation) on NVIDIA/AMD/Intel; HW encode via `MFVideoEncoder` (NVENC/AMF/QSV); SW fallback `FFmpeg` (decode) / `OpenH264` (encode) | **PRIMARY #1 CHOICE (Preferred).** 15–25% better sharpness on crisp desktop text than Baseline (8×8 transform + CABAC), zero CPU cost on Frame, universal Windows Chrome HW decode. |
| **H.264 Constrained Baseline (`profile-level-id=42e028` / `42e01f`, `packetization-mode=1`)** | **Yes (`iris` — `[Needs Probe]` for profile=1)** | **Yes (`iris`)** | 100% universal across every browser, GPU, and `OpenH264` SW encoder | **MANDATORY FALLBACK #1B.** Always advertise alongside High in SDP so any Windows machine or fallback encoder negotiates cleanly. |
| **HEVC / H.265 (`profile-id=1` Main, RFC 7798)** | **Yes (`iris`, verified)** | **Yes (`iris`, verified)** | **Native WebRTC default-on since Chrome 136 (2025)** — **STRICTLY HARDWARE-ONLY** (no software decoder/encoder in Chrome; requires GPU HW support + Windows **HEVC Video Extensions** via D3D11VA; e.g. older Intel UHD 9BC4 laptops lack `hevc_qsv` encode even though their NVIDIA GPU has NVENC HEVC) | **OPTIONAL UPGRADE #2.** Offer in SDP above/alongside H.264 if high-DPI 1080p/1440p screen-share bitrate efficiency is wanted, but **never** make HEVC mandatory; always fall back to H.264 seamlessly. |
| **VP9** | **NO** (SW only — prohibitive CPU/battery cost on Frame) | **Yes (`iris` — `[Needs Probe]`)** | Full HW/SW support | **DO NOT USE for Frame → Chrome.** Viable receive-only fallback (Chrome → Frame) if Chrome refuses H.264 encode. |
| **AV1** | **NO** (SW only — impossible in VR thermal budget) | **Maybe** (`qcom/iris` Linux 6.18–6.19 patch — `[Needs Probe]`) | HW on RTX 40/RX 7000/Arc; SW `libaom`/`dav1d` otherwise | **DO NOT USE for Frame → Chrome.** |

**Additional Windows Chrome WebRTC Interop Notes (`[Web / Upstream]`):**
- **AUD NALUs & packetization:** Always advertise `packetization-mode=1` (FU-A fragmentation for NALUs > MTU). Watch Chrome H.264 packet-buffer quirks around Access Unit Delimiter (AUD) NALUs under packet loss — verify with `chrome://webrtc-internals` (`codecImplementationName` should show `ExternalDecoder` / `D3D11VideoDecoder` rather than `FFmpegVideoDecoder`).
- **Frame-side zero-copy receive path (Windows Chrome → Frame 3D quad):** Feed inbound RTP-depacketized H.264 Annex-B access units into `/dev/video22` (`iris_decoder`) via direct V4L2 stateful mplane decode (or `libavcodec` `h264_v4l2m2m` if zero-copy isn't needed — already proven 0.85 ms/frame decode!). Export decoded NV12 capture buffers via `VIDIOC_EXPBUF` as DMA-BUF fds and sample them directly on our OpenXR 3D quad in Vulkan using `VK_EXT_external_memory_dma_buf` + `VK_KHR_sampler_ycbcr_conversion` (`VK_FORMAT_G8_B8R8_2PLANE_420_UNORM`).
- **Recommended WebRTC Library for Our Native ARM64 OpenXR Lobby:**
  - **Rust stack:** `str0m` or `webrtc-rs` (pure Rust ICE/DTLS/SRTP/RTP/RTCP/TWCC) + direct `v4l2r` `iris` encoder/decoder (reusing `framecorder/src/encoder.rs`'s MIT-licensed ioctl architecture) + `libopus` (`audiopus`/`opus`) + `pipewire` (`pipewire-rs`).
  - **C++ stack:** `libdatachannel` (lightweight ICE/DTLS/SRTP/RTP with bring-your-own-encoder H.264/HEVC RTP packetizers) or full Google `libwebrtc` with custom `webrtc::VideoEncoderFactory` / `webrtc::VideoDecoderFactory` wrapping `qcom/iris` V4L2.

---

## 4. Real-Time Voice Chat Codecs & Steam Frame Audio Stack

### 4.1 Voice Codec Recommendation: Software NEON-Optimized `libopus`

- **Verdict:** **Software NEON `libopus` is strictly superior to any hardware DSP offload** and is the mandatory-to-implement (MTI) WebRTC audio codec (zero transcoding with Windows Chrome).
- **CPU & Power Budget on Snapdragon 8 Gen 3 (ARMv9 AArch64 NEON/ASIMD) `[Web / Upstream + Local Reference]`:**
  - At 48 kHz, 20 ms frame size (960 samples/channel), `complexity = 5`, with AArch64 NEON intrinsics enabled (optimizing SILK NSQ and CELT MDCT/FFT hot loops):
    - **Encode:** ~0.3–0.8 ms per 20 ms frame (~1.5%–4% of a single core at worst; closer to ~0.2–0.5 ms = **<1–2% of ONE core** on Snapdragon 8 Gen 3's Cortex-X4/A720/A520 cores, or **<0.25% of total 8-core SoC**).
    - **Decode:** ~0.1–0.3 ms per 20 ms frame (**<1% of ONE core**).
    - Lowering `complexity` from `10` to `3–5` cuts CPU >50% with negligible speech quality loss.
    - *Local ARM64 DSP sanity check:* A much heavier stereo 48 kHz phase-vocoder (`signalsmith-stretch`) ran at **~145× realtime (~0.7% of one core)** on ARM64.
  - **Why NOT Qualcomm Hexagon/ADSP hardware audio offload:** Not exposed to unprivileged Linux user-space PipeWire apps, adds driver/IPC latency and maintenance risk, lacks WebRTC Opus FEC/DTX integration, and would save <0.25% CPU.
- **Recommended Dual-Track Opus Settings:**

| Parameter | Track 1: Real-Time Voice Chat | Track 2: Shared Window Audio (Isolated) |
|---|---|---|
| Sample rate & channels | **48 kHz Mono** | **48 kHz Stereo** |
| Frame duration | **20 ms** (sweet spot; 2.5–5 ms multiplies per-frame overhead 4–8×) | **20 ms** |
| Application mode | `OPUS_APPLICATION_VOIP` | `OPUS_APPLICATION_AUDIO` |
| Bitrate | **32–48 kbps VBR** (fullband speech; scales cleanly down to 24 kbps on lossy Wi-Fi) | **96–128 kbps VBR** |
| Complexity | `5` (range 3–5) | `5` |
| In-band FEC | **ON** (`OPUS_SET_INBAND_FEC(1)` + dynamic `OPUS_SET_PACKET_LOSS_PERC` from RTCP RR) | **ON** |
| DTX (Discontinuous Transmission) | **ON** (`OPUS_SET_DTX(1)` — cuts idle Wi-Fi packets & battery) | **OFF** (avoids chopping quiet music/UI tails) |
| PLC (Packet Loss Concealment) | Built-in Opus PLC on missing sequence numbers | Built-in Opus PLC |
| SDP `fmtp` | `minptime=10;useinbandfec=1;usedtx=1` | `stereo=1;sprop-stereo=1;minptime=10;useinbandfec=1` |

### 4.2 Steam Frame Acoustics, PipeWire AEC/NS & Critical Platform Traps

1. **Physical Audio Hardware (`[Web / Upstream]`):**
   - **Speakers:** Dual opposed speaker drivers per ear integrated into the headstrap (vibration-canceling, open near-field design — audio radiates near the ears and inevitably couples acoustically into the microphones).
   - **Microphones:** Built-in dual-microphone array for voice chat and spatial communication.
2. **SteamOS Default PipeWire Echo Cancellation & Noise Suppression (`[Web / Upstream]`):**
   - Because of the open speakers + nearby mic array, Steam Frame runs **system-wide PipeWire echo cancellation and noise suppression by default** via `libpipewire-module-filter-chain` / `libpipewire-module-echo-cancel` (`libspa-aec-webrtc`, internal node `echo_cancel_fallback`, PipeWire property `steamos.filters.echo-cancellation`).
   - Early SteamOS Frame builds forced these filters on unconditionally (causing aggressive gating/compression of whispers in VRChat and dulling external headphone audio), requiring users to override them in `~/.config/pipewire/pipewire.conf.d/` (`steamos.filters.echo-cancellation = false`).
   - Starting in **SteamOS 0.5.7** (with matching Steam Client Betas), Valve added **native headset UI settings toggles** to selectively enable/disable echo cancellation and noise suppression.
3. **Five Concrete Steam Frame Audio Pitfalls & Mitigations:**
   - **Pitfall 1 — "Double AEC" Distortion:** If our VR lobby unconditionally enables WebRTC APM AEC + NS on top of SteamOS's already-active PipeWire AEC/NS chain, double nonlinear processing causes pumping, clipped consonants, robotic artifacts, and lost quiet speech.
     - *Mitigation:* At startup (and on PipeWire graph change), inspect the active PipeWire default source & filter-chain nodes (`pw-dump` / `pw_registry`).
       - **If SteamOS system AEC is active on the default source:** Do **NOT** stack a second AEC or heavy NS; pass captured 48 kHz F32LE PCM cleanly into Opus (optional gentle 80 Hz high-pass filter + soft limiter only).
       - **If SteamOS system AEC is disabled/bypassed** (e.g., user toggled it off in SteamOS 0.5.7+) **AND built-in speakers are active** (not closed headphones): Activate in-app **WebRTC Audio Processing Module (`webrtc-audio-processing-2`: AEC3 + NS + AGC2)**, feeding our lobby's exact mixed playback render buffer (friend's voice + shared window audio + lobby audio) as the far-end reverse-stream reference.
   - **Pitfall 2 — External USB-C DAC / Audio Sink Routing Bug (`[Web / Upstream]`):** On SteamOS Frame builds, when an app opens the microphone while an external USB-C audio adapter/DAC is the active playback sink, PipeWire's `echo_cancel_fallback` smart filter can erroneously hijack/retarget the output sink, breaking active playback streams (including `vrlink` audio) until `systemctl --user restart wireplumber.service`.
     - *Mitigation:* Document clearly for users, avoid holding the mic capture stream open when muted/not in a voice room, and monitor PipeWire node/link state to surface a clear warning if playback disconnects.
   - **Pitfall 3 — Unworn Headset Hardware Mic Auto-Mute (`framecorder/README.md:45`, `docs/how-it-works.md:107` `[Verified on Frame]`):**
     - The Steam Frame automatically mutes its built-in microphone whenever the proximity sensor reports unworn. Desk tests without synthetic worn proximity will record digital silence — do **not** misdiagnose this as a PipeWire capture bug!
   - **Pitfall 4 — Spontaneous PipeWire Restarts (`framecorder/src/audio.rs:88–112` `[Verified on Frame]`):**
     - Starting games/apps on the Frame can trigger a PipeWire restart, causing existing audio streams to go permanently silent unless the client explicitly catches `PW_ID_CORE` disconnect / `StreamState::Error` and reconnects on a timer.
   - **Pitfall 5 — Missing System `rnnoise` Package (`[Verified on Frame]`):**
     - SteamOS repos do **not** package `rnnoise` (Easy Effects on Frame had to build with `-DENABLE_RNNOISE=OFF`). In contrast, `webrtc-audio-processing-2` (2.1) builds cleanly on SteamOS aarch64. If neural noise suppression is ever desired in-app, statically vendor `rnnoise` or rely on `webrtc-audio-processing-2`'s built-in NS.

---

## 5. Detailed Record of Rejected, Broken, or Impossible Alternatives

| Alternative | Category | Exact Failure / Evidence |
|---|---|---|
| **Stock `ffmpeg` (`n7.0`) `h264_v4l2m2m` & `hevc_v4l2m2m` Encode** | Video Encode | **BROKEN — SIGSEGV (exit 139) `[Verified on Frame]`** (hardware notes). Negotiates `driver 'iris_driver' on card 'iris_encoder' in mplane mode`, `output=NV12/nv12 capture=H264/none`, then crashes immediately when `[out#0/null] Starting thread...` begins. Reproduces identically on synthetic `testsrc`, NV12 and YUV420P, `-threads 1`, H.264 and HEVC, any muxer. |
| **Stock GStreamer (`1.24.2`) `v4l2h264dec` / `webrtcbin` + `pipewiresrc`** | Video Decode & WebRTC | **BROKEN & INCOMPLETE `[Verified on Frame]`** (hardware notes, hardware notes). `playbin` → `v4l2h264dec` delivers 1 RGBA sample then **SIGSEGV (exit 139)** in both appsink and OpenVR probes. Additionally, SteamOS Frame's GStreamer build ships **without `pipewiresrc`**. |
| **Mesa Turnip Vulkan Video (`VK_KHR_video_encode_queue` / `VK_KHR_video_decode_queue`)** | Video Encode/Decode | **UNSUPPORTED `[Web / Upstream]`**. As of 2026, Mesa Turnip for Adreno 750 does not implement Vulkan Video extensions; Qualcomm video acceleration lives in the separate Iris VPU block, exposed via V4L2 M2M (`/dev/video22`/`23`), not Adreno shader queues. |
| **Software `libx264` / VP9 / AV1 Encoding on Frame** | Video Encode | **PROHIBITIVE CPU/THERMAL COST `[Verified on Frame]`**. Even `libx264 -preset ultrafast -tune zerolatency` consumes ~70% of 1 core at 720p30 and **~170% (1.7 of 8 cores)** at 1080p60 (hardware notes); Stream Frame's `libx264 crf 23` at 1080p20 burned **150–170% CPU + 144 MB RAM** (hardware notes). VP9/AV1 SW encode is far heavier and lacks SM8650 HW encode entirely. |
| **`xdg-desktop-portal` Screencast in Game Mode** | Window Capture | **IMPOSSIBLE IN GAME MODE `[Web / Upstream]`**. Gamescope does not implement an `xdg-desktop-portal` screencast backend; standard Wayland portal screen-sharing only exists inside the nested Plasma desktop (`steamos-nested-desktop` / `kwin_wayland` on `nested_plasma` D-Bus). |
| **`zwlr_screencopy` / `ext-image-copy-capture` / `gamescopectl screenshot`** | Window Capture | **ABSENT / UNSUITABLE `[Verified on Frame + Web]`**. Gamescope does not expose per-window Wayland screencopy protocols. `gamescopectl screenshot <file>` writes PNGs asynchronously to disk (polling `stat -c %s` in lab tooling) and captured the wrong layer (Lepton instead of T3 Code, hardware notes). |
| **`v4l2loopback` `/dev/video99` (`steamvr-v4l2cam.service`)** | Window Capture | **WRONG UX + PRIVACY LEAK `[Verified on Frame]`** (hardware notes, hardware notes, hardware notes). Captures the entire single-eye `system.HeadsetView` mirror (1920×1080 RGB24 @ ~70 fps), moves with head rotation, cannot isolate a panel, and on SteamOS 0.5.6 (`20261022.6153909`, SteamVR 2.18.2) **includes live room passthrough camera pixels behind panels**. |
| **KMS/DRM Scanout Capture (`framecorder-grab` style)** | Window Capture | **IMPOSSIBLE WITHOUT ROOT `[Verified on Frame]`** (`framecorder/docs/how-it-works.md:30–35`). Exporting another process's DRM framebuffer to DMA-BUF requires `CAP_SYS_ADMIN` (root `setcap`), violating the strict no-root constraint, and only captures the full lens-warped stereo panel output. |
| **OpenVR `IVRTrackedCamera_006` Raw Camera Access** | Passthrough / Cutout | **BLOCKED `[Verified on Frame]`** (hardware notes). `HasCamera(0)` returns `true`, but `GetCameraFrameSize` returns error `100` (`OperationFailed`, `0×0`) for all three public frame types, and release returns `101` (`InvalidHandle`). |
| **OpenVR `IVROverlay::ShowOverlay` / `SetOverlayTransformAbsolute` on Gamescope Panels** | Spatial Panel Control | **DENIED `[Verified on Frame]`** (hardware notes). Both return `VROverlayError_PermissionDenied` (`12`) on `valve.steam.desktopgame.*` overlays; `GetOverlayTransformAbsolute` returns `18` (`WrongTransformType`) because type is `5` (`DashboardTab`). |
| **XTest Input Injection on `DISPLAY=:0`** | Remote Input | **IGNORED `[Verified on Frame]`** (hardware notes, hardware notes). `:0` ignores XTest pointer motion; `:1` accepts XTest but clamps to 1280×720. Use gamescope EIS (`/run/user/1000/gamescope-0-ei`, `libei.so.1`) instead. |
| **HEVC as Sole WebRTC Codec** | Video Interop | **FRAGILE ON WINDOWS `[Web / Upstream]`**. Chrome 136+ has zero software fallback for H.265; fails if the friend's Windows PC lacks GPU HEVC HW decode/encode or the Windows HEVC Video Extensions package. |
| **Qualcomm Hexagon/ADSP Audio Offload** | Voice Codec | **INACCESSIBLE & UNNECESSARY**. Unavailable to unprivileged PipeWire user-space apps; NEON `libopus` already costs <1–2% of 1 core. |
| **Unconditional In-App WebRTC AEC on Top of SteamOS PipeWire AEC** | Voice Processing | **AUDIO DEGRADATION `[Web / Upstream]`**. Causes double-AEC pumping and whisper gating when SteamOS's built-in `echo_cancel_fallback` filter chain is active. |

---

## 6. Concrete Read-Only Hardware Probes to Run on a Steam Frame

All probes below require **zero root**, make **zero persistent changes**, and follow the shared-device safety convention (`/tmp/frame-test.lock` when invoking SteamVR/OpenVR). Run these over SSH as user `steamos`.

### Probe 1 — `IVROverlayView_003::IsViewingPermitted` & `AcquireOverlayView` on Floating Panels *(Highest Leverage)*
Run while at least one XWayland panel (e.g. Chromium or Konsole) and optionally a Lepton panel are open:
```sh
# 1a. List active overlays and keys
/opt/steamvr/bin/linuxarm64/vrcmd --overlays

# 1b. Read-only Python probe checking IsViewingPermitted (IVROverlayView_003 slot 3)
python3 - <<'PY'
import ctypes as C, json
H = C.c_uint64
vr = C.CDLL('/opt/steamvr/bin/linuxarm64/libopenvr_api.so')
vr.VR_InitInternal2.argtypes = [C.POINTER(C.c_int), C.c_int, C.c_char_p]
vr.VR_GetGenericInterface.argtypes = [C.c_char_p, C.POINTER(C.c_int)]
vr.VR_GetGenericInterface.restype = C.c_void_p
err = C.c_int()
vr.VR_InitInternal2(C.byref(err), 3, None)  # VRApplication_Background
if err.value:
    raise SystemExit(f"VR_InitInternal2 err={err.value}")
try:
    ov_ptr = vr.VR_GetGenericInterface(b'FnTable:IVROverlay_028', C.byref(err))
    vw_ptr = vr.VR_GetGenericInterface(b'FnTable:IVROverlayView_003', C.byref(err))
    ov = C.cast(ov_ptr, C.POINTER(C.c_void_p))
    vw = C.cast(vw_ptr, C.POINTER(C.c_void_p))
    find_overlay = C.CFUNCTYPE(C.c_int, C.c_char_p, C.POINTER(H))(ov[0])
    is_permitted = C.CFUNCTYPE(C.c_bool, H)(vw[3])
    # Replace/extend keys with actual keys from `vrcmd --overlays`
    for key in [b'system.HeadsetView', b'valve.steam.gamepadui.main', b'valve.steam.desktopgame.0']:
        h = H()
        rc = find_overlay(key, C.byref(h))
        perm = is_permitted(h) if rc == 0 else None
        print(json.dumps({'key': key.decode(), 'find_rc': rc, 'viewing_permitted': perm}))
finally:
    vr.VR_ShutdownInternal()
PY
```
- **Decision Gate:** If `viewing_permitted` is `true` for `valve.steam.desktopgame.<appid>`, follow up with a 30-line Rust Vulkan test (adapting `framecorder/src/headset_view.rs` with `OVERLAY_KEY` replaced by the panel key) to confirm `AcquireOverlayView` returns a valid non-null `VkImage` with live panel pixels!

### Probe 2 — XWayland `XComposite` + `DRI3` (`buffer_from_pixmap`) + Float-in-World Persistence
```sh
# Check X11 extensions on :0 and :1
DISPLAY=:0 xdpyinfo | grep -E 'Composite|DRI3|MIT-SHM|DAMAGE'
DISPLAY=:1 xdpyinfo | grep -E 'Composite|DRI3|MIT-SHM|DAMAGE'

# Enumerate live focusable windows on :0
DISPLAY=:0 xprop -root GAMESCOPE_FOCUSABLE_WINDOWS GAMESCOPE_FOCUSABLE_APPS GAMESCOPE_FOCUSED_WINDOW GAMESCOPE_FOCUS_DISPLAY
```
- Follow up with a small C/Rust `libxcb` probe calling `xcb_composite_name_window_pixmap` + `xcb_dri3_buffers_from_pixmap` on a Chromium window ID both while in Home and while `helloxr` runs with that panel set to **Float in World** (verifies zero-copy DMA-BUF availability and continuous frame updates during OpenXR).

### Probe 3 — Gamescope Wayland Globals & PipeWire Video Nodes
```sh
# Check Wayland protocols exposed on gamescope-0 (confirms absence/presence of screencopy)
XDG_RUNTIME_DIR=/run/user/$(id -u) WAYLAND_DISPLAY=gamescope-0 wayland-info 2>/dev/null \
  | grep -E 'interface:.*(screencopy|capture|gamescope|dmabuf|drm)'

# Inspect gamescope PipeWire video source(s) with 2+ panels open
pw-dump | python3 -c '
import json, sys
for obj in json.load(sys.stdin):
    p = obj.get("info", {}).get("props", {})
    if "Video" in str(p.get("media.class", "")) or "gamescope" in str(p.get("node.name", "")).lower():
        print(json.dumps({"id": obj.get("id"), "props": p}, indent=2))
'
```

### Probe 4 — Qualcomm `iris` V4L2 Decoder (`/dev/video22`) & Encoder (`/dev/video23`) Exact Capabilities
```sh
v4l2-ctl --list-devices
v4l2-ctl -d /dev/video22 --all --list-formats-ext
v4l2-ctl -d /dev/video23 --all --list-formats-ext --list-ctrls-menus
```
- **What to check in the output:**
  1. On `/dev/video22`: Confirm `H264`, `HEVC`, `VP9`, and check whether `AV1 ` / `AV1F` (`V4L2_PIX_FMT_AV1`) is supported in SteamOS's kernel 6.18.
  2. On `/dev/video23`: Confirm `h264_profile` includes `Constrained Baseline` (`1`) in addition to `High` (`4`); confirm `video_bitrate_mode` supports `Constant Bitrate` (`1`); check whether `prepend_spspps_to_idr` or `repeat_sequence_header` exists; check `min`/`max` bitrate bounds and `force_key_frame`.
  3. Check `VIDIOC_EXPBUF` on `/dev/video22` capture buffers for zero-copy Vulkan import.

### Probe 5 — PipeWire Audio Graph, SteamOS AEC Filter Chain & Per-App Stream Nodes
```sh
wpctl status
pw-dump | python3 -c '
import json, sys
for obj in json.load(sys.stdin):
    p = obj.get("info", {}).get("props", {})
    mc = str(p.get("media.class", ""))
    nn = str(p.get("node.name", ""))
    if any(k in mc for k in ("Audio/Source", "Audio/Sink", "Stream/Output/Audio")) or "echo" in nn.lower() or "filter" in nn.lower():
        print(json.dumps({
            "id": obj.get("id"),
            "serial": p.get("object.serial"),
            "media.class": mc,
            "node.name": nn,
            "node.description": p.get("node.description"),
            "app.name": p.get("application.name"),
            "app.pid": p.get("application.process.id"),
            "aec": {k: v for k, v in p.items() if "echo" in k.lower() or "steamos" in k.lower() or "filter" in k.lower()},
        }))
'
```
- **What to check:** Exact node name/properties of SteamOS's AEC source (`echo_cancel_fallback` / `steamos.filters.echo-cancellation`), default mic format/channels/rate, and how a Chromium/Flatpak panel's `Stream/Output/Audio` node maps to its PID tree.

### Probe 6 — Mesa Turnip Adreno 750 Vulkan Extensions
```sh
vulkaninfo 2>/dev/null | grep -E 'deviceName|apiVersion|VK_KHR_sampler_ycbcr_conversion|VK_EXT_external_memory_dma_buf|VK_EXT_image_drm_format_modifier|VK_KHR_video'
```

---

## 7. Open Product Assumptions & Pitfalls to Confirm Before Implementation

1. **Target Floating Window Classes:** Confirm which floating windows are in scope (Chromium/Firefox/Electron/Konsole/Plasma desktop via XWayland vs. Lepton Android 2D panels vs. Steam flat Vulkan games). XWayland apps work today without root; Lepton & Vulkan WSI games depend on Probe 1 (`IVROverlayView`) or require Lepton ADB/`scrcpy` / lobby-owned browser fallbacks.
2. **Local Viewing vs. Shared 3D Lobby Screen & Interaction:** Since Steam Frame's native "Float in World" panels become view-only while an OpenXR scene app holds focus, decide whether sharing a window (a) keeps the native floated panel for the local wearer while streaming to the friend, or (b) projects the captured window onto a shared 3D screen inside the VR lobby (optionally with EIS click forwarding or embedded CEF for direct co-op interaction without opening the Steam dashboard).
3. **Isolated Window Audio:** Confirm that sharing a window should stream that window's isolated PipeWire audio as a separate stereo Opus track (preventing lobby/voice feedback loops).
4. **Native Linux ARM64 OpenXR Lobby Binary:** Confirm the Steam Frame lobby client will be compiled natively for Linux `aarch64` OpenXR + Vulkan (NOT Windows/Proton+FEX), which is essential for direct `/dev/video22`/`/dev/video23` V4L2, `libpipewire`, XWayland `:0`/`:1`, and `libopenvr_api.so` access.
5. **Remote Friend Browser Baseline:** Assume modern Windows Chromium/Edge (136+) with H.264 High + Constrained Baseline as mandatory universal codecs, and HEVC strictly opt-in via SDP negotiation.
6. **Hard Privacy Invariant:** Never fall back silently to `/dev/video99` (`system.HeadsetView`) when window capture fails, because SteamOS 0.5.6+ exposes live room passthrough camera pixels in `/dev/video99`.

---

## 8. Annotated Bibliography (Upstream/Web Sources)

### Upstream & Web Sources Consulted

- **Valve OpenVR SDK (`openvr.h` / `openvr_capi.h` v2.12.14):** `https://github.com/ValveSoftware/openvr/blob/v2.12.14/headers/openvr.h` & `https://github.com/ValveSoftware/openvr/blob/v2.12.14/headers/openvr_capi.h` — Canonical definitions of `IVROverlay_028`, `IVROverlayView_003` (`AcquireOverlayView`, `ReleaseOverlayView`, `PostOverlayEvent`, `IsViewingPermitted`), `VROverlayFlags`, and `EVROverlayError` codes (`12` `PermissionDenied`, `18` `WrongTransformType`, `23` `RequestFailed`).
- **Valve Gamescope:** `https://github.com/ValveSoftware/gamescope` (`src/pipewire.cpp`, `src/Backends/OpenVRBackend.cpp`, `VkLayer_FROG_gamescope_wsi`, `--virtual-connector-strategy PerAppId`) — Confirmed single PipeWire video stream architecture, lack of `xdg-desktop-portal` screencast backend, and why `VkLayer_FROG_gamescope_wsi` Vulkan swapchains bypass XWayland X11 capture pixmaps.
- **Framecorder (coah80/framecorder):** `https://github.com/coah80/framecorder` — Upstream reference for Snapdragon 8 Gen 3 `qcom/iris` direct V4L2 mplane encoding and `IVROverlayView` zero-copy Vulkan texture sharing on Steam Frame.
- **Valve Steam Frame Developer Docs:** `https://partner.steamgames.com/doc/steamhardware/steamframe/debugging` — Steam Frame debugging, xrdp, Steam Link, and ADB/Lepton architecture.
- **Steam Frame Floating Windows & Audio Hardware / SteamOS 0.5.7 Reports (2026):** Steam Frame specs (dual opposing drivers per ear + dual-mic array), "Float in World" persistence & view-only behavior during VR gameplay, SteamOS PipeWire `echo_cancel_fallback` / `steamos.filters.echo-cancellation` smart filters, USB-C DAC sink-hijack bug, and SteamOS 0.5.7 AEC/NS settings toggles (Steam Community / Reddit / Valve SteamOS updates).
- **Linux Kernel `drivers/media/platform/qcom/iris` (Linux 6.18–6.19, LWN / Patchew / Kernel Git):** SM8650 HFI Gen2 V4L2 M2M support for H.264/HEVC encode+decode & VP9 decode; upstream *"Enable support for AV1 stateful decoder"* patch series (`V4L2_PIX_FMT_AV1`, v5/v6 by Deepa Guthyappa Madivalara, Qualcomm); `qcom/iris` stability/UAF fixes (`8fc707d13df5` STOP handling, `3d9593ad1a58` `fmt_src` UAF in `iris_close`).
- **Mesa Turnip (Adreno 750) Status (2025–2026):** Confirmed Turnip does not expose `VK_KHR_video_decode_queue` or `VK_KHR_video_encode_queue`, and relies on `VK_EXT_external_memory_dma_buf` + `VK_KHR_sampler_ycbcr_conversion` for zero-copy NV12 video interop.
- **Chromium WebRTC H.264 & H.265/HEVC on Windows (2025–2026):** Chrome Platform Status (`chromestatus.com`) & WebRTC docs — H.265/HEVC enabled by default in Chrome 136+ (strictly HW-only on Windows via D3D11VA + Windows HEVC Video Extensions); H.264 High (`64001f`/`64002a`) & Constrained Baseline (`42e01f`/`42e028`) with `D3D11VideoDecoder` + `MFVideoEncoder` + `FFmpeg`/`OpenH264` fallbacks, `packetization-mode=1`, and AUD/packet-buffer nuances.
- **X11 XComposite + DRI3 & Wayland Capture Specs:** Freedesktop / Wayland (`ext-image-copy-capture-v1`, `zwlr_screencopy`, `xdg-desktop-portal`), `xcb_composite_name_window_pixmap` + `xcb_dri3_buffer_from_pixmap` DMA-BUF pipeline.
- **PipeWire Audio Routing & Echo Cancellation:** PipeWire documentation (`docs.pipewire.org` / Arch Wiki) — `libpipewire-module-echo-cancel` (`libspa-aec-webrtc`), `libpipewire-module-filter-chain`, unprivileged per-application capture via `target.object` / `pw-record --target` / `pw-link` monitor ports.
- **Opus / `libopus` ARM64 NEON Performance:** Xiph Opus docs (`xiph.org`) & ARM64 NEON benchmarks — 48 kHz 20 ms frame VoIP decode (~0.1–0.3 ms) & encode (~0.3–0.8 ms at complexity 5), SILK/CELT NEON intrinsics, FEC/DTX/PLC configuration.
