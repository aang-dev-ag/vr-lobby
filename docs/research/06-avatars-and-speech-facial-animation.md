# Spatial VR Avatars ("Vision Pro-Like Floating 3D Windows") & Real-Time Speech-Driven Facial Animation

*Research track 06 · Completed 2026-12-26 · Cross-platform research report for native **Valve Steam Frame** (SteamOS `aarch64`, Snapdragon 8 Gen 3 / Adreno 750 / Mesa Turnip, Vulkan/OpenXR) + **Windows browser** (WebGL2/WebXR). See [README.md](README.md) for cross-report reconciliations.*

---

## 1. Spatial "Floating 3D Window" Avatar Design & Coordinate Alignment

### 1.1 Vision Pro Design Patterns: Standard Persona Tile vs. Spatial Persona vs. Hybrid Portal

Apple Vision Pro actually uses **two distinct avatar presentations**, and understanding the difference clarifies what to build:

| Pattern | Visual Presentation | How it moves in space | Complexity & Pros/Cons for This Lobby |
|---|---|---|---|
| **A. Vision Pro "Standard Persona" (FaceTime Tile)** | Head + shoulders inside a floating rectangular frosted-glass window/tile. | Window is pinned in space (user can pinch-drag/resize it); head moves *inside* the tile. | **Lowest complexity**, familiar video-call metaphor, doesn't track real-world walking across the room unless the tile itself moves. |
| **B. Vision Pro "Spatial Persona" (Feathered Bust)** | Unbound 3D **head + shoulders** (+ optional floating hands) with a soft vertical/radial alpha-feathered fade at the lower torso cut-off ("social force ghost"). | Moves live in **6DoF** around shared content (users can lean, turn, make eye contact, look at the shared screen). | **Best presence & matches user's goal** ("move in space when they move in the real environment"). Very cheap to render even in v1 voxels (add a smooth bottom-edge alpha fade shader). |
| **C. Hybrid "Floating 3D Parallax Window"** | A sleek translucent rounded-glass frame (like a spatial window/puck/halo) that **translates and yaws smoothly with the user's 6DoF head pose**, framing a 3D head/bust inside (via stencil/clip-plane or subtle halo bezel). | Combines the explicit "floating window" UI boundary with full 6DoF physical movement. | Good fallback if disembodied floating heads feel eerie; the frame also doubles as a natural mount for a **nameplate, speaking-ring glow, and mute/spatial-audio indicator**. |

**Recommendation:** Build **Option B (feathered floating 3D bust)** with an optional toggleable **subtle glass bezel / speaking halo ring** (Option C). Because the bust has no body/legs/IK torso, you avoid all floor-height/arm-IK/foot-sliding artifacts while preserving natural leaning, nodding, head-turning, and shared gaze at a virtual screen.

### 1.2 Multi-Room Coordinate-Space Alignment (Preventing Floor-Sinking & Collisions)

Two users in different physical rooms (e.g., one seated at a desk on Windows WebXR, one standing in a living room on Steam Frame) cannot share raw `local-floor` coordinates directly—they would clip into each other, face random walls, or float/sink relative to a shared virtual screen.

Adopt Apple visionOS's **`SpatialTemplate` (GroupActivities)** coordinate model:
1. **Shared Content at World Origin `(0, 0, 0)`:** Place the shared virtual screen / table / lobby focal point at `(0, 0, 0)` facing `+Z`.
2. **Seat Anchors (Meters, Relative to Content):** Assign each peer a seat slot `Seat_i = (pos_i, yaw_i)` at ergonomic viewing distance (**1.2–2.0 m** from the screen, **0.9–1.2 m** lateral spacing between peers):
   - *Watch-together / Side-by-side:* Seat 0 at `(-0.65, 0, 1.8)` yaw `0°`, Seat 1 at `(+0.65, 0, 1.8)` yaw `0°` (slightly angled inward ~10° toward screen center).
   - *Conversational:* Semi-circle around `(0, 0, 0)` facing inward.
3. **Neutral Recenter + Clamped 6DoF Local Delta:**
   - On join (or manual recenter), each client captures its neutral head pose `P_origin` (horizontal position `(x0, z0)`, eye height `y0`, and yaw `yaw0`—ignoring pitch/roll so horizon stays level).
   - Every frame, compute local physical movement relative to `P_origin`:
     `delta_pos = rotY(-yaw0) * (head_pos - origin_pos)`
     `delta_rot = rotY(-yaw0) * head_rot`
   - **Soft-clamp translation** into a personal bubble around the seat (e.g., horizontal radius `0.8–1.2 m` via smooth `tanh`/soft-knee clamp, vertical `±0.45 m` around a normalized shared eye height `Y_eye = 1.50 m`).
   - **World Avatar Pose:** `world_pos = seat.pos + rotY(seat.yaw) * clamped(delta_pos)`, `world_rot = rotY(seat.yaw) * delta_rot`.
   - **Why this works:** Leaning forward/sideways, ducking, standing up slightly, and turning to look at your friend vs. the screen all map 1:1 in real physical scale, while two people can never collide, spawn behind the screen, or have a seated user's head sit at a standing user's waist.

### 1.3 6DoF Pose Sync, Compression & Smoothing

- **Transport:** Dedicated **WebRTC DataChannel** configured **unreliable & unordered** (`{ ordered: false, maxRetransmits: 0 }`). Freshness always beats retransmission for head poses.
- **Send Rate:** **30 Hz** default (33 ms interval — best balance of bandwidth & smoothness); optionally 60 Hz on LAN / low peer counts.
- **Compact Binary Packet (per peer, per tick):**
  - `seq` (`uint16`, 2 B) + `media_ts_ms` (`uint32`, 4 B) for ordering & A/V sync
  - `delta_pos` (`3 × int16` in millimeters relative to seat anchor = **6 B**, range ±32.7 m at 1 mm precision)
  - `delta_rot` (**Smallest-Three quaternion compression** = **4 B**: 2 bits for largest-component index + 3 × 10 bits quantized signed components, enforcing largest component positive to drop sign bit)
  - `eye_gaze` (`2 × int8` yaw/pitch = **2 B**) + `blink_flags` (`uint8` = **1 B**)
  - Total pose+eyes = **19 bytes/packet** (~**0.57 KB/s** at 30 Hz!).
- **Receiver Smoothing (Anti-Jitter Pipeline):**
  - Hold a tiny **jitter buffer of ~50–66 ms** (~2 packets at 30 Hz) and interpolate between buffered snapshots `[t_k, t_{k+1}]` using **LERP** (or cubic Hermite with velocity) for position and **SLERP** for orientation.
  - Drop out-of-order packets older than `last_applied_seq` (wrap-aware).
  - On packet loss, **dead-reckon** with last linear/angular velocity for **at most 100–150 ms**, then exponentially damp velocity to zero so avatars never fly off-screen during a Wi-Fi hiccup.

### 1.4 Spatialized Voice Audio (HRTF)

Anchor each peer's voice source at the avatar's **mouth world position** (slightly forward of head origin by ~`0.08 m`) and update listener pose from the local VR camera every render frame.

| Platform | Recommended Stack | Configuration & Gotchas |
|---|---|---|
| **Windows Browser (WebGL2 / WebXR)** | **Web Audio API `PannerNode`** (`panningModel = 'HRTF'`, `distanceModel = 'inverse'`, `refDistance = 1.0`, `rolloffFactor = 1.0`) | 1. Feed remote WebRTC track via `audioCtx.createMediaStreamTrackSource(track)` → `PannerNode` → `audioCtx.destination`.<br>2. **Do NOT also play `srcObject` through an unmuted `<audio>` element** (causes double/unspatialized audio). Note: the old Chromium `crbug 933677` muted-`<audio>` workaround is generally no longer required in modern Chrome with `createMediaStreamTrackSource`, though verify in your target browser.<br>3. **Prevent GC muting:** Keep strong JS references to every peer's `MediaStreamTrackAudioSourceNode` & `PannerNode` in a `Map`.<br>4. Call `audioCtx.resume()` inside the "Join" / "Enter VR" user gesture.<br>5. Match `AudioContext` sample rate to **48 kHz** (Opus native) to avoid resampling jitter; fall back to `'equalpower'` beyond ~15 m if scaling to many peers. |
| **Native Steam Frame (Linux `aarch64` SteamOS + PipeWire)** | **Primary: OpenAL Soft** (`kcat/openal-soft`, LGPL) with `ALC_SOFT_HRTF` enabled programmatically.<br>**Alt (Rust):** `kira` + `hrtf` crate, or **Steam Audio** (`libphonon.so` / `audionimbus`) if physics occlusion/reverb is added later. | **OpenAL Soft** compiles natively on Linux `aarch64`, speaks **PipeWire** directly, and ships built-in binaural HRTF (`.mhr` / SOFA profiles) with zero cross-compilation drama.<br>**Steam Audio watch-out:** Official prebuilt SDK bundles target Linux `x86_64` and Android `arm64`, NOT Linux `aarch64` — using Steam Audio on Steam Frame requires compiling `libphonon.so` from source (`ValveSoftware/steam-audio`). |

### 1.5 Steam Frame Eye Tracking + Procedural Fallback (Huge Realism Multiplier)

- **Steam Frame Reality (Verified late 2026):**
  - Official Valve developer docs (`partner.steamgames.com/doc/steamframe/controllers`) expose eye tracking via standard Khronos **`XR_EXT_eye_gaze_interaction`** (plus `XR_META_foveation_eye_tracked` for foveated rendering/streaming).
  - **Limitation of `XR_EXT_eye_gaze_interaction`:** It only returns a **single combined gaze pose ray** — it does **not** expose explicit blink / eyelid openness, per-eye separation, or pupil dilation. Inferring blinks purely from gaze validity flag drops is noisy across runtimes.
  - **Bonus Steam Frame Discovery:** Internally, Steam Frame's `eye-server` exposes rich per-eye gaze & eyelid openness in `/dev/shm/eye-server.mmap` (used by community tool `sasaken1102r/frameeyeosc`), and SteamVR Beta 2.18.2 + SteamOS 0.4.3+ added native OSC eye-openness/blink sharing under Steam Link settings.
  - **Pragmatic Integration:** Use **`XR_EXT_eye_gaze_interaction`** natively on Steam Frame for real gaze direction + **procedural blinks** in v1/v2 (zero fragile private-ABI dependency), with an optional opt-in bridge later if hardware blinks are desired.
- **Procedural Fallback (Valve Index, WebXR, or missing blink telemetry):**
  - **Blinks:** Randomized interval (~3–5 s, gamma/normal distribution) with asymmetric envelope (**~50 ms close**, **~120–150 ms open**), ~10–15% chance of double-blink, plus automatic blink triggered on fast head yaw >35°.
  - **Gaze & Micro-saccades:** Target the active speaker's face (or the shared virtual screen center when nobody is talking or when head faces the screen), adding subtle 1–4° micro-saccades every 0.4–1.5 s and **eye-lead** (eyes glance slightly ahead of head rotation). Even on a v1 voxel head, live gaze + blinks immediately eliminates the "dead stare" effect.

---

## 2. Real-Time Speech-Driven Mouth & Facial Muscle Animation (v1 → v2)

> **Critical Latency Distinction:** Always separate **compute time** (how fast a chunk runs) from **algorithmic lookahead / window latency** (how much audio must be buffered before a frame can be emitted). Many neural models advertise "20× faster than real-time" compute (~45 ms per 1 s of audio) while requiring a **1–2 second chunk window**, which destroys live conversation sync unless adapted to a causal or tightly-strided sliding window!

### 2.1 Comprehensive Technology Comparison

| Approach / Model | Tier | Outputs | Algorithmic + Compute Latency | Model / Payload Size | Budget: Steam Frame (SD 8 Gen 3 Linux `aarch64`) | Budget: Browser (WebGL2 / WASM / WebGPU) | Realism | License & Cross-Platform |
|---|---|---|---|---|---|---|---|---|
| **Custom Multiband FFT / Formant + RMS Envelope** | **v1** | Jaw open, lip width/round, brow accent (4–6 channels) | **~10–20 ms total** (256–512 sample hop @ 16/48 kHz) | **0 KB** (pure DSP) | Negligible (<0.2% of 1 CPU core) | Negligible (AudioWorklet, <0.2 ms/frame) | Basic; great for voxel/stylized | Custom / MIT; 100% identical in Rust/C++ & JS |
| **`@met4citizen/headaudio`** (MFCC + Gaussian / Mahalanobis) | **v1** | **15 Oculus visemes** | **~20–35 ms total** (AudioWorklet) | **~20 KB** gzipped | Negligible if ported (~200 LOC C++/Rust MFCC + prototype math) | Negligible (runs natively in browser AudioWorklet) | Good vowel/consonant separation; mouth only | **MIT**; JS reference + trivial native port |
| **`wLipSync` / `uLipSync`** (MFCC profile matching) | **v1** | 5–8+ calibrated visemes (A/I/U/E/O + custom) | **~20–40 ms total** (WASM AudioWorklet) | ~50 KB WASM + tiny JSON profile | Negligible (tiny C++/Rust MFCC port) | Very low (WASM AudioWorklet) | Good vowels; requires Unity `uLipSync` to author profiles | **MIT** (`mrxz/wLipSync`, `hekomi/uLipSync`) |
| **`interviewflowai/talking-avatar`** (`viseme-model.bin` causal CNN) | **v1.5** | **15 Oculus visemes** / ARKit mouth shapes | **~25–50 ms total** (causal CNN, no server/ONNX overhead) | **1.04 MB** (`viseme-model.bin`) | Very low (<1 ms/frame if weight loader ported to C++/Rust) | Low (runs in **plain TypeScript/JS**, no ONNX/WASM needed!) | Very crisp lip-sync on clean speech; mouth-focused (needs mic NS/AEC for noisy rooms) | **MIT** (code + weights); trained on LibriTTS-R |
| **`LAM_Audio2Expression` fused ONNX** (`wav2arkit_cpu` / `enconvo/avatar-lipsync-1-onnx`) | **v2 (Top Pick)** | **52 ARKit blendshapes** @ 30 fps (mouth + cheeks + brows + eyes) | Compute: **~45 ms / 1s audio** (~120 ms / 2s on mobile ARM CPU, 2 threads). **Default chunk = 1–2 s**; needs rolling sliding-window ring buffer (~60–150 ms hop + overlap-blend) to hit conversational latency! | **146 MB** (INT8 `lam-int8.onnx`) / **404 MB** (FP32) | **Feasible on CPU** via ONNX Runtime ARM64 (NEON + **KleidiAI / XNNPACK** on Cortex-X4 + A720) — benchmark sliding-window hop carefully! | **Feasible via `onnxruntime-web/webgpu`** (146 MB cached in IndexedDB/OPFS); heavy for pure WASM CPU | **High**: realistic jaw, lips, cheeks, subtle brows/eyes | **Apache 2.0**; cross-platform ONNX |
| **NVIDIA Audio2Face-3D v2.3** (Regression: Claire/Mark/James) | **v2** | Mesh vertices / coefficients → **ARKit 52** via Blendshape Solver | **520 ms (0.52 s)** input audio window (1 frame/chunk, continuous, no diffusion steps); <1 ms compute on RTX GPU, slower on ARM CPU | **~76 MB** ONNX (`39.8M` params) + solver | Borderline-feasible on ARM64 CPU (39.8M Wav2Vec2+CNN); **520 ms window** hurts live chat unless shifted with short right-context | Heavy for browser; better suited to native/desktop GPU | **Very high** lip co-articulation + upper face | **MIT** SDK + **NVIDIA Open Model License** (commercial OK) |
| **NVIDIA Audio2Face-3D v3.0** (Diffusion) | **v2 (Server/PC GPU only)** | **ARKit 52** + tongue/eyeballs + emotion | **~250–470 ms+** algorithmic burst latency (1 s window, 0.5 s stride, iterative denoising) | **~725 MB** ONNX (`180M` params) + 1.27 GB Audio2Emotion | **Not viable on-device** (needs CUDA/TensorRT GPU; stalls ARM64 CPU) | **Not viable** in browser | **SOTA** cinematic realism | **MIT** SDK + **NVIDIA Open Model License** (Audio2Emotion restricted to A2F ecosystem) |
| **NeuroSync** (`AnimaVR/NEUROSYNC`) | **v2** | **68 channels** (61 ARKit + 7 emotion) @ 60 fps | Designed for TTS streaming (<1.5 s end-to-end with TTS); needs custom ONNX export & chunking for live mic | Lightweight PyTorch `.pth` (transformer Seq2Seq) | Needs custom ONNX conversion; unproven sub-80 ms on ARM64 | No turnkey WebGPU/WASM runtime | High expressiveness + emotion dims | **Dual license:** MIT (<$1M/yr), commercial license above |
| **Sherpa-ONNX** (streaming CTC / Zipformer) | **v1.5–v2 (mouth only)** | Phonemes / ASR tokens → viseme lookup | **~80–160 ms chunks**, <50 ms compute on ARM64 / WASM SIMD+Threads | 15–60 MB INT8 | Very fast (ARM64 CPU XNNPACK/KleidiAI) | Fast (WASM SIMD + Threads) | Accurate consonant timing, **no upper-face muscles** (cheeks/brows) | **Apache 2.0** |
| **Skip List:** Meta **OVR LipSync**, **MediaPipe Face Landmarker**, **Rhubarb**, **LivePortrait**, **FaceFormer / UniTalker / ARTalk** | — | — | — | — | **Why to skip:** **OVR LipSync** is **EOL/deprecated**, closed-source, no WASM & no Linux ARM64. **MediaPipe Face Landmarker** is *camera-to-ARKit52* (vision, not audio). **Rhubarb** is offline/high-latency. **LivePortrait** is 2D video warping (not stereo 3D VR). **FaceFormer/UniTalker/ARTalk** are research PyTorch repos without turnkey sub-80 ms cross-platform ONNX/WebGPU runtimes. | | | |

### 2.2 Steam Frame Hardware Acceleration Watch-Out (Linux `aarch64` vs. Android)

Even though Steam Frame has a **Snapdragon 8 Gen 3** (Hexagon NPU + Adreno 750), it runs **SteamOS `aarch64` (Linux + Mesa Turnip)**, **not Android**:
- **Android NNAPI does not exist** on SteamOS Linux.
- **Qualcomm QNN HTP (`FastRPC` `/dev/fastrpc-cdsp*`)** requires Qualcomm's Linux FastRPC/CDSP driver stack and is typically unavailable or restricted in SteamOS userland.
- **Practical target on Steam Frame:** Run ONNX Runtime's **ARM64 CPU Execution Provider with KleidiAI / XNNPACK** (Snapdragon 8 Gen 3's Cortex-X4 + 5×A720 NEON cores are very capable for quantized INT8 models) or **Vulkan compute** (`wgpu`/Kompute) rather than counting on Hexagon NPU access.

### 2.3 Making v1 Voxel Heads Feel Surprisingly Alive

Even with pure v1 DSP (`@met4citizen/headaudio` or 4-band formant + RMS + pitch):
- Drive **spring-damped articulated sub-blocks** (`critically-damped spring` / One-Euro filter, τ ≈ 35–55 ms):
  - **Jaw hinge block** driven by `jawOpen` (low-mid energy + vowel openness)
  - **Lip/mouth width & protrusion** driven by high-frequency sibilance (`S/F/T`) vs. low-formant rounding (`O/U`)
  - **Subtle cheek lift & brow raise** coupled to pitch/RMS emphasis spikes (makes laughter, excitement, and questions read immediately!)
  - **Eyelid shutters + pupils** driven by Steam Frame `XR_EXT_eye_gaze_interaction` or procedural blink/saccades.

---

## 3. Sender-Side vs. Receiver-Side Inference Architecture

**Recommendation: Sender-Side inference as primary architecture + ultra-lightweight Receiver-Side DSP fallback.**

| Dimension | Sender-Side Inference (Recommended Primary) | Receiver-Side Inference (Fallback Only) |
|---|---|---|
| **Audio Quality** | Runs on **clean local PCM mic audio** (post-AEC/NS, *pre-Opus*), preserving fricatives (`F/V/S/TH`) and plosives (`P/B/M`) cleanly. | Runs on **lossy Opus-decoded audio** after jitter/PLC artifacts — degrades consonant accuracy. |
| **Compute Scaling (N peers)** | **O(1) per client** — each device computes *only its own* face once, even in a 6-person lobby. | **O(N) per client** — Steam Frame or a browser tab must run N concurrent neural models while rendering stereo VR at 72–90 Hz! |
| **Bandwidth Cost** | **Tiny:** 52 ARKit floats quantized to `uint8` (`[0..255]`) = **52 bytes/frame** (**1.56 KB/s** at 30 Hz — <4% of a 48 kbps Opus voice stream!). Even smaller (~24 B/frame) if sending only speech-active channels + blink/gaze. | 0 extra bytes on wire. |
| **Asymmetric Devices** | **Huge win:** A Windows PC peer (with RTX GPU or WebGPU) can run a richer v2 ARKit-52 model on its own voice, while a lightweight peer runs v1 visemes mapped onto the **same 52-float wire schema**. Receivers stay completely agnostic! | Lowest common denominator on the receiver's hardware. |
| **A/V Lip-Sync Timing** | **Hidden latency advantage:** WebRTC Opus encoding + network transit + jitter buffer already takes ~60–120 ms. If sender inference finishes in ~30–60 ms and tags frames with the audio timestamp, **blendshapes arrive in time to render in lockstep with audio playout** without adding voice conversation delay! | Adds inference latency *on top* of WebRTC audio arrival unless audio playback is artificially delayed (hurting conversational turn-taking). |

**Hybrid Fallback Rule:** Include a 1-bit `has_sender_face` flag in the peer header. If a peer ever sends voice without face packets (e.g., thin client or DataChannel drop), the receiver automatically runs the 0-KB v1 DSP / HeadAudio estimator on that peer's incoming audio stream.

---

## 4. Avatar Asset Pipeline & Rendering Roadmap (v1 → v2)

### 4.1 Unifying Architecture from Day 1
Define your **wire packet & avatar driver interface around canonical ARKit 52 blendshape indices** (plus head 6DoF + eye gaze) right from v1:
- **v1 (Voxel):** Driver reads `{ jawOpen, mouthFunnel, mouthSmileL/R, browInnerUp, eyeBlinkL/R, eyeLook* }` to animate rigid voxel transforms/uniforms.
- **v2 (Realistic Head):** Exact same network protocol and driver feeds all 52 morph weights directly into a glTF 2.0 / VRM 1.0 mesh — **zero protocol rewrite**!

### 4.2 v1 Asset & Rendering: Procedural Voxel Floating Bust
- **Geometry:** Procedural voxel head + neck + beveled shoulders (e.g., 12×14×12 voxel grid, greedy-meshed or merged face quads with per-vertex color + ambient occlusion) split into ~6 transformable sub-parts (skull/shoulders, hinged jaw, upper lip/mustache, left/right brows, left/right eyelids, pupils).
- **Draw Calls:** **1–2 draw calls per avatar** (single vertex buffer with bone/part index `uint8` + tiny 8-mat4 uniform array). Identical shader works in both **WebGL2** and **native Vulkan/OpenXR** at **<0.1 ms GPU cost**.
- **Vision Pro Touch:** Add a smooth vertical alpha-feathered fade at the base of the shoulders (simple `smoothstep` on local `y` in the fragment shader, or subtle dithered fade to avoid alpha-sorting headaches in MSAA VR) + an optional frosted-glass floating halo/frame whose edge softly pulses with voice RMS.

### 4.3 v2 Asset Pipeline: Realistic glTF 2.0 / VRM 1.0 Heads with ARKit 52 (2026 Landscape)

| Asset Source | Late-2026 Status | ARKit 52 & glTF 2.0 Support | Verdict |
|---|---|---|---|
| **Ready Player Me** | ❌ **SHUT DOWN** — Acquired by Netflix on Dec 19, 2025; public creator, PlayerZero, and third-party APIs shut down **Jan 31, 2026** (only previously exported local `.glb` files remain usable). | N/A for new pipelines | **Do NOT build on RPM.** |
| **MPFB2 (MakeHuman Plugin for Blender)** (`makehumancommunity/mpfb2`) | ✅ Active, 100% open-source | v2.0.16+ ships `faceunits01` with **native ARKit 52 shape keys** in Blender; exports clean `.glb` directly. | **Top pick for open-source realistic human busts** (zero cloud dependency, CC0/permissive base assets). |
| **MetaHuman (UE 5.6+)** | ✅ **Major license change in UE 5.6:** MetaHumans are now **"Non-Engine Products"** — legally usable in custom Vulkan/WebGL/Unity/Godot apps **royalty-free under $1M/yr revenue**! | Must still generate inside UE 5.6+, bake/export to `.glb` with ARKit 52 blendshapes (Epic's RigLogic doesn't run outside UE), and aggressively decimate mesh/textures for mobile VR & WebGL2. | **Best for ultra-high-fidelity custom busts** if willing to run a one-time Blender/UE export & decimation pipeline. |
| **VRoid Studio + VRM 1.0** | ✅ Active, free | Native `.vrm` (glTF 2.0 + `VRMC_vrm`); VRM 1.0 natively has ~18 expression presets, easily extended to full ARKit 52 ("Perfect Sync") via HANA_Tool / Blender converters. Great `three-vrm` support. | **Best for stylized / semi-stylized avatars** (avoids realistic uncanny valley!). |
| **Avaturn** | ⚠️ Active, enterprise pivot | Selfie-to-T2 `.glb` with native ARKit 52 | Pro tier is **~$800/mo** — skip unless enterprise selfie generation is explicitly needed. |

### 4.4 Critical Rendering Optimization for 52 Morph Targets (WebGL2 vs. Native Vulkan)

- **WebGL2 (`MAX_VERTEX_ATTRIBS` = 16 trap):** You **cannot** bind 52 morph targets as vertex attributes in WebGL2. Instead, pack position + normal deltas into a **`sampler2DArray` (`DataArrayTexture`)** (Three.js's WebGL2 renderer does this automatically).
  - **Budget tip:** Keep only the **face/head mesh primitive** morphed (~4k–10k triangles); split hair, glasses, neck, and shoulders into static unmorphed primitives so the vertex shader doesn't waste texture fetches on static vertices.
- **Native Vulkan (Steam Frame Adreno 750):** Pack sparse non-zero morph deltas into an **SSBO** and run a **compute shader pass once per frame** (skipping any blendshape with weight `< 0.005`) to write deformed vertices into a render vertex buffer. That way, morph evaluation runs **1× per vertex** instead of **2× per vertex** across stereo VR eyes (and avoids redundant vertex work in shadow/depth passes).

---

## 5. Recommended Phased Roadmap

1. **v1 (Ship Fast — Zero-ML, <30 ms Latency, Voxel Floating Bust):**
   - Shared-origin `SpatialTemplate` seat anchors + clamped 6DoF local-delta pose sync (30 Hz unreliable DataChannel, 19 B/pkt + 60 ms LERP/SLERP jitter buffer).
   - Procedural voxel floating bust (feathered lower edge + optional subtle floating glass halo) driven by canonical ARKit-subset channel weights with critically-damped springs.
   - Sender-side **`@met4citizen/headaudio`** (20 KB MIT MFCC+Mahalanobis AudioWorklet in browser + matching ~200-LOC native C++/Rust port on Steam Frame) — or `interviewflowai/talking-avatar`'s 1 MB MIT causal CNN for crisper mouth shapes.
   - **Spatial HRTF voice** (`PannerNode` HRTF in browser, OpenAL Soft HRTF on Steam Frame) + Steam Frame `XR_EXT_eye_gaze_interaction` / procedural blinks & speaker-locked gaze.
2. **v2 (Realistic Bust + Full Facial Muscles — Same Protocol):**
   - Swap voxel renderer for **glTF 2.0 `.glb` bust** (MPFB2 `faceunits01` or stylized/decimated MetaHuman) with **52 ARKit morph targets** (`DataArrayTexture` in WebGL2, SSBO compute pass in Vulkan).
   - Upgrade sender-side inference on capable peers to **INT8 `LAM_Audio2Expression` ONNX** (`enconvo/avatar-lipsync-1-onnx`, 146 MB Apache 2.0) running in a tightly-strided sliding window (`onnxruntime-web/webgpu` on Windows browser; ONNX Runtime ARM64 CPU with KleidiAI/XNNPACK on Steam Frame), keeping v1 DSP as zero-latency fallback.

---

## 6. Key Pitfalls & Design Assumptions to Confirm with the User

1. **Visual Metaphor:** Does the user prefer **frameless feathered 3D busts** (Apple *Spatial Persona* style floating directly in the room) or a **framed 3D floating glass window/portal** that moves with the head (or a toggleable subtle halo bezel)?
2. **Hands in v1?** Head+shoulders only for v1, or also floating voxel hands when tracked controllers/hands are active?
3. **Movement Bounds & Repositioning:** Should avatars stay anchored around predefined seats facing the shared virtual screen (clamping real-world steps to ~1 m so users can't clip into the screen or each other), or allow free room-scale walking everywhere? Should users be able to grab and reposition another peer's floating window?
4. **v2 Uncanny Valley Threshold:** Hyper-realistic human busts (MPFB2 / MetaHuman) driven purely by audio + gaze look noticeably more uncanny during silent moments than **semi-stylized realistic heads** (e.g., Pixar/Vision-Pro-adjacent stylized proportions). Confirm whether stylized-realistic is acceptable for v2.
5. **Steam Frame Blink Privacy/Stability:** Stick to clean public **`XR_EXT_eye_gaze_interaction`** + procedural blinks, or is the user interested in an opt-in Steam Frame hardware-blink hook (via SteamVR OSC / `/dev/shm/eye-server.mmap` like `frameeyeosc`)?
6. **Latency vs. Muscle-Richness Trade-off in v2:** Pure DSP / 1 MB causal CNN hits **<35–50 ms** effortlessly for mouth + heuristic brows/cheeks, whereas full neural ARKit-52 models (`LAM_Audio2Expression` / `Audio2Face-3D v2.3`) trade **100–300+ ms** sliding-window context + significant CPU/GPU budget for realistic cheeks, lips, and micro-expressions (though sender-side timestamping can hide ~60–100 ms inside WebRTC's natural voice latency).

---

## Sources & Verified References

- **Apple visionOS `SpatialTemplate` (GroupActivities):** https://developer.apple.com/documentation/groupactivities/spatialtemplate
- **Valve Steam Frame Developer Docs (OpenXR `XR_EXT_eye_gaze_interaction`):** https://partner.steamgames.com/doc/steamframe/controllers
- **Steam Frame Eye/Blink OSC Bridge (`frameeyeosc`):** https://github.com/sasaken1102r/frameeyeosc
- **Gaffer On Games — Snapshot & Smallest-Three Quaternion Compression:** https://gafferongames.com/post/snapshot_compression/
- **OpenAL Soft (Linux `aarch64` PipeWire + HRTF):** https://github.com/kcat/openal-soft
- **Valve Steam Audio (`libphonon`):** https://github.com/ValveSoftware/steam-audio
- **Rust `audionimbus` / `kira` / `hrtf`:** https://crates.io/crates/audionimbus , https://docs.rs/kira , https://docs.rs/hrtf
- **`@met4citizen/headaudio` & `TalkingHead` & `HeadTTS`:** https://github.com/met4citizen/HeadAudio , https://github.com/met4citizen/TalkingHead
- **`wLipSync` & `uLipSync` (MFCC):** https://github.com/mrxz/wLipSync , https://github.com/hekomi/uLipSync
- **`interviewflowai/talking-avatar` (1 MB MIT causal CNN `viseme-model.bin`):** https://github.com/interviewflowai/talking-avatar (https://talking-avatar.dev)
- **LAM Audio2Expression (Apache 2.0) & Fused ARKit-52 ONNX:** https://github.com/aigc3d/LAM_Audio2Expression , https://huggingface.co/myned-ai/wav2arkit_cpu , https://huggingface.co/enconvo/avatar-lipsync-1-onnx
- **NVIDIA Audio2Face-3D (MIT SDK + NVIDIA Open Model License):** https://github.com/NVIDIA/Audio2Face-3D , https://github.com/NVIDIA/Audio2Face-3D-SDK , https://huggingface.co/nvidia/Audio2Face-3D-v3.0
- **NeuroSync (`AnimaVR/NEUROSYNC`):** https://huggingface.co/AnimaVR/NEUROSYNC
- **ONNX Runtime (ARM64 KleidiAI / XNNPACK / WebGPU):** https://onnxruntime.ai/docs/execution-providers/Xnnpack-ExecutionProvider.html , https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html
- **MPFB2 (MakeHuman Plugin for Blender — native ARKit 52 `faceunits01`):** https://github.com/makehumancommunity/mpfb2
- **VRM 1.0 Specification (`VRMC_vrm`):** https://github.com/vrm-c/vrm-specification
- **Ready Player Me Shutdown (Netflix acquisition Dec 19, 2025; API shutdown Jan 31, 2026):** reported via TechCrunch / Streamoji (public API discontinued Jan 31, 2026)
- **MetaHuman UE 5.6 Non-Engine Product Licensing:** https://www.metahuman.com / Unreal Engine 5.6 EULA update
- **Three.js WebGL2 Morph Targets (`DataArrayTexture`):** https://threejs.org/docs/#api/en/textures/DataArrayTexture
