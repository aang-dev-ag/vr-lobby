# Raw Research Reference: Windows Browser WebXR + WebGL2 (Valve Index / SteamVR) & Browser Desktop / Steam Window Screen Sharing (2025–2026)

- **Research Date:** 2026-12-26
- **Target Use Case:** Windows PC VR user on a **Valve Index** (via **SteamVR**) joining a browser-based **WebXR + WebGL2** VR lobby and sharing their Windows desktop or Steam client window (plus audio) into the VR lobby via **`getDisplayMedia()` + WebRTC**, while keeping UI text crisp and readable inside the headset.
- **Primary Reference:** hardware-verified Steam Frame Chromium/WebXR notes.

---

## 1. Empirical Context (Verified Chromium WebXR Notes)

Hardware-verified Steam Frame Chromium/WebXR notes provide direct empirical ground truth about Chromium's OpenXR implementation and SteamVR behavior as of September 2026 (Chromium 154–156, SteamVR 2.17.10), as well as the exact divergence between **Windows** and **Linux/Steam Frame**:

- **Windows vs. Linux OpenXR compilation & wiring (lines 12–47):**
  - Chromium M154 was the first release to add `is_linux` to `enable_openxr` in `device/vr/buildflags/buildflags.gni`, with `checkout_openxr = true`.
  - However, `content/services/isolated_xr_device/xr_runtime_provider.cc` (verified on Chromium 154, 155, and `main` on 2026-09-25) only instantiates the OpenXR device under **`ENABLE_OPENXR && IS_WIN`**.
  - On Linux/Steam Frame, enabling OpenXR required two unmerged/in-progress Chromium CLs (Chromium bug `506004811`): CL `8441736` (XR device service Linux sandbox; merged by 2026-09-27, still refusing `getsockopt`) and CL `8132979` (`OpenXrPlatformHelperLinux`, keeping `kOpenXR` off by default so `--enable-features=OpenXR` was required), plus disabling the seccomp sandbox (`--disable-seccomp-filter-sandbox`) because SteamVR calls `getsockopt(SOL_SOCKET, SO_PEERCRED)` inside `xrCreateInstance` (arm64 syscall 209) and reads `/proc/self/status` through Chrome's file broker (`VRInitError_Init_Internal`, tracked in `utzcoz/chromium-webxr-linux#5` and `#7`, packaged in `saphid/chromium-webxr-steam-frame`).
  - **Key takeaway for Windows:** None of those Linux build/patch/sandbox barriers apply on Windows. Stock Chrome and Edge on Windows compile and enable OpenXR out of the box via `ENABLE_OPENXR && IS_WIN` inside Chromium's Windows isolated XR device service / AppContainer path.
- **Empirical SteamVR + Chromium WebXR session behavior (lines 101–138, Chromium `156.0.8071.0` + SteamVR `2.17.10`, verified 2026-09-26 / 2026-09-27):**
  - On `requestSession('immersive-vr')`, SteamVR transitions the browser from `VRApplication_OpenXRInstance` to `VRApplication_OpenXRScene` and grants scene focus; `xrEndFrame` submits both projection views to the SteamVR compositor.
  - Three.js `webxr_vr_video` (`https://threejs.org/examples/webxr_vr_video.html`) rendered stereo 360 video cleanly in 3D after pressing Enter VR.
  - Frame pacing held 72 fps (13.9–14 ms/frame over 16 s on Frame hardware) with SteamVR dropping frames only at startup.
  - **Controller + Hand simultaneous exposure:** SteamVR exposed a controller as a `tracked-pointer` with an `xr-standard` gamepad **and** a **25-joint `XRHand`** with poses on every frame (`squeezestart`/`squeeze` fired on physical squeeze).
  - **Haptics gap:** Haptics were **not exposed** (`gamepad.hapticActuators` empty / no actuators exposed through Chromium OpenXR).
  - **Alpha transparency interaction with SteamVR:** Wherever the WebXR page left transparent pixels in the projection layer outside the playspace on Frame, SteamVR composited passthrough behind them—an important detail when configuring alpha clearing and `blendTextureSourceAlpha` for underlay composition layers.
  - **Steam overlay preload caution (lines 123–126):** On Linux, launching Chromium *through Steam* preloaded `gameoverlayrenderer.so` and crashed Chromium's zygote after ~30 s (requiring stripping it from `LD_PRELOAD`). On Windows, launching Chrome normally from the desktop avoids Steam's injected game overlay hook entirely.

---

## 2. Windows Browser WebXR + WebGL2 + Valve Index Compatibility (2025–2026)

### 2.1 Windows Desktop Browser Support Matrix

| Browser (Windows Desktop) | Engine | Immersive WebXR via SteamVR OpenXR | WebXR Hand Input (`XRHand`) | WebXR Layers (`XRQuadLayer` / `XRCylinderLayer`) | Recommendation |
|---|---|---|---|---|---|
| **Google Chrome** | Blink / Chromium | **Full (default enabled)** | **Shipped (M131+)** | **Shipped (M147+, April 2026)** | **Primary target** |
| **Microsoft Edge** | Blink / Chromium | **Full (default enabled)** | **Shipped (Chromium parity)** | **Shipped (M147+ parity)** | **Primary target (pre-installed on Win11)** |
| **Brave** | Blink / Chromium | **Partial / inconsistent** | Chromium parity when unblocked | Chromium parity when unblocked | **Best-effort only** — Shields / device-sensor anti-fingerprinting frequently interfere with WebXR permissions and OpenXR handshakes |
| **Opera** | Blink / Chromium | **Engine-capable, spotty PC VR** | Chromium parity | Chromium parity | **Not recommended** — less PC VR / SteamVR testing and occasional handoff regressions |
| **Mozilla Firefox** | Gecko | **Not supported** | **Not supported** | **Not supported** | **Disqualified** — Desktop Firefox never shipped modern W3C WebXR (legacy WebVR removed; standalone Gecko XR fork *Wolvic* is headset-only, not Windows desktop) |

### 2.2 Chromium OpenXR Backend on Windows & SteamVR Prerequisites
- **Backend architecture (`device/vr/openxr`):** Chromium has removed legacy Windows VR backends (OpenVR, Windows Mixed Reality native, legacy Oculus SDK). OpenXR is the sole desktop VR backend in Chromium on Windows, enabled by default (`ENABLE_OPENXR && IS_WIN`) with no flags required (`--enable-features=OpenXR` is unnecessary on Windows; `--force-webxr-runtime=openxr` is only useful for diagnostics).
- **Mandatory SteamVR configuration:** Chromium queries the Windows system active OpenXR runtime (registry key `HKLM\SOFTWARE\Khronos\OpenXR\1\ActiveRuntime`). If Meta Quest Link, Virtual Desktop, or Windows Mixed Reality owns that key instead of SteamVR, Valve Index sessions will fail (`isSessionSupported('immersive-vr')` returns `false` or launches the wrong runtime).
  - User verification path: **SteamVR → Hamburger Menu → Settings → OpenXR → "Set SteamVR as OpenXR Runtime"**.
- **Known Windows SteamVR + Chromium failure modes:**
  - **Stuck *"Google Chrome / Next up..."* card in the Index:** Caused by focus/sandbox handshake glitches in Chromium's isolated XR device process or SteamVR starting *after* Chrome. Fix: fully close Chrome and SteamVR, launch SteamVR first, confirm Index tracking, then launch Chrome and accept the browser's VR device permission prompt.
  - **Non-standard SteamVR install directory ACLs:** Chromium's Windows XR process runs inside a restricted AppContainer sandbox; non-standard folder permissions on SteamVR's OpenXR runtime JSON / DLLs can prevent `xrCreateInstance` from loading the runtime.

### 2.3 Valve Index Hardware & WebXR API Mapping

#### Controller Input Profile (`valve-index`)
- **OpenXR path:** SteamVR translates Valve Index Controllers (Knuckles) into OpenXR interaction profile `/interaction_profiles/valve/index_controller`.
- **WebXR Input Profiles Registry (`immersive-web/webxr-input-profiles`):**
  - Primary profile ID: **`"valve-index"`**
  - Typical `XRInputSource.profiles` fallback chain reported to web apps:
    ```json
    ["valve-index", "htc-vive", "generic-trigger-squeeze-touchpad-thumbstick"]
    ```
  - 3D controller `.glb` models, button animations, and axis mappings are packaged under `@webxr-input-profiles/registry` and `@webxr-input-profiles/assets` keyed by `"valve-index"`.
  - Standard `xr-standard` gamepad mapping exposes trigger (analog + press), squeeze/grip (force/capacitive), thumbstick (2 axes + press), pill trackpad (2 axes + touch/press), and A/B buttons.
- **Haptics limitation:** Do not rely on `inputSource.gamepad.hapticActuators` on Windows Chrome + SteamVR; Chromium's OpenXR input path has historically lacked reliable actuator exposure (also verified absent on Chromium 156 + SteamVR 2.17.10 in hardware-verified notes).

#### Capacitive Finger Tracking & WebXR Hand Input (`webxr-hand-input`)
- **Browser status:** **WebXR Hand Input Module - Level 1** shipped in **Chrome 131** across Desktop (Windows OpenXR) and Android (ChromeStatus feature ID `5719474055413760`; internal feature/flag `WebXRHandInput` / `#webxr-hand-input`).
- **Chromium OpenXR pipeline (`device/vr/openxr/openxr_hand_tracker.cc`):**
  - Calls `xrCreateHandTrackerEXT` and per-frame `xrLocateHandJointsEXT` via OpenXR extension **`XR_EXT_hand_tracking`**, filling `joint_locations_buffer_` with 25 standardized skeletal `XRJointSpace` poses (wrist, thumb, metacarpals, phalanges, tips, plus joint radii) sent over Mojo to Blink as `XRInputSource.hand` (`XRHand`).
  - Uses **`XR_EXT_hand_tracking_data_source`** to distinguish:
    - `XR_HAND_TRACKING_DATA_SOURCE_UNOBSTRUCTED_EXT` (optical camera bare-hand tracking), vs.
    - `XR_HAND_TRACKING_DATA_SOURCE_CONTROLLER_EXT` (skeletal finger poses synthesized from controller capacitive sensors and IMUs—the exact mechanism SteamVR uses for Valve Index Knuckles).
- **App integration rule:** Always request `'hand-tracking'` inside **`optionalFeatures`** (never `requiredFeatures`) so the session still starts if a user disables hand data or uses controllers without skeletal synthesis. Check both `source.gamepad` and `source.hand` on each `XRInputSource` (SteamVR commonly exposes both simultaneously on the same source).

#### Display Refresh Rates (80 / 90 / 120 / 144 Hz) & Frame Budgets
- **Hardware modes:** Valve Index supports **80 Hz, 90 Hz, 120 Hz, and 144 Hz**.
- **WebXR Frame Rate API limitation on SteamVR:** Chromium implements `XRSession.frameRate`, `XRSession.supportedFrameRates`, `XRSession.updateTargetFrameRate(rate)`, and the `frameratechange` event on top of the vendor OpenXR extension **`XR_FB_display_refresh_rate`**.
  - `XR_FB_display_refresh_rate` is a Meta/Facebook vendor extension (`XR_FB_*`) and is **not generally exposed by desktop SteamVR for Valve Index**.
  - Consequently, `session.supportedFrameRates` will typically be `null`/empty or `updateTargetFrameRate()` will be unavailable on Index.
- **Actual behavior on Index:** SteamVR's user-configured refresh rate (SteamVR Settings → Video → Refresh Rate) dictates the OpenXR frame timing and `session.requestAnimationFrame()` cadence automatically.
- **Strict GPU/CPU frame budgets (must coexist with WGC screen capture + WebRTC encode/decode):**

| Valve Index Refresh Rate | Frame Budget (Total GPU + JS) | Notes |
|---|---|---|
| **80 Hz** | `12.50 ms` | Comfortable headroom for mid-range GPUs running VR + 1080p60 encode |
| **90 Hz** (default) | `11.11 ms` | Standard target; recommend advising users to use 90 Hz if sharing 60 fps desktop |
| **120 Hz** | `8.33 ms` | Tight when combined with WGC capture + software encode; requires hardware NVENC/AMF/QSV |
| **144 Hz** | `6.94 ms` | Very tight; any synchronous `texImage2D` or un-throttled `generateMipmap` risks SteamVR motion smoothing / reprojection |

#### Eye Resolution, PPD, Barrel Distortion Oversampling & `framebufferScaleFactor`
- **Valve Index physical display:** **1440 × 1600 pixels per eye** (LCD RGB stripe subpixels, ~108°–114° horizontal FOV → roughly **~13–14 PPD [pixels per degree]**).
- **SteamVR 100% recommended render resolution:** **~2016 × 2240 pixels per eye** (~1.4× linear multiplier over panel resolution) to compensate for optical pincushion/barrel distortion so central pixels stay ~1:1 after lens warp. User global/per-app SteamVR Render Resolution sliders scale this target further.
- **WebXR API mapping:**
  - `XRWebGLLayer.getNativeFramebufferScaleFactor(session)` returns the ratio mapping the default `XRWebGLLayer` size to the runtime's native recommended framebuffer resolution (or pass `scaleFactor` into `XRWebGLBinding.createProjectionLayer({ scaleFactor })`).
  - **Architectural insight:** Do **not** raise projection-layer `scaleFactor` above `1.0` solely to sharpen virtual desktop text—doing so quadruples pixel fill across the entire stereo scene (2 × ~2016 × 2240 × scale²) while still suffering double resampling. Keep the 3D lobby eye buffer at `<= 1.0` and put virtual desktop screens into **WebXR Layers (`XRQuadLayer` / `XRCylinderLayer`)**.

#### Stereo Rendering in WebGL2 & Multiview (`OVR_multiview2` / `OCULUS_multiview`)
- **Desktop Windows Chrome reality:**
  - `OVR_multiview2` (WebGL2 draft/extension for single-pass stereo into `TEXTURE_2D_ARRAY`) is **not enabled out of the box** in standard desktop Windows Chrome/Edge (`gl.getExtension('OVR_multiview2')` generally returns `null`).
  - `OCULUS_multiview` (adds MSAA support to multiview) is a vendor extension shipped primarily in **Meta Quest Browser** (standalone Android XR), not standard Windows Chrome/Edge.
- **Required path on Windows:** Render stereo views sequentially via `for (const view of pose.views)` into side-by-side viewports on `XRWebGLLayer` or into `XRProjectionLayer` subimages (`xrWebGLBinding.getViewSubImage(projectionLayer, view)`). For a lightweight VR lobby (low-poly room, avatar rigs, pointers, and compositor screen quads), sequential stereo draw-call overhead on a Windows PC VR GPU is negligible.

### 2.4 WebGL2 vs. WebGPU in WebXR (`XRGPUBinding`) — 2026 Status
- **WebGL2 is unequivocally the production path in late 2026** for stock Windows Chrome and Edge users.
- **WebXR/WebGPU Binding (`XRGPUBinding`, W3C Editor's Draft `immersive-web/webxr-webgpu-binding`):**
  - Tracked on Chrome Platform Status as **Feature ID `5077077997649920`** (*WebXR/WebGPU integration*, component `Blink>WebXR`, owner `bajones@chromium.org`).
  - Experimental support landed around **Chrome 135 (March 2025)** for Windows and Android, and through 2026 remains in **dev trial / experimental flag stage** (`#webxr-webgpu-binding` / `--enable-features=WebXRWebGPUBinding`, often requiring WebXR Projection Layers).
  - API shape differs meaningfully from WebGL2:
    ```js
    const xrSession = await navigator.xr.requestSession('immersive-vr', {
      requiredFeatures: ['webgpu'],
    });
    const gpuAdapter = await navigator.gpu.requestAdapter({ xrCompatible: true });
    const gpuDevice = await gpuAdapter.requestDevice();
    const xrGpuBinding = new XRGPUBinding(xrSession, gpuDevice);
    const projectionLayer = xrGpuBinding.createProjectionLayer();
    ```
  - **Key differences & gaps:** `XRView.projectionMatrix` uses WebGPU's **`[0, 1]`** clip-space depth range (vs. WebGL's `[-1, 1]`), and feature parity for advanced WebXR capabilities (multiview, raw camera access, space warp, depth sensing) is rolling and milestone-dependent. Not usable for zero-flag Windows browser deployment in 2026.

### 2.5 Lightweight WebGL2 + WebXR Rendering Frameworks Comparison

| Option | WebXR Layers (`XRQuadLayer` / `XRCylinderLayer`) Support | Bundle / Architectural Footprint | Strengths & Weaknesses for Shared-Screen VR Lobby |
|---|---|---|---|
| **Three.js** | **Built-in & extensible:** `WebXRManager` exposes `renderer.xr.getBaseLayer()` and `renderer.xr.getBinding()`; official `webxr_vr_layers` example shows projection + quad/cylinder layers. | Medium (tree-shakeable ES modules, ~150–200 KB min+gz core) | **Best balanced choice.** Massive WebXR community, easy `VideoTexture` fallback, straightforward to add custom `XRQuadLayer` + underlay punch-through mesh in the scene graph. |
| **Raw WebGL2 + `twgl.js`** | **100% direct control** over `XRWebGLBinding`, `createProjectionLayer()`, `createQuadLayer()`, `createCylinderLayer()`, `texSubImage2D`, and underlay alpha state. | Tiny (~10–25 KB min+gz) | **Best if lobby 3D visuals are minimal** (room shell + simple avatars + laser pointers + cinema screen). Zero framework indirection fighting Chrome 147 WebXR Layers or `requestVideoFrameCallback` uploads. |
| **Babylon.js** | **First-class:** Modular `WebXRLayers` feature via `WebXRFeaturesManager.enableFeature(WebXRFeatureName.LAYERS, "stable")`, `layers.isLayerTypeSupported("XRQuadLayer")`, supports both `XRWebGLBinding` and `XRGPUBinding`. | Heavy (~400 KB–1+ MB min+gz depending on tree-shaking) | Strongest built-in XR features (teleportation, controller models, 3D GUI, layer abstractions), but heavier than needed if the lobby is lightweight. |
| **PlayCanvas** | **Supported** via `app.xr` optional features (layers, foveated rendering, MSAA tuning). | Medium (~200–350 KB min+gz) | Good performance and clean JS/TS API, though smaller WebXR Layers reference ecosystem than Three.js/Babylon.js. |
| **Wonderland Engine** | **Native since v1.5.0 (Dec 2025)** via `layers` feature flag. | WASM + WebGL2 runtime, editor-centric | Purpose-built for ultra-fast WebXR, especially standalone Quest; editor-centric pipeline and licensing make it unnecessarily heavyweight for a pure code-driven web lobby. |

---

## 3. Crisp Text Rendering in WebXR: WebXR Layers vs. Eye-Buffer Fallback

### 3.1 Root Cause of Blurry Text in Standard `XRWebGLLayer`
Rendering a 1920×1080 or 2560×1440 shared desktop into a standard `XRWebGLLayer` subjects every glyph to **two lossy resampling stages**:
1. **Scene rasterization pass:** The video texture is sampled onto a 3D quad inside the WebGL eye buffer, where a comfortably sized virtual monitor occupies only a fraction of the ~2016×2240 eye buffer (often only ~600–1000 px across), discarding high-frequency horizontal/vertical stroke detail on small 11–14 px Steam UI fonts.
2. **Runtime lens-distortion pass:** SteamVR's compositor resamples that already-downsampled eye buffer a second time to apply chromatic aberration + barrel-distortion warp onto the Index's 1440×1600 physical LCDs.

### 3.2 WebXR Layers API Level 1 (`XRQuadLayer` / `XRCylinderLayer`) — 2026 Breakthrough
- **Chrome Shipping Status:**
  - **Shipped in Chrome 147 (April 2026)** across **Desktop (Windows OpenXR)** and Android!
  - Chrome Platform Status Feature ID: **`6634466544058368`**
  - Chromium Master Tracking Bug: **`issues.chromium.org/issues/40700985`** (`Blink>WebXR`, *"support for WebXR Layers"*)
  - Chrome 147 Release Notes: `https://developer.chrome.com/release-notes/147`
- **Supported WebGL Layer Types in Chrome 147+ (`XRWebGLBinding`):**
  - `XRProjectionLayer` (replaces legacy `XRWebGLLayer` as the primary 3D scene layer; supports native color/depth textures and texture arrays)
  - `XRQuadLayer` (flat 2D rectangular surface in 3D space with zero thickness — ideal for crisp desktop monitors and Steam windows)
  - `XRCylinderLayer` (curved cylindrical surface — ideal for wide virtual cinema / ultrawide Steam screens)
  - `XREquirectLayer` (360°/180° media)
- **SteamVR OpenXR Runtime Layer Support:**
  - **`XrCompositionLayerQuad`:** Core OpenXR 1.0 structure (not an extension); supported by SteamVR since early OpenXR releases.
  - **`XR_KHR_composition_layer_cylinder`:** Added natively in **SteamVR 2.19** for **both Windows PC VR and Steam Frame**.
  - **Combined result:** On Windows Chrome/Edge 147+ with SteamVR 2.19+, both flat (`XRQuadLayer`) and curved (`XRCylinderLayer`) desktop screens bypass the WebGL eye buffer completely and are sampled **once** directly by SteamVR's compositor with fresh pose data (lower latency, asynchronous reprojection at 90–144 Hz, and zero double-resampling blur).

### 3.3 Critical Chrome Gap: `XRMediaBinding` Is NOT Shipped → Use `XRWebGLBinding` + `requestVideoFrameCallback()`
- **Verification (MDN / caniuse / webxr.fyi):** `XRMediaBinding` (the WebXR Layers interface that binds an `HTMLVideoElement` directly to a compositor quad/cylinder layer without touching WebGL) is **not supported / not shipped by default in stable Chrome/Chromium** (Meta Quest Browser implemented it, but desktop Chrome remains WebGL-binding-only).
- **Working high-efficiency pattern on Chrome 147+:**
  1. Request `'layers'` in `optionalFeatures` on `requestSession('immersive-vr', ...)`.
  2. Create both an `XRProjectionLayer` (for the 3D VR lobby) and an `XRQuadLayer` (or `XRCylinderLayer`) sized to the exact incoming WebRTC video dimensions (`video.videoWidth × video.videoHeight`, e.g., `1920 × 1080`) using `XRWebGLBinding`.
  3. Use `video.requestVideoFrameCallback()` to mark a `videoDirty = true` flag **only when a new decoded video frame arrives** (30–60 Hz, NOT every 120–144 Hz XR animation frame!).
  4. Inside the XR `requestAnimationFrame` callback, when `videoDirty || quadLayer.needsRedraw` is true, acquire `binding.getSubImage(quadLayer, frame)` and upload the `<video>` directly into `subImage.colorTexture` via `gl.texSubImage2D` (or draw a fullscreen textured quad into an FBO attached to `subImage.colorTexture` if flip-Y / color conversion is required).

```js
// Feature-detect WebXR Layers (Chrome/Edge 147+ on Windows OpenXR)
const supportsLayers =
  typeof XRWebGLBinding !== 'undefined' &&
  typeof XRWebGLBinding.prototype.createQuadLayer === 'function';

const session = await navigator.xr.requestSession('immersive-vr', {
  optionalFeatures: ['local-floor', 'hand-tracking', 'layers', 'depth-sorted-layers'],
});

const glBinding = new XRWebGLBinding(session, gl);
const refSpace = await session.requestReferenceSpace('local-floor');

const projLayer = glBinding.createProjectionLayer({
  textureType: 'texture',
  depthFormat: gl.DEPTH_COMPONENT24,
  scaleFactor: 1.0,
});
// Required if placing quadLayer BEHIND projLayer (underlay punch-through):
projLayer.blendTextureSourceAlpha = true;

const quadLayer = glBinding.createQuadLayer({
  space: refSpace,
  viewPixelWidth: 1920,
  viewPixelHeight: 1080,
  width: 2.4,   // meters (half-width is 1.2 m in spec — note: check width/height vs half-extents!)
  height: 1.35, // 16:9 aspect ratio; Note: XRQuadLayerInit width/height are HALF-widths in W3C spec!
  // IMPORTANT W3C SPEC GOTCHA:
  // In WebXR Layers Level 1, XRQuadLayerInit.width and .height are HALF-width and HALF-height
  // (e.g., width: 1.2, height: 0.675 produces a 2.4m x 1.35m screen)!
  transform: new XRRigidTransform({ x: 0, y: 1.6, z: -2.2 }),
  layout: 'mono',
  isStatic: false,
});

// Underlay order: quadLayer first, 3D lobby projLayer second
session.updateRenderState({ layers: [quadLayer, projLayer] });

let videoDirty = true;
function onVideoFrame() {
  videoDirty = true;
  videoEl.requestVideoFrameCallback(onVideoFrame);
}
videoEl.requestVideoFrameCallback(onVideoFrame);

function onXRFrame(time, frame) {
  session.requestAnimationFrame(onXRFrame);

  // 1. Update quadLayer swapchain ONLY when a new 30/60fps video frame arrived (or swapchain needsRedraw)
  if ((videoDirty || quadLayer.needsRedraw) && videoEl.readyState >= 2) {
    const subImage = glBinding.getSubImage(quadLayer, frame);
    gl.bindTexture(gl.TEXTURE_2D, subImage.colorTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, videoEl);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    videoDirty = false;
  }

  // 2. Render 3D lobby into projLayer (with alpha-0 punch-through quad matching quadLayer transform)
  // ...
}
```
*(Critical spec detail noted inline: in the W3C WebXR Layers Level 1 spec, `XRQuadLayerInit.width` and `XRQuadLayerInit.height` are **half-width** and **half-height** in meters, so a 2.4 m × 1.35 m cinema screen uses `width: 1.2, height: 0.675`! Also verify `UNPACK_FLIP_Y_WEBGL` vs FBO blit orientation on Windows ANGLE D3D11/OpenXR during initial bring-up, as swapchain texture origin conventions should be smoke-tested.)*

### 3.4 Depth Occlusion Between `XRQuadLayer` and the 3D Lobby
- **Default behavior (no cross-layer depth testing):** Per the W3C WebXR Layers spec, layers in `session.updateRenderState({ layers: [...] })` composite strictly in **array order (back-to-front painter's order)** using source-over alpha blending when `layer.blendTextureSourceAlpha = true`.
  - If you place `[projLayer, quadLayer]` (overlay), the screen floats *over* avatars, hands, and controller laser pointers even when they stand in front of it.
- **Standard production fix — Underlay + Alpha Punch-Through:**
  1. Order layers as **`[quadLayer, projLayer]`** and set **`projLayer.blendTextureSourceAlpha = true`**.
  2. Clear `projLayer` to opaque background (`gl.clearColor(r, g, b, 1.0)`) — *never* leave random alpha `< 1.0` in the room background, or SteamVR may bleed passthrough/black behind the room (as observed on Frame in hardware-verified notes).
  3. Render all opaque room geometry behind the screen first (or rely on standard depth testing).
  4. Render a **hole-punch quad mesh** in the 3D scene at the **exact world-space transform and physical size** of `quadLayer` with:
     - `gl.disable(gl.BLEND)` (crucial: overwrite destination alpha directly to `0.0` rather than blending!),
     - `gl.colorMask(true, true, true, true)`,
     - `gl.depthMask(true)` / `gl.enable(gl.DEPTH_TEST)`,
     - Fragment shader outputting `vec4(0.0, 0.0, 0.0, 0.0)`.
  5. Render foreground objects (avatars, controllers, laser pointers, tooltips) normally with alpha `1.0` (or proper premultiplied alpha). Anything closer to the viewer than the hole-punch quad passes the depth test and writes opaque pixels over the hole; everywhere else, `alpha = 0.0` lets SteamVR's compositor display the razor-sharp `XRQuadLayer` underneath!
- **Optional spec feature — `depth-sorted-layers`:** When an `XRSession` is granted `'depth-sorted-layers'`, `usesDepthValues` becomes `true` and the compositor depth-tests `XRQuadLayer`/`XRCylinderLayer` directly against `XRProjectionLayer.depthStencilTexture`. Treat this as a progressive enhancement only—always implement underlay punch-through as the portable baseline because OpenXR runtime support for depth-sorted composition layers varies.

### 3.5 Eye-Buffer Fallback Engineering (Chromium <147 or Layers Rejected)
When WebXR Layers are unavailable, render into `XRWebGLLayer` using every WebGL2 sampling optimization:
- **WebGL2 native NPOT mipmaps:** Unlike WebGL1, WebGL2 supports `gl.generateMipmap(gl.TEXTURE_2D)` on non-power-of-two video textures (e.g., `1920×1080`, `2560×1440`). Call `texSubImage2D` + `generateMipmap` **only inside `requestVideoFrameCallback()`** (30–60×/sec, never at 144 Hz).
- **Trilinear + Max Anisotropic Filtering:**
  ```js
  const anisoExt =
    gl.getExtension('EXT_texture_filter_anisotropic') ||
    gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (anisoExt) {
    const maxAniso = gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT); // typically 16
    gl.texParameterf(gl.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, maxAniso);
  }
  ```
- **Correct sRGB decoding:** Upload/sample video textures in sRGB (`gl.SRGB8_ALPHA8` or Three.js `texture.colorSpace = THREE.SRGBColorSpace`) so mipmap averaging runs in linear light; gamma-incorrect mipmaps crush thin white/grey text on Steam's dark blue UI.
- **Angular screen sizing:** Size the virtual monitor to span **~45°–65° horizontal FOV** from the seated/standing lobby viewer so 1080p desktop text approaches a 1:1 ratio with Valve Index's ~13–14 PPD physical panel resolution.

---

## 4. Browser Screen Sharing (`getDisplayMedia()`) + Audio + VR Picker UX on Windows

### 4.1 Windows Graphics Capture (WGC) Mechanics & Steam Client Quirks
Chromium on Windows uses **Windows Graphics Capture (`Windows.Graphics.Capture` / WGC)** by default for both window and screen capture (controlled internally by `WebRtcAllowWgcWindowCapturer` and `AllowWgcScreenCapturer`).

- **Mandatory Yellow Privacy Border:** WGC draws a thin yellow border around the captured window/display at the Windows OS level. Web applications **cannot** hide or disable this border (only native desktop apps on Windows 11 calling WinRT `GraphicsCaptureSession.IsBorderRequired = false`, or Chromium launched with `--disable-features=WebRtcAllowWgcWindowCapturer,AllowWgcScreenCapturer` to force legacy GDI/DXGI fallback, can remove it—note that disabling WGC breaks capture of many DirectX/GPU-accelerated windows).
- **Minimized Window Freeze (`ProcessFrame failed`):** WGC relies on Windows Desktop Window Manager (DWM) composition. When the captured Steam window is **minimized**, DWM stops producing frames and the WebRTC stream freezes on a stale frame or goes black.
  - **Workaround:** Instruct users **not to minimize** Steam; keeping Steam *restored* (even completely occluded behind Chrome or another window) continues capturing reliably under WGC.
- **Steam CEF Architecture & Launched Game Isolation:**
  - The Steam desktop client is built on **Chromium Embedded Framework (CEF)** with GPU acceleration and multiple child processes (`steamwebhelper.exe`) and top-level/popup Win32 HWNDs.
  - Capturing the main Steam window (`displaySurface: "window"`) **only** captures that specific HWND: popout chat windows, Steam browser popups, and **any game launched from Steam** open in separate HWNDs and will **not** appear in the stream.
  - **Rule of thumb:** If the lobby workflow is "browse Steam Store/Library together *and* watch someone launch a game," guide users to pick **Entire Screen (`displaySurface: "monitor"`)** rather than a single window.
- **DRM / Protected Video:** Hardware-protected Widevine/PlayReady streams inside embedded webviews can black out under WGC capture.

### 4.2 Audio Capture on Windows Chromium (2025–2026)

| Option / Feature | Chrome Milestone & IDs | Windows Behavior & Lobby Relevance |
|---|---|---|
| **`systemAudio: "include"`** | Stable (multi-year) | Offers *"Share system audio"* toggle in Chrome's picker when sharing an **Entire Screen**. Native Windows loopback support (unlike macOS/Linux historical gaps). User must still check the consent checkbox. |
| **`windowAudio: "window" \| "system" \| "exclude"`** | **Chrome 141** (late 2025)<br>ChromeStatus: **`5072779506089984`**<br>CRBug: **`40947205`** (`GetDisplayMediaWindowAudioCapture`) | Fixes historical Chrome inability to capture audio when sharing a single **Window** on Windows. Under the hood, Chromium integrates Windows Core Audio **WASAPI process loopback** (`ActivateAudioInterfaceAsync`, `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK`, `AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS`, `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`, device IDs like `applicationLoopback:<pid>`).<br>**Caveats:** `windowAudio` is a *hint* in `DisplayMediaStreamOptions`; user consent toggle in the picker is still mandatory. Because Steam emits web/trailer audio from child `steamwebhelper.exe` processes (and launched games run in separate PIDs), verify on the target Windows/Chrome build whether `"window"` includes Steam's full process tree or whether `"system"` + `restrictOwnAudio: true` is more reliable. |
| **`restrictOwnAudio: true`** | **Chrome 141** (late 2025)<br>ChromeStatus: **`5067363861004288`** | **`MediaTrackConstraints` boolean property** that filters out audio generated by the capturing browser document/tab itself during system/display audio loopback (supported on recent Windows and macOS; falls back gracefully to `false` on unsupported OSes).<br>**Critical for VR lobbies:** Prevents the VR lobby's own incoming WebRTC voice chat from looping back into the shared desktop audio and echoing teammates' voices! |
| **Voice DSP flags (`echoCancellation`, `noiseSuppression`, `autoGainControl`)** | Standard WebRTC | Explicitly set all three to **`false`** on the `getDisplayMedia()` audio track (keeping them `true` only on the user's microphone `getUserMedia()` track) so Steam trailers and game stereo audio aren't mangled into mono voice-band audio. |
| **Mandatory video track rule** | W3C Screen Capture spec | `getDisplayMedia()` requires `video: true` (or a video constraints object); audio-only `getDisplayMedia({ audio: true, video: false })` throws `TypeError`. |
| **SteamVR Audio Endpoint Switching Gotcha** | SteamVR / Windows Audio | Starting SteamVR with a Valve Index commonly switches Windows' default playback device to the Index's DisplayPort/HDMI audio output (NVIDIA/AMD High Definition Audio) and optionally enables SteamVR Audio Mirroring. If the user starts `getDisplayMedia()` *before* SteamVR switches endpoints, verify that WASAPI loopback follows the active audio device or prompt users to launch SteamVR first. |

### 4.3 `CaptureController`, Conditional Focus & Picker UX Controls
- **`CaptureController.setFocusBehavior("no-focus-change")`:**
  - By default, selecting a Window or Tab in Chrome's `getDisplayMedia()` picker yanks Windows OS focus to that newly shared window (`"focus-captured-surface"`).
  - Calling `controller.setFocusBehavior("no-focus-change")` keeps OS focus on the capturing Chrome VR lobby tab. This is vital both when starting capture right before clicking "Enter VR" and when triggering capture via SteamVR Desktop View (which is notoriously sensitive to abrupt Windows focus steals and DPI scaling changes).
  - **Exception handling:** `setFocusBehavior()` is only valid for `"window"` or `"browser"` surfaces (throws/invalid on `"monitor"` surfaces or after the grace window following resolution)—always wrap in `try/catch` or invoke right before `getDisplayMedia()` / immediately upon resolution based on `track.getSettings().displaySurface`.
- **Additional helpful options:**
  - `surfaceSwitching: "include"` — adds a *"Share this tab/window instead"* quick-switch control to Chrome's sharing banner (usable via SteamVR Desktop View).
  - `selfBrowserSurface: "exclude"` — hides the VR lobby tab itself from the picker to prevent infinite hall-of-mirrors sharing.
- **Background window throttling:** If Windows occlusion detection throttles a hidden Chromium/CEF window being captured, note Chromium flag `chrome://flags/#calculate-native-win-occlusion` for debugging (though standard users shouldn't need flags if Steam stays unminimized).

### 4.4 `contentHint`, Resolution & Framerate Trade-Offs
- **`videoTrack.contentHint`:**
  - **`"detail"`** (or **`"text"`**): Instructs WebRTC's encoder and rate controller to preserve sharp high-frequency edges, thin glyphs, and static screen clarity over motion smoothness. Activates screen-content coding optimizations in AV1/VP9 and drastically reduces bitrate spikes on static Steam store pages.
  - **`"motion"`**: Prioritize smooth temporal fluidity (for playing Steam trailers or live gameplay).
  - **Best practice:** Expose a simple in-VR toggle on the virtual screen frame: **"Crisp Text (30 fps / `detail`)"** vs. **"Smooth Video / Game (60 fps / `motion`)"** that dynamically updates `videoTrack.contentHint`, `maxFramerate`, and `videoTrack.applyConstraints()`.
- **Recommended resolution/FPS profiles for Valve Index (~13–14 PPD):**
  - **Steam Store / Library / Chat (default):** `1920 × 1080 @ 30 fps`, `contentHint = 'detail'`, `maxBitrate = 4–6 Mbps`. Sharp enough to match Valve Index optical clarity at cinema sizes with modest GPU load.
  - **Trailers / Live Gameplay:** `1920 × 1080 @ 60 fps`, `contentHint = 'motion'`, `maxBitrate = 6–10 Mbps`.
  - **Dense Small Text / Code (optional high-res tier):** `2560 × 1440 @ 30 fps`, `contentHint = 'detail'`, `maxBitrate = 6–8 Mbps` (only when GPU has headroom alongside 90–144 Hz SteamVR).

### 4.5 CRITICAL UX GOTCHA: Calling `getDisplayMedia()` While Inside an `immersive-vr` WebXR Session
- **Why calling `getDisplayMedia()` directly from inside VR fails:**
  1. `getDisplayMedia()` requires **transient user activation** from a focused 2D document (physical mouse/keyboard interaction on the 2D browser window).
  2. It opens a **2D browser/OS security modal dialog** on the Windows desktop monitor.
  3. An active `immersive-vr` WebXR session hands rendering off to OpenXR/SteamVR; Chrome **cannot render OS-level permission/screen-picker modals inside an immersive WebXR session**. Triggering `getDisplayMedia()` from a WebXR controller `select` event rejects (`NotAllowedError` / `InvalidStateError`) or blocks invisibly on the 2D desktop while the user is blind inside the headset.
- **Working UX Pattern A — Share on 2D Page First, Then Enter VR (Recommended Default):**
  1. On the 2D lobby page (desktop monitor), user clicks **"Share Steam / Desktop"** → completes Chrome's native picker + audio checkbox → sees live preview confirm capture & audio.
  2. User clicks **"Enter VR"** (`navigator.xr.requestSession('immersive-vr', ...)`).
  3. The active `MediaStream` and `RTCPeerConnection` continue publishing uninterrupted inside the `immersive-vr` session.
- **Working UX Pattern B — Start or Switch Sharing Mid-VR via SteamVR Dashboard / Desktop View (No Need to Exit the VR Lobby!):**
  - When the user presses the Valve Index controller's **System button** to open the **SteamVR Dashboard**, the WebXR session's `visibilityState` transitions from `"visible"` to **`"visible-blurred"`**—the **`immersive-vr` session stays alive** (only XR controller input to the WebXR scene is suppressed for security/anti-input-sniffing, and `rAF` may throttle).
  - Inside SteamVR Dashboard → **Desktop View**, the user points their Index controller laser at the 2D Chrome lobby window on their virtual desktop, clicks a large 2D **"Share / Switch Screen"** button (which triggers a genuine OS mouse click and transient user activation!), interacts with Chrome's 2D screen-picker modal right inside Desktop View, and closes the SteamVR Dashboard.
  - `visibilityState` returns to `"visible"`, controller input resumes in the VR lobby, and the newly picked screen immediately appears on the `XRQuadLayer`!
  - **Essential `visibilitychange` handling:**
    ```js
    xrSession.addEventListener('visibilitychange', (event) => {
      const state = event.session.visibilityState;
      if (state === 'visible-blurred') {
        // SteamVR Dashboard / Desktop View is open!
        // DO NOT end the XRSession or drop WebRTC screen share / voice chat.
        // Simply hide/pause VR laser pointer interaction until 'visible' returns.
        pauseVrSceneInput();
      } else if (state === 'visible') {
        resumeVrSceneInput();
      } else if (state === 'hidden') {
        // Headset removed or session fully obscured
        pauseVrSceneInput();
      }
    });
    ```
  - **UI design tip:** Keep a huge, clean 2D control bar on the background Chrome page (*"Share Steam / Screen"*, *"Stop Sharing"*, *"Switch Text / Motion Mode"*, *"Audio Status"*) specifically sized for easy laser-clicking through SteamVR Desktop View.

---

## 5. Hardware Video Encode/Decode & WebRTC Tuning on Windows Chromium (2025–2026)

### 5.1 Windows Hardware Encoding Pipelines in Chrome
Chrome on Windows offloads WebRTC video encoding and decoding to the GPU via:
- **Windows Media Foundation** (`MediaFoundationVideoEncodeAccelerator`), and
- **Direct3D 12 Video** (`D3D12VideoEncodeAccelerator`),
which drive **NVIDIA NVENC**, **Intel Quick Sync Video (QSV)**, and **AMD Advanced Media Framework (AMF)**.

### 5.2 Codec-by-Codec Breakdown for Windows SteamVR Hosts

| Codec | Windows Chrome HW Encode | Windows Chrome HW Decode | Screen Text / UI Quality | Motion / Trailer Quality | Key 2025–2026 Caveats |
|---|---|---|---|---|---|
| **AV1** | **Yes on modern GPUs** (NVIDIA RTX 40/50+, AMD RX 7000/9000+, Intel Arc/Raptor Lake+); falls back to optimized **`libaom` SW** (speed presets 6–10) | **Yes** on RTX 30+, RX 6000+, Intel Xe/Arc+, Snapdragon XR2 Gen 2 / Steam Frame; `dav1d` SW fallback elsewhere | **Best-in-class** — `libaom` Screen Content Coding (SCC: IntraBC + palette mode) + `contentHint='detail'` cuts static text/slide bitrates **~25–40%** and slashes scroll/transition frame spikes | Excellent | Watch CPU usage if sender lacks HW AV1 and falls back to `libaom` while also running 120/144 Hz SteamVR; verify *receiver* HW AV1 decode so mobile/standalone headsets don't burn CPU on `dav1d`. |
| **H.265 / HEVC** | **HW-only via Windows Media Foundation** (shipped in WebRTC around **Chrome 136+**, ChromeStatus **`5153479456456704`**, early flags `WebRtcAllowH265Send` / `WebRtcAllowH265Receive`) | **HW-only** (platform decoder) | Very good at 4–8 Mbps | **Excellent** (near-zero CPU alongside SteamVR) | **No software fallback in Chrome** (licensing/patent constraints); negotiates only when *both* peers expose HW HEVC. |
| **H.264 / AVC** | **Universal HW** (NVENC / QSV / AMF) | **Universal HW** | Good if given **4–8 Mbps**; lacks SCC tools so small static text costs more bits | **Excellent** (lowest latency & CPU impact) | Safest universal fallback. Note: isolated regressions observed with `D3D12VideoEncodeAccelerator` on certain Intel iGPUs/drivers where static frames produced blank remote video—verify on target hardware. |
| **VP9** | **GPU-dependent** (Intel QSV / newer GPUs); falls back to `libvpx` SW on GPUs without VP9 HW encode | **Near-universal HW** | **Very good** (strong static compression + native `L1T3` SVC) | Good | Software `libvpx` screen-share fallback historically capped FPS aggressively (5–15 fps) under load; verify HW vs SW in `chrome://webrtc-internals`. |

### 5.3 Chroma Subsampling Reality: 4:2:0 vs. 4:4:4
- **4:2:0 (`I420`/`NV12`) is the practical reality of browser WebRTC in 2026.** It quarters color resolution (averaging chroma over 2×2 pixel blocks), which causes noticeable color fringing and slight fuzziness on **small colored text over dark backgrounds** (e.g., Steam's dark-blue UI with cyan/red/green tags).
- **Why 4:4:4 is not viable in standard Windows Chrome WebRTC today:**
  - Standard WebRTC H.264 profiles (Constrained Baseline / Main) are 4:2:0.
  - VP9 Profiles 1/3 support 4:2:2/4:4:4 on paper, but Chromium's WebRTC `libvpx` defaults to Profile 0 (4:2:0); forcing 4:4:4 requires custom SDP munging and loses hardware decode compatibility.
  - AV1 supports 4:4:4 in spec, but end-to-end **hardware** AV1 4:4:4 encode + decode across standard browser WebRTC endpoints is largely unsupported, triggering heavy software fallback.
- **Practical mitigation:** Keep full native resolution (`1080p`/`1440p`), **never allow spatial downscaling**, set `contentHint = 'detail'`, and raise `maxBitrate` explicitly so luma sharpness stays pristine.

### 5.4 Complete Reference WebRTC Screen-Share Setup Snippet
```js
async function publishDesktopScreen(pc, { mode = 'detail', surface = 'window' } = {}) {
  const controller = new CaptureController();
  if (surface !== 'monitor') {
    try { controller.setFocusBehavior('no-focus-change'); } catch {}
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      displaySurface: surface, // 'window' or 'monitor'
      width: { ideal: 1920, max: 2560 },
      height: { ideal: 1080, max: 1440 },
      frameRate: { ideal: mode === 'motion' ? 60 : 30, max: 60 },
    },
    audio: {
      restrictOwnAudio: true,   // Chrome 141+: exclude lobby voice chat echo
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
    systemAudio: 'include',
    windowAudio: 'window',      // Chrome 141+: or 'system' if Steam child processes miss audio
    surfaceSwitching: 'include',
    selfBrowserSurface: 'exclude',
    controller,
  });

  const videoTrack = stream.getVideoTracks()[0];
  videoTrack.contentHint = mode; // 'detail' | 'text' | 'motion'

  const videoSender = pc.addTrack(videoTrack, stream);
  const params = videoSender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  params.degradationPreference = 'maintain-resolution'; // drop FPS instead of blurring Steam text
  params.encodings[0].maxBitrate = mode === 'motion' ? 8_000_000 : 5_000_000;
  params.encodings[0].maxFramerate = mode === 'motion' ? 60 : 30;
  // Temporal SVC ONLY (1 spatial layer, 3 temporal layers) for AV1/VP9 — never L2/L3 spatial downscaling!
  params.encodings[0].scalabilityMode = 'L1T3';
  await videoSender.setParameters(params);

  const audioTrack = stream.getAudioTracks()[0];
  if (audioTrack) {
    pc.addTrack(audioTrack, stream);
  }

  return { stream, videoTrack, videoSender, audioTrack };
}
```

### 5.5 Windows Hardware Verification & Dual-GPU Checklist
- **Dual-GPU Windows laptops (Intel/AMD iGPU + NVIDIA/AMD dGPU):** Chrome frequently defaults to the integrated GPU. Force Chrome to **High Performance (discrete GPU)** in `Windows Settings → System → Display → Graphics` so NVENC/AMF handles video encoding and OpenXR/ANGLE avoids slow cross-GPU texture copies.
- **Live diagnostics (test *while* SteamVR + Index are active):**
  - Open `chrome://gpu` → confirm **Video Encode** hardware acceleration is active for target codecs.
  - Open `chrome://webrtc-internals` → inspect outbound/inbound `encoderImplementation` and `decoderImplementation` stats to confirm hardware acceleration (e.g., MediaFoundation / NVENC / QSV / AMF) rather than silent fallback to software `OpenH264` / `libvpx` / `libaom`.

---

## 6. Chrome 147+ Network Side-Effect & Non-Browser Fallback Comparison

### 6.1 Chrome 147 Local Network Access (LNA) Restriction Gotcha
- **Chrome 147 (`https://developer.chrome.com/release-notes/147`)** rolled out **Local Network Access (LNA) restrictions on WebSockets, WebTransport, and Service Workers**.
- **Impact on local / LAN VR lobbies:** If the VR lobby web app is served over HTTPS and connects via `wss://` or WebTransport to a LAN signaling server, SFU, or local helper daemon (e.g., `192.168.x.x` or `*.local`), Chrome 147+ will gate or prompt for Local Network Access permission. Ensure proper CORS/LNA handling and test on Chrome 147+ early.

### 6.2 Comparison Against Native & Hybrid Fallback Architectures

| Architecture | Pros | Cons |
|---|---|---|
| **Pure Browser WebXR (Chrome/Edge 147+)** | Zero install ("open a URL"), cross-platform, now gets crisp `XRQuadLayer`/`XRCylinderLayer` text (M147) and `windowAudio`+`restrictOwnAudio` (M141). | 2D screen-picker modal cannot render inside `immersive-vr` (must share before VR or via SteamVR Desktop View); mandatory WGC yellow border; 4:2:0 WebRTC; Steam CEF/game window isolation; no controller haptics; `XRMediaBinding` missing. |
| **Native OpenXR Client on Windows** *(if already building a native OpenXR lobby for Steam Frame)* | Zero browser constraints: native WGC with `IsBorderRequired = false` (no yellow border on Win11) or DXGI Desktop Duplication; **in-VR window picker UI**; full WASAPI per-PID/process-tree audio capture (including child games); zero-copy GPU NVENC/AMF + optional 4:4:4; direct `XrCompositionLayerQuad`/`Cylinder`; full Valve Index haptics & refresh awareness; no LNA/sandbox limits. | Requires Windows build/distribution/signing/updates instead of instant browser link. |
| **Browser WebXR + Tiny Local Windows Companion Helper** | Keeps the VR lobby as a browser web app while offloading capture/audio/encode to a tiny local daemon (WGC/DXGI + WASAPI per-app loopback + NVENC publishing via local WebRTC/WHIP) controllable from **inside WebXR UI**. | Requires installing/running a local helper binary + dealing with Chrome 147+ LNA prompts to reach `127.0.0.1` / local WebSocket/WHIP. |

---

## 7. Rejected / Disqualified Alternatives & Exact Technical Evidence

| Alternative | Disposition | Exact Evidence / Why Disqualified |
|---|---|---|
| **Firefox Desktop (Windows) as a target browser** | **Disqualified** | Desktop Firefox does not implement the W3C WebXR Device API (legacy WebVR was removed; Wolvic is a separate fork targeting standalone XR headsets only). Windows WebXR requires Chromium-based browsers (Chrome/Edge). |
| **WebGPU in WebXR (`XRGPUBinding`) for 2026 production** | **Disqualified (for now)** | ChromeStatus `5077077997649920`: experimental dev trial landed in Chrome 135 (March 2025) and remains behind `#webxr-webgpu-binding` / `--enable-features=WebXRWebGPUBinding` in 2026 with rolling feature parity. Cannot ship to zero-flag users yet; use WebGL2. |
| **`XRMediaBinding` (`createQuadLayer(video)`) in Chrome** | **Disqualified (for Chrome)** | Listed as experimental / not supported by default in Chrome/Chromium on MDN/caniuse. Use `XRWebGLBinding.createQuadLayer()` (shipped Chrome 147) + `requestVideoFrameCallback()` + `texSubImage2D` instead. |
| **WebGL2 Multiview (`OVR_multiview2` / `OCULUS_multiview`) on Windows desktop** | **Disqualified as a dependency** | `OVR_multiview2` is not enabled out-of-the-box on standard desktop Chrome (`getExtension` returns `null`); `OCULUS_multiview` is Meta Quest Browser–specific. Use sequential per-view rendering. |
| **Eye-buffer-only (`XRWebGLLayer`) rendering without WebXR Layers** | **Downgraded to fallback only** | Double-resampling (rasterizing desktop video into a sub-region of the eye buffer, then SteamVR lens-distortion resampling) severely blurs small Steam UI text; supersampling the full stereo eye buffer burns huge GPU fillrate needed for 90–144 Hz + video encode. Use Chrome 147 `XRQuadLayer`/`XRCylinderLayer` as primary, eye-buffer mipmaps+16× anisotropy as fallback. |
| **Calling `getDisplayMedia()` from a WebXR controller `select` callback while in `immersive-vr`** | **Disqualified** | Requires transient 2D document user activation and spawns a 2D OS/browser modal picker that Chrome cannot draw inside an immersive WebXR session (fails with `NotAllowedError`/`InvalidStateError` or blocks unseen on the desktop). Must trigger before entering VR or via SteamVR Desktop View (`visible-blurred`). |
| **True 4:4:4 chroma subsampling in standard browser WebRTC** | **Disqualified** | H.264 WebRTC profiles are 4:2:0; VP9 defaults to Profile 0 (4:2:0); hardware AV1 4:4:4 encode/decode lacks reliable end-to-end browser WebRTC support and triggers heavy software fallback. Mitigate 4:2:0 instead via native 1080p/1440p + `maintain-resolution` + `contentHint='detail'` + `maxBitrate` 4–8 Mbps + `L1T3`. |
| **Spatial SVC (`L2T3` / `L3T3`) for desktop text sharing** | **Disqualified** | Spatial downscaling turns small UI fonts unreadable during congestion; use temporal-only SVC (`L1T3`) with `degradationPreference: 'maintain-resolution'`. |
| **App-controlled Valve Index refresh rate via `updateTargetFrameRate()`** | **Disqualified as a hard requirement** | Chromium's implementation depends on Meta vendor extension `XR_FB_display_refresh_rate`, which is generally absent on desktop SteamVR for Valve Index. SteamVR's user refresh-rate setting controls cadence. |
| **Single-window (`displaySurface: "window"`) Steam capture when users launch games** | **Disqualified for full Steam+game flows** | Steam is CEF-based and launched games (plus Steam popout windows) create separate Win32 HWNDs outside the captured Steam window, and minimizing Steam freezes WGC capture. Use `"monitor"` capture whenever launched games or child windows must be visible. |

---

## 8. Open Assumptions & Verification Checklist Before Implementation

1. **Network topology (LAN vs. WAN):** If the signaling server / SFU / TURN runs on a LAN IP, verify Chrome 147+ Local Network Access (LNA) permission flows for WebSockets/WebTransport.
2. **Sharing scope:** Confirm whether users only share the Steam desktop UI (window capture viable, subject to CEF popouts & unminimized requirement) or also launch games inside the same share (requires monitor capture).
3. **Browser & SteamVR version floor:** Confirm all Windows Valve Index participants run **Chrome/Edge ≥ 147** (for WebXR Layers) and **SteamVR ≥ 2.19** (if curved `XRCylinderLayer` is desired; flat `XRQuadLayer` works on older SteamVR via OpenXR core).
4. **Target GPU inventory:** Confirm GPU models on Windows Index hosts (NVIDIA RTX 30/40/50 vs. AMD RX 6000/7000+ vs. dual-GPU laptop) to choose the default WebRTC codec priority (`AV1` vs. `H.265` vs. `H.264`) and verify hardware encode in `chrome://webrtc-internals` *under active SteamVR load*.
5. **Steam audio process tree & device routing:** Empirically test on Windows Chrome ≥ 141 whether `windowAudio: "window"` captures audio emitted by Steam's child `steamwebhelper.exe` processes when sharing the main Steam window, and verify WASAPI loopback behavior when SteamVR switches Windows' default playback device to the Index DisplayPort audio endpoint.
6. **Swapchain texture Y-orientation & sRGB check:** On initial bring-up of `XRWebGLBinding.createQuadLayer()` on Windows Chrome 147+ + SteamVR, smoke-test `UNPACK_FLIP_Y_WEBGL` (vs. FBO blit) and `blendTextureSourceAlpha` underlay punch-through to confirm upright orientation, correct gamma, and zero passthrough bleed.

---

## 9. Full Annotated Bibliography (Upstream URLs & Verified Notes)

### Upstream Repository References
- **`https://github.com/saphid/chromium-webxr-steam-frame`** — Companion repo documenting Steam Frame Linux Chromium WebXR build/launcher patches (contrasts with zero-patch Windows Chromium OpenXR).

### Official Chrome Release Notes
- **`https://developer.chrome.com/release-notes/147`** — Confirms **Chrome 147** (April 2026) shipping **WebXR Layers**, WebXR Plane Detection, and **Local Network Access (LNA)** restrictions for WebSockets, WebTransport, and Service Workers.
- **`https://developer.chrome.com/release-notes/141`** — Confirms **Chrome 141** (late 2025) shipping **`restrictOwnAudio`** and **`windowAudio`** screen/window audio capture controls for `getDisplayMedia()`.
- **`https://developer.chrome.com/release-notes/136`** — Confirms **Chrome 136** expanding platform **HEVC (H.265)** hardware media support (alongside WebRTC H.265 rollout).

### Chrome Platform Status & Chromium Issue Tracker
- **`https://www.chromestatus.com/feature/6634466544058368`** — Chrome Platform Status entry for **WebXR Layers** (targeting Desktop & Android OpenXR, shipping Chrome 147; projection, quad, cylinder, equirect layers).
- **`https://issues.chromium.org/issues/40700985`** — Chromium master tracking bug (`Blink>WebXR`) for implementing **WebXR Layers**.
- **`https://www.chromestatus.com/feature/5719474055413760`** — Chrome Platform Status entry for **WebXR Hand Input Module - Level 1** (shipped Desktop & Android in **Chrome 131**, backed by `WebXRHandInput` / `XR_EXT_hand_tracking`).
- **`https://www.chromestatus.com/feature/5077077997649920`** — Chrome Platform Status entry for **WebXR/WebGPU integration** (`XRGPUBinding`, `Blink>WebXR`, dev trial / experimental behind flags on Windows and Android).
- **`https://www.chromestatus.com/feature/5072779506089984`** — Chrome Platform Status entry for **`windowAudio` in `getDisplayMedia()`** (Chrome 141, `"window"` / `"system"` / `"exclude"` hints).
- **`https://issues.chromium.org/issues/40947205`** — Chromium issue *"getDisplayMedia can't capture window audio"* (fixed via `GetDisplayMediaWindowAudioCapture` / Windows WASAPI process-loopback plumbing).
- **`https://www.chromestatus.com/feature/5067363861004288`** — Chrome Platform Status entry for **`restrictOwnAudio`** (Chrome 141, filters capturing page's own audio out of display/system audio loopback on recent Windows & macOS).
- **`https://www.chromestatus.com/feature/5153479456456704`** — Chrome Platform Status entry for **H.265 (HEVC) codec support in WebRTC** (hardware-accelerated via Windows Media Foundation, no Chrome software encoder).

### W3C / Immersive Web Specifications & Registries
- **`https://immersive-web.github.io/layers/`** — *WebXR Layers API Level 1* spec: defines `XRProjectionLayer`, `XRQuadLayer`, `XRCylinderLayer`, `XREquirectLayer`, `blendTextureSourceAlpha`, painter's-order compositing, and optional `depth-sorted-layers` (`depthStencilTexture` / `usesDepthValues`).
- **`https://immersive-web.github.io/webxr-webgpu-binding/`** — *WebXR/WebGPU Binding Module - Level 1* Editor's Draft: defines `XRGPUBinding`, `XRGPUSubImage`, `xrCompatible` adapter, and `[0, 1]` clip-space depth.
- **`https://github.com/immersive-web/webxr-input-profiles`** — Official WebXR Input Profiles registry & 3D assets confirming the `"valve-index"` controller profile ID and fallback hierarchy (`["valve-index", "htc-vive", "generic-trigger-squeeze-touchpad-thumbstick"]`).
- **`https://w3c.github.io/mediacapture-screen-share/`** — W3C *Screen Capture* spec defining `getDisplayMedia()`, `displaySurface`, `systemAudio`, `windowAudio`, `restrictOwnAudio`, `surfaceSwitching`, and `CaptureController`.

### MDN Web Docs & Framework Examples
- **`https://developer.mozilla.org/en-US/docs/Web/API/XRQuadLayer`** — Documents `XRQuadLayer` geometry, zero-thickness rectangular composition layer semantics, and compatibility.
- **`https://developer.mozilla.org/en-US/docs/Web/API/XRMediaBinding`** — Confirms `XRMediaBinding` remains experimental / unsupported by default in standard Chrome/Chromium.
- **`https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia`** — Documents mandatory `video: true`, transient user activation requirement, and display/audio constraints.
- **`https://developer.mozilla.org/en-US/docs/Web/API/CaptureController/setFocusBehavior`** — Documents Conditional Focus (`"no-focus-change"` vs. `"focus-captured-surface"`) and its restriction to tab/window surfaces.
- **`https://threejs.org/examples/webxr_vr_layers.html`** — Official Three.js reference demonstrating WebXR composition layers (`XRQuadLayer` / `XRProjectionLayer`) alongside `WebXRManager`.
- **`https://threejs.org/examples/webxr_vr_video.html`** — Official Three.js stereo WebXR video example (also empirically verified working in Chromium + SteamVR in hardware-verified notes).

### Additional Verified Technical Findings (via Web Search Grounding)
- **SteamVR 2.19 OpenXR updates (`steampowered.com`):** Confirmed native **`XR_KHR_composition_layer_cylinder`** support added in SteamVR 2.19 for both Windows PC VR and Steam Frame (complementing OpenXR core `XrCompositionLayerQuad`).
- **Chromium OpenXR hand tracking source (`chromium.googlesource.com` / `device/vr/openxr/openxr_hand_tracker.cc`):** Confirmed `xrLocateHandJointsEXT` + `XR_EXT_hand_tracking_data_source` (`UNOBSTRUCTED` vs `CONTROLLER`) bridging SteamVR Knuckles finger sensing into WebXR `XRHand`.
- **Chromium WGC capture & Windows Media Foundation WebRTC (`webrtc.org`, `chromium.org`, `webrtchacks.com`, `chrome.com`):** Confirmed mandatory WGC yellow border (`WebRtcAllowWgcWindowCapturer`), minimized-window DWM frame freeze (`ProcessFrame failed`), `libaom` SCC speed presets 6–10 vs. GPU AV1/HEVC/H.264 hardware encode via Windows Media Foundation / D3D12, `contentHint: 'detail'` ~25–40% bitrate savings on static text, and `L1T3` + `maintain-resolution` best practices.
- **Framework docs (`babylonjs.com`, `wonderlandengine.com`, `playcanvas.com`):** Confirmed Babylon.js `WebXRLayers` feature module (`isLayerTypeSupported("XRQuadLayer")`), Wonderland Engine 1.5.0 WebXR Layers release (Dec 2025), and PlayCanvas `app.xr` layer/foveation support.