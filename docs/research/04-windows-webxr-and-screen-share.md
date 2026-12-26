# Research Report: Windows Browser WebXR + WebGL2 (Valve Index / SteamVR) & Browser Screen Sharing into a VR Lobby (2025–2026)

*Research track 04 · Completed 2026-12-26 · See [README.md](README.md) for cross-report reconciliations.*

> **Context noted from hardware-verified Steam Frame notes:** Unlike Linux/Steam Frame (where OpenXR in Chromium only began landing in M154–M156 and required custom patches/flags), **Windows Chromium compiles and enables OpenXR by default** (`ENABLE_OPENXR && IS_WIN` in `content/services/isolated_xr_device/xr_runtime_provider.cc`). That makes stock Windows Chrome/Edge a viable zero-install WebXR target for Valve Index, with specific caveats below.

---

## 1. Compatibility & Current Reality: WebXR + WebGL2 + Valve Index on Windows (2025–2026)

### 1.1 Windows Browser Support Matrix
| Browser (Windows) | Immersive WebXR via SteamVR | Notes |
|---|---|---|
| **Google Chrome** | **Full (Recommended)** | Built-in OpenXR backend enabled by default; first to ship WebXR Hand Input (M131) and WebXR Layers (M147). |
| **Microsoft Edge** | **Full (Parity)** | Same Chromium OpenXR stack; reliable alternative on Windows without extra installs. |
| **Brave** | **Partial / Fragile** | Inherits Chromium OpenXR, but Shields / device-sensor anti-fingerprinting frequently interfere unless relaxed per-site. |
| **Opera** | **Untested / Spotty** | Chromium engine supports WebXR, but PC VR OpenXR handoffs lag Chrome/Edge in testing. |
| **Mozilla Firefox** | **Not Supported** | Desktop Firefox does not ship WebXR (legacy WebVR was removed; Wolvic is standalone-headset only). |

### 1.2 Chromium OpenXR Backend & SteamVR Wiring
- **Default on Windows:** Chromium's OpenXR backend is **enabled by default on Windows** (legacy OpenVR/WMR/Oculus backends are gone; `--enable-features=OpenXR` is *not* required on Windows).
- **Mandatory user prerequisite:** **SteamVR must be set as the system's active OpenXR runtime** (`SteamVR → Settings → OpenXR → Set SteamVR as OpenXR Runtime`). If Meta Link / WMR / Virtual Desktop owns the active OpenXR registry key, `navigator.xr.isSessionSupported('immersive-vr')` either returns `false` or launches the wrong runtime.
- **Sandbox & startup quirk:** If a user hits "Enter VR" and sees only a frozen *"Google Chrome — Next up..."* card in the Index, restarting SteamVR first (before opening Chrome) or checking non-standard SteamVR install permissions usually resolves Chromium's isolated XR process handshake.

### 1.3 Valve Index–Specific WebXR Behavior
- **Controller Profile (`valve-index`):** SteamVR exposes OpenXR `/interaction_profiles/valve/index_controller`, which Chromium maps via `immersive-web/webxr-input-profiles` to `XRInputSource.profiles` containing `"valve-index"` with fallbacks (e.g., `["valve-index", "htc-vive", "generic-trigger-squeeze-touchpad-thumbstick"]`) and standard `xr-standard` gamepad bindings (trigger, grip/squeeze, thumbstick, trackpad/pill, A/B).
- **Finger Tracking / Hand Input (`webxr-hand-input`):**
  - Shipped in **Chrome 131** (desktop Windows OpenXR + Android), backed by `XR_EXT_hand_tracking` (and `XR_EXT_hand_tracking_data_source` distinguishing `UNOBSTRUCTED` optical vs `CONTROLLER` synthesized hands).
  - SteamVR implements `XR_EXT_hand_tracking` and synthesizes **25-joint skeletal hand poses** from Valve Index Knuckles capacitive grip sensors. As also observed empirically with Chromium + SteamVR, a SteamVR controller can appear as a `tracked-pointer` with *both* an `xr-standard` `gamepad` and a 25-joint `XRInputSource.hand`.
  - **Best practice:** Request `'hand-tracking'` in `optionalFeatures` (never `requiredFeatures`) so sessions don't fail if hand-tracking data isn't enabled.
  - **Known gap:** Chromium's OpenXR input layer still does not reliably expose controller haptics (`gamepad.hapticActuators`) across SteamVR sessions (verified on Chromium 156 + SteamVR).
- **Refresh Rates (80 / 90 / 120 / 144 Hz):**
  - Chromium's WebXR Frame Rate API (`session.supportedFrameRates`, `session.updateTargetFrameRate()`) relies on the vendor extension **`XR_FB_display_refresh_rate`**, which is a Meta extension not generally exposed for Valve Index on desktop SteamVR.
  - Instead, **SteamVR's global/per-app refresh rate setting** (80, 90, 120, or 144 Hz) drives the OpenXR swapchain and `session.requestAnimationFrame()` cadence automatically. Treat `supportedFrameRates` as optional/undefined on Index and budget frame time tightly (**11.1 ms @ 90 Hz**, **8.3 ms @ 120 Hz**, **6.9 ms @ 144 Hz**).
- **Eye Resolution & `framebufferScaleFactor`:**
  - Valve Index physical panels are **1440 × 1600 per eye**, while SteamVR's **100% recommended render target** is ~**2016 × 2240 per eye** (~1.4× linear oversampling to compensate for lens barrel distortion), scaled further by the user's SteamVR resolution slider.
  - `XRWebGLLayer.getNativeFramebufferScaleFactor(session)` (or `XRProjectionLayer` `scaleFactor`) aligns the eye buffer with SteamVR's recommended resolution. Do *not* try to brute-force crisp desktop text by supersampling the entire eye buffer above 1.0×—use **WebXR Layers** (Section 2) instead.
- **Stereo Rendering & Multiview (`OVR_multiview2`):**
  - Standard desktop Windows Chrome/Edge (ANGLE over D3D11/D3D12) **does not generally expose `OVR_multiview2` or `OCULUS_multiview`** (`OCULUS_multiview` is primarily Meta Quest Browser / mobile XR).
  - Use standard sequential per-view rendering (`for (const view of pose.views)`) into `XRWebGLLayer` or `XRProjectionLayer`. For a lightweight VR lobby (room + avatars + virtual screen), draw-call count is low enough that sequential two-view WebGL2 rendering easily holds 90–144 Hz on any PC VR GPU.

### 1.4 WebGL2 vs. WebGPU in WebXR (2026)
- **WebGL2 remains the production standard in late 2026** for zero-flag Windows Chrome/Edge WebXR.
- **WebXR + WebGPU (`XRGPUBinding`)** (ChromeStatus `5077077997649920`) landed experimentally in Chrome 135 (March 2025) on Windows/Android and continues maturing through 2026 as a **dev trial behind flags** (`#webxr-webgpu-binding` / `--enable-features=WebXRWebGPUBinding`, requires `requiredFeatures: ['webgpu']`, `xrCompatible: true` adapter, and `[0, 1]` clip-space depth). Do **not** build a user-facing Windows VR lobby on `XRGPUBinding` yet unless you control launch flags.

### 1.5 Lightweight Rendering Frameworks for WebGL2 + WebXR Virtual Screens
| Framework | WebXR Layers Support | Weight / Fit for a Shared-Screen VR Lobby |
|---|---|---|
| **Three.js** | **Good** (`WebXRManager`, `renderer.xr.getBinding()`, official `webxr_vr_layers` example) | **Best all-around balance.** Modular/tree-shakeable, huge WebXR ecosystem, easy `VideoTexture` fallback + direct access to `XRWebGLBinding` for `XRQuadLayer`/`XRCylinderLayer`. |
| **Raw WebGL2 + `twgl.js`** | **Direct / Full** | **Best if lobby visuals are minimal** (simple room + avatars + virtual screens). Zero framework abstractions fighting `XRWebGLBinding.createQuadLayer()`, underlay alpha punch-through, or `requestVideoFrameCallback` texture uploads. |
| **Babylon.js** | **First-class** (`WebXRLayers` module in `WebXRFeaturesManager`, `isLayerTypeSupported("XRQuadLayer")`, WebGL + WebGPU ready) | Great batteries-included XR ergonomics (built-in teleport, pointers, 3D GUI), but heavier bundle than Three.js. |
| **PlayCanvas** | **Good** (`app.xr` optional features / layers / foveation) | Solid lightweight engine; slightly smaller WebXR Layers community sample base than Three.js/Babylon. |
| **Wonderland Engine** | **Native (since v1.5.0, Dec 2025)** | Ultra-fast WASM+WebGL2 XR runtime, but editor-driven workflow and commercial licensing overhead make it overkill for a thin web lobby. |

---

## 2. Crisp Text Rendering in WebXR: WebXR Layers vs. Eye-Buffer Fallback

### 2.1 Why Eye-Buffer Rendering Blurs Desktop/Steam Text
When a shared desktop `<video>` is drawn onto a 3D mesh inside a standard `XRWebGLLayer`, every text pixel undergoes **double resampling**:
1. Sampled from the 1080p/1440p video texture into a sub-region of the WebGL eye buffer (where the virtual monitor may span only ~600–900 eye-buffer pixels wide),
2. Sampled a **second time** by SteamVR's lens barrel-distortion / reprojection shader onto the Index's 1440×1600 panels.

Small Steam library/store fonts become noticeably fuzzy and shimmer during head motion.

### 2.2 WebXR Layers API (`XRQuadLayer` / `XRCylinderLayer`) — Major 2026 Unlock
- **Browser support:** **WebXR Layers API Level 1 shipped in Chrome 147 (April 2026)** across Desktop (Windows OpenXR) and Android (ChromeStatus `6634466544058368`, tracking bug `40700985`). Supports `XRProjectionLayer`, `XRQuadLayer`, `XRCylinderLayer`, and `XREquirectLayer` via `XRWebGLBinding`.
- **SteamVR OpenXR support:**
  - **`XrCompositionLayerQuad`** (backing `XRQuadLayer`) is **OpenXR core** and supported natively by SteamVR.
  - **`XR_KHR_composition_layer_cylinder`** (backing curved theater `XRCylinderLayer`) was added natively in **SteamVR 2.19** for both PC and Steam Frame!
- **Result:** SteamVR's compositor samples the shared desktop texture **directly** in the final lens-distortion pass at full native resolution (single resampling) with asynchronous reprojection—making Steam UI text dramatically crisper and shimmer-free.

#### Critical Implementation Caveats for WebXR Layers in Chrome 147+
1. **`XRMediaBinding` is NOT shipped in Chrome:** While `XRWebGLBinding` layers (`createQuadLayer`, `createCylinderLayer`, `createProjectionLayer`) shipped in Chrome 147, `XRMediaBinding` (direct `<video>`-to-compositor binding without WebGL) remains unsupported/unshipped in stable Chrome.
   - **Working pattern:** Create an `XRQuadLayer` (or `XRCylinderLayer`) via `xrWebGLBinding.createQuadLayer({ space, viewPixelWidth: 1920, viewPixelHeight: 1080, width, height, transform, layout: 'mono', isStatic: false })`. Gate texture uploads with `video.requestVideoFrameCallback()` (only copy when a new video frame arrives at 30–60 fps, not on every 120–144 Hz XR frame!) and upload the `<video>` into `xrWebGLBinding.getSubImage(quadLayer, frame).colorTexture` via `gl.texSubImage2D` (or FBO blit).
2. **Depth Occlusion with the 3D Lobby (Avatars / Laser Pointers):**
   - By default, composition layers render in strict **painter's order** (`session.updateRenderState({ layers: [...] })`), *not* Z-tested against the 3D lobby! An `XRQuadLayer` placed after `XRProjectionLayer` will float *in front of* avatars and controller rays even when physically behind them.
   - **Recommended fix — Underlay + Alpha Punch-Through:**
     - Order layers as `[quadLayer, projectionLayer]`.
     - Enable alpha blending on the projection layer (`projectionLayer.blendTextureSourceAlpha = true`, clearing background opaque alpha `1.0`).
     - In the 3D scene, place a mesh at the exact world transform of `quadLayer` that writes `rgba(0, 0, 0, 0)` with `depthWrite = true` and `blending = NoBlending`. Any avatar, hand, or laser pointer closer than the screen renders opaque over the hole; everywhere else, the razor-sharp `XRQuadLayer` shows through.
   - *(Optional enhancement)*: Check whether `depth-sorted-layers` is supported on the active runtime (`optionalFeatures: ['depth-sorted-layers']`), which lets the compositor use `XRProjectionLayer.depthStencilTexture` directly when available.

### 2.3 Eye-Buffer Fallback (Older Chromium <147 or Fallback Path)
Always keep a clean eye-buffer fallback if `XRWebGLBinding.prototype.createQuadLayer` is unavailable or `layers` feature is rejected:
- Use **WebGL2 native NPOT mipmaps**: upload the `<video>` frame via `texSubImage2D` only on `requestVideoFrameCallback`, then immediately call `gl.generateMipmap(gl.TEXTURE_2D)`.
- Set `TEXTURE_MIN_FILTER = gl.LINEAR_MIPMAP_LINEAR`, `TEXTURE_MAG_FILTER = gl.LINEAR`, `TEXTURE_WRAP_S/T = gl.CLAMP_TO_EDGE`.
- Enable **`EXT_texture_filter_anisotropic`** at `MAX_TEXTURE_MAX_ANISOTROPY_EXT` (typically `16×`)—essential for readable text at slight viewing angles.
- Decode textures in proper **sRGB** (`SRGB8_ALPHA8` / `THREE.SRGBColorSpace`) so light text on Steam's dark blue UI doesn't thin out or darken in mipmaps.
- Size the virtual screen generously (**~45–65° horizontal angular FOV** from the viewer) to match Valve Index's ~13–14 PPD physical panel ceiling.

---

## 3. `getDisplayMedia()` + WebRTC Screen Sharing on Windows & the VR Picker UX Gotcha

### 3.1 Window Capture vs. Full Monitor Capture (Windows WGC)
Windows Chromium captures windows and displays using **Windows Graphics Capture (WGC)** by default (`WebRtcAllowWgcWindowCapturer`).

| Mode | Pros | Windows / Steam Client Caveats |
|---|---|---|
| **Window (`displaySurface: "window"`)** | Shares only the Steam window; preserves privacy and exact window aspect ratio. | 1. **Mandatory yellow OS border** around the captured window (WGC privacy indicator; web apps cannot hide it).<br>2. **Minimizing Steam freezes/blacks out capture** (DWM stops compositing minimized windows—keep Steam restored/unminimized, even if occluded behind another window).<br>3. **Steam CEF popups & launched games won't appear:** Steam is CEF-based; popout chat windows, overlays, and any game you launch spawn separate Win32 HWNDs outside the captured Steam window.<br>4. **DRM:** Widevine-protected trailers/media can render black. |
| **Monitor (`displaySurface: "monitor"`)** | Shows Steam + CEF popups + launched games seamlessly; rock-solid system audio support. | Captures entire monitor (less private; consider a dedicated secondary monitor or virtual display if desired). |

### 3.2 Audio Capture on Windows Chromium (Major 2025–2026 Improvements)
- **System audio (`systemAudio: "include"`):** Supported natively on Windows when sharing a monitor (user still checks *"Share system audio"* in Chrome's picker).
- **Window audio (`windowAudio`, Chrome 141+):** Historically Chrome on Windows could *not* capture audio alongside a single window (`crbug 40947205`). Chrome 141 shipped the `windowAudio` hint (`"window"` | `"system"` | `"exclude"`, ChromeStatus `5072779506089984`), backed on Windows by Chromium's `GetDisplayMediaWindowAudioCapture` / WASAPI process-loopback plumbing (`AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS`, `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`).
  - **Caveat:** `windowAudio` is a *hint* (user consent toggle is still required in the picker), and because Steam plays Store trailer/UI audio from child CEF `steamwebhelper.exe` processes—and games run in their own process trees—test carefully on your target Windows/Chrome version whether `windowAudio: "window"` captures Steam's child audio or whether `windowAudio: "system"` + `restrictOwnAudio: true` is more reliable.
- **Echo elimination (`restrictOwnAudio: true`, Chrome 141+):** **Huge win for a VR lobby.** Passing `audio: { restrictOwnAudio: true }` (ChromeStatus `5067363861004288`, supported on recent Windows & macOS) asks Chrome to exclude the capturing tab's *own* audio output (i.e., your VR lobby's incoming WebRTC voice chat!) from the captured loopback audio so teammates don't hear themselves echoing back.

### 3.3 Focus Control, `contentHint`, and Resolution/FPS Trade-Offs
```js
const controller = new CaptureController();
// Prevent picking Steam from yanking OS focus away from Chrome / SteamVR Desktop View
try { controller.setFocusBehavior('no-focus-change'); } catch {}

const stream = await navigator.mediaDevices.getDisplayMedia({
  video: {
    displaySurface: 'window', // or 'monitor'
    width: { ideal: 1920, max: 2560 },
    height: { ideal: 1080, max: 1440 },
    frameRate: { ideal: 30, max: 60 },
  },
  audio: {
    restrictOwnAudio: true,   // Chrome 141+: exclude lobby voice chat from loopback
    echoCancellation: false,  // preserve clean game/trailer stereo audio
    noiseSuppression: false,
    autoGainControl: false,
  },
  systemAudio: 'include',
  windowAudio: 'window',      // Chrome 141+: or 'system' if child processes miss audio
  surfaceSwitching: 'include',
  selfBrowserSurface: 'exclude',
  controller,
});

const videoTrack = stream.getVideoTracks()[0];
videoTrack.contentHint = 'detail'; // 'detail' or 'text' for Steam UI; switch to 'motion' for trailers/gameplay
```
- **Resolution & FPS sweet spot for Valve Index (~13–14 PPD):**
  - **Steam browsing / reading UI:** **1080p @ 30 fps** with `contentHint = 'detail'` and `degradationPreference = 'maintain-resolution'`. Crisp enough to saturate Valve Index angular resolution at comfortable cinema sizes while keeping GPU/CPU headroom free for 90–144 Hz VR rendering.
  - **Trailers / live gameplay:** **1080p @ 60 fps** with `contentHint = 'motion'` (or **1440p @ 30 fps** only if users lean in closely to read small text and GPU encode load allows it).

### 3.4 CRITICAL UX GOTCHA: Calling `getDisplayMedia()` While Inside `immersive-vr`
- **The hard platform wall:** `navigator.mediaDevices.getDisplayMedia()` requires **transient user activation on a focused 2D document** and spawns an **OS/browser 2D screen-picker modal on the Windows desktop**. Chrome **cannot** render that modal inside an active WebXR `immersive-vr` scene. Calling `getDisplayMedia()` from a WebXR controller `select` callback while immersed either rejects (`NotAllowedError` / `InvalidStateError`) or opens an invisible picker stuck on the 2D monitor.
- **Two practical UX patterns for Valve Index users:**
  1. **Pattern A (Primary — Frictionless): Start sharing on the 2D webpage *before* clicking "Enter VR".**
     - User clicks **"Share Desktop / Steam"** in 2D Chrome on the monitor, picks the window/monitor (with `setFocusBehavior('no-focus-change')`), confirms the preview + audio checkbox, then clicks **"Enter VR"**. The `MediaStream` and WebRTC publisher stay alive seamlessly inside `immersive-vr`.
  2. **Pattern B (Mid-VR Start / Switch without leaving the VR lobby): Use SteamVR Desktop View.**
     - Pressing the Valve Index controller's **System button** opens the SteamVR Dashboard, transitioning the WebXR session's `visibilityState` from `"visible"` to **`"visible-blurred"`**—the `immersive-vr` session **stays alive** (it only pauses XR controller input to the scene).
     - Inside SteamVR Dashboard → **Desktop View**, the user points their Index controller laser at the 2D Chrome window, clicks the 2D **"Share / Switch Screen"** button (which delivers a genuine OS mouse transient user activation!), clicks Chrome's native screen-picker modal right inside the Index, and dismisses the SteamVR Dashboard to return directly to the live VR lobby.
     - **App requirement:** Do *not* disconnect WebRTC or end the `XRSession` on `visibilitychange → "visible-blurred"`; keep a large, VR-pointer-friendly 2D control bar visible on the background Chrome page for exactly this workflow.

---

## 4. Hardware Encode/Decode Codec Recommendations on Windows Chromium (2025–2026)

Windows Chrome exposes GPU encoders/decoders via **Windows Media Foundation** (`MediaFoundationVideoEncodeAccelerator`) and **D3D12** (`D3D12VideoEncodeAccelerator`) across **NVIDIA NVENC**, **Intel QSV**, and **AMD AMF**.

> **Cross-report reconciliation (Steam Frame peer compatibility):** Per [05-steam-frame-window-share-and-codecs.md](05-steam-frame-window-share-and-codecs.md) §2.1–2.2, Steam Frame's SM8650 `iris` VPU hardware-encodes **H.264 and HEVC only** (no HW VP9 or AV1 encode). Therefore, for **bidirectional** Windows Chrome ↔ Steam Frame WebRTC, **H.264** is the primary universal hardware codec, **HEVC** is an optional SDP upgrade when supported, and **AV1/VP9** are Windows-outbound options only if Probe 4 confirms HW decode on Frame.

### 4.1 Codec Ranking for Steam UI + Trailers in a VR Lobby
1. **AV1 (Best for Steam UI + Bandwidth — verify receiver HW decode):**
   - Chrome supports hardware AV1 encode on **RTX 40/50-series, RX 7000/9000-series, and Intel Arc**, plus a highly optimized **`libaom` software encoder** featuring **Screen Content Coding (SCC: IntraBC + palette mode)**.
   - Paired with `contentHint = 'detail'`, AV1 reduces bitrates ~25–40% on text/UI and tames keyframe spikes when scrolling Steam.
   - *Watch-out:* Confirm that *receiving* clients (e.g., Steam Frame / Quest 3 / remote PCs) have hardware AV1 decode; otherwise software `dav1d` decode adds CPU load on the receiver.
2. **H.265 / HEVC (Best for 60 fps Trailers/Gameplay if both ends support HW HEVC):**
   - Native WebRTC H.265 shipped around **Chrome 136+** (ChromeStatus `5153479456456704`) strictly via **Windows Media Foundation hardware encode/decode** (Chrome ships no software HEVC encoder). Very low CPU impact while running SteamVR simultaneously, but negotiates only when both sender and receiver advertise HW HEVC.
3. **H.264 / AVC (Safest Universal Hardware Fallback — Primary Bidirectional Pick with Steam Frame):**
   - Ubiquitous NVENC/QSV/AMF hardware encode/decode with lowest latency and negligible CPU contention alongside SteamVR.
   - *Watch-out:* Lacks screen-content coding tools, so crisp 1080p Steam text needs higher bitrate (**4–8 Mbps**). Also watch occasional Intel iGPU `D3D12VideoEncodeAccelerator` quirks with static frames.
4. **VP9 (Strong Mid-Ground for Text + SVC):**
   - Good static-UI compression and native `L1T3` SVC support; hardware decode is ubiquitous, while hardware encode depends on GPU generation (falls back to `libvpx` software encode on GPUs without VP9 HW encode).

### 4.2 Critical WebRTC Tuning Rules for Crisp Text
- **4:2:0 Chroma Subsampling Reality:** Standard Chrome WebRTC pipelines run **4:2:0** (`NV12`/`I420`). End-to-end hardware **4:4:4** is *not* reliably supported in standard browser WebRTC (often forcing heavy software fallback). On Steam's dark blue/grey UI with small colored text, compensate by keeping resolution high and avoiding downscaling:
  ```js
  const params = sender.getParameters();
  params.degradationPreference = 'maintain-resolution'; // drop FPS, never blur text
  params.encodings[0].maxBitrate = 6_000_000;           // 4–8 Mbps (Chrome's default screen-share cap is too low)
  params.encodings[0].maxFramerate = 30;                // bump to 60 in 'motion' mode
  params.encodings[0].scalabilityMode = 'L1T3';         // temporal SVC only (VP9/AV1) — avoid L2/L3 spatial downscaling
  await sender.setParameters(params);
  ```
- **Dual-GPU Windows laptops:** Force Chrome to the **discrete GPU** in `Windows Settings → System → Display → Graphics` so NVENC/AMF encodes natively and OpenXR/ANGLE avoids cross-GPU texture copies.
- **Verify in production:** Check `chrome://gpu` (Video Encode) and `chrome://webrtc-internals` (`encoderImplementation` / `decoderImplementation`) *while SteamVR is running* to confirm Chrome isn't silently falling back to software encoding.

---

## 5. Fallback Options Comparison (If Browser Limits Bite)

| Approach | When to Consider | Trade-offs vs. Pure Browser WebXR |
|---|---|---|
| **Same Native OpenXR Client on Windows** *(if already building native OpenXR for Steam Frame)* | You want zero friction for Valve Index users sharing Steam + games + voice cleanly. | **Eliminates every browser limit:** WGC with `IsBorderRequired = false` (no yellow border on Win11), native in-VR window picker (zero 2D modal), full WASAPI per-PID/process-tree audio capture, zero-copy GPU NVENC/AMF + optional 4:4:4, direct `XrCompositionLayerQuad`/`Cylinder`, full Valve Index haptics. **Cost:** Windows app build/install/signing instead of opening a URL. |
| **Browser WebXR + Tiny Local Windows Companion Helper** | You want the VR lobby to stay a web app, but need in-VR window picking & clean per-app audio. | A small local tray daemon (WGC/DXGI + WASAPI per-app loopback + NVENC publishing via local WebRTC/WHIP) lets the user pick/switch Steam windows *from inside WebXR UI*. **Cost:** Local install + handling Chrome 147+ Local Network Access (LNA) permission prompts. |

---

## 6. Pitfalls & Assumptions to Confirm with the User

1. **Who is sharing vs. viewing, and over LAN or WAN?**
   - If the lobby signaling / SFU / TURN / helper runs on a **LAN IP** (`192.168.x.x` / `*.local`), note that **Chrome 147+ enforces Local Network Access (LNA) restrictions on WebSockets and WebTransport** from HTTPS pages (requires explicit user permission prompt or proper local-network headers).
   - Over LAN, you can afford **6–10 Mbps** H.264/HEVC/AV1 hardware streams; over WAN/SFU, AV1 + `L1T3` + `contentHint: 'detail'` matters far more.
2. **Exact sharing scope: Steam UI only, or launched games too?**
   - If users will click "Play" inside Steam and expect friends to see the game too, **`displaySurface: "window"` on Steam will NOT follow into the launched game window**—default to `"monitor"` (or instruct users to share their monitor).
3. **Browser version floor:**
   - Crisp compositor screens via `XRQuadLayer`/`XRCylinderLayer` require **Chrome/Edge 147+** (and **SteamVR 2.19+** for curved `XRCylinderLayer`).
   - `windowAudio` + `restrictOwnAudio` require **Chrome/Edge 141+**. Confirm whether all Windows users can stay on current Chrome/Edge.
4. **GPU & VRAM contention on the Valve Index PC:**
   - Simultaneously rendering SteamVR (Index @ 90–144 Hz, ~2016×2240/eye) + capturing desktop via WGC + encoding WebRTC video + decoding other lobby participants' screens can saturate mid-range GPUs; verify what GPUs the Windows Index host(s) run (NVENC RTX 30/40/50 vs older cards).
5. **SteamVR audio device routing:**
   - Ensure SteamVR mirrors/routes desktop audio consistently with the Windows default playback device that Chromium's WASAPI loopback captures (Valve Index uses its own NVIDIA/AMD DisplayPort HDMI audio endpoint when SteamVR starts, which can change the Windows default audio device mid-session!).

---

## 7. Exact Sources & URLs Cited

- **Upstream reference:** `https://github.com/saphid/chromium-webxr-steam-frame`
- **Chrome Release Notes:**
  - Chrome 147 (WebXR Layers, Plane Detection, LNA WebSockets/WebTransport): `https://developer.chrome.com/release-notes/147`
  - Chrome 141 (`restrictOwnAudio`, `windowAudio` screen-capture updates): `https://developer.chrome.com/release-notes/141`
  - Chrome 136 (HEVC/H.265 platform media & WebRTC rollout): `https://developer.chrome.com/release-notes/136`
- **Chrome Platform Status & Chromium Issue Tracker:**
  - WebXR Layers: `https://www.chromestatus.com/feature/6634466544058368` (tracking bug `https://issues.chromium.org/issues/40700985`)
  - WebXR Hand Input Module Level 1 (Chrome 131): `https://www.chromestatus.com/feature/5719474055413760`
  - WebXR/WebGPU Integration (`XRGPUBinding`): `https://www.chromestatus.com/feature/5077077997649920`
  - `windowAudio` for `getDisplayMedia()` (Chrome 141): `https://www.chromestatus.com/feature/5072779506089984` (tracking bug `https://issues.chromium.org/issues/40947205`)
  - `restrictOwnAudio` (Chrome 141): `https://www.chromestatus.com/feature/5067363861004288`
  - H.265 (HEVC) in WebRTC: `https://www.chromestatus.com/feature/5153479456456704`
- **W3C / Immersive Web Specifications & Registries:**
  - WebXR Layers API Level 1: `https://immersive-web.github.io/layers/`
  - WebXR/WebGPU Binding Module Level 1: `https://immersive-web.github.io/webxr-webgpu-binding/`
  - WebXR Input Profiles (`valve-index`): `https://github.com/immersive-web/webxr-input-profiles`
  - W3C Screen Capture API: `https://w3c.github.io/mediacapture-screen-share/`
- **MDN Web Docs & Framework Examples:**
  - `XRQuadLayer`: `https://developer.mozilla.org/en-US/docs/Web/API/XRQuadLayer`
  - `XRMediaBinding`: `https://developer.mozilla.org/en-US/docs/Web/API/XRMediaBinding`
  - `MediaDevices.getDisplayMedia()`: `https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia`
  - `CaptureController.setFocusBehavior()`: `https://developer.mozilla.org/en-US/docs/Web/API/CaptureController/setFocusBehavior`
  - Three.js WebXR Layers example: `https://threejs.org/examples/webxr_vr_layers.html`
  - Three.js WebXR Video example: `https://threejs.org/examples/webxr_vr_video.html`
