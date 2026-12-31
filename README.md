---
status: active
remote: none
started: 2026-12-26
next: "re-verify the stabilized web client on Windows and headset"
---

# vr-lobby

A VR room for two friends to hang out in before a game: spatial voice chat, avatars with tracked hands, shared screens, a shelf of games to start together, and AI agents that build things in the room. It runs in a browser from a static page, and the two players connect directly to each other, with no server of ours in between.

| Part | What it is |
|---|---|
| [`web/`](web/) | The lobby itself: a static TypeScript + Three.js + WebXR page, published to GitHub Pages. Works in VR (SteamVR in Chrome on Windows, the Steam Frame's browser) and on a flat screen. |
| [`minimal-bridge/`](minimal-bridge/README.md) | An optional program on the player's PC that forwards to the page what a browser cannot do: running agents, speech servers, the computer's screens and their sound. All product logic stays in the page. |
| [`communicator/`](communicator/README.md) | Frame Communicator: a native voice client and panel for the Steam Frame, for talking to the lobby from inside a game. |
| [`tools/desktop-agent/`](tools/desktop-agent/README.md) | An optional Windows helper for controlling a shared screen from VR and for the game shelf. |

The players find each other through Tailscale `tailcat` signaling and then talk over direct WebRTC ([protocol/README.md](protocol/README.md)).

## Status

Active. The focus is stabilizing the web client; the next step is checking it again on Windows with a headset. On 2026-12-30 the earlier bridges and the native Steam Frame VR client (`frame/`) were removed: the only bridge is the Minimal Bridge, and the Steam Frame keeps the Frame Communicator. What is being worked on, and the rules for working on it, are in [AGENTS.md](AGENTS.md); dated history is in [NOTES.md](NOTES.md).

## Quickstart

```bash
# 1. Build the tailcat-rs WASM bundle into web/public/tailcat/ (gitignored)
./scripts/build-tailcat-wasm.sh

# 2. Install dependencies, test, typecheck and build
cd web
pnpm install
pnpm test
pnpm typecheck && pnpm build

# 3. Preview locally (?transport=local&room=<id> connects two tabs without Tailscale)
# For VR on another PC, forward port 5173 to that PC's localhost:5173.
pnpm preview
```

Checks to run before pushing each part are listed in [AGENTS.md](AGENTS.md#setup-fresh-clone-worktree-or-cloud-environment). The bridge and the communicator have their own build steps in their READMEs.

## In the lobby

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
  - **Bridge** — the programs on your PC. **Update helper** checks the helper and, if this page comes with a newer one, updates it on the spot (helpers installed before this button existed download the setup instead, which you run once). With your [lobby bridge](minimal-bridge/README.md) paired, **Status** shows what it offers (programs, endpoints, screens, its MCP address) and **Configure** chooses your agent, your forwarded screens’ quality and [sound](docs/SCREEN-AUDIO-ARCHITECTURE.md), speech to text and the agents’ voice, lends your agents to your friend’s [personas](docs/PERSONAS.md), and switches auto-approve.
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

## Deploy (GitHub Pages)

[`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) publishes `web/dist/` to GitHub Pages on every push to `main` (or manually via **Actions → Deploy static site to GitHub Pages → Run workflow**). It restores the gitignored, pinned `tailcat-rs` WASM bundle (`web/public/tailcat/{tailcat.js,main.wasm,main.wasm.gz}`) from the Actions cache, rebuilding it only when `scripts/build-tailcat-wasm.sh` changes or the cache has expired, then runs the Vite build and uploads the static site. It runs no checks on the page: [`check-web.yml`](.github/workflows/check-web.yml) runs tests, typecheck, lint, module boundaries, the bundle check and the rule sandbox check in parallel, and a failure there does not stop the publish.

One-time repository setup: **Settings → Pages → Build and deployment → Source: GitHub Actions**. The published site is `https://<owner>.github.io/vr-lobby/`; `base: './'` in `web/vite.config.ts` keeps assets working under that subpath.

The [Minimal Bridge](.github/workflows/release-minimal-bridge.yml) and the [Frame Communicator](.github/workflows/release-communicator.yml) are published as GitHub Releases from `main` in the same way. Nothing has a stable channel, so every protocol keeps working with the version before it ([AGENTS.md](AGENTS.md#guardrail-versioned-protocols-one-version-back)).

## Layout

| Path | What |
|---|---|
| [AGENTS.md](AGENTS.md) | Current focus, guardrails and the checks to run; the entry point for coding agents |
| [REQUIREMENTS.md](REQUIREMENTS.md) | What to build and the guardrails |
| [NOTES.md](NOTES.md) | Rationale, platform traps and dated history |
| [`agents/memory/`](agents/memory/README.md) | Shared notes for coding agents |
| `web/` | The lobby page (TypeScript, Vite, Three.js, Vitest). Product logic for the bridge is in `web/src/minimalBridge/` |
| [`minimal-bridge/`](minimal-bridge/README.md), `minimal-bridge-tray/` | `vr-lobby-minimal-bridge` (loopback only, paired by token and origin) and its tray icon, which restarts and updates it |
| [`sidecars/moonlight/`](sidecars/moonlight/README.md) | `vr-lobby-moonlight` (GPL-3.0-or-later): receives a computer's screen and sound from Sunshine or Apollo for the bridge |
| [`communicator/`](communicator/README.md) | Frame Communicator |
| `crates/` | Rust crates shared by the communicator, the bridge and its tray: `proto` (peer wire protocol, Moonlight sidecar IPC), `net` (signaling, STUN, TURN), `voice` (PipeWire, Opus, HRTF), `updater` (signed self-update) |
| [`tools/desktop-agent/`](tools/desktop-agent/README.md) | Windows helper: mouse and keyboard on a shared screen, the game shelf, games with their own voice chat |
| [`tools/voice-tts/`](tools/voice-tts/README.md) | A local text-to-speech server for agents' voices on Apple Silicon |
| `protocol/` | Wire contracts: between the two players ([README.md](protocol/README.md), `schema.json`, `test-vectors.json`), the agent world ([world.md](protocol/world.md)), page and bridge ([minimal-bridge-v1.md](protocol/minimal-bridge-v1.md)), an agent's panel ([agent-ui.md](protocol/agent-ui.md)) |
| `scripts/` | The pinned `tailcat-rs` WASM build, repository checks and Git hooks |

## Documentation

| Document | About |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Design and milestones |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Headset baseline, how to debug with SteamVR, and symptoms with their causes and fixes |
| [docs/UI-COMPONENTS.md](docs/UI-COMPONENTS.md) | The reusable components of the room, windows and objects |
| [docs/AGENT-WORLD-GUIDE.md](docs/AGENT-WORLD-GUIDE.md) | Bringing an agent into the lobby, talking to it and building with it; worked examples |
| [docs/AGENT-WORLD.md](docs/AGENT-WORLD.md), [docs/WORLD-PHYSICS.md](docs/WORLD-PHYSICS.md) | Design of the agent world; its physics engines |
| [docs/EMBODIED-AGENTS.md](docs/EMBODIED-AGENTS.md), [docs/AGENT-LAYERS.md](docs/AGENT-LAYERS.md) | Puppets and agents with a body; how agents, personas and puppets are layered |
| [docs/PERSONAS.md](docs/PERSONAS.md), [docs/TUTORIAL-PERSONAS.md](docs/TUTORIAL-PERSONAS.md) | Personas: design, and a short tutorial |
| [docs/ACP-AGENT-UI.md](docs/ACP-AGENT-UI.md) | The hosted agent and the panel it writes |
| [docs/MINIMAL-BRIDGE-PLAN.md](docs/MINIMAL-BRIDGE-PLAN.md) | Why the bridge only forwards, and what it may never grow |
| [docs/SCREEN-AUDIO-ARCHITECTURE.md](docs/SCREEN-AUDIO-ARCHITECTURE.md) | How a shared screen's sound is captured, sent and heard |
| [docs/STORAGE.md](docs/STORAGE.md) | What the lobby keeps, and what it shares |
| [docs/IDEAS.md](docs/IDEAS.md) | Backlog of ideas |
| [docs/probes/](docs/probes/), [docs/research/README.md](docs/research/README.md) | Dated hardware probes and the research behind the first design; some of it is about the removed native client |

## Related

- Framecorder (upstream MIT reference for Qualcomm `iris` V4L2 capture and encode): <https://github.com/coah80/framecorder>
