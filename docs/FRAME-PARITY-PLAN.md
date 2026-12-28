# Steam Frame Native Client — Web Parity Milestone Plan

*Created: 2026-12-27. Companion to [ARCHITECTURE.md](ARCHITECTURE.md), [AGENT-WORLD.md](AGENT-WORLD.md), [WORLD-PHYSICS.md](WORLD-PHYSICS.md), and [protocol/world.md](../protocol/world.md).*

This document plans how to bring the native Rust Steam Frame client ([`frame/`](../frame/)) to full feature parity with the static web client ([`web/`](../web/)), covering VR user interface controls, world physics and manipulation, dynamic assets (`.glb` models, textures, spatial sounds), the Game Table / SteamOS library launcher, mini-game rule sets (tables and sandboxed QuickJS scripts), AI agent bridge integration, push-to-talk speech, privacy-safe screenshots, and M4 polish.

---

## 1. Current Baseline vs. Parity Gaps

### Already Built in `frame/`
- **Core networking & voice:** Persisted `tailcat-rs` link, `str0m` WebRTC, STUN, in-band `rtc_signal` renegotiation, all 5 DataChannels (`avatar`, `control`, `world`, `world-state`, `world-assets`), PipeWire `1.6.8` capture + `steamos.mic-filters` AEC check + per-game voice handoff (`voice-handoff.toml`), NEON `libopus`, and OpenAL Soft `ALC_SOFT_HRTF` voice playback.
- **Core XR scene & video:** OpenXR 1.1 + Vulkan 1.2 multiview 4× MSAA `1728×1728` @ 72 Hz (`0.65 ms` worn app CPU), double-buffered submission, depth reprojection, all 8 sky backdrops (`void` live + 7 baked cubemaps), thumbstick locomotion/snap-turn/hold-recenter, `XR_EXT_hand_tracking` (26→25 joints), `XR_EXT_eye_gaze_interaction`, `MinimalVoxelBustRenderer`, bidirectional H.264 hardware decode/encode (`iris`), plus the standalone Moonlight sidecar ([`sidecars/moonlight/`](../sidecars/moonlight/)).
- **Passive Agent World wire layer:** Full `protocol/world.md` codecs and `WorldStore` in [`frame/crates/proto/src/world_store.rs`](../frame/crates/proto/src/world_store.rs), smooth `world-state` playback for basic shapes in [`frame/crates/xr-app/src/world_view.rs`](../frame/crates/xr-app/src/world_view.rs), and the VR Fallback Notice Board surfacing unimplemented features.

### Missing Features (Web → Rust Gap Inventory)

| Area | What `web/` Has Today | Current State in `frame/` |
|---|---|---|
| **VR UI & Input Controls** | Analog trigger hysteresis, grip, hand-pinch, A/X push-to-talk, laser rays, priority interaction router (`combineInteractables`), Wrist Menu (`wristMenu.ts`), 2D HUD drawers (invite/join/reset, nickname, TURN, Game Shelf review, AI Agent drawer), crisp nameplate pill w/ speaking border, audio earcons | Hardcoded face-button shortcuts in `xr.rs`; bare screen ray without laser or clicks; blocky 8×8 bitmap font on a fixed 16-card atlas (`ui_text.rs`); colored bar instead of text nameplate; no in-VR menus or earcons |
| **World Physics & Grab/Throw** | Hot-swappable `none` / `simple` / `rapier` engines (`WORLD-PHYSICS.md`), `WorldRuntime` (ownership transfers, `claimHit`, contacts/sensors, `drive()`, rescue), `WorldInteract` + `ThrowEstimator` (`worldInteract.ts`) | Advertises `engines: ["none"]` only; passive pose playback; no local physics, no grab/throw, no hover highlights, no contact/sensor emission |
| **World Assets (Models, Textures, Sounds)** | Strict pre-decode validator (`inspect.ts`, `glb.ts`), P2P chunk transfer + LRU cache (`assetTransfer.ts`), `.glb` loader, PNG/JPEG/WebP textures, spatial 3D entity sounds (`worldSounds.ts`) | Answers `world_asset_need` with `world_asset_none`; drops `world-assets` chunks; amber/magenta placeholder boxes; OpenAL Soft only has 1 voice source |
| **Game Table / Game Shelf** | 3D desk, stepped racks (36/page + pagers), console + LED, TV, grab/insert cartridges (`gameDesk.ts`), shared launch rules (`library.ts`), cover art sync, privacy opt-in | Amber placeholder box for the desk; `game_library`, `game_art`, and `cartridge` messages ignored |
| **Mini-Game Rules & AI Agent** | Table rules (`{when, if, do}`), sandboxed JS rule scripts (`workerShim.js`), `lobby-bridge` WebSocket client (`agentLink.ts`), push-to-talk speech + captions + talk indicator, privacy-safe room screenshots (`sceneCapture.ts`) | No local rule execution, no bridge client, no push-to-talk clip recorder, no captions/talk strip, no screenshots |
| **Core Polish (M4)** | Adaptive `ShareGovernor` (`shareQuality.ts`), TURN credentials, live nickname edits | Fixed 1080p30 `screen_limits`, CLI-only TURN/name/invite configuration, Moonlight sidecar not exposed in VR UI |

---

## 2. Architectural Decisions

1. **Daemon vs. XR-App Authority Split (Avoiding Split-Brain & IPC Latency)**
   - While `vr-lobby-xr` is attached, it owns the live **`WorldRuntime` + `PhysicsBackend` + `WorldInteract` + `RulesHost`** inside its 72 Hz frame prep (zero-frame grab latency), advertises `world_engines: ["none", "simple", "rapier"]`, and streams outbound `world` ops and 30 Hz `world-state` packets through `vr-lobby-daemon` to `str0m`.
   - `vr-lobby-daemon` owns persistent **`str0m` WebRTC**, **`AssetCache` + `AssetTransfer`** (`~/.cache/vr-lobby/assets/`), **OpenAL Soft spatial audio** (voice + up to 16 world sounds + earcons), **PipeWire mic + speech clip recording**, **SteamOS library scanning**, and the **`AgentLink` WebSocket** (plus a shadow `WorldStore` snapshot). When `vr-lobby-xr` disconnects (e.g., launching a Steam game), the daemon emits `world_engines: ["none"]` so the peer seamlessly simulates all bodies until `vr-lobby-xr` reconnects.

2. **In-VR UI Replaces Web's 2D HTML Shell**
   - **Wrist Menu** (fast in-room actions: backdrops, game table, load games, update/share, mute, talk-to-agent, open Lobby Drawer).
   - **Floating Lobby & Settings Drawer** (summoned from the Wrist Menu, tabs: `Session`, `Games`, `AI & Rules`, ideally rendered onto an OpenXR `CompositionLayerQuad` for 20 PPD legibility).
   - Optional lightweight **localhost/tailnet companion web UI** served by `vr-lobby-daemon` for pasting invite links, TURN credentials, or bridge pairing tokens without typing in VR.

3. **Screenshot Privacy Invariant**
   - `xr-app` is transitioning shared-screen video from OpenXR Quad underlays to inline Vulkan `VideoQuadInput` + `shaders/video.frag`.
   - Therefore P5's offscreen `SceneCapture` pass MUST explicitly pass an empty video slice (`videos: &[]`) and render idle blank panels so no shared desktop/Steam frame can ever appear in an agent screenshot. Hide captions, talk indicator, hover highlights, and (for non-player views) the Wrist Menu.

4. **Native ABI & Performance Strategy (`glibc 2.39`, Adreno 750)**
   - Keep all new Rust crates (`tiny-skia`, `fontdue`, `dejavu`, `qrcode`, `rapier3d`, `sha2`, `image`, `gltf`, `symphonia`, `tokio-tungstenite`) pure Rust, or statically linked C (QuickJS via `rquickjs`), so no new dynamic `.so` dependencies are required on SteamOS `0.5.12`.
   - Build, test, and lint all crates exclusively inside the OrbStack `ubuntu:24.04` ARM64 container (`vr-lobby-frame-dev:latest`, `rustc 1.101.0`, `glibc 2.39`) via `./scripts/build-frame.sh`.
   - Budget: steady-state **≥72 fps @ `1728×1728` multiview 4× MSAA** (`app_cpu < 4 ms`, `gpu < 8 ms`, 0 dropped frames) via dirty-tracked UI texture atlases, instanced/atlas-batched cartridges, alpha-cutout (`alpha_test = 0.5 * opacity`) over alpha-blend for textures, background-thread asset/audio/JPEG decoding, and `MAX_METALNESS = 0.5` for GLB materials (matching `web/src/world/assets/modelLoader.ts` since the lobby has no environment map).

---

## 3. Milestones (P1–P6)

### Milestone P1 — VR Input, Unified Interaction, Crisp UI Renderer & Wrist Menu
*Goal: Port all UI control ergonomics from `web/` and eliminate hardcoded face-button shortcuts.*

- **Wave 1 (`frame/crates/ui`, `vr-lobby-ui`):**
  - `src/input.rs`: `TriggerHysteresis` (`0.70`/`0.55`, initial-hold suppression), `PinchDetector` (from 25-joint `HandPose` thumb-tip ↔ index-tip distance with hysteresis), `TalkButtonState`, `SceneInteractable` trait + `CombinedInteractables` priority arbiter.
  - `src/canvas.rs`: Crisp 2D RGBA8 vector & anti-aliased TrueType text canvas (`tiny-skia` + `fontdue` + embedded font), rounded rects, borders, pills, circles, gradients, `wrap_label`, dirty-tracking hash.
  - `src/wrist_menu.rs`: Exact port of `web/src/xr/wristMenu.ts` (`MenuTarget`, `MenuState`, `tile_rect`, `target_at`, `target_center`, `back_of_hand`, `forearm`, `back_turned_to_face`, `0.18 s` dwell, smooth follow `14.0`, wrist band poses, ray `aim`, `press`, `960×1056` RGBA8 rendering with 8 backdrop swatches + optional baked thumbnails).
  - `src/lobby_drawer.rs`: Floating VR Lobby & Settings Drawer state, hit-testing, and RGBA8 renderer (`Session`, `Games`, `AI & Rules` tabs, invite QR via `qrcode`, copy/reset link, layout/mute/share/cylinder controls, game approvals, agent status, screenshot counter, rule-set Stop buttons, Clear World).
  - `src/overlays.rs`: `render_nameplate` (`512×96` pill w/ `[muted]` & green speaking glow), `CaptionPanelState` + RGBA8 renderer (`8000 ms` + `600 ms` fade), `TalkIndicatorState` + RGBA8 renderer, `render_entity_label`.
- **Wave 2 Integration:** OpenXR analog trigger/grip/A-X actions & pinch in `xr.rs`, laser rays & pulsing pointer dot, Vulkan UI texture quads + real bust nameplate in `vk_renderer.rs` / `minimal_bust.rs`, non-positional OpenAL Soft earcons in `voice/src/spatial.rs`, optional daemon companion HTTP page.
- **Verification:** Gesture/hysteresis/arbiter/canvas/menu unit tests in `vr-lobby-ui`; worn Steam Frame check at ≥72 fps.

### Milestone P2 — Native World Physics (`none`, `simple`, `rapier`) & Grab/Throw Interaction
*Goal: Full physics and object manipulation parity for playing physics mini-games solo or with a web peer.*

- **Wave 1 (`frame/crates/world`, `vr-lobby-world`):**
  - `src/shape_math.rs`: Exact port of `web/src/world/shapeMath.ts` (`shape_half_extents`, `shape_bounding_radius`, `distance_to_shape`, `ray_to_shape`).
  - `src/physics/mod.rs`: `BodyPose`, `PhysicsContactKind`, `PhysicsContact`, `PhysicsBackend` trait, `create_physics_backend`, `available_engines` (`["none", "simple", "rapier"]`).
  - `src/physics/none.rs`: Velocity-preserving no-op backend.
  - `src/physics/simple.rs`: Faithful `f64` port of `simpleBackend.ts` (`1/120 s` fixed substeps, sphere exact + OBB SAT/clipping, floor plane, warm-started impulse solver + 2 relaxation passes, `iterations` & `rolling_resistance`, `0.5 s` sleep rule, sensors, grace ticks).
  - `src/physics/rapier.rs`: Native ARM64 `rapier3d` backend matching `rapierBackend.ts` (exact shapes + 12-capsule compound torus, CCD, `Max` restitution / `Min` friction, 10 m floor slab, `iterations`, kinematic interpolation, sensor/collision events).
  - `src/runtime.rs`: Exact port of `worldRuntime.ts` (`PoseBuffer`, hot-swap w/ `0.25 s` settle, ownership transfers, `claim_hit`, `cover_for_peer`, `release` throw inheritance, rescue `±30 m`/`y < -5 m`, `drive()` glide + `250 ms` yield, single-reporter `contact`/`enter`/`leave` w/ `60/s` cap, `30 Hz` `world-state` `0xB1` packets w/ `FINAL_SENDS = 3`).
  - `src/interact.rs`: Exact port of `worldInteract.ts` (`ThrowEstimator` 24-sample / `100 ms` linear regression + angvel clamped `20 m/s` / `40 rad/s`, `WorldInteract`, `REACH_M = 0.08`, `PULL_RATE = 14`, highlights, `grab`/`release` events).
- **Wave 2 Integration:** Run `WorldRuntime` + `WorldInteract` in `vr-lobby-xr`, wire daemon ↔ XR `world_engines` authority handoff, add parametric `Capsule`/`Torus` meshes and dynamic billboard labels in `vk_renderer.rs`, remove `PHYSICS`/`WORLD GRAB/THROW` from Fallback Notice Board.
- **Verification:** Tests mirroring `physics.test.ts`, `worldRuntime.test.ts`, `worldInteract.test.ts`; live Frame ↔ Web toss/stack/hot-swap/goal-sensor session at ≥72 fps.

### Milestone P3 — World Assets: P2P Transfer, Validation, GLB Models, Image Textures & Spatial World Sounds
*Goal: Complete dynamic asset pipeline for custom mini-game models, textures, and spatial audio.*

- **Wave 1 (`frame/crates/assets`, `vr-lobby-assets`):**
  - `src/sniff.rs`: Exact port of `sniff.ts` (MIME sniffing, `describe_unknown`, PNG/JPEG/WebP size & alpha, WAV/OGG/MP3 duration).
  - `src/glb.rs`: Strict glTF 2.0 pre-decode validator matching `glb.ts` and `vr-lobby-proto` limits (zero `uri`s, refused extensions, bounds checks, embedded texture megapixel cap, hierarchy triangle/part count, animation cap).
  - `src/inspect.rs`: `inspect_asset`, `AssetError`, `AssetDetails`.
  - `src/cache.rs`: SHA-256 content-addressed LRU disk cache (`~/.cache/vr-lobby/assets/`, `64` files / `48 MiB`, `in_use` protection, `2×` receiver headroom).
  - `src/transfer.rs`: Exact port of `assetTransfer.ts` (`MAX_ASKED = 2`, `MAX_SERVING = 16`, `128 KiB` backpressure, out-of-order chunk-before-meta, `15 s` timeout, 3 retries).
  - `src/model_parse.rs`: CPU-side `gltf` `.glb` parser (`ParsedModel`, PBR factors w/ `metalness.min(0.5)`, `alpha_mode`, embedded decoded RGBA8 textures resized to `max_texture_px`).
  - `src/audio_decode.rs`: `symphonia` WAV/MP3/OGG-Vorbis decoder → 48 kHz `i16` PCM + `WorldSoundsManager` state machine (`MAX_PLAYING = 16`, `autoplay`, `loop`, `play`/`stop`, `at_s`, `ref_distance`, `volume`, oldest-voice eviction).
- **Wave 2 Integration:** `AssetReady`/`AssetEvict` IPC by cached path, UVs + `mesh_pbr.{vert,frag}` (opaque / alpha-cutout / alpha-blend) + ref-counted Vulkan texture/mesh manager in `xr-app`, pooled 16-source OpenAL Soft HRTF mixer in `voice`, remove asset notices from Fallback Notice Board.
- **Verification:** Tests mirroring `inspect.test.ts`, `assetCache.test.ts`, `assetTransfer.test.ts`, `worldSounds.test.ts`, synthetic GLB parse & WAV decode; live Frame ↔ Web asset upload/transfer/playback check.

### Milestone P4 — Game Table / Game Shelf & Native SteamOS Library + Launcher
*Goal: Port the shared Game Desk, cartridge console, and game launching using SteamOS natively.*

- **Wave 1 (`frame/crates/games`, `vr-lobby-games`):**
  - `src/library.rs`: Exact port of `web/src/games/library.ts` (`sanitize_games`, `layout_shelf`, `ownership`, `ConsoleFlow`, `describe_tv`, `split_by_choice`, `parse_choices`/`serialize_choices`, `carry_over_choices`, `RACK_PAGE_SIZE = 36`, `FIRST_PROGRAM_ID = 0x80000000`, `LAUNCH_COUNTDOWN_MS = 3000`).
  - `src/steamos.rs`: Pure-Rust VDF parser + SteamOS library scanner (`libraryfolders.vdf`, `appmanifest_*.acf`, VR filter), **fail-closed** hidden-games check (`sharedconfig.vdf` / `localconfig.vdf`), `librarycache` cover art loader resizing/JPEG-encoding to ≤ `40_000` base64 chars, choices JSON persistence, `steam -applaunch <appid>` command builder.
  - `src/desk.rs`: Renderer-agnostic 3D `GameDesk` matching `gameDesk.ts` coordinates, stepped racks, cartridge poses, ray-sphere tests, `0.11 m` near-grab, `0.20 m` console drop, `apply_remote` tie-break, paging, `focus`, and batched render snapshot structs.
- **Wave 2 Integration:** Daemon library scan + `game_library`/`game_art`/`cartridge` sync + clean `vr-lobby-xr` handoff on launch; atlas-batched instanced cartridge rendering + tilted TV quad in `xr-app`; remove `GAME TABLE / CARTRIDGES` from Fallback Notice Board.
- **Verification:** Tests mirroring `library.test.ts`, VDF fail-closed privacy tests, JPEG cover cap tests, `GameDesk` tie-break/paging tests; live Frame ↔ Windows launch check with voice surviving launch.

### Milestone P5 — Rule Sets (Tables & Sandboxed JS), AI Agent Bridge, Push-to-Talk Speech & Room Screenshots
*Goal: Let Steam Frame players bring their own AI agent and host custom mini-games natively.*

- **Wave 1 (`frame/crates/rules`, `vr-lobby-rules`):**
  - `src/types.rs`: Rule-set constants, `RuleScalar`, `RuleSetKind`, `RuleSetState`, `RuleSetInfo`, `RulesLoadArgs`, `RuleError`.
  - `src/table.rs`: Exact port of `web/src/world/rules/tableRules.ts` (`parse_rules`, `parse_vars`, `check_set_name`, `check_emit`, templating, `match_event` incl. reversed contact, `run_rule`).
  - `src/sandbox.rs`: Embedded **QuickJS** (`rquickjs`) worker-thread sandbox loading the `workerShim.js` API with zero host FS/network/eval globals, hard `32 MiB` memory limit, stack limit, message rate caps (`500/s`, `2 MiB/s`), and native `set_interrupt_handler` `2000 ms` watchdog.
  - `src/host.rs`: Exact port of `web/src/world/rules/rulesHost.ts` (up to 8 mixed sets, timers, `30 Hz` ticks, `200 calls/s`, `8`-level cascade cap, `100`-line ring log, `stop`/`unload`/`list`/`friend_sets`, `rules` announcements).
  - `src/bridge.rs`: `AgentLink` protocol types + `tokio-tungstenite` WS client matching `agentLink.ts` and `tools/lobby-bridge/README.md` (14 ops, `1 MiB` notice drop, `4401`/`4409` non-retrying close codes, exponential backoff, loopback + explicit opt-in tailnet pairing parser, 48 kHz → 16 kHz mono 16-bit WAV speech clip encoder).
- **Wave 2 Integration:** Daemon `AgentLink` WS + PipeWire speech clip recorder (muting friend voice during hold), `xr-app` `TalkIndicator` + `CaptionPanel` + offscreen 4:3 `SceneCapture` (always `videos: &[]` and idle blank panels) with background JPEG encode (`3/s`), `AI & Rules` drawer Stop buttons.
- **Verification:** Tests mirroring `tableRules.test.ts` and `rulesHost.test.ts`, QuickJS watchdog/isolation/memory-cap tests, `08-orbit-script.json` script execution, bridge protocol tests; live run of all 8 `tools/lobby-bridge/examples/`.

### Milestone P6 — M4 Polish, Adaptive Share Quality, TURN & Full Worn Parity Verification
*Goal: Close remaining polish items and validate everything end-to-end on real hardware.*

- Host-minted ephemeral Cloudflare Realtime TURN credentials in `vr-lobby-net` (+ manual entry).
- `ShareGovernor` (`web/src/screen/shareQuality.ts`) in `vr-lobby-xr` for dynamic `screen_limits` step-down.
- VR Lobby Drawer UI for `vr-lobby-moonlight` host discovery, pairing PIN, app selection, and stream start/stop.
- Confirm Fallback Notice Board stays hidden during normal Frame ↔ Web sessions.
- Full worn acceptance matrix (Steam Frame ↔ Windows Chrome + Valve Index) at ≥72 fps (`app_cpu < 4 ms`, `gpu < 8 ms`, 0 steady-state dropped frames).

---

## 4. Parallel Execution Waves & Status

```text
Wave 1 (Parallel foundation crates — zero overlap with dirty xr-app/sidecar files)
 ├── P1-core: frame/crates/ui      (vr-lobby-ui)
 ├── P2-core: frame/crates/world   (vr-lobby-world)
 ├── P3-core: frame/crates/assets  (vr-lobby-assets)
 ├── P4-core: frame/crates/games   (vr-lobby-games)
 └── P5-core: frame/crates/rules   (vr-lobby-rules)
            │
            ▼
Wave 2 (Integration into vr-lobby-xr, vr-lobby-daemon, vr-lobby-voice, vr-lobby-net + P6 Polish)
```

| Workstream | Crate / Scope | Wave | Status | Verification |
|---|---|---|---|---|
| **P1-core** | `frame/crates/ui` (`vr-lobby-ui`) | 1 | Complete | `20/20` tests pass; `clippy --no-deps -D warnings` clean |
| **P2-core** | `frame/crates/world` (`vr-lobby-world`) | 1 | Complete | `22/22` tests pass; `clippy --no-deps -D warnings` clean |
| **P3-core** | `frame/crates/assets` (`vr-lobby-assets`) | 1 | Complete | `28/28` tests pass; `clippy --no-deps -D warnings` clean |
| **P4-core** | `frame/crates/games` (`vr-lobby-games`) | 1 | Complete | `24/24` tests pass; `clippy --no-deps -D warnings` clean |
| **P5-core** | `frame/crates/rules` (`vr-lobby-rules`) | 1 | Complete | `25/25` tests pass; `clippy --no-deps -D warnings` clean |
| **P1–P5 wiring** | `proto`, `voice`, `net`, `xr-app`, `daemon` | 2 | Complete (container-verified) | Wired across all 5 crates + audit fixes (`end_batch()`, `UnboundedSender` deadlock fix, `MAX_TEXTURE_SETS = 2048`, `DynamicTexture` double-free fix, `xr_disc_rx` `conn_id` guard, `0600` socket setup, `read_cache_file_safe`, `SoundDecodeQueue`, `ShutdownForGameLaunch` ordering, `?token=` log redaction, SPS/PPS NAL cache, `capture_and_enqueue` error reply). **215/215** workspace tests pass; `clippy -D warnings` clean; `--locked` release build passes (`GLIBC_2.39` daemon/update, `GLIBC_2.35` xr, zero `libssl.so`). Hardware tests pending. |
| **P6 (M4)** | TURN, `ShareGovernor`, Moonlight VR UI, worn matrix | 2 | Partial (container-verified) | Cloudflare Realtime TURN minting (`net/src/turn.rs`) and `ShareGovernor` (`xr-app/src/share_governor.rs`) wired & tested; Moonlight VR UI polish & worn 72 fps matrix pending real Steam Frame |
| **Wire-interop updates** | `2dd5253`/`e90095b`/`caefc1d`, `2b24b7a`, `3d210db`, `44936b5` | 2 | Complete (container-verified) | Live voice during `AgentTalk` + two-note chime + `world_talk` spatial peer earcon; remote dynamic-body prediction (`claim_touch`, `CLAIM_BACK_MS`, `yields`, substep-ahead shift); shared rule scripts (`world_script`/`world_script_end`/`rules-copy`, split-surrogate safe reassembly, separate `copies` namespace, `world.shared`/`world.home`); `PeerDisconnected` video-mid reset |
| **Wave 3 / P7** | ACP-hosted agent UI, two-drawer Wrist Menu, saved games, multi-agent chat | 3 | Not started | Follow-up milestone for upstream web features merged in `347bab0`..`524c36e` (see Section 5) |

### Wave 2 Audit & Verification Summary (2026-12-27)
- Verified in ARM64 Ubuntu 24.04 container (`vr-lobby-frame-dev:latest`, `rustc 1.101.0`, `glibc 2.39`): `215/215` workspace tests pass (`assets` 28, `avatar` 7, `capture` 5, `daemon` 6, `games` 24, `net` 15, `proto` 17, `rules` 30, `ui` 20, `update` 16, `voice` 8, `world` 26, `xr` 13), `clippy --all-targets -- -D warnings` clean, `cargo build --release --locked --workspace` passes.
- `readelf -d` / `objdump -T`: `vr-lobby-daemon` links only `libopus.so.0`, `libopenal.so.1`, `libpipewire-0.3.so.0`, and standard system libs (`max GLIBC_2.39`, zero `libssl.so`); `vr-lobby-xr` links only `libxcb*` and standard libs (`max GLIBC_2.35`); `vr-lobby-update` links only standard system libs (`max GLIBC_2.39`).
- **Not yet verified on real Steam Frame hardware:** worn visual review, live 72 fps frame pacing, live Frame↔Windows Chrome WebRTC + physics + shared script + game launch + asset transfer + `lobby-bridge` speech session.

---

## 5. Wave 3 / P7 — Subsequent Upstream Web Features

Features merged on `origin/main` (`b43edf3`..`524c36e`) beyond Wave 2's wire-interop scope:
- **ACP-hosted agent & self-authored VR UI panel** (`347bab0`, `4330d4b`, `925f890`, `26c4741`, `a5543a6`, `1b8ab82`, `524c36e`; [ACP-AGENT-UI.md](ACP-AGENT-UI.md), [protocol/agent-ui.md](../protocol/agent-ui.md)): declarative JSON `PanelDoc` renderer on `vr-lobby-ui::Canvas`, `ui_input`/`ui_screenshot`, permission modal + 400 ms `AskGuard`, player-only `auto_approve` + confirm, Keep/Undo snapshots, restart/resume/naming, forced asking mode, and queued busy requests (up to 20).
- **Compact two-drawer Wrist Menu & browser-saved games** (`7cf936f`, `7af17ef`): `960×560` main menu with sliding Games and Backgrounds drawers (`saved_game:0..5`, `rules_load.save`, `rules_unload.forget`).
- **Multi-agent selector & room chat log** (`d895cfc`, `524c36e`): agent list/names, `request.to`, `chat_history`, `chat`, naming the active agent.
- **Desktop helper bridge startup** (`6d95140`/`5ac6d6b`/`e78e556`): PC helper starts/stops the linked bridge (web/Windows helper; Frame daemon already manages `AgentLink` directly).
- **Modular speech & relay** (`7cc3da2`, `fb23167`, `a5543a6`): `--stt-module`, `stt-relay`, `stt-check` (works automatically with `vr-lobby-daemon` since transcription lives in `tools/lobby-bridge`).
