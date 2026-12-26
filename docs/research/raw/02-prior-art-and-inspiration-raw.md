# Prior Art, Commercial Benchmarks, Open-Source Stacks & Spatial UX Engineering Reference

**Document Purpose:** Exhaustive raw research reference covering multiplayer VR lobbies, spatial windowing, shared desktop/screen co-watching, minimal 3D floating-bust avatars, Steam/SteamOS/Linux XR integration, and serverless/P2P WebRTC networking across heterogeneous native + browser clients.

**Target Hardware & Ecosystem Baseline (Context Anchor):**
- **Valve Steam Frame (the headset)**:
  - **OS / Userspace**: SteamOS 3 (`holo`, Arch Linux-based, `aarch64`), KDE Plasma desktop/spatial window shell, Wayland + PipeWire, SteamVR, Proton 11.0 (ARM64) + FEX. Local user `steamos` runs with **no root / no passwordless sudo**.
  - **Compute**: Qualcomm Snapdragon 8 Gen 3, Adreno 750 GPU (Mesa Turnip Vulkan), 16 GB unified LPDDR5X RAM.
  - **Optics & Display**: Dual 2160 × 2160 LCD panels (4320 × 2160 combined), custom pancake lenses, up to **110° horizontal FOV**, roughly **20 PPD** (Pixels Per Degree). Refresh modes: 72 Hz, 90 Hz, 120 Hz, and experimental 144 Hz.
  - **Ergonomics**: 440 g total weight with headstrap and rear 21.6 Wh battery counterweight (185 g core visor module).
  - **Eye Tracking**: Dual inward-facing eye-tracking cameras used natively for foveated streaming/rendering. Valve explicitly engineered the platform not to harvest or collect personal eye-tracking telemetry.
  - **Wireless PCVR Link**: Dedicated 6 GHz USB Wi-Fi 6 dongle (`Realtek 8832CU Wireless LAN WiFi 6 USB NIC For Valve`), ~270–300 Mbit/s ceiling (`vrlink` pins ~232 Mbit/s in local lab testing).

---

## 1. Platform & Commercial VR Hangout Benchmarks

### 1.1 Valve Steam Frame (Standalone) vs. SteamVR Home (PCVR)

| Dimension | Steam Frame Standalone Default Shell | Classic PCVR SteamVR Home |
|---|---|---|
| **Rendering Architecture** | Lightweight panoramic skyboxes/environments (e.g., variations of Valve's *Aurora* theme) + floating 2D/3D multitasking UI panels powered by SteamOS 3 / KDE Plasma. | Full interactive 3D Source 2 engine environments (e.g., *Clifftop House*, Steam Workshop maps) with 3D props, inventory furniture, and trophies. |
| **Window Management** | VR Dashboard / Quick Access Menu (library, friends, settings) + pinnable floating multitasking windows (store pages, chat, diagnostics, web browsers, desktop apps) arranged spatially. | Dashboard panels pulled out, resized, and pinned to room space; interactive 3D "Game Wall" posters/statues exposing quick-launch, player counts, and achievements. |
| **Resource Profile** | Deliberately lightweight to protect battery life, RAM, and thermal headroom on Snapdragon 8 Gen 3. | Heavy GPU and VRAM draw for a lobby; many PCVR enthusiasts set `enableHomeApp` to `false` in `steamvr.vrsettings` to drop directly into a minimalist grid void with floating dashboard panels. |
| **Social / Party Handoff** | Native SteamOS launcher & Steam friends integration; no built-in multiplayer 3D room out of the box. | Supports "Invite to Home" via Steam Friends overlay (desktop + in-headset notification → friend spawns into host coordinates with spatial voice & gestures), **but suffers a structural party-handoff flaw**: Steam treats SteamVR Home as a standalone app. Launching a game tears down Home and starts a separate executable; friends do **not** automatically migrate unless the target game explicitly supports Steamworks matchmaking/lobby invites (`SteamFriends.ActivateGameOverlay("LobbyInvite")`). |

### 1.2 Steam Protocol Schemes, Steamworks Handoff & Voice Persistence

- **Launch & Deep-Link URI Schemes:**
  - `steam://rungameid/<AppID>` — Instructs the local Steam client to launch the target game/app (or focus it if already running). Works from browsers, shell scripts, and custom dashboards.
  - `steam://joinlobby/<AppID>/<LobbyID>/<SteamID>` — Steamworks Matchmaking deep-link. Steam launches the game (via `rungameid` semantics if not running) and passes the lobby identifier into the game process so the client receives `LobbyEnter_t` and invokes `ISteamMatchmaking::JoinLobby`.
- **Rich Presence Integration:**
  - Games publish structured status strings to Steam Friends (*"In Main Menu"*, *"Playing Map X (3/8)"*) paired with a `joinlobby` payload wired to a "Join Game" button inside the Steam/SteamVR overlay.
- **Voice Chat Persistence Across Launches (SteamOS / Linux Constraint):**
  - Standard game-to-game transitions destroy the exiting app's audio sockets and OpenXR session.
  - Preserving unbroken voice during `rungameid` transitions requires **decoupling the VoIP transport from the 3D scene engine**—running voice in an independent background process/daemon (or relying on Steam Voice / Discord) routed cleanly through **PipeWire / PulseAudio** so focus changes and Vulkan/Proton game launches do not drop audio capture/playback streams.

### 1.3 SteamVR Overlay API Gap: OpenVR `VRApplication_Overlay` vs. OpenXR `XR_EXTX_overlay`

A critical platform boundary for SteamVR / Steam Frame engineering:

- **Legacy OpenVR (`IVROverlay`):**
  - First-class multi-app overlay model. Utilities initialize as `vr::VRApplication_Overlay` rather than `vr::VRApplication_Scene`.
  - Allows multiple independent processes (`fpsVR`, `XSOverlay`, `Desktop+`, `WayVR`) to submit textures, attach overlays to world/controller/head space, claim pointer input focus, and stay live over any running VR game.
- **OpenXR (`XR_EXTX_overlay`):**
  - Standard OpenXR has **no finalized Khronos (`KHR` or `EXT`) cross-process overlay specification**.
  - The provisional vendor extension `XR_EXTX_overlay` (originally drafted with contributions from LunarG and Pluto VR to render chat/HUD layers over unmodified OpenXR apps such as `hello_xr`) **stalled**.
  - **SteamVR Status:** SteamVR's OpenXR runtime **does not broadly or officially expose third-party `XR_EXTX_overlay`**. While experimental open-source runtimes (notably Monado) prototyped it, major runtimes (SteamVR, Meta Horizon OS, Virtual Desktop) diverged because multi-client overlays require deep runtime-level security, cross-process GPU memory sharing, and input-focus arbitration.
  - **Architectural Consequence:** Do **not** design a cross-platform OpenXR v1 around staying rendered as an overlay atop running games. Either:
    1. Run the lobby as a standard OpenXR scene app that **suspends/exits cleanly** when launching a game while a headless background daemon maintains voice/room state and auto-relaunches the lobby on game exit; or
    2. Use OpenVR `IVROverlay` specifically on SteamVR if a persistent in-game floating overlay is an explicit hard requirement.

### 1.4 Apple visionOS (SharePlay, Spatial Personas, Spatial Templates & HIG)

Apple's visionOS HIG and `GroupActivities` framework provide the most mature public specification for floating 2D windows and floating-bust social presence:

- **Spatial Unit System & Dynamic Scaling:**
  - Conversion standard: **1 meter = 1360 points** (`39.37 inches = 1360 pt`; e.g., a 2 m tall spatial asset maps to `2720 pt`).
  - **Dynamic Scaling (`.dynamic` `WorldScalingBehavior`):** Unlike traditional VR fixed-scale geometry (where pushing a panel away shrinks its apparent angular size and destroys readability), visionOS automatically scales windows **up** as they move farther away and **down** as they move closer, keeping apparent angular size and typography legibility consistent across viewing distances.
- **Window Chrome, Placement & Ergonomics:**
  - Windows are upright planes rendered with system-managed glass material; apps do not author desktop-style titlebars.
  - **Bottom Drag Bar (Window Bar):** A minimalist horizontal white pill sits beneath every window's bottom edge. Looking at and pinching/dragging this pill moves the window in XYZ (including depth push/pull).
  - **Ornaments:** Contextual toolbars or media transport controls anchored beneath/around the window are recommended to overlap the bottom edge by roughly **20 points** to feel visually unified without obstructing the drag bar.
  - **System-Managed Placement:** Initial windows spawn centered in the user's eyeline at a comfortable ergonomic distance. Apple intentionally restricts apps from hardcoding arbitrary absolute world coordinates after spawn to avoid spatial disorientation; developers provide relative hints via SwiftUI's `defaultWindowPlacement` (e.g., `.leading`, `.trailing`).
  - **No Head-Locked UI:** Never lock windows or participant seats rigidly to head orientation; anchor to world space or relative to the collaborative app window so users can glance around naturally.
- **Interaction Paradigm ("Gaze and Pinch"):**
  - Two-stage implicit-to-explicit input: eye tracking highlights hovered targets subtly; a relaxed thumb-and-index pinch down in the user's lap executes selection/drag. Eliminates "Gorilla Arm" fatigue caused by sustained mid-air raycasting.
- **Spatial Personas & `SpatialTemplate` (`GroupActivities`):**
  - **Visual Representation:** Realistic 3D floating upper-body/bust + tracked hands suspended in shared space (replacing flat 2D FaceTime tiles), blended into passthrough or virtual environments via **soft radial opacity masks / edge fading** to prevent harsh rectangular cutouts and reduce cognitive startle.
  - **Social Fidelity:** Real-time head pose, eye-gaze vectors (authentic mutual eye contact), facial expression capture, hand gestures for pointing at shared 3D/2D content, and **coordinate-anchored spatial audio** (voice emanates from each Persona's exact 3D position).
  - **Spatial Templates (`SpatialTemplate` Swift protocol):**
    - Developers define explicit seat positions in **meters along the `x`- and `z`-axes** relative to the app content's coordinate origin.
    - Supports explicit **default facing orientation** (toward shared content or toward another participant) and **`SpatialTemplateRole`** identifiers (e.g., `"Player 1"` vs `"Player 2"`, `"Presenter"` vs `"Audience"`) that participants explicitly acquire.
    - **Built-in Contextual Presets:**
      - *Side-by-Side:* Watching movies or browsing shared media — Personas snap next to you as if sitting side-by-side on a couch/theater.
      - *Surround / Across:* Collaborative tasks or tabletop games — Personas positioned across from you or in a semi-circle around the focal object.
      - *Conversational:* Proxemics-aware spacing maintaining comfortable personal space and preventing Personas from intersecting virtual windows or overlapping each other.
    - **Manual User Agency:** Users can look at another participant's Persona, pinch, and drag-and-drop them locally to a preferred room position.
  - **Graceful Heterogeneous Fallback:** SharePlay participants joining from non-XR devices (Mac, iPad, iPhone) automatically appear as traditional 2D video tiles alongside 3D Spatial Personas within the same layout.

### 1.5 Meta Horizon OS Spatial Guidelines, Horizon Home & Workrooms

- **Meta Horizon OS Quantitative Spatial UI Guidelines:**
  - **Comfortable Viewing Distance:** **1.0 to 2.0 meters** (arm's length to ~2 m). `< 0.5 m` induces eye-convergence/vergence strain; `> 3.0 m` degrades text legibility and fine pointing accuracy unless scaled proportionally.
  - **Field of View & Safe Area:** Although Quest 3 optics reach ~110° total horizontal FOV, Horizon OS layout guidance budgets around a **70° horizontal × 66° vertical** standard system view and recommends keeping all primary UI, readable text, and interactive controls within a central **58° horizontal × 54° vertical safe zone** (accounting for differing facial interfaces, IPDs, and headset fit). Areas outside 58°×54° are reserved for ambient backgrounds or secondary cues.
  - **Angular Scaling & `dp` System:** Spatial `dp` units normalize physical UI size across display densities. A standard **16 dp** spacing gap between interactive targets for "Look and Pinch" subtends roughly **1 degree of visual arc**.
  - **Window Dimensions (`dp`):** Standard defaults are **`1024 × 640 dp`** (landscape) and **`400 × 640 dp`** (compact/portrait), with user-resizing bounded between **`320 × 500 dp`** minimum and **`1600 × 960 dp`** maximum.
  - **Hit Targets:** Minimum **`48 dp × 48 dp`**, with **`60 dp × 60 dp`** recommended for primary controls, supplemented by invisible **hit-slop** padding to absorb hand-tracking and controller-ray jitter.
  - **Typography:** Meta Horizon UI Set / Spatial SDK (e.g., *Inter* family with `body1` / `headline` hierarchy) favors heavier stroke weights, generous line height, and larger base sizes than desktop web typography to survive sub-pixel aliasing at depth.
  - **Curvature:** Wide horizontal windows and multi-panel workspaces apply gentle **cylindrical curvature** centered on the user so peripheral columns stay at equal optical distance to the center.
- **Meta Horizon Home (`Group Presence` & `Travel Together`):**
  - Multi-user customizable home/MR hub supporting spatial voice, Watch Parties, and coordinated launching into third-party games (*Beat Saber*, *Walkabout Mini Golf*, *Demeo*).
  - **Platform SDK Group Presence Metadata:**
    - `DestinationApiName`: Named map, room, or pre-game lobby configured in the Developer Dashboard (e.g., `"Lobby_Main"`).
    - `IsJoinable`: Boolean exposing whether friends can drop directly into the instance.
    - `LobbySessionId` / `MatchSessionId`: Cryptographic identifiers guaranteeing all party members land in the exact same server instance.
  - **Travel Together UX Flow:** Party forms in Horizon Home (via Universal Menu / People panel or Party voice call) → leader/group selects a supported Destination → OS generates deep-link payload (`DestinationApiName` + `LobbySessionId`) → all headsets boot the app simultaneously → app intercepts the launch intent on startup, bypassing title screens, and drops the entire party directly into the unified multiplayer lobby.
- **Meta Horizon Workrooms:**
  - Floating upper-body bust avatars seated around a shared virtual table, paired with **physical desk tracking** so real and virtual desk surfaces align.
  - Supports bringing a physical laptop into VR (local private view) plus explicitly pushing desktop screens onto a shared front-of-room presentation wall with explicit privacy toggles.

### 1.6 Bigscreen VR, Virtual Desktop & Immersed

| Feature | Virtual Desktop | Bigscreen VR | Immersed |
|---|---|---|---|
| **Primary Niche** | Solo PCVR gaming & ultra-low-latency desktop power-use (by Guy Godin) | Social co-watching, virtual cinema, casual shared desktop hangouts | Multi-monitor productivity, remote co-working & enterprise pods |
| **Streaming Architecture** | Direct Windows API capture + hardware encode (**NVENC, AMD AMF, Intel QuickSync**); direct local Wi-Fi / P2P sockets bypassing cloud relays for sub-ms response. | Hybrid P2P + relay-server custom UDP/WebRTC pipeline synchronizing video/desktop playback clocks alongside spatial voice and avatar poses across global rooms (up to 30+ users). | Lightweight desktop agent routing locally or via cloud tunnels; compression specifically tuned for **static UI/text sharpness** rather than fast-motion video. |
| **Virtual Screens** | Up to **3** crisp curved monitors + passthrough + power-user bitrate/color/perf HUDs. | **1 shared Big Screen** + optional private **Personal Monitor** per user; synced local file, browser, or host desktop playback. | Up to **5+ physical/virtual monitors** arranged in arcs/stacks + shared whiteboards. |
| **Privacy Model** | Solo local view (spectating secondary). | Explicit choice between personal monitor and room Big Screen. | **Gold-standard privacy boundary:** Local virtual monitors are strictly sandboxed/private by default. **Public Rooms completely disable screen sharing** to prevent leaks; **Private Invite-Only Rooms** require explicit per-window/monitor opt-in cast. |
| **Social / Avatar UX** | Minimal. | Skeuomorphic theaters/living rooms/campfires; floating bust + tracked hands; interactive props (popcorn), laser pointers, spatial audio. | Minimalist cafes/sci-fi pods/passthrough; floating bust + hands; physical desk/keyboard tracking. |

### 1.7 Resonite vs. VRChat

- **Resonite (Custom C# Distributed Real-Time Database Engine):**
  - Every entity, UI panel, variable, reference, and dictionary is a **network-synchronized component tree** manipulable live in-world via **ProtoFlux** visual scripting.
  - **Userspace vs. Worldspace Architecture:** Personal Dash, inventory, configuration, and private panels run in a mathematically and programmatically isolated **Userspace** layer that world scripts and remote users cannot read or tamper with. Shared spatial objects reside in **Worldspace** governed by granular visibility/streaming permissions.
  - **Native Desktop & Floating Window Capture:** GPU-accelerated capture (**Windows Graphics Capture** on Windows, **PipeWire** on Linux) spawns entire desktops, single monitors, or individual OS windows as interactive curved 3D panels supporting controller/hand/touch input, multi-user network streaming via secure relays/tunnels, and virtual audio/webcam routing.
  - Core engine is proprietary; ecosystem repos live under `Resonite-Community-Projects` (including community web/browser streaming servers like *Resoweb*) and `Yellow-Dog-Man/Resonite-Issues`.
- **VRChat (Unity + Sandboxed Udon):**
  - Relies on pre-compiled Unity world prefabs (`VRCMirror`, **AVPro** video players) and sandboxed Udon scripts rather than a live synced database.
  - **No Native OS Desktop Sharing:** Video playback is URL-driven against VRChat's trusted domain whitelist; synchronization is handled by world-creator Udon scripts (prone to manual resyncs). Desktop sharing requires external streaming pipelines or OSC/projector workarounds.
  - **Personal Space / Safety Shield:** Hardcoded client-side proximity bubble that automatically hides or replaces nearby users with fallback avatars to stop visual clutter, clipping, and malicious crashers.
  - **Personal Mirror / Face Mirror:** Client-side Action Menu local camera projection (useful UX reference, though additional Unity render-camera passes carry notable GPU cost if unoptimized).
  - **World Portals:** Dropping a spatial portal in-world lets a group physically walk through together to transition to a new destination instance.

### 1.8 Minimal Floating-Bust / Head+Hands Social VR Benchmarks (*Walkabout Mini Golf*, *Demeo*, *Spatial.io*, *FrameVR*, *Banter*)

- **Why Truncated Avatars Consistently Outperform Full-Body IK in Consumer VR:**
  - Standalone headsets natively track only **3 rigid poses** (6DoF head + 2 hands). Synthesizing legs, hips, and elbows via inverse kinematics without external trackers regularly produces backwards joints, sliding feet, and distracting glitches.
  - Attempting semi-realistic digital humans without full eye/face capture triggers the **uncanny valley**; stylized floating heads/busts + detached hands (*Walkabout Mini Golf* floating head + single putter hand, *Demeo* floating head + animated hands over a shared board, *Bigscreen* busts) are accepted abstractly by the brain so social presence rides entirely on **high-signal behavioral cues**: head tilt, gaze vector, hand gestures, and spatial voice inflection.
- **Spatial.io:** Mixed-reality/web-accessible telepresence with floating-bust avatars, collaborative 3D asset inspection, web panels, shared screens, and markup tools.
- **FrameVR (FRAME):** Zero-install browser WebXR rooms featuring native **"Streaming Screens"** (sharing tabs, windows, or entire screens via browser capture APIs) paired with spatial voice and instant URL invites.
- **Banter (SideQuest):** Cross-platform social VR spaces built with SideQuest's `CreatorSDK` (`SideQuestVR/CreatorSDK`), supporting live events, user-built scripted rooms, and cross-device media/web content.

---

## 2. Open-Source Linux Spatial Compositors, XR Browsers & WebXR/OpenXR Stacks

### 2.1 Linux / SteamOS Spatial Windowing & Overlays (High Steam Frame Relevance)

#### Stardust XR (`github.com/StardustXR`, Rust + OpenXR + Wayland)
- Open-source spatial computing display server and compositor targeting Linux XR runtimes (Monado, WiVRn, OpenXR). Unifies legacy 2D Wayland apps and native 3D volumetric spatial clients in one 3D workspace.
- **Modular Repository Breakdown:**
  - `StardustXR/server` — Core 3D spatial display server managing scene state, rendering, and input routing.
  - `StardustXR/core` & `fusion` — Client protocol and Rust SDK for authoring native 3D spatial widgets/apps.
  - `StardustXR/flatland` — Panel shell and **Wayland window manager** projecting standard 2D Linux apps as movable, resizable flat 3D panels.
  - `StardustXR/protostar` — Prototype spatial launchers (drag-and-drop 3D app launch menus).
  - `StardustXR/gravity` — Launches apps/clients directly into predefined XYZ spatial coordinates.
  - `StardustXR/telescope` — Turnkey meta-package/installer bundling `server`, `flatland`, and launcher utilities, including **`telescope -f` flatscreen desktop mode** so developers can run, debug, and interact with the full 3D window environment on a normal 2D monitor without wearing a headset.
- **Networking / Extensibility:** Because Stardust separates server and clients over structured Unix/TCP socket protocols, remote clients or external Rust WebRTC sync layers can bridge spatial objects across machines.

#### WayVR — formerly WlxOverlay-S (`github.com/wayvr-org/wayvr`, Rust + OpenXR/OpenVR + PipeWire)
- Evolution lineage: `galister/WlxOverlay` (OpenVR) → `galister/wlx-overlay-x` (OpenXR) → `HavenOfTheRaven/wlx-overlay-s` → rebranded **`wayvr-org/wayvr`**.
- Inspired by Windows *XSOverlay*, built to give Linux VR users a low-overhead floating desktop overlay compatible with **SteamVR, Monado, and WiVRn**.
- **Wayland Capture Architecture (Userspace, No Root Required):** Because Wayland intentionally prevents apps from scraping other windows' framebuffers, WayVR captures screens/windows cleanly via **XDG Desktop Portals (`ScreenCast`) backed by PipeWire** video streams, rendering them as interactive curved floating VR panels with minimal frame-time impact.

#### SimulaVR (`github.com/SimulaVR/Simula`, Godot + Haskell + Wayland)
- Standalone VR **Wayland compositor** (not an overlay on top of SteamVR/Monado) rendering standard Linux applications directly as floating 3D windows in a full VR desktop environment. Demonstrates full nested-compositor trade-offs vs. lightweight overlay capture.

#### Desktop+ (`github.com/elvissteinjr/DesktopPlus`, C++ + OpenVR) & XSOverlay
- Windows-native SteamVR overlay utilities utilizing OpenVR `IVROverlay`. Strong UX references for curved floating monitors, controller-docked wrist watches, click smoothing, and notification toasts. Note: Desktop+ runs poorly under Proton on Linux due to Windows display-capture API dependencies; native Linux capture (WayVR / PipeWire) is required on SteamOS.

### 2.2 Open-Source Social VR & XR Web Browsers

- **Hubs Foundation / Hubs Community Edition (`Hubs-Foundation/hubs`):**
  - Community successor to Mozilla Hubs after Mozilla sunset hosted Hubs Cloud.
  - **Architecture:**
    - `Hubs-Foundation/hubs` — Client built on **A-Frame / Three.js / WebXR**.
    - `reticulum` — Elixir/Phoenix backend managing room membership, persistent pinned objects, and synced scene state.
    - `Hubs-Foundation/dialog` — Dedicated WebRTC audio/video microservice wrapping **`mediasoup`** (high-performance C++/Node **SFU — Selective Forwarding Unit**). Routes individual audio/screen/camera tracks per peer without MCU transcoding, enabling low-latency multi-user spatial audio and dropped-in screen shares in any browser.
- **Belivvr / XRCloud (`luke-n-alpha/xrcloud`, `belivvr/xrcloud-avatar-editor`):**
  - Open-source commercial fork of Mozilla Hubs with customized avatar editor and multi-tenant room tooling.
- **Overte (`overte-org/overte`) & Vircadia (`vircadia/vircadia-world`):**
  - *Overte*: Full C++ open-source continuation of High Fidelity; self-hosted domain servers, desktop + VR, JavaScript scripting, scalable spatial audio, and shared WebEntity panels.
  - *Vircadia*: Shifted active development toward `vircadia-world` (modern web/reactivity architecture for multiplayer virtual worlds).
- **Hyperfy (`hyperfy-xyz/hyperfy`):**
  - Modern open-source JS/TS + Three.js WebXR virtual world engine emphasizing fast browser rendering, component-based scripting, and real-time multiplayer.
- **Wolvic (`Igalia/wolvic`):**
  - Open-source standalone XR browser (originating from Mozilla *Firefox Reality*, maintained by Igalia) targeting standalone headsets.
  - **Key Spatial UX Pattern:** XR-first multi-window/tab management arranged along a **cylindrical curve** around the user's field of view to preserve uniform focal distance, maximize readability, and reduce neck strain; primary open-source browser reference for WebXR + hand tracking + spatial audio.

### 2.3 WebXR Multiplayer Frameworks & Native OpenXR Engine Starters

- **Networked-Aframe (`networked-aframe/networked-aframe`):**
  - Open-source multi-user layer atop A-Frame (`aframevr/aframe`) + Three.js with pluggable WebRTC/WebSocket adapters and spatial audio.
  - Includes the concrete **`basic-multi-streams`** reference example using **`networked-video-source`** to pipe `getDisplayMedia` / `getUserMedia` feeds directly onto networked 3D planes.
- **Needle Engine (`needle-engine/needle-engine-samples`):**
  - TypeScript/Three.js/WebXR toolchain (also integrates Unity/glTF pipelines) shipping turnkey components for multiplayer state sync, WebRTC VoIP, and **browser screen sharing mapped onto 3D objects**, with minimal Vite starter templates.
- **Wonderland Engine (`WonderlandEngine/wonderland-cloud-examples`):**
  - High-performance WASM + JS/TS WebXR engine built specifically for high framerate on mobile/standalone VR headsets; multiplayer examples integrate server state or P2P CRDTs (`Yjs/y-webrtc`).
- **React Three Fiber WebXR (`pmndrs/xr`):**
  - Declarative React + Three.js WebXR primitives (`createXRStore()`, `<XR>`), commonly paired with PartyKit, Colyseus, Socket.io, or WebRTC/Yjs for multi-user state.
- **Godot 4 + OpenXR + Godot XR Tools:**
  - Exposes **`OpenXRCompositionLayerQuad`** and **`OpenXRCompositionLayerCylinder`** directly as scene nodes paired with a `SubViewport` (zero custom C++ boilerplate for crisp hardware-composited 2D UI!).
  - `Darkrock-Studios/godot-vr-multiplayer-template`: Godot 4 + Godot XR Tools lobby/menu room, LAN discovery, positional voice chat, and networked grabbing.
  - `goatchurchprime/Godot_XR_networking`: Godot XR Tools networking sample with an in-VR `NetworkGateway` dashboard supporting **ENet, WebSockets, and WebRTC**.
  - `GodotVR/godot-xr-template`: Official OpenXR + XR Tools single-player baseline.
- **StereoKit (`StereoKit/StereoKit`):**
  - Ultra-lightweight, code-first C# OpenXR engine with immediate-mode spatial UI, physics, and fast iteration targeting standalone headsets and PCVR. Does not bundle an opinionated cloud backend (typically paired with LiteNetLib, DarkRift, Ruffles, WebSockets, or WebRTC); reference demos reside under `/Examples/StereoKitTest/Demos/`.

---

## 3. Core Solved Engineering Problems & Technical Deep Dives

### 3.1 Crisp 2D Text & Floating Windows in VR (Eliminating Double-Sampling)

**Why Naive 3D UI Quads Fail on ~20 PPD Headsets (Steam Frame):**
1. App renders 2D UI/text to an offscreen texture.
2. GPU rasterizes that texture onto a 3D quad inside the main stereo eye-buffer (subject to MSAA, mipmapping, eye-buffer resolution scaling, and foveated rendering).
3. OpenXR runtime applies barrel/pincushion lens distortion by resampling the entire eye-buffer onto the physical LCD panels.
4. Result: **double-sampling** produces severe shimmering, sub-pixel blur, and eye fatigue on dense text like Steam game lists.

**Hardware Compositor Fix (`XR_KHR_composition_layer_quad` & `XR_KHR_composition_layer_cylinder`):**
- Submit 2D window textures (`XrCompositionLayerQuad` / `XrCompositionLayerCylinder`) directly in `xrEndFrame` alongside the primary 3D projection layer.
- **Benefits:**
  1. **Single-Sampling:** Hardware compositor warps the 2D texture directly to lens space, skipping 3D eye-buffer rasterization.
  2. **Independent Resolution:** Sharp native text regardless of 3D scene resolution scale or foveation.
  3. **Asynchronous Reprojection:** Layer tracks head motion at native compositor refresh rate (90/120 Hz) even if the 3D lobby dips frames.
- **Quad vs. Cylinder Selection:**
  - `XR_KHR_composition_layer_quad`: Best for compact floating cards, HUD toolbars, notifications, narrow panels. Wide flat quads placed close suffer peripheral optical distortion and focal plane mismatch.
  - `XR_KHR_composition_layer_cylinder`: Best for wide shared cinema screens, desktop mirrors, and curved multi-window workspaces wrapping around the user's focal arc.
- **Implementation Best Practices & Limits:**
  - Match backing texture (`SubViewport`/canvas) texel density closely to displayed physical angular size (too low = pixelated; too high = wasted VRAM/bandwidth with diminishing returns).
  - Use **`XR_COMPOSITION_LAYER_BLEND_TEXTURE_ALPHA_BIT_KHR`** with **premultiplied alpha** to prevent dark/bright edge halos around anti-aliased glyphs; prefer opaque window backdrops where possible to avoid extra compositor alpha-blending cost.
  - **Depth Occlusion Caveat:** Composition layers render infinitely on top of 3D geometry by default unless depth submission (`XR_KHR_composition_layer_depth`) or explicit depth-mask punch-through is implemented. **Spatial layout workaround:** place shared curved screens outside the avatar seating arc (e.g., screens at 2.5–3.5 m, avatars at 1.4–2.0 m side-by-side) so avatars never physically pass behind/through a screen plane.

**Cross-Platform Spatial Ergonomics Cheat Sheet:**

| Parameter | Recommended Spec | Source Basis |
|---|---|---|
| Default floating UI distance | **1.0–2.0 m** (sweet spot ~1.5 m; never `< 0.5 m`; cinema screens `2.5–4.0 m`) | Meta Horizon OS HIG, visionOS HIG |
| Primary safe viewing cone | **58° horizontal × 54° vertical** (within 70°×66° layout / 110° optical FOV) | Meta Horizon OS HIG |
| Distance-normalized scaling | **Dynamic angular scaling** (visionOS `.dynamic`, 1360 pt/m; Google Daydream `dmm`) | visionOS HIG, Daydream |
| Hit target size & spacing | Min **48×48 dp** (rec **60×60 dp**) + invisible hit-slop; **16 dp ≈ 1° visual arc** gap | Meta Horizon OS HIG, visionOS |
| Default window bounds | Landscape `1024×640 dp`, compact `400×640 dp`; resize `320×500` to `1600×960 dp` | Meta Horizon OS HIG |
| Window manipulation chrome | Single **bottom drag pill** (move + XYZ depth); corner resize handles; bottom ornaments overlap edge ~20 pt | visionOS HIG |

### 3.2 Serverless / P2P WebRTC & Native ↔ Browser Interop

**Zero-Server / Serverless Orchestration & CRDTs:**
- **Trystero (`dmotz/trystero`):** Zero-backend browser WebRTC library using decentralized public signaling "couriers" (**Nostr, BitTorrent trackers, MQTT, IPFS, Firebase, Supabase**) purely to exchange SDP/ICE handshakes. Once connected, binary data channels, audio, and video flow purely peer-to-peer.
- **y-webrtc (`Yjs/y-webrtc`):** P2P CRDT state synchronization provider over WebRTC (composable with Trystero via community bridges like `y-webrtc-trystero` for conflict-free shared window poses, room queues, and game votes).
- **VDO.Ninja (`steveseguin/vdo.ninja`):** Production-validated P2P WebRTC ultra-low-latency audio, camera, and screen-sharing tool; servers only broker handshakes while media streams directly peer-to-peer.

**Native + Browser Cross-Platform WebRTC Libraries (No Embedded Browser Required):**
- **`jhelsing/matchbox`** (`matchbox_socket`, `matchbox_server`): Rust P2P WebRTC DataChannels supporting reliable/ordered and unreliable/unordered (UDP-like) messaging identically across **native targets and WASM browsers** (standard in Bevy/GGRS rollback networking).
- **`algesten/str0m`**: Pure-Rust sans-I/O ICE/DTLS/RTP/SRTP WebRTC stack with WHIP/WHEP support for native apps, custom SFUs, or media relays.
- **`paullouisageneau/libdatachannel`**: Lightweight standalone C/C++ implementation of WebRTC DataChannels, Media Transport, and STUN/TURN/ICE; widely embedded in native engines (including Godot WebRTC plugins).

**P2P Mesh Scaling Math, Bandwidth Caps & NAT/TURN Limits:**
- **Mesh Scaling ($O(N^2)$):** Each peer maintains $N-1$ outbound and $N-1$ inbound streams.
  - **Voice + 6DoF Pose Data:** Low bandwidth (~15–30 Kbps pose DataChannel + ~32–48 Kbps Opus voice per peer) — scales comfortably to ~8–10 peers.
  - **Video / Screen Sharing:** At just 1 Mbps/stream, a 6-peer mesh demands 5 Mbps upload from every sender; at crisp 1080p screen sharing (2–6 Mbps), home residential uplinks saturate rapidly. **Hard practical cap: 4–6 peers max** in a video mesh (and limit simultaneous active screen sharers to 1–2 with bitrate caps via SDP / `RTCRtpSender`). Beyond 6 peers, transition to an **SFU** (`mediasoup`, Janus, Pion, or LiveKit).
- **NAT Traversal & TURN Tax:** STUN hole-punching succeeds on ~80–90% of consumer links, leaving **~10%–20%** behind symmetric NATs, CGNAT, or strict firewalls requiring a **TURN relay**. In a P2P mesh, a TURN-relayed peer multiplies relay server traffic by $N-1$, eroding pure-P2P cost advantages at larger room sizes. Always provision a fallback TURN server even in small friend-group deployments.

### 3.3 WebRTC + Web Audio API Spatialization Pipeline & Chromium/WebVR Bugs

Standard per-peer Web Audio spatialization graph:
```js
const remoteStream = event.streams[0];
const sourceNode = audioCtx.createMediaStreamAudioSourceNode(remoteStream);
const pannerNode = audioCtx.createPanner();
pannerNode.panningModel = 'HRTF'; // fallback to 'equalpower' on constrained ARM SoCs
sourceNode.connect(pannerNode).connect(audioCtx.destination);
```

**Documented Production Failure Modes & Mitigations:**
1. **`AudioContext` Autoplay Suspension:** Chromium suspends newly created `AudioContext` instances until an explicit user gesture. Remote peers already speaking on room entry will be silent unless room entry requires an explicit click/trigger calling `audioCtx.resume()`.
2. **Zombie Peer Connections & Delayed GC:** Chromium can lag in releasing closed `RTCPeerConnection` pipelines, leaking audio threads and exhausting internal connection limits. Always explicitly invoke `track.stop()` on every local/remote `MediaStreamTrack` and `pc.close()` on disconnect.
3. **Mobile/Standalone ARM `HRTF` CPU Spikes:** Running `'HRTF'` convolution on multiple concurrent `PannerNode` streams inside mobile Chromium (Quest Browser, Snapdragon SoCs) causes audio buffer underruns and stutter. Dynamically downgrade distant or non-primary speakers to `panningModel = 'equalpower'`.
4. **Echo Cancellation (AEC) Breakdown with Open-Ear Headsets:** Routing WebRTC remote audio through a Web Audio graph while capturing from open-ear VR speakers triggers severe acoustic feedback loops unless `getUserMedia` explicitly enforces `{ echoCancellation: true, noiseSuppression: true }` and the app defaults to smart voice-activity gating or quick push-to-mute.

---

## 4. Rejected Approaches & Anti-Patterns (With Evidence)

| Anti-Pattern / Rejected Approach | Observed Failure Mode & Prior-Art Evidence | Recommended Replacement |
|---|---|---|
| **1. Heavy 3D Interactive House / World for a Pre-Game Lobby** | *SteamVR Home* (Source 2) consumes heavy GPU/VRAM and slows boot/handoff; power users routinely disable `enableHomeApp` in `steamvr.vrsettings` to drop straight into the empty void. Valve itself abandoned heavy 3D rooms on standalone *Steam Frame* in favor of lightweight *Aurora* skyboxes. | Minimalist serene skybox/horizon + floating glass UI panels. Spend GPU budget on crisp text and responsive social presence. |
| **2. Rendering 2D Text Windows in the Main 3D Eye Buffer** | Double-sampling (UI texture → 3D eye buffer → lens distortion warp) plus foveation makes dense text (Steam library lists) blurry and fatiguing, especially on ~20 PPD panels like Steam Frame. | OpenXR `XR_KHR_composition_layer_quad` / `XR_KHR_composition_layer_cylinder` (or native structured large-type UI + WebXR layers). |
| **3. Relying on OpenXR `XR_EXTX_overlay` for Persistent Cross-Game Lobby** | `XR_EXTX_overlay` stalled as a provisional extension and is **not** broadly supported as a third-party API on SteamVR OpenXR. | Decouple a headless PipeWire-routed voice/presence daemon from the 3D scene app; suspend/exit 3D lobby on `steam://rungameid/` and auto-reopen on game exit (or use legacy OpenVR `IVROverlay` exclusively if an in-game HUD is mandatory). |
| **4. Full-Body IK or Uncanny Semi-Realistic Avatars in v1** | 3-point tracking (head + 2 hands) produces unnatural IK knees/elbows; near-realistic faces lacking micro-expressions trigger uncanny-valley rejection (*Walkabout Mini Golf*, *Demeo*, *Bigscreen*, *Workrooms*, and *Apple Spatial Personas* all omit legs in favor of busts/heads+hands). | Translucent floating 3D bust/portal frame + tracked hands + subtle lip-flap + eye-gaze vectors (stylized/voxel v1 → higher-fidelity v2 in the exact same spatial container). |
| **5. Rigid Seat Snapping Overriding Physical Height** | *Bigscreen* seat-snapping that ignores real eye-line/posture breaks spatial agency and triggers immediate VR discomfort. | Anchor horizontal XZ seat slots (`SpatialTemplate` style) while preserving each user's real head height/offset and allowing local micro-recentering and manual Persona repositioning. |
| **6. Head-Locked Floating Windows or Seats** | Locking UI rigidly to head orientation prevents natural glancing at friends/environment and induces motion sickness (explicitly forbidden in Apple visionOS HIG). | World-anchor windows/seats around the shared content origin; offer an explicit "Recenter" action instead of continuous head-lock. |
| **7. Laser-Pointer Virtual Keyboard Typing for Game Discovery** | *Bigscreen* / VR desktop studies show laser pointers lack tactile friction; typing queries or navigating dense desktop UIs via 6DoF rays is slow, jittery, and kills social flow. | Visual "Games We Both Own" shared picker boards, gaze-hover + trigger or raycast + thumbstick scroll, shared pointing laser dots, and companion desktop/phone input. |
| **8. Sharing Desktops Without Strict Private-by-Default Isolation** | Accidental exposure of DMs, passwords, and notifications in shared VR spaces led *Immersed* to ban screen sharing in public rooms and *Resonite* to isolate personal UI in a separate `Userspace`. | Explicit two-tier model: private local `Userspace` windows invisible to peers vs. explicitly cast `Worldspace` screens with unmistakable visual shared badges. |
| **9. Unmanaged Open-Mic Audio in Co-Watching Rooms** | Open-ear headset speakers feeding cinema/desktop audio back into mics create persistent room-wide echo loops (*Bigscreen* primary UX complaint). | Default AEC + noise suppression + smart voice activity gate + instant one-button/gesture mute; duck/separate desktop share audio cleanly from mic capture. |
| **10. Pure P2P Mesh Beyond 4–6 Peers or Skipping TURN** | $O(N^2)$ upload bandwidth saturates home uplinks above 4–6 video peers; 10–20% of real-world users behind symmetric NAT/CGNAT silently fail to connect without TURN. | Cap P2P mesh to 2–5 friend rooms with 1–2 active screen streams + fallback TURN; plan clean migration to an SFU (`mediasoup` / LiveKit) if scaling larger. |
| **11. X11 Screen Scraping on SteamOS / Linux** | Broken/blocked under modern Wayland security models (KDE Plasma Wayland on SteamOS 3). | PipeWire + XDG Desktop Portal (`ScreenCast`) userspace capture (proven by *WayVR*), or nested Wayland compositing (*Stardust XR `flatland`*) for advanced local app embedding. |

---

## 5. Annotated Bibliography of Examined Sources & Repositories

### Platform Documentation & Hardware Specifications
- **Apple visionOS Human Interface Guidelines (Windows, Spatial Layout, Dynamic Scaling, SharePlay, Spatial Personas, `SpatialTemplate`)** — https://developer.apple.com/design/human-interface-guidelines/
  - *Proved:* 1360 pt/m metric scale, `.dynamic` `WorldScalingBehavior`, bottom drag bar + ~20 pt ornament overlap, `SpatialTemplate` XZ seat meters + roles (`Side-by-Side`, `Surround`, `Conversational`), soft alpha edge-fading, no head-locked UI, graceful 2D SharePlay tile fallback.
- **Meta Horizon OS Spatial Design Guidelines & Platform SDK (`Group Presence` / `Travel Together`)** — https://developers.meta.com/horizon/
  - *Proved:* 1.0–2.0 m comfortable distance, 58°×54° safe area inside 70°×66° layout, 16 dp ≈ 1° visual arc, 48–60 dp hit targets with hit slop, `320×500`–`1600×960 dp` resize limits, cylindrical curvature for wide panels, and `DestinationApiName` / `LobbySessionId` party handoff architecture.
- **Khronos OpenXR Registry (`XR_KHR_composition_layer_quad`, `XR_KHR_composition_layer_cylinder`, `XR_EXTX_overlay` status)** — https://registry.khronos.org/OpenXR/
  - *Proved:* Single-sampled hardware compositing for crisp 2D text, premultiplied alpha + depth occlusion trade-offs, and stalled status of provisional `XR_EXTX_overlay` on SteamVR.
- **Valve Steamworks Documentation (`steam://rungameid/`, `steam://joinlobby/`, Rich Presence)** — https://partner.steamgames.com/
  - *Proved:* Exact Steam URI launch/lobby deep-link mechanics (`ISteamMatchmaking::JoinLobby`, `LobbyEnter_t`) and Rich Presence overlay integration.
- **Valve Steam Frame Hardware & SteamOS Specs** — https://vrdb.app/ and https://vr.org/ (corroborated against hardware-verified notes)
  - *Proved:* 2160×2160/eye LCD (~20 PPD), 110° FOV pancake lenses, 72/90/120/144 Hz, Snapdragon 8 Gen 3 + 16 GB LPDDR5X, 440 g (185 g visor), dual inward eye-tracking cameras, SteamOS 3 (KDE Plasma/Wayland) lightweight skybox + floating multitasking window shell.
- **Google Daydream DMM (Distance-Independent Millimeters) Reference** — https://ryanhinojosa.com/
  - *Proved:* Historical foundation for angular/distance-normalized VR UI sizing.

### Commercial & Platform Social VR / Desktop Streaming
- **Bigscreen VR** — https://www.bigscreenvr.com/
  - *Proved:* Hybrid P2P/relay synchronized co-watching for 30+ users, Big Screen vs Personal Monitor split, floating bust + tracked hands social presence, and pitfalls around seat snapping, laser typing, and audio echo.
- **Immersed** — https://immersed.com/
  - *Proved:* Up to 5+ text-clarity-optimized virtual monitors, public-room screen-share lockout, and strict Private-by-Default vs explicit Private-Room screen casting.
- **Resonite** — https://resonite.com/ | https://github.com/Resonite-Community-Projects | https://github.com/Yellow-Dog-Man/Resonite-Issues
  - *Proved:* Distributed synced component-tree architecture, isolated `Userspace` vs `Worldspace` security boundary, and native GPU-accelerated WGC/PipeWire curved floating desktop panels.
- **FrameVR (FRAME)** — https://framevr.io/
  - *Proved:* Zero-install WebXR browser rooms with native "Streaming Screens" (`getDisplayMedia` tabs/windows/desktops) + spatial voice.

### Open-Source Linux Spatial Windowing & SteamVR Overlays
- **Stardust XR** — https://stardustxr.org/ | https://github.com/StardustXR (`server`, `core`, `flatland`, `protostar`, `gravity`, `telescope`)
  - *Proved:* Rust OpenXR spatial display server on Linux, Wayland-to-3D panel shell (`flatland`), coordinate-targeted launcher (`gravity`), and `telescope -f` flatscreen desktop development mode.
- **WayVR (formerly WlxOverlay-S)** — https://github.com/wayvr-org/wayvr (legacy: https://github.com/galister/WlxOverlay, https://github.com/galister/wlx-overlay-x)
  - *Proved:* Production Rust OpenXR + OpenVR overlay on SteamVR/Monado/WiVRn using XDG Desktop Portals + PipeWire for rootless Wayland desktop capture in VR.
- **SimulaVR** — https://simulavr.com/ | https://github.com/SimulaVR/Simula
  - *Proved:* Standalone Godot + Haskell VR Wayland compositor architecture.
- **Desktop+** — https://github.com/elvissteinjr/DesktopPlus
  - *Proved:* Reference C++ OpenVR `IVROverlay` floating/curved/docked desktop overlay implementation (Windows-bound).

### Open-Source Social VR, WebXR & Native OpenXR Engines
- **Hubs Foundation (Hubs CE & `dialog` SFU)** — https://hubsfoundation.org/ | https://github.com/Hubs-Foundation/hubs | https://github.com/Hubs-Foundation/dialog
  - *Proved:* Post-Mozilla community-maintained WebXR social room stack combining A-Frame, Elixir `reticulum`, and `mediasoup`-backed `dialog` SFU for multi-user spatial audio/screen-share.
- **Belivvr / XRCloud (Hubs Fork)** — https://github.com/luke-n-alpha/xrcloud | https://github.com/belivvr/xrcloud-avatar-editor
  - *Proved:* Production Hubs derivative with decoupled avatar editor.
- **Overte** — https://overte.org/ | https://github.com/overte-org/overte
  - *Proved:* Open-source C++ High Fidelity continuation with self-hosted domains, JS scripting, spatial audio, and VR/desktop parity.
- **Vircadia** — https://github.com/vircadia | https://github.com/vircadia/vircadia-world
  - *Proved:* Modern web/reactive evolution of the High Fidelity/Vircadia lineage.
- **Hyperfy** — https://github.com/hyperfy-xyz/hyperfy
  - *Proved:* Lightweight modern JS/Three.js open-source WebXR multiplayer engine.
- **Banter / SideQuest Creator SDK** — https://github.com/SideQuestVR | https://github.com/SideQuestVR/CreatorSDK
  - *Proved:* Cross-platform social VR SDK for user-scripted multiplayer spaces.
- **Wolvic XR Browser** — https://wolvic.com/ | https://github.com/Igalia/wolvic
  - *Proved:* Open-source standalone XR browser (Firefox Reality successor) demonstrating curved cylindrical multi-window browser UX and standalone WebXR execution.
- **Networked-Aframe & A-Frame** — https://github.com/networked-aframe/networked-aframe | https://github.com/aframevr/aframe
  - *Proved:* Declarative WebXR multiplayer + `basic-multi-streams` (`networked-video-source`) screen-sharing onto 3D surfaces.
- **Needle Engine** — https://needle.tools/ | https://github.com/needle-engine/needle-engine-samples
  - *Proved:* Turnkey TS/Three.js/WebXR multiplayer, WebRTC VoIP, and `getDisplayMedia` screen-sharing samples.
- **Wonderland Engine** — https://github.com/WonderlandEngine | https://github.com/WonderlandEngine/wonderland-cloud-examples
  - *Proved:* High-FPS mobile WebXR engine with multiplayer cloud templates and Yjs/WebRTC compatibility.
- **React Three Fiber WebXR (`@react-three/xr`)** — https://github.com/pmndrs/xr
  - *Proved:* Declarative React + Three.js WebXR layer (`createXRStore`, `<XR>`).
- **Godot XR Templates & Composition Layers** — https://docs.godotengine.org/ | https://github.com/Darkrock-Studios/godot-vr-multiplayer-template | https://github.com/goatchurchprime/Godot_XR_networking | https://github.com/GodotVR/godot-xr-template
  - *Proved:* Native `OpenXRCompositionLayerQuad` / `Cylinder` nodes + `SubViewport` workflow, plus open-source Godot 4 XR multiplayer lobbies with LAN discovery, positional voice, ENet/WS/WebRTC switching, and networked grab.
- **StereoKit** — https://stereokit.net/ | https://github.com/StereoKit/StereoKit
  - *Proved:* Lightweight code-first C#/OpenXR engine with fast iteration and spatial UI primitives (BYO netcode).

### Serverless / P2P WebRTC & Cross-Platform Networking Stacks
- **Trystero** — https://trystero.dev/ | https://github.com/dmotz/trystero
  - *Proved:* Zero-server browser WebRTC matchmaking via Nostr, BitTorrent trackers, MQTT, IPFS, Firebase, and Supabase.
- **VDO.Ninja** — https://vdo.ninja/ | https://github.com/steveseguin/vdo.ninja
  - *Proved:* Production-grade P2P WebRTC ultra-low-latency video/screen sharing without central media relays.
- **Yjs WebRTC (`y-webrtc`)** — https://github.com/Yjs/y-webrtc
  - *Proved:* P2P CRDT state synchronization over WebRTC DataChannels.
- **Matchbox** — https://github.com/jhelsing/matchbox
  - *Proved:* Unified Rust WebRTC DataChannel networking compiling identically to native binaries and browser WASM.
- **str0m** — https://github.com/algesten/str0m
  - *Proved:* Pure-Rust ICE/DTLS/RTP/SRTP WebRTC stack (WHIP/WHEP) for native clients and custom SFUs.
- **libdatachannel** — https://github.com/paullouisageneau/libdatachannel
  - *Proved:* Standalone C/C++ WebRTC DataChannels + Media + STUN/TURN/ICE library bridging native engines and browsers.
- **mediasoup** — https://mediasoup.org/
  - *Proved:* Production WebRTC SFU scaling past the 4–6 peer $O(N^2)$ P2P video mesh limit.