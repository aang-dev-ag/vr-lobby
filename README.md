---
status: active
remote: none
started: 2026-12-26
next: "begin Milestone 2 (native Steam Frame core: vr-lobby-daemon + vr-lobby-xr), and fix M0.5 f0/f1 cache coherency in M3"
---

# vr-lobby

Multiplayer VR pre-game hangout and lobby inspired by Valve Steam Frame's default VR environment. Connects friends across a **native Linux ARM64 OpenXR + Vulkan app on Valve Steam Frame** and a **static GitHub Pages WebGL2 + WebXR browser client on Windows (Valve Index)** with serverless P2P networking (Tailscale `tailcat` signaling + direct WebRTC), high-quality spatial voice chat, floating Vision-Pro-inspired 3D window avatars with speech-driven facial animation, and desktop/floating-window screen sharing for choosing a game together.

**Status:** active (M0.5 complete; M1 stabilized — `80/80` tests passing, real headset re-verification pending for post-`8e27342` web changes) · **Started:** 2026-12-26 · **Last touched:** 2026-12-27

## Current Phase

**Milestones M0.5 and M1 are complete (stabilized; post-`8e27342` web changes await real headset re-verification):**
- **M0.5** ([docs/probes/2026-12-26-m05-steam-ui-capture.md](docs/probes/2026-12-26-m05-steam-ui-capture.md)): `frame/crates/capture` (`steam_ui_smoke`) proved zero-copy **`XComposite` + `DRI3 v1.2` UBWC DMA-BUF → Turnip Vulkan NV12 → direct `iris` `/dev/video-enc0` H.264** on the live awake Steam Frame (`60/60` @ `30.51 fps`, `0.296 ms` p95 GPU).
- **M1:** All 4 pre-code choices confirmed (`vr-lobby-daemon` split, mirror Steam UI as-is, pure-Rust `tailcat-rs` + OrbStack `ubuntu:24.04`, M0.5 done). v1 contract in `protocol/` (including `rtc_signal`, `has_hands`, Game Shelf, `room_tool`, and `backdrop_change`), reproducible pure-Rust `tailcat-rs` WASM builder in `scripts/build-tailcat-wasm.sh` (`245 KB` `.wasm.gz`), and static TypeScript + Vite + Three.js + WebXR client in `web/` (`80/80` Vitest tests).
- **Live headset baseline (pre-expansion M1 `8e27342`, Windows PC Chrome `159.0.8154.113` + SteamVR `2.19.7` + Steam Link / Steam Frame):** Confirmed in-headset seat anchoring (`Co-Watch` & `Conversational`), `XRWebGLLayer` (`6072×3036` @ ~`80 Hz`, `glError: 0`), `tailcat-rs` signaling + direct WebRTC (`4,189 / 4,190` bidirectional `audio/opus` packets, `0–1 ms` RTT), audible voice (`crbug/933677` muted `<audio>` sink fix), and STUN `srflx` gathering. Subsequent web changes (unified rig, locomotion, hands, permanent lobby link, opt-in live updates, stabilization pass) need a real-headset re-check before starting M2. See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

Next: re-verify stabilized `web/` on Windows + headset, then begin **Milestone 2** — native Steam Frame core at full web parity (`vr-lobby-daemon` + `vr-lobby-xr`).

## Quickstart (`web/` Client & `tailcat-rs` WASM)

```bash
# 1. Build tailcat-rs WASM bundle into web/public/tailcat/ (gitignored)
./scripts/build-tailcat-wasm.sh

# 2. Install deps, run unit tests, typecheck, and build static dist/
cd web
pnpm install
pnpm test
pnpm typecheck && pnpm build

# 3. Preview locally (supports ?transport=local&room=<id> for 2-tab tests)
# For Windows VR testing over LAN, forward port 5173 to the Windows PC's localhost:5173
# (e.g. over SSH or your remote-forwarding tool of choice).
pnpm preview
```

## Controls, Desktop Control & Live Updates (`web/`)

- **One permanent lobby link:** whoever presses **Create Lobby** first gets a lobby address that never changes — its key is saved in that browser, and the link (`…/#invite=tc…`) appears in the address bar. Both players bookmark that same link. Opening it joins automatically when you click the scene (never HUD controls/inputs), press a non-modifier key outside the HUD, or press **Join Lobby**: the browser holding the key opens the lobby, the other one dials it with exponential backoff, in either order. If someone reloads or drops, both sides reconnect on their own. **Reset Link** forgets the saved key so you can rotate the link; private browsing warns that the link resets on reload.
- **Screens:** share as many windows as you like (up to 16). They start in front of their owner — the host's on the left, the guest's on the right — and you move each one by the handle above it, tilt it from that handle’s menu, and resize it from its corner; your friend sees it in the same place. Every screen is shared, and says so above it, unless you switch it to Private in that menu. A strip under a shared screen says whether your clicks reach your desktop (green), what is missing (amber), or that a friend's screen is view-only.
- **Nickname:** the name you type is remembered in this browser, prefilled next time, and synced live if edited in-session.
- **Seat & height:** you always start on your own seat, wherever you physically stand. **Recalibrate Height / Seat** (button, `R` key, or **holding a thumbstick ~0.5 s** in VR) makes your current head height and position the seat again — use it after putting the headset on or sitting down.
- **VR:** left stick walks (`±8 m` arena), right stick snap-turns (both can be changed under **Settings ▸ Moving** on the wrist menu). Tracked hands (or controllers) are visible to you and your friend.
- **Moving things, and their menus:** point at anything you can move — a screen, a window, your agent’s panel, a board, the game table, an agent’s scenery — and a handle (a knob in a ring) appears above it. Point at the handle and it says what you can do. Hold **grip** (or pinch and drag, or drag with the mouse) to move the thing; twist your wrist like a steering wheel to turn it, and push the stick forward or back to bring it nearer or take it further (left and right still turn you). Pull the trigger on the handle (with bare hands a short pinch, with a mouse a click) for the thing’s menu: who sees it first, then what else it offers, such as tilting or closing. Things you play with have no handle; you pick them up.
- **Wrist menu:** in VR, turn the back of your **left** hand towards your face, like checking a watch, and a menu opens above it. It stays open wherever you look, until you turn the hand away. A hand held flat, palm down, does not open it. Point at it with your **other** hand and pull the trigger (or pinch). Only you see your menu, unless you pull it off your wrist: take **⠿ Pull off** at its top (the whole menu) or the **⠿** title of the page you are on (just that page), and carry it into the room. For your agent’s panel, pick **Keep it in the room** in its handle’s menu. What you pulled off stays there, also after a reload, is moved, resized and closed like a shared screen, and your friend sees it once you switch it to **Shared** in its menu. Your friend can press what is on your agent’s panel; the pages of the wrist menu hold your own settings, so those only you can press.
- **Quick keys:** turn the back of your **right** hand towards your face for the keys that are hard to say: Backspace, Delete, delete a word, the last sentence or the line, select all, undo, redo, copy, cut, paste, Enter, Esc, Tab, Home, End and the arrows. Its top names where they go: the text field or shared screen you used last. Press them with your left hand; Backspace, Delete and the arrows go on while held. On a shared screen, "Delete sentence" takes back only what you dictated there since your last click. Some keys need the current PC helper or bridge.

  The menu is six tabs, and opens on the one you used last. The line at the top says whether your friend is here and whether anything needs looking at. At the bottom of every page are your **mic** (mute and unmute) and **Talk to agent** (press, speak, press again; with **Undo** and **Clear** after you have dictated).
  - **Play** — **Game table** shows or hides the table **for both of you**; switching it off puts any cartridge in the console back and cancels a countdown, so nothing launches, and your game lists are not affected. **Load my games** reads your installed VR games and puts them on the table (switching it on if it was off); press it again after installing something. The rules of the game shelf below still apply: new games wait for your tick on the page. Below those are the **games your AI agent saved for you**, to start and stop,.
  - **Screens** — the screens of the computer your lobby bridge runs on, to show and hide, and **Mouse control** for them. Windows of the PC you play on are shared with **Share Steam Window** on the page.
  - **Room** — where you sit (**Side by side** or **Face to face**), the **background**, which either player can change and which changes for both (Night Void, Painted Night, Synthwave Sunset, Nebula, Ink Mountains, Stained Glass, Northern Lights, Liquid Marble; if you each had a different one, the host's wins when you meet; to add one, add an entry to `web/src/scene/backdrops.ts`), your **friend's voice volume** and **Recentre me**.
  - **Agent** — your AI agent on or off, its **conversation** and **panel**, **Show agent** (your next words go with a picture of what you see), whom you **talk to**, whether agents' **voices** are played, and which provider, model and effort it runs on.
  - **Bridge** — the programs on your PC. **Update helper** checks the helper and, if this page comes with a newer one, updates it on the spot (helpers installed before this button existed download the setup instead, which you run once). With your agent on, **Status** shows what your [lobby bridge](bridge/README.md#settings-from-the-lobby) runs with and **Configure** lends your agents and voice to [personas](docs/PERSONAS.md) and changes its usual voice, the language you speak, your forwarded screens’ resolution, frame rate and quality, and its update check.
  - **Settings** — only for you, remembered in this browser. **Moving:** snap turning (15, 30, 45 or 90°), smooth turning (three speeds) or none; walking smoothly, by teleport (push the walking stick forward to aim, let go to jump) or not at all; walking speed; whether forward is where you look or where your hand points; which stick walks; wrist rotation direction (normal or reversed) when turning held objects. **Comfort:** a vignette while moving, a blink on snap turns and teleports, your height in 5 cm steps, personal space (your friend is not drawn closer than 0.6 m) and **Reset all settings**. **Sound:** whether updates are announced, and how loudly. A new player gets 30° snap turns, smooth walking and no extras.
  - **Connection & performance** (press the top line) — **Overview** (graphs of frame rate, round trip, upload and download over the last minute, frame times, memory), **Network** (route, traffic by kind, loss, shared screen), **Voice** (estimated delay from your friend's mouth to your ear and its parts, jitter, gaps, speech-to-text time), **History** (when your friend joined and left) and **Fix** (what looks wrong and what to do, plus **Restart sound**, **Copy report** and **Reset graphs**). Everything is measured on your machine; nothing extra is sent. The report holds no names, addresses or links.
- **Windows:** the ones that games and agents put in the room, web pages opened from them, and your agent’s panel are for both of you: your friend sees them where they stand and presses, scrolls and types in them as you do. Conversations with agents they see and scroll. A window that is seen by both says **Shared** in its title bar; switch it to **Private** in its handle’s menu (below). Windows you open yourself, such as Personas and Ideas, those with your computer’s screen or a file of yours in them, and pages pulled off the wrist menu start private, and you share them there. What works on your computer stays yours to press: permission questions, auto-approve, and opening a page in your browser. An agent knows who it belongs to and, by the names you set, which of you spoke to it or pressed its button; how it treats your friend is its own call, and it runs nothing unasked for them unless you allowed that.
- **What’s new:** a board standing in the room, left of the desk, that both players can walk up to. It lists the latest changes to the lobby: what, what to try, who and when, with the ones you have not marked as read picked out. A live update that brings changes is also announced by a chime, a loudspeaker voice and a caption. **Settings ▸ Sound** on the wrist menu switches that off or on and sets how loud it is.
- **Shared screen quality:** the viewer's device decides how much video it gets: 1080p at 30 fps at most, 720p on a Steam Frame running the lobby itself, and less if its frame rate drops while you share. The `Video:` line on the viewer's page shows the size received.
- **Graphics on Steam Frame:** when the headset's own browser draws the lobby (not streamed from a PC), it asks for sharper 1728 px eyes and shows the detailed backgrounds as still pictures to save GPU time. Add `?gfx=full` or `?gfx=frame` to the address to force either mode. Not yet checked on a real headset.
- **Flatscreen:** drag to look, WASD / arrows to move, Q/E for height.
- **Desktop control (experimental, Windows-only):** opt-in one-time setup on the PC whose screen is shared — **Desktop Control → Download helper**, run the file once ([details](tools/desktop-agent/README.md)). Users who never opt in get zero localhost probes, LNA prompts, or `vrlobby-helper://` prompts. Once opted in, **Share Steam Window** opens the screen picker immediately with no competing dialog, probes in parallel, launches the helper on demand after capture starts (never if cancelled; click **Start helper** if Chrome blocks launch after a long picker pause), and stops it when you click **Stop Sharing** (unless the game shelf is open). Aim at the shared screen in VR (trigger/pinch clicks, grip right-clicks, right stick scrolls) or click/drag/scroll in flatscreen (hovering in flatscreen never warps your OS mouse). Each player controls only their own shared screen; a friend's screen is view-only.
- **Game shelf (experimental, Windows helper):** press **Game Shelf** on the page, or **Load my games** on your wrist menu, and **all of your installed VR games** appear as cartridges on your rack on the desk between the seats, with cover art; your friend's appear on theirs. Games you both have come first and are marked green. A rack shows 36 at a time; the arrows in front of it turn the page.
  - **What your friend sees:** the first time (and whenever a new VR game is installed) the page shows a tick list — **nothing is shown to your friend until you press Use these games**, and then they see every game you left ticked; **Choose Games** reopens it. **Games hidden in your Steam library are never included**; if the helper cannot check Steam's hidden list, no Steam games are shown.
  - **Other programs:** **Choose Games → Add a program…** opens a file window on your PC; pick any program or shortcut and it becomes a cartridge too. Your friend sees its name, never where it is. A program counts as one you both have when it has the same name on both PCs.
  - **Playing:** point at a cartridge and hold trigger, pinch or grip to pick it up (or just reach for it), then let go over the console: the TV counts down 3 seconds. **A game you both have starts on both PCs.** One that only one of you has starts on that player's PC, and only if they put it in themselves. Pull the cartridge out during the countdown to cancel. With a mouse, click a cartridge to put it in the console and click it again to take it out.
  - Needs the helper on each PC (same one-time setup as desktop control; if yours is too old, press **Update helper** under **Bridge** on the wrist menu). The page remembers that the shelf is on, and your ticks, and brings them back next time you join.
- **Games with their own voice chat (experimental, Windows helper version 6):** when a game on your PC opens the microphone, the lobby's voice chat pauses by itself — your friend stops hearing you through the lobby and you stop hearing them — and comes back when you close that game. It stays paused while the game runs, even between matches or with push-to-talk. A mic you had muted yourself stays muted afterwards. **Resume Voice** (where **Mute Mic** normally is) brings it back early, for that run of the game. Your friend sees that you are paused, and the game's name only if you approved it for the shelf. It works for Steam games and programs you added to the shelf, however they were started, while the page is connected to the helper (game shelf on, or a screen shared). [How it decides](tools/desktop-agent/README.md#games-with-their-own-voice-chat).
- **Live updates:** every build publishes `version.json`. Open pages poll it every 30 s and swap a newer build in by themselves, keeping the WebRTC connection and VR session. The new code loads in the background (Three.js is a separate file, reused if unchanged) and goes in once the player has been idle for a moment: never while a button, key or cartridge is held, during typing, a launch countdown, or while connecting. `?autoupdate=0` pins the page to the build it opened with.

## Updating the Steam Frame client

The native Frame install includes `~/Applications/vr-lobby/bin/vr-lobby-update`, built with [`self_update`](https://github.com/jaemk/self_update). Every push to `main` that changes the client publishes a new release, and there is no stable channel. The updater checks GitHub Releases tagged `frame-v0.2.<n>` for assets `vr-lobby-frame-aarch64-unknown-linux-gnu.tar.gz` and `SHA256SUMS`:

```sh
~/Applications/vr-lobby/bin/vr-lobby-update check     # show latest available release
~/Applications/vr-lobby/bin/vr-lobby-update install   # verify, install all files atomically, restart daemon
```

`install` enforces `https://` and a GitHub host allowlist (`http://` is allowed only on loopback for `--api-base-url` tests), selects only the exact archive asset name, rejects symlinks and special files in the extracted archive (without following symlinks when checking or running `chmod +x`), and requires a release digest or `SHA256SUMS` entry. When compiled with `VR_LOBBY_RELEASE_PUBKEY` (or passed `--public-key`), it fails closed unless `SHA256SUMS.sig` passes strict Ed25519 verification before trusting `SHA256SUMS`; unsigned releases never execute the staged `vr-lobby-update --version` binary unless `--allow-unsigned-exec` is passed. It then swaps `bin/{vr-lobby-update,vr-lobby-daemon,vr-lobby-xr,vr-lobby-moonlight}` and the launcher scripts in one `MoveAll` transaction (rollback on failure). It restarts an active `vr-lobby-daemon.service`; `vr-lobby-xr` picks up the new build on its next launch. Release builds get their version from the workflow; local builds report `0.1.0`, so any release replaces them.

No Frame release is built at present: the GitHub Actions workflow for it was removed on 2026-12-28, until the client is worked on again. `scripts/build-frame.sh` and `scripts/deploy-frame.sh` build and copy the client and `vr-lobby-update`.

## Deploy (GitHub Pages)

[`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) publishes `web/dist/` to GitHub Pages on every push to `main` (or manually via **Actions → Deploy static site to GitHub Pages → Run workflow**). It restores the gitignored, pinned `tailcat-rs` WASM bundle (`web/public/tailcat/{tailcat.js,main.wasm,main.wasm.gz}`) from the Actions cache, rebuilding it only when `scripts/build-tailcat-wasm.sh` changes or the cache has expired, then runs the Vite build and uploads the static site. Beside the page it publishes the bridge's [shared pack](docs/BRIDGE-EXTENSIONS.md#the-shared-pack) (`pack/`), signed in a job of its own, under `/bridge-pack/v1/`; a pack that fails its check does not hold the page back. It runs no checks on the page: [`check-web.yml`](.github/workflows/check-web.yml) runs tests, typecheck, lint, module boundaries, the bundle check and the rule sandbox check in parallel, and a failure there does not stop the publish.

One-time repository setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**. The published site is `https://<owner>.github.io/vr-lobby/`; `base: './'` in `web/vite.config.ts` keeps assets working under that subpath.

## Layout

| Path | What |
|---|---|
| [REQUIREMENTS.md](REQUIREMENTS.md) | Confirmed user requirements, guardrails, phased scope, and confirmed pre-code choices |
| [NOTES.md](NOTES.md) | Project rationale, cross-cutting hardware/platform traps, and dated status history |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | v1 architecture & implementation plan (2 thin clients, pluggable avatar subsystem, probe-grounded video/voice pipelines, milestones) |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Verified M1 headset baseline, CDP + SteamVR troubleshooting workflow, and symptom → root cause → fix reference |
| [`agents/memory/`](agents/memory/README.md) | Shared notes for coding agents (entry point: [AGENTS.md](AGENTS.md)) |
| `protocol/` | Frozen v1 wire contract (`README.md`, `schema.json`, deterministic `test-vectors.json`) shared by `web/` and `frame/crates/proto` |
| `scripts/build-tailcat-wasm.sh` | Pinned `spullara/tailcat-rs` WASM build script (`tailcat.js` + `main.wasm` + `main.wasm.gz` → `web/public/tailcat/`) |
| `web/` | Static TypeScript + Vite + Three.js + Vitest WebGL2/WebXR client (GitHub Pages compatible, `base: './'`) |
| [`tools/desktop-agent/`](tools/desktop-agent/README.md) | Experimental (Windows-only, outside core v1 milestones): PowerShell helper turning pointer events into mouse input and listing/starting installed Steam games for the game shelf (localhost-only, token/origin-paired) |
| [`bridge/`](bridge/README.md) | Experimental (outside core v1 milestones): `vr-lobby-bridge`, the local Rust program through which an AI agent acts in the lobby over MCP, what the player says is written down and a computer's screen is forwarded (loopback-only, token/origin-paired). Its protocol with the page: [protocol/bridge-v2.md](protocol/bridge-v2.md) |
| [docs/TUTORIAL-PERSONAS.md](docs/TUTORIAL-PERSONAS.md) | Personas and T3 Code threads in the room: brief setup, how to talk to them, what to expect |
| [docs/AGENT-WORLD.md](docs/AGENT-WORLD.md) | Agent world design: replicated entities, hot-swappable physics, assets, rule sets and their sandbox, speech, screenshots, the bridge, security, phases |
| [docs/AGENT-WORLD-GUIDE.md](docs/AGENT-WORLD-GUIDE.md) | How to bring an agent into the lobby, talk to it, and build things with it; the rule language and script API; worked examples |
| [docs/WORLD-PHYSICS.md](docs/WORLD-PHYSICS.md) | The physics engines, live engine swap, motion by a script, and how to add an engine |
| [protocol/world.md](protocol/world.md) | Wire spec of the `world`, `world-state` and `world-assets` data channels |
| `frame/` | Native Steam Frame Rust workspace (`Dockerfile.dev` `ubuntu:24.04` ARM64, `crates/capture` M0.5 smoke test) |
| `frame/crates/update/` | `vr-lobby-update` self-updater using `self_update` (GitHub `frame-v*` releases, `SHA256SUMS`, atomic multi-file install) |
| [docs/probes/2026-12-26-m05-steam-ui-capture.md](docs/probes/2026-12-26-m05-steam-ui-capture.md) | M0.5 live awake Steam UI capture & `iris` H.264 verification (`DRI3` UBWC winner vs. `AcquireOverlayView` err 23) |
| [docs/probes/2026-12-26-steam-frame-probes.md](docs/probes/2026-12-26-steam-frame-probes.md) | Live read-only Steam Frame hardware probes (`SteamOS 0.5.12`, `IVROverlayView`, `DRI3` UBWC, `iris` V4L2, PipeWire AEC, Vulkan/OpenXR) |
| [docs/research/README.md](docs/research/README.md) | Research index, cross-report reconciliations, and probe status summary |
| [docs/research/01-steam-frame-native-and-stack.md](docs/research/01-steam-frame-native-and-stack.md) | Steam Frame native Linux ARM64 OpenXR + Vulkan best practices & cross-platform engine matrix |
| [docs/research/02-prior-art-and-inspiration.md](docs/research/02-prior-art-and-inspiration.md) | Commercial & open-source VR lobby prior art, UX ergonomics, and Stardust XR/WayVR patterns |
| [docs/research/03-p2p-networking-tailscale-tailcat.md](docs/research/03-p2p-networking-tailscale-tailcat.md) | Tailscale `tailcat`/`tailcatchat`, Chrome 147 LNA, WebRTC transport, and zero-server signaling |
| [docs/research/04-windows-webxr-and-screen-share.md](docs/research/04-windows-webxr-and-screen-share.md) | Windows Chromium WebXR + Valve Index, WebXR Layers text crispness, and `getDisplayMedia()` UX |
| [docs/research/05-steam-frame-window-share-and-codecs.md](docs/research/05-steam-frame-window-share-and-codecs.md) | Steam Frame floating-window capture matrix (no root), Qualcomm `iris` V4L2 codecs, and Opus/PipeWire AEC |
| [docs/research/06-avatars-and-speech-facial-animation.md](docs/research/06-avatars-and-speech-facial-animation.md) | Vision-Pro-style floating 3D window avatars, pose sync, eye gaze, and v1→v2 speech-to-face animation |
| `docs/research/raw/` | 6 verbose raw research dossiers (`01-*-raw.md`–`06-*-raw.md`) saved verbatim from each subagent session |

## Notes

- Decisions, hardware traps, and status history live in [NOTES.md](NOTES.md).

## Related

- Framecorder (upstream MIT reference for Qualcomm `iris` V4L2 capture/encode): <https://github.com/coah80/framecorder>
