# Prior Art & Similar Projects: Multiplayer VR Lobby, Co-Watching & Floating Spatial Windows

*Research track 02 · Completed 2026-12-26 · See [README.md](README.md) for cross-report reconciliations.*

Context anchored to target hardware/ecosystem: **Valve Steam Frame** (SteamOS 3 aarch64/KDE Plasma/Wayland, Snapdragon 8 Gen 3, 2160×2160/eye ≈ **20 PPD**, 110° FOV, dual inward **eye-tracking** cameras, standalone + PCVR wireless streaming) paired with **Apple Vision Pro** spatial window/Persona aesthetics.

---

## 1. Landscape Overview & Comparison Table

### A. Commercial & Platform Benchmarks

| Project | Stack / Runtime | Spatial Windows & Screen Sharing | Avatar Model | Lobby → Game Handoff | Core Lesson for Us |
|---|---|---|---|---|---|
| **Valve Steam Frame (Default Home)** | SteamOS 3 (Linux/KDE Plasma), SteamVR | Lightweight skybox (Aurora) + pinnable floating 2D OS/Steam panels; skips heavy 3D geometry to save battery/RAM | None natively in default standalone shell | Native SteamOS launcher | **Minimalism wins:** keep the lobby visually calm/lightweight (skybox + crisp floating panels) so it boots fast and doesn't burn GPU/battery. |
| **SteamVR Home (PCVR)** | Source 2 (proprietary) | Floating dashboard panels + 3D interactive game-wall posters/trophies | Stylized full/upper avatars with spatial voice | **Broken party handoff:** launching a game exits Home as a separate app; friends don't auto-migrate unless game supports Steamworks invites | Many power users disable `enableHomeApp` due to VRAM/GPU bloat. Don't rebuild Source 2; do solve the party handoff UX. |
| **Apple visionOS (SharePlay + Spatial Personas)** | visionOS / RealityKit / GroupActivities | Glass floating windows with **dynamic scaling** (1360 pt/m), bottom grab bar, curved/angled arrangement; gaze+pinch | **Spatial Personas:** frameless 6DoF floating bust + hands with feathered alpha mask, eye contact, spatial templates (`Side-by-Side`, `Surround`, `Conversational`), 2D tile fallback | OS-level SharePlay activity sync across apps | **Gold standard for floating window & bust-avatar UX.** Steal `SpatialTemplate` auto-seating, bottom drag bar, dynamic scaling, and graceful 2D fallback. |
| **Bigscreen VR** | Native VR (Unity) + custom desktop streamer | 1 shared "Big Screen" + optional private "Personal Monitor" per user; synced video/desktop over UDP/WebRTC hybrid + relay | Floating bust + tracked hands; spatial voice; laser drawing | None (destination app) | Best-in-class social co-watching feel; proves floating busts + synced screen + spatial audio = strong presence. Watch out for seat-snap height mismatches and mic echo. |
| **Virtual Desktop** | Native VR client + Windows/Mac streamer | Up to 3 crisp curved floating monitors, hardware encode (NVENC/AMF/QSV), ultra-low latency | Solo-focused | Direct PCVR game launcher tab | Benchmark for **text clarity, low latency, and curved screen ergonomics** — zero fluff UI. |
| **Immersed** | Native VR + desktop agent | Up to 5 virtual screens; strict **Private by default** in public rooms, opt-in per-screen sharing in private rooms + shared whiteboard | Floating bust + hands | None (productivity) | Cleanest UX boundary between **private personal screens** and **explicitly cast shared screens**. |
| **Meta Horizon Home & Workrooms** | Horizon OS (Android/OpenXR) | Home: Watch Parties + floating 2D OS panels (curved/multi-window). Workrooms: laptop passthrough + front-of-room shared presentation screen | Upper-body floating bust anchored at virtual desk/seating | **Best-in-class `Group Presence` + `Travel Together`:** OS deep-links entire party into shared `DestinationApiName` + `LobbySessionId` | Steal the **"Pick Together → Launch Together"** mental model (adapted to Steam URL schemes). |
| **VRChat** | Unity (proprietary) | World-placed AVPro URL video players (Udon-synced); no native OS desktop capture; local Personal Mirror | Full-body IK / custom user avatars + **Personal Space** proximity hide bubble | Portals dropped in-world that friends walk through to join next world | Steal the **spatial portal / launch card** metaphor and **Personal Space proximity fade/hide**. |
| **Resonite** | Custom C# real-time distributed DB engine | Native GPU-accelerated OS desktop/window capture (WGC/PipeWire) spawned as grabbable curved 3D panels; multi-user streamable | Full/custom avatars; strict **Userspace** (private OS/dash) vs **Worldspace** (shared) split | Session orbs / world links | **Architectural gold:** strict `Userspace` (private UI/dash) vs `Worldspace` (shared synced objects) prevents privacy leaks and griefing. |
| **FrameVR / Spatial.io / Banter** | WebXR (Babylon/Three/Unity) + WebRTC | Browser-link instant join; shared "Streaming Screens" via `getDisplayMedia` + spatial web panels & embedded browsers | Stylized floating busts/avatars; 2D desktop browser peers coexist with VR peers | URL/portal transitions | Proves **zero-install browser join** is magic for inviting a friend who isn't in VR yet (or testing on a Mac!). |

---

### B. Open-Source Projects, Spatial Compositors & Networking Stacks

| Project | Language / Stack | Networking / Media | What It Solves | Repository / URL |
|---|---|---|---|---|
| **Stardust XR** | Rust, OpenXR (Monado/WiVRn), Wayland | Local spatial display server (`server`, `fusion` SDK); Wayland 2D windows (`flatland`); spatial launcher (`protostar`, `gravity`) | **Linux native spatial windowing** — runs real Wayland 2D apps as 3D panels alongside native 3D clients; includes **`telescope -f` flatscreen dev mode** | https://github.com/StardustXR (`server`, `flatland`, `protostar`, `gravity`, `telescope`) / https://stardustxr.org/ |
| **WayVR** (fka *WlxOverlay-S*) | Rust, OpenXR & OpenVR, PipeWire | Local overlay (PipeWire + XDG Desktop Portal screen capture) | **Linux SteamVR/Monado floating desktop windows** with curved panels, wrist watch UI, minimal overhead (inspired by Windows *XSOverlay*) | https://github.com/wayvr-org/wayvr (legacy: `galister/WlxOverlay`) |
| **SimulaVR** | Godot + Haskell + wlroots | Standalone VR Wayland compositor | Full Linux VR desktop WM rendering real Linux windows in 3D | https://github.com/SimulaVR/Simula / https://simulavr.com/ |
| **Desktop+** | C++ / OpenVR (`IVROverlay`) | Local SteamVR overlay | Reference UX for floating/curved/docked desktop overlays on SteamVR (Windows) | https://github.com/elvissteinjr/DesktopPlus |
| **Hubs Foundation (Hubs CE)** & **Belivvr XRCloud** | Three.js / A-Frame / Elixir (`reticulum`) + `dialog` | **mediasoup WebRTC SFU** (`dialog`) for spatial audio + screen/webcam video + synced pinned media | Battle-tested open-source social WebXR room: drop URL/screen into 3D space, pin, resize, walk around with spatial voice | https://github.com/Hubs-Foundation/hubs / https://github.com/Hubs-Foundation/dialog / https://hubsfoundation.org/ / https://github.com/luke-n-alpha/xrcloud |
| **Overte** & **Vircadia** | C++ (Overte) / Web+TS (`vircadia-world`) | Domain servers + spatial audio + WebEntity shared screens | Self-hosted social VR worlds with JS-scriptable shared panels | https://github.com/overte-org/overte / https://github.com/vircadia/vircadia-world |
| **Hyperfy** | JS/TS, Three.js, Node | Authoritative room server + WebXR | Modern lightweight open-source browser 3D multiplayer engine with component apps | https://github.com/hyperfy-xyz/hyperfy |
| **Wolvic** | C++ / Java / GeckoView / OpenXR | Standalone XR browser | Reference UX for **curved multi-window browser tray** in standalone VR | https://github.com/Igalia/wolvic / https://wolvic.com/ |
| **Networked-Aframe (NAF)** | JS / A-Frame / Three.js | WebRTC adapters (EasyRTC, Janus, WebSocket) | Fastest WebXR multiplayer + `networked-video-source` screen sharing onto 3D planes (`basic-multi-streams`) | https://github.com/networked-aframe/networked-aframe |
| **Needle Engine** | TS / Three.js / WebXR (+ Unity/Blender) | Built-in multiplayer state + WebRTC VoIP + `getDisplayMedia` screen-share to 3D meshes | Turnkey WebXR co-watching / screenshare sample architecture | https://github.com/needle-engine/needle-engine-samples / https://needle.tools/ |
| **Wonderland Engine** + **pmndrs/xr** | WASM+TS (Wonderland) / React Three Fiber (`@react-three/xr`) | Pluggable (WebSockets, Yjs, PartyKit, WebRTC) | High-FPS mobile WebXR rendering (Wonderland) or declarative React 3D UI (`@react-three/xr`) | https://github.com/WonderlandEngine/wonderland-cloud-examples / https://github.com/pmndrs/xr |
| **Godot XR Multiplayer Templates** | Godot 4 + OpenXR + Godot XR Tools | ENet / WebSockets / WebRTC + positional voice + LAN discovery | Open-source native OpenXR lobby + networked grab + spatial voice starters; Godot supports `OpenXRCompositionLayerQuad`/`Cylinder` | https://github.com/Darkrock-Studios/godot-vr-multiplayer-template / https://github.com/goatchurchprime/Godot_XR_networking / https://github.com/GodotVR/godot-xr-template |
| **StereoKit** | C# / OpenXR | Bring-your-own netcode (LiteNetLib / WebRTC) | Ultra-lightweight code-first OpenXR engine with crisp immediate-mode spatial UI (`UI.WindowBegin`) | https://github.com/StereoKit/StereoKit / https://stereokit.net/ |
| **Trystero** / **VDO.Ninja** / **y-webrtc** | JS / Browser WebRTC | **Serverless P2P:** Trystero signals via Nostr/BitTorrent/MQTT/Firebase; VDO.Ninja does P2P screen/video; `y-webrtc` syncs CRDT state | Zero-backend P2P room discovery + state + media in browsers | https://github.com/dmotz/trystero / https://github.com/steveseguin/vdo.ninja / https://github.com/Yjs/y-webrtc |
| **Matchbox** / **str0m** / **libdatachannel** | Rust (`matchbox`, `str0m`) / C++ (`libdatachannel`) | WebRTC DataChannels & RTP/SRTP **identically across Native + WASM/Browser** | Bridges native OpenXR (Steam Frame/PC) and browser clients over standard WebRTC without bundling Chromium | https://github.com/jhelsing/matchbox / https://github.com/algesten/str0m / https://github.com/paullouisageneau/libdatachannel |

---

## 2. Concrete "Steal This Pattern" Design Lessons

### A. Pre-Game Lobby UX & Game-Launch Handoff
1. **Steal Meta's "Travel Together" UX, implemented via Steam URL Schemes + Ready-Check:**
   - Meta Horizon Home works because picking a game is a **shared object** in the room (not hidden in each user's private menu), followed by a single synchronized launch action.
   - For Steam/SteamOS, build a **Shared Game Picker Board** (either via Steam Web API owned-games intersection to show *"Games We Both Own"* + store trailers, or via one user's shared Steam library screen).
   - Once the group clicks **"Ready / Launch Together"**:
     - Trigger `steam://rungameid/<AppID>` locally on each participant's machine, OR once the host creates an in-game Steam lobby, broadcast `steam://joinlobby/<AppID>/<LobbyID>/<HostSteamID>` over the lobby's data channel so peers jump directly past main menus where supported.
2. **Decouple Voice & Lobby Presence from the 3D Scene App:**
   - **Critical SteamVR/OpenXR constraint:** On SteamVR, launching a VR game terminates or backgrounds the current OpenXR scene app. Furthermore, OpenXR's provisional overlay extension **`XR_EXTX_overlay` is NOT supported as a general third-party overlay API in SteamVR** (only legacy OpenVR `VRApplication_Overlay` / `IVROverlay` runs persistently across games).
   - **Pattern to steal:** Separate the **thin voice/session daemon** (or keep voice in Steam Voice / Discord / a headless background WebRTC audio process routed through SteamOS PipeWire) from the **3D lobby renderer**. When the game launches:
     1. Voice stays uninterrupted in the background (or gracefully hands off if the game has built-in spatial voice).
     2. The 3D lobby enters a suspended/parked state (freeing 100% of GPU/VRAM for the game) and automatically **re-summons the room** when the game exits so friends land right back in the hangout to pick the next game.
3. **Steal Steam Frame's Lightweight Void/Skybox Aesthetic:**
   - Skip a heavy Source 2 house. A clean panoramic skybox / subtle horizon grid + tasteful ambient lighting keeps memory tiny, boot time <2 seconds, and visual focus 100% on friends and floating screens.

---

### B. Floating 2D/3D Windows & Shared Virtual Screens
1. **Use OpenXR Composition Layers (`XR_KHR_composition_layer_quad` / `cylinder`) for Text-Heavy Windows:**
   - Steam Frame is ~**20 PPD** (2160×2160 LCD). Rendering a Steam library list into the 3D eye buffer causes **double-sampling blur** (texture → eye buffer → lens distortion warp), making small list text fatiguing to read.
   - Submitting 2D windows as native OpenXR **Quad** (for compact/floating cards) or **Cylinder** (for wide/shared cinema/desktop screens) composition layers bypasses eye-buffer rasterization so the compositor samples the 2D texture once directly onto the lenses at native resolution and refresh rate (Godot exposes `OpenXRCompositionLayerQuad`/`Cylinder` directly).
   - *Gotcha:* Composition layers don't depth-occlude with 3D avatars unless `XR_KHR_composition_layer_depth` or punch-through alpha cutout masks are used — solve this cleanly by placing shared screens behind/beyond the conversational seating arc so avatars never intersect the screen plane!
2. **Adopt Concrete Ergonomic Numbers (visionOS + Meta Horizon OS HIG):**
   - **Placement distance:** Default **1.5–2.0 m** (comfortable range **1.0–2.0 m**; never `< 0.5 m` due to vergence-accommodation eye strain; `> 3 m` only for large cinema screens).
   - **Safe viewing cone:** Keep primary content inside **58° horizontal × 54° vertical** so users don't crane their necks.
   - **Curvature:** Flat quads for narrow windows (`< ~45°` wide); gentle **cylindrical curvature** centered on the viewer for wide/multi-window workspaces and shared big screens (keeps outer text equidistant from the eye).
   - **Scaling & legibility:** Follow **dynamic angular scaling** (visionOS `.dynamic` scaling / Google Daydream `dmm` concept): as a user pushes a window farther back, scale it up proportionally so angular text size stays constant. Minimum hit targets **48–60 dp** (~**1° visual arc** separation between clickable items). Use high-contrast sans-serif UI at larger point sizes than desktop web defaults.
   - **Window Chrome (Steal visionOS):** Put a single minimalist **bottom grab pill** (for move/push-pull) + subtle **bottom-corner resize arcs** that only illuminate on hover. Never build noisy desktop titlebars.
3. **Hybrid Input: Laser Raycast + Thumbstick Scroll + Optional Eye-Gaze Hover:**
   - Steam Frame ships with **eye tracking** AND controllers.
   - **Steal both worlds:** Support visionOS-style **gaze-hover + quick pinch/trigger** (zero "Gorilla Arm" fatigue when casually browsing Steam lists or leaning back!) alongside standard **controller laser raycast + thumbstick scroll** for pointing at shared screens so friends can *see* your laser dot when saying *"look at that game right there!"* (Bigscreen's shared pointing laser is essential for co-browsing).
4. **Strict Private vs. Shared Window Boundary (Steal Resonite + Immersed):**
   - Every window has an explicit, unmistakable ownership state:
     - **Private (`Userspace`):** Visible only to you (tinted edge or subtle personal frame; e.g., your local Steam library/chat/DMs). Never accidentally broadcast.
     - **Shared (`Worldspace`):** Explicitly promoted ("Push to Room" button or drag into the central shared zone), visibly framed with a subtle shared glow/badge + presenter indicator so everyone knows it's live.
   - For Steam library browsing: even better than raw desktop video capture for text legibility is **synchronized structured UI** (an interactive shared Steam library/store panel rendered crisply locally on each client via synced scroll/hover/selection state!), reserving WebRTC video streaming for actual trailers, gameplay streams, and ad-hoc desktop shares.

---

### C. Vision Pro Persona-Like Minimal Floating 3D Window Avatars
1. **Frameless Floating Bust / Portal Frame + Tracked Hands (No Legs, No Bad IK):**
   - *Walkabout Mini Golf*, *Demeo*, *Bigscreen*, *Workrooms*, and *Apple Spatial Personas* all converged on the same truth: **6DoF head + tracked hands + subtle upper torso/bust** captures ~95% of human social presence while dodging 100% of uncanny-valley full-body IK glitches.
   - **v1 → v2 Progression Path:**
     - **v1 (Cheap, expressive, charming):** A translucent Vision-like **floating spatial frame / softly feathered vignette** holding a clean stylized/voxel/low-poly bust + animated gaze eyes + mouth-amplitude lip-flap + minimal floating hands (or controller pointers). High readability, zero uncanny valley, cheap on Snapdragon 8 Gen 3.
     - **v2 (High-fidelity):** Swap the interior of the exact same 6DoF floating bust container for eye-tracked expressive avatar rigs, webcam video planes, or volumetric/neural portraits without changing any spatial layout code.
2. **Steal Apple's `SpatialTemplate` Automatic Seating Modes:**
   - Don't make users teleport awkwardly around a room just to face a screen or each other. Provide **2–3 one-click room layouts** that smoothly glide avatars into ergonomically computed seats (measured in meters around the content origin):
     - **`Conversational` (Arc / Across):** Avatars face each other in a comfortable semi-circle (~1.5–2.2 m apart) when just hanging out.
     - **`Co-Watch / Side-by-Side`:** When a shared screen opens, avatars smoothly shift into a shallow curved arc beside you facing the shared screen (~2.5–3.5 m from screen) so you can turn your head slightly to catch a friend's reaction and eye contact.
     - **Manual drag override:** Just like visionOS, let a user grab a friend's floating avatar frame locally (or adjust seating order) without breaking shared gaze geometry.
3. **Personal Space & Eye Contact:**
   - **Proximity fade:** If two avatars move closer than ~0.6–0.8 m (or clip a window), smoothly ramp alpha transparency down (Spatial Personas / VRChat Personal Space) instead of hard-clipping geometry into someone's face.
   - **Eye contact & gaze awareness:** Steam Frame's inward eye-tracking cameras (when exposed locally via OpenXR `XR_EXT_eye_gaze_interaction`) let your avatar's eyes actually look at a friend or at the exact Steam game card you're reading—massively boosting social presence even on a minimal stylized/voxel face!
4. **First-Class 2D Browser Fallback:**
   - Friends joining from a Mac/PC browser render inside a crisp **floating glass video/avatar portal frame** in the exact same seat slot as VR Spatial Personas, so mixed VR + desktop hangouts feel cohesive (not second-class).

---

### D. Serverless / P2P Multiplayer Architecture (Native + Browser)
1. **Where Pure P2P Mesh Works — and Exact Limits:**
   - For a **2–5 friend pre-game VR lobby**, WebRTC P2P Mesh is ideal: zero media-server cost, lowest possible LAN/regional latency, trivial deployment.
   - **The hard math ($O(N^2)$):** Each peer uploads $N-1$ copies of every outbound media track.
     - **Transforms (head/hand/gaze pose @ 20–30 Hz via unordered unreliable DataChannel):** ~15–30 Kbps/peer — easily scales to 10+ peers in mesh.
     - **Opus Spatial Voice (~32–48 Kbps/peer):** easily scales to 8–10 peers in mesh.
     - **Shared Desktop / Video Stream (2–6 Mbps @ 1080p30/60):** **Hard wall at ~4–5 peers** for residential uplinks (1 presenter uploading 4×4 Mbps = 16 Mbps). Limit to **1–2 simultaneous active screen streams** in mesh mode, and dynamically scale bitrate/FPS for screen share (sharp 1080p @ 10–15 fps for static Steam library text vs 720p/1080p @ 30–60 fps for trailers/gameplay).
2. **Signaling & NAT Traversal Reality Check:**
   - **Zero-server signaling:** **Trystero** (`dmotz/trystero`) proves you can bootstrap WebRTC rooms using public Nostr relays / BitTorrent WebSocket trackers / MQTT with zero backend—or host a tiny <100-line signaling relay (e.g., on a small always-on host or Cloudflare Workers/PartyKit).
   - **The 10–20% Symmetric NAT Tax:** STUN handles ~80–90% of home routers, but **10–20% of connections fail direct UDP** behind symmetric NAT/CGNAT and require a **TURN relay** (e.g., self-hosted `coturn` or Cloudflare Calls TURN). Build TURN config into v1 from day one so a friend on CGNAT isn't silently blocked.
   *(See [03-p2p-networking-tailscale-tailcat.md](03-p2p-networking-tailscale-tailcat.md) for Tailscale `tailcat` signaling and host-minted ephemeral Cloudflare Realtime TURN.)*
3. **Heterogeneous Native (Steam Frame) + Browser Clients:**
   - **Path 1 — WebXR-first (Fastest cross-platform v1):** Single TypeScript codebase (`Three.js` / `@react-three/xr` / `Needle` / `Wonderland`) + browser WebRTC + `Trystero` / `y-webrtc`. Instant URL join on desktop browsers AND standalone VR browsers (Wolvic / SteamOS browser), **caveat:** WebXR browser sandboxing limits direct OS `steam://` launching and native PipeWire/SteamVR overlay hooks unless paired with a tiny local companion daemon on localhost.
   - **Path 2 — Native OpenXR + Web Browser Interop over Standard WebRTC:** Build the native Steam Frame client in **Rust** (`str0m` or `matchbox_socket`) or **Godot 4** (built-in OpenXR + `WebRTCPeerConnection` via `webrtc-native` / `libdatachannel`) or **C++/C#** (`libdatachannel`), speaking standard WebRTC DataChannels + Opus + H.264/VP8 media tracks so a lightweight web client joins the exact same room seamlessly.
   - *Bonus:* Because **VDO.Ninja** is pure open-source WebRTC, you can even prototype co-watching screen-sharing immediately using VDO.Ninja streams mapped onto 3D planes before writing custom capture code.

---

### E. Linux / SteamOS Spatial Windowing (Stardust XR, WayVR, SimulaVR)
Steam Frame runs **SteamOS 3 (Arch Linux aarch64 + KDE Plasma Wayland + PipeWire + SteamVR)** with **no root / no passwordless sudo** — making Linux XR spatial windowing prior art directly actionable:
1. **PipeWire + XDG Desktop Portal Screen Capture (Steal WayVR / `wayvr-org/wayvr`):**
   - Never rely on legacy X11 scraping on general Linux Wayland desktops. WayVR demonstrates clean, low-overhead capture of Wayland monitors/windows via **XDG Desktop Portal (`org.freedesktop.portal.ScreenCast`) → PipeWire DMA-BUF streams**, working entirely in userspace (no root needed).
   - *(Note on Steam Frame Game Mode: per [05-steam-frame-window-share-and-codecs.md](05-steam-frame-window-share-and-codecs.md), gamescope has **no** XDG portal backend — portal only exists inside `steamos-nested-desktop` KDE Plasma; in Game Mode, `IVROverlayView` probe or XWayland `:0`/`:1` capture is required.)*
2. **Stardust XR's Flatscreen Dev Mode (`telescope -f`) & Modular Scene Graph:**
   - Developing VR UI solely inside a headset is slow. Stardust XR's `telescope -f` lets you run and inspect the exact same spatial window shell on a flat desktop monitor (e.g., your dev laptop) before deploying to the headset. Make **flatscreen 3D desktop mode a first-class dev & friend-join mode** from commit 1.
3. **Wayland Window Compositing (`StardustXR/flatland` & `SimulaVR`):**
   - If you ever want *real local Linux apps* (e.g., a native Steam window or browser) embedded inside a custom OpenXR lobby on SteamOS without video-encoding overhead, Stardust XR's `flatland` shows how to act as a nested Wayland compositor surfacing client buffers directly as 3D textures. (For v1, PipeWire capture or synchronized web/API panels is far simpler; nested Wayland is a great v2 power feature.)

---

## 3. Anti-Patterns & Common Failures to Avoid in v1

1. **Double-Sampled Blurry 2D Text:** Rendering Steam library lists onto a regular 3D quad inside the eye buffer at ~20 PPD makes text exhausting to read. Use OpenXR Quad/Cylinder composition layers (native) or WebXR `XRProjectionLayer` / `XRQuadLayer` (web), or render crisp large-type native UI instead of streaming a tiny 1080p desktop scaled down.
2. **Heavy 3D "Living Room" Bloat:** Spending weeks modeling a photorealistic cabin/theater (the SteamVR Home trap) burns mobile Snapdragon GPU budget, slows startup, and distracts from friends & screens. Start with a serene skybox/minimalist void + crisp lighting.
3. **Forced Seat Snapping That Breaks Eye-Line:** Snapping users rigidly to virtual chair heights (Bigscreen pitfall) causes instant physical/virtual posture mismatch. Always preserve each user's real head height/offset around their seat anchor and allow micro-recentering.
4. **Head-Locked Windows:** Pinning panels rigidly to head rotation causes motion sickness and prevents natural glancing at friends. Always world-anchor (or gently lazy-follow only during explicit recenter).
5. **Laser-Pointer Virtual Keyboard Typing:** Asking users to hunt-and-peck game names with a 6DoF laser ray kills the hangout vibe. Use browseable visual grids ("Games We Both Own"), voice search, or companion-phone/desktop input instead of virtual keyboards.
6. **Audio Echo Loops & Browser WebAudio Gotchas:**
   - Open-ear VR headset speakers (like Valve's audio straps/speakers) leak movie/friend audio right back into the mic → enforce **WebRTC AEC + noise suppression + smart voice activity gate / quick mute gesture** by default. *(On Steam Frame, verify SteamOS's built-in PipeWire AEC first so you don't double-AEC!)*
   - On Chromium/WebXR: `AudioContext` starts suspended until a user click/gesture; `HRTF` `PannerNode` for many peers spikes mobile ARM CPU (fall back to `equalpower` if needed); always explicitly `.stop()` tracks and `.close()` `RTCPeerConnection`s to avoid zombie audio pipelines.
7. **Building Uncanny Full-Body Avatars Early:** Glitchy IK elbows and dead eyes ruin social presence faster than simple charming geometric/voxel heads+hands ever will.
8. **Assuming `XR_EXTX_overlay` Exists on SteamVR:** Don't architect v1 around running an OpenXR app as a persistent overlay over SteamVR games—SteamVR doesn't ship third-party `XR_EXTX_overlay`. Plan for **clean suspend/handoff + decoupled background voice** (or legacy OpenVR `IVROverlay` only if a persistent in-game HUD is truly required).
9. **Accidental Privacy Leaks on Screen Share:** Never auto-share a user's desktop on room join. Separate private local panels from explicitly cast shared screens with unmistakable visual framing.
10. **Uncapped Multi-Stream P2P Mesh / Missing TURN:** Letting 5 people share 60 fps screens simultaneously melts home uploads, and skipping a TURN fallback guarantees ~15% of friends behind strict NAT can't connect at all.

---

## 4. Taste & Design Questions This Raises for the User

Before locking in architecture or v1 scope, these high-leverage product forks are worth clarifying with the user:

1. **Native SteamOS/OpenXR App vs. WebXR-First (or Hybrid)?**
   - *WebXR-first* gives instant URL-join for friends on Mac/PC/Quest/Frame browsers and trivial P2P WebRTC (`Trystero`), plus a tiny optional local companion bridge on Steam Frame for `steam://` launching.
   - *Native OpenXR (e.g., Godot 4 or Rust/StereoKit)* unlocks **OpenXR Quad/Cylinder composition layers** (dramatically crisper text on Steam Frame's 20 PPD screen), direct **eye-tracking** (`XR_EXT_eye_gaze_interaction`), native **PipeWire** screen capture, and direct `steam://` process invocation—at the cost of shipping binaries (or adding a separate browser joiner over WebRTC). Which side of that trade-off matters more for v1?
2. **How should "Picking a Steam Game Together" actually work?**
   - **Option A (Structured Shared Library):** Query Steam Web API (or local Steam library files) to render a crisp, native shared **"Games We Both Own"** + wishlist/store-trailer grid where everyone can hover/vote/click Launch.
   - **Option B (Screen-Share First):** One person shares their Steam/desktop screen onto the big floating curved panel and everyone kibitzes with laser pointers before launching manually.
   - **Option C (Both):** Structured game picker for crisp reading + ad-hoc WebRTC screen/video share for trailers, YouTube, or showing off desktop windows.
3. **Target Group Size & Hosting Philosophy:**
   - Is this strictly a **2–5 close-friends lobby** (where pure P2P mesh + a tiny signaling/TURN relay on a small always-on host or free relay is perfect), or do we anticipate **6–15+ people** (which warrants a lightweight SFU like LiveKit/mediasoup from the start)?
4. **Voice Continuity During Gameplay:**
   - When the lobby launches a VR game (e.g., *Dungeons of Eternity*, *Big Walk*, *Walkabout*), should our app **own persistent background voice** (running a lightweight PipeWire-mixed audio daemon on SteamOS/PC while the 3D lobby sleeps), OR defer in-game voice to Steam Voice / Discord / the game itself and focus purely on the pre-game/post-game lobby?
5. **Avatar & Environment Aesthetic for v1:**
   - **Environment:** Pure Valve Aurora-style serene skybox/void (zero clutter, floating glass windows), or a subtle architectural stage (minimalist platform/horizon with ambient lighting)?
   - **v1 Floating Bust Avatar:** VisionOS-style translucent glass portal frame containing a minimal **stylized/voxel bust + tracked hands + eye-gaze**, or live webcam/portrait card for flatscreen users + geometric bust for VR users?
6. **Input Feel on Steam Frame:**
   - Prioritize **controller laser-raycast + thumbstick scroll** (great for pointing collaboratively at shared screens), **visionOS-style eye-gaze + pinch/trigger** (zero arm fatigue), or both together?

---

## 5. Cited References & Repositories

- **Valve Steam Frame & SteamVR:**
  - Steam Frame specs & SteamOS overview: https://vrdb.app/ / https://vr.org/
  - Steamworks Rich Presence & `steam://joinlobby` / `steam://rungameid` docs: https://partner.steamgames.com/
  - OpenXR Composition Layers (`XR_KHR_composition_layer_quad` / `cylinder`): https://registry.khronos.org/OpenXR/ / Godot OpenXR composition layers: https://docs.godotengine.org/
- **Apple visionOS (SharePlay, Spatial Personas, HIG):**
  - visionOS Spatial Layout, Windows, `SpatialTemplate` & Spatial Personas HIG: https://developer.apple.com/design/human-interface-guidelines/
- **Meta Horizon OS & Social VR:**
  - Meta Horizon OS Spatial Design Guidelines (distances, 58°×54° safe area, dp/angular sizing, curvature) & Group Presence / Travel Together: https://developers.meta.com/horizon/
  - Bigscreen VR: https://www.bigscreenvr.com/
  - Immersed: https://immersed.com/
  - Resonite (Userspace/Worldspace & community repos): https://resonite.com/ / https://github.com/Resonite-Community-Projects / https://github.com/Yellow-Dog-Man/Resonite-Issues
  - FrameVR: https://framevr.io/
- **Linux / SteamOS Spatial Windowing & Overlays:**
  - Stardust XR: https://stardustxr.org/ / https://github.com/StardustXR (`server`, `core`, `flatland`, `protostar`, `gravity`, `telescope`)
  - WayVR (formerly WlxOverlay-S): https://github.com/wayvr-org/wayvr (predecessors: https://github.com/galister/WlxOverlay, https://github.com/galister/wlx-overlay-x)
  - SimulaVR: https://simulavr.com/ / https://github.com/SimulaVR/Simula
  - Desktop+: https://github.com/elvissteinjr/DesktopPlus
- **Open-Source Social VR, WebXR & Native OpenXR Engines:**
  - Hubs Foundation (Hubs CE & `dialog` mediasoup SFU): https://hubsfoundation.org/ / https://github.com/Hubs-Foundation/hubs / https://github.com/Hubs-Foundation/dialog
  - Belivvr / XRCloud (Hubs fork): https://github.com/luke-n-alpha/xrcloud / https://github.com/belivvr/xrcloud-avatar-editor
  - Overte: https://overte.org/ / https://github.com/overte-org/overte
  - Vircadia: https://github.com/vircadia / https://github.com/vircadia/vircadia-world
  - Hyperfy: https://github.com/hyperfy-xyz/hyperfy
  - Banter / SideQuest Creator SDK: https://github.com/SideQuestVR/CreatorSDK
  - Wolvic XR Browser: https://wolvic.com/ / https://github.com/Igalia/wolvic
  - Networked-Aframe: https://github.com/networked-aframe/networked-aframe / A-Frame: https://github.com/aframevr/aframe
  - Needle Engine: https://needle.tools/ / https://github.com/needle-engine/needle-engine-samples
  - Wonderland Engine: https://github.com/WonderlandEngine / https://github.com/WonderlandEngine/wonderland-cloud-examples
  - React Three Fiber WebXR (`@react-three/xr`): https://github.com/pmndrs/xr
  - Godot XR Multiplayer & Templates: https://github.com/Darkrock-Studios/godot-vr-multiplayer-template / https://github.com/goatchurchprime/Godot_XR_networking / https://github.com/GodotVR/godot-xr-template
  - StereoKit: https://stereokit.net/ / https://github.com/StereoKit/StereoKit
- **Serverless / P2P & Cross-Platform WebRTC Building Blocks:**
  - Trystero: https://trystero.dev/ / https://github.com/dmotz/trystero
  - VDO.Ninja: https://vdo.ninja/ / https://github.com/steveseguin/vdo.ninja
  - Yjs WebRTC provider: https://github.com/Yjs/y-webrtc
  - Matchbox (Rust WebRTC native + WASM): https://github.com/jhelsing/matchbox
  - str0m (pure-Rust WebRTC): https://github.com/algesten/str0m
  - libdatachannel (C/C++ WebRTC): https://github.com/paullouisageneau/libdatachannel
  - mediasoup SFU: https://mediasoup.org/
