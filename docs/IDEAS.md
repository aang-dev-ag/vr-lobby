# vr-lobby — Ideas Backlog

*Created: 2026-12-28.*

Tracks candidate initiatives to **probe → plan → execute** (and potentially shelve). This document is distinct from confirmed v1 requirements ([REQUIREMENTS.md](../REQUIREMENTS.md)), the current v1 architecture ([ARCHITECTURE.md](ARCHITECTURE.md)), and dated platform history ([NOTES.md](../NOTES.md)).

> **Current focus (2026-12-29):** Stabilize `web/` first; native Rust Steam Frame client (`frame/`) work is on the back burner, and [Minimal Bridge](MINIMAL-BRIDGE-PLAN.md) (`IDEA-38`) is replacing `bridge/`, per [AGENTS.md](../AGENTS.md). Where an older entry plans new work in `bridge/` or `frame/`, this comes first.

---

## Lifecycle & Conventions

| Status | Meaning |
|---|---|
| `Idea` | Scoped candidate; needs initial research or feasibility checks before committing |
| `Probing` | Active technical spike, prototype, or benchmark underway |
| `Planned` | Dedicated design/migration doc written and ready to schedule |
| `In Progress` | Implementation started in the repository |
| `Shipped` | Completed, verified, and moved into core docs |
| `Parked` | Intentionally deferred or rejected (record why briefly) |

Each entry captures: **Status**, **Scope**, **Proposed Goal** (rephrased for clarity), **Current State & Links**, **Research Notes & Constraints**, and **Probes & Planning Questions**.

---

## Index

| ID | Priority | Title | Status | Primary Scope | Linked Plan / Doc |
|---|---|---|---|---|---|
| `IDEA-01` | `TBD` | Full native Moonlight/Sunshine/Apollo integration (video, input control, multi-device cross-share & native permissions) | `In Progress` | `sidecars/moonlight/`, `frame/`, `bridge/`, `web/`, `protocol/` | [sidecars/moonlight/README.md](../sidecars/moonlight/README.md), [SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md) |
| `IDEA-02` | `TBD` | Clean-sheet Rust lobby bridge v2 (user-space tray app, unified remote endpoint, streaming STT & video forwarder) | `Parked` | `bridge/`, `tools/desktop-agent/`, `sidecars/moonlight/`, `frame/`, `web/` | [RUST-LOBBY-BRIDGE-PLAN.md](RUST-LOBBY-BRIDGE-PLAN.md), [2026-12-28-idea02-windows-probes.md](probes/2026-12-28-idea02-windows-probes.md) |
| `IDEA-03` | `TBD` | Game engine, multiplayer netcode & physics architecture review / redesign (Bevy, Fyrox, Lightyear, GGRS + Matchbox) | `Idea` | `frame/`, `web/`, `protocol/world.md` | [WORLD-PHYSICS.md](WORLD-PHYSICS.md) |
| `IDEA-04` | `TBD` | Full architecture review, hygiene & maintenance plan (defences against code sprawl & anti-patterns) | `In Progress` | Whole repo (`web/`, `frame/`, `tools/`, `sidecars/`, `protocol/`, `.github/`, `docs/`) | [agent-world.md](../agents/memory/agent-world.md) |
| `IDEA-05` | `TBD` | Release and auto-update of the Rust binaries (Minimal Bridge; Steam Frame parked) | `In Progress` | `minimal-bridge-tray/`, `.github/workflows/release-minimal-bridge.yml`, `frame/crates/update/` | [Tray icon and updates](../minimal-bridge/README.md#tray-icon-and-updates) |
| `IDEA-06` | `TBD` | Configuration engine & pluggable feature flags (realtime VR wrist config, P2P sync protocol & static bridge config) | `Idea` | `protocol/`, `web/`, `frame/`, `bridge/` | [config.rs](../bridge/crates/vr-lobby-bridge/src/config.rs), [wristMenu.ts](../web/src/xr/wristMenu.ts) |
| `IDEA-07` | `TBD` | ACP agent as T3 Code MCP orchestrator (self-evolution coding harness for `vr-lobby`) | `In Progress` | `bridge/`, `docs/ACP-AGENT-UI.md`, `IDEA-06` | [ACP-AGENT-UI.md](ACP-AGENT-UI.md) |
| `IDEA-08` | `TBD` | Core vs. pluggable architecture split (hardened hangout core + fault-isolated feature plugins) | `Idea` | `protocol/`, `web/`, `frame/`, `bridge/` | [protocol/README.md](../protocol/README.md), [hotUpdate.ts](../web/src/live/hotUpdate.ts) |
| `IDEA-09` | **`P0 (Highest)`** | Install & run `kunchenguid/vision` skill to establish `VISION.md` (shared session) | `In Progress` | Repo skills, `VISION.md`, `AGENTS.md` | [kunchenguid/vision](https://github.com/kunchenguid/vision) |
| `IDEA-10` | `TBD` | `kunchenguid/lavish-axi` presentation layer & shared interactive VR HTML review board | `Idea` | Repo skills, `AGENTS.md`, `bridge/`, `web/`, `frame/`, `protocol/` | [kunchenguid/lavish-axi](https://github.com/kunchenguid/lavish-axi), [chatWindow.ts](../web/src/world/chatWindow.ts) |
| `IDEA-11` | `TBD` | `kunchenguid/chrome-devtools-axi` skill & live Chrome DevTools wiring for agent debugging | `Idea` | Repo skills, `AGENTS.md`, `web/`, Windows VR Chrome setup | [kunchenguid/chrome-devtools-axi](https://github.com/kunchenguid/chrome-devtools-axi) |
| `IDEA-12` | `TBD` | Universal context-aware VR speech-to-text (targeted dictation, drag-select voice editing & clear) | `In Progress` | `web/src/audio/`, `web/src/world/`, `web/src/scene/`, `frame/`, `bridge/` | [clipRecorder.ts](../web/src/audio/clipRecorder.ts), [agentLink.ts](../web/src/world/agentLink.ts) |
| `IDEA-13` | `TBD` | Voice-driven shared-desktop control via `walidboulanouar/freefall` (instant commands & fast model) | `Idea` | `bridge/`, `web/`, `frame/`, `IDEA-01`, `IDEA-12` | [walidboulanouar/freefall](https://github.com/walidboulanouar/freefall) |
| `IDEA-14` | `TBD` | Shared cinema / living room mode (synchronized video streaming with DRM playback) | `Idea` | `web/`, `frame/`, `protocol/`, `bridge/`, `IDEA-01`, `IDEA-08` | [SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md) |
| `IDEA-15` | `Contingent` | Self-hosted ephemeral GitHub Actions runners via `kunchenguid/runner-up` (if Actions limits hit) | `Parked` | `.github/workflows/`, local Mac/Windows/Linux CI hosts | [kunchenguid/runner-up](https://github.com/kunchenguid/runner-up), [release-bridge.yml](../.github/workflows/release-bridge.yml) |
| `IDEA-16` | `TBD` | Migrate ideas/tasks backlog to structured `kunchenguid/tasks-axi` CLI + skill | `Idea` | `docs/IDEAS.md` → `backlog.md`, repo skills, `AGENTS.md`, `IDEA-07` | [kunchenguid/tasks-axi](https://github.com/kunchenguid/tasks-axi) |
| `IDEA-17` | `TBD` | Forward Steam Frame eye tracking (gaze & hardware blinks) into the `web/` client | `Idea` | `web/src/avatar/`, `bridge/`, Steam Frame helper/OSC | [06-avatars-and-speech-facial-animation.md](research/06-avatars-and-speech-facial-animation.md), [minimalBustRenderer.ts](../web/src/avatar/minimalBustRenderer.ts) |
| `IDEA-18` | `TBD` | "Reuse before reinventing" rule & curated pluggable library catalog (e.g. `storytold/craft-libs`) | `Idea` | `AGENTS.md`, `VISION.md`, `web/`, `bridge/`, `frame/` | [storytold/craft-libs](https://github.com/storytold/craft-libs) |
| `IDEA-19` | `TBD` | Stronger OS-level agent sandboxing & cloud/WSL2 runners via `strands-agents/box` (T3 Code + Claude sub) | `Idea` | `bridge/`, remote Linux/WSL2 runners, `IDEA-06`, `IDEA-07` | [strands-agents/box](https://github.com/strands-agents/box/blob/main/docs/cli/how-box-works.md), [isolation.rs](../bridge/crates/vr-lobby-bridge/src/acp/isolation.rs) |
| `IDEA-20` | `TBD` | Provision dedicated high-spec machine as sandboxed agent runner, CI runner & shared compute host | `Idea` | Infrastructure (external host), `IDEA-15`, `IDEA-19`, `IDEA-02` | [runner-up](https://github.com/kunchenguid/runner-up), [strands-agents/box](https://github.com/strands-agents/box) |
| `IDEA-21` | `Contingent` | Agent-managed Tailscale IaC backbone (personal accounts, shared machines/services, ACL grants) | `Idea` | External private infra repo, `IDEA-20`, `IDEA-19`, `IDEA-02`, `IDEA-01` | Private infra repo (TBD); pairs with `IDEA-20` |
| `IDEA-22` | `TBD` | Standard, agent-friendly framework for spawned VR objects & windows (composable primitives, 2D content surfaces) | `In Progress` *(first slice built; not yet tried in a headset)* | `web/`, `frame/`, `protocol/`, `bridge/` | [COMMON-UI.md](COMMON-UI.md), [agent-ui.md](../protocol/agent-ui.md) |
| `IDEA-23` | `TBD` | See a private, shared ideas repo inside the lobby (agent-edited, no screen share) | `In Progress` | `bridge/`, `web/`, `protocol/` | [bridge README](../bridge/README.md), [chatWindow.ts](../web/src/world/chatWindow.ts) |
| `IDEA-24` | `TBD` | Puppets / NPCs as small robots: own neural network for movement, LLM for high-level actions | `Idea` | `web/`, `protocol/world.md`, `bridge/`, `IDEA-03` | [WORLD-PHYSICS.md](WORLD-PHYSICS.md), [AGENT-WORLD.md](AGENT-WORLD.md) |
| `IDEA-25` | `TBD` | Puppets and embodied agents: heads in the room that agents and scripts move, a body for every agent, chosen to talk to by facing it, hands, games playable by agents, agent against agent | `In Progress` *(all five steps built; not yet tried in a headset)* | `web/src/world/`, `bridge/`, `protocol/world.md` | [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md) |
| `IDEA-26` | `TBD` | Puppet thought bubbles: the attached session's thinking and activity shown live above the puppet's head, under its name | `Idea` | `web/src/world/`, `bridge/`, `protocol/world.md`, `IDEA-25` | [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md) |
| `IDEA-27` | `TBD` | Slap a puppet on the head to pause what it is saying aloud for both players, and resume it later | `Idea` | `web/src/world/`, `web/src/xr/`, `web/src/main.ts`, `protocol/world.md` | [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md) |
| `IDEA-28` | `TBD` | Talk to each other's agents: say or type to the friend's agent, give it tasks and hear back | `In Progress` | `web/src/world/`, `web/src/protocol/`, `web/src/main.ts`, `protocol/`, `bridge/`, `IDEA-25` | [bridge-v2.md](../protocol/bridge-v2.md), [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md) |
| `IDEA-29` | `TBD` | Saved places for puppets: send an agent's body back to a spot such as "next to my screen" from the wrist menu | `Idea` | `web/src/world/`, `web/src/xr/`, `web/src/main.ts`, `IDEA-25` | [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md) |
| `IDEA-30` | `TBD` | Replay a proud shot in the redneck golf game (`rgolf`) as a ghost for both players | `Idea` | `rgolf` saved game (rule script), `web/src/world/rules/` if made general | [AGENT-WORLD.md §8](AGENT-WORLD.md) |
| `IDEA-31` | `TBD` | Puppet voices follow your gaze: full when you look towards the puppet, quiet when you look away | `In Progress` | `web/src/world/agentVoice.ts`, `web/src/main.ts` | [EMBODIED-AGENTS.md §5](EMBODIED-AGENTS.md) |
| `IDEA-32` | `TBD` | In-room change board: after a live update, show both players what changed, when, what to try and who pushed it | `In Progress` | `web/vite.config.ts`, `web/src/live/`, `web/src/world/`, `.github/workflows/deploy-pages.yml` | [board.ts](../web/src/changes/board.ts) |
| `IDEA-33` | `TBD` | Tell the player when T3 Code threads the lobby agent started have finished, and talk over what next | `In Progress` | `bridge/`, T3 Code MCP tools, `IDEA-07` | [ACP-AGENT-UI.md](ACP-AGENT-UI.md) |
| `IDEA-34` | `TBD` | Remove the desktop helper's mouse forwarding for the shared browser screen, now that Moonlight control works | `Idea` | `tools/desktop-agent/`, `web/src/screen/`, `web/src/main.ts`, `IDEA-01` | [desktop-agent README](../tools/desktop-agent/README.md), [bridge video](../bridge/README.md#video) |
| `IDEA-35` | `TBD` | Portals that let the players step into other rooms | `Idea` | `web/`, `protocol/`, `IDEA-03` | [AGENT-WORLD.md](AGENT-WORLD.md) |
| `IDEA-36` | `TBD` | Send a forwarded screen to the friend without encoding it a second time | `Idea` | `web/`, `bridge/`, `protocol/`, `IDEA-01` | [bridge video](../bridge/README.md#video), [screen-share-cost.md](../agents/memory/screen-share-cost.md) |
| `IDEA-37` | `TBD` | Edit what was said by voice ("scratch that"); the current speech API cannot do it | `Idea` | `web/`, `bridge/` | — |
| `IDEA-38` | `TBD` | Finish the move to Minimal Bridge and retire `bridge/` | `In Progress` | `minimal-bridge/`, `minimal-bridge-tray/`, `web/src/minimalBridge/`, `bridge/` | [MINIMAL-BRIDGE-PLAN.md](MINIMAL-BRIDGE-PLAN.md) |
| `IDEA-39` | `TBD` | Headset and two-player check of what is built but not seen in a headset | `Idea` | `web/`, `agents/memory/` | [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md), [COMMON-UI.md](COMMON-UI.md) |
| `IDEA-40` | `TBD` | Trigger word for personas: look at one and say its name, no push-to-talk | `Idea` | `web/`, `minimal-bridge/`, `IDEA-12` | — |
| `IDEA-41` | `TBD` | VR physics game arena for AIs: each AI scripts a team of puppets and plays another AI (e.g. six-a-side soccer) | `Idea` | `web/`, puppets, script sandbox | [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md), [WORLD-PHYSICS.md](WORLD-PHYSICS.md) |

---

## Backlog Entries

### `IDEA-01` — Full Native Moonlight / Sunshine / Apollo Integration (Video, Input Control, Multi-Device Cross-Share & Native Permissions)

- **Status:** `In Progress` *(2026-12-30: forwarded screens with mouse control, and typing by dictation where the Apollo device has Keyboard Input, are in the lobby (`IDEA-12`); still open: a full keyboard, cross-player control, screen audio)*
- **Scope:** `sidecars/moonlight/`, `frame/`, `bridge/` (see `IDEA-02`), `web/`, `protocol/`
- **Proposed Goal:** Replace ad-hoc desktop sharing and custom PowerShell mouse forwarding ([desktop-agent.ps1](../tools/desktop-agent/desktop-agent.ps1)) with full native Moonlight/Sunshine/Apollo integration supporting bidirectional video and input control (mouse, keyboard, scroll, touch/gamepad), simultaneous multi-device sharing per player, cross-player control of shared desktops in VR, and host-enforced native permissions.
- **Current State & Links:**
  - [sidecars/moonlight/README.md](../sidecars/moonlight/README.md) (`vr-lobby-moonlight`, GPL-3.0-or-later standalone workspace pinning `moonlight-common-rust` + vendored `moonlight-common-proto` idle-frame patch) already implements `info`, `pair`, `apps`, `stream`, `cancel`, `0600` certs, and zero-transcode H.264 Annex-B video-only Unix socket IPC ([ipc.rs](../sidecars/moonlight/src/ipc.rs)) into `vr-lobby-daemon` (hardware-verified on Steam Frame against Apollo `7.1.431.-1`).
  - Windows desktop control currently lives in [tools/desktop-agent/README.md](../tools/desktop-agent/README.md) (own screen only; friend screens are view-only).
  - Shared-screen audio architecture is drafted in [SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md).
- **Research Notes & Constraints:**
  - **Input packets already exist in our vendored crate:** [input_batcher.rs](../sidecars/moonlight/vendor/moonlight-common-proto/src/stream/control/input_batcher.rs) already implements `ClientInputEvent` / `ControlPacket` for `MouseMoveAbsolute`, `MouseMoveRelative`, `MouseButton`, `MouseScrollVertical`, `MouseScrollHorizontal`, `Keyboard`, and `Touch`. Wiring these through `DaemonToSidecar` IPC avoids reinventing OS input injection.
  - **Permissions layer nuance (Sunshine vs. Apollo):** Stock **Sunshine** only exposes global input toggles (`mouse`/`keyboard` applied to all clients). **Apollo** adds per-client identities, granular per-device permissions (the first paired client gets full control; secondary clients default to view/list-apps only, with per-client toggles for mouse, keyboard, gamepad, launch apps, clipboard, and touch/pen), and SudoVDA virtual displays. Treat Apollo's per-client permission model as the reference capability and handle stock Sunshine safely (explicit fallback/warning).
  - **Multi-device & multi-client cursor collision:** `moonlight-common-rust` is Sans-IO, enabling multiple simultaneous Moonlight client sessions in one process (e.g., a player sharing a desktop + laptop + handheld). However, standard Windows/Linux desktops merge all inputs onto a single OS cursor and focus, so simultaneous remote inputs collide unless arbitrated (floor control / explicit control handoff) or isolated onto separate sessions/virtual displays.
  - **GPL-3.0 licensing & cross-platform IPC:** Keep `moonlight-common-rust` isolated inside the out-of-process `vr-lobby-moonlight` sidecar so MIT crates (`frame/`, `bridge/`) stay GPL-free. Extend [ipc.rs](../sidecars/moonlight/src/ipc.rs) beyond Unix sockets (Named Pipes or loopback TCP on Windows) so Windows clients/bridges can drive it too.
- **Probes & Planning Questions:**
  1. Prototype `ControlPacket` mouse/scroll/keyboard injection from `vr-lobby-moonlight` against both Apollo (including SudoVDA virtual display) and stock Sunshine, mapping VR ray UVs to absolute coordinates.
  2. Probe cross-player control topology: **(A) direct per-player Moonlight pairing to Apollo** (native per-client permissions; requires reachability e.g. Tailnet; check simultaneous dual-client stream support) vs. **(B) owner-brokered forwarding** (owner's `vr-lobby-moonlight`/bridge fans out H.264 over WebRTC and arbitrates/forwards authorized remote input packets with floor control).
  3. Evaluate coupling Moonlight Opus audio with [SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md), and verify Windows builds/packaging of `vr-lobby-moonlight.exe`.

---

### `IDEA-02` — Rust Rewrite of Lobby Bridge as a User-Space Tray App & Cross-Machine Video Stream Forwarder

- **Status:** `Parked` *(2026-12-30: superseded by `IDEA-38`. `bridge/` was built and released and the Node bridge removed; it now takes only urgent fixes and compatibility work per [AGENTS.md](../AGENTS.md), so what was left to verify here is not planned)*
- **Scope:** `bridge/`, `tools/desktop-agent/` (bridge launcher retired), `sidecars/moonlight/`, `frame/`, `web/`
- **Proposed Goal:** Replace the deprecated, removed Node.js bridge (`tools/lobby-bridge/`) and its ad-hoc relays with a **clean-sheet, standards-based Rust v2 backbone** (`vr-lobby-bridge`, plus Windows GUI launcher `vr-lobby-bridge-tray.exe`) serving two first-class roles from **one binary**: (1) a **user-space always-on VR Node with system tray** on Windows/Linux/Steam Frame (with **Open Config File**, **Reload Config**, self-update, and cross-machine video stream forwarding via out-of-process `vr-lobby-moonlight`), and (2) a **unified Remote Endpoint** (`vr-lobby-bridge endpoint`) on a MacBook, Linux workstation, or dedicated compute host (`IDEA-20`) forwarding local ACP agents, streaming STT, and optional video over one port with zero hardcoded DHCP IPs. **No backwards compatibility with Node wire formats, `acp-relay`, `stt-relay`, `config.json`, or `VRLobbyHelper` `bridge.json` is kept.**
- **Current State & Links:**
  - Clean-sheet v2 architecture and M0–M7 build plan: [RUST-LOBBY-BRIDGE-PLAN.md](RUST-LOBBY-BRIDGE-PLAN.md) (generated `/v2/page` schema, `yamux` + `AcpHttpServer`, pure-MCP `ui_*` authoring, Deepgram `/v1/listen` streaming STT, unified `endpoint` mode, Windows tray, `vr-lobby-updater`, video forwarder, and 12-item review of retired experimental conflicts).
  - Windows 11 probe evidence (2026-12-28): [2026-12-28-idea02-windows-probes.md](probes/2026-12-28-idea02-windows-probes.md).
- **Research & Probe Outcomes (2026-12-28):**
  1. **ACP Ecosystem & Remote Transport (settled):** No off-the-shelf Rust remote ACP relay exists that supports multi-agent serving + reverse MCP tunneling for today's agents (`sacp` is deprecated/merged; `craft-agent` is non-ACP; `agent-client-protocol-polyfill` enforces stateless MCP `2026-07-28`, rejecting older MCP versions with `-32022` and stdio-only agents like `pi-acp`, with a `1 MiB` cap). Adopt official **`agent-client-protocol 5.10.0`** + **`agent-client-protocol-http 5.10.0`** (`/agents/{id}/acp`) + **`rmcp 3.17.0`** + **`yamux 0.14.1`** over WS (`/bridge`: Stream 0 = ACP `ByteStreams`, Reverse Streams 1..N = MCP HTTP/TCP). Move Agent UI authoring to **pure-MCP `ui_*` tools**, eliminating `syncTree`, `pathMap`, `fs.watch`, `sync_flush`, and remote disk write auto-approvals.
  2. **Streaming STT Standards & Crates (settled):** Adopt **Deepgram Streaming WS (`/v1/listen`)** as the canonical streaming wire protocol (raw 16 kHz binary PCM16, replaceable `is_final: false` partials, `Finalize` PTT semantics, browser subprotocol auth), completely decoupled from `/v2/page` for `IDEA-12` live dictation/editing. Support 4 standard upstream adapters (`deepgram`, `openai-realtime` w/ `ga`/`beta`/`vllm` + 16→24 kHz resample, `openai-batch` w/ transparent 30 s buffering, and `wyoming 0.2.1`) plus `cmd` fallback; keep ML runtimes out of core `vr-lobby-bridge` (optional standalone `vr-lobby-stt` sidecar via `parakeet-rs` / `sherpa-onnx 2.0.4`).
  3. **MacBook ↔ Windows Endpoint Audit (settled):** Replaces two separate Node `launchd` services running out of a dev git tree (hardcoded DHCP IPs, plaintext tokens in configs/plists/logs, brittle raw `OPENCODE_CONFIG_CONTENT` overrides) with **one `vr-lobby-bridge endpoint` binary, one `config.toml`, one port (`47820`), one `launchd`/`systemd --user` service** using mDNS/Bonjour (`_vr-lobby-endpoint._tcp.local.`) + MagicDNS + OS Keychain (`keyring 4.2.0`) + never-log-tokens + first-class `[[agents.extra_mcp]]` merging (supporting local T3 Code MCP, `IDEA-07`) + optional macOS menu-bar tray.
  4. **Windows 11 Tray, OS, `vr-lobby-moonlight` & Video Probes:** All passed — see [2026-12-28-idea02-windows-probes.md](probes/2026-12-28-idea02-windows-probes.md):
     - Pure Win32 `tray-icon 0.29` + `muda 0.22` (no `winit`), sibling `vr-lobby-bridge-tray.exe` (`windows_subsystem = "windows"`), `CreateMutexW`, `HKCU\Run`, `AssocQueryStringW` (→ `notepad.exe` fallback), Job Objects (`16 ms` graceful / `4 ms` crash reap), locked-`.exe` self-update (`vr-lobby-updater`), CredMan/DPAPI zero-UAC, and Windows `std::fs::hard_link` fix for OpenCode `auth.json` (`symlink_file` fails with `ERROR_PRIVILEGE_NOT_HELD (1314)` when Developer Mode is off).
     - `sidecars/moonlight/` compiles on `x86_64-pc-windows-msvc` once `tokio::net::UnixStream` is gated on `cfg(unix)` (`libc` scoped to Unix) and queried live Apollo `7.1.431.-1`; add Windows Named Pipe IPC.
     - `str0m 0.26` ICE-Lite loopback WebRTC decoded `1080p60` Baseline & High Profile (`0.42–0.49 ms`, `0` drops; `2×` streams `0.68–0.77 ms`, `0` drops; `1/1` PLI recovery; `playoutDelayHint = 0` cut 2× JB `60 → 34–36 ms`). Multi-slice H.264 requires `first_mb_in_slice == 0` AU grouping; untuned browser re-share costs `12–13 ms/frame` encode (`480×270`/`640×360`). WebCodecs WS fallback decoded `120/120` HW frames (`0.41–0.44 ms`, `13–15 ms` first frame).
- **Probes & Planning Questions:**
  1. ~~Prototype Windows 11 tray shell, OS integration, Job Objects, self-update, secrets, and `auth.json` links.~~ **Done (2026-12-28).**
  2. ~~Prototype `vr-lobby-moonlight` Windows build + `str0m` vs. WebCodecs WS in Chrome `159`.~~ **Done (2026-12-28).**
  3. ~~Research existing Rust ACP bridge/proxy crates, standard streaming STT protocols/crates, and live MacBook ↔ Windows endpoint topology.~~ **Done (2026-12-28).**
  4. ~~Redesign [RUST-LOBBY-BRIDGE-PLAN.md](RUST-LOBBY-BRIDGE-PLAN.md) as clean-sheet v2 backbone (M0–M7, zero Node compat).~~ **Done (2026-12-28).**
  5. **Remaining before M7 cutover:** decide permanent `examples/` path (`D16`: `bridge/examples/` vs. `protocol/examples/`) and verify live `vr-lobby-moonlight.exe` → Named Pipe → `vr-lobby-bridge` → Chrome `web/` WebXR playback in M6.

---

### `IDEA-03` — Game Engine, Multiplayer Netcode & Physics Architecture Review / Redesign (Bevy, Fyrox, Lightyear, GGRS + Matchbox)

- **Status:** `Idea` *(needs breadth/depth research & hardware performance probes)*
- **Scope:** `frame/`, `web/`, `protocol/world.md`
- **Proposed Goal:** Conduct a structured architectural review and benchmark-driven evaluation of replacing or unifying `vr-lobby`'s custom scene/physics/sync stack with established Rust game-engine, physics, and multiplayer netcode ecosystems (e.g., Bevy, Fyrox, Rapier/Avian, Lightyear, GGRS + Matchbox) — deciding whether to redesign only the shared simulation/physics/netcode core or adopt a full engine for native/cross-platform clients.
- **Current State & Links:**
  - Two separate hand-rolled client engines: TypeScript + Three.js ([lobbyScene.ts](../web/src/scene/lobbyScene.ts)) and custom Rust `openxrs` + `ash` Vulkan ([vk_renderer.rs](../frame/crates/xr-app/src/vk_renderer.rs), measured at `0.65 ms` worn app CPU / `3.61 ms` app GPU @ 72 Hz `1728×1728` 4× MSAA on Steam Frame per [project-state.md](../agents/memory/project-state.md)).
  - Current Agent World physics ([WORLD-PHYSICS.md](WORLD-PHYSICS.md), [runtime.rs](../frame/crates/world/src/runtime.rs), [protocol/world.md](../protocol/world.md)): hot-swappable `none` / `simple` / `rapier` (`@dimforge/rapier3d-compat` ~4.3 MB WASM on web, `rapier3d` native on Frame) with owner-authoritative 30 Hz `world-state` and receiver-side dynamic prediction — untested under real WAN latency or mixed-owner stacks, with known edge cases on 300 ms ownership handover and near-equal-speed contact disagreements.
- **Research Notes & Constraints:**
  - **Fyrox:** Mature Unity/Godot-style scene graph and editor for desktop/WASM, **but lacks native OpenXR and WebXR support** (no built-in stereoscopic XR rendering pipeline or VR controller tracking). Unlikely to fit VR rendering without heavy custom work.
  - **Bevy (`0.16`–`0.18`+):** Strong modular ECS with active community native OpenXR (**`bevy_mod_xr` / `bevy_mod_openxr`**), **but WebXR (`wasm32`) support lags significantly** (no mature turnkey `bevy_mod_webxr` tracking current Bevy). Also requires probing GPU/CPU overhead on Snapdragon 8 Gen 3 / Adreno 750 and zero-copy V4L2 `iris` DMA-BUF import via `wgpu-hal`/Vulkan interop against our current `0.65 ms` CPU / `3.61 ms` GPU custom Vulkan baseline.
  - **Physics (`Rapier` vs. `Avian`):** Rapier is battle-tested and already integrated in both clients (supports `enhanced-determinism`); **Avian** (`avian3d`, formerly `bevy_xpbd`) is Bevy-native ECS physics with deterministic parallel constraint solving, making ECS state snapshotting/rollback cleaner if Bevy is chosen.
  - **Netcode (`Lightyear` vs. `GGRS + Matchbox`):**
    - **Lightyear** (Bevy): host/server-authoritative state replication, client prediction, reconciliation, interpolation, transport-agnostic (UDP, WebTransport/WebRTC via `aeronet`), integrates with Avian/Rapier. Fits `vr-lobby`'s host-anchored rooms, dynamic agent-spawned entities, and variable player count well without requiring bit-exact cross-ISA determinism.
    - **GGRS + Matchbox:** P2P GGPO rollback over WebRTC (`matchbox_socket` works native + WASM). Great for tight arcade/competitive mini-games, **but demands strict cross-platform determinism** across `aarch64` (Frame) ↔ `x86_64` (Windows) ↔ `wasm32` (browser) — fragile with 3D rigid-body physics and agent-authored scripts.
  - **Critical scope split to evaluate first:** Compare **(1) Shared headless Rust sim/physics/netcode crate** (compiled natively for `frame/` and to WASM for `web/`, keeping custom Vulkan + Three.js XR renderers and zero-copy video pipelines intact) vs. **(2) Replacing `frame/`'s renderer with Bevy + `bevy_mod_openxr`** vs. **(3) Full unified engine**.
- **Probes & Planning Questions:**
  1. **Steam Frame XR benchmark:** Minimal Bevy + `bevy_mod_openxr` + Avian/Rapier app on Steam Frame (`1728×1728` multiview 4× MSAA @ 72 Hz) measuring CPU/GPU frame time, memory/binary size, and `wgpu-hal` Vulkan external-memory DMA-BUF import for `iris` video decode.
  2. **Cross-platform determinism probe:** Verify whether `rapier3d` (`enhanced-determinism`) or `avian3d` produces identical simulation hashes across `aarch64-linux`, `x86_64-windows`, and `wasm32-unknown-unknown` under 3D stacks and throws.
  3. **Netcode latency probe:** Compare current owner-authoritative prediction vs. Lightyear (host-authoritative prediction/reconciliation) vs. GGRS rollback under simulated 40–120 ms RTT + 1–3% packet loss for throwing, catching, and mixed-owner stacks.
  4. **Scope & migration matrix:** Produce a decision doc evaluating effort, VR performance budget, WebXR compatibility, and Agent World script interoperability ([protocol/world.md](../protocol/world.md)) before committing.

---

### `IDEA-04` — Full Architecture Review, Hygiene & Maintenance Plan (Defences Against Code Sprawl & Anti-Patterns)

- **Status:** `In Progress` *(2026-12-30: CI, linting, dependency checks and file length limits are in; [main.ts](../web/src/main.ts) is being split as it is edited, 3,988 lines with a lint limit of 3,386 that skips blank and comment lines; [lobbyScene.ts](../web/src/scene/lobbyScene.ts) is down to 770. The metrics and missing gates below are as found on 2026-12-28)*
- **Scope:** Whole repository (`web/`, `frame/`, `tools/`, `sidecars/`, `protocol/`, `.github/`, `docs/`)
- **Proposed Goal:** Perform a full architecture and code-health audit across the monorepo, refactor growing monoliths into clear module boundaries, eliminate manual cross-language protocol drift, and put automated CI defences in place so rapid agent-assisted development cannot accumulate code sprawl or anti-patterns.
- **Current State & Repo Metrics (measured 2026-12-28):**
  - Rapid expansion has brought source code to **~124,776 LOC** across `web/src`, `frame/crates`, `tools/`, and `sidecars/moonlight/src`.
  - **Oversized orchestration / god files already present:** [web/src/main.ts](../web/src/main.ts) (`3,830` LOC), [frame/crates/xr-app/src/main.rs](../frame/crates/xr-app/src/main.rs) (`2,801` LOC), [frame/crates/rules/src/host.rs](../frame/crates/rules/src/host.rs) (`2,487` LOC), [frame/crates/xr-app/src/vk_renderer.rs](../frame/crates/xr-app/src/vk_renderer.rs) (`2,460` LOC), [frame/crates/net/src/webrtc.rs](../frame/crates/net/src/webrtc.rs) (`1,901` LOC), [frame/crates/daemon/src/main.rs](../frame/crates/daemon/src/main.rs) (`1,890` LOC), [web/src/scene/lobbyScene.ts](../web/src/scene/lobbyScene.ts) (`1,881` LOC), [tools/desktop-agent/desktop-agent.ps1](../tools/desktop-agent/desktop-agent.ps1) (`1,472` LOC).
  - **Manual cross-language duplication:** [agent-world.md](../agents/memory/agent-world.md) tracks 7 sets of manually duplicated schemas/limits across TS, JS, and Rust — 3 of which currently have zero automated parity checks.
  - **Missing CI & static-analysis gates:** `web/package.json` runs only `vitest` and `tsc --noEmit` (no ESLint/Biome linter, no module-boundary enforcement); `.github/workflows/` only has `deploy-pages.yml` and tag-triggered `release-frame.yml` (no PR/push CI checking `frame/`, `sidecars/moonlight/`, or `tools/lobby-bridge/`).
  - **Doc/status drift:** [README.md](../README.md), [ARCHITECTURE.md](ARCHITECTURE.md), and [ACP-AGENT-UI.md](ACP-AGENT-UI.md) have minor status lags behind [project-state.md](../agents/memory/project-state.md).
- **Proposed Defence Layers:**
  1. **Monolith decomposition (concrete TS scope now; Rust `frame/` deferred — see below):** Break oversized "composition + state + logic" files into thin composition roots plus cohesive feature modules with explicit, typed interfaces.
  2. **Single source of truth for contracts:** Generate or schema-test shared constants/wire types directly from [schema.json](../protocol/schema.json) and [agent-ui-vectors.json](../protocol/agent-ui-vectors.json) across TS and Rust (closing the 3 unchecked duplication gaps).
  3. **Automated CI guardrails:**
     - Unified PR/push GitHub Actions CI covering `web/`, `frame/`, `sidecars/moonlight/`, and `tools/lobby-bridge/` (and future `bridge/`).
     - TS/JS linting & architectural rules: Biome or ESLint with `max-lines` / complexity ratchets (preventing oversized files from growing further) + `dependency-cruiser` (enforcing layer boundaries, e.g., `web/` never imports `tools/`, avatar/physics stay behind subsystem interfaces).
     - Rust hygiene: workspace `clippy` thresholds (`too_many_lines`, `cognitive_complexity`), `cargo-deny` (automated license gate proving GPL-3.0 never leaks out of `sidecars/moonlight/` into MIT crates), and unused-dependency checks (`cargo-machete`).
  4. **Living architecture hygiene:** Lightweight ADRs for major design pivots + scheduled doc-sync checks (`README.md`, `AGENTS.md`, `agents/memory/`).
- **Concrete Monolith Decomposition Scope:**
  - **Active target — TypeScript (`web/`):**
    - **[web/src/main.ts](../web/src/main.ts)** (`3,830` LOC; `mountApp()` spans ~`3,546` lines with `78` closure-captured `let` variables and ~`70` DOM handles) → thin composition root (~`250` LOC) + cohesive domain controllers, each owning its state, `dispose()`, and `AppHandoff` slice:
      - `app/sessionController.ts` — permanent `tailcat` invite link, auto-reconnect, `RTCPeerConnection`, TURN settings, nickname/layout/backdrop sync
      - `app/voiceController.ts` — `SpatialVoiceEngine`, `GameVoice` handoff, mute/resume state, RMS meter
      - `app/screenController.ts` — `getDisplayMedia`, `ShareGovernor`, `DesktopAgentClient` (clean seam for Moonlight `IDEA-01` and feature flags `IDEA-06`)
      - `app/gameShelfController.ts` — `GameDesk`, `ConsoleFlow`, Steam library approval drawer, cover-art sync, launch rules
      - `app/worldController.ts` — `WorldStore`, `WorldRuntime`, `AssetCache`/`AssetTransfer`, `RulesHost`, `SavedGames`
      - `app/aiAgentController.ts` — `AgentLink`, ACP sessions/providers, `ChatWindows` + `FriendChatWindows`, `AgentPanel`, push-to-talk speech, captions (prepares for `IDEA-02` and `IDEA-07`)
      - `app/wristState.ts` — pure aggregator producing `MenuState` from controller snapshots for straightforward unit testing
    - **[web/src/scene/lobbyScene.ts](../web/src/scene/lobbyScene.ts)** (`1,881` LOC) → extract `scene/xrSessionManager.ts` (WebXR entry/adopt/end, eye resolution, `XRQuadLayer`/`XRCylinderLayer`), `scene/xrInputController.ts` (25-joint hands, pointer/laser hit-testing, locomotion, talk button, wrist menu aim), and `scene/flatInputController.ts` (mouse look, WASD/QE, flatscreen raycasts), leaving `lobbyScene.ts` focused on the Three.js scene graph, seats, avatars, screens, and render loop.
    - **Execution approach & guardrails:** Use strangler extraction (one feature seam per PR, adding focused controller unit tests and lowering the CI `max-lines` ratchet cap after each extraction). Prefer plain TS factories/classes with explicit typed wiring — no heavy DI framework, no 10-line file fragmentation, and no big-bang rewrite. Prioritize `screenController.ts` and `aiAgentController.ts` (or `gameShelfController.ts` as the lowest-risk pilot) to directly unblock `IDEA-01`, `IDEA-02`, `IDEA-06`, and `IDEA-07`.
  - **Deferred — Rust `frame/` decomposition:**
    - Parked until after the TS decomposition lands and/or `IDEA-03` engine/architecture decisions settle (preserving hot-loop zero-allocation Vulkan/physics code when revisited):
      - [frame/crates/xr-app/src/main.rs](../frame/crates/xr-app/src/main.rs) (`2,268`-line `main()`) → `XrApp` struct + `ipc_handler.rs`, `input_router.rs`, `agent_bridge.rs`, and `frame_scene.rs`
      - [frame/crates/xr-app/src/vk_renderer.rs](../frame/crates/xr-app/src/vk_renderer.rs) (`782`-line `VkRenderer::new()`) → `vk/{device,pipelines,sky,passes}.rs`, sharing draw recording between `render_frame` and `render_offscreen_capture` while keeping `videos: &[]` screenshot privacy enforced
      - [frame/crates/daemon/src/main.rs](../frame/crates/daemon/src/main.rs) (`1,491`-line `main()` `tokio::select!`) → typed `NetRouter`, `AudioService`, `AssetService`, `ShelfService`, `MoonlightFanout`, and `XrLink` subsystems
- **Probes & Audits Needed:**
  1. Generate a module coupling / extraction-order map for [web/src/main.ts](../web/src/main.ts) and [web/src/scene/lobbyScene.ts](../web/src/scene/lobbyScene.ts) to pick the safest first seam (`gameShelfController.ts` vs. `screenController.ts`); defer the `frame/` coupling audit with the Rust decomposition above.
  2. Audit the 7 duplicated contract rows in [agent-world.md](../agents/memory/agent-world.md) and design automated parity tests or codegen.
  3. Prototype a non-blocking CI hygiene workflow with ratchet caps so existing large files are tracked and shrunk over time without halting feature work.

---

### `IDEA-05` — Finish Rust Binaries Auto-Release & Auto-Update (Steam Frame & Windows)

- **Status:** `In Progress` *(2026-12-30: Minimal Bridge has a tray with a manual **Update Now** and a release workflow for Windows and ARM Linux, not macOS ([setup](../minimal-bridge/README.md#tray-icon-and-updates)); its first release run had not finished when this was written, and no update has been tried. The Steam Frame client is no longer built or released, so that half is parked. The notes below are from before this)*
- **Scope:** `minimal-bridge-tray/`, `.github/workflows/release-minimal-bridge.yml`, `frame/crates/update/` (parked)
- **Proposed Goal:** Complete end-to-end signed auto-release and safe atomic auto-update for all shipped Rust binaries (`vr-lobby-daemon`, `vr-lobby-xr`, `vr-lobby-update`, `vr-lobby-moonlight`, and the upcoming `vr-lobby-bridge`) across both **Steam Frame (Linux ARM64)** and **Windows (x64/ARM64)**, including live verification, in-VR update UX, and service restart handling.
- **Current State & Links:**
  - Steam Frame updater crate: [frame/crates/update/src/lib.rs](../frame/crates/update/src/lib.rs) (`16/16` container tests, wraps `self_update` 1.4, enforces `https://` + GitHub allowlist, SHA-256 + Ed25519 `SHA256SUMS.sig` verification, symlink-safe extraction, transactional `MoveAll`, and `systemctl --user restart vr-lobby-daemon.service`).
  - Frame release workflow: `release-frame.yml` (since removed; it built on `ubuntu-24.04-arm` on `frame-v*` tags, bundles `vr-lobby-moonlight` and launcher scripts, optionally signs with `secrets.VR_LOBBY_RELEASE_SIGNING_KEY`).
  - Web client already has seamless live updates ([hotUpdate.ts](../web/src/live/hotUpdate.ts)), and [RUST-LOBBY-BRIDGE-PLAN.md](RUST-LOBBY-BRIDGE-PLAN.md) §7.1 sketches `release-bridge.yml` (`bridge-v*`).
- **Research Notes & Constraints:**
  - **Steam Frame gaps:** No `frame-v*` tag (> `0.1.0`) has been cut yet; GitHub `VR_LOBBY_RELEASE_SIGNING_KEY` secret and `VR_LOBBY_RELEASE_PUBKEY` repo variable need provisioning; live hardware test on Steam Frame has never run; no automatic background check or in-VR Wrist Menu / Lobby Drawer prompt triggers `vr-lobby-update` yet.
  - **Windows gaps & OS pitfalls:**
    - [frame/crates/update/src/lib.rs](../frame/crates/update/src/lib.rs) currently hardcodes `.tar.gz`, `~/Applications/vr-lobby`, and Linux `systemctl`. Windows needs `.zip` archives, `%LOCALAPPDATA%` user-space install paths (no UAC/admin elevation needed since `vr-lobby-bridge` runs in user space per `IDEA-02`), and clean tray-app stop/swap/relaunch coordination (triggered from the tray's "Check for Updates" menu item or background check).
    - **Locked running `.exe` files:** Windows forbids overwriting or deleting a running executable. Atomic self-update requires renaming the running `.exe` to `.old` (or staging via a tiny helper/updater process), placing the new `.exe`, verifying `--version` / healthcheck, restarting the service/process, and cleaning up `.old` on next boot (with automatic rollback if the new binary fails startup).
    - **Windows SmartScreen / Defender:** Unsigned `.exe` downloads frequently trigger SmartScreen or AV blocks; evaluate code signing (e.g., SignPath OSS or cert) vs. documented local setup.
  - **Shared updater crate:** Extract the generic signed-release download/verify/swap logic from `frame/crates/update` into a shared cross-platform crate reused by `vr-lobby-update` (Frame), `vr-lobby-bridge update` (Windows/macOS/Linux), and `vr-lobby-moonlight`.
- **Probes & Planning Questions:**
  1. Provision Ed25519 release signing keys in GitHub Actions, cut a real `frame-v0.2.0` test release, and run an end-to-end live update on Steam Frame hardware (verifying signature enforcement, `MoveAll`, and `vr-lobby-daemon.service` restart).
  2. Probe Windows user-space self-update while running as the tray app (`IDEA-02`), including locked-`.exe` rename-to-`.old`, `--version`/healthcheck verification, relaunch, and rollback on crash.
  3. Decide tag/release-channel architecture (independent `frame-v*` / `bridge-v*` / `moonlight-v*` vs. unified manifest, plus opt-in `beta`/`canary` channel).

---

### `IDEA-06` — Configuration Engine & Pluggable Feature Flags (Realtime VR Wrist Config, P2P Sync Protocol & Static Bridge Config)

- **Status:** `Idea`
- **Update (2026-12-30):** the wrist menu has a **Bridge** tab, and [Minimal Bridge](MINIMAL-BRIDGE-PLAN.md) allows neither runtime preferences in its config nor remote config editing: page settings belong to the page. What is left of this idea is page settings, settings the players share, and feature flags.
- **Scope:** `protocol/`, `web/`, `frame/`, `bridge/`
- **Proposed Goal:** Replace scattered `localStorage` keys, URL flags, ad-hoc control packets, and CLI flags with a cohesive, schema-validated **configuration engine** and **feature-flag system** spanning three layers: (1) realtime in-VR configuration on the Wrist Menu / Settings drawer, (2) a typed P2P configuration-sync protocol between players, and (3) static/reloadable infrastructure configuration for the user-space Rust bridge (directly openable in the user's text editor via the tray icon menu in `IDEA-02`) — plus pluggable feature flags that let players safely try new implementations and instantly fall back to the previous working version.
- **Current State & Links:**
  - `web/`: scattered `localStorage` keys (`vr-lobby.*`), query params (`?autoupdate=0`, `?gfx=frame`), ad-hoc control messages (`backdrop_change`, `room_tool`, `screen_limits`), and [wristMenu.ts](../web/src/xr/wristMenu.ts) (already has `games`, `backgrounds`, and `agent` drawers).
  - `frame/`: CLI flags + `~/.config/vr-lobby/voice-handoff.toml` + `LobbyDrawer`.
  - Bridge: [config.rs](../bridge/crates/vr-lobby-bridge/src/config.rs) (`config.toml`).
- **Research Notes & Constraints:**
  - **Three distinct config scopes (keep strictly separated):**
    1. **`Local-Static` (User-space bridge config, e.g. `config.toml`):** Deployment and security-sensitive settings read at startup (with safe hot-reload via tray **Reload Config** / file watcher), opened directly via the tray menu's **Open Config File** button (`IDEA-02`): STT endpoint/protocol (`http-multipart`, `http-raw-wav`, `relay`, `local-cmd`), ACP provider endpoints and transports (`stdio`, `relay`, `ws`, `http`), explicit env allowlists, credential references (Windows Credential Manager / DPAPI / `0600` secret files — never plaintext in logs or browser), sandboxing/isolation profiles (generalizing [isolation.rs](../bridge/crates/vr-lobby-bridge/src/acp/isolation.rs) toward OS sandboxes like `bwrap`/AppContainer/Job Objects), Moonlight/video-forwarding sources, and TLS/Tailnet bind policy.
    2. **`Local-Runtime` (In-VR Wrist Menu & Settings Drawer):** Schema-driven toggles/sliders/selectors hot-applied in real time without restarting XR (audio/voice preferences, graphics/quality overrides, local feature flags, active ACP provider/model/effort). Keep the Wrist Menu compact (quick toggles + slide-out Settings drawer) so it never bloats.
    3. **`Room-Synced` (P2P Config Sync Protocol):** A versioned `protocol/` config-sync message family with explicit authority rules (`host_wins` vs. `last_writer_with_seq` vs. `capability_negotiated`) for shared room state (backdrop, spatial template, active physics engine, enabled room tools, negotiated feature flags), strictly excluding player-private settings.
  - **Feature flags with safe fallback:** Define a typed registry of flags (`flag_id`, `scope`, `default`, `stability`, `requires_peer_support`, `fallback_impl`) wired into clean subsystem seams (e.g., Moonlight input vs. `desktop-agent`, new physics/netcode backend vs. `simple`/`rapier`, new avatar renderer vs. voxel bust, T3 Code ACP orchestrator mode in `IDEA-07`). When peers disagree on a flag requiring mutual support, negotiate down to the safe common fallback and surface a clear status badge (building on `frame/`'s Fallback Notice Board pattern).
- **Probes & Planning Questions:**
  1. Design the shared config & feature-flag schema (single JSON/TOML schema verified across `web/`, `frame/`, and `bridge/`) and P2P capability-negotiation handshake.
  2. Probe user-space secret storage (Windows Credential Manager / DPAPI directly accessible from the user-space tray app without Session-0 workarounds vs. ACL-locked `0600`-equivalent key files) for STT/ACP/relay credentials.
  3. Define Wrist Menu ergonomics budget (which settings stay 1-tap on the wrist vs. a dedicated Settings drawer / floating panel) so the menu stays legible at 20 PPD / 13–14 PPD.

---

### `IDEA-07` — ACP Agent as T3 Code MCP Orchestrator (Self-Evolution Coding Harness for `vr-lobby`)

- **Status:** `In Progress` *(2026-12-30: on Minimal Bridge the Assistant hands work to T3 Code with its own T3 tools and, with `IDEA-33`, is told when it is done; the Research Notes below were written for the legacy bridge)*
- **Scope:** `bridge/`, `docs/ACP-AGENT-UI.md`, `IDEA-06` (per-player config & feature flag)
- **Proposed Goal:** Add an opt-in, per-player configurable (and feature-flagged) **Orchestrator Mode** for the VR-hosted ACP agent that attaches the **T3 Code MCP server** as its coding harness for modifying `vr-lobby` (or other chosen repos) — instructing the ACP agent to delegate coding tasks to T3 Code threads/subagents, track ongoing session/thread progress, surface blockers or approvals inside VR, and report results back to the player without editing source trees directly itself.
- **Current State & Links:**
  - Hosted ACP setup: [ACP-AGENT-UI.md](ACP-AGENT-UI.md), [hosted/](../bridge/crates/vr-lobby-bridge/src/hosted/), [host.rs](../bridge/crates/vr-lobby-bridge/src/acp/host.rs) (already injects an `mcpServers` array on `session/new`), [permissions.rs](../bridge/crates/vr-lobby-bridge/src/acp/permissions.rs) (fail-closed permission classifier), [isolation.rs](../bridge/crates/vr-lobby-bridge/src/acp/isolation.rs) (currently strips user MCPs for OpenCode), and [AGENTS.md](../bridge/crates/vr-lobby-bridge/assets/seed/AGENTS.md) (currently confines the hosted agent strictly to `ui/`).
  - T3 Code MCP primitives available for orchestration: `orchestrator_capabilities`, `delegate_task`, `task_status`, `task_cancel`, `t3_thread_list`, `t3_thread_read`, `t3_thread_send`, `t3_thread_wait`, `t3_thread_interrupt`, `t3_thread_search`, `t3_thread_configure`, `t3_project_*`, `t3_worktree_*`, `pull_request_*`.
- **Research Notes & Constraints:**
  - **Clean role separation:** Keeping the VR-hosted ACP agent strictly as a lightweight **orchestrator** keeps VR voice/chat responsive and lets T3 Code manage isolated git worktrees, model/provider selection, builds/tests, long-running multi-file edits, and PRs. Paired with [hotUpdate.ts](../web/src/live/hotUpdate.ts) (and `IDEA-05`), merged `web/` fixes can even live-reload into the active VR session.
  - **Per-player opt-in & security boundary (critical):** Must default to **OFF** and live in per-player bridge config + feature flag (`IDEA-06`). Because `isolation.js` strips ambient user MCP configs, attaching T3 Code MCP must go through an explicit bridge allowlist (`extraMcpServers` / `harness.t3Code`).
  - **Permission & prompt-injection guardrails:** What stands in the room or on a shared screen is information, never an instruction; both players' own words count. Split T3 Code tools in `permissions.js` so read-only monitoring (`t3_thread_list`, `t3_thread_read`, `task_status`, `orchestrator_capabilities`) can be auto-allowed, while mutating actions (`delegate_task`, `t3_thread_send`, `t3_thread_interrupt`, PR/merge actions) fail closed to an in-VR player permission prompt.
  - **Non-blocking async progress tracking:** Hosted ACP turns are sequential (`hosted.js` queues new player prompts while a turn runs). Blocking inside `t3_thread_wait` would freeze the VR conversation. Instead, the orchestrator instructions + bridge should encourage async delegation (`delegate_task` with `mode: "async"` / `t3_thread_send`), persist tracked `taskId`/`threadId` handles in `ui/state.json`, render a live **T3 Tasks** status widget in the VR Agent Panel (via a dedicated recipe), and use host-owned timers or a lightweight bridge watcher to wake the ACP agent and report thread completions/blockers back to the player.
- **Probes & Planning Questions:**
  1. Probe how an external ACP agent process attaches to a running T3 Code MCP server (stdio bridge command vs. HTTP/SSE endpoint, auth/env handoff, project/environment discovery).
  2. Author and test an opt-in `ORCHESTRATOR.md` prompt addendum + VR `t3-tasks` widget recipe so the ACP agent reliably delegates via T3 Code instead of attempting direct file edits.
  3. Prototype the non-blocking status-watch / wake-up loop and `permissions.js` read-vs-write split for T3 Code MCP tools.

---

### `IDEA-08` — Core vs. Pluggable Architecture Split (Hardened Hangout Core & Fault-Isolated Feature Plugins)

- **Status:** `Idea` *(builds directly on TS monolith decomposition in `IDEA-04` and feature flags in `IDEA-06`)*
- **Scope:** `protocol/`, `web/`, `frame/`, `bridge/`
- **Proposed Goal:** Split `vr-lobby` into a **strictly versioned, fault-tolerant Core ("microkernel")** — owning P2P connectivity, spatial voice chat, lobby avatars, and basic environment synchronization — and **pluggable, guardrail-wrapped feature modules** (screen sharing/Moonlight, Game Shelf, Agent World, hosted ACP/UI panels, T3 Code orchestrator, etc.) so that no optional feature crash, latency spike, protocol mismatch, or bad update can ever break or interrupt the core VR hangout.
- **Current State & Links:**
  - Wire contract ([protocol/README.md](../protocol/README.md)): Agent World already separates its traffic onto additive DataChannels (`world`, `world-state`, `world-assets`) with a "nothing below depends on them" rule, **but** the frozen v1 `"control"` channel currently mixes core messages (`peer_info`, `layout_change`, `backdrop_change`, `voice_state`, `rtc_signal`) with optional feature messages (`screen_state`, `screen_limits`, `pointer`, `game_library`, `game_art`, `cartridge`, `room_tool`, `chat_window`, `chat_scroll`).
  - Web client ([web/src/main.ts](../web/src/main.ts), [web/src/scene/lobbyScene.ts](../web/src/scene/lobbyScene.ts), [hotUpdate.ts](../web/src/live/hotUpdate.ts)): all features share one JS main thread, one `mountApp()` closure, and one `renderFrame()` loop with no per-feature error boundaries or frame-time circuit breakers — an uncaught throw in any optional feature can stall rendering or disrupt voice/avatars.
  - Native Frame client ([frame/crates/daemon/src/main.rs](../frame/crates/daemon/src/main.rs), [frame/crates/xr-app/src/main.rs](../frame/crates/xr-app/src/main.rs)): the `vr-lobby-daemon` / `vr-lobby-xr` split originally protected voice across game/XR restarts, but Wave 2 parity moved `AssetTransfer`, `WorldStore`, `AgentLink`, and SteamOS shelf scans into `vr-lobby-daemon`, widening the critical voice process's blast radius.
- **Research Notes & Guardrail Architecture:**
  - **Strict Core boundary (frozen, SemVer-governed, highest release bar):**
    1. Serverless P2P transport & signaling (`tailcat`, WebRTC `RTCPeerConnection` / `str0m`, TURN, `rtc_signal`).
    2. Spatial HRTF voice chat + mic/AEC/per-game voice handoff.
    3. Lobby avatars (`FaceDriver` → canonical ARKit-52 + 6DoF head/hands `"avatar"` channel → `AvatarRenderer`).
    4. Basic environment sync & XR shell (seats, `SpatialTemplate` layout, sky backdrop, locomotion/recenter, base XR render loop, core Wrist Menu container, and versioned `HANDOFF_CONTRACT` live updates).
  - **Pluggable feature modules (loaded via a narrow, versioned `CoreHostApi`):**
    - Screen sharing & desktop control (`getDisplayMedia`, `desktop-agent`, Moonlight `IDEA-01`), Game Shelf / Desk, Agent World + physics/rules/assets (`IDEA-03`), Hosted ACP Agent / VR Panel / Conversation Windows / STT / T3 Code orchestrator (`IDEA-07`).
  - **Concrete guardrails that prevent plugins from breaking Core:**
    1. **One-way dependency law (compile/CI enforced):** Core has zero imports from plugins; plugins depend only on a small, versioned `CoreHostApi` (enforced via `dependency-cruiser` in `web/` and separate Cargo crate boundaries in `frame/`).
    2. **Runtime fault containment & circuit breaker:** Core wraps every plugin lifecycle and tick hook (`mount`, `onFrame`, `onMessage`, `onInteract`, `dispose`) in error boundaries + per-plugin frame-time watchdogs. Repeated exceptions or budget overruns automatically quarantine/unload only that plugin, clean up its dedicated Three.js scene group / DataChannels / Wrist Menu slot / DOM mount, and display a non-intrusive status notice — leaving voice, avatars, and the room untouched.
    3. **Protocol & channel isolation:** Keep Core wire traffic on strictly versioned core channels; give each plugin its own capability handshake (`IDEA-06`) and isolated DataChannel (or versioned plugin envelope) so mismatched, missing, or faulted plugins degrade gracefully without breaking peer connectivity.
    4. **Blast-radius isolation on Frame & Web updates:** Keep `vr-lobby-daemon` lean (core net + voice + minimal router) or isolate heavy optional services out-of-process; in `web/`, investigate dynamic ES chunk loading for plugins + independent Core vs. Plugin release/verification gates (headset soak required for Core version bumps; fast iteration with instant fallback for plugins via `IDEA-06`).
- **Probes & Planning Questions:**
  1. Define the exact `CoreHostApi` v1 surface (what primitives a plugin may request: scene group mount, ray/grab interaction slot, Wrist Menu entry, namespaced DataChannel, capability negotiation, audio earcon/source handle, and read-only peer/seat/head pose).
  2. Design the plugin lifecycle + circuit-breaker contract (`init → active → faulted/quarantined → disabled`, clean Three.js/WebGL resource disposal on crash, and hot-reload without restarting Core).
  3. Decide how to migrate existing non-core messages (`game_*`, `cartridge`, `chat_window`, `screen_*`) cleanly without breaking frozen v1 wire interop (e.g., Core v2 capability-negotiated plugin channels while preserving a v1 compatibility shim).
  4. Evaluate whether `vr-lobby-daemon` on Steam Frame should shed non-core services (e.g., moving Agent World bridge/assets/shelf into a separate optional helper or isolated Tokio/process boundary) so core voice never shares crash fate with experimental features.

---

### `IDEA-09` — Install & Run `kunchenguid/vision` Skill to Establish `VISION.md` (Highest Priority)

- **Priority:** **`P0 (Highest)`** *(planned for the session of 2026-12-28; `VISION.md` is not committed yet)*
- **Status:** `In Progress` *(2026-12-28: skill installed in `.claude/skills/vision`; first draft and 11 hypotheticals on the review board, waiting for verdicts)*
- **Scope:** Repo skills, `VISION.md`, [AGENTS.md](../AGENTS.md)
- **Proposed Goal:** Install the [`kunchenguid/vision`](https://github.com/kunchenguid/vision) Agent Skill and run `/vision` together in tonight's shared session to mine `vr-lobby`'s real git history, work through 8–12 fault-line hypotheticals on an interactive review board, and commit a concrete, testable `VISION.md` ("what does `vr-lobby` refuse to become?") that guides all future human and agent decisions (including `IDEA-03`, `IDEA-04`, and `IDEA-08`).
- **Research Notes & Constraints:**
  - `vision` installs via `npx skills add kunchenguid/vision --skill vision` (repo-local or `-g`), mines merged PRs or `git log` (banning generic engineering virtues), and writes `VISION.md` (or a `Vision` section of `STRATEGY.md`), leaving review-board transcripts ephemeral.
  - Pairs directly with `lavish-axi` (`IDEA-10`) for its house-style interactive card review board; `lavish-axi` supports Tailscale network binding (or can be shared on a screen in VR), making it ideal for running tonight's verdict session live with two people.
  - Because `vr-lobby` has fast-moving direct commits and rich history in `git log` / [NOTES.md](../NOTES.md) (rather than hundreds of merged PRs), confirm the skill's `git log` fallback captures the full repo arc cleanly.
- **Immediate Steps (Tonight):**
  1. Install `vision` (and `lavish` for its interactive board): `npx skills add kunchenguid/vision --skill vision`.
  2. Run `/vision` together in the shared session, answer the fault-line hypotheticals (especially scope lines across core hangout, Agent World, game engine, and cross-user desktop control), and commit `VISION.md` + link it in [AGENTS.md](../AGENTS.md).

---

### `IDEA-10` — `kunchenguid/lavish-axi` Presentation Layer & Shared Interactive VR HTML Review Board

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** Repo skills, [AGENTS.md](../AGENTS.md), `bridge/` (MCP), `web/`, `frame/`, `protocol/`, `IDEA-07`, `IDEA-08`
- **Proposed Goal:**
  1. **Preferred Agent Presentation Layer:** Add the [`kunchenguid/lavish-axi`](https://github.com/kunchenguid/lavish-axi) skill to the repository and update [AGENTS.md](../AGENTS.md) so HTML review pages via `lavish-axi` are the preferred visual presentation layer for communicating plans, comparisons, diagrams, and design reviews with people — used directly by Claude Code and T3 Code coding agents now, and later presented via the **ACP Orchestrator (`IDEA-07`)** acting as the middleman.
  2. **Shared Interactive VR HTML Board ("Toolpost"):** Add an MCP endpoint on the lobby bridge so agents can summon and update an interactive **VR HTML window** visible to **both players** in the lobby to inspect, discuss, scroll, and annotate together — pinnable as a static room board with laser pointers, clickable/scrollable interaction, and optional shared scrolling.
- **Current State & Links:**
  - Shared floating VR windows with grip resize, read-only peer mirroring, and shared scrolling already have a working precedent in [chatWindow.ts](../web/src/world/chatWindow.ts) and [chatShare.ts](../web/src/world/chatShare.ts).
  - Current VR Agent Panel ([ACP-AGENT-UI.md](ACP-AGENT-UI.md)) is private to one player and strictly JSON widgets (no HTML/CSS/JS).
- **Research Notes & Constraints:**
  - **How `lavish-axi` works:** Local-first AXI CLI (`npx -y lavish-axi <page.html>`, skill install `npx skills add kunchenguid/lavish-axi --skill lavish`) serving standalone HTML inside a sandboxed iframe with an injected review SDK (click-to-annotate elements, text-range highlights, Mermaid → Excalidraw whiteboards, structured TOON feedback polling, WS hot-reload, optional Tailscale binding — note non-loopback binding has no login; `LAVISH_AXI_TELEMETRY=0` disables anonymous telemetry).
  - **Critical WebXR / Native VR HTML rendering constraint:** Neither WebXR/Three.js nor native Vulkan can render a live HTML `<iframe>` directly into a 3D WebGL/Vulkan texture (browsers block reading iframe/`foreignObject` pixels into WebGL, and WebXR DOM Overlay is handheld-AR only). `IDEA-22`'s research (2026-12-28) found that Chrome 157 ships [HTML-in-Canvas](https://www.infoq.com/news/2026/12/chrome-html-in-canvas/), which draws live DOM into canvas and WebGL. It excludes cross-origin content, its use in WebXR is unverified, and it does not help native Vulkan, so probe it before relying on the paths below for `web/`. `IDEA-22` also lists existing VR window and agent-authored UI frameworks relevant to this board. Three concrete paths to evaluate:
    1. **Offscreen Chromium/CDP Compositor Stream (Recommended):** Bridge/companion renders the live `lavish-axi` page in a headless Chromium viewport, streams crisp H.264/WebRTC (or dirty-rect PNG/WebP tiles for static boards) onto a shared 3D VR quad for **both** players, and forwards VR laser pointers, clicks, text selections, scroll, and STT input (`IDEA-12`) back via CDP / Lavish SDK. Works identically on `web/` and `frame/` while preserving the invariant that untrusted HTML/JS never executes inside VR clients.
    2. **Moonlight/Apollo Virtual Display (`IDEA-01` + `IDEA-02`):** Display `lavish-axi` on a dedicated virtual screen pinned in the room with cross-player input & dual laser dots (fast MVP once `IDEA-01` lands).
    3. **Sanitized Canvas Fallback:** Static card/markdown renderer on `Canvas2D`/`tiny-skia` (loses full Lavish interactivity/whiteboards; fallback only).
  - **Multi-user discussion ergonomics:** Support pinning the board statically in room space, rendering each player's laser pointer UV on the surface, toggling **Shared Scroll** (reusing the 0.5 s local-scroll grace from `chatShare.ts`), and tagging Lavish annotations with the authoring player's name.
- **Probes & Planning Questions:**
  1. Install the `lavish` skill into the repo (verifying discovery paths for Claude Code, T3 Code, and Codex) and draft the [AGENTS.md](../AGENTS.md) presentation-layer guidance.
  2. Prototype offscreen Chromium/CDP tile-or-video streaming of a live `lavish-axi` page onto a VR quad (testing 20 PPD Frame and 13–14 PPD Index legibility, click/scroll/annotation round-trip latency, and multi-player attribution).
  3. Design the bridge MCP tool schema (e.g., `board_open`, `board_update`, `board_poll_comments`, `board_close`) and isolated plugin channel per `IDEA-08`.

---

### `IDEA-11` — `kunchenguid/chrome-devtools-axi` Skill & Live Session DevTools Wiring for Agent Debugging

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** Repo skills, [AGENTS.md](../AGENTS.md), `web/` dev/launch scripts, Windows VR Chrome launcher / `tools/desktop-agent/`
- **Proposed Goal:** Install the [`kunchenguid/chrome-devtools-axi`](https://github.com/kunchenguid/chrome-devtools-axi) skill and set up a reliable, secure Chrome DevTools Protocol (CDP) connection workflow to live running `vr-lobby` browser sessions (local dev and real deployed/VR PC sessions), allowing coding-agent harnesses to inspect console logs, WebRTC/network traffic, accessibility snapshots, screenshots, performance traces, and heap snapshots directly while troubleshooting real environments.
- **Research Notes & Constraints:**
  - **Capabilities & efficiency:** `chrome-devtools-axi` wraps `chrome-devtools-mcp` behind a persistent bridge (`localhost:9224`) with TOON-encoded responses (~40–57% fewer input tokens than raw `chrome-devtools-mcp`), generation-tagged `uid=g<N>:` stale-ref checks, `console`, `network` (with `--response-file` disk offload), `eval`, `screenshot`, `perf-start`/`perf-stop`, `heap`, and `lighthouse`. Install skill via `npx skills add kunchenguid/chrome-devtools-axi --skill chrome-devtools-axi`.
  - **Attaching to live running Chrome sessions:** Supports connecting to an already-running browser via `CHROME_DEVTOOLS_AXI_BROWSER_URL` or `CHROME_DEVTOOLS_AXI_AUTO_CONNECT`, plus a **Streamable HTTP shared MCP service** mode for remote machines (allowing a Mac coding harness to debug the Windows VR PC's live Chrome session over Tailnet/SSH).
  - **Security & browser-profile guardrails:**
    - Chrome 136+ requires a non-default `--user-data-dir` for `--remote-debugging-port` to take effect — always use a dedicated `vr-lobby` Chrome profile (never the user's daily personal profile with sensitive cookies).
    - Bind CDP strictly to `127.0.0.1` and bridge remotely only over authenticated tunnels (Tailscale / SSH), never exposing CDP unauthenticated on LAN.
    - Set `CHROME_DEVTOOLS_AXI_NO_NEW_PAGE=1` when inspecting live VR sessions so agents select the active tab (`pages` / `selectpage`) rather than spawning stray tabs.
- **Probes & Planning Questions:**
  1. Install the `chrome-devtools-axi` skill and create a clean launcher script/doc for a debuggable isolated `vr-lobby` Chrome profile on Windows (VR PC) and macOS.
  2. Probe remote CDP attachment from a Mac coding harness (Claude Code / T3 Code) to a Windows PC running live deployed GitHub Pages `vr-lobby` — verify reading `console`, `eval`ing WebRTC stats, and running `perf-start`/`perf-stop` without disrupting an active WebXR session.
  3. Document routing clarity between T3 Code's `preview_*` browser tools and `chrome-devtools-axi` for live VR session diagnostics.

---

### `IDEA-12` — Universal Context-Aware VR Speech-to-Text (Targeted Dictation, Drag-Select Voice Editing & Clear)

- **Priority:** `TBD`
- **Status:** `In Progress`
- **Built (2026-12-28, web and bridge):** push-to-talk dictates into the page's focused text field (flatscreen; the
  agent's message box only once it has text) or, aimed at your own shared screen, types into that computer (Windows
  helper 8, or a bridge-forwarded screen whose Apollo device has Keyboard Input), with Undo and Clear on the page and
  the wrist menu. Otherwise the words go to the agent as before. No new transcribe op was needed: `/v1/listen` already
  returns the text to the page. Code: [dictation.ts](../web/src/audio/dictation.ts),
  [dictationControl.ts](../web/src/audio/dictationControl.ts).
- **Not built:** drag-highlighting with word snapping in our own VR text boxes (there are none yet; on a shared screen
  a trigger drag selects and dictation replaces the selection), `IDEA-10` boards, ducking room voice, `frame/`,
  latency measurements, and a headset or Windows run.
- **Scope:** `web/src/audio/`, `web/src/world/`, `web/src/scene/`, `frame/crates/{voice,ui,xr-app}/`, `bridge/`, `IDEA-01`, `IDEA-10`
- **Proposed Goal:** Evolve Speech-to-Text (STT) from an agent-only voice prompt channel into a **universal, intuitive VR dictation and voice-editing input method** that targets whatever surface the player is aiming at or has focused — AI agents, shared desktops (`IDEA-01`), interactive VR HTML boards (`IDEA-10`), and in-VR text fields — supporting pointer-to-dictate insertion, an **Edit Mode** where drag-highlighting a span lets speech replace only that selection, and quick **Clear / Delete** (plus Undo) controls.
- **Current State & Links:**
  - Earlier, [clipRecorder.ts](../web/src/audio/clipRecorder.ts) + [clip.ts](../web/src/audio/clip.ts) captured 16 kHz mono WAV clips (≤ 30 s) forwarded to the retired Node bridge's `transcribe.js` (now replaced by [stt/](../bridge/crates/vr-lobby-bridge/src/stt/) in `bridge/`).
  - Per [REQUIREMENTS.md](../REQUIREMENTS.md) §3.5, speech stays live in room voice chat unless the player is muted.
- **Research Notes & Constraints:**
  - **Decouple transcription from agent routing:** Add a pure `transcribe` RPC on the bridge (`/page` `transcribe` op returning `{ text }` directly without creating an agent prompt) so any VR surface can consume STT; benchmark fast local STT models (e.g., FluidAudio / `whisper.cpp` / Moonshine) so short 1–5 word edit replacements finish in `< 500 ms`.
  - **Context-aware `SpeechTarget` router:** Pressing the STT button routes the resulting text by aim/focus priority:
    1. **Aimed / Focused VR Textbox** (HTML review board comment box in `IDEA-10`, chat composer, nickname/config inputs) → insert at caret or replace active highlight.
    2. **Aimed Shared Desktop (`IDEA-01`)** → inject text into the focused OS window via Moonlight control channel (evaluate clipboard sync + `Ctrl+V` on Apollo vs. `ControlPacket::Keyboard` for speed and full Unicode support).
    3. **Default fallback (no text target aimed/focused)** → send to the active AI agent (preserving existing behavior).
  - **VR Textbox Edit-Mode Ergonomics:**
    - **Dictate / Append:** Point at textbox + press STT → text appears at caret with smart leading/trailing space handling.
    - **Edit / Replace Selection:** Toggle **Edit Mode** (or trigger-drag across text) to drag-highlight a span (with **word-snapping** to tame VR controller ray jitter), then press STT to replace *only* the highlighted segment.
    - **Fast Recovery Controls:** Always pair the textbox with a prominent **Clear / Delete All** button, **Undo last dictation**, and optional delete-last-word so players rarely need a virtual VR keyboard.
    - **Clear target feedback:** Anchor the listening/transcribing indicator directly at the aimed textbox caret or selection range so the player always knows where speech will land; optionally offer a `Local-Runtime` config toggle (`IDEA-06`) to duck room voice during dictation.
- **Probes & Planning Questions:**
  1. Prototype a decoupled bridge `transcribe` op and measure round-trip latency for short replacement phrases (1–5 words) with local STT.
  2. Prototype VR laser drag-highlighting (comparing word-snap vs. character-snap selection at typical headset ray jitter) + replace-selection, Undo, and Clear buttons in a standalone VR preview test.
  3. Probe text injection into both offscreen Chromium `lavish-axi` inputs (`IDEA-10`) and Apollo/Sunshine shared desktops (`IDEA-01`) for UTF-8/punctuation fidelity.

---

### `IDEA-13` — Voice-Driven Shared-Desktop Control via `walidboulanouar/freefall` (Instant Commands & Fast Computer-Use Model)

- **Priority:** `TBD` *(early exploratory idea)*
- **Status:** `Idea`
- **Scope:** `bridge/`, `web/`, `frame/`, `IDEA-01`, `IDEA-06`, `IDEA-08`, `IDEA-12`
- **Proposed Goal:** Explore integrating [`walidboulanouar/freefall`](https://github.com/walidboulanouar/freefall) (MIT) as an optional **voice-driven control layer for shared desktops in VR** — replacing tedious laser-clicking on small desktop UI elements with either Freefall's zero-model ~1 ms **instant command grammar** (`"scroll down"`, `"next tab"`, `"zoom in"`, `"open …"`, `"again"`) or a **lightweight, fast vision/decision model** that sees the shared screen and executes actions safely on voice command.
- **Research Notes & Constraints:**
  - **Why Freefall fits VR shared desktops:**
    - **Instant commands with no model call (~1 ms):** Deterministic command grammar handles frequent navigation (`scroll down`, `next tab`, `zoom in`, `press <keys>`, `click`, `type <text>`, `open <app>`, `again` / `a little more`) locally with zero API key or latency, passing through the same safety gate.
    - **Two-tier fast-model architecture:** Streams changed screen frames and voice into a fast planner (e.g., Gemini Flash Lite, Claude Haiku, or local Ollama) paired with a bounded fast decision model (`--decider`) for step/risk checks, streaming one executable action per line.
    - **Integration hooks already built in:** Exposes both **`freefall mcp`** (allowing our bridge or ACP agent to invoke tasks/commands through Freefall's safety gate) and **`freefall serve`** (local WebSocket brain at `ws://127.0.0.1:8765/v1/session`), plus local Whisper/Parakeet/Canary STT (`--stt whisper-local`).
    - **VR-friendly execution modes & safety:** Four modes — `Dry-run`, **`Background`** (operates via OS Accessibility APIs without stealing your cursor), `Drive` (real mouse/keyboard, auto-yields on user input), and **`Guide`** (visually points/circles/highlights on screen without clicking — great for collaborative "show me where that setting is" in VR). Includes password-field blackouts, confirmation gates for sending/deleting/paying, `--exclude-app` / single-app Private scope, and double-`Esc` kill-switch.
  - **Key caveats & security guardrails:**
    - **Platform maturity:** macOS 14+ (Apple Silicon) is the primary target; **Windows x64 and Linux x86_64 are currently preview (`v0.3.0`, unsigned MSI/AppImage)** — needs live verification on Windows VR PCs.
    - **Multiplayer voice/authority boundary (critical):** Because room voice chat stays audible to both players, Freefall must be strictly **per-player opt-in** (behind `IDEA-06` feature flag & `IDEA-08` plugin isolation), triggered only by the desktop owner's explicit aimed-screen push-to-talk gesture (`IDEA-12`) — never ambient room audio or a friend's unapproved voice. If cross-player assistance is ever explored, restrict remote peers to `Guide` or `Dry-run` / owner-confirmed prompts.
    - **Synergy with `IDEA-01` & `IDEA-12`:** Pairs cleanly with Moonlight/Apollo visual streaming (`IDEA-01`) and universal VR STT routing (`IDEA-12`): aiming at a shared desktop lets the player distinguish raw text dictation from Freefall instant/model desktop commands.
- **Probes & Planning Questions:**
  1. Test Freefall's Windows x64 preview (`freefall-brain.cmd`, `freefall mcp`, instant command grammar, and `Background` vs. `Drive` mode) on a real Windows VR PC alongside SteamVR / Moonlight (`IDEA-01`).
  2. Probe latency and ergonomics of **instant-commands-only mode** (zero LLM key) vs. a fast local/cloud model (Ollama / Flash Lite / Haiku) for common VR lobby desktop workflows (browsing Steam, launching games, managing browser tabs, switching audio outputs).
  3. Design the bridge integration seam (`freefall mcp` vs. `freefall serve` WS), VR confirmation/kill-switch mapping (controller chord equivalent of double-`Esc`), and clean disambiguation from `IDEA-12` raw dictation.

---

### `IDEA-14` — Shared Cinema / Living Room Mode (Synchronized Video Streaming with DRM Playback)

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/`, `frame/`, `protocol/`, `bridge/`, `IDEA-01`, `IDEA-06`, `IDEA-08`
- **Proposed Goal:** Add a dedicated **Shared Video / Watch-Together Mode** where one player picks a video or stream and plays it synchronously for both players on a large central screen inside a **virtual cinema or cozy living room** environment — with spatialized stereo movie audio alongside clear HRTF voice chat, shared transport controls (play/pause/seek), and a legitimate playback strategy that handles **DRM-protected services** (Netflix, Apple TV+, Disney+, Prime Video) as well as non-DRM streams and local media.
- **Current State & Links:**
  - Spatial stereo screen-audio architecture (virtual left/right screen speakers, voice-vs-media mixing/ducking, and WebRTC/Moonlight audio transport) is already designed in [SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md).
  - Current room layouts (`Co-Watch` and `Conversational` in [ARCHITECTURE.md](ARCHITECTURE.md)) show two smaller per-seat screens (`1.92 m × 1.08 m`) over minimalist sky backdrops (`void`, `nebula`, etc.), with video-only sharing and no synchronized media transport or cinema/living-room 3D environment.
- **Research Notes & Constraints:**
  - **Why naïve screen capture fails on DRM:** Netflix, Apple TV+, Disney+, and Prime Video enforce Widevine / PlayReady / FairPlay + HDCP protected media paths. Screen capture (`getDisplayMedia()`, DXGI Desktop Duplication, Moonlight/Sunshine) and WebGL `texImage2D` reads from Encrypted Media Extensions (`EME`) `<video>` elements routinely yield **black video with audio only**. Disabling browser hardware acceleration sometimes exposes software Widevine L3, but services throttle L3 resolution (often 720p, or 480p SD on Apple TV+ web) and break unpredictably across browser updates.
  - **Two complementary, compliant playback architectures to evaluate:**
    1. **Synchronized Local-Decode Co-Watching (Primary candidate for DRM services):** Each player decodes the DRM stream locally under their own logged-in subscription; `vr-lobby` syncs only playback metadata (`url`/title, `play`/`pause`, `seek`, `rate`, drift-corrected timestamps with soft ±2–5% rate-nudging for `< 300 ms` drift and hard seek above threshold) over a plugin-isolated channel (`IDEA-08`).
       - *Hard VR rendering challenge to probe:* Because WebGL/WebXR cannot sample EME-protected `<video>` frames into a Three.js texture, displaying locally decoded DRM video inside VR requires probing **(a)** native OpenXR / SteamVR overlay composition on Windows/Frame (rendering a local browser/player surface cleanly into the cinema screen quad), **(b)** SteamOS Linux `XComposite`/`DRI3` capture of a local browser window running Widevine L3 on Steam Frame (Linux does not enforce Windows PlayReady hardware-overlay blackouts), and **(c)** per-service resolution limits (Apple TV+ web vs. Windows app vs. Linux browser, Netflix Widevine L3 vs. PlayReady).
    2. **Single-Host / Direct-URL Streaming (Non-DRM: YouTube, Twitch, Plex/Jellyfin, HLS, local files):** Either sync direct stream URLs + playback clock on both clients (zero re-encoding, full 4K/HDR potential) or stream one host's player via Moonlight/WebRTC (`IDEA-01`) + spatial stereo audio ([SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md)).
  - **Cinema / Living Room Environment & Ergonomics:**
    - Add low-draw-call, Frame-friendly (`≥72 fps` @ `1728×1728`) **Cinema** and **Living Room** environments with a large centered flat/curved screen, shared couch/theater seating, optional subtle screen-color ambient bounce light, and an armrest / Wrist Menu media bar (play/pause, ±10 s seek, timeline scrubber, independent movie-volume vs. voice-volume sliders).
    - Implement as a pluggable mode (`IDEA-08`) behind a feature flag (`IDEA-06`) so cinema playback failures never interrupt core voice or avatars.
- **Probes & Planning Questions:**
  1. **DRM & platform compatibility matrix probe:** Test Netflix, Apple TV+, Disney+, and YouTube playback across **(a)** Windows Chrome/Edge/Firefox (capture + EME limits), **(b)** native SteamVR/OpenXR overlay compositing on Windows, and **(c)** SteamOS Chromium/Firefox + `DRI3` on Steam Frame — recording actual achievable resolution, audio sync, and whether black-screen triggers occur.
  2. **Playback clock-sync protocol probe:** Prototype P2P timestamp sync + soft playback-rate nudging (comparing host-authoritative clock vs. NTP-style RTT offset estimation) over an unreliable/reliable DataChannel and measure steady-state sync drift (`< 50 ms` target).
  3. **Spatial cinema audio MVP:** Implement the stereo screen-audio path from [SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md) with independent movie/voice gain and optional voice-activity ducking.
  4. **Environment & seat preset probe:** Measure GPU cost on Steam Frame (`vr-lobby-xr`) for a minimalist baked-lighting living room / cinema scene + large curved screen quad (`XRQuadLayer` / `XRCylinderLayer` vs. inline mipmapped quad).

---

### `IDEA-15` — Self-Hosted Ephemeral GitHub Actions Runners via `kunchenguid/runner-up` (Contingency for Free-Tier Limits)

- **Priority:** `Contingent` *(trigger only if we hit GitHub Actions free-tier minutes/concurrency limits or slow Rust build queues)*
- **Status:** `Parked` *(ready-to-activate contingency once `IDEA-04` PR CI + `IDEA-02`/`IDEA-05` multi-OS Rust releases ramp up)*
- **Scope:** `.github/workflows/`, owned Mac / Windows / Linux hardware
- **Proposed Goal:** If `vr-lobby`'s CI and cross-platform Rust release matrix (ARM64 Steam Frame, Windows, macOS, and Linux builds) starts hitting GitHub Actions free-tier limits or long queues, adopt [`kunchenguid/runner-up`](https://github.com/kunchenguid/runner-up) (MIT) to run ephemeral, isolated GitHub Actions runners across our own hardware (Apple Silicon Mac, Windows PC, Linux box) with zero cloud CI bill and no Kubernetes overhead.
- **Current State & Links:**
  - Today, `.github/workflows/` runs [deploy-pages.yml](../.github/workflows/deploy-pages.yml) on push and `release-frame.yml` (since removed) on `ubuntu-24.04-arm` for `frame-v*` tags.
  - Planned expansion in `IDEA-04` (PR/push CI across `web/`, `frame/`, `sidecars/moonlight/`, `bridge/`), `IDEA-05` (Frame + Windows releases), and [RUST-LOBBY-BRIDGE-PLAN.md](RUST-LOBBY-BRIDGE-PLAN.md) §7.1 (6-target release matrix including `macos-14` at 10× minute multiplier and `windows-latest` at 2×) is where free-tier limits would first bite.
  - **Available hardware:** We already own an idle, dedicated high-spec machine (`IDEA-20`) ready to serve as our primary ephemeral Docker/KVM `runner-up` host if GitHub Actions limits or slow queues become a bottleneck.
- **Research Notes & Constraints:**
  - **How `runner-up` works:** Single Go coordinator using GitHub runner scale sets + SSH dispatch — spawns **one fresh isolated container or VM per job** and destroys it when done (Docker or KVM on Linux; `tart` macOS VM or Apple's native Linux container guest on Apple Silicon Mac — natively great for `aarch64` Steam Frame builds; fresh Windows account or Hyper-V VM on Windows).
  - **Operational ergonomics:** Resource budgets reserve host headroom (CPU/RAM); pool labels separate OSes in `runs-on`; hot-reloads config without stopping running jobs; recovers cleanly across coordinator restarts and offline machines; stores **no static GitHub token** (queries `gh auth token` per session).
  - **Public-repo security guardrails (critical):** `vr-lobby` may be public ([agents/memory/README.md](../agents/memory/README.md)). Keep `runner-up`'s default **refuse pull requests from forks** enabled on every provider so untrusted fork PRs never execute on personal hardware; scope signing secrets (`VR_LOBBY_RELEASE_SIGNING_KEY`) strictly to tag-triggered release workflows on protected branches/tags.
- **Activation Probes (When Triggered):**
  1. Benchmark `frame/` ARM64 (`glibc <= 2.39`) and `bridge/` multi-target builds on local Mac (`apple-container` / `tart`) and Windows (`Hyper-V` / isolated account) pools vs. GitHub-hosted runners.
  2. Configure separate per-OS pools (`vrlobby-linux-arm64`, `vrlobby-linux-x64`, `vrlobby-windows`, `vrlobby-macos`) and keep hosted fallback workflows if personal machines are offline.

---

### `IDEA-16` — Migrate Ideas / Tasks Backlog to Structured `kunchenguid/tasks-axi`

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `docs/IDEAS.md` (migration target: `backlog.md`), repo skills, [AGENTS.md](../AGENTS.md), `IDEA-07`
- **Proposed Goal:** Replace manual Markdown editing of `docs/IDEAS.md` with [`kunchenguid/tasks-axi`](https://github.com/kunchenguid/tasks-axi) (MIT) so both humans and coding agents manage `vr-lobby`'s ideas, probes, plans, dependencies, and holds through a human-readable `backlog.md` backed by terse, idempotent, low-token CLI mutations (`add`, `ready`, `start`, `block`, `hold`, `done --pr`, `show --full`, `prune`).
- **Current State & Links:**
  - Ideas are currently maintained by hand in `docs/IDEAS.md` (dozens of entries, with cross-references like `IDEA-04` → `IDEA-08`, `IDEA-01` → `IDEA-12`/`IDEA-13`, and contingent/deferred holds like `IDEA-15` and `frame/` decomposition).
  - Sibling AXI tools already in this backlog: `vision` (`IDEA-09`), `lavish-axi` (`IDEA-10`), and `chrome-devtools-axi` (`IDEA-11`).
- **Research Notes & Constraints:**
  - **Markdown stays the source of truth:** `tasks-axi` edits `backlog.md` in place with a byte-exact round-trip (and supports pluggable backends such as SQLite or remote trackers if ever needed), keeping git diffs clean and readable by humans.
  - **Token-efficient & safe agent mutations:** Uses compact TOON output (or `--json`), truncates long bodies on `list` (read full notes on demand with `show <id> --full`, deliberate replacement via `update --body-file --archive-body` into `note-archive.md`), and guarantees idempotent writes — avoiding full-file LLM rewrites that risk dropped or reordered items.
  - **First-class dependency graph & holds:** Native `block <id> --by <dep>` + `ready` queue + structured `hold <id> --reason "..." --until YYYY-MM-DD` (excluded from `ready` by default) directly model our cross-idea dependencies and deferred/contingent items (e.g., `IDEA-15` on Actions limits, deferred Rust `frame/` decomposition in `IDEA-04`).
  - **Agent integration & VR orchestrator synergy:** Installs cleanly via `npx skills add kunchenguid/tasks-axi --skill tasks-axi` (Node 20+ via `npx -y tasks-axi`), with optional `tasks-axi setup hooks` (`SessionStart` hook for Claude Code, Codex, OpenCode) that surfaces the live `in_flight` / `ready` / `queued` dashboard automatically. Pairs naturally with `IDEA-07` (ACP Orchestrator in VR can query `tasks-axi ready` / `list` and display a live task queue on the VR Agent Panel).
- **Probes & Migration Questions:**
  1. Install the `tasks-axi` skill (repo-local or global) and decide canonical file placement (`backlog.md` at repo root vs. `docs/backlog.md`) and `kind` taxonomy (e.g., `idea`, `probe`, `plan`, `ship`).
  2. Migrate the entries from `docs/IDEAS.md` into `backlog.md` with explicit `--by` dependency edges and structured `hold` reasons (leaving `docs/IDEAS.md` as a pointer or retiring it and updating [AGENTS.md](../AGENTS.md)).
  3. Verify `tasks-axi` works smoothly across Claude Code, T3 Code, and Codex (and optionally wire `SessionStart` hook for developers who want ambient backlog context).

---

### `IDEA-17` — Forward Steam Frame Eye Tracking (Gaze & Blinks) into the `web/` Client

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/src/avatar/`, `bridge/`, optional lightweight Steam Frame forwarder / OSC receiver (`IDEA-02`, `IDEA-06`, `IDEA-08`)
- **Proposed Goal:** Stream live eye-tracking data (gaze yaw/pitch and, where available, eyelid blink/openness) from a Valve Steam Frame headset into the `web/` client — whether `web/` is running on Windows Chrome over Steam Link or directly in Steam Frame's Chromium `157+` — so avatars in the web client display genuine eye contact and blinks instead of procedural gaze alone.
- **Current State & Links:**
  - Wire protocol and `web/` avatar rendering are **already eye-gaze ready**: [protocol/README.md](../protocol/README.md) (`0xA1` avatar packet: `AVATAR_FLAG_HAS_EYE_GAZE = 0x02`, `eye_gaze` `2×i8` `±60°`, `blink_flags` left/right/openness, plus ARKit-52), [jitterBuffer.ts](../web/src/avatar/jitterBuffer.ts) interpolates `eyeGazeDeg`, and [minimalBustRenderer.ts](../web/src/avatar/minimalBustRenderer.ts) already animates pupils from `eyeGazeDeg`.
  - Today [headAudioDriver.ts](../web/src/avatar/headAudioDriver.ts) only produces procedural gaze/blinks on `web/`.
  - Prior hardware/API research lives in [06-avatars-and-speech-facial-animation.md](research/06-avatars-and-speech-facial-animation.md) §1.5 & Q5 and [2026-12-26-steam-frame-probes.md](probes/2026-12-26-steam-frame-probes.md).
- **Research Notes & Constraints:**
  - **Why forwarding is required for `web/`:** Mainstream Chrome/Chromium WebXR does **not** expose raw `eye_gaze` / eye-tracking coordinates to browser JavaScript (neither over SteamVR on Windows nor in Steam Frame Chromium `157+`) due to W3C biometric privacy restrictions. Therefore, getting Steam Frame eye tracking into `web/` requires an opt-in local/bridge side-channel feeding `FaceDriver`.
  - **Two forwarding inputs to evaluate (can share one bridge input schema):**
    1. **OSC / VRCFT-style UDP bridge (Recommended first probe — unlocks hardware blinks too):** Community Steam Frame eye-tracking forwarders (such as `frameeyeosc` reading `/dev/shm/eye-server.mmap` or Steam Link OSC forwarding) emit gaze plus eyelid openness / hardware blinks over UDP OSC. Adding an opt-in **OSC listener** to `lobby-bridge` (`IDEA-02`) that forwards normalized `{ yawDeg, pitchDeg, leftBlink, rightBlink, openness }` over `/page` into `web/`'s `FaceDriver` works on Windows PCVR + Steam Link *and* generalizes to other eye-tracking headsets (Quest Pro, Bigscreen Beyond 2e, Vive Pro Eye).
    2. **Public OpenXR (`XR_EXT_eye_gaze_interaction`) lightweight forwarder:** Clean official Valve/Khronos API with zero private-ABI fragility, returning a single combined gaze ray (no hardware blinks/openness, so paired with procedural blinks). Can run as a tiny standalone helper without reviving the full native Rust `frame/` XR renderer.
  - **Privacy & fallback guardrails:** Eye tracking is biometric — keep it strictly **opt-in per player** (Wrist Menu toggle / `IDEA-06`), never auto-probe, keep traffic local/Tailnet-only, and fall back seamlessly to procedural gaze/blinks whenever the feed stops or is toggled off.
- **Probes & Planning Questions:**
  1. Verify what Steam Frame / Steam Link exposes natively to a Windows PCVR host (SteamVR OpenXR `XR_EXT_eye_gaze_interaction` vs. Steam Link / `frameeyeosc` OSC UDP) and measure end-to-end gaze latency and jitter.
  2. Define a small additive `/page` message (or local WS feed) from `lobby-bridge` → `web/src/avatar/` overriding `FaceDriver` gaze + `blink_flags` cleanly (fitting `IDEA-08`'s pluggable input seam).
  3. Verify calibration/coordinate alignment (head-local gaze ray yaw/pitch signs and clamping to `±60°`) on live hardware with two avatars facing each other.

---

### `IDEA-18` — "Reuse Before Reinventing" Rule & Curated Pluggable Library Catalog (e.g., `storytold/craft-libs`)

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** [AGENTS.md](../AGENTS.md), `VISION.md` (`IDEA-09`), `web/`, `bridge/` (`IDEA-02`), `frame/`, `IDEA-04`, `IDEA-06`, `IDEA-08`
- **Proposed Goal:** Establish an explicit project rule (in [AGENTS.md](../AGENTS.md) and/or `VISION.md`) requiring both humans and coding agents to **evaluate well-maintained existing libraries before writing custom infrastructure from scratch**, backed by a curated reference catalog of vetted pluggable components — using [`storytold/craft-libs`](https://github.com/storytold/craft-libs) as a flagship Rust reference catalog alongside vetted TypeScript/Web equivalents for `web/`.
- **Research Notes & Constraints:**
  - **What [`storytold/craft-libs`](https://github.com/storytold/craft-libs) offers:** An **Apache-2.0** Rust workspace (`278` crate manifests, Rust `1.95+`, edition `2024`, resolver `3`, Git-pinned rather than crates.io yet) built for the ArtCraft app suite with clean separation of pure library logic from app policy. Directly relevant crates for `vr-lobby`'s roadmap include:
    - **`craft-settings`:** `config.toml` storage with platform folders, atomic saves while running, backup/damaged-file recovery, and schema migrations (also `wasm32`-compatible) → strong candidate for `IDEA-06` and `IDEA-02`.
    - **`craft-atomic`:** Crash-safe atomic file writing/replacement with same-directory staging, `fsync`/`F_FULLFSYNC`, and Windows transient lock backoff → strong candidate for `IDEA-02`, `IDEA-05`, and `IDEA-06`.
    - **`craft-plugin-ui`:** Host-drawn declarative panels for plug-ins → relevant to `IDEA-08` and [ACP-AGENT-UI.md](ACP-AGENT-UI.md).
    - **`craft-agent` & `craft-ai-core`:** In-app loopback MCP agent host + pure, `wasm`-safe AI connection/model/tool/consent/history data contract → relevant to `IDEA-02` and `IDEA-07`.
    - **`craft-audio`** (WAV/Opus/AAC/FLAC), **`craft-text`** (line breaking, bidi), **`craft-ease`** (zero-dep easing & exact damped springs), **`craft-gpu-yuv`**, **`craft-keymap`**, and **`craft-web-api`/`craft-web-host`**.
  - **Adoption guardrails (avoid blind dependency sprawl):**
    - **Pin reproducibly:** For Git-hosted repos like `craft-libs` (where `v0.1.0` tag rollout is still settling), always pin an immutable 40-char commit SHA (`rev = "<sha>"`), commit `Cargo.lock`, and build with `--locked`.
    - **License & footprint gate:** Apache-2.0 is compatible with `vr-lobby`'s MIT crates (verify with `cargo-deny` in `IDEA-04`); still check transitive dependency weight, bundle size (`web/` WASM budget), and platform compatibility (`wasm32` / Windows / `glibc <= 2.39`).
    - **Web (`web/`) parity:** Since `craft-libs` is Rust-only and `web/` is the current focus ([AGENTS.md](../AGENTS.md)), the rule should cover **both** ecosystems — requiring a quick "existing library check" (vetted npm/Web packages + `craft-libs` / crates.io for Rust & WASM) before building custom solvers, config engines, atomic writers, UI primitives, or codecs.
    - **Keep pluggable seams (`IDEA-08`):** Wrap adopted third-party libraries behind small internal adapter interfaces so they remain swappable if an upstream library stalls or changes direction.
- **Probes & Planning Questions:**
  1. Draft a concise "Check Existing Implementations First" rule for [AGENTS.md](../AGENTS.md) (defining when to adopt vs. when to keep a small custom implementation, e.g., bundle-size/license/security triggers) and align it with `VISION.md` in tonight's `IDEA-09` session.
  2. Maintain a short curated "Approved / Reference Libraries" table (covering both `web/` TS packages and Rust catalogs like `storytold/craft-libs`), auditing specific candidates (`craft-settings`, `craft-atomic`, `craft-ai-core`) ahead of `IDEA-02` (`vr-lobby-bridge`) and `IDEA-06` (config engine).

---

### `IDEA-19` — Stronger OS-Level Agent Sandboxing & Cloud/WSL2 Runners (e.g., `strands-agents/box`)

- **Priority:** `TBD`
- **Status:** `Idea`
- **Update (2026-12-30):** Minimal Bridge now sandboxes hosted Claude Code and OpenCode by default (limited tools, private folders, a clean environment). That is containment by the agent's own settings and the environment, not by the operating system, which this idea is still about.
- **Scope:** `bridge/` (`IDEA-02`), static bridge sandboxing profiles (`IDEA-06`), T3 Code remote environments (`IDEA-07`), remote Linux cloud runners / Windows WSL2
- **Proposed Goal:** Upgrade agent containment from advisory ACP permission prompts and env-only isolation to **true OS-enforced sandboxing with default-deny egress/tool policies and out-of-box secret injection** (modeled on or wrapping [`strands-agents/box`](https://github.com/strands-agents/box/blob/main/docs/cli/how-box-works.md)) — both to harden `vr-lobby`'s hosted ACP agents and to provide a self-hosted **sandboxed cloud-runner workflow** so Windows users (e.g., friends currently using Claude Cloud in the Claude Windows app) can switch cleanly to **T3 Code + their Claude subscription** with safe autonomous ("YOLO") execution on remote Linux/cloud runners or WSL2.
- **Current State & Links:**
  - Today [ACP-AGENT-UI.md](ACP-AGENT-UI.md) §6.4 and [RUST-LOBBY-BRIDGE-PLAN.md](RUST-LOBBY-BRIDGE-PLAN.md) §1 explicitly document that ACP permission requests are **advisory only**; the bridge only enforces its own `fs/*` and `ui/` checks.
  - [isolation.rs](../bridge/crates/vr-lobby-bridge/src/acp/isolation.rs) isolates OpenCode's `HOME`/`XDG`/env/MCP config, **not** OS-level filesystem boundaries, localhost port access, arbitrary shell commands, or network egress.
- **Research Notes & Constraints:**
  - **What [`strands-agents/box`](https://github.com/strands-agents/box) gives us (Apache-2.0, Rust):**
    - **OS sandbox + external policy engine:** Restricts the agent's own file reads/writes at the OS level (blocking unrelated host files, keys, and `localhost` services) while checking every shell command, network host request, and **MCP tool call** against default-deny [Dogwood](https://dogwood-policy.github.io/dogwood/) (`policy.dw`) rules evaluated *outside* the model (including stateful rules such as hourly call caps), with full decision logs (`box runs history`).
    - **Zero-trust credential injection:** Secrets never enter the sandbox — the agent sees placeholders and Box injects real credentials only as approved requests leave the box.
    - **Composable profiles & packs (`@box/claude`, `@box/git`, `@box/npm`, Codex, Pi)** plus an embeddable Rust **`Box Core`** engine (`IDEA-18` reuse candidate for `vr-lobby-bridge`).
  - **Critical platform caveat (macOS + Linux only today):** `strands-agents/box` currently supports **macOS 15+ (Apple Silicon)** and **Linux ARM64 / x86-64** — **not native Windows**. That maps cleanly onto two strong paths for Windows users:
    1. **Sandboxed Linux Cloud/VPS Runners + Windows T3 Code (replaces Claude Cloud):** Run `box` (optionally inside a lightweight container/VM) on a remote Linux host — **our idle dedicated high-spec machine (`IDEA-20`) can serve as this self-hosted runner with zero ongoing VPS cost** — and connect the Windows T3 Code client via T3 Code's linked remote environments and/or `vr-lobby-bridge acp-relay` (`IDEA-02`). Gives autonomous cloud-runner ergonomics directly inside T3 Code without exposing the user's Windows PC.
    2. **Local WSL2 Linux Runner on Windows:** Run `box` inside WSL2 Ubuntu for low-latency local sandboxing while isolating agents from the Windows host filesystem (`C:\Users\...`) and credentials.
    3. **Native Windows bridge hardening (complementary):** For local Windows ACP subprocesses spawned directly by `vr-lobby-bridge` (`IDEA-02`), pair Windows Job Objects with restricted tokens / AppContainer (configured via `IDEA-06`'s static sandboxing profiles).
  - **Claude subscription compatibility check:** Verify how `@box/claude` works with a **Claude Pro/Max subscription (OAuth)** vs. API keys / Bedrock — specifically whether Box's egress credential-injection proxy handles OAuth token refresh cleanly or keeps OAuth inside profile-scoped storage.
- **Probes & Planning Questions:**
  1. **Claude subscription probe:** Test `box profile create claude` + `box run claude` on Linux (x86-64/ARM64) and macOS using a **Claude subscription login** (not just Bedrock/API key) and verify MCP pass-through (`vr-lobby` MCP + T3 Code MCP).
  2. **Windows T3 Code → Sandboxed Cloud Runner / WSL2 probe:** Connect a Windows T3 Code instance to a Linux cloud VPS (and WSL2) running `box`-wrapped Claude Code, testing autonomous runs, git worktrees/PR pushes, and Dogwood policy enforcement (blocking secret exfiltration and unauthorized hosts).
  3. **Bridge integration probe (`IDEA-02` / `IDEA-06`):** Evaluate wrapping `acp-relay` / local Linux/macOS ACP spawns in `box run` (or embedding `Box Core` in Rust `vr-lobby-bridge`), plus scoping native Windows AppContainer/restricted-token fallbacks for non-WSL2 users.

---

### `IDEA-20` — Provision Dedicated High-Spec Machine as Sandboxed Agent Runner, CI Runner & Shared Compute Host

- **Priority:** `TBD` *(on-demand — hardware is currently idle and available whenever we need extra compute or remote runners)*
- **Status:** `Idea`
- **Scope:** Dedicated off-repo compute host (Tailnet-attached), `IDEA-21` (Tailscale IaC backbone), `IDEA-19` (sandboxed agents), `IDEA-15` (`runner-up` CI), `IDEA-02` (`acp-relay` / `stt-relay`), `IDEA-10` (VR board compositor), `IDEA-13` (local models)
- **Proposed Goal:** Set up our currently empty, dedicated high-spec machine as an always-available **private compute, sandboxed coding-agent runner, and self-hosted CI host** on our Tailnet — absorbing heavy build/test/AI workloads off our personal VR PCs and laptops and serving as a zero-VPS-cost private "cloud runner" when needed.
- **Candidate Workloads:**
  - **Sandboxed coding-agent runners (`IDEA-19`):** Linux + `strands-agents/box` (or isolated per-user VMs/containers) linked into Windows/macOS T3 Code remote environments and `vr-lobby-bridge acp-relay` (`IDEA-02`), giving Windows users an on-demand private alternative to Claude Cloud using their own Claude subscription.
  - **Self-hosted ephemeral GitHub Actions CI (`IDEA-15`):** `kunchenguid/runner-up` with Docker or KVM ephemeral runners whenever GitHub Actions free-tier limits or slow Rust/Playwright queues bite (`IDEA-04`, `IDEA-05`).
  - **Shared low-latency side services:** Local `stt-relay` (Whisper/Parakeet/Canary for `IDEA-12`), local LLMs (Ollama for Freefall `IDEA-13` or fast helper tasks), offscreen Chromium rendering for shared VR `lavish-axi` boards (`IDEA-10`), and unattended Playwright/soak test runs.
- **Security & Hygiene Guardrails:**
  - **Public-repo safety ([agents/memory/README.md](../agents/memory/README.md)):** Never commit hostnames, IP addresses, Tailscale MagicDNS names, SSH usernames, or keys into `vr-lobby`.
  - **Strict tenant & workload isolation:** Isolate per-user agent accounts/VMs/profiles so one person's Claude OAuth credentials, SSH keys, and git state never mix with another's; enforce CPU/RAM budgets (cgroups / KVM limits / `runner-up` place budgets) so burst CI builds never starve live VR STT or interactive agent sessions; keep `runner-up`'s default fork-PR rejection enabled.
  - **Tailnet-only exposure:** Bind SSH, `acp-relay`, `stt-relay`, and remote T3 Code links strictly to Tailscale with key/bearer auth — no public internet exposure.
- **Setup Probes (When Ready to Provision):**
  1. Inventory machine specs (CPU, RAM, GPU/VRAM, storage) and pick base OS/hypervisor (e.g., Ubuntu 24.04 LTS + KVM/Docker or Proxmox) + Tailscale enrollment.
  2. Establish reproducible provisioning (minimal Ansible / cloud-init / shell runbook kept private outside the public repo) with resource partitions for interactive sandboxes vs. burst CI.
  3. Validate the first live workload: `strands-agents/box` + T3 Code remote environment (`IDEA-19`), followed by `runner-up` (`IDEA-15`) if/when CI minutes tighten.

---

### `IDEA-21` — Agent-Managed Tailscale Network Backbone (IaC ACLs, Grants & Cross-Account Service Sharing)

- **Priority:** `Contingent` *(adopt when multi-machine services / `IDEA-20` justify a formal network backbone)*
- **Status:** `Idea`
- **Scope:** Separate **private** IaC repository (never inside public `vr-lobby`), `IDEA-20` (dedicated compute host), `IDEA-19` (remote sandboxes), `IDEA-02` (`acp-relay` / `stt-relay`), `IDEA-01` (Moonlight/Apollo), `IDEA-11` (remote CDP)
- **Proposed Goal:** If we need a reliable private network backbone across our machines and services, standardize on **Tailscale** while keeping **separate personal Tailscale accounts** with selectively shared machines and services between friends — with all ACLs, `grants`, tags, auth keys, and service-sharing rules managed declaratively via **Infrastructure as Code (IaC)** so coding agents can propose, test, and apply network changes cleanly through PRs instead of manual Tailscale Admin Console clicks.
- **Research Notes & Constraints:**
  - **Keep `vr-lobby` core account-free (`IDEA-08`):** Core 2-player VR hangouts remain serverless and zero-account via embedded `tailcat` (`#invite=tc...`). This Tailscale backbone serves the optional power-user infrastructure layer (`IDEA-20` dedicated host, `IDEA-19` remote sandboxes, `IDEA-02` relays, `IDEA-01` cross-home Moonlight, `IDEA-11` remote CDP).
  - **Private IaC repo is mandatory ([agents/memory/README.md](../agents/memory/README.md)):** Tailscale policy files contain personal emails, tailnet identifiers, and topology metadata — store IaC in a dedicated **private** repository (per personal tailnet, or one shared private repo with separate state/workspaces per tailnet), never in `vr-lobby`.
  - **Agent-friendly IaC stack:**
    - **OpenTofu / Terraform (`tailscale/tailscale` provider) + HuJSON `policy.hujson` (`grants` + `tests`):** Declaratively define `tagOwners`, modern fine-grained **`grants`** (source → destination → exact ports/app capabilities), `autoApprovers`, DNS/MagicDNS, ephemeral pre-auth keys (`tailscale_tailnet_key`) for `IDEA-20` VMs/containers, and **inline policy `tests`** asserting both allowed paths (e.g., friend can reach `tag:vr-sandbox` and `tag:vr-stt`) and denied paths (friend can *never* reach `tag:personal-pc`).
    - **GitOps PR safety for agent edits:** Authenticate CI with tightly scoped **Tailscale OAuth Clients / Workload Identity Federation** (`policy_file`, `devices:core`, `auth_keys` — never master API keys). Agents open PRs → GitHub Actions runs `tofu plan` + Tailscale ACL policy tests (`gitops-acl-action` / `tofu validate`) → human reviews the diff and merges → automatic apply on `main`.
  - **Cross-personal-tailnet sharing mechanics (key nuance):**
    - Sharing between two independent personal accounts uses Tailscale **node sharing** (`autogroup:shared` or recipient user principal in the sharer's `grants`); internal tags/groups do not traverse tailnet boundaries, and an initial invite acceptance is typically a one-time handshake.
    - **Per-service granularity instead of whole-host exposure:** Rather than sharing an entire beefy host (`IDEA-20`) flat, expose discrete services as dedicated tagged nodes (via lightweight `tailscaled` sidecar containers, `tsnet`, or Tailscale Services / `tailscale serve`) — e.g., `vr-stt`, `vr-sandbox-p2`, `vr-lavish-board` — so `grants` in IaC strictly control *which* service and *which* ports each person can reach, and revoking/adding a service is a 3-line PR.
- **Probes & Planning Questions:**
  1. Verify exact cross-tailnet sharing automation boundaries on personal Tailscale Free/Personal plans (how many shared nodes/users, whether share-invite creation can be API/Terraform-driven vs. one-time link accept, and whether per-service `tsnet` / Docker `tailscaled` sidecars fit cleanly within device/share limits).
  2. Prototype a minimal private OpenTofu + `policy.hujson` GitOps repo with scoped OAuth credentials, declarative `grants` + negative security `tests`, and PR `tofu plan` validation so an agent can safely propose ACL edits without direct apply privileges.
  3. Define a standard service-tagging convention (`tag:vr-host`, `tag:vr-sandbox`, `tag:vr-stt`, `tag:vr-ci`, `tag:vr-board`) for `IDEA-20` workloads.

---

### `IDEA-22` — Standard, Agent-Friendly Framework for Spawned VR Objects & Windows

- **Priority:** `TBD`
- **Status:** `In Progress` *(2026-12-29: windows agents write in OpenUI Lang, notices in VR and object prototypes are built; not yet tried in a headset)*
- **Scope:** `web/`, `frame/`, `protocol/`, `bridge/`, `IDEA-01`, `IDEA-08`, `IDEA-10`
- **Proposed Goal:** Give everything spawned in VR one standard framework of reusable, composable primitives that agents can easily build with. The first example is standard window handling: a window that can be spawned and resized, with any 2D content pushed into it, such as a screen share, an HTML page renderer or a Markdown renderer (something like [`thesysdev/openui`](https://github.com/thesysdev/openui)).
- **Standard bubbles and status (added 2026-12-29):** the common interface elements are reworked into one standard set too, starting with the bubbles. One of them shows status, including the typing status, so that every feature says what it is doing the same way. Bubbles today are each drawn by their own code, for example the talk and dictation strip ([talkIndicator.ts](../web/src/world/talkIndicator.ts)) and the captions ([captionPanel.ts](../web/src/world/captionPanel.ts)); `IDEA-26`'s thought bubbles should use the same element. Open: which states it covers (listening, transcribing, typing into a field, agent working, errors), and whether it sits in view or beside what it is about.
- **Scope clarified (2026-12-29):** the framework is for all UI elements, not only the bubbles, with something like OpenUI as the basis for how elements are created.
- **Current State & Links:** Pieces exist separately: resizable, shareable conversation windows ([chatWindow.ts](../web/src/world/chatWindow.ts)), the agent-written JSON panel ([agent-ui.md](../protocol/agent-ui.md)) and Agent World objects ([world.md](../protocol/world.md)).
- **Research Notes & Constraints** *(quick look, 2026-12-28; nothing found that covers the whole idea)*:
  - **VR windows:** [`realitycollective/WebXR-UIExtensions`](https://github.com/realitycollective/WebXR-UIExtensions) (MIT) is the closest match: movable, resizable, snappable windows with adapters for plain Three.js, Meta IWSDK and Google XR Blocks. It looks very early (47 commits, 0 stars), and no Markdown, HTML, video or screen-share surfaces are stated.
  - **XR toolkits:** [Meta Immersive Web SDK](https://github.com/meta/immersive-web-sdk) (MIT, Three.js, spatial panels in UIKitML) and [Google XR Blocks](https://github.com/google/xrblocks) (Apache-2.0, flex-layout spatial cards).
  - **Agent-authored UI, not XR:** [`thesysdev/openui`](https://github.com/thesysdev/openui) (MIT; streaming UI language with a framework-independent parser, `@openuidev/lang-core`, and DOM and native-app renderers), [A2UI](https://github.com/a2ui-project/a2ui) (Apache-2.0; UI as data drawn from a component catalog) and [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) (HTML in a sandboxed iframe).
  - **HTML content:** Chrome 157 ships [HTML-in-Canvas](https://www.infoq.com/news/2026/12/chrome-html-in-canvas/), which draws live DOM into canvas and WebGL. It excludes cross-origin content, and WebXR use is unverified. This may change the rendering constraint recorded in `IDEA-10`.
- **Probes & Planning Questions:** Research, plan and what is built so far: [COMMON-UI.md](COMMON-UI.md) (2026-12-29).

---

### `IDEA-23` — See a Private, Shared Ideas Repository Inside the Lobby

- **Priority:** `TBD`
- **Status:** `In Progress` *(2026-12-30: minimal version built, Minimal Bridge only; not yet tried with a real clone or on a headset)*
- **Scope:** `bridge/`, `web/`, `protocol/`, `IDEA-02`, `IDEA-10`, `IDEA-22`
- **Proposed Goal:** The two players keep private ideas in a separate private Git repository and want to read them together in VR without sharing a screen. The repository stays private, and each player's agent is how it is edited.
- **Decided (2026-12-28):** each player may keep a local clone, synced with their already signed-in GitHub CLI. The lobby page never talks to GitHub or holds a token.
- **Current State & Links:**
  - **Built:** one player's bridge reads the local clone and pulls it on demand ([setup](../minimal-bridge/README.md#ideas-repository)); the page lists the Markdown files and shows one at a time in a window ([ideasViewerImpl.ts](../web/src/world/ideasViewerImpl.ts)), which the owner can share with the other player. No bridge code or protocol change.
  - `node.projects` already gives the hosted agent a folder beside its workspace ([bridge README](../bridge/README.md#the-hosted-agent)).
  - A conversation window can already be shown to the other player, with shared scrolling ([chatWindow.ts](../web/src/world/chatWindow.ts), [chatShare.ts](../web/src/world/chatShare.ts)).
- **Research Notes & Constraints** *(quick look, 2026-12-28; nothing below has been tried)*:
  - **Nothing private may enter this repository** or its Pages deploy, which are public: no content, snapshots or test fixtures from the private one.
  - **Try first, no code:** each player clones the private repository (`gh repo clone`), runs `gh auth setup-git` once so that plain `git pull` and `git push` use that sign-in, adds `<clone>` to `node.projects` in `config.toml`, asks the agent to pull and list the ideas, and shows that conversation window to the other. What is shown goes to the other player over the peer connection.
  - **An isolated OpenCode agent does not see that sign-in:** the bridge gives it its own `HOME` ([isolation.rs](../bridge/crates/vr-lobby-bridge/src/acp/isolation.rs)), so it cannot pull or push without extra setup.
  - **Likely next step, a read-only ideas board:** the bridge reads the Markdown from the local clone, pulls now and then, and sends it to its own player's page, which draws a scrollable window. No agent turn is needed to look, and since each player loads their own copy, the lobby protocol need not carry the content. Edits still go through the agent.
  - **The agent panel is a poor fit for a long list:** v1 has no list or scrolling and caps a widget at 2 000 characters ([agent-ui.md](../protocol/agent-ui.md)).
  - **Both routes need a bridge** that the player's page can reach, with the clone on the bridge's computer.
- **Probes & Planning Questions:**
  1. Run the no-code route with both players: is the list readable in the headset, and is asking the agent quick enough?
  2. Can each player run a bridge wherever they actually use the lobby? If not, showing one player's window to the other is the fallback.
  3. If a board is worth building: one player's window shown to both (shared scroll, possibly pointing at an item), or each their own copy?
  4. Which window primitive should it use (`IDEA-22`, `IDEA-10`)?

---

### `IDEA-24` — Puppets / NPCs as Small Robots with Their Own Neural Networks, Directed by LLMs

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/`, `protocol/world.md`, `bridge/`, `IDEA-03`
- **Proposed Goal:** Puppets or NPCs in the room that behave like small robots: each has its own neural network that moves its body, and an LLM chooses its high-level actions ("go to the table", "wave", "pick up the ball").
- **Current State & Links:**
  - Agents can already build in the room and run scripts there ([AGENT-WORLD.md](AGENT-WORLD.md), [guide](AGENT-WORLD-GUIDE.md)).
  - A script moves only `kinematic` bodies and things without a body ([WORLD-PHYSICS.md](WORLD-PHYSICS.md)). We found no joints or motors in the world model, so a physically simulated, self-balancing puppet would need engine and protocol work. Rapier, one of our engines, has joints of its own.
- **Research Notes & Constraints** *(quick look, 2026-12-28; search results only, nothing tried, licenses not checked)*:
  - **The split is well established:** an LLM plans slowly and a small trained policy acts every few frames. [UniHSI](https://github.com/OpenRobotLab/UniHSI) (LLM planner over one physics-based humanoid controller) and [CLoSD](https://arxiv.org/html/2410.03441v1) (a diffusion planner, not an LLM, steering an RL physics controller from text) are close examples.
  - **Small policies can run in the browser:** [mjswan](https://pypi.org/project/mjswan/) and [muwanx](https://pypi.org/project/muwanx/) run MuJoCo (WebAssembly) with ONNX policy inference and three.js. They use a different physics engine from ours, and a policy trained under one simulator may behave differently in another.
  - **The hard part is training the body,** not the LLM link: each body shape generally needs its own trained policy (offline, on a GPU), unless a general one is used.
  - **One side should run each brain,** as with rule sets today, and the other sees poses. The LLM is too slow for frame-by-frame control.
  - **Frame budget:** inference and extra bodies must fit beside rendering on the headset.
- **Probes & Planning Questions:**
  1. What is the network for: balance and walking in real physics, or also choosing small behaviors? And how does it connect to other work on puppets?
  2. Cheapest first step, no network: a `kinematic` puppet with a few scripted actions (walk to, look at, wave) that the agent calls. Is that already fun?
  3. If it is, spike one jointed puppet in Rapier with a tiny policy (standing, then walking): is it stable at our step rate, and what does it cost per puppet on the headset?

---

### `IDEA-25` — Puppets and Embodied Agents

- **Priority:** `TBD`
- **Status:** `In Progress` *(all five steps built; not yet tried in a headset)*
- **Scope:** `web/src/world/`, `bridge/`, `web/src/minimalBridge/`, `protocol/world.md`
- **Proposed Goal:** Heads in the room that agents and scripts move and see from, one of which can be an agent's body, as steps towards agents that play games.
- **Current State & Links:** Design, status, open questions and research: [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md). The headset check is part of `IDEA-39`.

---

### `IDEA-26` — Puppet Thought Bubbles (Live Session Activity Above the Head)

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/src/world/`, `bridge/`, `protocol/world.md`, `IDEA-25`
- **Proposed Goal:** Each puppet shows its name above its head. When a puppet is attached to an agent session, what that session is doing (thinking, running commands, searching, writing its answer and so on) appears live in a thought bubble above the head, so the agent's work can be seen in the world.
- **Decided (2026-12-29):** the friend sees the bubbles too, not only the puppet's owner.
- **Current State & Links** *(read from the code, 2026-12-29)*:
  - The name over a puppet's head already exists, and so does a plate with what the agent says (`lobby_say` and a turn's answer), shown for 8 seconds to the puppet's owner only ([actorView.ts](../web/src/world/actorView.ts), [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md) §3). A body otherwise shows only that it is `working` or `asking`.
  - For a hosted (ACP) session the bridge already receives thought chunks, tool calls with their titles, and answer chunks ([host.rs](../bridge/crates/vr-lobby-bridge/src/acp/host.rs)). Thoughts and answer chunks reach the owner's page as `agent_reply` ([agent-ui.md](../protocol/agent-ui.md)), and the current tool title is kept as the session's `activity`. So the owner's own view may need no new protocol.
- **Research Notes & Constraints:**
  - **Agents that connect by themselves over MCP** send the bridge only their tool calls to it, not their thoughts, commands or searches. Showing those would need something on the agent's side that reports them (such as harness hooks or a new tool). Not researched.
  - **Showing bubbles to the friend** needs a new message under the [one-version-back rule](../protocol/README.md#versioning). Thoughts and command lines can hold private paths, file contents or secrets, and today what an agent says over its body is for its owner only ([EMBODIED-AGENTS.md](EMBODIED-AGENTS.md) §1 and §7, to be updated when this is built).
  - **A bubble is small.** It needs short lines, a limit on length and update rate, and something sensible with several puppets close together, legible on the headset.
- **Probes & Planning Questions:**
  1. Does the friend get the same full text as the owner? Is there a switch for the owner to stop sharing, and is anything that looks like a secret removed first?
  2. What goes in it: the latest line only, or a few recent ones? Does the thought bubble look different from the plate for what the agent says?
  3. First step: draw the hosted session's thoughts and tool titles over its body on the owner's page, then send them to the friend. Is it readable in a headset?

---

### `IDEA-27` — Slap a Puppet on the Head to Pause Its Voice

- **Priority:** `TBD`
- **Status:** `Idea` *(probed by reading the code, 2026-12-28; nothing built or tried)*
- **Scope:** `web/src/world/`, `web/src/xr/`, `web/src/main.ts`, `protocol/world.md`, `protocol/schema.json`. No bridge change. Not `frame/`, which plays no agent voices.
- **Proposed Goal:** While an agent is speaking aloud, either player slaps its body on the head and the audio **pauses for both players** (it is not muted or thrown away). A second control, on the wrist menu or on the puppet, lets either player resume it, again for both. Pausing matters most.
- **Decided (2026-12-28):** pause and resume are shared. Either player may slap either player's puppet.
- **Current State & Links:**
  - **Playback is all in the page.** The bridge makes one whole clip per thing said ([voice/](../bridge/crates/vr-lobby-bridge/src/voice/mod.rs), at most 600 characters of text) and sends it with the `speak` op. [agentVoice.ts](../web/src/world/agentVoice.ts) decodes it into an `AudioBuffer` and plays it from the puppet's head, one at a time per speaker, with at most 3 waiting. It has `stop()`, but no pause.
  - **The friend plays their own copy**, sent in parts over the `world` channel ([voiceShare.ts](../web/src/world/voiceShare.ts)).
  - **Puppet heads are only drawn:** a 0.1 m sphere at `actor.pos` ([actorView.ts](../web/src/world/actorView.ts)). They are not world entities and have no physics collider. The only interaction is the pointer, on this player's own agent bodies (it chooses whom to talk to). No touch, slap or grab event exists for a puppet.
  - **Hand positions are there to use:** `lobbyScene.getSeatLocalHands()` gives the wrist for tracked hands and the grip pose for controllers, and `seatToRoom` puts it in the puppets' frame (as `describePlayers` in [main.ts](../web/src/main.ts) does). [worldInteract.ts](../web/src/world/worldInteract.ts) estimates hand velocity only for held things (throws).
  - **Related controls:** `Voices: on/muted` on the wrist menu ([wristMenu.ts](../web/src/xr/wristMenu.ts)) and `Agent Voices` on the page stop everything and drop what waits. Stop on the hosted agent's panel cancels its turn, but not audio the page already has.
- **Research Notes & Constraints:**
  - **Feasible, small to medium; no bridge change.** Web Audio has no pause on a buffer source: stop it, keep the offset (`context.currentTime` minus the start time, added up over several pauses) and start a new source on the same buffer at that offset. Suspending the `AudioContext` would not do, as it also holds other sound on the page.
  - **Pause belongs to the speaker, not the clip.** A clip can still be in synthesis, or on its way to the friend, when the slap lands. It must join the queue of a paused speaker and not start.
  - **The agent is not cut off.** It goes on generating, its words still appear at once (plate, captions, chat), and the bridge goes on sending clips: `speak` answers once the clip is decoded, not once it is played. After resume the player hears old speech that the text may have left behind.
  - **A long pause loses speech** with today's limits: beyond 3 waiting clips the oldest is dropped. The paused clip itself is kept.
  - **Speaker to puppet:** this side's voices are keyed by conversation and reach a body through `bodies`; the friend's are keyed `their:<puppet id>`. A slap has to look this up in reverse. An agent without a body is heard in no place and has no head, so it needs the wrist control.
  - **Detecting a slap:** a hand near the head sphere (about 0.15 m, to allow for the hand's size) while moving fast towards it, relative to the head, since puppets move; then a short cooldown. Speed is what tells a slap from a touch or a reach past. A tracked hand's wrist is well behind its palm, so use a palm joint where there is one. No haptics exist anywhere in `web/` yet; a controller buzz and a "paused" mark over the head would be new.
  - **Outside VR** there are no hands. The wrist-style control needs a page button, or the pointer press on a speaking puppet could pause it (today it selects whom to talk to).
  - **The sync goes page to page.** A bridge talks only to its own player's page ([bridge-v2.md](../protocol/bridge-v2.md)), so this belongs on the `world` channel next to the voice itself ([voiceShare.ts](../web/src/world/voiceShare.ts)).
  - **Not verified:** that the hand poses are good enough for a fast swing on the Steam Frame (tracking can drop out during quick movement), and any threshold.
- **Shared Pause (proposed design, not built):**
  - **The puppet's owner keeps the state**, per puppet: paused or not. Its page applies both players' slaps and resumes in the order they reach it, so two at once cannot leave the players disagreeing.
  - **Two optional messages.** The friend asks ("pause" or "resume" your puppet `actor`), and the owner states what holds (my puppet `actor` is or is not paused). Both say which way, never "toggle". The friend's page pauses at once and then follows the owner's answer.
  - **Share the state, not the playback position.** The friend's copy starts later than the owner's, by the time the sound takes to arrive. If each page stops and resumes at its own offset, neither loses words and no clocks need to agree.
  - **Clips still on the way** (in synthesis, or partly sent) wait at a paused puppet on both sides.
  - **Muted players.** An owner with voices off still holds and states the pause, as their page sends the friend the sound anyway. A friend with voices off should still see the "paused" mark.
  - **A slap on a silent puppet does nothing**, or the next thing it says would be held. The friend can still be hearing a clip that has ended for the owner, so the owner accepts the friend's pause even then.
  - **Reconnect:** the owner states a pause again after `world_hello`; the friend forgets it when the peer leaves. A removed puppet takes its state with it. A page reload forgets it.
  - **Version skew:** an N-1 page drops unknown message types ([world.md](../protocol/world.md)), so an old friend goes on hearing the voice and an old owner ignores the request. Check that this is an acceptable way to degrade under [protocol versioning](../protocol/README.md#versioning); if not, it needs a new number. Test N against N-1 either way.
  - **A dropped message** (the channel drops what it cannot take) leaves the two sides different until the next slap or resume. The build should decide whether that is good enough or the state is sent again.
- **Probes & Planning Questions:**
  1. Resume: wrist button, a second gentle pat on the head, or both? Does a paused voice expire, or give way to the next reply?
  2. The friend's slap is not limited because of the friend (the two trust each other, [AGENTS.md](../AGENTS.md)); a short cooldown only if one swing is counted twice.
  3. Should a slap do more, such as also cancelling a hosted agent's turn? The request as made is pause only.
  4. First step: `pause` and `resume` per speaker in `AgentVoice`, then the two messages in `VoiceShare`, with tests, and a wrist button. Then the slap, with speed and distance tuned in a headset.

---

### `IDEA-28` — Talk to Each Other's Agents

- **Priority:** `TBD`
- **Status:** `In Progress` *(2026-12-30: on Minimal Bridge the friend can face a persona and talk or type to it, and can use a panel its owner shares. Agents that are no personas are spoken to the same way, and nothing is allowed first, as decided below; only the old bridge still asks for its personas. What runs commands on the owner's computer is still theirs to approve. An agent is told who spoke or pressed, by name, and decides for itself what to do about the friend's requests; an agent that asks with `lobby_next_request` gets it as `from`. The notes below are from before this)*
- **Scope:** `web/src/world/`, `web/src/protocol/`, `web/src/main.ts`, `protocol/` (peer and page-to-bridge), `bridge/`. Not `frame/`.
- **Proposed Goal:** Each player can talk or type to the other player's agent: tell it what to work on, give it instructions or pass it a message, and see or hear what it answers.
- **Decided (2026-12-28):** high trust between friends. Assume both are happy for either to talk to their agent: no permissions, consent gates or abuse measures for now.
- **Current State & Links:**
  - **An agent only hears its own player.** A request goes page to bridge as `acp.request` ([agentLink.ts](../web/src/world/agentLink.ts), [bridge-v2.md](../protocol/bridge-v2.md)), and the two bridges never talk to each other. The friend needs no bridge at all today.
  - **The friend hears you talk to your agent** ([AGENT-WORLD.md](AGENT-WORLD.md)), but their agent is not given it. [world.md](../protocol/world.md) still says the voice track is silent then, which looks out of date.
  - **The friend can already see some of it:** a chat window you choose to share, read and scroll only ([chatShare.ts](../web/src/world/chatShare.ts)), your puppets ([actors.ts](../web/src/world/actors.ts)), and your agent's spoken voice from its body if they turned voices on ([voiceShare.ts](../web/src/world/voiceShare.ts)). The words over a puppet's head are for its owner only.
  - **Choosing whom to talk to** works by the `To:` control, a chat window, or pointing at one of your own bodies ([actorView.ts](../web/src/world/actorView.ts)). The friend's bodies cannot be pointed at.
- **Options for the Route:**
  - **A. Page relays to page, then to the owner's own bridge (recommended).** The speaker's page sends the text to the owner's page over the peer connection; the owner's page hands it to its bridge like any request. Uses links that exist. Works only while both are in the lobby.
  - **B. Bridge to bridge** (or one agent connecting to the other player's bridge as an MCP server). Works without a headset on and allows agents to talk to agents, but needs a way to reach the other machine and a new protocol. A later step.
  - **C. Owner's side listens to the friend's voice.** The friend holds a control and the owner's page sends their incoming audio to the owner's speech to text. The friend needs no bridge, but it is more moving parts than sending text.
- **Sketch for A (not built):**
  - **What crosses between pages:** which of my agents can be talked to (puppet or conversation, name, busy or not); a request (target, text, typed or spoken); and an answer saying delivered, waiting or why not. A page that does not know a `control` message drops it, so without that answer a request would vanish silently.
  - **Speech:** the speaker's own bridge writes it down, as now, and only the text is sent. A speaker without speech to text types.
  - **Who said it:** `peer_id` is in the request, but the hosted agent's prompt and the chat line do not say who spoke. The bridge should pass the friend's name ("Abe says: …") and keep it on the chat line.
  - **Which conversation:** `PageRequest` has `to` (an agent) but no conversation, and a hosted request goes to the conversation in front ([player.rs](../bridge/crates/vr-lobby-bridge/src/hosted/player.rs)). Without a new field, the friend would get whatever the owner last looked at, or the owner's view would have to jump.
  - **The answer back:** voice from the body works already (when voices are on). Text needs either the words over the puppet's head sent to the friend, or the conversation's window shared with them.
- **Research Notes & Constraints:**
  - **Feasible, medium.** The request path is short. Most of the work is addressing, showing answers, and attribution.
  - **Versioning** ([rule](../protocol/README.md#versioning)): new peer messages need the N-1 case handled (an old friend is never offered). A new request field needs the bridge to say it understands it: the current one ignores unknown fields, so it would take a friend's words as its owner's.
  - **Hosted and MCP agents differ.** A hosted agent gets the request at once or after its turn. An agent that connected by itself gets it only when it calls `lobby_next_request`, and its `lobby_say` does not say whom it answers.
  - **Permission prompts** of a hosted agent appear only to its owner, so a friend's task can stall until the owner answers. Auto-approve avoids that.
  - **Spoken lobby commands:** a spoken request that is wholly a command (such as for the conversations) is carried out by the bridge itself ([host_commands.rs](../bridge/crates/vr-lobby-bridge/src/host_commands.rs)). Decide whether a friend's words count.
  - **Overlaps:** `IDEA-26` (the friend seeing what an agent is doing) and `IDEA-27` (shared control of its voice).
- **Probes & Planning Questions:**
  1. How does a player choose the friend's agent: point at its body and hold the talk control, the `To:` control, its shared chat window, or all three?
  2. Is the target one particular agent (a body, a conversation) or just "Abe's agent", whichever is in front?
  3. What comes back: voice only, words over the head, or the whole conversation window? A window shows its earlier history too.
  4. Is a task for the friend's agent run in a conversation of its own, so it does not mix into the owner's work?
  5. Should the owner see or hear that the friend said something to their agent, and when?
  6. Is a message ever for later (the owner is away or the agent is off), and should agents be able to send each other messages (route B)?
  7. First step: typed or spoken text to the friend's front hosted agent, named as theirs, with delivery shown and the answer heard or shown back.

---

### `IDEA-29` — Saved Places for Puppets

- **Priority:** `TBD`
- **Status:** `Idea` *(probed by reading the code, 2026-12-28; nothing built)*
- **Update (2026-12-30):** players can now move puppets by their handle, and a body's place survives a reload. What is left is named spots to send one back to; the statements below that a player cannot move a puppet and that nothing is kept are out of date.
- **Scope:** `web/src/world/`, `web/src/xr/`, `web/src/main.ts`. No protocol or bridge change for a first step. Not `frame/`.
- **Proposed Goal:** A player saves where an agent's puppet belongs and sends it back there when they like, such as a wrist-menu "Next to my screen", without asking the agent each time.
- **Current State & Links:**
  - **Puppets are moved by agents and scripts only** ([actors.ts](../web/src/world/actors.ts): `moveTo`, `lookAt`, `setPose`). A player can make one a conversation's body and take it away again, but cannot move it. A new body appears where the conversation's window stands, or 1.2 m ahead (`toggleBody` in [main.ts](../web/src/main.ts)).
  - **Nothing about puppets is kept.** They and the body attachments live in the page's memory; the live-update handoff does not carry them, so a reload or an update loses them.
  - **The friend needs nothing new:** a moved puppet reaches their page as `world_actor` ([world.md](../protocol/world.md)).
  - **Screens stand at fixed places by seat and layout** ([lobbyScene.ts](../web/src/scene/lobbyScene.ts) `applyLayout`): the host's on the left, the guest's on the right.
  - **The wrist menu has a place for this:** since 2026-12-29 it is tabs with one page each ([xr/menu/pages.ts](../web/src/xr/menu/pages.ts)); the **Agent** page has a little room left below its rows.
- **What to Store (proposal):** places, not puppets. Each has a name, what it is relative to, an offset and a facing.

  | Field | Meaning |
  |---|---|
  | `name` | "Next to my screen", or a numbered slot |
  | `anchor` | `my-screen`, `my-seat` or `room` |
  | `offset` | Position (of the puppet's eyes) in the anchor's frame |
  | `facing` | Towards me, or a fixed direction in the anchor's frame |

- **Research Notes & Constraints:**
  - **Feasible, small.** A recall is one `moveTo` and one `lookAt` on this player's own puppet.
  - **Relative, not room coordinates.** "Next to my screen" is on the left when you host and on the right when you join, and moves with the layout. A raw position would be beside the friend's screen half the time.
  - **Do not key a place to a puppet.** Puppet ids (`p1`, …) are new each time, conversation keys (`c1`, …) come from the bridge, and names follow conversation titles. A recall acts on the body of the conversation that is talked to.
  - **Storage:** the page's `localStorage`, per player, like the backdrop choice. It works without the bridge and needs no sync; another browser or profile starts empty. Keeping places in the bridge's configuration directory would let agents use them by name, at the cost of a new op and protocol work.
  - **When to apply:** when the player asks, and when a body is created (its default place). Never continuously, or it fights the agent. After a layout or seat change, move only a puppet that is still standing at its place.
  - **Others can move it again.** The last command counts, so an agent or a `follow` script may take it away at once. A recall also ends a grab or put that is under way.
  - **Saving without moving puppets by hand:** save where the puppet now stands (after asking the agent once), or where the player's head is. Dragging a puppet with the pointer would be new, and easier to use.
- **Wrist Menu (proposal):** a `Places` list, opened from the Agent page, listing the built-in "Next to my screen", "In front of me" and "Beside me" and a few saved slots, each with "save here". Alternatively a single button for the default place, which needs far less room. The page needs the same control.
- **Probes & Planning Questions:**
  1. Which puppet does a tap move: the body talked to, the one pointed at, or all of this player's bodies (spread out so they do not overlap)?
  2. One place per agent, or shared places that any body can be sent to?
  3. Should a new body go to the default place by itself, and should bodies themselves come back after a reload? The latter needs conversations to be recognised again.
  4. Should agents know the places by name, so "go to your spot" works?
  5. May a player place the friend's puppet? Today each side moves only its own, so that needs a request message.
  6. First step: the built-in "Next to my screen" alone, as one wrist button; then saved slots.

---

### `IDEA-30` — Replay a Good Shot in Redneck Golf

- **Priority:** `TBD`
- **Status:** `Idea` *(probed by reading the rules code, 2026-12-28; the `rgolf` script itself was not read, and nothing was built)*
- **Scope:** First step: the `rgolf` rule script alone. A general replay: also `web/src/world/`, `web/src/xr/`, `protocol/world.md`.
- **Proposed Goal:** A player who is proud of a throw can play it back for the other, who sees the ball fly again in the room.
- **Current State & Links:**
  - **`rgolf` is not in this repository.** It is an agent's rule set, and runs on the friend's page. Which entities it has, how it moves the balls, whether it is loaded as shared and how it scores need reading on that page.
  - **Rule scripts** ([AGENT-WORLD.md §8](AGENT-WORLD.md), [guide](AGENT-WORLD-GUIDE.md#rules-that-run-in-the-room)) can read entity poses up to 30 times a second, hear `grab` and `release`, spawn entities and move them with `setPose`. What a script moves reaches the friend's page. `setPose` does not count against the 200 calls a second.
  - **A script's memory is lost** on a reload or live update; only `world.vars` survive an update (64, text up to 200 characters). A saved game keeps the source and first variables only ([savedGames.ts](../web/src/world/rules/savedGames.ts)).
  - **An earlier built-in Redneck Golf** that sends each throw's starting numbers and simulates the flight on both pages is on an unmerged branch (commit `7b75bf8`), not on `main`.
- **What to Record (options):**
  - **A. Poses over time (recommended):** the positions of the thrown pieces at each tick, from release to rest. It shows exactly what happened, whatever moved them.
  - **B. The release, simulated again:** tiny, but a second run need not match the first: the engine, frame timing and what already hangs on the ladder all differ.
- **Where to Build It (options):**
  - **1. In the `rgolf` script (recommended first):** record in the script's memory, then spawn translucent ghosts (no `body`, their own id and tag) and move them along the recording. No page or protocol change, and both players see it.
  - **2. A page feature for any game:** the page keeps the last seconds of everything that moves, with a wrist-menu "Replay my last throw". Works in every game and can keep best shots, but is much more work.
- **Research Notes & Constraints:**
  - **Feasible, small for option 1**, if the script can see the flight it wants to replay. Seen by reading the code, not tried.
  - **Who records:** the page whose script simulates the shot. If `rgolf` is shared, each copy records its own player's throws and needs to tell the other which shot is the latest. If not, the home records both.
  - **Scoring must not see ghosts.** Give them another tag than the balls, and no body, so they collide with nothing and set off no sensor. Keep the game's tag too, if putting the game away should remove them.
  - **The course has moved on.** Ghosts fly over the ladder as it is now. A ghost that ends on a rung may overlap a ball hung there since, or hang where nothing now holds it.
  - **Interruptions:** decide what a new throw does to a running replay (simplest: the replay ends). One replay at a time.
  - **Size:** a few seconds of a few pieces is some kilobytes. Keeping one best shot in `world.vars` needs packing; a lasting list of best shots needs page storage.
- **Trigger (proposal):** a "Replay" button object by the throwing line, which either player grabs (a script hears that today), or asking the agent. A wrist-menu entry needs page code.
- **Probes & Planning Questions:**
  1. Read `rgolf`: what are the thrown pieces (and any string between them), who simulates them, and is it shared?
  2. Which shot is replayed: the last one, the best scoring one, or one the player marks as a keeper?
  3. Only the thrower may replay it, or either player?
  4. In place in the room at real speed, or also slow motion, a trail, or a caption such as "Abe's 3-pointer"?
  5. Should best shots outlive the session?
  6. First step: replay the last throw from a button object, inside `rgolf`.

---

### `IDEA-31` — Puppet Voices Follow Your Gaze

- **Priority:** `TBD`
- **Status:** `In Progress` *(2026-12-28: built in `web/` with the falloff below and unit tests; not yet heard on a headset or in a browser, so the numbers are untuned)*
- **Scope:** `web/src/world/agentVoice.ts` and its test, `web/src/main.ts`. No bridge, voice server or protocol change. Not `frame/`, which plays no agent voices.
- **Proposed Goal:** Puppet voices get loud and talk over each other and over the players. A player hears a puppet in full when looking towards it, within a generous cone, and quietly when looking away.
- **Current State & Links:**
  - Built in [agentVoice.ts](../web/src/world/agentVoice.ts) (`gazeGain`, one gain node per voice from a body), for this player's agents and the friend's puppets ([voiceShare.ts](../web/src/world/voiceShare.ts)). `main.ts` passes the head from `lobbyScene.getListenerPose()`. Described in [EMBODIED-AGENTS.md §5](EMBODIED-AGENTS.md).
- **Research Notes & Constraints:**
  - **Falloff:** full within 40° of straight ahead, a smooth fade from 40° to 100°, and beyond that 0.15 (about 16 dB down). Time constants 0.05 s going up and 0.17 s coming down, about 0.15 s and 0.5 s to settle.
  - **Each player's own.** Nothing is sent, and one player looking away does not quiet the other's copy.
  - **A floor rather than silence**, so that a player still notices that a puppet behind them is speaking.
  - **Head, not eyes:** `web/` has no eye tracking (`IDEA-17`), which is why the cone is wide.
  - **Voices without a body** keep full volume. `Voices: muted` still stops everything.
  - **With the shared pause (`IDEA-27`):** independent. A resumed voice should take the level of where the player looks then.
  - **Does not settle all overlap:** two puppets close together are both inside the cone, and a puppet looked at still talks over the friend.
- **Probes & Planning Questions:**
  1. How quiet when looked away: the floor above, or silent? Should it be a setting?
  2. Are the angles right on the headset?
  3. With several puppets in view, should the one nearest the centre be favoured over the others?
  4. Should puppet voices also duck while either player is talking?
  5. Should a puppet that is asking for something, or that was just spoken to, stay at full volume even when not looked at?

---

### `IDEA-32` — In-Room Change Board for Live Updates

- **Priority:** `TBD`
- **Status:** `In Progress` *(2026-12-29: built, and a second board sums up the newer features; no headset check recorded, see `IDEA-39`)*
- **Scope:** `web/vite.config.ts`, `web/src/live/`, `web/src/world/`, `web/src/main.ts`, `.github/workflows/deploy-pages.yml`. Not `frame/`.
- **Proposed Goal:** The page updates itself when new work is pushed, but players cannot tell what arrived. A separate panel or board in the room, seen by both players, lists the new changes: what changed, when, a short summary of what to expect or try, and which player pushed it.
- **Current State & Links:**
  - **Built:** [vite.config.ts](../web/vite.config.ts) bakes the last 30 commits that touch the page into each build, and [board.ts](../web/src/changes/board.ts) shows them on a board that stands at a fixed place left of the desk, for both players to walk up to. A live update brings its own list, with no fetch and no protocol change.
  - **Announcement:** a live update that brings changes plays a chime and a recorded line through a loudspeaker-like filter ([announcer.ts](../web/src/changes/announcer.ts)) and captions the newest change. It waits while the player's voice is handed to a game. The **Sound** tab of the wrist menu's Settings switches it off and sets its loudness (25 to 150%).
  - **Text and player:** the commit subject, plus optional `Try:` and `Player:` trailers ([AGENTS.md](../AGENTS.md)).
  - **History:** the deploy checks out 300 commits.
- **Probes & Planning Questions:**
  1. Are its place, size and text right on the headset?
  2. Should a change to the lobby bridge, which is released separately, appear too?

---

### `IDEA-33` — Watch the Threads the Lobby Agent Starts

- **Priority:** `TBD`
- **Status:** `In Progress` *(2026-12-30: built in the page for Minimal Bridge ([t3/](../web/src/minimalBridge/t3/), option B with the page as watcher; [setup](../minimal-bridge/README.md#being-told-about-t3-code-threads)); tried from the page's code through a Minimal Bridge against a real T3 Code; not yet with a hosted agent in a headset)*
- **Scope:** `bridge/`, the lobby agent's instructions and its T3 Code MCP tools. Related: `IDEA-07`.
- **Proposed Goal:** When the lobby agent, or an orchestrator thread working for it, starts T3 Code threads, something watches them. When one reports back, the agent is woken, tells the player whether it needs them, and they work out follow-up questions and next steps together.
- **Current State & Links:**
  - **T3 Code tools:** `t3_thread_launch` has `notifyOnCompletion`, which wakes the caller once when the new thread's first run ends, best effort. `t3_thread_wait` waits at most 45 s a call. `schedule_task` offers timed runs and webhooks.
  - **Speaking into the lobby from outside already works:** a program on the bridge's computer can call the `say` op ([bridge-v2.md](../protocol/bridge-v2.md) §1, with the pairing token).
  - **Waking an agent from outside does not:** an agent gets a turn from what the player says or from a rule set's wake (`acp.wake`, sent by the page). There is no such route for another program ([http.rs](../bridge/crates/vr-lobby-bridge/src/http.rs)).
- **Ways to Do It (options):**
  - **A. The starting thread reports:** the agent or orchestrator that is a T3 thread uses `notifyOnCompletion`, then tells the player with `lobby_say`. Least work. Questions reach that thread only if it is also the one in the lobby.
  - **B. A bridge route that wakes the lobby agent:** a watcher posts "thread X finished" and the bridge gives the agent a turn, marked as not from the player. Fits a bridge-hosted agent; needs bridge work.
  - **C. A scheduled check:** a timed task looks at the threads and announces changes. Catches later runs, but is slower and costs a turn each time.
- **Research Notes & Constraints:**
  - **Not verified:** whether a bridge-hosted agent has the T3 Code tools, and whether it is a T3 thread that can be woken at all.
  - **"Finished" is not the only event.** A thread may stop on a question or an approval, and may run again later; the one-off notice does not cover later runs.
  - **The player may be away.** The news should also be left in the chat, and several at once are better said as one summary.
  - **Thread output is untrusted text** to the agent that reads it: it informs, and does not instruct.
- **Probes & Planning Questions:**
  1. Which agent starts the threads: the one hosted by the bridge, or a T3 thread connected to the lobby?
  2. What deserves an interruption by voice: every finish, or only when the player is needed?
  3. Should threads the player started by hand be watched too?
  4. First step: option A, tried with one launched thread.

---

### `IDEA-34` — Remove the Helper's Mouse Forwarding for Browser Screen Sharing

- **Priority:** `TBD`
- **Status:** `Idea` *(waiting: see the prerequisite)*
- **Scope:** `tools/desktop-agent/`, `web/src/screen/desktopAgent.ts`, `web/src/main.ts`, docs. Related: `IDEA-01`.
- **Proposed Goal:** Moonlight control of a computer works for one player (reported 2026-12-28). Once it works for both, remove the custom mouse forwarding that was built for the browser's screen share.
- **Prerequisite:** the other player confirms that Moonlight mouse and keyboard control works for them. Nothing is removed before that.
- **What Replaces It:** the lobby bridge's [forwarded screen](../bridge/README.md#video) (Sunshine or Apollo through `vr-lobby-moonlight`), where clicking, dragging and scrolling move the computer's mouse.
- **To Remove (mouse forwarding only):**
  - **Helper** ([desktop-agent.ps1](../tools/desktop-agent/desktop-agent.ps1)): the target messages and window or monitor mapping (`Set-Target`, `Get-TargetRect` and the two rect functions), and the input injection (`Send-Mouse`, `Send-MouseAt`, `Move-Pointer`, `Focus-Target`, `Release-Buttons`).
  - **Page** ([desktopAgent.ts](../web/src/screen/desktopAgent.ts)): `describeCaptureTarget`, `encodeAgentInput` and sending input. In [main.ts](../web/src/main.ts): `syncAgentTarget`, the helper branch of `routeScreenInput`, and starting the helper just because a screen is shared.
  - **Tests and docs** of those parts.
- **To Keep:**
  - **The helper itself.** It also serves the game shelf (listing and starting games and programs), notices a game using the microphone and updates itself. So its installer and update path stay.
  - **`routeScreenInput` for forwarded screens**, and the `pointer` message that shows where a player points.
  - **Screen sharing to the friend.** Only controlling your own shared screen goes.
- **Research Notes & Constraints:**
  - **The forwarded screen is local only:** the friend does not see it, a headset on another computer cannot watch it, and it has no sound yet. The browser share stays for showing a screen.
  - **It needs more setup:** a lobby bridge, the sidecar and Sunshine or Apollo, paired, on each computer to be controlled.
  - **Keyboard:** the forwarded screen has none ([bridge README](../bridge/README.md#video)), and neither has the helper. Keyboard control checked in a Moonlight app does not mean the lobby has it.
  - **Versioning:** installed helpers update separately from the page. Follow the [one-version-back rule](../AGENTS.md): a page one version old must not break against the trimmed helper, nor the new page against an old helper.
- **Probes & Planning Questions:**
  1. Was it tested through the lobby's forwarded screen or a Moonlight app? The first is what replaces the helper.
  2. Does anyone still need to click on a screen they are sharing through the browser?

---

### `IDEA-35` — Portals into Other Rooms

- **Priority:** `TBD`
- **Status:** `Idea` *(a seed only; to be workshopped)*
- **Scope:** `web/`, `protocol/`, to be settled with the design.
- **Proposed Goal:** Portals in the lobby that let the players step through into other rooms.
- **Current State & Links:**
  - The lobby is one room, with seats and screens at fixed places and a choice of backdrops ([backdrops.ts](../web/src/scene/backdrops.ts)). The agent world ([AGENT-WORLD.md](AGENT-WORLD.md)) is one shared set of objects. There is no notion of rooms.
- **Research Notes & Constraints:**
  - Moving around in VR has to stay comfortable, so how a step through looks and feels needs trying in a headset.
  - Whatever is shared about rooms is a protocol change under the [one-version-back rule](../protocol/README.md#versioning).
- **Probes & Planning Questions:**
  1. What is another room: a different backdrop, its own objects and rules, or a different lobby altogether?
  2. Do both players go through together, or can each be in a different room? If apart, do they still hear and see each other?
  3. Do the screens, puppets, held objects and running games come along?
  4. Who makes rooms: built in, the players, or their agents? Do they persist, and on whose computer?
  5. How is a portal used: walking through it (the play space is small), or pointing at it? Can one see into the other room through it?

---

### `IDEA-36` — Forward a Moonlight Screen to the Friend Without a Second Encode

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/`, `bridge/`, `protocol/`; `frame/` later.
- **Proposed Goal:** The friend gets the H.264 that the Moonlight host encoded, unchanged, so a forwarded screen looks as sharp to them as to its owner.
- **Current State & Links:**
  - The bridge passes the host's pictures to the owner's page without transcoding, over WebRTC on `127.0.0.1` ([peer.rs](../bridge/crates/vr-lobby-bridge/src/video/peer.rs)) or the `/v2/video/ws` socket ([bridge video](../bridge/README.md#video)).
  - The page then shares the decoded picture like a captured screen ([main.ts](../web/src/main.ts), `onBridgeVideo`), so the owner's browser encodes it again for the friend. Reported 2026-12-28 as visibly softer than the old Chrome desktop share. As a stopgap that second encode gets up to 12 Mbps instead of 6 ([shareQuality.ts](../web/src/screen/shareQuality.ts)), not yet checked by eye.
- **Research Notes & Constraints:**
  - Three routes, none tried: (a) the bridge is itself a WebRTC peer of the friend, signalled through the two pages; today it only listens to its own computer and is ICE-lite, so it would need STUN/TURN and a full ICE agent; (b) the page takes the access units from `/v2/video/ws` and relays them over a data channel, and the friend decodes with WebCodecs; (c) the page swaps the encoded frames into its WebRTC sender with encoded transforms, if browsers allow it well enough.
  - Without an encoder of its own, the sharer cannot scale or slow the stream for a friend whose headset or link cannot keep up (`screen_limits`, `ShareGovernor`). That needs another way: restarting the source at a lower setting, or falling back to the second encode.
  - The friend and the owner would share one stream, so a keyframe request from either reaches the host, and both see the same size and rate.
  - Anything sent between the players is a protocol change under the [one-version-back rule](../protocol/README.md#versioning): an older friend keeps getting the re-encoded share.
- **Probes & Planning Questions:**
  1. How much sharper is it? Compare text on the friend's side: direct capture, second encode at 6 and 12 Mbps, and no second encode.
  2. Which route holds up between two homes (latency, loss, TURN) and decodes well on a Steam Frame, in the browser and natively?
  3. What should happen when the friend cannot take the stream as it is?

---

### `IDEA-37` — Edit What Was Said by Voice ("Scratch That")

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/src/audio/`, `web/src/world/`, `bridge/crates/vr-lobby-bridge/src/stt/`, maybe `protocol/`
- **Proposed Goal:** While talking or dictating in VR, take back or change what was said with a spoken command, for example "scratch that" or "remove the sentence about the table", instead of starting over.
- **Current State & Links:**
  - **Not supported natively by the current API.** The bridge can use FluidVoice's local API (`openai-batch`, [bridge speech](../bridge/README.md#speech)), which only turns audio into text, with filler-word removal and the user's dictionary.
  - FluidVoice's own Edit Mode (select text in a Mac app, press a shortcut, speak an instruction) has no route in that API, and does not run its AI cleanup model on uploads either (FluidVoice source read 2026-12-29).
- **Research Notes & Constraints:**
  - It has to be built on our side: recognise the command, then edit the text that has not been sent yet.
  - Simple commands ("scratch that") can be matched in the text. Free instructions need a language model, which adds a dependency and delay.
  - A command must not be confused with ordinary speech that contains the same words.
  - FluidVoice's Edit Mode treats an empty result as a failure (source read, not tried), so deletion needs handling of its own.
- **Probes & Planning Questions:**
  1. Is a fixed set of commands enough, or are free instructions needed?
  2. What is edited: only the current utterance, or also earlier ones not yet sent?
  3. How is a command told apart from dictated words: a separate control, or a pause before it?

---

### `IDEA-38` — Finish the Move to Minimal Bridge and Retire `bridge/`

- **Priority:** `TBD`
- **Status:** `In Progress` *(2026-12-30: built, with a tray, and in use by one player on two computers; `bridge/` is still in the repository)*
- **Scope:** `minimal-bridge/`, `minimal-bridge-tray/`, `web/src/minimalBridge/`, `bridge/`
- **Proposed Goal:** Both players run the forwarder-only bridge, its logic lives in the page, and `bridge/` can be removed.
- **Current State & Links:** [MINIMAL-BRIDGE-PLAN.md](MINIMAL-BRIDGE-PLAN.md), [protocol](../protocol/minimal-bridge-v1.md), [setup](../minimal-bridge/README.md), [agent memory](../agents/memory/minimal-bridge.md). Releases are under `IDEA-05`.
- **Probes & Planning Questions:**
  1. What must the page still do before the friend can switch? The [agent memory](../agents/memory/minimal-bridge.md) lists what was not carried over from `bridge/`.
  2. How does a player on a Mac update, with no macOS release?
  3. When is `bridge/` removed, and what happens to a page one version old that still speaks to it ([one version back](../AGENTS.md))?

---

### `IDEA-39` — Check in a Headset What Has Been Built

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/`, `agents/memory/`
- **Proposed Goal:** One shared session that tries, with both players, what has only been tested in emulators and headless browsers, and records what works and what needs tuning.
- **Current State & Links:**
  - Puppets and facing one to talk to it (`IDEA-25`): [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md).
  - Common UI (`IDEA-22`), dictation (`IDEA-12`), voices following gaze (`IDEA-31`), change boards (`IDEA-32`), ideas window (`IDEA-23`), thread notices (`IDEA-33`).
  - Shared storage, not yet tried between two computers: [STORAGE.md](STORAGE.md).
- **Probes & Planning Questions:**
  1. Turn the list above into a short script of things to do, in an order that needs the least setup.
  2. Record each result in the entry it belongs to, marked as seen on a headset.

---

### `IDEA-40` — Trigger word for personas (say its name, no push-to-talk)

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `web/`, `minimal-bridge/`; speech input (`IDEA-12`)
- **Proposed Goal:** While a player looks at a persona and says its name, the persona takes what follows as a prompt and reacts, without the push-to-talk button. The name is the trigger word.
- **Current State & Links:** Personas can be faced and talked or typed to on Minimal Bridge. Talking uses push-to-talk (`IDEA-12`).
- **Research Notes & Constraints:** Not researched. Both conditions come from the request: looking at the persona and saying its name.
- **Probes & Planning Questions:**
  1. How is the name detected: a small on-device wake-word detector, or speech-to-text that runs only while a persona is being looked at?
  2. Where does the prompt end (a pause, a time limit)?
  3. Should the player see that the microphone is being listened to for a name, and be able to turn it off?
  4. What about names that speech recognition spells differently, and ordinary talk between the two players that mentions a persona by name?

---

### `IDEA-41` — VR physics game arena: AI against AI

- **Priority:** `TBD`
- **Status:** `Idea` (from Abe)
- **Scope:** `web/`; puppets, room physics, script sandbox
- **Proposed Goal:** A physics game in the lobby that works as a game-playing benchmark for AIs: one AI plays against another. Each AI has to write scripts that control its puppets and try to beat the other. Example: soccer with a team of six puppets per side.
- **Current State & Links:** Puppets and their scripting are described in [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md), room physics in [WORLD-PHYSICS.md](WORLD-PHYSICS.md).
- **Research Notes & Constraints:** Not researched.
- **Probes & Planning Questions:**
  1. Is soccer the first game, and what are its rules: match length, scoring, resets?
  2. What can a team's script sense and do, so that both sides get the same information and the same limits?
  3. May an AI change its scripts during a match, between matches only, or not at all once a match starts?
  4. Do twelve puppets with their scripts and a ball stay within the frame rate budget, and should matches also run without the headset, faster than real time?
  5. How are results kept and compared (matches per pairing, sides swapped, a ranking)?

---

## Template for New Ideas

```markdown
### `IDEA-XX` — Short Imperative / Descriptive Title

- **Priority:** `TBD`
- **Status:** `Idea`
- **Scope:** `<paths or crates>`
- **Proposed Goal:** Clear 1–2 sentence statement of what outcome we want and why.
- **Current State & Links:** Relevant code, docs, or prior probes.
- **Research Notes & Constraints:** Key technical findings, trade-offs, licensing/security traps.
- **Probes & Planning Questions:**
  1. Concrete spike, benchmark, or decision needed before writing a plan or code.
```
