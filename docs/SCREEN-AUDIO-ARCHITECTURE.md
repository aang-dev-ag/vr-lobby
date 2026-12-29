# Shared Screen Spatial Audio — Architecture & Implementation Plan

*Status: **partly built (2026-12-29)**, see the table below. The rest of this document is the design as proposed, grounded in the repository as it was before (`web/`, `frame/`, `protocol/`); §0 describes that earlier state.*

## Status (2026-12-29)

Checked with unit tests and in headless Chromium against a stand-in sidecar. **Not yet tried with a real Sunshine or Apollo host, on Windows, or in a headset.**

| Part | State |
|---|---|
| Moonlight path (§3.2): sidecar forwards the host's Opus, bridge sends it to the page over WebRTC without transcoding | Built: `sidecars/moonlight/src/{audio,ipc,main}.rs` (`AudioPacket`, tag `0x04`), `bridge/…/video/{mod,peer,sidecar}.rs`, `web/src/world/bridgeVideo.ts` |
| Two virtual speakers per screen (§1), HRTF, in the voice engine's context | Built for `web/`: `web/src/audio/screenAudio.ts` |
| Second audio track between players, stereo, version 1 friends unaffected (§4) | Built for `web/`: `WebRTCPeer.setScreenAudioTrack`, protocol version 2 ([protocol/README.md §2a](../protocol/README.md)). The track is told from the voice by its section, not by `screen_state` fields |
| Levels (§2) | Friend's screen and own screen only: a **Sound** drawer in the page, stored under `vr-lobby.audio` (`web/src/audio/audioMix.ts`). No voice or world channel, no ducking, no limiter, no wrist-menu page |
| Sound of a window shared with `getDisplayMedia` (§3.1) | Not built: a shared window is still silent. Only a screen forwarded by the bridge has sound |
| `frame/` (playing, sending) | Not built. The daemon ignores `AudioPacket`; the Frame client speaks version 1 and gets no screen sound |
| Echo guard (§3.3) | Only this: one's own forwarded screen is silent in the room unless turned on, and `mute_host` silences the host. A friend's microphone that picks up their speakers is not handled |
| Picture and sound in sync | Not enforced: each plays as it arrives |

This document specifies how to add **spatialized stereo shared-screen audio** to `vr-lobby` across Windows/Chrome (`web/`) and Valve Steam Frame (`frame/`), including per-source mixing and ducking, WebRTC transport and v1 backwards compatibility, capture and echo/loopback guardrails (including a Moonlight/Sunshine/Apollo zero-transcode sidecar path), and per-game voice-handoff interaction.

---

## 0. Current Baseline (Verified Code Anchor Points)

| Subsystem | Existing File / Symbol | Current Behavior |
|---|---|---|
| Spatial layout (Frame) | `frame/crates/avatar/src/spatial.rs` (`ScreenTransform`, `get_seat_screen_transform()`, `SCREEN_WIDTH_M = 1.92`, `SCREEN_HEIGHT_M = 1.08`) | Fixed per-seat screens: host (seat 0) left, guest (seat 1) right. `Co-Watch`: `[±1.05, 1.5, -0.35]`, `yaw_rad = ∓0.14`; `Conversational`: `[±1.25, 1.54, -0.55]`, `yaw_rad = ∓0.36`. Seats at `[±0.62, 1.5, 1.95]` / `[±0.78, 1.5, 1.72]`. |
| Spatial layout (Web) | `web/src/scene/lobbyScene.ts` (`localScreen`, `remoteScreen`, `applyLayout()`) & `web/src/screen/virtualScreen.ts` (`VirtualScreen.group`, `widthM`, `heightM`) | Matches Frame screen coordinates and orientations verbatim. |
| Screen capture (Web) | `web/src/screen/screenCapture.ts` (`startSteamWindowCapture()`) | Video-only (`audio: false`). Uses `CaptureController.setFocusBehavior('no-focus-change')` where supported. |
| Voice playback (Web) | `web/src/audio/spatialVoice.ts` (`SpatialVoiceEngine`) | Single `AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })`, mono-anchored HRTF `PannerNode` (`inverse`, `refDistance=1.0`, `maxDistance=20.0`, `rolloffFactor=1.0`), `AnalyserNode` (`fftSize=256`), hidden muted `<audio autoplay>` sink (`crbug/933677`), single `silenced` bool. |
| World SFX & earcon (Web) | `web/src/world/assets/worldSounds.ts` (`WorldSounds`), `web/src/audio/earcon.ts` (`playEarcon()`) | `WorldSounds` shares `voiceEngine.audioContext` through a `DynamicsCompressorNode` (`MAX_PLAYING = 16`, `HRTF` or `equalpower`). `playEarcon()` connects directly to `ctx.destination` at gain `0.05`. |
| Voice playback (Frame) | `frame/crates/voice/src/spatial.rs` (`SpatialPlayback`) | OpenAL Soft (`ALC_HRTF_SOFT = ALC_TRUE`), single mono source (`AL_FORMAT_MONO16`), 6-buffer queue, `AL_INVERSE_DISTANCE_CLAMPED`, `ref=1.0`, `max=20.0`, `rolloff=1.0`, binary `set_silenced(bool)`. |
| Opus codec (Frame) | `frame/crates/voice/src/opus.rs` (`OpusEncoder`, `OpusDecoder`) | FFI to `libopus.so.0`, hardcoded `OPUS_CHANNELS = 1`, `OPUS_FRAME_SAMPLES = 960` (20 ms @ 48 kHz), `OPUS_APPLICATION_VOIP` (`2048`), VBR=1, complexity=5, in-band FEC=1, packet loss 10%, DTX=1. |
| PipeWire & AEC (Frame) | `frame/crates/voice/src/pw.rs` (`start_pipewire_worker()`, `is_internal_filter_node()`), `aec.rs` (`parse_steamos_mic_filters()`) | Monitors `sm-settings` `steamos.mic-filters` & `echo_cancel_*` nodes; watches external non-virtual `Stream/Input/Audio` excluding `our_pid`, `vr-lobby`, and internal filter nodes. |
| Game voice handoff | `frame/crates/voice/src/handoff.rs` (`HandoffConfig`, `HandoffPolicy`, `HandoffTracker`), `web/src/audio/gameVoice.ts` (`GameVoice`) | Single policy pauses **both** mic capture and `SpatialPlayback` / `SpatialVoiceEngine` (`setSilenced(true)`) whenever an external game claims the mic. |
| WebRTC (Web) | `web/src/net/webrtcPeer.ts` (`WebRTCPeer`, `PeerHandoff`) | Host opens one audio transceiver (`sendrecv`/`recvonly`) + 5 DataChannels (`avatar`, `control`, `world`, `world-state`, `world-assets`) + dynamic `sendonly` video transceiver. **Assumes only one audio track** in `attachLocalVoiceTrack()`, `handleSignalingMessage()`, `deliverRemoteTrack()`, and `getTelemetry()`. |
| WebRTC (Frame) | `frame/crates/net/src/webrtc.rs` (`WebRtcTask`) | `str0m 0.26` (`rust-crypto`). Calls `codecs.enable_opus(true, false)` and tracks a single `audio_mid`. **Routes every audio `MediaData` packet to `WebRtcEvent::RemoteOpus`.** |
| Protocol & IPC | `protocol/README.md`, `protocol/schema.json`, `web/src/protocol/packets.ts`, `frame/crates/proto/src/{packets,ipc}.rs` | Frozen v1 `ControlMessage` (12 types); forward-compatible `parse_control_message()` on Frame. IPC tags `0x01..0x08` (`XrToDaemon`) and `0x81..0x8B` (`DaemonToXr`). |
| Controls & Persistence | `web/index.html` (`#control-dock`), `web/src/xr/wristMenu.ts` (`WristMenu`, a `960×672` menu with drawers on its right), `web/src/main.ts` (`vr-lobby.*` `localStorage`), `frame/crates/net/src/store.rs` (`~/.config/vr-lobby/lobby.json`), `frame/crates/xr-app/src/xr.rs` (`XrContext`) | No volume mixer or screen-audio controls exist yet. Wrist menu exposes `game_table`, `load_games`, `update_helper`, `talk_to_agent`, and 8 backdrop tiles. |

---

## 1. Spatial Audio Model for Shared Screens

### 1.1 Anchoring Audio to `local_screen` and `remote_screen`

Both clients share identical right-handed world coordinates (`+Y` up, `-Z` forward toward the screens) and identical screen transforms:

- **Frame:** `ScreenTransform { position: [f32; 3], yaw_rad: f32, width_m: f32, height_m: f32 }` from `get_seat_screen_transform(layout, seat_index)` in `frame/crates/avatar/src/spatial.rs` (`seat 0` = host left, `seat 1` = guest right).
- **Web:** `lobbyScene.localScreen` and `lobbyScene.remoteScreen` (`VirtualScreen` in `web/src/screen/virtualScreen.ts`), positioned by `lobbyScene.applyLayout(layout)` (`web/src/scene/lobbyScene.ts`).

To anchor stereo audio directly to the screen bezel so panning matches what the viewer sees:

```text
Screen-local space (matches VirtualScreen.intersectRay & screen_model_matrix):
  center = (0, 0, 0), front normal = +Z, screen plane spans X ∈ [-width/2, +width/2]

  left_local  = (-0.5 * width_m * spread, y_offset_m, +0.02)
  right_local = (+0.5 * width_m * spread, y_offset_m, +0.02)

World space:
  R = rotateY(yaw_rad)
  left_world  = screen.position + R * left_local
  right_world = screen.position + R * right_local
  fwd_world   = R * (0, 0, +1)    // facing the viewers
```

**Recommended defaults:**
- `spread = 0.80` (`±0.768 m` on a `1.92 m` screen) — places virtual tweeters slightly inside the outer bezel corners, matching physical studio-monitor / soundbar placement on a large display rather than detaching audio into the empty void beside the panel.
- `y_offset_m = -0.05` — slightly below geometric screen center so dialogue feels grounded to the lower half of the display while peer head/mouth (`y ≈ 1.5 m`) remains perceptually crisp and slightly elevated above it (for seated users with minor height variance).
- **Update cadence:** Recompute screen speaker transforms only when `layout`, `local_peer_id`, or `screen.width_m` changes (unlike peer mouth poses, screens are static per layout). Listener pose (`listener_pos`, `listener_fwd`, `listener_up`) is already pushed every frame on web (`lobbyScene.getListenerPose()`) and at 30 Hz via `XrToDaemon::HrtfPose` on Frame (`frame/crates/xr-app/src/main.rs`).

> **Frame IPC note:** Right now `vr-lobby-daemon` does **not** track `layout` defaults accurately before the first `LayoutChange` control message (`latest_layout: Option<LobbyLayout>`, while `vr-lobby-xr` accepts `--layout`). Extend `XrToDaemon::HrtfPose` (or add a small `XrToDaemon::ScreenAudioPose` sent only on change) so `vr-lobby-daemon` always receives exact world-space `local_screen` and `remote_screen` poses from `vr-lobby-xr`.

### 1.2 Stereo Spatialization Strategy Comparison

| Approach | Headphone Stereo Image | Comb Filtering / Phase Risk | Localization Realism | CPU Cost (SD 8 Gen 3 & Chromium) | API / Implementation Complexity |
|---|---|---|---|---|---|
| **A. Dual L/R virtual speaker sources** (WebAudio `ChannelSplitterNode` + 2× `PannerNode(HRTF)`; OpenAL Soft 2× `AL_FORMAT_MONO16` sources at screen edges) | **Preserved** — true L/R program separation, games/trailers sound wide and anchored to the screen. | **Moderate-low if synced**, manageable: dual HRTF creates subtle ITD/ILD between L and R like real stereo speakers in a room; keep inter-channel buffer/clock skew strictly `0` samples (de-interleave inside the same pull/push step). Small `spread` (`0.75–0.85`) limits extreme lateral ILD on narrow mixes. | **Best** — turning your head smoothly rotates the stereo soundstage across the physical screen plane; walking closer widens the image naturally. | **2× mono HRTF per active screen** (~2–4% of 1 SD 8 Gen 3 core total in OpenAL Soft; ~1–2% audio-thread CPU per screen on desktop Chrome). Only instantiate/run when stream is active. | **Low-moderate** — pure standard WebAudio & core OpenAL 1.1 (`AL_FORMAT_MONO16`), zero extension dependency. |
| **B. Mono downmix HRTF** (single `PannerNode(HRTF)` / `AL_FORMAT_MONO16` at screen center) | **Lost** — stereo game SFX and music collapse to mono. | **None** — single point source. | Good for direction, flat/pinpoint ("talking megaphone") for games & trailers. | **1× mono HRTF** per active screen (lowest spatialized cost). | Lowest. |
| **C. OpenAL Soft `AL_SOFT_source_spatialize` (`0x1214`) + `AL_EXT_SOURCE_RADIUS` (`0x1031`)** on `AL_FORMAT_STEREO16` | **Partially lost / smeared** — `AL_SOURCE_SPATIALIZE_SOFT = AL_TRUE` collapses/downmixes multi-channel buffers into the 3D positional pipeline rather than placing discrete L/R speakers at physical bezel corners; `AL_SOURCE_RADIUS` widens isotropically instead of strictly horizontally. | **Low** — internal OpenAL Soft handling. | Better than pinpoint mono at close range (avoids harsh head-locked snap when walking through the screen), worse L/R imaging than dual speakers. | **~1×–1.5× HRTF** inside OpenAL Soft mixer. | Low, **with runtime guard**: `AL_EXT_SOURCE_RADIUS` (`0x1031`) conflicts with legacy `AL_SOFT_buffer_sub_data` (`AL_BYTE_RW_OFFSETS_SOFT`), so always check `alIsExtensionPresent("AL_SOFT_source_spatialize")` and `alIsExtensionPresent("AL_EXT_SOURCE_RADIUS")` before calling `alSourcei`/`alSourcef`. |
| **D. Non-spatial stereo bypass** (`AL_SOURCE_SPATIALIZE_SOFT = AL_FALSE` / direct `GainNode` to destination) | Perfect studio stereo. | None. | **Poor for VR** — sound sticks inside head when turning, breaks co-presence with peer voice. | Minimal. | Trivial. |

**Recommendation:**
1. **Primary (both platforms): Dual L/R virtual speaker sources (Option A)** placed at `±0.5 * width_m * 0.80` along the screen's local X axis.
   - **Web (`ScreenAudioEngine`):** `MediaStreamAudioSourceNode` → `ChannelSplitterNode(2)` → `[leftPanner(HRTF), rightPanner(HRTF)]` → `[leftGain, rightGain]` (each `0.707`, `-3 dB`, constant-power sum compensation so centered dialogue doesn't clip +6 dB!) → `screenBusGain` → optional `duckGain` → `ctx.destination` (optionally via a light peak limiter / `DynamicsCompressorNode` shared with or parallel to `WorldSounds`).
   - **Frame (`SpatialPlayback`):** Decode incoming stereo Opus into interleaved `i16` (`[L0, R0, L1, R1, ...]`), split into two contiguous mono `i16` scratch buffers `pcm_l` and `pcm_r` of identical length, queue **paired** buffers onto `left_src` and `right_src` in the same call under the same OpenAL context, and **start both sources together with `alSourcePlayv(2, &[left_src, right_src])`** so L and R remain sample-locked (zero inter-channel drift or comb filtering from staggered start!).
   - **Gain compensation:** Apply `0.707` (`1/√2`) per channel (`AL_GAIN` / `GainNode`) relative to the user's slider value so correlated mono-centered signals play at perceptual unity compared to a single mono source.
2. **Low-power / fallback option (Frame & mobile browser):** Offer a config/toggle (`spatial_mode = "dual_speaker" | "stereo_radius" | "mono_hrtf" | "flat"`). If `dual_speaker` exceeds budget on low-end GPUs/CPUs, OpenAL Soft can fall back cleanly to `AL_FORMAT_STEREO16` + `AL_SOURCE_SPATIALIZE_SOFT = AL_TRUE` + `AL_SOURCE_RADIUS = width_m * 0.45` (when both extensions are present) or single-source `mono_hrtf`. On **local** screen preview (`local_screen`), keep playback muted by default (user already hears the source directly from their own OS/speakers!).
3. **Comb-filtering check for mono-in-stereo content:** Game/UI dialogue panned dead center arrives identically at both virtual speakers. At `Co-Watch` seat 0 (`[-0.62, 1.5, 1.95]`) looking at screen 0 (`[-1.05, 1.5, -0.35]`), path-length difference `|d_L - d_R| ≈ 0.27 m` (~`0.79 ms` ITD), which produces natural externalized room-speaker timbre rather than robotic flanging — **as long as** L and R buffers are sample-locked (`alSourcePlayv` / single `ChannelSplitterNode`). Never run independent jitter buffers or independent Opus decoders for L and R.

### 1.3 Distance Attenuation & Perceptual Separation From Peer Voice

Geometry in `Co-Watch` (host seat 0 at `[-0.62, 1.5, 1.95]`, guest seat 1 at `[+0.62, 1.5, 1.95]`):
- **Listener → peer mouth:** `~1.24 m` (`Co-Watch`) / `~1.56 m` (`Conversational`).
- **Listener → own screen center:** `~2.34 m` (`Co-Watch`) / `~2.32 m` (`Conversational`).
- **Listener → friend's screen center:** `~2.85 m` (`Co-Watch`) / `~3.05 m` (`Conversational`).

With the existing voice attenuation (`inverse`, `refDistance = 1.0`, `rolloffFactor = 1.0`, `maxDistance = 20.0`), the raw inverse-distance curve is `ref / (ref + rolloff * (d - ref))`:
- Peer voice at `1.24 m`: `1.0 / 1.24 = 0.806` (`-1.9 dB`).
- Screen at `2.34 m` with the same `ref=1.0, rolloff=1.0`: `1.0 / 2.34 = 0.427` (`-7.4 dB`) — a natural `-5.5 dB` dip behind the peer, **good** for voice clarity, *maybe too quiet* when watching a trailer at `2.85 m` (`-9.1 dB`).

Recommended distinct curves:

| Source | Model | `refDistance` | `rolloffFactor` | `maxDistance` | Cone (`inner / outer / outerGain`) | Gain at Seated Distance |
|---|---|---|---|---|---|---|
| **`peer_voice`** | `inverse` / `AL_INVERSE_DISTANCE_CLAMPED` | `1.0 m` | `1.0` | `20.0 m` | `360° / 360° / 1.0` (omnidirectional) | `-1.9 dB` (`Co-Watch`), `-3.9 dB` (`Conv`) |
| **`remote_screen` / `local_screen`** (each L/R speaker) | `inverse` / `AL_INVERSE_DISTANCE_CLAMPED` | `2.2 m` | `0.8` | `25.0 m` | `110° / 180° / 0.55` (front-biased) | `~0 dB` at own seat, `~-1.8 dB` at friend's seat (including `-3 dB` dual-speaker sum → balanced near `-3 dB` relative to voice) |
| **`world_sfx`** (unchanged) | `inverse` | `sound.ref_distance ?? 1.0` | `1.0` | default | `360° / 360° / 1.0` | Entity-dependent |

**Perceptual separation toolkit (keeping `peer_voice` unmistakably distinct from screen audio):**
1. **Spatial separation:** Peer mouth stays near-field and lateral (`~1.24 m`, `±90°` in `Co-Watch`); screens sit farther forward (`~2.3–2.9 m`, front arc). In `Conversational`, peer is angled toward you while screens sit wider on the flanks.
2. **Directional screen cones:** Pointing each virtual speaker along the screen normal (`+Z` rotated by `yaw_rad`) softly attenuates screen audio by `~-5 dB` if you walk behind the display, while keeping voices omnidirectional.
3. **Optional gentle speech-clarity EQ on screen audio (off or subtle by default, toggleable):** A mild `BiquadFilterNode` peaking dip (`-2.5 dB`, `2.2 kHz`, `Q = 1.0`) or gentle duck-coupled dynamic dip during active speech carves out the consonant intelligibility band without dulling music when nobody is speaking. Do **not** permanently apply heavy EQ when `peer_voice` is silent. (On OpenAL Soft, skip custom DSP initially or use `ALC_EXT_EFX` low-shelf/band-cut later only if needed; ducking provides 90% of the benefit at ~0% CPU.)
4. **Auto-ducking when the peer speaks** (detailed in §2.2).
5. **Stereo width vs pinpoint voice:** Dual-speaker screen audio feels wide and ambient; `peer_voice` remains a tight mono HRTF point source anchored to the avatar's moving mouth/jaw (`remoteAvatar.getMouthWorldPosition()` / `mouth_world_position()`).

---

## 2. Per-Source Volume Controls, Mixing & UX

### 2.1 Bus Topology & Gain/Mute Matrix

```text
                       ┌─────────────────────────┐
remote voice (mono) ──►│ Analyser/RMS ──► Duck   │
                       │ (triggers duck)  Ctrl   │
                       └───────┬─────────────────┘
                               ▼
                         [Panner HRTF] ─► [peer_voice Gain/Mute] ────────────────────────┐
                                                                                         │
remote screen (L/R) ──► [Split L/R] ─► [2× Panner HRTF] ─► [0.707] ─► [remote_screen] ─┐ │
                                                                                       ├─┼─► [duckGain] ─┐
local screen  (L/R) ──► [Split L/R] ─► [2× Panner HRTF] ─► [0.707] ─► [local_screen]  ─┘ │               ▼
                        (default MUTED on web & Frame!)                                  │            [master] ─► Out
                                                                                         │               ▲
world SFX (mono/st) ──► [WorldSounds Compressor] ────────────────► [world_sfx Gain/Mute] ┘               │
                                                                                                         │
earcon (local blip) ──► (gain 0.05, bypasses duck & mute so talk cues remain audible) ───────────────────┘
```

| Channel Key | Default Gain | Default Muted | Notes |
|---|---|---|---|
| `master` | `1.00` (0 dB) | `false` | Scales `peer_voice`, `local_screen`, `remote_screen`, `world_sfx`. Range `0.0..1.5` (up to `+3.5 dB` boost with soft limiter on web). |
| `peer_voice` | `1.00` (0 dB) | `false` | Independent of outgoing mic mute (`micMuted`). Range `0.0..2.0` (`+6 dB` boost for quiet friends). |
| `remote_screen` | `0.80` (-1.9 dB) | `false` | Starts slightly under `peer_voice` so first-time co-watch never drowns conversation. Range `0.0..1.5`. |
| `local_screen` | `0.50` (-6.0 dB) | **`true`** | **Muted by default** because the sharer already hears their own PC/Steam/Moonlight output locally! Turning it on is useful mainly for testing spatialization or when local app audio is redirected into a silent virtual sink. |
| `world_sfx` | `0.80` (-1.9 dB) | `false` | Scales `WorldSounds`'s `DynamicsCompressorNode` output on web; no-op placeholder on Frame until Frame plays world sounds. |

*(Outgoing mic capture gain/mute remains separate: `btn-mute` / `SetUserMute` controls mic transmission, not `peer_voice` listening volume.)*

### 2.2 Auto-Ducking When Peer Speaks

Drive ducking strictly from **received, audible `peer_voice`** (never duck when the peer is muted, `peer_voice` is muted by the listener, or voice is paused by `voice-handoff.toml`):

| Parameter | Default | Range | Rationale |
|---|---|---|---|
| `ducking.enabled` | `true` | `bool` | User opt-out toggle. |
| `ducking.depth_db` | `-9.0` (`×0.355`) | `0.0 .. -18.0 dB` (`0.0` = no ducking) | Enough to make speech jump forward without pumping silence during casual banter. |
| `ducking.threshold_dbfs` | `-32.0` (`~0.025` linear RMS) | `-50 .. -15 dBFS` | Close to normal conversational voice floor; rejects light breathing/background hum. Hysteresis release at `threshold - 4 dB`. |
| `ducking.attack_ms` | `35` | `10 .. 150 ms` | Fast enough to catch initial consonants without clicking. |
| `ducking.hold_ms` | `250` | `50 .. 800 ms` | Bridges inter-syllable gaps so screen audio does not pump between words. |
| `ducking.release_ms` | `450` | `150 .. 1500 ms` | Smooth return after the peer stops speaking. |

**Detector implementation:**
- **Web:** Compute RMS (not only peak!) over `SpatialVoiceEngine`'s existing `AnalyserNode` (`meterBuf`) once per animation frame (`update()`), gated by `!silenced && !peerVoiceMuted && peerVoiceGain > 0`. Apply `duckGain.gain.setTargetAtTime(target, ctx.currentTime, tau)` (`tau = attack_s / 3` or `release_s / 3`).
- **Frame (`vr-lobby-daemon`):** Compute RMS directly on each decoded `pcm_dec` mono voice frame (48 kHz, 960 samples) inside the `WebRtcEvent::RemoteOpus` handler, gated by `!voice_handoff_paused && !audio_mix.peer_voice_muted && audio_mix.peer_voice_gain > 0`. Also optionally OR with incoming `AVATAR_FLAG_SPEAKING`? Better to trust local decoded PCM RMS so ducking responds identically even when a peer sends no avatar speaking bit or has slight avatar-DC lag; fall back to `0` (no duck) after `150 ms` of no incoming Opus packets (DTX silence). Apply smoothed per-buffer `AL_GAIN` ramps on the screen OpenAL sources (20 ms step or sub-block ramp in software to avoid zipper noise).

### 2.3 Persistence

- **Web (`localStorage`):** Follow the existing `vr-lobby.*` prefix in `web/src/main.ts` (`vr-lobby.displayName`, `vr-lobby.backdrop`, `vr-lobby.tool.gameTable`). Key: **`vr-lobby.audio`**.
  ```json
  {
    "v": 1,
    "master": { "gain": 1.0, "muted": false },
    "peerVoice": { "gain": 1.0, "muted": false },
    "remoteScreen": { "gain": 0.8, "muted": false },
    "localScreen": { "gain": 0.5, "muted": true },
    "worldSfx": { "gain": 0.8, "muted": false },
    "ducking": { "enabled": true, "depthDb": -9 },
    "shareAudio": true
  }
  ```
  Validate and clamp every field on load (`0..2` for `peerVoice`, `0..1.5` others, `-18..0` for `depthDb`); ignore malformed JSON and fall back cleanly to defaults. Wrap `localStorage` access in `try/catch` (matching private-mode handling in `web/src/main.ts`).

- **Steam Frame (`~/.config/vr-lobby/audio.toml`):** Follow `default_handoff_config_path()` (`frame/crates/voice/src/handoff.rs`) and `default_lobby_store_path()` (`frame/crates/net/src/store.rs`), honoring `XDG_CONFIG_HOME`:
  ```toml
  # Persistent audio mixer & spatialization settings for vr-lobby on Steam Frame.
  spatial_mode = "dual_speaker" # "dual_speaker" | "stereo_radius" | "mono_hrtf" | "flat"
  share_screen_audio = true

  [master]
  gain = 1.0
  muted = false

  [peer_voice]
  gain = 1.0
  muted = false

  [remote_screen]
  gain = 0.8
  muted = false

  [local_screen]
  gain = 0.5
  muted = true

  [world_sfx]
  gain = 0.8
  muted = false

  [ducking]
  enabled = true
  depth_db = -9.0
  threshold_dbfs = -32.0
  attack_ms = 35
  hold_ms = 250
  release_ms = 450
  ```
  Write atomically (temp file + rename) whenever `vr-lobby-daemon` updates mix settings via IPC (debounced ~300 ms while dragging sliders).

### 2.4 UI & IPC Surfaces

- **Web 2D HUD (`web/index.html`):**
  - Add a **Audio** button in the second `.dock-row` next to **TURN Config** / **Desktop Control** toggling a collapsible `#audio-drawer` (`.turn-drawer` styling).
  - Contents: sliders + mute toggle buttons for **Master**, **Friend Voice**, **Friend Screen**, **My Screen** (labeled *"local preview — usually muted"*), **World SFX**; checkbox + depth slider for **Auto-duck screen when friend speaks**; checkbox **Include audio when sharing** (default on, read when clicking **Share Steam Window**); and quick **Mute Screen** indicator badge in the top telemetry strip when remote screen audio is active.
- **Web VR Wrist Menu (`web/src/xr/wristMenu.ts`):**
  - Since 2026-12-27 a `960×672` menu with `game_table`, `load_games`, `update_helper`, `talk_to_agent`, `agent_target`, `agent_chat` and two buttons, `drawer:games` and `drawer:backgrounds`, each sliding a `720` px drawer out of its right edge (`MenuDrawer`; `wristMenu.test.ts` asserts every target fits). An audio mixer fits this as a third drawer.
  - **Recommended approach:** Add a compact tab bar at the top (e.g., `Room` | `Audio` pages) or a single row `Audio Mixer` button that flips `WristMenu` into an `audio` page with big VR-pointer-friendly `-` / `+` steppers (10% steps) + drag bar + Mute toggles for `Friend Voice`, `Friend Screen`, `My Screen`, `World SFX`, `Ducking` toggle, and `Back`. Preserves all existing backdrop tiles and button sizes without shrinking touch targets.
- **Steam Frame `vr-lobby-xr` + `vr-lobby-daemon` IPC (`frame/crates/proto/src/ipc.rs`):**
  - Extend `XrToDaemon` (next free tags after `TAG_XR_LOCAL_VIDEO_AU = 0x08`):
    - `0x09` `TAG_XR_SCREEN_AUDIO_POSE`: JSON `ScreenAudioPosePayload { local_left, local_right, local_fwd, remote_left, remote_right, remote_fwd }` (sent whenever layout/seat/screen dimensions change).
    - `0x0A` `TAG_XR_SET_AUDIO_MIX`: JSON `AudioMixConfig` (sent by `vr-lobby-xr` when the user adjusts volume/mute/ducking in VR).
    - `0x0B` `TAG_XR_SET_SCREEN_AUDIO_SHARE`: JSON `ScreenAudioSharePayload { sharing: bool, channels: u8, sample_rate: u32, source: String }` (sent when local capture or Moonlight sidecar audio starts/stops).
    - `0x0C` `TAG_XR_LOCAL_SCREEN_AUDIO_OPUS`: binary `[pts_us: u64 LE][frame_samples: u16 LE][opus_bytes...]` (used by Moonlight sidecar or local capture process forwarding Opus packets into daemon).
  - Extend `DaemonToXr` (next free tags after `TAG_DAEMON_PROTOCOL_NOTICE = 0x8B`):
    - `0x8C` `TAG_DAEMON_AUDIO_MIX`: JSON `AudioMixConfig` (pushed on IPC connect and after updates).
    - `0x8D` `TAG_DAEMON_SCREEN_AUDIO_STATUS`: JSON `{ remote_sharing: bool, remote_muted: bool, remote_peak: f32, local_sharing: bool, local_source: Option<String>, ducking_active: bool, screen_audio_handoff: String }`.
  - Keep `HrtfPosePayload` unchanged for compatibility (or add optional screen pose separately via `0x09` so `vr-lobby-xr` doesn't waste JSON bytes every 33 ms sending static screen coordinates).
  - In `vr-lobby-xr`, render a minimal floating **Audio Mixer** card using the existing `SignAtlas` / `SignQuad` system (`ui_text.rs`), toggled by a long-press or menu action without colliding with existing `A/B` (layout/backdrop) and `X/Y` (mute/share) bindings in `xr.rs`.

---

## 3. Wire Protocol & WebRTC Transport

### 3.1 Dedicated Second Audio Transceiver

Carry screen audio on a **separate RTP audio transceiver** alongside the existing mono VOIP voice transceiver — do **not** mix screen audio into the mic track (which would break HRTF anchoring, lip-sync `FaceDriver`, DTX, echo cancellation, and per-source mute/ducking).

| Property | Voice Transceiver (existing) | Screen Audio Transceiver (new) |
|---|---|---|
| Direction | `sendrecv` (host offers initially) | `sendonly` when sharing (dynamically added or renegotiated), or `recvonly`/`inactive` when stopped |
| Opus Application | `OPUS_APPLICATION_VOIP` (`2048`) | `OPUS_APPLICATION_AUDIO` (`2049`, music/fullband) |
| Sample Rate / Channels | `48 kHz`, mono (`1 ch`) | `48 kHz`, stereo (`2 ch`) |
| Bitrate | `32–48 kbps` (Frame: `40 kbps`) | **`96–128 kbps`** (default `128 kbps` on LAN/good RTT; tunable to `96 kbps` via `screen_audio_limits`) |
| SDP `fmtp` target | `minptime=10;useinbandfec=1` | `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000;maxplaybackrate=48000;usedtx=0;cbr=0` |
| Frame Duration | `20 ms` (`960` samples) | `20 ms` (`960` samples) standard; zero-transcode pass-through accepts `5`/`10`/`20`/`40`/`60 ms` valid Opus packets |
| DTX | On (`1`) | **Off (`0`)** — avoids audible noise-floor pumping in quiet game ambiences/music tails |
| FEC | On (`1`) | On (`1`) |

**Web encoder settings:**
- Set `track.contentHint = 'music'` on the captured screen audio track (tells Chromium's libwebrtc to prefer `OPUS_APPLICATION_AUDIO`/music-oriented processing and fullband).
- Disable voice DSP on the screen capture track: `echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`.
- Configure sender parameters via `sender.setParameters()` (`maxBitrate: 128_000`) and munge the **screen-audio m-line only** in the SDP offer/answer (`a=fmtp:<pt> ... stereo=1;sprop-stereo=1;maxaveragebitrate=128000;usedtx=0;useinbandfec=1`) because Chromium defaults to mono Opus (`stereo=0`) unless `stereo=1` is present in the remote SDP's `fmtp`! Keep the voice m-line's `fmtp` strictly mono so voice bandwidth and AEC remain unaffected.

**Frame `str0m` note (`frame/crates/net/src/webrtc.rs`):**
- Currently line 330 calls `codecs.enable_opus(true, false)` (enabling Opus without RED). Verify during Phase 0 whether `str0m 0.26`'s `CodecConfig` / `FormatParams` supports distinct stereo `fmtp` parameters (`stereo=1`, `sprop-stereo=1`) per payload type or requires configuring a second Opus codec entry / patching SDP `a=fmtp` lines cleanly on outgoing offer/answer for the screen-audio `mid`.
- **Do not** hardcode `960` samples per packet for `screen_audio_rtp_seq`: track a monotonic `screen_audio_rtp_ts_48k: u64` incremented by the actual Opus frame sample count (read via `opus_packet_get_nb_samples(pkt, len, 48000)`). This is critical for Moonlight sidecar pass-through, which commonly sends `5 ms` (`240` samples) or `10 ms` (`480` samples) Opus frames!

### 3.2 Track Identification & Existing Routing Bugs to Fix

**Never rely on transceiver creation order (`0` = voice, `1` = screen) alone.** Use a layered explicit mapping:

1. **Primary:** `ControlMessage::ScreenAudioState` includes `mid: Option<String>` (the SDP `m=` line `mid` assigned by the offerer once negotiated). Both peers store `remoteScreenAudioMid` and `localScreenAudioMid`.
2. **Secondary (covers race before DC message arrives after `ontrack`):** Set explicit WebRTC stream IDs via `addTransceiver(track, { direction: 'sendonly', streams: [new MediaStream(...)] })`:
   - Voice stream ID: `vr-lobby-voice-<peer_id>` (or `msid` label in SDP)
   - Screen audio stream ID: `vr-lobby-screen-audio-<peer_id>`
   - On `str0m` (`Event::MediaAdded`), read `added.mid` and match against negotiated `screen_audio_mid` from `ScreenAudioState` (and inspect SDP `a=msid` if available).
3. **Code bugs in current baseline that MUST be fixed before adding a 2nd audio transceiver:**
   - `web/src/net/webrtcPeer.ts:299-304` (`attachLocalVoiceTrack`): `.find((t) => ... || t.receiver.track.kind === 'audio')` — must exclude `screenAudioSender`'s transceiver!
   - `web/src/net/webrtcPeer.ts:442-449` (`handleSignalingMessage` offer path): `.find((t) => t.receiver.track.kind === 'audio')` — must match `voiceSender` / `voiceMid`, never the screen-audio transceiver!
   - `web/src/net/webrtcPeer.ts:560-563` (`deliverRemoteTrack`): routes **all** `track.kind === 'audio'` tracks to `onRemoteVoiceTrack`! Must check `transceiver.mid === remoteScreenAudioMid` or `stream.id.startsWith('vr-lobby-screen-audio-')` (and keep `onRemoteVoiceTrack` strictly for the voice transceiver, adding `onRemoteScreenAudioTrack(track | null, stream | null)`).
   - `web/src/net/webrtcPeer.ts:845-855` (`getTelemetry`): loops over all `inbound-rtp`/`outbound-rtp` `kind === 'audio'` reports and overwrites a single `audioRxPackets` / `audioTxPackets` / `audioCodec`! Must split by `report.mid` into voice stats vs screen-audio stats (`screenAudioRxPackets`, `screenAudioTxKbps`, `screenAudioRxKbps`, `screenAudioCodec`).
   - `frame/crates/net/src/webrtc.rs:655-660` (`Event::MediaAdded`): only saves the first `MediaKind::Audio` into `self.audio_mid`. Track `audio_mid` (voice), `screen_audio_rx_mid`, and `screen_audio_tx_mid` separately.
   - `frame/crates/net/src/webrtc.rs:678-680` (`Event::MediaData`): `if Some(data.mid) == self.audio_mid || data.params.spec().codec.is_audio()` blindly sends **all** audio RTP packets to `WebRtcEvent::RemoteOpus`! That would blast stereo screen audio through the mono voice `OpusDecoder`! Route strictly by `mid`: `self.audio_mid` → `RemoteOpus`, `self.screen_audio_rx_mid` → `RemoteScreenOpus`.
   - `web/src/net/webrtcPeer.ts` `PeerHandoff`: add optional fields (`screenAudioSender?`, `localScreenAudioTrack?`, `voiceMid?`, `localScreenAudioMid?`, `remoteScreenAudioMid?`) so live updates (`web/src/live/hotUpdate.ts`) carry the screen audio transceiver seamlessly **without** bumping `HANDOFF_CONTRACT = 1` (following the precedent set by `worldDc?`).

### 3.3 Backwards Compatibility With v1 Peers

A v1 peer (current deployed `web/` or current `frame/` build) assumes **exactly one audio transceiver**. If a v2 peer unconditionally opens a second audio transceiver:
- A v1 web peer's `deliverRemoteTrack()` will receive the screen audio track and **replace the friend's voice track** in `SpatialVoiceEngine`!
- A v1 Frame peer's `Event::MediaData` will feed stereo screen Opus into the mono voice decoder (distorted/garbled audio)!

**Safe capability-gate rule (zero breakage for v1 peers):**
1. **Default assumption:** Remote peer is **screen-audio-incapable** until it advertises support.
2. **Advertisement:** Upon `control` DataChannel open (right alongside `PeerInfo` and `ScreenLimits`), a v2 peer sends `screen_audio_limits` (`{ type: 'screen_audio_limits', peer_id, max_channels: 2, max_bitrate_bps: 128000 }`).
   - v1 Frame peers parse unknown `ControlMessage` types as `ParsedControl::UnknownType` (`frame/crates/proto/src/packets.rs`) and raise a harmless notice — wait: check whether a persistent yellow notice board warning for `screen_audio_limits` on v1 Frame builds is acceptable, OR only send `screen_audio_limits` after seeing `platform` / version OR accept the benign notice while keeping audio strictly safe. Sending `screen_audio_limits` unconditionally on open is clean and matches `screen_limits` precedent; if avoiding the notice board on older Frame builds is preferred, see Open Decision #2.
   - v1 web peers silently drop unknown JSON types in `isControlMessage()` (`web/src/protocol/packets.ts`).
3. **Gating:** The sender only calls `addTransceiver` / `StartScreenAudioSendTrack` and emits `screen_audio_state { sharing: true, ... }` when `remoteScreenAudioLimits !== null`. If a v1 peer shares video, it continues to work identically (video-only).

### 3.4 Concrete `protocol/schema.json` & `ControlMessage` Additions

Keep frozen `screen_state`, `screen_limits`, and `voice_state` schemas unchanged. Add two new `ControlMessage` variants (matching the `screen_state` + `screen_limits` pair):

```json
"ControlScreenAudioState": {
  "type": "object",
  "additionalProperties": false,
  "required": ["type", "peer_id", "sharing", "channels", "muted"],
  "properties": {
    "type": { "const": "screen_audio_state" },
    "peer_id": { "$ref": "#/$defs/PeerId" },
    "sharing": { "type": "boolean" },
    "channels": { "type": "integer", "enum": [0, 1, 2] },
    "muted": { "type": "boolean" },
    "mid": { "type": "string", "minLength": 1, "maxLength": 16 },
    "stream_id": { "type": "string", "minLength": 1, "maxLength": 64 },
    "source": { "type": "string", "enum": ["display", "window", "pipewire", "moonlight"] },
    "handoff_reason": { "type": "string", "maxLength": 128 }
  }
},
"ControlScreenAudioLimits": {
  "type": "object",
  "additionalProperties": false,
  "required": ["type", "peer_id", "max_channels", "max_bitrate_bps"],
  "properties": {
    "type": { "const": "screen_audio_limits" },
    "peer_id": { "$ref": "#/$defs/PeerId" },
    "max_channels": { "type": "integer", "enum": [0, 1, 2] },
    "max_bitrate_bps": { "type": "integer", "minimum": 24000, "maximum": 256000 }
  }
}
```

**Files to keep in lockstep:**
- `protocol/schema.json` (`$defs.ControlMessage.oneOf` + new defs + optional `x-constants.screenAudio` bounds)
- `protocol/README.md` (table row docs + v1 compat rule)
- `web/src/protocol/packets.ts` (`ControlMessage` union + `isControlMessage()` validation)
- `web/src/protocol/packets.test.ts` (validation + `x-constants` parity test)
- `frame/crates/proto/src/packets.rs` (`ControlMessage::ScreenAudioState`, `ControlMessage::ScreenAudioLimits`, **plus `KNOWN_CONTROL_TYPES`**!)
- `frame/crates/proto/tests/vectors.rs` (roundtrip + `schema_x_constants_match_rust_proto`)

**Renegotiation flow (in-band over `control` DC `rtc_signal`):**
1. Viewer sends `screen_audio_limits` on `control` open (`max_channels: 2, max_bitrate_bps: 128000`).
2. Sharer calls `addTransceiver` (stereo Opus `sendonly`, `streams: [vr-lobby-screen-audio-<peer_id>]`), saves `mid` after `setLocalDescription(offer)` / `sdp.apply()`, sends `rtc_signal` SDP offer (with stereo `fmtp` on that `mid` only).
3. Sharer sends `screen_audio_state { peer_id, sharing: true, channels: 2, muted, mid, stream_id, source }`.
4. Receiver binds incoming `ontrack` / `Event::MediaAdded` using `mid` (primary) or `stream_id` (fallback) without touching the voice transceiver.
5. On stop: sharer calls `replaceTrack(null)` + `direction = 'inactive'` (web) or `sdp.stop_media(mid)` (Frame), renegotiates via `rtc_signal`, and sends `screen_audio_state { sharing: false, channels: 0, muted: true }`.
6. Note `screen_audio_state.muted` is independent from `voice_state.muted`: muting the mic or handing off mic voice to a game never lies about whether screen audio is still flowing.

---

## 4. Capture & Echo / Loopback Guardrails

### 4.1 Windows Web Client (`web/src/screen/screenCapture.ts`)

Update `startSteamWindowCapture()` (accepting `{ includeAudio: boolean }`):

```ts
const constraints: DisplayMediaStreamOptions & {
  surfaceSwitching?: 'include' | 'exclude';
  selfBrowserSurface?: 'include' | 'exclude';
  windowAudio?: 'window' | 'system' | 'exclude';
  controller?: MaybeCaptureController;
} = {
  video: { /* unchanged */ },
  audio: includeAudio
    ? {
        restrictOwnAudio: true,   // Chrome 141+: exclude lobby tab's own voice/screen playback!
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      }
    : false,
  surfaceSwitching: 'include',
  selfBrowserSurface: 'exclude',
  ...(includeAudio ? { systemAudio: 'include', windowAudio: 'window' } : {}),
};
```

**Guardrails & Windows Chromium traps:**
1. **Graceful fallback for older browsers:** If `getDisplayMedia()` throws `TypeError` / `OverconstrainedError` on non-Chromium or pre-141 engines that reject `restrictOwnAudio` or `windowAudio`, retry once with `{ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }` and surface a clear status warning: *"Echo protection unavailable in this browser — wear headphones or use tab/window audio only."*
2. **`windowAudio: 'window'` vs `'system'`:** Chrome 141+ uses WASAPI process-tree loopback (`GetDisplayMediaWindowAudioCapture`). Steam plays Store trailers/UI audio from child `steamwebhelper.exe` processes, and launched games run in separate PIDs. Expose a **Window / System Audio** selector (default `'window'`, easy switch to `'system'` — Chrome always shows the user consent checkbox in the picker anyway).
3. **`crbug/933677` muted `<audio autoplay>` sink (CRITICAL):** Just like `SpatialVoiceEngine.attachRemoteTrack()`, Chromium **outputs silence (`0.00000`)** when feeding a remote WebRTC `MediaStreamTrack` into `AudioContext.createMediaStreamSource()` without a pulling `<audio>` element. `ScreenAudioEngine.attachRemoteTrack()` **must** create and retain a hidden `muted = true`, `autoplay = true` `<audio>` element with `srcObject = stream` and call `void sinkEl.play().catch(() => {})` — and release/clear `srcObject = null` on remove/dispose!
4. **Verify `restrictOwnAudio` with SteamVR audio routing:** Confirm empirically on Windows Chrome 141+/159 that `restrictOwnAudio: true` still excludes the lobby tab's output when SteamVR switches Windows' default playback device to `Steam Streaming Speakers` / Index DisplayPort audio.
5. **No `getDisplayMedia()` inside `immersive-vr`:** Existing rule holds — start or toggle screen+audio sharing on the 2D page before entering VR, or via SteamVR Dashboard → Desktop View (`visibilityState === 'visible-blurred'`).
6. **Local preview muted by default:** Set `local_screen` gain/mute default to `muted: true` so the sharer never hears phased/delayed double playback alongside native Windows audio.
7. **User can revoke audio separately:** Listen to `audioTrack.addEventListener('ended', ...)` independently of `videoTrack.onended` (in Chrome the user can stop sharing audio from the browser bar while keeping video active, or decline the *"Share audio"* checkbox in the picker).

### 4.2 Steam Frame — Moonlight Sidecar (Zero-Transcode Stereo Opus Pass-Through)

When streaming a PC desktop/game via **Sunshine** or **Apollo** into a **Moonlight sidecar** on Steam Frame:

```text
Sunshine / Apollo Host
  │ (H.264/HEVC video + 48 kHz stereo Opus audio, typically 5 ms or 10 ms frames)
  ▼
Moonlight Sidecar (separate process or plugin; NO PipeWire mic/capture node opened!)
  │ Framed Unix IPC (e.g. XrToDaemon / sidecar socket -> vr-lobby-daemon)
  │   TAG_XR_LOCAL_SCREEN_AUDIO_OPUS: [pts_us: u64][frame_samples: u16][opus_bytes...]
  ▼
vr-lobby-daemon
  ├──► (1) Decode via libopus (2 ch) ──► SpatialPlayback (local_screen L/R OpenAL Soft, default muted)
  └──► (2) ZERO-TRANSCODE forward   ──► str0m screen_audio_tx_mid RTP writer (exact original Opus bytes!)
```

**Key benefits & design details:**
1. **Zero transcoding:** Forward the exact Opus packets received from Sunshine/Apollo straight into `str0m`'s screen-audio RTP writer — zero encode CPU cost and zero double-compression generation loss! Only run a local `libopus` stereo decode when `local_screen` monitoring is unmuted (or if the sidecar doesn't play locally itself; avoid double playback if the Moonlight sidecar already plays locally to PipeWire!).
2. **Opus packet duration / RTP timestamp safety:** Moonlight streams frequently use `5 ms` (`240` samples) or `10 ms` (`480` samples) frames rather than WebRTC's typical `20 ms` (`960`). Always compute `frame_samples = opus_packet_get_nb_samples(pkt, len, 48_000)` and advance the RTP timestamp by `frame_samples` (str0m `MediaTime::from_90khz(ts_48k * 90_000 / 48_000)` or `MediaTime::new(ts_48k, 48_000)`). Note: Chromium's WebRTC jitter buffer handles 10 ms and 20 ms natively; verify 5 ms acceptance during Phase 0/5 — if Chromium struggles with 5 ms packets, Moonlight sidecar can request `10 ms` / `20 ms` from Sunshine or coalesce/repacketize only as fallback.
3. **Zero `steamos.mic-filters` / `voice-handoff.toml` interference:** Because the sidecar delivers Opus bytes directly over Unix IPC without opening a PipeWire `Stream/Input/Audio` node:
   - SteamOS does **not** activate/perturb `echo_cancel_source` or `ns_source`.
   - `pw.rs`'s `HandoffTracker` never sees a false external mic stream!
   - If the sidecar *does* register any PipeWire helper node, give it `node.virtual = "true"` and `application.name = "vr-lobby-moonlight"`, and add `"vr-lobby-moonlight"` to `is_internal_filter_node()` / exclusion checks in `frame/crates/voice/src/pw.rs`.
4. **Mutual exclusion on local playback:** Either `vr-lobby-daemon` plays `local_screen` audio OR the Moonlight sidecar plays it — never both. Recommended: send `local_screen` audio via daemon OpenAL Soft (so spatialization, volume slider, mute, and ducking all work uniformly) and configure the Moonlight sidecar's own audio sink to IPC-only (silent).

### 4.3 Steam Frame — Steam UI & Local App Audio via PipeWire Monitor Exclusion

For native Frame sharing (`valve.steam.gamepadui.main` or a local Frame app without Moonlight):

**Echo / loopback hazard:** Capturing the default system sink's `.monitor` port mixes **everything** going to the headset — including our own peer's incoming WebRTC voice, `world_sfx`, and earcons — causing instant howling echo!

**Safe capture architecture:**
1. **Create an isolated virtual PipeWire null sink** (only while local screen-audio capture is active, torn down on stop):
   - Name: `vr-lobby-screen-sink` (`media.class = Audio/Sink`, `node.virtual = true`, `audio.channels = 2`, `audio.rate = 48000`).
2. **Route ONLY the target app's output stream(s)** into `vr-lobby-screen-sink` (matching `application.name` / `application.process.binary` / Steam UI `steam` process — *never* matching `our_pid`, `vr-lobby`, `echo_cancel_*`, or `alsa_loopback_stream.*`).
   - Simultaneously loopback `vr-lobby-screen-sink.monitor` → default headset sink ONLY if the user wants unspatialized direct monitoring; otherwise leave `vr-lobby-screen-sink` unconnected to the headset and let `vr-lobby-daemon` handle `local_screen` OpenAL Soft playback (so the `local_screen` slider/mute works seamlessly — though default `local_screen` unmuted might be desired *only* when the target app's audio was diverted away from the headset sink! State this clearly in UI).
   - **Alternative (less intrusive for Steam UI):** Capture the target app's `Stream/Output/Audio` directly via PipeWire target-node linking (`stream.capture.sink = false` targeting the app's output ports) so the headset still hears Steam UI natively while `vr-lobby-screen-audio` taps a clean copy *before* the system mixer — completely excluding our own OpenAL Soft peer voice output! Verify PipeWire `1.6.8` WirePlumber permission/linking behavior on hardware in Phase 4.
3. **Hard exclusions in `frame/crates/voice/src/pw.rs`:**
   - Tag the capture stream with `node.name = "vr-lobby-screen-audio"`, `application.name = "vr-lobby"`, `node.virtual = "true"`, `media.category = "Capture"`, `media.role = "Screen"` (NOT `"Communication"`, so SteamOS doesn't treat it like a voice mic and enable voice AEC/NS on it!).
   - Extend `is_internal_filter_node()` with `"vr-lobby-screen-audio"`, `"vr-lobby-screen-sink"`, and `"vr-lobby-moonlight"`.
   - Keep `our_pid` and `node.virtual == "true"` checks intact so `HandoffTracker` never triggers a false self-handoff.
   - Confirm `steamos.mic-filters` / `echo_cancel_source` stays untouched when `vr-lobby-screen-audio` opens (run with `--no-mic` and with mic active during verification).
4. **Encoding:** Encode captured `48 kHz` stereo `f32` PCM (`960` interleaved frames = `1920` floats per 20 ms) via a **separate** `OpusEncoder::new_audio_stereo(128_000)` (`OPUS_APPLICATION_AUDIO`, `DTX=0`, `FEC=1`, `complexity=5` — still only ~2–3% of 1 SD 8 Gen 3 core).

### 4.4 macOS Sunshine Capture Note

For contributors or users hosting a **Sunshine** stream from macOS into the Moonlight sidecar:
- Sunshine on macOS does **not** natively tap system audio via Apple's **ScreenCaptureKit** out of the box (unlike modern OBS Studio wrappers); its macOS audio backend expects an input/virtual audio device.
- **Required setup:**
  1. Install **BlackHole 2ch** (`brew install blackhole-2ch`).
  2. In **Audio MIDI Setup**, create a **Multi-Output Device** bundling your local headphones/speakers + **BlackHole 2ch**, both locked to **`48000 Hz`** (prevents drift/silence).
  3. Set `audio_sink = BlackHole 2ch` in Sunshine's config and restart Sunshine.
  4. Grant **Screen & System Audio Recording** permission under macOS System Settings → Privacy & Security to the Sunshine app wrapper or launching terminal.
- **Echo guardrail:** If the user also runs the `vr-lobby` web client on that same Mac, **do not** route the browser's lobby output through the Multi-Output Device (or use a Chrome/OS per-app output router to send `vr-lobby` straight to headphones, and keep `restrictOwnAudio` or BlackHole strictly fed by game/media apps) — otherwise incoming peer voice loops into BlackHole → Sunshine → Moonlight sidecar → back to the peer.

---

## 5. Per-Game Voice Handoff Interaction

### 5.1 Separating Voice Handoff From Screen Audio Policy

Currently, both platforms couple everything to one boolean:
- **Frame (`frame/crates/daemon/src/main.rs:384-390, 551-558`):** `handoff.paused` calls `playback.set_silenced(true)` and drops `RemoteOpus` AND pauses mic capture.
- **Web (`web/src/main.ts:1940-1945`):** `applyVoice()` sets `localMicTrack.enabled = voiceOn()` and `voiceEngine.setSilenced(gameVoice.paused)`.

When a VR game claims the microphone, **silencing peer voice is desirable** (you're talking in-game), **but blindly killing screen audio is often wrong** (for example, a friend watching your desktop/trailer, or ambient media audio). Screen audio needs an explicit independent policy:

| Policy Value | Meaning When a Game Claims the Mic (`peer_voice` paused) |
|---|---|
| **`"keep"`** (default) | Continue capturing/sending `local_screen` audio and playing `remote_screen` audio at full user volume (no ducking since peer voice is paused anyway). |
| **`"duck"`** | Keep streams alive, but attenuate `remote_screen` playback by `duck_db` (default `-9 dB`) so in-game teammates are easy to hear. |
| **`"pause"`** | Silence `remote_screen` playback (and optionally mute outgoing `local_screen` track, configurable) until the game closes or user resumes. |
| **`"follow_voice"`** | Pause `remote_screen` + `local_screen` audio strictly whenever `peer_voice` is paused (legacy-equivalent coupled behavior). |

### 5.2 Steam Frame `voice-handoff.toml` Extension (Backwards-Compatible)

Preserve full compatibility with existing `~/.config/vr-lobby/voice-handoff.toml` files (`default_policy = "auto"` and `[apps] "123456" = "always_keep"`):

```toml
# Existing voice handoff policy (valid: "auto", "always_keep", "always_disable")
default_policy = "auto"

# NEW: screen audio behavior while peer voice is paused for a game
# Valid: "keep" (default), "duck", "pause", "follow_voice"
default_screen_audio_policy = "keep"
screen_audio_duck_db = -9.0

[apps]
# Legacy string shorthand still works (controls voice only; screen uses default_screen_audio_policy):
# "480" = "always_keep"

# Optional per-app table form:
# [apps."123456"]
# voice = "auto"
# screen_audio = "duck"        # e.g., quieter friend stream during competitive mic-enabled game
# mute_local_screen = false    # default false: keep sharing outgoing screen audio to spectator
```

In `frame/crates/voice/src/handoff.rs`:
- Add `#[serde(untagged)] enum AppRule { Legacy(HandoffPolicy), Detailed { voice: HandoffPolicy, screen_audio: Option<ScreenAudioHandoffPolicy>, mute_local_screen: Option<bool> } }`.
- Extend `HandoffState` with `screen_audio_policy: ScreenAudioHandoffPolicy`, `mute_local_screen: bool` (keeping `paused`, `reason`, `game_name` semantics unchanged for `peer_voice`!).
- On `PwEvent::HandoffChanged`, `vr-lobby-daemon` applies:
  - `peer_voice` pause/mute exactly as today (`set_voice_silenced(handoff.paused)` + `voice_state` with `handoff_reason`).
  - `remote_screen` gain modifier (`1.0`, `db_to_linear(duck_db)`, or `0.0`) independently.
  - `local_screen` capture forwarding gate (`mute_local_screen` only when `true` and `handoff.paused`).

### 5.3 Web Client `web/src/audio/gameVoice.ts` Extension

Keep existing `GameVoice` getters (`paused`, `pausedFor`, `active`, `state`, `restore()`, `keepLobbyVoice()`) fully backwards-compatible for `web/src/audio/gameVoice.test.ts` and live updates:

- Add optional `screenAudioPolicy: 'keep' | 'duck' | 'pause' | 'follow_voice'` (stored in `vr-lobby.audio`, default `'keep'`) passed into `applyVoice()` / `ScreenAudioEngine.setHandoffMode()`.
- When `gameVoice.paused` is `true`:
  - `voiceEngine.setSilenced(true)` (existing behavior).
  - `screenAudioEngine.setHandoffAttenuation(...)` applies `1.0` (`keep`), `duckGain` (`duck`), or `0.0` (`pause` / `follow_voice`).
  - `localScreenAudioTrack.enabled` stays `true` for `keep`/`duck`/`pause` unless user opts into pausing outgoing screen audio (`follow_voice`).
  - Pressing **Resume Voice** (`gameVoice.keepLobbyVoice()`) restores both `peer_voice` and any handoff-attenuated screen audio for that game run.
- **Wire signaling separation:**
  - `voice_state` continues to report **only** mic / `peer_voice` mute and handoff reason.
  - `screen_audio_state` reports `muted` (and optional `handoff_reason` if outgoing screen audio was paused by a game), so the remote viewer never gets confused about why video is live without audio.

---

## 6. Phased Implementation & Hardware Verification Plan

### Phase 0 — Feasibility Spikes (1–2 Days, No Protocol Changes)
- **str0m stereo Opus SDP check:** Verify whether `str0m 0.26` supports `stereo=1;sprop-stereo=1;usedtx=0;maxaveragebitrate=128000` per audio transceiver via `FormatParams` / `CodecConfig` or needs targeted SDP `fmtp` rewriting for the screen-audio `mid`.
- **Windows Chrome 141+/159 capture spike:** Test `getDisplayMedia({ audio: { restrictOwnAudio: true }, windowAudio: 'window' | 'system' })` on Windows with Steam + `steamwebhelper.exe` trailer playing + SteamVR audio routing active. Record whether `'window'` captures Steam trailer audio and whether `restrictOwnAudio` suppresses lobby WebRTC playback cleanly.
- **Steam Frame PipeWire capture spike:** Confirm on live Steam Frame (`PipeWire 1.6.8`) whether per-app `Stream/Output/Audio` tapping or a transient `vr-lobby-screen-sink` null sink works cleanest without perturbing `steamos.mic-filters`.

### Phase 1 — Wire Protocol & Codec Foundations
- **Files:**
  - `protocol/schema.json`, `protocol/README.md`
  - `web/src/protocol/packets.ts`, `web/src/protocol/packets.test.ts`
  - `frame/crates/proto/src/packets.rs`, `frame/crates/proto/tests/vectors.rs`
  - `frame/crates/voice/src/opus.rs` (add `OpusStereoEncoder` / `OpusStereoDecoder`, `OPUS_APPLICATION_AUDIO = 2049`, `OPUS_BANDWIDTH_FULLBAND`, `opus_packet_get_nb_samples()`, keep existing mono `OpusEncoder` / `OpusDecoder` untouched)
  - `frame/crates/proto/src/ipc.rs` (add tags `0x09..0x0C` and `0x8C..0x8D`)
- **Tests:**
  - `pnpm test && pnpm typecheck && pnpm build` in `web/` (validates `screen_audio_state`, `screen_audio_limits`, `x-constants` parity).
  - `cargo test -p vr-lobby-proto -p vr-lobby-voice` (stereo Opus roundtrip, `opus_packet_get_nb_samples()` for 5/10/20 ms packets, IPC roundtrips, `parse_control_message()` for new variants).

### Phase 2 — WebRTC Dual-Audio Transceiver & Track Identification
- **Files:**
  - `web/src/net/webrtcPeer.ts` (`screenAudioSender`, `voiceMid`, `localScreenAudioMid`, `remoteScreenAudioMid`, `setScreenAudioTrack()`, `setScreenAudioLimits()`, `sdp` `fmtp` helper, split `deliverRemoteTrack()` + `getTelemetry()`, optional `PeerHandoff` fields, `onRemoteScreenAudioTrack`, `onScreenAudioLimits`)
  - `web/src/net/webrtcPeer.test.ts` (multi-transceiver routing, mid-based mapping, v1 peer gating, `PeerHandoff` adopt/detach)
  - `frame/crates/net/src/webrtc.rs` (`screen_audio_rx_mid`, `screen_audio_tx_mid`, `StartScreenAudioSendTrack`, `StopScreenAudioSendTrack`, `SendScreenAudioOpus { sample_count, data }`, `RemoteScreenOpus`, `ScreenAudioEnded`, strict `mid`-based routing in `Event::MediaData`)
- **Tests:**
  - Extend `frame/crates/net/src/webrtc.rs` loopback tests: simultaneous mono voice Opus + stereo screen Opus on 2 transceivers, stop/restart renegotiation, zero cross-routing, sample-count RTP timestamps.
  - Web Vitest unit tests with `FakePeerConnection` covering glare/offer-path voice targeting when 2 audio transceivers exist, and v1 peer suppression (no second transceiver added before `screen_audio_limits`).

### Phase 3 — Spatial Engines, Mixer, Ducking & Persistence
- **Files:**
  - New `web/src/audio/audioMix.ts` (config types, clamping, `localStorage` `vr-lobby.audio`, ducking envelope state machine — pure unit-testable math)
  - New `web/src/audio/screenAudio.ts` (`ScreenAudioEngine`: `crbug/933677` muted `<audio autoplay>` sink, `ChannelSplitterNode(2)`, dual HRTF `PannerNode`, `0.707` compensation, optional `-2.5 dB` speech-band EQ, directional cones, `local_screen`/`remote_screen` independent gains, handoff attenuation)
  - `web/src/audio/spatialVoice.ts` (add `peerVoice` gain/mute + RMS meter helper `getRemoteAudioRms()`)
  - `web/src/world/assets/worldSounds.ts` (add `setMasterGain(g)` scaling `DynamicsCompressorNode` output via a `GainNode`)
  - New `frame/crates/voice/src/mix.rs` (`AudioMixConfig`, `~/.config/vr-lobby/audio.toml` load/atomic save, `DuckEnvelope`, dual-speaker world-pose helper mirroring TS)
  - `frame/crates/voice/src/spatial.rs` (add dual-speaker `local_screen` + `remote_screen` OpenAL Soft sources, `alSourcePlayv` sample-locked start, runtime extension check fallback for `AL_SOFT_source_spatialize` + `AL_EXT_SOURCE_RADIUS`, per-source `AL_GAIN` & cones)
- **Tests:**
  - Pure unit tests for dual-speaker placement math (both TS and Rust, asserting identical coordinates for `Co-Watch` and `Conversational`), ducking attack/hold/release/hysteresis & mute gating, config clamping & roundtrip persistence.
  - Headless Chromium / WebAudio loopback test verifying `crbug/933677` pull sink produces non-zero L/R RMS and distinct L/R panning.

### Phase 4 — Web UI, `wristMenu.ts`, `gameVoice.ts` & Frame Wiring
- **Files:**
  - `web/src/screen/screenCapture.ts` (`includeAudio`, `restrictOwnAudio`, `windowAudio` + fallback retry, independent audio `ended` listener)
  - `web/src/audio/gameVoice.ts` + `gameVoice.test.ts` (screen audio handoff policy support)
  - `web/index.html`, `web/src/style.css` (`#audio-drawer` sliders/mutes/ducking/share-audio toggle)
  - `web/src/xr/wristMenu.ts` + `wristMenu.test.ts` (`Room` / `Audio` page tab or sub-menu)
  - `web/src/main.ts` (wire `ScreenAudioEngine`, `AudioMix`, `screen_audio_limits` / `screen_audio_state`, ducking tick, `gameVoice` policy, live-update handoff)
  - `frame/crates/voice/src/handoff.rs` (backwards-compatible `AppRule` enum, `screen_audio_policy`, `mute_local_screen`)
  - `frame/crates/voice/src/pw.rs` (exclusions for `vr-lobby-screen-audio`, `vr-lobby-screen-sink`, `vr-lobby-moonlight`; optional PipeWire screen-audio loopback capture thread when `--share-audio` enabled)
  - `frame/crates/daemon/src/main.rs` (integrate `OpusStereoEncoder/Decoder`, `AudioMixConfig`, `DuckEnvelope`, `XrToDaemon`/`DaemonToXr` audio tags, `screen_audio_state`/`screen_audio_limits` handling)
  - `frame/crates/xr-app/src/main.rs` + `ui_text.rs` (send `ScreenAudioPose` on layout/seat changes; expose VR Audio Mixer card)
- **Tests:**
  - `pnpm test && pnpm typecheck && pnpm build` in `web/`.
  - `cargo test` + `cargo clippy --all-targets -- -D warnings` in `frame/` (in OrbStack `ubuntu:24.04` ARM64 container).
  - Verify `web/src/xr/wristMenu.test.ts` confirms all targets fit cleanly on both pages.

### Phase 5 — Moonlight Sidecar Zero-Transcode Integration
- **Deliverables:**
  - Wire Moonlight sidecar's Opus packet stream to `vr-lobby-daemon.sock` using `TAG_XR_LOCAL_SCREEN_AUDIO_OPUS` (and `TAG_XR_SET_SCREEN_AUDIO_SHARE`), keeping sidecar local audio output silenced when daemon spatializes `local_screen`.
  - Add standalone loopback test feeding synthetic 5 ms, 10 ms, and 20 ms stereo Opus streams through IPC → `vr-lobby-daemon` → `str0m` → remote peer decoder, asserting exact packet byte identity (zero transcode) and monotonic 48 kHz RTP timestamps.

### Hardware Verification Checklist

Run after Phases 4 & 5 on real hardware (record results in `NOTES.md` and `agents/memory/`):

- [ ] **Windows/Chrome → Steam Frame (video + stereo audio):**
  - Chrome `getDisplayMedia()` picker captures Steam trailer audio (confirm `'window'` vs `'system'` behavior with `steamwebhelper.exe`).
  - Remote screen audio plays cleanly on Steam Frame via OpenAL Soft dual speakers with audible L/R stereo separation (run a L-only / R-only test tone video).
  - Turning head 90° left/right keeps screen audio anchored to the screen plane while `peer_voice` stays anchored to the avatar's mouth.
  - `local_screen` on Windows stays silent by default (no double-echo).
- [ ] **Steam Frame → Windows/Chrome (PipeWire & Moonlight zero-transcode):**
  - Verify `crbug/933677` sink yields non-zero `audioRxLevel` and audible stereo L/R panning in Chrome.
  - Confirm `vr-lobby-daemon` forwards Moonlight Opus packets with zero re-encoding and smooth jitter-free playback (measure daemon CPU usage — expect `<2%` delta for forwarding).
  - Verify `window.__vrLobbyDiag().getTelemetry()` reports distinct voice vs screen-audio packet counters and codecs (`audio/opus`, stereo bitrate ~96–128 kbps).
- [ ] **Echo & loopback rejection:**
  - Peer speaks continuously while Windows sharer shares desktop audio (`restrictOwnAudio: true`) → peer hears **zero** echo of their own voice.
  - Same test on Steam Frame with PipeWire capture active → peer voice, `world_sfx`, and earcons are completely absent from captured stream.
  - Same test with macOS Sunshine + BlackHole 2ch (when used) → lobby voice is routed directly to headphones, not Multi-Output Device.
- [ ] **Auto-ducking & mixer controls:**
  - Unmuted friend speaking drops screen audio by ~`-9 dB` smoothly (`~35 ms` attack, `~250 ms` hold, `~450 ms` release); muting friend or setting `peer_voice` gain to `0` stops ducking immediately.
  - Adjust all sliders in Web `#audio-drawer`, Web `WristMenu` Audio page, and Frame VR Audio card; verify persistence across reload / daemon restart (`localStorage` `vr-lobby.audio` and `~/.config/vr-lobby/audio.toml`).
- [ ] **SteamOS AEC & voice-handoff safety:**
  - Confirm opening `vr-lobby-screen-audio` or sending Moonlight IPC Opus does **not** alter `steamos.mic-filters` or trigger false `handoff_paused=true`.
  - Launch a real mic-using game: confirm `peer_voice` pauses while `remote_screen` follows `default_screen_audio_policy` (`keep` / `duck` / `pause` / `follow_voice`), and `voice_state` vs `screen_audio_state` stay accurate.
- [ ] **Frame-rate & v1 compatibility:**
  - Confirm Steam Frame `vr-lobby-xr` maintains `~72 fps` (`1728×1728` multiview 4× MSAA) with stereo screen audio active alongside H.264 Quad decode and mic voice.
  - Connect a v2 client to a v1 client (without `screen_audio_limits`): confirm **no** second audio transceiver is added and mono voice + video continue working cleanly.
- [ ] **Optional live update check (Web):**
  - Trigger a live update while sharing video + stereo screen audio; verify `PeerHandoff` keeps both audio transceivers and `ScreenAudioEngine` / `GameVoice` state intact.

---

## 7. Open Design Decisions (User Input Needed)

1. **Default `default_screen_audio_policy` on game voice handoff:** Proposed **`"keep"`** (screen audio stays at normal volume while `peer_voice` pauses for a game). Alternative: **`"duck"`** (`-9 dB`) so in-game teammates aren't masked if a friend's stream is still running.
2. **v1 Frame client Protocol Notice on `screen_audio_limits`:** Sending `screen_audio_limits` on `control` open triggers `vr-lobby-xr`'s amber fallback notice (`CONTROL MSG 'screen_audio_limits'`) on older Frame builds (harmless, audio stays safe). Is that acceptable, or should v2 advertise capability via an optional field on `peer_info` (e.g. `caps: ["screen_audio_v1"]`)?
3. **Frame `vr-lobby-daemon` IPC topology for Moonlight sidecar:** Should the Moonlight sidecar connect directly to `vr-lobby-daemon.sock` (as a second client alongside `vr-lobby-xr`, requiring daemon to distinguish client roles and accept multi-client writes) or bind a separate `vr-lobby-moonlight.sock`? Separate socket is simpler for auth/lifecycle isolation.
4. **Steam Frame `window` / app audio monitoring UX:** When capturing a Steam UI / app stream via PipeWire `vr-lobby-screen-sink` (isolating it from headset output), `local_screen` **must** play locally to avoid muting Steam UI for the wearer — whereas when tapping `Stream/Output/Audio` directly (non-destructive), `local_screen` stays **muted** by default. Confirm which method to prioritize first on PipeWire `1.6.8` in Phase 0.
5. **Default Windows `windowAudio` mode:** `'window'` (more private, risks missing `steamwebhelper.exe` trailer audio or launched game audio) vs `'system'` (captures everything except the lobby tab via `restrictOwnAudio: true`). Propose defaulting to `'window'` with an in-drawer toggle to `'system'`.
6. **Subtle speech-band EQ on screen audio:** Should Phase 3 include the optional `-2.5 dB @ 2.2 kHz` Biquad dip (web only initially) or ship pure gain ducking first and add EQ only if co-watch listening tests show dialogue masking?
