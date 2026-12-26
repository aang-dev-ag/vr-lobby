# 06 — Spatial VR Avatars ("Vision Pro-Like Floating 3D Windows") & Real-Time Speech-Driven Facial Animation (Raw Research Reference)

> **Scope & Target Platforms (Verified Late 2026)**
> - **Native VR Client:** Valve Steam Frame (`frame`, SteamOS `aarch64` / `holo`, Qualcomm Snapdragon 8 Gen 3, 16 GB LPDDR5X, Adreno 750 GPU + Mesa Turnip Vulkan driver, OpenXR / SteamVR, PipeWire audio, non-root `steamos` user).
> - **Browser VR Client:** Windows 11 desktop browser running WebGL2 / WebXR (with optional WebGPU compute for ML inference; lab reference GPUs: RTX 3060 Laptop 6 GB / RTX A2000 8 GB).
> - **Design Trajectory:** v1 procedural voxel floating 3D bust with ultra-low-latency DSP/micro-model speech lip-sync and spatial HRTF audio → v2 realistic glTF 2.0 / VRM 1.0 head with full 52 ARKit blendshapes (FACS facial muscle animation) over the exact same network wire protocol.

---

## 1. Spatial "Floating 3D Window" Avatar Design & Coordinate Alignment

### 1.1 Apple Vision Pro Design Patterns: Standard Persona vs. Spatial Persona vs. Hybrid Portal

Apple visionOS exposes two distinct avatar paradigms during FaceTime and SharePlay experiences, which inform three concrete visual architectures for a cross-platform VR lobby:

| Design Pattern | Visual Presentation | Spatial Movement & Presence | Engineering Complexity & Trade-offs |
|---|---|---|---|
| **A. Vision Pro "Standard Persona" (FaceTime Tile)** | Upper torso/head rendered inside a floating 2D rectangular frosted-glass window/tile against a blurred background. | Window is locked in space (grab, resize, reposition like an app window); the avatar is confined strictly inside its rectangle. | Lowest complexity, familiar video-call framing, but fails the requirement that avatars physically translate in 3D space when users move in their room. |
| **B. Vision Pro "Spatial Persona" (Feathered Floating Bust)** | Breaks out of the 2D tile entirely: free-floating 3D **head + shoulders** (+ optional floating hands) existing directly in the room, with soft feathered/translucent edges fading smoothly where the torso terminates ("social force ghost"). | Full 6DoF movement untethered from a rectangular box. Users can lean, turn, walk around, make eye contact, and point at shared virtual screens with anchored Spatial Audio. | **Best fit for physical presence.** Avoids full-body IK, floor-height calibration errors, leg/torso clipping, and heavy skeleton rigging. Cheap to shade even in v1 voxels via a vertical alpha-fade or dithered dissolve at the shoulder base. |
| **C. Hybrid "Floating 3D Parallax Window / Portal"** | A sleek translucent rounded-glass bezel, halo ring, or floating portal frame that **translates and yaws smoothly with the user's 6DoF head pose**, framing the 3D head/bust inside (via stencil buffer, clip plane, or surrounding ring). | Combines the explicit "floating window" visual boundary with true 6DoF physical movement in space. | Mitigates the "disembodied floating head" eeriness if desired, and provides a natural UI anchor for a nameplate, active-speaker glow ring, mute icon, and network status indicator. |

**Recommended Visual Architecture:** Implement **Option B (feathered 3D bust)** as the core mesh primitive with a toggleable **subtle glass bezel / speaking halo ring** (Option C). Both share the exact same 6DoF transform, coordinate alignment, and rendering path.

---

### 1.2 Shared Coordinate-Space Alignment (`SpatialTemplate` Model)

Two peers in heterogeneous physical spaces (e.g., a seated Windows desktop WebXR user in a 1 m × 1 m desk space and a standing Steam Frame user in a 3 m × 3 m living room) **cannot** share raw `local-floor` or `stage` OpenXR/WebXR coordinates directly—doing so causes users to clip into each other, face mismatched walls, clip behind the shared screen, or appear at mismatched vertical heights.

#### visionOS `SpatialTemplate` Reference Pattern (`GroupActivities`)
- In visionOS `GroupActivities`, the shared application window or volume sits at the **shared coordinate origin `(0, 0, 0)`**.
- Participant seats are defined in **meters** along horizontal (`x`) and depth (`z`) axes relative to `.app` using `.app.offsetBy(x:z:)` (ergonomic viewing/conversational distance: **1.0–2.0 m** from content).
- Optional roles (`SpatialTemplateRole`, e.g., `.presenter` vs. `.audience`) assign specific seats; unassigned seats fill dynamically.
- By default, visionOS orients every seat toward `(0, 0, 0)` unless overridden (e.g., presenter facing audience, or conversational semi-circle). If no custom template is provided, the system falls back to a comfortable circle/semi-circle around the window.

#### Multi-Room Lobby Seat-Anchor & Soft-Clamped 6DoF Delta Math
Adopt the `SpatialTemplate` paradigm across both OpenXR and WebXR:

1. **Shared World Origin:** Place the shared virtual screen / table at `(0, 0, 0)` facing `+Z`.
2. **Seat Slot Table:** Assign each peer `i` a seat anchor `Seat_i = (S_pos, S_yaw)`:
   - *Watch-Together / Side-by-Side (2–4 peers):* `x ∈ {-0.65, +0.65}` m (or spaced 0.9–1.2 m laterally), `z = 1.8` m, `S_yaw = 0°` (optionally angled inward `±10°` toward `(0, 0, 0)`).
   - *Conversational Circle:* Radius `1.4–1.8` m around `(0, 0, 0)`, seats facing inward.
   - *Shared Nominal Eye Height:* `Y_eye = 1.50` m (configurable per room template).
3. **Local Recenter Origin (`P_origin`):** On lobby join (or explicit user recenter), record the user's current HMD pose in their native `local` / `local-floor` tracking space:
   - `O_pos = (head.x, head.y, head.z)`
   - `O_yaw = extract_yaw(head.rot)` *(strictly yaw-only; ignore pitch and roll so the shared horizon remains gravity-aligned even if the user looked down while recentering).*
4. **Per-Frame Local Delta Extraction:**
   ```text
   raw_delta_pos = R_y(-O_yaw) * (head.pos - O_pos)
   delta_rot     = R_y(-O_yaw) * head.rot
   ```
5. **Soft-Clamped Translation & Eye-Height Normalization:**
   Instead of a hard bounding box (which feels jarring when a user leans near the limit), apply a smooth `tanh` soft-knee clamp so small physical movements remain ~1:1 (`tanh(u) ≈ u` for small `u`) while large physical room walks saturate safely inside the peer's personal bubble:
   ```text
   // Horizontal radial soft-clamp (e.g., R_max = 0.85 m to 1.20 m)
   r_xz = hypot(raw_delta_pos.x, raw_delta_pos.z)
   scale_xz = (r_xz > 1e-5) ? (R_max * tanh(r_xz / R_max) / r_xz) : 1.0
   clamped_x = raw_delta_pos.x * scale_xz
   clamped_z = raw_delta_pos.z * scale_xz

   // Vertical soft-clamp around shared nominal eye height (e.g., Y_max = 0.45 m)
   clamped_y = Y_max * tanh(raw_delta_pos.y / Y_max)

   clamped_delta_pos = vec3(clamped_x, clamped_y, clamped_z)
   ```
6. **Shared-World Avatar Transform:**
   ```text
   world_pos = vec3(S_pos.x, Y_eye, S_pos.z) + R_y(S_yaw) * clamped_delta_pos
   world_rot = R_y(S_yaw) * delta_rot
   ```
   - **Result:** Leaning forward, ducking, tilting head, and turning to look at a peer vs. the shared screen render 1:1 in real physical scale; seated and standing users maintain natural eye-level contact; peers can never sink into the floor, clip through the shared screen, or overlap inside another user's head.
   - **Future Joystick Locomotion Hook:** When joystick locomotion is added later, the joystick simply mutates `S_pos` and `S_yaw` smoothly without changing any of the local 6DoF math.

---

### 1.3 6DoF Pose Networking, Binary Wire Format & Smoothing

#### Transport & Tick Rate
- **WebRTC DataChannel Configuration:** Dedicated unreliable, unordered channel:
  ```js
  const poseChannel = pc.createDataChannel("avatar-pose", {
    ordered: false,
    maxRetransmits: 0,
  });
  poseChannel.binaryType = "arraybuffer";
  ```
  Retransmitting a dropped pose packet 100 ms later creates rubber-banding/teleporting; freshness always dominates reliability.
- **Send Rate Trade-offs:**
  - **20 Hz (50 ms):** Ultra-low bandwidth; requires wider interpolation delay (~100 ms) and feels slightly sluggish for fast head nods.
  - **30 Hz (33.3 ms):** Cross-platform sweet spot for social VR (smooth interpolation with ~66 ms jitter buffer, negligible CPU/bandwidth).
  - **60 Hz (16.6 ms):** Optional high-precision LAN mode matching VR display cadence; watch browser DataChannel backpressure (`bufferedAmount`) under multi-peer fanout.

#### Smallest-Three Quaternion Compression (Glenn Fiedler / *Snapshot Compression*)
Raw uncompressed 3-node VR state (Head + Left Hand + Right Hand) uses `3 × (12 B pos + 16 B quat) = 84 B/frame`. For unit quaternions (`x² + y² + z² + w² = 1`), the **Smallest-Three** algorithm compresses 16 bytes down to **4 bytes (32 bits)**:
1. Find index `idx ∈ {0, 1, 2, 3}` of the component with the largest absolute value `|q[idx]|`.
2. Enforce `q[idx] > 0`: if `q[idx] < 0`, negate all four components `(x, y, z, w) ← (-x, -y, -z, -w)` (since `q` and `-q` represent the exact same 3D rotation). This eliminates the need for a sign bit on the omitted component.
3. Because the largest component has magnitude `≥ 1/2`, the remaining three components strictly lie in `[-1/√2, +1/√2] ≈ [-0.70710678, +0.70710678]`.
4. Quantize each of the 3 remaining components to a **10-bit unsigned integer** `[0..1023]` (`step ≈ 0.001382`, worst-case reconstruction error `< 0.0007` per component ≈ `~0.04°` angular error):
   ```text
   packed_u32 = (idx << 30) | (q_a10 << 20) | (q_b10 << 10) | q_c10
   ```
5. On decode, map each 10-bit integer back to `[-1/√2, +1/√2]` and reconstruct the omitted component:
   ```text
   q[idx] = sqrt(max(0.0, 1.0 - a*a - b*b - c*c))
   ```
   *(If higher precision is ever needed, 15 bits per component packs into 6 bytes.)*

#### Compact Binary Packet Layout (Pose + Eyes + Optional ARKit-52 Blendshapes)

**Packet A — Head Pose & Eye Gaze (19 bytes fixed):**

| Offset | Type | Size | Field | Notes |
|---|---|---|---|---|
| `0` | `uint16` | 2 B | `seq` | Monotonic wrap-aware packet sequence (`(int16)(seq - last_seq) > 0` drops stale out-of-order packets) |
| `2` | `uint32` | 4 B | `media_ts_ms` | Sender clock / WebRTC audio timeline timestamp in milliseconds for A/V lip-sync alignment |
| `6` | `int16[3]` | 6 B | `delta_pos_mm` | Clamped local delta `(x, y, z)` in millimeters relative to seat anchor (`±32.767 m` range, `1 mm` precision) |
| `12` | `uint32` | 4 B | `delta_rot_s3` | Smallest-three compressed head orientation quaternion |
| `16` | `int8[2]` | 2 B | `eye_yaw_pitch` | Combined eye gaze yaw & pitch relative to head forward (`[-127..127]` → `±45°`, `~0.35°` precision) |
| `18` | `uint8` | 1 B | `flags_blink` | Bit 0: `has_sender_face` (1 = ARKit weights attached/active); Bit 1: `hw_eye_gaze`; Bit 2: `hw_blink`; Bits 3–7: quantized blink closure (`0..31`) |

- **Pose-only bandwidth per peer:** `19 B × 30 Hz = 570 B/s (~4.56 kbps)` (`1,140 B/s` / `9.12 kbps` at 60 Hz).

**Packet B — Facial Blendshapes (Appended or Separate Unreliable Message, 52 bytes full ARKit-52):**
- `uint8[52]`: Canonical Apple Live Link Face ARKit 52 order (`browDownLeft` through `tongueOut`), quantized `[0.0, 1.0] → [0..255]` (`0.39%` precision per channel).
- **Full ARKit-52 bandwidth per peer:** `52 B × 30 Hz = 1,560 B/s (~12.48 kbps)`.
- **Combined Head + Eyes + ARKit-52 total:** `71 B/frame × 30 Hz = 2.13 KB/s (~17.0 kbps)` — less than a third of a standard 48–64 kbps Opus voice stream.
- **v1 Compact Variant (optional):** Send only a 16-channel or 24-channel speech+eye subset (`24 B/frame` = `720 B/s` / `5.76 kbps` at 30 Hz), unpacking into the same canonical 52-float client-side array.

#### Receiver Jitter Buffer, Interpolation & Capped Dead-Reckoning
1. **Ring Buffer:** Store the last 8–16 received snapshots sorted by `media_ts_ms` (discarding packets with older `seq`).
2. **Adaptive Playout Delay:** Render remote avatars at `t_render = t_local_est - delay_ms`, where `delay_ms` defaults to `~50–66 ms` (2 ticks at 30 Hz) and adapts upward (capped ~100–120 ms) if inter-arrival jitter spikes.
3. **Bracketing Interpolation:** Find snapshots `A` and `B` where `t_A ≤ t_render ≤ t_B`, compute `α = (t_render - t_A) / (t_B - t_A)`:
   - Position: `lerp(A.pos, B.pos, α)` (or cubic Hermite spline using finite-difference velocity for smoother curved arcs at 20 Hz).
   - Orientation: shortest-arc `slerp(A.rot, B.rot, α)` (flip sign of `B.rot` if `dot(A.rot, B.rot) < 0`).
   - Blendshapes: `lerp(A.bs[k], B.bs[k], α)` followed by light One-Euro / critically-damped smoothing if needed.
4. **Capped Dead-Reckoning on Packet Loss:** If `t_render > t_latest`, extrapolate using last observed linear velocity `v` and angular velocity `ω`, damped by `exp(-dt_over / 0.06)` and **hard-capped at `dt_over ≤ 100–150 ms`**. Beyond 150 ms, freeze cleanly into idle state (keeping procedural blinks alive) so a disconnected peer never flies off to infinity.

---

### 1.4 Spatialized Voice Audio (HRTF)

Anchor each peer's audio emitter at the avatar's **mouth world position**:
```text
mouth_pos = world_pos + world_rot * vec3(0.0, -0.06, +0.08)
```
Update the local audio listener's position, forward vector, and up vector every render frame from the active HMD pose.

#### Windows Browser (WebGL2 / WebXR) — Web Audio `PannerNode` HRTF
- **Recommended Graph:**
  ```js
  const audioCtx = new AudioContext({ sampleRate: 48000 }); // Match WebRTC Opus native rate
  const source = audioCtx.createMediaStreamTrackSource(remoteAudioTrack);
  const panner = audioCtx.createPanner();
  panner.panningModel = "HRTF";
  panner.distanceModel = "inverse";
  panner.refDistance = 1.0;
  panner.rolloffFactor = 1.0;
  panner.coneInnerAngle = 120;
  panner.coneOuterAngle = 240;
  panner.coneOuterGain = 0.65;

  source.connect(panner);
  panner.connect(audioCtx.destination);
  ```
- **Known Browser Quirks & Bug IDs:**
  1. **Legacy Chromium WebRTC `MediaStreamAudioSourceNode` Silence Bug (`crbug 933677` / `40717757`):** Historically in Chromium, piping a remote WebRTC `MediaStream` into `createMediaStreamSource()` without also attaching it to a muted `<audio>` element (`const a = new Audio(); a.muted = true; a.srcObject = stream;`) caused Chrome's lazy evaluation to starve the Web Audio graph and output silence. In modern Chromium builds (2025–2026), Blink pipeline refactoring and the newer **`createMediaStreamTrackSource(track)`** API generally eliminate the need for this dummy `<audio>` hack. **Critical warning:** NEVER attach `srcObject` to an *unmuted* `<audio>` element simultaneously with a `PannerNode`, or Chrome plays an unspatialized duplicate directly to the speakers. Still run a smoke test on the target Windows Chrome/Edge WebXR version to verify audio flows without a dummy element.
  2. **Aggressive Garbage Collection Muting:** Chrome aggressively GCs `MediaStreamAudioSourceNode` / `PannerNode` chains if JavaScript drops strong references, causing peer audio to cut out silently seconds after joining. Always retain strong references to `source`, `panner`, and `gain` inside a persistent `Map<PeerId, PeerAudioNodes>`.
  3. **Autoplay Policy Suspension:** Creating an `AudioContext` prior to user interaction leaves `audioCtx.state === 'suspended'`. Always call `await audioCtx.resume()` inside the "Join Lobby" or "Enter VR" click handler.
  4. **48 kHz Sample Rate & Multi-Peer HRTF CPU Budget:** Matching `AudioContext` to 48 kHz eliminates on-the-fly resampling jitter against Opus. Because HRTF convolution runs on the real-time audio thread, dense rooms with many simultaneous speakers can cause crackling/dropouts; dynamically switch distant peers (>15 m) from `panningModel = 'HRTF'` to `'equalpower'` or mute via `GainNode`.

#### Native Steam Frame (Linux `aarch64` SteamOS + PipeWire) — Spatial Audio Libraries

| Library | License | Linux `aarch64` Status | Audio Backend | HRTF & Acoustics | Recommendation |
|---|---|---|---|---|---|
| **OpenAL Soft** (`kcat/openal-soft`) | LGPL | **First-class native support** (source & Linux `aarch64` packages) | Native **PipeWire**, PulseAudio, ALSA | Built-in optimized software HRTF (`ALC_SOFT_HRTF`), supports custom `.mhr` profiles compiled via `makemhr` from SOFA datasets (e.g., SADIE D2); EFX reverb optional. Enable programmatically via `ALC_HRTF_SOFT = ALC_TRUE` or `~/.alsoftrc` (`[general] hrtf = true`). | **Primary v1 & v2 recommendation** for Steam Frame — zero cross-compilation risk, direct PipeWire integration, low CPU overhead. |
| **Steam Audio** (`ValveSoftware/steam-audio`, `libphonon.so`; Rust `audionimbus` / `audionimbus-sys`) | Apache 2.0 | **Prebuilt arch gap:** Official Valve SDK releases ship Linux `x86_64`, Windows, macOS, iOS `arm64`, and Android `armv7`/`arm64`, **NOT prebuilt Linux `aarch64`**. | DSP library (feed output into PipeWire / cpal / OpenAL) | Industry-grade binaural HRTF + physics-based geometry occlusion, transmission, multi-bounce reflection, diffraction, and pathing. | **Defer unless physical room acoustics/occlusion are required** — requires compiling `libphonon.so` from source for Linux `aarch64`. |
| **Kira + `hrtf` crate (Pure Rust)** | MIT / Apache 2.0 | Compiles cleanly for Linux `aarch64` | `cpal` (ALSA / PipeWire-ALSA / JACK) | `kira` handles mixing, tweens, and basic distance/stereo panning; `hrtf` crate adds frequency-domain overlap-save HRIR sphere convolution (SADIE/SOFA). | Viable pure-Rust option if avoiding C FFI, though FFT-heavy pure-Rust convolution requires careful block-size tuning vs. SIMD-tuned OpenAL Soft. |

---

### 1.5 Steam Frame Eye Tracking + Procedural Fallback

Eye gaze and natural blinking are the single highest-leverage realism multiplier for floating head avatars—even on low-poly/voxel heads—because static eyes immediately trigger an eerie "dead stare."

#### Valve Steam Frame Hardware & API Reality (Verified Late 2026)
- **Hardware:** Steam Frame ships built-in internal IR eye-tracking cameras primarily engineered for foveated rendering (standalone) and foveated wireless streaming (PCVR).
- **Official Public OpenXR Extensions** (`https://partner.steamgames.com/doc/steamframe/controllers`):
  - **`XR_EXT_eye_gaze_interaction`:** Standard Khronos vendor-agnostic extension exposed to native OpenXR apps and engines.
  - **`XR_META_foveation_eye_tracked`:** Complementary extension for eye-tracked foveated rendering.
- **Exact Limitations of `XR_EXT_eye_gaze_interaction`:**
  - Exposes only a **single combined eye-gaze pose ray** (origin between the eyes + gaze orientation).
  - **Does NOT expose** per-eye independent vectors, pupil dilation, squint/widen, or explicit eyelid openness / blink channels.
  - Attempting to infer blinks by watching pose validity flags drop (`XR_SPACE_LOCATION_ORIENTATION_VALID_BIT`) is unreliable because runtimes often return noisy or frozen last-known poses while eyes are closed rather than invalidating the pose.
- **Vendor Extensions / Legacy APIs (Not Native Standalone Steam Frame):**
  - `XR_FB_eye_tracking` / `XR_FB_eye_tracking_social` are Meta Quest-proprietary extensions and do not natively apply to SteamOS on Steam Frame.
  - `VREyeTrackingData_t` is part of the older OpenVR / SteamVR API rather than the modern OpenXR path Valve documents for Steam Frame.
- **Low-Level Steam Frame Eye-Openness & Blink Findings (2026):**
  - Steam Frame's internal `eye-server` maps per-eye gaze vectors and eyelid openness metrics into shared memory at **`/dev/shm/eye-server.mmap`**, and internal IR camera streams expose pupil dilation, squints, and widened eyes.
  - Community open-source tool **`frameeyeosc`** (original `konsti219/frameeyeosc`, widely used fork **`sasaken1102r/frameeyeosc`**, GUI installer `miyu0-bit/frameeye-helper`) runs on the headset in Developer Mode, polls `/dev/shm/eye-server.mmap`, applies One-Euro smoothing + gaze stabilization during blinks + a 20-second eye-fit calibration, and streams via OSC / LiveLink / `VRCFaceTracking` (`VRCFT-FrameEyeOSC`).
  - **Native SteamVR Update:** Valve's **SteamVR Beta 2.18.2** + **SteamOS 0.4.3+** added a built-in setting (*SteamVR Settings → Steam Link → Share eye tracking data to other apps on this PC*) that exports eye-openness and blink parameters over OSC during Steam Link PCVR streaming.
- **Recommended Strategy:**
  - Use **`XR_EXT_eye_gaze_interaction`** cleanly in the native OpenXR client for true hardware gaze direction, paired with **procedural blinks**.
  - Do **not** hard-depend on `/dev/shm/eye-server.mmap` (private ABI subject to SteamOS updates); at most offer an optional opt-in OSC/mmap adapter behind a feature flag.

#### Procedural Eye Gaze & Blink Model (Valve Index, WebXR, or Missing Blink Telemetry)
- **Asymmetric Blink Envelope:** Trigger blinks every `2.5–5.5 s` (randomized gamma/normal distribution, ~15–20 blinks/min) using a biologically realistic asymmetric curve: **~50 ms fast close → ~15–20 ms hold → ~120–150 ms slower open**. Include a ~10–15% chance of a rapid double-blink and trigger a reflexive blink when head yaw velocity exceeds ~120°/s (or rapid turn >35°).
- **Micro-Saccades:** Add subtle 1–4° instantaneous eye jumps every 0.4–1.5 s during fixation so pupils never freeze unnaturally.
- **Speaker-Locked Social Gaze + Eye-Lead:** When another peer is speaking (voice RMS above VAD threshold) and within ±40° of the avatar's forward heading, smoothly bias gaze target toward the speaker's eye position; otherwise bias toward the shared virtual screen center `(0, 0, 0)`. Clamp anatomical eye rotation relative to the head to `±25°` yaw / `±15°` pitch, and add slight vestibulo-ocular eye-lead during head rotations.

---

## 2. Real-Time Speech-Driven Mouth & Facial Muscle Animation (v1 → v2)

### 2.1 Critical Concept: Compute Latency vs. Algorithmic Window/Lookahead Latency

A recurring trap in audio-to-face ML benchmarks is confusing **compute latency** with **end-to-end conversational latency**:
- A non-causal Transformer/Wav2Vec2 model may boast *"45 ms compute per 1 second of audio (22× real-time)"* — **yet require buffering 1,000 ms to 2,000 ms of input audio** before emitting a chunk!
- For live two-way VR voice conversation, perceptual lip-sync tolerance requires total animation-to-audio skew ideally within **±45 ms** (acceptable up to ~80 ms behind audio; animation arriving *ahead* of audio is noticed even sooner at ~30–45 ms).
- Therefore, every candidate below is evaluated separately on **algorithmic buffering/window delay** and **inference compute time**.

---

### 2.2 Detailed Model & Algorithm Matrix

| Approach / Repo | Tier | Output Space | Algorithmic Window + Compute Latency | Payload / Params | Steam Frame (SD 8 Gen 3 Linux `aarch64`) | Browser (WebGL2 / WASM / WebGPU) | Realism | License |
|---|---|---|---|---|---|---|---|---|
| **Custom Multiband FFT / Formant + RMS + Pitch** | v1 | 4–6 channels (`jawOpen`, lip width/round, emphasis brow/cheek) | Window: **10–20 ms** (256–512 samples) + Compute: **<0.2 ms** → **~15 ms total** | **0 KB** | Negligible (<0.2% of 1 core) | Negligible (AudioWorklet) | Basic; crisp rhythm, very responsive for voxel heads | Custom / MIT |
| **`@met4citizen/headaudio`** (`met4citizen/HeadAudio`) | v1 | **15 Oculus visemes** | Window: **~20–30 ms** + Compute: **<1 ms** → **~25–35 ms total** | **~20 KB** gzipped (MFCC + Gaussian prototypes / Mahalanobis) | Negligible if ported (~200 LOC C++/Rust) | Negligible (native JS AudioWorklet) | Solid vowel/consonant distinction; mouth only | **MIT** |
| **`wLipSync` / `uLipSync`** (`mrxz/wLipSync`, `hekomi/uLipSync`) | v1 | 5–8+ calibrated visemes (A/I/U/E/O + custom) | Window: **~20–40 ms** + Compute: **<1 ms** → **~25–40 ms total** | ~50 KB WASM + tiny JSON/binary profile | Negligible if ported to C++/Rust | Very low (WASM AudioWorklet; requires HTTPS/localhost) | Good vowels; requires Unity `uLipSync` to author calibration profiles | **MIT** |
| **`interviewflowai/talking-avatar`** (`viseme-model.bin`) | v1.5 | **15 Oculus visemes** / ARKit mouth blendshapes | **Causal CNN** — near-zero structural lookahead + **<2–5 ms** JS compute → **~25–50 ms total** | **1,040,276 bytes (~1.04 MB)** | Very low (<1 ms/frame if weight loader ported to C++/Rust) | Low (**pure TS/JS** in `src/visemeModel.ts`; **zero ONNX/WASM runtime**) | Very crisp lip-sync on clean/TTS speech; mouth-focused (run WebRTC NS/AEC first on noisy mics) | **MIT** (code + weights + sample avatars) |
| **`LAM_Audio2Expression` fused ONNX** (`myned-ai/wav2arkit_cpu`, `enconvo/avatar-lipsync-1-onnx`) | **v2 (Top Pick)** | **52 canonical ARKit blendshapes** @ **30 fps** (`[1, frames, 52]`, `[0..1]`) | **Compute:** ~45 ms / 1 s audio (~22× RT on CPU); **~120 ms for 2 s window** on mobile ARM CPU (2 intra-op threads). **Algorithmic trap:** Default `LAM_Audio2Expression` uses `gap = 16000` (**1 s**); `enconvo` uses **2 s** (`[1, 32000]`). Requires a **sliding ring-buffer** (e.g. ~800–1000 ms past context + 40–80 ms hop) to hit conversational latency. | **146 MB** INT8 (`lam-int8.onnx`, `QInt8` MatMul/Gemm) / **404 MB** FP32 (`1.86 MB` graph + `402 MB` data) | **Feasible on CPU** via ONNX Runtime ARM64 (**NEON + KleidiAI + XNNPACK** on Cortex-X4 + 5×A720); profile sliding-window hop cost | **Feasible via `onnxruntime-web/webgpu`** (cache 146 MB in OPFS/IndexedDB); too heavy for pure single-threaded WASM CPU | **High**: realistic jaw, lips, cheeks, subtle brows & eye coupling | **Apache 2.0** |
| **NVIDIA Audio2Face-3D v2.3** (Regression: Claire / Mark / James) | v2 | Internal character coeffs (Mark ~301, Claire/James ~169) → **ARKit 52** via Blendshape Solver | **Window:** **520 ms (0.52 s)** audio chunk (emits **1 frame/chunk continuously**, no diffusion steps, independent of past/future poses). **Compute:** <1 ms (>400 FPS) on RTX 4090 TRT; near-RT on multithreaded ARM64 CPU. | **~76 MB** ONNX (`39.8M` params, Wav2Vec 2.0 + CNN/Transformer) + per-identity weights | Borderline-feasible on ARM64 CPU; **520 ms** context window limits conversational responsiveness unless right-context is reduced | Heavy for browser WASM; viable on desktop GPU / WebGPU with custom solver | **Very high** co-articulation + upper face | **MIT** SDK/plugins + **NVIDIA Open Model License** (commercial OK) |
| **NVIDIA Audio2Face-3D v3.0** (Diffusion) | v2 (Server/PC GPU only) | **ARKit 52** + jaw, tongue, skin, eyeballs (+ optional Audio2Emotion) | **Window:** **1.0 s** sliding window, **0.5 s stride**, emits **bursts of ~28–30 frames (~450–470 ms blocks)** + ~130–250 ms warm-up + iterative denoising steps. | **~725 MB** ONNX (`180M` params, HuBERT + Diffusion); optional *Audio2Emotion* **~1.27 GB** | **Disqualified on-device** (severe latency spikes on ARM64 CPU; requires CUDA/TensorRT GPU) | **Disqualified** in browser | **SOTA** cinematic realism & emotion | **MIT** SDK + **NVIDIA Open Model License** (*Audio2Emotion* restricted to A2F ecosystem) |
| **NeuroSync** (`AnimaVR/NEUROSYNC` / `convaitech/NEUROSYNC`) | v2 | **68 channels** @ **60 fps** (**61 ARKit blendshapes + 7 emotion dims**) | Transformer Seq2Seq; local TTS pipeline time-to-first-speech reported **<1.5 s**; not packaged for sub-80 ms live mic streaming without custom ONNX export + chunking | Lightweight PyTorch `.pth` (designed to embed in UE builds) | Needs custom ONNX export & latency profiling | No turnkey WASM/WebGPU runtime | High expressiveness + explicit emotion dims | **Dual license:** MIT (<$1M/yr revenue); commercial license >$1M/yr |
| **Sherpa-ONNX** (Streaming CTC / Zipformer) | v1.5–v2 (mouth only) | Streaming phonemes / ASR tokens → viseme lookup | **Window:** **80–160 ms chunks** + **Compute:** <50 ms on ARM64 / WASM (SIMD + Threads; WASM ~1.5–2× slower than native C++) | **15–60 MB** INT8 (+ optional Silero VAD) | Very fast (ARM64 CPU XNNPACK / KleidiAI) | Fast (WASM SIMD + Pthreads via `SharedArrayBuffer`) | Accurate consonant timing; **no cheek/brow/upper-face muscles** | **Apache 2.0** |

---

### 2.3 Per-Technology Deep Notes

#### `@met4citizen/headaudio` vs. `TalkingHead` + `HeadTTS`
- `met4citizen/TalkingHead` is primarily **text-driven**: paired with cloud TTS or `met4citizen/HeadTTS` (local browser *Kokoro-82M* neural TTS via WebGPU/WASM), it schedules exact Oculus viseme blendshapes from word/phoneme timestamps. That works for scripted/AI TTS bots, **not** live human microphone streams where no text transcript exists ahead of time.
- To handle live WebRTC/microphone audio, Mika Suominen created **`@met4citizen/headaudio`** (MIT): a **~20 KB gzipped** WebAudio `AudioWorklet` that computes MFCC feature vectors and classifies them against Gaussian prototypes via **Mahalanobis distance** to output **15 Oculus visemes** at ultra-low latency with zero ML runtime. Because the math is small and self-contained, porting the exact MFCC + prototype classifier to native Rust/C++ on Steam Frame guarantees identical behavior on both platforms.

#### `interviewflowai/talking-avatar` (`viseme-model.bin`)
- Trains a compact **causal convolutional neural network** on clean read speech (**LibriTTS-R**), packed into a **1,040,276-byte (~1.04 MB)** binary file (`viseme-model.bin`) under the **MIT License**.
- Executes directly in plain TypeScript/JavaScript (`src/visemeModel.ts`) without ONNX Runtime, WebAssembly, or GPU dependencies, supporting live streams via `attachStream()`.
- **Watch-out for live VR voice:** Because it was trained on clean read speech (LibriTTS-R), raw headset microphones with room reverb, breathing, or fan noise will produce jittery visemes unless WebRTC acoustic echo cancellation + noise suppression (AEC/NS) or RNNoise runs upstream.

#### `LAM_Audio2Expression` Fused ONNX (`wav2arkit_cpu` / `enconvo/avatar-lipsync-1-onnx`)
- Originates from Alibaba 3DAIGC / Tongyi Lab (`aigc3d/LAM_Audio2Expression`, Apache 2.0): Wav2Vec2 encoder + style-aware expression decoder mapped to **52 Apple ARKit blendshapes** at 30 fps.
- Community ONNX exports fuse the full pipeline into a single graph (`[1, num_samples]` 16 kHz float32 → `[1, frames, 52]` float32):
  - `myned-ai/wav2arkit_cpu`: FP32 (`1.86 MB` graph + `402 MB` weights = **404 MB**).
  - `enconvo/avatar-lipsync-1-onnx`: Dynamic INT8 quantization (`QInt8` on MatMul/Gemm) = **146 MB** (`lam-int8.onnx`).
- **Sliding-Window Adaptation Required for Live Conversation:**
  - Upstream `inference_streaming_audio.py` (`configs/lam_audio2exp_config_streaming.py`) slices audio with `gap = 16000` samples (1,000 ms) and `enconvo` evaluates 2-second windows (`32,000` samples, taking ~120 ms compute on a mobile ARM CPU with 2 threads).
  - For live VR chat, maintain a rolling 16 kHz ring buffer (e.g., 600–1,000 ms of recent past audio + 0–40 ms lookahead), run inference on a tight stride (every 50–66 ms on a background thread), take only the final emitted frame(s), and smooth with a One-Euro filter (5–10 ms added lag). Because Wav2Vec2 self-attention is bidirectional within the window, benchmark **both** accuracy at the right edge of the window (where right-context is zero/tiny) **and** per-hop CPU utilization on Steam Frame's Snapdragon 8 Gen 3 before committing to the hop size.

#### Steam Frame On-Device ML Hardware Reality (No Android NNAPI / No Assumed QNN FastRPC)
- Although Snapdragon 8 Gen 3 includes a powerful Hexagon Tensor Processor (HTP / NPU), Steam Frame runs **SteamOS `aarch64` Linux** (Mesa Turnip), **not Android**:
  - **Android NNAPI is absent** on Linux.
  - ONNX Runtime's **QNN Execution Provider** (Qualcomm AI Engine Direct / QAIRT) relies on probing Qualcomm Linux **FastRPC** device nodes (`/dev/fastrpc-cdsp*`) and proprietary CDSP userland/kernel drivers that are generally absent or inaccessible to the unprivileged `steamos` user on SteamOS.
- **Practical Steam Frame ML Targets:**
  1. **ONNX Runtime ARM64 CPU EP** leveraging **Arm KleidiAI** (NEON/MLAS micro-kernels integrated directly into ONNX Runtime) + **XNNPACK Execution Provider** across Snapdragon 8 Gen 3's Cortex-X4 + 5×A720 cores (pin 2–3 background threads so the VR render thread never stalls).
  2. **Vulkan Compute** (Adreno 750 via Mesa Turnip) as a future optimization if CPU contention impacts 72–90 Hz stereo frame pacing.
- **Windows Browser ML Target:** `onnxruntime-web/webgpu` (`import * as ort from 'onnxruntime-web/webgpu'`), which offloads tensor ops directly to D3D12/Vulkan GPU shaders in modern Edge/Chrome, caching quantized ONNX weights in OPFS/IndexedDB.

---

### 2.4 Making v1 Voxel Heads Feel Alive with Zero-ML DSP

Even before v2 neural ARKit-52 models arrive, drive articulated voxel sub-parts through **critically-damped springs** (`τ ≈ 35–55 ms`) or a **One-Euro filter** from lightweight DSP features:
- **Jaw block (`jawOpen`):** Driven by speech-band RMS energy (300 Hz–3.4 kHz) modulated by vowel openness (`viseme_aa` / low-mid formant energy).
- **Lip width & rounding (`mouthFunnel`, `mouthSmile`):** High-frequency sibilance ratio (4–8 kHz energy for `S/SH/F/TH`) widens/flattens mouth blocks; strong low-formant energy (`O/U`) narrows/protrudes them.
- **Heuristic upper-face coupling (`browInnerUp`, `cheekSquint`):** Feed positive pitch/RMS emphasis derivatives (smoothed slowly, `τ ≈ 120 ms`) into subtle brow raises and cheek lifts so laughter, questions, and excited emphasis register visually.
- **Idle breathing & gaze:** Add tiny `~0.2 Hz` idle breathing bob (`±3 mm`) when head velocity is near zero, plus live eye gaze / procedural blinks (§1.5).

---

## 3. Sender-Side vs. Receiver-Side Inference Architecture

**Recommended Architecture: Sender-Side inference as primary path + ultra-cheap Receiver-Side DSP fallback.**

| Evaluation Axis | Sender-Side Inference (Primary) | Receiver-Side Inference (Fallback Only) |
|---|---|---|
| **Audio Signal Fidelity** | Operates on **clean local PCM mic audio** (post-AEC/NS/AGC, *pre-Opus*), preserving subtle high-frequency fricatives (`F/V/S/TH`) and plosives (`P/B/M`) cleanly. | Operates on **lossy Opus-decoded audio** corrupted by bandwidth compression, jitter, and Packet Loss Concealment (PLC). |
| **Compute Scaling with N Peers** | **O(1) per device:** Each client evaluates only *its own* microphone stream once, even in a 6-person lobby. | **O(N) per device:** Steam Frame or a browser tab must execute N simultaneous inference pipelines while sustaining 72–90 Hz stereo VR rendering. |
| **Network Bandwidth** | **Negligible:** Full 52 ARKit blendshapes quantized to `uint8` = **52 B/frame** = **1.56 KB/s (~12.5 kbps)** at 30 Hz (or ~24 B/frame = 5.8 kbps for speech-only subset). | 0 extra DataChannel bytes. |
| **Heterogeneous Hardware** | **Major advantage:** A Windows PC peer (RTX GPU / WebGPU) can run a rich v2 ARKit-52 neural model on its own voice while a constrained peer runs v1 DSP/visemes mapped into the **exact same 52-channel wire schema**. Every receiver stays model-agnostic. | Bottlenecked by the weakest receiving client's compute budget. |
| **Conversational A/V Sync** | **Structural latency win:** WebRTC Opus framing + network RTT + receiver jitter buffer already impose **~60–120 ms** of voice transit latency. Sender-side inference taking 30–60 ms tagged with `media_ts_ms` arrives **concurrently with (or slightly ahead of) audio playout**, allowing exact lip-sync alignment **without adding artificial delay to live conversation!** | Adds full inference latency *after* remote audio arrives, forcing either visibly lagging lips or artificially delaying voice playback (degrading turn-taking). |

**Automatic Fallback Protocol:** Set bit 0 (`has_sender_face`) in the 19-byte pose header. If a peer transmits audio without face packets (thin/legacy client or DataChannel outage), the receiver seamlessly engages its local 0-KB v1 DSP / `@met4citizen/headaudio` estimator on that peer's decoded audio stream.

---

## 4. Avatar Asset Pipeline & Efficient Rendering (v1 → v2)

### 4.1 Protocol & Driver Unification from Day 1
Standardize the internal animation state and wire protocol around the **canonical 52 Apple ARKit blendshape indices** (`0..51`) + 6DoF head pose + eye gaze from v1 onward:
- **v1 Voxel Driver:** Reads a small subset (`jawOpen`, `mouthFunnel`, `mouthSmileLeft/Right`, `cheekSquintLeft/Right`, `browInnerUp`, `eyeBlinkLeft/Right`, `eyeLook*`) to animate rigid voxel transforms/shader uniforms.
- **v2 Realistic Head Driver:** Feeds the exact same 52-float array straight into glTF 2.0 morph target weights — **zero protocol migration or receiver rewrite**.

### 4.2 v1 Asset & Rendering: Procedural Voxel Floating Bust
- **Geometry Budget:** Procedural voxel head + neck + beveled shoulders (e.g., 12×14×12 grid, greedy-meshed or culled interior faces with baked per-vertex voxel ambient occlusion), partitioned into **7–9 rigid part IDs** stored in a `uint8` vertex attribute:
  `0: skull/shoulders`, `1: hinged jaw`, `2: upper lip`, `3–4: L/R brows`, `5–6: L/R eyelids`, `7–8: L/R pupils`.
- **Draw Calls & GPU Cost:** **1 draw call per avatar** (single static vertex buffer + small uniform array of 9 `mat4` part transforms). Identical GLSL/WGSL shader runs on both WebGL2 and Steam Frame Vulkan at **<0.1 ms GPU cost**.
- **Vision Pro Feathered Base:** Apply a smooth vertical fade near the bottom of the shoulder bust (`alpha = smoothstep(y_min, y_fade, local_pos.y)`). To avoid transparent alpha-sorting artifacts under MSAA in VR, prefer **alpha-to-coverage (`SAMPLE_ALPHA_TO_COVERAGE`)** with a screen-space blue-noise / Bayer dither pattern on the feathered skirt!

### 4.3 v2 Asset Pipeline: Realistic glTF 2.0 / VRM 1.0 Heads with ARKit 52 (2026 Landscape)

| Asset Pipeline | Late-2026 Status | Licensing | ARKit 52 & glTF 2.0 Workflow | Verdict |
|---|---|---|---|---|
| **MPFB2 (MakeHuman Plugin for Blender)** (`makehumancommunity/mpfb2`) | Active, open-source | Open-source (CC0-friendly base assets depending on packs) | **v2.0.16+** ships the `faceunits01` asset pack providing **native ARKit 52 shape keys** directly in Blender, with slider controls, `.json` presets, and clean direct `.glb` export. | **Top recommendation for v2 realistic human busts** — zero cloud dependency, zero vendor lock-in, clean glTF 2.0 export. |
| **MetaHuman (Unreal Engine 5.6+)** | Active; **major license policy shift in UE 5.6** | Under UE 5.6+ EULA, finished MetaHuman characters & animations are classified as **"Non-Engine Products"**: **100% free under $1M USD revenue / 12 months**, legally usable in Unity, Godot, WebGL, and custom Vulkan engines with **zero Unreal Engine royalties** (seat license applies >$1M/yr). Commercial resale of finished custom characters permitted. | Must still generate/assemble inside **UE 5.6+** (no standalone creator). Epic's **RigLogic** does **not** run outside UE — must export/bake meshes + ARKit 52 blendshapes (often via Blender/DNA plugins) and **aggressively decimate** high-LOD meshes and 4K/8K textures to avoid WebGL2/mobile VR OOM crashes. | **Strong optional upgrade for bespoke ultra-realistic busts** if willing to run a one-time UE 5.6 + Blender bake/decimation pipeline. |
| **VRoid Studio + VRM 1.0 (`VRMC_vrm`)** | Active, free | Creator-defined per-avatar VRM license metadata | Exports `.vrm` (glTF 2.0 `+Z` forward with `VRMC_vrm` extension). Native VRM 1.0 defines standard expression presets (`happy`, `angry`, `surprised`, etc.); extended to full **ARKit 52 ("Perfect Sync")** via Blender/Unity converters (e.g., HANA_Tool / VRoid-to-ARKit). First-class `three-vrm` web loader. | **Best path for stylized / semi-stylized avatars** (significantly more forgiving of audio-inferred facial muscles than photoreal skin). |
| **Ready Player Me** | **DISCONTINUED** (see §5) | Shut down | Public creator & APIs shut down **Jan 31, 2026** following Dec 19, 2025 Netflix acquisition. | **Disqualified** for new pipelines. |
| **Avaturn** | Active (B2B/enterprise focus) | Commercial SaaS (**~$800/mo Pro tier**, 1,000 avatars/mo, $0.15/additional; custom Enterprise) | Selfie-to-3D `.glb` (Mixamo skeleton); **T2 avatars** include separate mouth/eyeballs and native **ARKit 52 blendshapes**. | **Disqualified on cost** unless enterprise selfie-onboarding budget exists. |

### 4.4 Rendering 52 Morph Targets Efficiently: WebGL2 vs. Native Vulkan

#### The WebGL2 `MAX_VERTEX_ATTRIBS = 16` Wall
- WebGL2 only guarantees **`MAX_VERTEX_ATTRIBS = 16`** (32 on some desktop GPUs). Binding 52 morph targets as individual vertex attributes (requiring 52 attributes for position deltas alone, or 104 for position + normal deltas) **fails immediately**.
- **WebGL2 Solution (`DataArrayTexture` / `sampler2DArray`):**
  - Pre-bake all 52 blendshape position (and optionally normal) deltas into a 2D texture array (`sampler2DArray` — `THREE.DataArrayTexture` in Three.js, which handles this automatically for WebGL2 morph targets).
  - Each layer `slice` corresponds to one blendshape; the vertex shader indexes by `gl_VertexID` (flattened to `(u, v)`) and accumulates weighted deltas.
  - **Critical Optimization for WebGL2 + Mobile GPUs:** Looping over 52 texture fetches per vertex is vertex-ALU and memory-bandwidth heavy. **Split the `.glb` bust into separate primitives:** attach the 52 morph targets **only** to the face/head skin primitive (**~4k–10k triangles**), while keeping hair, eyes (bone-rotated), teeth/tongue (minimal targets), glasses, and shoulders as unmorphed static primitives. Also skip zero-weight blendshapes on CPU by passing only the active non-zero target indices/weights (typically 6–14 active shapes per frame out of 52) via uniform arrays!
  - *(Note: In Three.js `WebGPURenderer`, Storage Buffers replace `DataArrayTexture` automatically.)*

#### Native Vulkan (Steam Frame Adreno 750 / Mesa Turnip) — Compute-Shader SSBO Morphing
- WebGL2 lacks SSBOs (core to OpenGL ES 3.1 / Vulkan, omitted in WebGL2), whereas native Vulkan excels at them:
  1. Pack sparse non-zero blendshape deltas into flat linear **SSBOs** (no power-of-two texture padding waste).
  2. Dispatch a **Compute Shader pass once per frame per avatar** (skipping any blendshape with `weight < 0.005`) to accumulate morphed positions & normals into a device-local output vertex buffer *prior* to the stereo graphics pass.
  3. **Stereo VR Payoff:** Evaluating morph targets in a pre-pass compute shader executes **1× per vertex** instead of **2× per vertex** across left + right VR eyes (and avoids re-evaluating morphs in depth prepasses or shadow maps).

---

## 5. Rejected / Disqualified Alternatives & Exact Evidence

| Rejected Alternative | Category | Exact Reason / Evidence for Disqualification |
|---|---|---|
| **Meta `OVR LipSync` (Oculus LipSync Plugin)** | v1 Lip-Sync | Officially **End-of-Life (EOL)** / deprecated by Meta (superseded by Quest-hardware-tied Movement SDK). Distributed strictly as closed-source native binaries (`.dll`/`.so`) targeting Windows, macOS, and Android/Quest; **no WebAssembly build** (WebGL/Wasm throws `DllNotFoundException`) and **no Linux `aarch64`** deployment tier. |
| **Google MediaPipe Face Landmarker** | v2 ARKit-52 | **Computer vision model (camera/video → 478 3D landmarks → 52 ARKit blendshapes)**, **NOT audio-to-blendshapes**. MediaPipe's audio tasks only perform audio classification/embedding. Useless when a VR headset covers the user's face unless dedicated face-tracking cameras exist. *(Useful only offline as a video-to-ARKit teacher dataset generator.)* |
| **Rhubarb Lip Sync** | v1 Lip-Sync | Built on PocketSphinx forced/offline alignment; high latency designed for pre-rendered 2D character animation, incompatible with <50–80 ms real-time duplex voice chat. |
| **LivePortrait** | v2 Avatar | 2D neural portrait image/video warping renderer — cannot render true 6DoF stereo 3D geometry viewable from arbitrary VR angles without flat-card artifacts. |
| **FaceFormer / UniTalker / ARTalk** | v2 Audio-to-Face | Academic PyTorch research models largely targeting FLAME/vertex mesh deformations or autoregressive GPU-heavy decoding; lack turnkey sub-80 ms cross-platform ONNX/WebGPU streaming deployments compared to fused `LAM_Audio2Expression` ONNX. |
| **NVIDIA Audio2Face-3D v3.0 (on-device)** | v2 Audio-to-ARKit | **725 MB / ~180M-param** HuBERT + Diffusion network requiring a **1.0 s window / 0.5 s stride** (emitting ~450–470 ms bursts) plus iterative denoising loops. Engineered for CUDA/TensorRT desktop/cloud GPUs; causes severe latency spikes and breaks real-time streaming on Steam Frame ARM64 CPU and browser WebGPU. *(Only viable if offloaded to a dedicated LAN RTX GPU server.)* |
| **Meta Audio2Photoreal / Codec Avatars** | v2 Avatar | Proprietary research architectures bound to Meta's neural Codec Avatar rigs; not a usable cross-platform glTF 2.0 / ARKit-52 stack. |
| **Ready Player Me** | v2 Avatar Assets | **Acquired by Netflix on December 19, 2025**; independent public avatar creator, PlayerZero, and all third-party developer APIs **permanently shut down on January 31, 2026**. Only previously downloaded static `.glb` assets continue to function. |
| **Avaturn** | v2 Avatar Assets | Active with T2 `.glb` + ARKit 52 support, but shifted to B2B/enterprise pricing (**~$800/month Pro tier** for up to 1,000 avatars/month + $0.15/extra). Economically unsuitable for an indie/personal VR lobby. |
| **Android NNAPI & Qualcomm QNN HTP (`FastRPC`) on Steam Frame** | On-Device ML Runtime | Steam Frame runs **SteamOS `aarch64` Linux** (Mesa Turnip), not Android. NNAPI does not exist on Linux, and ONNX Runtime's QNN EP depends on probing `/dev/fastrpc-cdsp*` FastRPC drivers absent/restricted in standard SteamOS non-root userland. Use ONNX Runtime ARM64 CPU (KleidiAI/XNNPACK) instead. |
| **Prebuilt Steam Audio SDK (`libphonon.so`) on Steam Frame** | Native Spatial Audio | Official Valve SDK prebuilt binaries ship Linux `x86_64` and Android `arm64`, **not Linux `aarch64`**. Requires custom source compilation (`ValveSoftware/steam-audio`), whereas OpenAL Soft runs natively out of the box with PipeWire + HRTF. |

---

## 6. Design Decisions & Open Questions to Confirm Before Implementation

1. **Frameless Feathered Bust vs. Framed Floating Window:** Prefer Apple *Spatial Persona* (frameless 3D bust with soft feathered bottom edge) or a sleek translucent glass frame/halo that tracks 6DoF head pose?
2. **Hands in v1:** Head + shoulders bust only for v1, or also floating voxel hand blocks when OpenXR/WebXR hand/controller tracking is present?
3. **Seat Anchoring vs. Free Roaming & Window Dragging:** Keep users anchored to `SpatialTemplate` seats with a ~1 m soft-clamped personal bubble (preventing collisions/clipping with the shared screen), and optionally allow grabbing/repositioning another peer's avatar anchor like Vision Pro?
4. **v2 Uncanny Valley Bar:** Hyper-realistic scanned skin (MetaHuman / photoreal MPFB2) driven strictly by audio + gaze exposes micro-expression gaps during silence more harshly than **semi-stylized realistic heads** (e.g., Pixar/Vision-Pro-adjacent stylization or stylized MPFB2/VRoid). Confirm target art style for v2.
5. **Steam Frame Blink Integration:** Stay strictly on stable public OpenXR **`XR_EXT_eye_gaze_interaction` + procedural blinks**, or expose an optional experimental toggle for hardware blinks via SteamVR OSC / `/dev/shm/eye-server.mmap` (`frameeyeosc`)?
6. **v2 Latency vs. Expressiveness Budget:** Accept ~25–50 ms ultra-snappy mouth + heuristic upper face (v1/v1.5), or invest in sliding-window INT8 `LAM_Audio2Expression` (~60–150 ms hidden inside WebRTC's natural audio transit delay via sender-side timestamps) — or optional LAN offload to a local Windows RTX GPU machine for NVIDIA Audio2Face-3D?

---

## 7. Full Annotated Bibliography (Verified Sources & Repositories)

### Spatial Personas, VR Networking & Coordinate Systems
- **Apple Developer Documentation — `SpatialTemplate` (`GroupActivities`, visionOS):** https://developer.apple.com/documentation/groupactivities/spatialtemplate
  - *Proved:* Shared coordinate-space model with app content at `(0, 0, 0)`, seat offsets in meters via `.app.offsetBy(x:z:)`, `SpatialTemplateRole`, `SpatialTemplatePreference`, `SpatialTemplateSeatElement`, automatic orientation toward origin, 1–2 m ergonomic spacing, and default circle/semi-circle fallback.
- **Gaffer On Games (Glenn Fiedler) — *Snapshot Compression*:** https://gafferongames.com/post/snapshot_compression/
  - *Proved:* Smallest-Three unit quaternion compression (2-bit largest-component index + implicit positive sign via quaternion negation + 3×10-bit quantized components in `[-1/√2, +1/√2]` → 4 bytes vs. 16 bytes uncompressed).

### Valve Steam Frame Hardware, Eye Tracking & OpenXR
- **Valve Steamworks Partner Docs — Steam Frame Controllers & OpenXR:** https://partner.steamgames.com/doc/steamframe/controllers
  - *Proved:* Official Steam Frame eye-tracking OpenXR API is `XR_EXT_eye_gaze_interaction` alongside `XR_META_foveation_eye_tracked` for foveated rendering/streaming.
- **Khronos OpenXR Registry — `XR_EXT_eye_gaze_interaction`:** https://registry.khronos.org/OpenXR/specs/1.1/html/xrspec.html#XR_EXT_eye_gaze_interaction
  - *Proved:* Combined single gaze pose ray specification; confirms absence of standardized eyelid openness, blink, or per-eye pupil telemetry fields.
- **`sasaken1102r/frameeyeosc` (fork of `konsti219/frameeyeosc`):** https://github.com/sasaken1102r/frameeyeosc
  - *Proved:* Steam Frame's internal `eye-server` writes per-eye gaze & eyelid openness to `/dev/shm/eye-server.mmap`; details One-Euro filtering, blink-safe gaze hold, IR camera squint/pupil extraction, and OSC/LiveLink/VRCFT bridging (plus corroboration of SteamVR Beta 2.18.2 / SteamOS 0.4.3+ native Steam Link OSC eye-openness sharing).

### Spatial Audio (Web & Native Linux `aarch64`)
- **OpenAL Soft (`kcat/openal-soft`):** https://github.com/kcat/openal-soft (and https://openal-soft.org)
  - *Proved:* LGPL, native Linux `aarch64` compilation/packaging, PipeWire/PulseAudio/ALSA backends, built-in HRTF (`ALC_SOFT_HRTF`, `~/.alsoftrc` `hrtf = true`, custom `.mhr` / SOFA via `makemhr`), EFX reverb.
- **Valve Steam Audio (`ValveSoftware/steam-audio`):** https://github.com/ValveSoftware/steam-audio
  - *Proved:* Physics-based acoustics (occlusion, reflection, diffraction, HRTF) via `libphonon`; highlighted prebuilt SDK gap (ships Linux `x86_64` & Android `arm64`, not prebuilt Linux `aarch64`).
- **Rust Audio Crates — `audionimbus`, `kira`, `hrtf`:** https://crates.io/crates/audionimbus | https://docs.rs/kira | https://docs.rs/hrtf
  - *Proved:* Safe Rust wrapper for Steam Audio (`audionimbus`), pure-Rust game audio mixer (`kira`), and pure-Rust overlap-save HRIR convolution (`hrtf`) on Linux `aarch64`.
- **MDN Web Audio API — `AudioContext.createMediaStreamTrackSource()` & `PannerNode` / Chromium `crbug 933677` (`40717757`):** https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/createMediaStreamTrackSource | https://issues.chromium.org/issues/40717757
  - *Proved:* Proper WebRTC-to-WebAudio HRTF routing without double-playing `<audio>`, modern resolution of legacy muted-`<audio>` workaround, autoplay `resume()` policy, and Chrome `AudioNode` GC retention requirement.

### Speech-to-Face & Lip-Sync (v1 DSP / Micro-Models & v2 Neural ARKit-52)
- **`@met4citizen/headaudio` & `TalkingHead` & `HeadTTS`:** https://github.com/met4citizen/HeadAudio | https://github.com/met4citizen/TalkingHead
  - *Proved:* Distinction between text-driven (`TalkingHead` + `HeadTTS` Kokoro-82M) and live audio-driven (`HeadAudio`: MIT, ~20 KB gzipped, AudioWorklet, MFCC + Gaussian prototypes + Mahalanobis-distance classifier → 15 Oculus visemes).
- **`wLipSync` & `uLipSync`:** https://github.com/mrxz/wLipSync | https://github.com/hekomi/uLipSync
  - *Proved:* MIT WASM AudioWorklet port of Unity MFCC lip-sync (`lipsyncNode.weights`, `lipsyncNode.volume`); dependency on Unity `uLipSync` for calibration profile generation; HTTPS/localhost secure-context requirement.
- **`interviewflowai/talking-avatar` (`talking-avatar.dev`):** https://github.com/interviewflowai/talking-avatar | https://talking-avatar.dev
  - *Proved:* MIT-licensed **1,040,276-byte (~1.04 MB)** `viseme-model.bin` causal CNN trained on LibriTTS-R, executing in plain TypeScript/JS (`src/visemeModel.ts`) with zero ONNX/WASM runtime for 15 Oculus visemes / ARKit mouth blendshapes via `attachStream()`. Also documented Meta OVR LipSync EOL and Wasm `DllNotFoundException` failure.
- **`aigc3d/LAM_Audio2Expression`:** https://github.com/aigc3d/LAM_Audio2Expression
  - *Proved:* Apache 2.0 Wav2Vec2 + style-aware expression decoder targeting 52 ARKit blendshapes at 30 fps; `inference_streaming_audio.py` default streaming chunk `gap = 16000` (1 s at 16 kHz).
- **Fused ARKit-52 ONNX Models (`myned-ai/wav2arkit_cpu` & `enconvo/avatar-lipsync-1-onnx`):** https://huggingface.co/myned-ai/wav2arkit_cpu | https://huggingface.co/enconvo/avatar-lipsync-1-onnx
  - *Proved:* Apache 2.0 end-to-end 16 kHz raw audio → `[1, frames, 52]` canonical ARKit 52 (`browDownLeft`..`tongueOut`) at 30 fps; exact sizes (404 MB FP32 vs. **146 MB INT8 `lam-int8.onnx`**); compute benchmarks (~45 ms per 1 s audio on desktop CPU; ~120 ms per 2 s chunk `[1, 32000]` on mobile ARM CPU with 2 threads).
- **NVIDIA Audio2Face-3D Stack (GitHub & Hugging Face):** https://github.com/NVIDIA/Audio2Face-3D | https://github.com/NVIDIA/Audio2Face-3D-SDK | https://github.com/NVIDIA/Audio2Face-3D-Training-Framework | https://github.com/NVIDIA/Audio2Face-3D-Samples | https://huggingface.co/nvidia/Audio2Face-3D-v3.0 | https://huggingface.co/nvidia/Audio2Face-3D-Dataset-v1.0.0-claire
  - *Proved:* Open-source licensing split (MIT SDK/plugins + NVIDIA Open Model License permitting commercial use; Audio2Emotion ecosystem restriction); v2.3 regression (Claire/Mark/James, 39.8M params, ~76 MB ONNX, **0.52 s** window, 1 frame/chunk continuous, >400 FPS on RTX 4090 TRT) vs. v3.0 diffusion (180M params, ~725 MB ONNX + 1.27 GB Audio2Emotion, **1 s window / 0.5 s stride**, ~28–30 frame / ~450–470 ms burst emission, CUDA/TRT GPU required).
- **NeuroSync (`AnimaVR/NEUROSYNC`):** https://huggingface.co/AnimaVR/NEUROSYNC
  - *Proved:* Transformer Seq2Seq outputting 68 channels (61 ARKit + 7 emotion dims) at 60 fps, dual MIT (<$1M/yr) / commercial license, PyTorch `.pth` + `NeuroSync_Local_API` / `NeuroSync_Player`, <1.5 s local TTS-pipeline latency.
- **Sherpa-ONNX (`k2-fsa/sherpa-onnx`):** https://github.com/k2-fsa/sherpa-onnx
  - *Proved:* Apache 2.0 streaming Zipformer/CTC + Silero VAD on ARM64 Linux (XNNPACK/KleidiAI) and WASM (SIMD + Threads), 80–160 ms chunk sizes, <50 ms compute, mouth-viseme-only output scope.
- **ONNX Runtime Execution Providers (XNNPACK / KleidiAI / QNN FastRPC / WebGPU):** https://onnxruntime.ai/docs/execution-providers/Xnnpack-ExecutionProvider.html | https://onnxruntime.ai/docs/execution-providers/QNN-ExecutionProvider.html | https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html
  - *Proved:* Arm KleidiAI micro-kernel acceleration in ONNX Runtime MLAS on ARM64 CPUs; QNN EP dependency on `/dev/fastrpc-cdsp*` FastRPC drivers; `onnxruntime-web/webgpu` GPU shader offloading in browsers.
- **Google MediaPipe Face Landmarker:** https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
  - *Proved:* Confirmed RGB camera/video input (478 landmarks → 52 ARKit blendshapes) with no native audio-to-blendshape pipeline.

### Avatar Assets & Morph Target Rendering
- **MPFB2 (MakeHuman Plugin for Blender):** https://github.com/makehumancommunity/mpfb2
  - *Proved:* Open-source Blender human generator; v2.0.16+ `faceunits01` pack provides native ARKit 52 shape keys and clean direct `.glb` export.
- **VRM 1.0 Specification (`VRMC_vrm`):** https://github.com/vrm-c/vrm-specification
  - *Proved:* glTF 2.0 (`+Z` forward) avatar container standard, built-in expression presets vs. community ARKit-52 "Perfect Sync" extension, `three-vrm` ecosystem.
- **MetaHuman UE 5.6 Licensing:** https://www.metahuman.com (Unreal Engine 5.6 EULA update)
  - *Proved:* Reclassification of MetaHuman characters/animations as "Non-Engine Products" (free under $1M USD/12 mo revenue, royalty-free in third-party engines like Unity/Godot/WebGL/custom Vulkan); creation still requires UE 5.6+, RigLogic does not export natively, aggressive mesh/texture optimization mandatory for WebGL2/mobile VR.
- **Ready Player Me Acquisition & Shutdown:** TechCrunch / Streamoji (Dec 2025 – Jan 2026)
  - *Proved:* Acquired by Netflix on Dec 19, 2025; public avatar creator, PlayerZero, and third-party developer APIs shut down permanently on Jan 31, 2026.
- **Avaturn (`avaturn.me`):** https://avaturn.me
  - *Proved:* T2 `.glb` avatars with ARKit 52 blendshapes and Mixamo rigs; enterprise-shifted pricing (~$800/mo Pro tier for 1,000 avatars/mo, $0.15/extra).
- **Three.js WebGL2 Morph Targets (`DataArrayTexture`):** https://threejs.org/docs/#api/en/textures/DataArrayTexture
  - *Proved:* Packing 52+ morph target vertex/normal deltas into WebGL2 `sampler2DArray` textures to bypass `MAX_VERTEX_ATTRIBS = 16`, contrasted with Vulkan/WebGPU SSBO compute-shader morphing.
