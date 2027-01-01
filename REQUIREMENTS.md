# vr-lobby — Requirements & Open Decisions

*Parsed from the project kickoff request and confirmed on 2026-12-26 following live Steam Frame read-only probes ([docs/probes/2026-12-26-steam-frame-probes.md](docs/probes/2026-12-26-steam-frame-probes.md)). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the v1 implementation plan and §7 for the 4 remaining pre-code confirmations.*

*Changed 2026-12-30: the native Steam Frame VR client (`frame/`, milestones M2 and M3) was removed. On the Steam Frame the lobby is the web client in its browser, and the [Frame Communicator](communicator/README.md) is its native voice client and panel. What this document says about a native Frame app is kept as the original requirement, not as something in the repository.*

---

## 1. Vision & Primary Use Case

Create a **multiplayer VR environment / pre-game lobby** inspired by the calm, lightweight aesthetic of **Valve Steam Frame's default VR environment**. The primary purpose is hanging out with a friend (or small private group) while **browsing, sharing screens/windows, and choosing a game to play together**, without relying on a perpetually online server.

---

## 2. Target Platforms & Hosting

| Target | Required Runtime | Hosting / Distribution |
|---|---|---|
| **Windows (Valve Index)** | Web browser using **WebGL2 + WebXR** (Chrome/Edge 147+ recommended for SteamVR OpenXR + WebXR Layers API) | **Static JS + assets only** (e.g., GitHub Pages HTTPS URL); **zero perpetually online dynamic server** |
| **Valve Steam Frame** | **Native Linux ARM64 app** (`aarch64-unknown-linux-gnu`, Rust `openxrs` + Vulkan, built against `glibc 2.39` for SteamOS `0.5.12` / `glibc 2.43`) following Steam Frame best practices | Self-contained directory under `/home/steamos/Applications/vr-lobby/` (no root/sudo; survives SteamOS A/B updates) |

*(Bonus discovered in research: Chromium 157+ on SteamOS 0.5.7+ also supports WebXR on Steam Frame, enabling quick Phase 0 smoke tests using the web client before the native Frame binary is built — while the production target on Steam Frame remains a true native app.)*

---

## 3. Feature Requirements

### 3.1 Serverless P2P Networking
- **No perpetually online backend server.** **v1 scope: 2 people only** (1-to-1 direct P2P WebRTC; wire protocol keeps `peer_id` so multi-peer expansion stays possible later).
- Use **Tailscale `tailcat`** (embedded; **host-minted ephemeral Cloudflare Realtime TURN** for symmetric NAT fallback, 1 TB/mo free) for **E2E-encrypted signaling & lobby control**, and upgrade to **direct P2P WebRTC** for:
  - Unreliable/unordered `RTCDataChannel` for 30 Hz 6DoF avatar & facial state
  - Reliable `RTCDataChannel` for lobby events, shared UI state, and invite/ready checks
  - `MediaStream` tracks for voice chat and video-only shared Steam window
- **Invite flow & permanent lobby link:** Shareable link / fragment (`#invite=tc...` so secrets are never sent to GitHub Pages). The host's `tailcat` key is persisted locally (browser `localStorage` on web; `~/.config/vr-lobby/` on Steam Frame) so one permanent link serves both players — the creator hosts, the friend joins, and both sides auto-reconnect on reload/drop (with a **Reset Link** button to rotate).

### 3.2 High-Quality Real-Time Voice Chat
- Low-latency, high-quality, **spatialized (HRTF)** real-time voice chat anchored to each avatar's mouth.
- Respect Steam Frame hardware limits: prefer **hardware acceleration where beneficial**, and avoid CPU waste.
  - *Research conclusion:* Software NEON **`libopus`** (48 kHz mono VOIP, 32–48 kbps, FEC + DTX + PLC) uses **<1–2% of 1 core** on Snapdragon 8 Gen 3 and matches WebRTC natively with zero transcoding.
  - Respect SteamOS's built-in **PipeWire AEC/NS** (`steamos.mic-filters` / `microphone-tracker.lua`, which enables smart filters dynamically only while a non-virtual capture stream is active) to prevent double-AEC audio pumping; handle unworn mic auto-mute and PipeWire restarts.
- **Per-game native voice handoff (Steam Frame):** Watch PipeWire for external non-virtual `Stream/Input/Audio` streams (games or Steam Voice turning on the microphone) and auto-disable lobby voice when detected, with per-`AppID` overrides.
- **Per-game voice handoff (Windows web client, experimental helper):** When a game that has voice chat starts, lobby voice disengages automatically, and resumes when that game is **closed** (not merely when it releases the microphone).
- *Deferred past v1:* Shared window audio capture is **not needed yet** (v1 screen sharing is video-only).

### 3.3 Spatial Avatars ("Vision Pro–Like Floating 3D Windows")
- Inspired by Apple Vision Pro's floating avatars, **simpler than Apple Personas**.
- **Movement:** Move 1:1 in 3D space when the user moves in the real environment (6DoF head pose), anchored so the player always starts on their own seat anchor wherever they stand in the play space (`seat ∘ rigPose ∘ trackedHead`). **Thumbstick locomotion:** left stick walks within a `±8 m` arena, right stick snap-turns; peers see the moved avatar. **Height/seat recalibration:** holding either thumbstick (`~0.5 s` in VR, `R` key, or button) shifts `xrRig.y = 1.5 - headY` and re-anchors horizontal position. **Hand tracking:** tracked hand skeletons (or controller proxies) are shown locally and networked via the `has_hands` avatar block.
- **Desktop control (experimental, Windows-only, outside core v1 milestones):** Point at your own shared screen to click/scroll that desktop via the local input agent ([tools/desktop-agent](tools/desktop-agent/README.md)); a friend's screen is view-only (pointer dot only).
- **Live updates:** Deployed web builds publish `version.json` and apply themselves in open pages with no click, at a moment when the player is idle (`?autoupdate=0` opts out); the incoming build is fetched and validated before handoff of `RTCPeerConnection`/`XRSession`.
- **Presentation:** Treated as **floating 3D windows / busts** in the lobby (avoiding full-body legs/IK complexity).
- **Abstracted subsystem for easy tuning (confirmed):** Isolate avatars behind a clean pluggable subsystem (`FaceDriver` → canonical ARKit-52 `FaceFrame` + `AvatarTransport` → `AvatarRenderer`) so visuals and animation can be swapped/tuned later without changing networking or XR code.
- **Speech-driven mouth & facial muscle animation:**
  - **v1 PoC (minimal & reusable):** Whatever is simplest and already exists — Web reuses **`@met4citizen/headaudio`** (MIT AudioWorklet MFCC visemes) + minimal voxel/primitive floating bust; Steam Frame uses minimal RMS/formant jaw + OpenXR `XR_EXT_eye_gaze_interaction` + procedural blinks.
  - **v2+:** Realistic **glTF 2.0 / VRM 1.0** head with **ARKit 52 blendshapes** (MPFB2 / MetaHuman / VRM) driven by neural audio-to-expression (`LAM_Audio2Expression` INT8 ONNX) using sender-side inference over the same canonical 52-channel wire schema.

### 3.4 Content Sharing (Virtual Floating Windows — Steam UI Only, Video-Only in v1)
- **Game picking UX (confirmed):** Individual users' **Steam windows** only for now (no separate structured owned-games UI yet). Screens start at per-seat positions (host left, guest right). Each player can have up to 16, move and resize their own (changed 2026-12-28 at the project owner's request), and both see the same layout so pointers align. Every screen is shared by default, with a per-screen private switch.
- **Wrist tools menu (added):** A small menu worn on the wrist in VR (shown while the back of that hand is turned towards the face, wherever the player looks, operated with the other hand): quick things only, as tabs (**Quick**, **Personas**, **Clipboard**), with the mic and the talk-to-agent button on every page and one status line that opens the connection and performance page. **All settings** opens one large window in the room with every setting, under **Together**, **Screens**, **Sound & voice**, **Comfort**, **Personas** and **PC & connection**; the same map is what agents read and change, with the player's press for anything that opens up something of theirs ([docs/CONFIG.md](docs/CONFIG.md); redesigned 2026-12-30 at the player's request). Each player can have menus of their own in its place, made in a **menu editor** in the room that opens from the pulled-off menu's gizmo ([docs/MENU-LAYOUT.md](docs/MENU-LAYOUT.md); asked for on 2027-01-01), with tabs inside tabs (asked for the same day). Page controls mirror it for flatscreen; starting and stopping a custom game that your AI agent saved is in the room only so far (All settings, Together).
- **Game shelf (optional, experimental Windows helper, outside core v1 milestones):** **All** of each player's installed VR games, and any other programs they add by hand, appear as cartridges on that player's rack on a desk with a console and a TV (first version: only games both have; changed at the user's request). Dropping a cartridge into the console starts it for both players if both have it; otherwise only on its owner's PC, and only when the owner put it in. **Privacy:** games hidden in the Steam library are never listed (if the hidden list cannot be read, no Steam games are); each player approves what the other can see before it is sent, and newly installed games wait for approval; programs are picked in a file dialog on the player's own PC and their paths never reach the page. Opt-in per player; read and launched by the local helper ([tools/desktop-agent](tools/desktop-agent/README.md)), no Steam Web API or server.
- **Windows browser client (Chrome/Edge 147+):** Share the **Steam window** (or full monitor if Steam popups/games need to follow) using `getDisplayMedia({ video: ..., audio: false })` via the 2D pre-VR picker or SteamVR Desktop View, and display it as a crisp floating virtual window (`XRQuadLayer`/`XRCylinderLayer` underlay + alpha punch-through, with mipmapped/anisotropic eye-buffer fallback).
- **Steam Frame native client (Steam UI only for v1):**
  - **Primary (Probe 1 passed `IsViewingPermitted = True`):** `IVROverlayView_003::AcquireOverlayView` on **`valve.steam.gamepadui.main`** (zero-copy `VkImage`; live awake test pending).
  - **Verified fallback (Probe 2):** `XComposite` + `DRI3 v1.2` DMA-BUF (Adreno UBWC modifier `0x500000000000001`, 64.9% non-zero bytes) on the `:0` window carrying `STEAM_GAMESCOPE_VROVERLAY_TARGET` matching `valve.steam.gamepadui.main` (`0x2400005`). **Never** use `XGetImage`/`ffmpeg x11grab` (returns 0% black on Steam UI).
  - Pipe captured frames through Vulkan NV12 compute → direct **`iris` V4L2 H.264 hardware encoder** (`/dev/video23`, `CBR`, `prepend_sps_and_pps_to_idr=1`, `bf=0`, `force_key_frame` on PLI).
  - **No window audio capture needed in v1.**
- **Explicit privacy separation:** Windows of a player's own computer stay private until explicitly shared; never auto-share them on join. What games and agents put in the room is shared by default (§4).

### 3.5 Agent World (optional, experimental, outside core v1 milestones)
- **Requested by the project owner on 2026-12-27:** players bring their own AI agents, or an agentic platform, into the lobby.
  - **Talk or type:** a button that sends the agent typed text or speech-to-text, so that it can hear a request and work on it. *Built. Speech is written down by a program or server that the player chooses, which can be on their own PC.*
  - **Build without a deploy:** agents spawn objects ("a ball") and put together games from assets and rule sets that the players then interact with, with nothing hard-coded into the static page and nothing pushed to GitHub. *Built: objects, physics, events, assets (models, pictures, sounds) and rule sets (tables and sandboxed scripts). Not built: saving a whole game as one bundle.*
  - **Let the agent see the room:** screenshots, with the shared screens and videos in them. *Built.* The player can also send one of their own view from the wrist menu (asked for on 2026-12-29). Those pictures are kept, like the dictation clipboard, so that any can be looked at and sent again, several at once (asked for on 2026-12-29).
  - **Physics hot-swappable per game:** different games may need different physics. *Built, as engines and as scripts that move things themselves.*
  - **Open protocol:** communication stays open and easy to interact with (MCP, plain HTTP, and a wire format with a specification, schema and test vectors).
  - **Sequence numbers on updates** before the feature is published, so that changes that cross are settled the same way on both sides.
  - **Everything documented.**
  - Speech input, screenshots, assets and rule sets were asked for by the project owner on 2026-12-27, after the first version. None of the agent world has been checked on a headset or with an AI agent yet.
- **Guardrails:** opt-in per player, and the page contacts nothing on the PC before that; both players use what is built, its windows and each other's agents alike (§4); an agent's scripts run in its own player's page, and those it loads as shared in the friend's too, in a sandbox without network or storage; everything received is validated against hard limits, so that a broken message or script does not take the page down; what is said to an agent stays in the room's voice chat, so the friend hears it unless the player is muted (changed 2026-12-27 at the player's request; before, it was cut from the friend); the v1 protocol stays frozen and a client without the feature is unaffected.
- Design and state: [docs/AGENT-WORLD.md](docs/AGENT-WORLD.md); use: [docs/AGENT-WORLD-GUIDE.md](docs/AGENT-WORLD-GUIDE.md).

---

## 4. Non-Functional Requirements & Guardrails

- **Trust between the players** (the project owner, 2026-12-30): a high-trust room for the owner and their friends. Both can see and use everything in it: games, rule sets, windows, puppets, agents, personas. Explicit permission is needed only for what directly exposes something: a computer's screen, microphone, clipboard, files or picture history, keys and pairing, control of mouse and keyboard, and commands or file changes by an agent on one's computer. Agents are not sensitive. Malicious behavior or workarounds by the friend are not a safety concern to design for. Every agent knows who it belongs to, and everything that reaches it says which player it is from; how it treats the other player's requests is its own call. For agents working on the code: [AGENTS.md](AGENTS.md#guardrail-the-two-players-trust-each-other).
- **Performance:** Solid **≥72 fps** floor on Steam Frame (1728×1728 baseline, never below 1440×1440, submit depth/motion vectors); **90–144 Hz** on Valve Index.
- **Text Legibility:** Avoid double-sampled blurry UI text on Steam Frame (~20 PPD) and Index (~13–14 PPD) via compositor Quad/Cylinder layers and `maintain-resolution` WebRTC tuning (4–8 Mbps H.264 / `contentHint: 'detail'`).
- **Low Power & Small Footprint:** Minimalist skybox/environment geometry; direct V4L2 `iris` HW decode/encode on Frame; sender-side facial animation inference ($O(1)$ per peer).
- **No Root on Steam Frame:** Everything runs unprivileged as `steamos` inside `/home/steamos/Applications/`.
- **Passthrough Privacy Guardrail:** **Never** fall back to `/dev/video99` (`system.HeadsetView`), which leaks live physical room passthrough on SteamOS 0.5.6+.
- **Repo Hygiene:** Keep the repository free of build artifacts, generated WASM bundles, local capture outputs, and environment-specific notes.

---

## 5. Phased Scope (Updated — Full Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md))

| Milestone | Goal | Key Deliverables |
|---|---|---|
| **M0 — Probes (Done 2026-12-26)** | Verify Frame hardware/OS unknowns | Read-only probes complete ([docs/probes/2026-12-26-steam-frame-probes.md](docs/probes/2026-12-26-steam-frame-probes.md)). |
| **M0.5 — Live Capture Smoke Test** | Verify Steam UI pixels while compositor is awake | Tiny Rust check of `IVROverlayView_003::AcquireOverlayView("valve.steam.gamepadui.main")` live `VkImage` vs. `DRI3` UBWC Vulkan import via a synthetic-proximity test harness. |
| **M1 — Static Web Slice** | Prove 2-peer networking, voice, Steam share & pluggable avatar | `protocol/` spec (`has_hands`, `rtc_signal`) + static **TypeScript + Three.js** client (`web/`), permanent `tailcat` link + auto-reconnect, direct WebRTC voice + video-only `getDisplayMedia()` + `XRQuadLayer`/fallback, locomotion + hands + opt-in live update, minimal abstracted Avatar subsystem (`@met4citizen/headaudio`). Stabilized; real headset re-verification pending for post-`8e27342` changes. |
| **M2 — Native Steam Frame Core (full parity)** | Ship native ARM64 hangout + Windows Steam viewing at web parity | Rust workspace built in OrbStack `ubuntu:24.04` ARM64 (`glibc 2.39`), minimalist skybox, **fixed per-seat screen layout** (host left, guest right), **unclamped seat-local pose** (`seat ∘ delta`), **persisted `tailcat-rs` key** (`~/.config/vr-lobby/`), **thumbstick locomotion + snap turn + `~0.5 s` hold recalibration**, **`XR_EXT_hand_tracking` send + remote hand rendering** (`has_hands`), `str0m`, PipeWire + NEON Opus + OpenAL Soft HRTF, AEC check + per-game voice handoff, minimal `AvatarSubsystem`, `iris` `/dev/video22` HW decode onto OpenXR Quad/Cylinder layer. |
| **M3 — Native Steam Frame Steam UI Sharing** | Bidirectional Steam window sharing | `IVROverlayView_003` (or `DRI3` UBWC fallback) → Vulkan NV12 → `iris` `/dev/video23` H.264 CBR encode → WebRTC to Windows friend. |
| **M4 — Polish & Taste Iteration** | Dial in avatars, NAT fallback & ergonomics | Ephemeral Cloudflare Realtime TURN minting, swap/tune avatar renderer & face driver, refine `voice-handoff.toml`, optional AV1/HEVC Windows→Frame HW decode upgrade. |

---

## 6. Confirmed Decisions (2026-12-26)

1. **Name & location:** Keep the project name **`vr-lobby`** at the repository root.
2. **Cross-platform architecture:** **Two thin clients** sharing `protocol/` & `.glb` assets — **TypeScript + Three.js WebGL2/WebXR** (Windows + Valve Index) and **Rust native ARM64** (`openxrs` + Vulkan + `str0m` + direct V4L2 `iris`) on Steam Frame.
3. **Signaling & NAT fallback:** Embedded **`tailcat`** (`#invite=tc...`, zero accounts, zero LNA prompts) + host-minted ephemeral **Cloudflare Realtime TURN** (1 TB/mo free, zero always-on server).
4. **Group size:** **2 people only** for v1 (protocol keeps `peer_id` so multi-peer stays easy later).
5. **Aesthetic, game picking & voice handoff:** **Minimalistic** skybox; game picking via **individual users' Steam windows**; on Steam Frame, **detect per-game when a game turns on native voice chat** and disable lobby voice.
6. **Avatar style & tuning:** **Absolutely minimal, reusable PoC** for v1, cleanly abstracted as a **separate pluggable subsystem** (`FaceDriver` / `AvatarTransport` / `AvatarRenderer`) so it can be tuned/swapped later.
7. **Content-sharing UX & Frame window scope:** OK with Chrome/Edge `147+` and 2D pre-VR / SteamVR Desktop View picker on Windows. On Steam Frame, **Steam UI only** matters for now; **no window audio** needed yet.
8. **Steam Frame probes:** Approved and **completed 2026-12-26** (read-only, no root).

---

## 7. Pre-Code Confirmations (Confirmed 2026-12-26)

All 4 choices in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §6 are **confirmed**:

1. **Background voice daemon split on Frame — Confirmed (the native client was removed on 2026-12-30):** Split a voice daemon (net + voice + PipeWire mic watcher) from the VR app (3D scene + Steam UI capture) so voice survives games *without* native voice chat and auto-disables when a game opens the mic.
2. **Steam UI sharing UX on Frame — Confirmed:** Mirror the active `valve.steam.gamepadui.main` overlay into the shared lobby screen as-is while browsing it with Steam's standard dashboard laser (no custom Steam UI replacement in v1).
3. **Signaling & build toolchain — Confirmed:** Use pure-Rust **`tailcat-rs`** (verified building to `245 KB` gzipped WASM on Mac with Homebrew LLVM) + **OrbStack `ubuntu:24.04` ARM64** container for `glibc 2.39` builds.
4. **Starting order — Confirmed:** **M0.5** already passed on live awake Steam Frame; **M1** (shared `protocol/` + static `web/` client + real `tailcat-rs` WASM + minimal abstracted avatar subsystem) implemented on 2026-12-26.
