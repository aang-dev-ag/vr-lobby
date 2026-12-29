# vr-lobby — v1 Architecture & Implementation Plan

*Baseline locked to the 8 confirmed decisions ([REQUIREMENTS.md](../REQUIREMENTS.md) §6) and live Steam Frame probe results ([probes/2026-12-26-steam-frame-probes.md](probes/2026-12-26-steam-frame-probes.md)). Status: **M0.5, M1, M2, and M3 native Steam Frame Steam UI sharing complete (hardware smoke-verified; lit dashboard & live 2-peer Frame↔Windows visual check pending); next up: M4 polish & taste iteration**.*

---

## 1. Scope & System Overview (v1)

- **Users:** **2-person** private P2P VR pre-game lobby (no perpetually online server).
- **Clients (two thin clients sharing protocol & assets):**
  - **Windows (Valve Index):** Static **TypeScript + Vite + Three.js** WebGL2/WebXR app hosted on GitHub Pages (Chrome/Edge `147+`, SteamVR as active OpenXR runtime). Also includes a flatscreen 3D preview mode for fast desktop/Mac testing and Frame Chromium 157+ smoke tests.
  - **Valve Steam Frame:** Native Linux ARM64 **Rust** app (`aarch64-unknown-linux-gnu`, OpenXR + Vulkan) installed under `/home/steamos/Applications/vr-lobby/` (no root).
- **Environment:** Minimalist Steam Frame–inspired calm skybox void, 2 `SpatialTemplate` seat anchors (`Co-Watch` side-by-side / `Conversational` arc; ring-free look), floating shared screens (any number up to 16 per player, moved and resized by their owner; they start at per-seat places, host left, guest right), thumbstick locomotion (`±8 m` arena) + snap turn, and `~0.5 s` thumbstick-hold height/seat recalibration.
- **Signaling:** Permanent shared lobby link via persisted `tailcat` key (`localStorage` on web; `~/.config/vr-lobby/` on Steam Frame) with exponential-backoff guest dialing and auto-reconnect.
- **Live updates (`web/`):** `version.json` polling with an automatic swap once the player is idle (`?autoupdate=0` opts out), fetching/validating the incoming module before detaching `RTCPeerConnection`/`XRSession`.
- **Experimental Windows helper (`tools/desktop-agent/`, outside core v1 milestones):** Optional localhost-only PowerShell input agent for clicking/scrolling your own shared screen (friend screens are view-only).
- **Agent world (`web/src/world/`, `bridge/`, experimental, outside core v1 milestones):** Each player can let their own AI agent (over MCP or plain HTTP) build objects, physics and games in the room, with models, pictures, sounds and rules, as data on three extra data channels. The player types or speaks to the agent, and it can take pictures of the room. Rules and scripts run only in the page of the player whose agent loaded them. Opt-in; the frozen v1 protocol is unchanged. Not yet run on a headset. Design: [AGENT-WORLD.md](AGENT-WORLD.md).
- **Content Sharing (v1):** Video-only sharing of each user's **Steam window** (no window audio capture in v1).
- **Voice Chat (v1):** Low-latency spatialized HRTF voice (`48 kHz` mono Opus) with **PipeWire per-game native voice-chat detection** on Steam Frame that disables lobby voice whenever a launched game activates the mic.
- **Avatars (v1):** Abstracted, pluggable **Avatar subsystem** with an ultra-minimal, reusable PoC backend so appearance/animation can be tuned later without touching networking or XR code.

```text
   Windows Chrome/Edge 147+ (GitHub Pages)              Steam Frame Native ARM64 (Rust)
   ───────────────────────────────────────              ───────────────────────────────
   • Three.js WebGL2 + WebXR (Valve Index)              • openxrs + ash/wgpu (Turnip Vulkan 1.4)
   • WebXR XRQuadLayer / XRCylinderLayer                • OpenXR Quad / Cylinder composition layer
   • getDisplayMedia() (video-only, Steam)  ◄── H.264 ──► iris /dev/video23 enc & /dev/video22 dec
   • WebRTC RTCPeerConnection               ◄── UDP  ──► str0m WebRTC (direct P2P)
   • WebAudio PannerNode HRTF + Opus        ◄── Opus ──► PipeWire 1.6.8 + NEON libopus + OpenAL Soft
   • tailcat WASM (#invite=tc...)           ◄── WSS  ──► tailcat-rs (E2E-encrypted signaling only)
   • Pluggable Avatar (FaceDriver/Renderer)             • Pluggable Avatar (FaceDriver/Renderer)
                                                        • PipeWire mic watcher (per-game handoff)
```

---

## 2. Monorepo Layout

```text
vr-lobby/
├── protocol/                  # Versioned wire spec + test vectors (shared by web & frame); world.md = agent world (outside v1)
├── web/                       # Static TypeScript + Vite + Three.js WebGL2/WebXR client (GH Pages)
│   └── src/
│       ├── net/               # tailcat WASM signaling (persisted key, backoff) + RTCPeerConnection + TURN config
│       ├── avatar/            # FaceDriver (@met4citizen/headaudio) + AvatarRenderer (minimal PoC + hands)
│       ├── xr/                # WebXR hand tracking / wire encoding / HandVisual (hands.ts) + unified wrist menu (wristMenu.ts)
│       ├── screen/            # getDisplayMedia() video-only + XRQuadLayer/fallback + desktopAgent.ts (experimental)
│       ├── games/             # Optional Game Shelf cartridges/console/TV backed by the experimental helper (gameDesk.ts, library.ts)
│       ├── live/              # version.json poll + automatic fetch-before-teardown live update (hotUpdate.ts)
│       ├── audio/             # WebAudio PannerNode HRTF + Opus track management; recorder for speech to the AI agent (clip*.ts, outside v1)
│       ├── minimalBridge/     # In progress: the page's side of minimal-bridge/, loaded with import() only (wire.ts is generated)
│       ├── world/             # Experimental agent world (outside core v1 milestones): replicated entities, swappable physics engines (physics/), models/pictures/sounds (assets/), rule sets and script sandbox (rules/), bridge link, push-to-talk (docs/AGENT-WORLD.md)
│       └── scene/             # Procedural sky backdrops (backdrops.ts), 2 seats, locomotion, recalibration, flatscreen dev mode; pictures of the room for the AI agent (sceneCapture.ts, outside v1)
├── bridge/                    # Experimental (outside core v1 milestones): Rust vr-lobby-bridge workspace — MCP + HTTP for AI agents, /v2/page WebSocket, /v1/listen speech, video forwarding, hosted ACP agents
├── minimal-bridge/            # In progress: strict forwarder-only alternative to bridge/ (protocol minimal/v1, docs/MINIMAL-BRIDGE-PLAN.md); its product logic is web/src/minimalBridge/
├── tools/
│   └── desktop-agent/         # Experimental (Windows-only, outside core v1 milestones): desktop-agent.ps1 + setup-template.ps1 (assembled into vr-lobby-helper-setup.cmd by web/vite.config.ts and checked by CI)
└── frame/                     # Rust workspace (aarch64-unknown-linux-gnu, glibc 2.39 baseline)
    └── crates/
        ├── proto/             # Shared binary pose/face packets + JSON/CBOR control messages
        ├── avatar/            # Pluggable FaceDriver + AvatarRenderer traits + minimal PoC bust
        ├── net/               # tailcat-rs signaling + str0m WebRTC + optional Cloudflare TURN minting
        ├── voice/             # PipeWire 1.6.8 capture/playback, NEON libopus, OpenAL Soft HRTF,
        │                      # steamos.mic-filters AEC check, per-game Stream/Input/Audio watcher
        ├── capture/           # Steam UI capture (IVROverlayView_003 primary / DRI3 UBWC fallback)
        │                      # + Vulkan NV12 compute + direct V4L2 iris /dev/video23 & /dev/video22
        └── xr-app/            # OpenXR + Vulkan minimalist skybox, Quad/Cylinder screen layer, seats
```

**Optional daemon split (pending confirmation in §6):** Split `frame/` runtime into two cooperating binaries from the same workspace:
1. **`vr-lobby-daemon`** (`net` + `voice` + PipeWire mic watcher) — stays alive in the background across game launches so voice persists in games *without* native voice chat and cleanly disables/mutes when a game opens the mic.
2. **`vr-lobby-xr`** (`xr-app` + `capture` + `avatar`) — owns the OpenXR session and Steam UI capture; exits or suspends when a VR game takes over the headset, freeing GPU/VRAM.

### Native Build & Link Strategy (Verified Against Device & Mac Toolchain)
- **Container:** OrbStack **`ubuntu:24.04` ARM64** (`glibc 2.39`, native Apple Silicon speed — no QEMU, no host `zig`/`go` install required). Forward-compatible with Steam Frame's SteamOS `0.5.12` (`glibc 2.43`).
- **Dynamic system links (verified present on Frame):** `libvulkan.so.1.4.309`, `libpipewire-0.3.so.0.1608.0`, `libopus.so.0.11.1`, `libopenal.so.1.25.1`, `libxcb-composite.so.0`, `libxcb-dri3.so.0`, `/opt/steamvr/bin/linuxarm64/libopenxr_loader.so`, `/opt/steamvr/bin/linuxarm64/libopenvr_api.so`.
- **Deploy:** Copy into `/home/steamos/Applications/vr-lobby/` (e.g. via `rsync`/`scp`; no root; survives SteamOS A/B updates). Bundle only non-system `.so` dependencies in `./lib/` with `-Wl,-rpath,'$ORIGIN/lib'`.
- **Never** build static `aarch64-unknown-linux-musl` binaries (Vulkan/Turnip and `vrclient.so` are glibc `dlopen` shared objects).

---

## 3. Pluggable Avatar Subsystem Contract

To keep avatar style and animation completely tunable later without touching networking or XR code, both `web/` and `frame/crates/avatar` enforce the same three-layer boundary:

1. **`FaceDriver` (input → canonical expression state):**
   - Inputs: local pre-Opus mic PCM (`48 kHz` mono) + optional OpenXR `XR_EXT_eye_gaze_interaction` ray.
   - Output: canonical `FaceFrame` containing **ARKit-52 blendshape weights** (`[u8; 52]`, quantized `0..255`), `eye_gaze` (`yaw`, `pitch` as `i8`), `blink_flags` (`u8`), and `media_ts_ms`.
   - **v1 Web PoC:** Reuse **`@met4citizen/headaudio`** (MIT, ~20 KB AudioWorklet MFCC viseme detector) mapped into the canonical ARKit subset + procedural blinks/micro-saccades.
   - **v1 Frame PoC:** Minimal RMS/formant jaw + brow estimator + OpenXR `XR_EXT_eye_gaze_interaction` + procedural blinks.
   - **Future swap-in (v2+):** `talking-avatar` causal CNN or `LAM_Audio2Expression` INT8 ONNX — zero wire-protocol change.

2. **`AvatarTransport` (canonical wire format + smoothing):**
   - Dedicated unreliable/unordered WebRTC `RTCDataChannel` (`ordered: false, maxRetransmits: 0`) @ `30 Hz`.
   - Includes a **`peer_id` byte** so v1 (2 peers) does not hardcode away future multi-peer lobbies.
   - **Pose packet (`22 B` header+pose):** `magic_ver (0xA1)` + `peer_id` + `flags` (`has_face=0x01`, `has_eye_gaze=0x02`, `speaking=0x04`, `has_hands=0x08`) + `seq (u16)` + `media_ts_ms (u32)` + `delta_pos_mm (3×i16)` + `delta_rot_s3 (u32 smallest-three)` + `eye_gaze (2×i8)` + `blink_flags (u8)`. `delta_pos_mm` / `delta_rot_s3` carry the **unclamped true head pose in the seat's frame** (`world = seat ∘ delta`, `±8 m` locomotion arena).
   - **Face block (optional, `52 B`):** canonical ARKit-52 `uint8` weights (`74 B` total pose+face). If absent, receiver runs a lightweight local DSP fallback from decoded voice audio.
   - **Hands block (optional, `+1..165 B`, max `239 B` packet):** `hand_flags (u8)` + per present hand wrist pose (`10 B`) + optional `24 × [i8; 3]` wrist-local finger joints in `2 mm` units (`72 B`). Controllers omit joints and render a proxy mitt.
   - Receiver applies a **~60 ms jitter buffer** with LERP/SLERP interpolation (reusing scratch buffers for finger joints) and ≤120 ms velocity-damped dead reckoning.

3. **`AvatarRenderer` (state → pixels):**
   - Inputs: `WorldPose` (seat anchor + rig/tracked 6DoF delta) + `FaceFrame` + speaking RMS + optional world-space `hands` (`AvatarRendererState.hands`).
   - **v1 PoC:** Ultra-minimal procedural voxel/primitive head with hinged jaw, eyes/pupils, world-upright nameplate with lit green speaking border (no avatar halo or floor rings), soft lower shoulder fade, and per-hand `HandVisual` skeletons/controller mitts rendered inside the `AvatarRenderer` boundary.
   - **Future swap-ins:** Feathered Spatial Persona bust, translucent glass portal frame, or realistic MPFB2/MetaHuman/VRM `.glb` with 52 morph targets (`DataArrayTexture` in WebGL2 / SSBO compute pass in Vulkan).

---

## 4. Video & Voice Pipeline Details (Probe-Grounded)

### 4.1 Video Sharing (v1: Video-Only, Steam Window Focus)
- **Codec policy:** **H.264 primary in both directions** (4–8 Mbps, `maintain-resolution`, `contentHint = 'detail'`, 1080p30 default).
  - **Upgrade unlocked by Probe 4:** Steam Frame's `iris_decoder` (`/dev/video22`, kernel `7.2.0`) supports **`H264`, `HEVC`, `VP90`, and `AV01`** — so Windows → Frame can optionally upgrade to AV1 or HEVC later if helpful for text crispness. Frame → Windows stays H.264 (HEVC optional SDP upgrade; no HW VP9/AV1 encode on SM8650).
- **Steam Frame → Windows (`iris_encoder`, `/dev/video23`):**
  - **Winner (verified in M0.5, [probes/2026-12-26-m05-steam-ui-capture.md](probes/2026-12-26-m05-steam-ui-capture.md)):** **`XComposite` + `DRI3 v1.2` DMA-BUF** on the `:0` window carrying `STEAM_GAMESCOPE_VROVERLAY_TARGET` matching `valve.steam.gamepadui.main`'s handle (`0x2400005`, UBWC modifier `0x500000000000001`, Turnip `plane_count: 1`, `0.388 ms` avg / `0.296 ms` p95 GPU NV12). *(Note: `IVROverlayView_003::AcquireOverlayView("valve.steam.gamepadui.main")` failed with `VROverlayError_RequestFailed = 23` even while awake.)* **Never** use `XGetImage` / `ffmpeg x11grab` (returns 0% black) and **never** fall back to `/dev/video99` (passthrough privacy hazard).
  - **Encoder controls (verified in Probe 4 + M0.5):** `video_b_frames = 0`, `video_bitrate_mode = 1` (CBR), `sequence_header_mode = 1`, `prepend_sps_and_pps_to_idr = 1`, `h264_profile = Constrained Baseline (1)`, `h264_level = 12 (4.1)`, RTCP PLI/FIR → `force_key_frame`. Both initial and forced IDRs verified containing inline SPS+PPS (`nals=[7, 8, 5]`). NV12 padding: luma height aligned to 32 rows (`1920x1088`, `stride=1920`, `uv_offset=2088960`).
  - **M3 fix verified (2026-12-27):** Fixed M0.5's `f0`/`f1` 64-byte zero dashes caused by Adreno 750 (`dma-coherent=NO`) ↔ `iris` (`dma-coherent=YES`) CPU cache snooping by using `HOST_CACHED` (`memoryTypes[1]`) + `vkInvalidateMappedMemoryRanges` + `DMA_BUF_IOCTL_SYNC` (`START|READ` + `END|READ`) after GPU submit (`0` green zero-NV12 pixels on `f00..f10` & `f30`, `IDR #1 = 8213 B` matching `IDR #31 = 8212 B`). Wired end-to-end via `SteamUiStreamer` (X11 match only — no `OpenVr::connect_background()` inside `vr-lobby-xr`), Unix IPC, `str0m` negotiated H.264 PT selection, RTCP PLI → `force_key_frame`, stop/restart renegotiation, and `--share-steam-ui` / left-Y toggle (`71.6 fps` @ `1728×1728` multiview 4× MSAA, `share_aus=63`).
- **Windows → Steam Frame:**
  - `getDisplayMedia({ video: { displaySurface: 'window', ... }, audio: false })` started on the 2D page pre-VR or via SteamVR Dashboard → Desktop View (`visibilityState === 'visible-blurred'` keeps WebRTC & XRSession alive).
  - Rendered on Windows via **`XRQuadLayer`/`XRCylinderLayer`** underlay + alpha punch-through (with mipmapped/anisotropic eye-buffer fallback) and on Frame via OpenXR **`Quad`/`Cylinder` composition layer** backed by zero-copy `iris` `/dev/video22` DMABUF → Vulkan texture (`VK_EXT_external_memory_dma_buf` + `VK_EXT_image_drm_format_modifier` + `VK_KHR_sampler_ycbcr_conversion`).

### 4.2 Voice Chat & Per-Game Native Voice Handoff
- **Codec:** Software NEON **`libopus`** (`48 kHz` mono, 20 ms frames, `OPUS_APPLICATION_VOIP`, 32–48 kbps, in-band FEC + DTX + PLC; <1–2% of 1 core).
- **Spatialization:** OpenAL Soft (`libopenal.so.1.25.1`, PipeWire + `ALC_SOFT_HRTF`) on Steam Frame; WebAudio `PannerNode` (`panningModel = 'HRTF'`, 48 kHz) on Windows.
- **Double-AEC avoidance (Probe 5):** At startup and after opening our capture stream, read PipeWire `sm-settings` (`steamos.mic-filters`) and `steamos-filters` metadata — **never** rely on idle `filter.smart.disabled` before opening the mic. Only enable in-app AEC when system AEC is explicitly disabled on open speakers. Handle unworn mic auto-mute and PipeWire restarts gracefully.
- **Per-game native voice-chat detection (Probe 7):** Watch PipeWire for `media.class == "Stream/Input/Audio"` with `node.virtual != "true"` (excluding our own PID). Match `application.name`, `application.process.binary`, node `state`, and `/proc/<pid>/environ` (`SteamAppId=`) against a user-editable config (`~/.config/vr-lobby/voice-handoff.toml`):
  - Default rule: **auto-mute/pause lobby mic capture & playback** whenever another game/app holds an active non-virtual mic stream, and automatically resume when it closes (with per-`AppID` override: `always_keep` / `always_disable` / `auto`).

---

## 5. Phased Implementation Milestones

| Milestone | Goal | Key Deliverables |
|---|---|---|
| **M0.5 — Live Frame Capture Check (Done 2026-12-26)** | De-risk Steam UI capture while compositor is awake | **PASS (`DRI3` UBWC):** `AcquireOverlayView` returned error `23`; `XComposite` + `DRI3 v1.2` UBWC → Vulkan NV12 → `iris` H.264 passed (`60/60` @ `30.51 fps`, `0.296 ms` p95 GPU). See [probes/2026-12-26-m05-steam-ui-capture.md](probes/2026-12-26-m05-steam-ui-capture.md). |
| **M1 — Shared Protocol + Static Web Client (Done 2026-12-26; stabilized)** | Prove 2-peer P2P, voice, video & avatar abstraction fast | **DONE:** `protocol/` (`README.md`, `schema.json`, `test-vectors.json` including `has_hands` & `rtc_signal`), `scripts/build-tailcat-wasm.sh` (pinned `tailcat-rs` `4a443675`, `main.wasm.gz` `245 KB`), and static `web/` app (TypeScript + Vite + Three.js + Vitest, `@met4citizen/headaudio`, `MinimalVoxelBustRenderer` with hands, `XRQuadLayer`/fallback, permanent `tailcat` link + backoff, locomotion + `~0.5 s` hold recalibration, opt-in live updates). Post-`8e27342` changes await real headset re-verification. |
| **M2 — Native Steam Frame Core (Done 2026-12-27; smoke-verified)** | Ship native ARM64 VR hangout + Windows screen viewing at web parity | **DONE:** `frame/` 7-crate workspace (`proto`, `avatar`, `net`, `voice`, `capture`, `daemon`, `xr-app`) built via `scripts/build-frame.sh` (`glibc 2.39`), `25/25` tests, `clippy -D warnings` clean. Verified on live Steam Frame: `iris_decode_smoke` `60/60` (`1.26 ms/frame`), daemon key persistence + OpenAL Soft HRTF + PipeWire `steamos.mic-filters` + no false handoff, `vr-lobby-xr` `1728×1728` multiview 4× MSAA @ `71.8–74.7 fps` (`void` & baked `nebula`). Human-worn 2-peer Frame↔Windows session + live incoming Quad video pending. |
| **M3 — Native Steam Frame Steam UI Sharing (Done 2026-12-27; smoke-verified)** | Complete bidirectional Steam window sharing | **DONE:** Fixed M0.5 `f0`/`f1` cache-coherency bug (`HOST_CACHED` + `vkInvalidateMappedMemoryRanges` + `DMA_BUF_IOCTL_SYNC` read-invalidate; `0` green zero-NV12 pixels on `f00..f10` & `f30`); added `Encoder::set_bitrate`, `SteamUiStreamer` (X11-only window match, dynamic scaling matching `shareQuality.ts`), IPC video variants, negotiated H.264 PT selection, PLI→`force_key_frame`, stop/restart renegotiation, daemon auto-stop on disconnect, and `--share-steam-ui` / left-Y toggle (`28/28` tests, `clippy -D warnings` clean, live `71.6 fps` w/ `share_aus=63`). Lit dashboard & live 2-peer Frame↔Windows Chrome visual check pending. |
| **M4 — Polish & Taste Iteration** | Dial in ergonomics, avatars & NAT resilience | Host-minted ephemeral Cloudflare Realtime TURN credentials, tune avatar look/feel via `AvatarRenderer` & `FaceDriver`, refine `voice-handoff.toml` rules, optional AV1/HEVC Windows→Frame upgrade. |

The **agent world** is not part of these milestones and has phases of its own: [AGENT-WORLD.md](AGENT-WORLD.md#13-phases). The native Frame client now speaks the Agent World v1 wire protocol (`world`, `world-state`, `world-assets`) with engine `"none"` and displays a VR Fallback Notice Board + placeholder signs/geometry for unimplemented features (Game Table, `.glb` models, image textures, spatial sounds, grab/throw, unknown backdrops, and unknown protocol extensions).

---

## 6. Pre-Code Choices (Confirmed 2026-12-26)

1. **Daemon split on Steam Frame — Confirmed:** Split `vr-lobby-daemon` (background `net` + `voice` + PipeWire mic watcher) from `vr-lobby-xr` (3D lobby + Steam UI capture) so voice stays alive across games *without* native voice chat and auto-disables when a game opens the mic.
2. **Steam UI browsing UX on Frame — Confirmed:** Mirror the active `valve.steam.gamepadui.main` overlay into the shared lobby screen as-is while browsing with Steam's normal dashboard laser (no custom Steam UI replacement in v1).
3. **Signaling & build toolchain — Confirmed:** Pure-Rust **`tailcat-rs`** (verified building cleanly to `676 KB` / `245 KB` gzipped WASM via `scripts/build-tailcat-wasm.sh`) + **OrbStack `ubuntu:24.04` ARM64** container for `glibc 2.39` builds.
4. **Starting order — Confirmed:** **M0.5** already passed; **M1** completed 2026-12-26.
