# Research Report: Native Valve Steam Frame VR Development & Cross-Platform Architecture (Steam Frame Native + Windows Browser WebGL2/WebXR)

*Research track 01 · Completed 2026-12-26 · See [README.md](README.md) for cross-report reconciliations.*

## 1. Executive Summary & Key Findings

1. **Best native target on Steam Frame is Linux ARM64 + OpenXR + Vulkan (`XR_KHR_vulkan_enable2`).**
   - Steam Frame runs **SteamOS aarch64 (`holo`)** on a **Snapdragon 8 Gen 3 / Adreno 750** (16 GB LPDDR5X, 2160×2160/eye @ 72–144 Hz, Mesa Turnip Vulkan 1.4, glibc 2.39, kernel 6.18).
   - Valve officially supports three standalone formats (Linux ARM64 binaries, Android APKs via Lepton, and Windows x86/ARM64 via Proton+FEX), but **native Linux ARM64 OpenXR + Vulkan** avoids container/translation overhead, unlocks full OpenXR extensions (eye tracking, dynamic foveated rendering, alpha-blend passthrough), allows direct **zero-copy hardware video decode** via Qualcomm Iris (`/dev/video-dec0` → `dmabuf` → Vulkan), and provides unrestricted Linux networking (LAN UDP, Tailscale, WebRTC).
   - **Avoid Android APK (Lepton)** for a greenfield app: Lepton is Android 11 (API 30, `arm64-v8a` only), lacks the Android `clipboard` service, lacks `XR_KHR_convert_timespec_time` in its Android OpenXR bridge, falls back to software video decode, uses isolated `pasta` container networking, and has intermittent graphics composer HAL crashes.

2. **Browser WebXR on Steam Frame *did* land in late 2026 — useful for prototyping, not a replacement for native.**
   - Chromium CL 8132979 + CL 8441736 landed in **Chromium 157**, and **SteamOS 0.5.7+ (beta → 0.5 stable)** enabled OS-level Chromium WebXR against SteamVR's OpenXR runtime.
   - However, a **true native ARM64 app** remains decisively better on Steam Frame for: (a) native Vulkan rendering vs Chromium's ANGLE → Zink → Turnip GL translation, (b) hardware video decoding (`/dev/video-dec0`) vs Chromium's software H.264 decode (4–6 ms/frame CPU cost), (c) lower battery/thermal draw, (d) full OpenXR extensions (`XR_EXT_eye_gaze_interaction`, `XR_META_foveation_eye_tracked`, haptics, `XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND`), and (e) native OS sockets without browser sandbox or HTTPS mixed-content restrictions.

3. **Almost every "single unified engine" fails one of your two targets — only two architectures are genuinely viable in late 2026:**
   - **Disqualified as unified engines:**
     - **LÖVR (0.16–0.18):** Dropped WebGL/WebXR completely when migrating to Vulkan (future WebGPU backend not yet ready).
     - **Unity 6:** Valve's official Steam Frame Unity path (`com.valvesoftware.openxr.utils`) targets **Android APKs via Lepton**, not native Linux ARM64 OpenXR; WebXR requires third-party plugins (`unity-webxr-export`) with large WASM payloads.
     - **StereoKit:** Excellent native Linux ARM64 OpenXR + Vulkan (`sk_renderer`), but WebXR/WASM is not production-ready.
     - **Wonderland Engine:** WebXR-first; does not export native Linux ARM64 OpenXR binaries.
     - **Bevy (`bevy_mod_openxr`) / raw Rust `wgpu`:** Native Linux ARM64 OpenXR works via Vulkan, but WebXR (`wgpu` + WebGL2/WebGPU `XRGPUBinding`) remains experimental/immature (and `XRGPUBinding` is WebGPU-only, not WebGL2).
   - **The two viable architectures:**
     - **Architecture A (Recommended for v1 → v2+): Shared Protocol + Shared glTF Assets + Two Thin Clients**
       - **Web Client (Windows + Valve Index, statically hosted on GitHub Pages):** **TypeScript + Three.js (or Babylon.js)** on WebGL2 + WebXR + browser `RTCPeerConnection` + WebAudio spatial voice. (Bonus: also immediately runnable on Steam Frame via Chromium 157+ during early bring-up!)
       - **Native Steam Frame Client:** **Godot 4.6/4.7 (Linux ARM64 OpenXR + Vulkan)** for fastest 3D UI/scene velocity, **or Rust (`openxrs` + `wgpu`/`ash` + `libdatachannel`/`str0m`)** if you want minimal footprint, low power, and direct `/dev/video-dec0` hardware video/screen sharing in the lobby.
     - **Architecture B (Viable Single-Engine Alternative): Unified Godot 4.6/4.7**
       - Godot 4.6/4.7 treats Steam Frame Linux ARM64 OpenXR as a first-class target *and* exports single-threaded WebGL2 + WebXR static bundles (no `SharedArrayBuffer` / COOP+COEP headers needed on GitHub Pages).
       - **Real caveats:** ~25–40 MB WASM download, must self-compile `godotengine/webrtc-native` for `linux/arm64` (no official prebuilt ARM64 release), known Chrome + SteamVR WebXR Layers bugs (`disable_webxr_layers = true` workaround), and maintaining visual parity between Vulkan (native) and WebGL2 Compatibility (web).

---

## 2. Steam Frame Native App Anatomy & Best Practices

### 2.1 Hardware & OS Baseline (Locally Verified + Valve Specs)
| Layer | Verified Value / Spec |
|---|---|
| **SoC / GPU / RAM** | Qualcomm Snapdragon 8 Gen 3 (8-core ARM64), Adreno 750 (Mesa Turnip Vulkan 1.4), 16 GB unified LPDDR5X |
| **Displays** | 2160×2160 LCD per eye (pancake lenses, ~110° FOV), 72–120 Hz native, 144 Hz experimental |
| **Cameras / Passthrough** | Monochrome (grayscale) tracking/passthrough cameras out of box + front modular expansion port (dual MIPI + PCIe) |
| **Controllers** | 6-DoF Steam Frame Controllers: ABXY, D-pad, triggers, bumpers, dual-stage grips, magnetic TMR sticks with capacitive finger tracking, haptics |
| **OS / Kernel / libc** | SteamOS aarch64 (`VARIANT_ID=vr`, `holo`, 0.5.6+ / 0.5.7+ beta), Linux 6.18, **glibc 2.39**, SteamVR 2.18–2.19 |
| **Filesystem / Permissions** | `/` is **10 GB read-only** (A/B auto-updating slots); `/home` is **~929 GB RW**; user `steamos` (uid 1000), **no root / no passwordless sudo** |
| **OpenXR Runtime** | `~/.config/openxr/1/active_runtime.json` → `/opt/steamvr/bin/linuxarm64/vrclient.so` (`VALVE_runtime_is_steamvr`) |

### 2.2 Execution Models Compared on Steam Frame

| Model | How it Runs | Best For | Verdict for This App |
|---|---|---|---|
| **Native Linux ARM64 OpenXR Scene App** | ELF binary (`aarch64-linux-gnu`), Vulkan (`XR_KHR_vulkan_enable2`) → SteamVR `VRApplication_OpenXRScene` | Full 3D VR apps, lowest latency/power, hardware decode, custom networking | **Best choice** |
| **Android APK via Lepton** | Rootless Podman container (LineageOS 18.1 / Android 11 API 30, `arm64-v8a` only) bridged to host SteamVR OpenXR | Porting existing Quest Unity/Unreal APKs | **Avoid for greenfield** (API 30 cap, missing `clipboard` & `XR_KHR_convert_timespec_time`, SW video decode, `pasta` NAT loopback quirks, HAL crashes) |
| **Windows x86/ARM64 via Proton 11 + FEX** | Wine + DXVK/VKD3D + FEX translation | Existing PC VR titles (e.g. DeoVR) | **Avoid** (unnecessary CPU/RAM/startup overhead) |
| **SteamVR Overlay (`IVROverlay`)** | OpenVR API via `/opt/steamvr/bin/linuxarm64/libopenvr_api.so` (`IVROverlay_028`) | Persistent 2D/HUD utilities floating *over* other VR games | **Not for a 3D lobby room**; note SteamVR **does not support `XR_EXTX_overlay`**, so overlays still require legacy OpenVR `IVROverlay` |
| **SteamVR Home Environment** | Source 2 Steam Workshop map | Static single-ecosystem SteamVR lobbies | **Unsuitable** (closed Source 2 toolchain, no WebRTC/WebGL2 cross-play with Index browser users) |

### 2.3 Valve OpenXR & Rendering Best Practices for Steam Frame
- **Graphics API:** Always use **Vulkan (`XR_KHR_vulkan_enable2`)**. Avoid OpenGL/GLES on Linux ARM64 (goes through Zink → Turnip with extra overhead).
- **Standalone Verified Performance Guardrails:**
  - Maintain a rock-solid **≥ 72 fps** floor.
  - Render target baseline: **1728×1728 per eye**; never scale dynamically below **1440×1440 per eye**.
  - Submit depth & motion vectors (**`XR_KHR_composition_layer_depth`** and **`XR_EXT_frame_synthesis`**) for SteamVR's asynchronous reprojection.
- **Eye Tracking:**
  - Steam Frame exposes **`XR_EXT_eye_gaze_interaction`** (standard Khronos binocular gaze ray), **not** Meta's `XR_FB_eye_tracking_social`.
  - Note: OpenVR's internal driver interface (`IVRDriverInput_005`) exposes `flEyeOpenness[2]` / `bEyeOpennessValid` for blink/openness, but standard OpenXR apps rely on `XR_EXT_eye_gaze_interaction`.
- **Dynamic Foveated Rendering (DFR):**
  - SteamVR on Steam Frame supports the Meta/FB Vulkan foveation extension suite:
    `XR_FB_foveation`, `XR_FB_foveation_configuration`, `XR_FB_foveation_vulkan`, `XR_FB_swapchain_update_state`, `XR_META_foveation_eye_tracked`, and `XR_META_vulkan_swapchain_create_info`.
  - Godot 4.6/4.7 exposes this through `GodotVR/godot_openxr_vendors`.
- **Passthrough / Mixed Reality:**
  - SteamOS 0.5.8/0.5.9 + SteamVR 2.19 added **`XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND`** on Steam Frame, letting an OpenXR scene app blend the grayscale physical room behind transparent pixels.
  - Do **not** depend on raw camera pixel reads (`IVRTrackedCamera_006::GetCameraFrameSize` failed with `OperationFailed` on local Frame hardware).
- **Controller Input:**
  - Target the native **Steam Frame Controller OpenXR Interaction Profile** (supported natively in Godot 4.6+ and Valve's Unity package) with standard **Oculus Touch** fallback (which SteamVR maps automatically).
- **Hardware Video Decode / Encode (Crucial if Lobby Has Screen/Video Sharing):**
  - **Decode:** Native ARM64 binaries can use Qualcomm's **Iris V4L2 hardware decoder (`/dev/video-dec0`)** and import NV12/P010 `dmabuf` surfaces zero-copy into Vulkan (proven by community projects `simplysanatori/moonlight-xr-steam-frame` and `jfbobier/AirFrameXR`).
  - **Encode watch-out:** Locally verified on Frame hardware that Qualcomm `iris_encoder` (`/dev/video-enc0`) currently crashes `ffmpeg`'s `h264_v4l2m2m`; software `libx264 -preset ultrafast -tune zerolatency` takes ~0.7 core at 720p30 or ~1.7 cores (of 8) at 1080p60. *(See [05-steam-frame-window-share-and-codecs.md](05-steam-frame-window-share-and-codecs.md) §2 for direct V4L2 mplane `iris` encoding, which bypasses ffmpeg and runs at ~0% CPU encode cost.)*

### 2.4 How Steam Frame's VR Shell & Multitasking Panels Work
Locally verified from Frame OS 0.3–0.5.6:
```text
SteamVR (vrserver, vrcompositor, vrdashboard)   ← renders VR room, OpenXR scene app, + overlays
 └─ gamescope --backend openvr --virtual-connector-strategy PerAppId
     ├─ Xwayland :0  (Steam UI + apps tagged with X11 property STEAM_GAME=<appid>)
     ├─ Xwayland :1  (Steam-launched flat apps, e.g. Chromium)
     ├─ Wayland gamescope-0
     └─ steamos-nested-desktop (KDE Plasma kwin_wayland, fixed 1280×800 single panel)
```
- Every distinct `STEAM_GAME` app ID on gamescope becomes an independent SteamVR dashboard overlay (`valve.steam.desktopgame.<appid>`) that the user can **Float in World**, **Move**, **Size**, **Toggle Curvature**, **Dock on Left/Right Controller**, **View in Theater**, or view in **Multitasking View**.
- **2D Panels vs. 3D OpenXR Scene Apps:**
  - When your native **OpenXR Scene App** launches, SteamVR switches it to `VRApplication_OpenXRScene` with exclusive scene focus.
  - Background gamescope 2D panels **stay alive** (e.g., network video streams keep decoding) across an OpenXR scene session, but SteamVR marks non-pinned dashboard panels `not_visible` while the scene runs.
  - External processes get `PermissionDenied` (`12`) when calling `SetOverlayTransformAbsolute` or `ShowOverlay` on gamescope-owned panels; SteamVR's dashboard owns panel transforms.
  - **Implication for a multiplayer VR lobby:** Build the lobby itself as an **OpenXR Scene App** (giving full 3D avatars, spatial audio, 6-DoF interaction, optional `ALPHA_BLEND` passthrough, and 72–120 Hz Vulkan rendering). Users can still summon Steam's dashboard or float their own 2D browser/chat panels inside it using SteamVR's built-in docking controls.

---

## 3. Cross-Platform Architecture & Engine Comparison Matrix

| Option / Stack | Native Steam Frame (Linux ARM64 OpenXR + Vulkan) | Windows Browser WebGL2 + WebXR (Valve Index) | Static Hosting (GitHub Pages) | WebRTC Data + Voice Interop | Eye Tracking / DFR / HW Video on Frame | Web Payload & Load Time | Verdict |
|---|---|---|---|---|---|---|---|
| **A1. Shared Protocol: Godot 4.6/4.7 (Native Frame) + Three.js/Babylon.js (Web)** | **First-class** (OpenXR 1.1, Vulkan, `godot_openxr_vendors` DFR/eye gaze) | **First-class** (Zero-plugin WebGL2 WebXR, Valve Index `xr-standard` solid) | **Trivial** (plain static ES modules + `.glb`) | **Good** (Web: native `RTCPeerConnection`; Frame: `webrtc-native` arm64 or LiveKit/custom GDExtension) | Eye gaze + DFR built-in via vendors plugin; HW video via GDExtension if needed | **Tiny** (~200–500 KB JS + assets, <1 s load) | **Best balanced v1→v2 path** |
| **A2. Shared Protocol: Rust Native (`openxrs` + `wgpu`/`ash`) + Three.js/Babylon.js (Web)** | **First-class** (bare-metal Vulkan, tiny binary, full extension access) | **First-class** (Three.js/Babylon.js WebGL2 WebXR) | **Trivial** | **Excellent** (`str0m` or `libdatachannel` ↔ browser `RTCPeerConnection`, Opus audio) | **Unrestricted** (direct `/dev/video-dec0` dmabuf→Vulkan, DFR, `XR_EXT_eye_gaze_interaction`) | **Tiny** (~200–500 KB JS + assets) | **Best performance / systems path** (higher native UI/3D dev effort) |
| **B1. Unified Godot 4.6/4.7 (Single Codebase)** | **First-class** (Linux ARM64 OpenXR + Vulkan) | **Works with caveats** (Compatibility WebGL2 renderer, single-threaded; Chrome+SteamVR Layers bug needs `disable_webxr_layers = true`) | **Works** (disable Thread Support → no COOP/COEP needed) | **Works with friction** (must self-build `webrtc-native` for `linux/arm64`; browser uses built-in WebRTC) | Eye gaze + DFR on native; must maintain dual renderer parity (Vulkan vs WebGL2) | **Heavy** (~25–40 MB WASM + `.pck`, multi-second cold load) | **Viable single-codebase option** if you want 1 scene graph & GDScript |
| **B2. Unified C++ (OpenXR Vulkan + Emscripten `emscripten-webxr` WebGL2)** | **First-class** (direct C++ OpenXR + Vulkan) | **Possible, high DIY** (`webxr.h` + custom WebGL2/GLES3 backend or Magnum) | **Works** (single-threaded WASM) | **Good** (`libdatachannel` native ↔ `datachannel-wasm`/browser JS) | **Unrestricted** on native | **Moderate** (~2–8 MB WASM) | **Only for custom C++ engine teams** (maintaining two render backends: Vulkan + WebGL2) |
| **B3. Unified Rust Bevy (`bevy_mod_openxr` + WebXR) or `wgpu`+WASM** | **Good** (`bevy_mod_openxr` / `bevy_mod_xr` on Vulkan) | **Immature / Broken for WebGL2** (`bevy_mod_webxr` not production-ready; `wgpu` WebXR focuses on experimental WebGPU `XRGPUBinding`) | Works for flat WASM, not reliable WebXR | Good (`matchbox` / `str0m`) | OpenXR extensions DIY in Rust | Moderate–Heavy (~10–25 MB WASM) | **Not ready as unified WebXR engine** (good native-only candidate for A2) |
| **B4. Unity 6** | **No official Linux ARM64 OpenXR** (Valve pushes **Android APK via Lepton** with `com.valvesoftware.openxr.utils`) | **Third-party** (De-Panther `unity-webxr-export`, heavy WebGL2) | Works (large static files) | Third-party (`com.unity.webrtc` arm64/web quirks) | Lepton-constrained (missing native Linux clock/video paths) | **Very Heavy** (30–80+ MB WASM) | **Disqualified** for true native Linux ARM64 |
| **B5. StereoKit (C#)** | **First-class** (NuGet Linux ARM64, OpenXR + Vulkan `sk_renderer`, great built-in XR UI) | **Not production-ready** (WASM/WebXR experimental only) | N/A for WebXR | Native `.NET` (SIPSorcery) | Good OpenXR on native | N/A | **Strong native-only candidate** in Option A, not unified |
| **B6. LÖVR (Lua/C11)** | Compiles from source on Linux ARM64 (OpenXR + Vulkan; official builds are x86_64/Android) | **Dropped** (WebGL/WebXR removed in v0.16+ Vulkan rewrite) | No | DIY C FFI | Good minimal Vulkan/OpenXR | N/A | **Disqualified as unified** (tiny native prototype option only) |
| **B7. Wonderland Engine** | **None** (WebXR-only runtime; Linux binaries are Editor-only) | **First-class** (fast WASM + WebGL2 WebXR) | **Trivial** | Browser `RTCPeerConnection` | None (browser-bound) | **Small** (~1–3 MB) | **Great WebXR client**, cannot build native Frame app |
| **C. Pure Web App (Chromium 157+ WebXR on Frame + Chrome on Windows)** | **Works on SteamOS 0.5.7+** (via Chromium 157 Linux OpenXR) | **First-class** | **Trivial** | **Trivial** (100% browser `RTCPeerConnection`) | **Poor** (ANGLE→Zink→Turnip GL, SW video decode, no DFR/eye gaze/haptics, mixed-content/sandbox limits) | **Tiny** | **Excellent v0 prototype / fallback**, inferior to native for production |

### Why Option C (Chromium WebXR on Steam Frame) Still Loses to Native
Even though SteamOS 0.5.7+ / Chromium 157 unlocked immersive WebXR on Steam Frame:
1. **Rendering overhead:** Chromium routes WebGL2 through ANGLE → OpenGL → Zink → Turnip Vulkan instead of direct Vulkan (`XR_KHR_vulkan_enable2`).
2. **Video decode:** Chromium on Frame decodes H.264 in **software** (4–6 ms/frame on CPU for 1080p), vs zero-copy hardware decode on `/dev/video-dec0` in native ARM64.
3. **Power & thermals:** Running a full browser + JS/GC + Zink translation drains battery faster and heats the Snapdragon 8 Gen 3 sooner than a tight native Vulkan loop.
4. **Missing OpenXR capabilities:** WebXR on Steam Frame currently lacks haptics (verified locally: no actuators exposed), eye-tracked foveated rendering (`XR_META_foveation_eye_tracked`), `XR_EXT_eye_gaze_interaction`, and low-level compositor timing.
5. **Networking & OS integration:** Browser sandboxing enforces HTTPS mixed-content blocking (cannot open `ws://` to LAN/Tailscale peers from an HTTPS GitHub Pages origin), prevents direct raw UDP/mDNS discovery, and blocks local window/mirror capture.

---

## 4. Recommended Architecture (v1 Prototype → v2+ Production)

### Recommended Approach: **Shared Protocol & Shared glTF Assets, Two Thin Clients**

Because a multiplayer VR lobby is primarily **synchronized pose/state + spatial voice + shared 3D room/avatar assets + lightweight UI** (not a 500k-line physics-heavy AAA game), keeping the **wire protocol and `.glb` assets shared** while letting each platform use its **best-in-class rendering stack** avoids fighting engine cross-export compromises.

```text
                     ┌───────────────────────────────────────────┐
                     │        Shared Repo / Monorepo             │
                     │  • protocol/  (versioned schema: poses,   │
                     │    lobby state, voice/video metadata)     │
                     │  • assets/    (glTF 2.0 .glb + KTX2/WebP) │
                     └──────────────┬──────────────┬─────────────┘
                                    │              │
                 ┌──────────────────▼────┐    ┌────▼──────────────────────────┐
                 │  Native Steam Frame   │    │  Static Web Client (GH Pages) │
                 │  Linux ARM64 ELF      │    │  Windows Browser + Index      │
                 │  OpenXR + Vulkan      │    │  TypeScript + Three.js        │
                 │  • Godot 4.6/4.7 OR   │    │  • WebGL2 + WebXR             │
                 │    Rust (openxrs/wgpu)│    │  • Native RTCPeerConnection   │
                 │  • WebRTC (libdatach. │    │  • Spatial WebAudio (Opus)    │
                 │    or str0m)          │    │  • Also works on Frame        │
                 │  • DFR + Eye Gaze +   │    │    Chromium 157+ as fallback  │
                 │    Alpha Passthrough  │    └──────────────┬────────────────┘
                 └───────────┬───────────┘                   │
                             └───────── WebRTC P2P ──────────┘
                            (Unreliable DataChannel: 30–60 Hz poses
                             Reliable DataChannel: lobby events/chat
                             MediaTrack: Opus spatial voice / video)
```

### Phased Rollout Plan

- **Phase 0 / v0.1 (Fastest Validation — 1–2 days):**
  - Define the **shared protocol** (JSON/CBOR for control messages, compact binary struct for 6-DoF head/hand/finger pose updates at 30–60 Hz).
  - Build the **static Web client** first (**TypeScript + Vite + Three.js or Babylon.js** with WebGL2 + WebXR, hosted on GitHub Pages).
  - Test multiplayer end-to-end immediately between **Windows Chrome + Valve Index** and **Steam Frame Chromium 157+** (or desktop simulator) to validate room join, WebRTC NAT traversal, spatial voice, and Valve Index controller bindings before writing native Vulkan/OpenXR code.

- **Phase 1 / v1.0 (True Native Steam Frame Client):**
  - Implement the **Native Steam Frame ARM64 OpenXR + Vulkan client** speaking the exact same wire protocol and loading the exact same `.glb` room/avatar assets:
    - **Choose Godot 4.6/4.7 (Native ARM64)** if you want **fast iteration** on 3D lobby UI, avatars, spatial audio, scene editing, and out-of-the-box `godot_openxr_vendors` (foveated rendering + `XR_EXT_eye_gaze_interaction` + Steam Frame controller profile). Cross-compile `godotengine/webrtc-native` for `linux/arm64` (uses `libdatachannel` + `mbedTLS`).
    - **Choose Rust (`openxrs` + `wgpu`/`ash` + `str0m` or `libdatachannel`)** if you already prefer Rust (Rust 1.98.1 is already on your Mac), want a **sub-15 MB binary** with minimal RAM/battery draw, and plan to add **zero-copy `/dev/video-dec0` hardware video decoding** or custom low-level SteamVR integrations.
    - *(Alternative: **StereoKit C#** if you want super-fast native XR UI widgets and don't need custom low-level Vulkan video pipelines.)*

- **Phase 2 / v2+ (Steam Frame Native Superpowers):**
  - Enable **Eye-Tracked Dynamic Foveated Rendering** (`XR_META_foveation_eye_tracked` + `XR_FB_foveation_vulkan`) and avatar gaze/blink (`XR_EXT_eye_gaze_interaction`).
  - Add a **Passthrough Toggle** via `XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND` (SteamOS 0.5.8+ / SteamVR 2.19).
  - Add **In-Lobby Screen / Media Sharing** using native Qualcomm Iris hardware decode (`/dev/video-dec0` → `dmabuf` → Vulkan) on Steam Frame and WebRTC video tracks on Windows Index browser.
  - Optional: Support direct **LAN / Tailscale** peer connection shortcuts between native clients while preserving WebRTC P2P for WAN/browser friends.

### Static-Hosted Multiplayer Networking (No Always-On Dynamic Server)
Because the Windows client runs on **static HTTPS hosting (GitHub Pages)**, the only transport browsers can establish directly to a native peer is **WebRTC** (UDP ICE/DTLS/SCTP DataChannels + SRTP Opus/H.264 media):
- **Signaling (exchanging SDP offer/answer without running your own server):**
  1. **Zero-infra public relays (best UX for static hosting):** Use public WebSocket relays (e.g., **Nostr relays**, public MQTT-over-WSS brokers like Trystero uses, or PeerJS cloud) solely for the 1-second encrypted SDP handshake keyed by a room code; once ICE completes, all traffic flows **directly P2P** (or via STUN/TURN if behind symmetric NAT).
  2. **Copy-paste / QR SDP exchange (zero external dependencies):** Works completely offline/LAN, though clunky inside a VR headset unless paired with a companion phone/Mac page.
  3. **Free-tier serverless signaling (if scaling beyond friends):** A ~50-line Cloudflare Worker + Durable Object (free tier) gives instant room codes with zero always-on server maintenance.
  *(See [03-p2p-networking-tailscale-tailcat.md](03-p2p-networking-tailscale-tailcat.md) for the Tailscale `tailcat` / `tailcatchat` signaling option.)*
- **Native WebRTC compatibility:** Both **`libdatachannel`** (C++17, also backs Godot's `webrtc-native`) and **`str0m`** (pure Rust, sans-I/O) interoperate cleanly with browser `RTCPeerConnection` for DataChannels and Opus audio tracks.

---

## 5. Packaging, Cross-Compilation & Iteration Workflow (Apple Silicon macOS → Steam Frame)

### 5.1 Critical ABI Rule: Target `glibc ≤ 2.39`, **NOT** Static `musl`
- SteamOS on Steam Frame ships **glibc 2.39**.
- **Do NOT build static `aarch64-unknown-linux-musl` binaries** for a Vulkan/OpenXR app: `libvulkan.so.1`, Mesa Turnip (`libvulkan_freedreno.so`), and SteamVR's OpenXR runtime (`/opt/steamvr/bin/linuxarm64/vrclient.so`) are **glibc dynamically loaded shared objects (`dlopen`)**. A `musl` binary cannot cleanly `dlopen` glibc Vulkan/OpenXR drivers.
- Always target **`aarch64-unknown-linux-gnu`** pinned to **glibc ≤ 2.39** (or Valve's **Steam Linux Runtime 3.0 `sniper` ARM64** SDK baseline).

### 5.2 Best Build Workflows from Your Apple Silicon MacBook Pro
Because your Mac is already **ARM64** and already runs **OrbStack** + **Rust 1.98.1**:
1. **OrbStack Linux ARM64 Container/VM (Fastest & Cleanest — Native ARM64 speed, zero QEMU):**
   - Run an `ubuntu:24.04` (glibc 2.39 — exact match for Steam Frame!) or Steam Linux Runtime 3.0 `sniper` ARM64 container natively on Apple Silicon.
   - Compile C++/Rust/Godot GDExtensions (`webrtc-native`) directly inside the container with standard `gcc`/`clang`/`cargo`/`scons` against real Linux ARM64 headers (`libvulkan-dev`, `libopenxr-dev`, `libx11-dev` / `libwayland-dev`, `libasound2-dev` / PipeWire).
2. **Direct macOS Cross-Compile for Rust (`cargo-zigbuild`):**
   - `cargo zigbuild --release --target aarch64-unknown-linux-gnu.2.39` works directly from macOS without a container for pure-Rust / minimal-C crates (useful when using `openxrs` with dynamic loader + `wgpu`/`ash` + `str0m`).
3. **Godot 4.6/4.7 Export directly from macOS Editor:**
   - Godot's official export templates include `linux_release.arm64`, so exporting the main binary + `.pck` works directly on macOS; you only need the OrbStack ARM64 Linux container to compile native GDExtensions like `webrtc-native`.

### 5.3 Deployment & Packaging on SteamOS (Read-Only Rootfs, No Root)
- **Where to install:** Put your self-contained directory in `/home/steamos/Applications/<your-app>/` (survives SteamOS A/B auto-updates; never touch read-only `/`).
- **Bundle non-system `.so` libraries:** Place app-specific shared libs (e.g., `libopenxr_loader.so`, `libdatachannel.so`) in `./lib/` and link with `-Wl,-rpath,'$ORIGIN/lib'`. Do **not** bundle system `libc`, `libvulkan.so.1`, or Mesa Turnip.
- **Avoid Flatpak during development:** Flatpak sandboxing isolates SteamVR's Unix sockets, `/opt/steamvr`, and `~/.config/openxr/1/active_runtime.json`, adding needless friction.
- **Launching & Steam Library Integration:**
  - **Fastest dev deploy:**
    - Copy via `rsync -avz ./build/ steamos@<frame-ip>:/home/steamos/Applications/my-lobby/` (USB-C networking gives <1 ms RTT; or use `scp` / your remote file-sync tool).
    - Launch standalone directly over SSH (ensure `XR_RUNTIME_JSON=/home/steamos/.config/openxr/1/active_runtime.json` if running outside Steam's env, and watch out for `LD_PRELOAD` carrying `gameoverlayrenderer.so` if it causes issues).
  - **Add to Steam Library as a non-Steam app (no Steam restart):**
    - Use Steam's local CEF DevTools endpoint (`127.0.0.1:8080`, `SharedJSContext` → `SteamClient.Apps.AddShortcut(...)`), OR use Valve's **SteamOS Devkit Client** (selecting **Steam Linux Runtime 3.0 ARM64 / Sniper**).
- **Hands-Free Automated Testing:**
  - Unworn headsets in standby (`activity_level: 3`) keep OpenXR sessions hidden (they render 1 frame and stall).
  - With a test harness that can set synthetic proximity and wake the compositor (e.g., an OpenVR emulated driver or SteamVR test utility):
    1. Begin a test session / acquire a wake lease.
    2. Wake the compositor (`pauseCompositorOnStandby: false`) and assert synthetic worn proximity.
    3. Launch your ARM64 OpenXR binary over SSH.
    4. Verify frames with `vrcmd --stats` or a headset capture from your harness.
    5. Always release overrides and restore compositor standby when finished (never wear the headset while synthetic poses are active).

---

## 6. Pitfalls, Hardware Constraints & Assumptions to Confirm

### Key Pitfalls & Hardware Watch-Outs
1. **Mixed-Content Blocking on GitHub Pages:** An HTTPS GitHub Pages client **cannot** connect to `ws://192.168.x.x` or `http://` LAN endpoints. Signaling must run over **WSS/HTTPS** (public relay, Cloudflare Worker, or Tailscale MagicDNS HTTPS cert) or copy-paste SDP; media/state flows over **WebRTC** (always DTLS-encrypted).
2. **Symmetric NAT / Corporate Firewalls (TURN):** Pure STUN-only P2P WebRTC works on ~80–85% of home routers (and 100% on LAN/Tailscale), but fails when both peers sit behind symmetric NATs unless a TURN server (e.g., Metered/Cloudflare free tier) is configured as fallback.
3. **Valve Index + Windows Chrome WebXR Quirks:**
   - Ensure SteamVR is set as Windows' active OpenXR runtime.
   - Index Knuckles expose finger curl differently in WebXR (`xr-standard` gamepad + optional `hand-tracking` feature) than native OpenXR skeletal input; design avatar hands to gracefully degrade from full finger tracking → grip/trigger poses.
   - If choosing unified Godot 4 WebXR, test Windows Chrome + SteamVR early and apply `disable_webxr_layers = true` if you hit the `Unable to make WebGL context compatible with WebXR` / unresponsive-tab bug.
4. **SteamOS Standby Kills All Networking:** When the Frame enters sleep (`system_idle_suspend_*_sec`), Wi-Fi and Tailscale drop completely and cannot be woken over SSH. Disable sleep timers or keep the headset awake with a test harness during dev sessions.
5. **mDNS Hostname Breakage on SteamOS 0.5.6+:** SteamOS 0.5.6 stopped advertising the headset's `.local` hostname; rely on the headset's LAN IP, Tailscale, or USB-C (`usb0`, <1 ms RTT).
6. **Wi-Fi Jitter While Worn:** Locally verified on Frame that worn Wi-Fi sees occasional 240–580 ms stalls (and userspace `tailscaled` consumes ~8% of one CPU core at 9 Mbps vs ~0.5% on direct LAN). Use unreliable WebRTC DataChannels (`ordered=false, maxRetransmits=0`) with client-side interpolation for 6-DoF avatar poses so stalls never cause queue buildup.
7. **SteamVR Health-Check Boot-Loop Hazard:** Repeated <10 s SteamVR crashes can trigger `/usr/share/deckard/steamvr-health-check`, which wipes `~/.local/share/Steam` after 3 failures. Never kill `vrserver`/`steam` in a tight loop during dev; crash-test your own OpenXR client process cleanly without restarting SteamVR.
8. **Monochrome Passthrough & No Raw Camera Access:** Design any mixed-reality lobby mode assuming grayscale passthrough via `XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND`.

### Assumptions to Confirm with the User
1. **Lobby feature scope:** Will the lobby include **spatial voice chat**, **shared video/screen streaming** (e.g., watching movies or sharing a Mac/PC screen in-lobby), **physics/interactive props**, or primarily **3D avatars + simple shared environment**? *(Video/screen sharing strongly favors native Rust/C++ or Godot + native V4L2 decode; simple avatars/props make Godot or Three.js very quick.)*
2. **Network topology:** Are the Windows Index peer and Steam Frame peer on the **same home LAN / Tailscale tailnet**, or **over the public internet** with remote friends? *(Determines whether TURN fallback and automated public WSS signaling are mandatory from day 1.)*
3. **Primary language preference:** Do you prefer **Rust + TypeScript** (fits your installed Mac toolchain, highest performance/control) or **Godot 4 (GDScript/C#) + optionally TypeScript** (fastest 3D scene/UI iteration)?
4. **Target player count per lobby:** Small group (2–6 peers → pure **WebRTC full mesh** works great with zero server!) vs larger rooms (8+ peers → requires an SFU like LiveKit, which breaks the "no dynamic server" constraint).
5. **Steam distribution vs personal/friends sideloading:** Is this strictly personal/friends (sideload via `rsync`/`scp` + non-Steam shortcut + GitHub Pages) or headed for the Steam Store (requires Steamworks SDK 1.63+ ARM64, Steam Linux Runtime 3.0 `sniper` ARM64, and Standalone Verified review)?

---

## 7. Citations & References

### External URLs & Repositories
- Valve Steamworks Steam Frame Docs:
  - `https://partner.steamgames.com/doc/steamframe`
  - `https://partner.steamgames.com/doc/steamframe/engines`
  - `https://partner.steamgames.com/doc/steamframe/engines/godot`
  - `https://partner.steamgames.com/doc/steamframe/engines/unity`
  - `https://partner.steamgames.com/doc/steamframe/engines/custom`
- Steam Frame OS News: `https://steamcommunity.com/app/4165890/allnews/`
- Valve OpenVR C API: `https://github.com/ValveSoftware/openvr/blob/master/headers/openvr_capi.h`
- Valve OpenXR Utilities for Unity: `https://github.com/ValveSoftware/Unity` (`com.valvesoftware.openxr.utils`)
- Chromium Linux OpenXR / Steam Frame WebXR:
  - `https://chromium-review.googlesource.com/c/chromium/src/+/8441736`
  - `https://chromium-review.googlesource.com/c/chromium/src/+/8132979`
  - `https://github.com/saphid/chromium-webxr-steam-frame`
  - `https://github.com/utzcoz/chromium-webxr-linux/issues/5` & `#7`
- Native Steam Frame OpenXR/Vulkan Reference Implementations:
  - `https://github.com/simplysanatori/moonlight-xr-steam-frame`
  - `https://github.com/jfbobier/AirFrameXR`
- Cross-Platform XR Engines & Libraries:
  - Godot OpenXR Vendors Plugin: `https://github.com/GodotVR/godot_openxr_vendors`
  - Godot WebRTC Native GDExtension: `https://github.com/godotengine/webrtc-native`
  - Bevy OpenXR (`bevy_mod_openxr`): `https://github.com/awtterpip/bevy_oxr`
  - StereoKit: `https://github.com/StereoKit/StereoKit`
  - LÖVR: `https://github.com/bjornbytes/lovr`
  - Emscripten WebXR: `https://github.com/WonderlandEngine/emscripten-webxr`
  - Native WebRTC: `https://github.com/paullouisageneau/libdatachannel` & `https://github.com/algesten/str0m`
- Lepton / Steam Frame Ecosystem Background:
  - `https://www.gamingonlinux.com/2026/09/lepton-from-valve-to-run-android-games-on-linux-is-now-open-source/`
  - `https://vr.org/articles/steam-frame-lepton-android-runtime-52-of-130-certified-2026`
  - `https://help.steampowered.com/en/faqs/view/1B71-EDF2-EB6D-2BB3` (SteamOS Recovery FAQ)
