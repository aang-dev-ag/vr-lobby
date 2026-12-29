# Desktop input agent (Experimental)

> **Experimental (Windows-only, outside core v1 milestones):** This optional helper sits outside the core M1–M4 milestones.

A web page cannot move your mouse. To let you click and scroll the window or monitor you are
sharing from inside the lobby, a small helper runs on the **Windows PC whose desktop is being
shared**. The page sends it pointer events over a WebSocket on `localhost`; it injects them as
real mouse input with `SendInput`. The helper is installed once and paired with the web page; the page starts it when you share a
screen and it stops by itself afterwards, so nothing runs between sessions. It also serves the [game shelf](#game-shelf)
and can start [the lobby bridge of your AI agent](#the-lobby-bridge-of-your-ai-agent). Only your own screen can be controlled; a friend's screen is view-only.

## One-time setup (recommended)

1. On the lobby page open **Desktop Control** and click **Download helper (one-time setup)**.
2. Run the downloaded `vr-lobby-helper-setup-v<version>.cmd` once (the highest number, if you have
   several; the page always offers the newest and refuses an outdated copy). Windows may warn that the file is from
   the internet and unsigned ("More info" → "Run anyway").
3. **Share Steam Window** and click on your screen.

From then on, **Share Steam Window** opens the capture picker immediately with zero delay,
probes in parallel, and launches the helper only after capture begins (never if you cancel the
picker). Users who never opt in (download/start the helper or enter a manual token) get no
localhost probes, no LNA prompt, and no `vrlobby-helper://` launch attempt. The first time,
the browser asks **"Open VR Lobby Helper?"** — tick **"Always allow … to open links of this
type"** and it will not ask again. If you dismiss it or Chrome blocks the launch after a long
picker pause, click **Desktop Control → Start helper**.

What the setup does, for the current Windows user only (no administrator rights):

- copies the helper to `%LOCALAPPDATA%\VRLobbyHelper`
- registers the link type `vrlobby-helper://` (under `HKCU\Software\Classes`). Opening such a
  link starts the helper hidden; the link's text is never passed to it, so a web page can ask
  for the helper to start but cannot give it instructions.
- records the address it may later update itself from (see [Updating](#updating))
- pairs it with the site the installer was downloaded from: that exact origin may connect
  without a token. A browser always reports a page's true origin to the helper, so other
  websites cannot connect. The page connects only while you are sharing a screen, have the
  game shelf on, or have your AI agent on without a bridge you started yourself.
- adds nothing to Windows startup

The helper stops as soon as you click **Stop Sharing** (and the game shelf is off, and your AI agent does not use its bridge). If the page just goes away (closed,
reloaded, live update) it waits about 2 minutes for it to reconnect and then stops. If it is
started and no page connects, it stops after 10 minutes.

## Updating

Press **Update helper** on the wrist menu in VR (or **Game Shelf: update helper** on the page when
the shelf needs it). The helper downloads the current `desktop-agent.ps1`, checks that it is
complete and newer, replaces itself and restarts; the page reconnects within a few seconds. If
anything goes wrong the installed version stays as it was.

- It downloads only from the address the setup recorded: the folder of the page the setup came
  from, over HTTPS. The page can ask for an update but cannot supply the address or any code.
- This does mean that whoever can publish to that site can change the code the helper runs on
  your PC. To turn it off, remove `-UpdateUrl ...` from `start-helper.vbs`.
- Helpers older than version 4 cannot do this. For those the button downloads the setup; run it once.

When you change `desktop-agent.ps1`, raise `$ProtocolVersion` there and `AGENT_LATEST_VERSION` in
`web/src/screen/desktopAgent.ts`, or no installed helper will see the update.

## Removing

To remove it, run `uninstall.cmd` in `%LOCALAPPDATA%\VRLobbyHelper` and delete the folder, or
run the setup file with the argument `uninstall`, which also deletes the folder.
If the site moves to a different address, download and run the setup again from the new one.

The installer is assembled by `web/vite.config.ts` from `setup-template.ps1` and
`desktop-agent.ps1` (both served in production builds and `pnpm dev`).

## Running the script by hand

Nothing to install: it runs on the Windows PowerShell that ships with Windows.

```powershell
powershell -ExecutionPolicy Bypass -File tools\desktop-agent\desktop-agent.ps1
```

It prints a token. In the lobby page open **Desktop Control → Advanced**, paste the token, then
**Share Steam Window** as usual — the page connects only while you are actively sharing (not on
idle page load) and stops when you stop sharing.

| Option | Meaning |
|---|---|
| `-Port 47800` | Localhost port (the page's agent address must match) |
| `-Token <secret>` | Use a fixed token instead of a fresh random one each run |
| `-TrustedOrigin https://example.com` | Exact page origin that may connect without a token (what the setup uses) |
| `-AllowedOrigin https://example.com` | Allow a page origin other than GitHub Pages / localhost |
| `-Monitor 2` | Which monitor to control when a whole screen is shared and it can't be matched by resolution |
| `-ExitAfterIdle 120` | Stop by itself this many seconds after the page disconnects (what the setup uses) |
| `-RemoveOnExit` | With `-ExitAfterIdle`: also delete the installed copy when stopping (not used by the setup) |
| `-UpdateUrl <address>` | Where the installed copy updates itself from (filled in by the setup) |
| `-ProgramsFile <path>` | Where added programs are remembered, instead of `%LOCALAPPDATA%\VRLobbyHelper\programs.json` |
| `-BridgeFile <path>` | Where the link to the lobby bridge is, instead of `%LOCALAPPDATA%\VRLobbyHelper\bridge.json`. `bridge.log` is beside it |
| `-SteamPath "D:\Steam"` | Steam's folder, when it is not where the registry says |
| `-DryRun` | Log what would be injected (and which game or bridge would be started) without doing it |

## Using it

- **VR:** aim a controller (or a tracked hand) at a shared screen. Trigger or pinch = left click
  (hold to drag), grip = right click, right stick up/down = scroll.
- **Flatscreen:** click, right-click and scroll directly on a controllable screen. Hovering alone
  does **not** move your physical Windows mouse (cursor updates send while in VR or while dragging/clicking/scrolling on the screen). Dragging anywhere else still looks around.
- **Only you** can control your screen. Your friend sees it and can point at it, but their
  clicks are never sent to your PC.

Pointer only: the keyboard is not forwarded.

## Game shelf

The same helper powers the lobby's **Game Shelf** (cartridges on the desk). While the shelf is
on, the page stays connected to the helper and asks it for these things:

- **Which VR games are installed** on this PC: names and AppIDs, read from Steam's own
  `steamapps\appmanifest_*.acf` files in every Steam library folder. Steam's runtimes and tools
  (SteamVR, Proton, redistributables) and half-installed games are left out. Then:
  - **VR only.** A game counts as VR when SteamVR lists it (`config\steamapps.vrmanifest`). If
    that file is missing, a game counts when its folder contains a VR runtime library
    (`openvr_api.dll`, `openxr_loader.dll`, `OVRPlugin.dll`).
  - **Hidden games are never listed.** Games you have hidden in your Steam library are read
    from every Steam account on this PC
    (`userdata\<account>\config\cloudstorage\cloud-storage-namespace-1.json`, and the older
    `userdata\<account>\7\remote\sharedconfig.vdf`) and removed. The page is told only how
    many were removed. **If the hidden list cannot be read, the helper lists no games at all.**
  - Games **marked private** in Steam are stored on Steam's servers, not in these files, so the
    helper cannot tell them apart. Untick those in the page's list (next point).
- **Their cover pictures**, from the covers Steam has already downloaded
  (`appcache\librarycache`). Nothing is fetched from the internet.
- **To start a game** (`steam://rungameid/<AppID>`), exactly as if you had clicked Play in Steam.
  The helper only starts AppIDs from its own installed list and programs you added (next
  point); a page cannot make it open anything else.
- **To add another program** (helper version 5 and later). The helper opens a normal Windows file
  dialog on this PC, where you pick an `.exe`, `.bat`, `.cmd` or a shortcut (`.lnk`, `.url`). The
  choice is saved in `%LOCALAPPDATA%\VRLobbyHelper\programs.json`. The page can only ask for the
  dialog to open: it never supplies a path, and is told only the program's name and an id made
  from that name. Starting one is the same as double-clicking it. **Remove** forgets it.

The helper's list stays in the page on your PC. The page shows it as a tick list; the games
you leave ticked are sent to your friend's page **only after you press Use these games**, and a
game installed later waits for your tick in the same way. Your friend's page receives the names
and AppIDs of everything you approved and shows a cartridge for each, whether or not they have it
too. Turning the shelf off removes your cartridges from their desk. A game is started on your PC
only when its cartridge is pushed into the console **and** either it is in both players' lists or
you pushed it in yourself. The helper refuses to start anything that is not in its own list, so
hidden games, and non-VR games you have not added yourself, cannot be started from the lobby.

If Steam is installed somewhere the registry does not point to, run the script by hand with
`-SteamPath "D:\Steam"`. A helper installed before the game shelf listed VR games only is not used
for the shelf: the page says so, and **Update helper** replaces it (see [Updating](#updating)).

## Games with their own voice chat

While a page is connected, the helper (version 6 and later) checks every 2 seconds whether a game on
this PC is using the microphone, and tells the page, which pauses the lobby's voice chat until that
game is closed. It never opens the microphone itself.

- It asks Windows' audio system (Core Audio) which programs are recording from a microphone right
  now. The privacy record behind **Settings → Privacy → Microphone** (`ConsentStore` in the registry)
  is not used: Windows 11 build 26300 was seen to leave it untouched.
- **What counts as a game:** anything under a Steam library's `steamapps\common`, and programs you
  added to the shelf (a shortcut counts as the program it points to). Browsers, SteamVR and a few
  tools (`$NotGameFolders` in the script) never count.
- A game counts from the first time it opens the microphone until its process ends.
- The page is told only the game's AppID, or 0 for a game hidden in Steam.
- **Not noticed:** games from the Microsoft Store or Xbox app, shortcuts of the `.url` kind that
  start a non-Steam game, and games whose voice goes through the Steam client instead of the game.
- **A game that opens the microphone for something else** (voice commands, say) also pauses the
  lobby. Press **Resume Voice** on the page.
- If the helper stops while a game is running, the lobby's voice comes back after about 20 seconds,
  since nothing would notice the game closing.

## Dictation

Helper version 8 types what the player dictates into the shared window or monitor: point at your own
screen and hold A/X (in a browser, hold V with the mouse over it). The words go to whatever has the
keyboard there, so click the text field first. Enter is never pressed. **Undo** takes the last
dictation back with Backspace (until you click or scroll on the screen), and **Clear** presses Ctrl+A
and Backspace. An older helper is not sent any of this, and the words go to the agent as before.

Messages: `{t:'text', text}`, `{t:'erase', count}`, `{t:'clear'}`.

## The lobby bridge of your AI agent

> **No longer used by the lobby page (2026-12-28).** The page speaks only to [`bridge/`](../../bridge/README.md),
> which keeps itself running. The helper's part below is kept, with the Node bridge, until the new one has been run on
> real hardware.

> **Built on 2026-12-27.** Its start, quoting, stop and refusals were run on one Windows 11 PC with Windows PowerShell 5.1 on 2026-12-27, by [the checklist](TESTING-bridge.md) on ports and in a folder of its own (reported from there). Not run with PowerShell 7, and not yet as an installed helper with a real lobby page in a browser.
> The page and the bridge were tested with a stand-in for the helper.

With helper version 7 or later you link the [lobby bridge](../lobby-bridge/README.md) once, and turning your AI agent on in the
page starts it. On this PC, in the bridge's folder:

```powershell
node bin/lobby-bridge.js --link-helper --origin https://<owner>.github.io/vr-lobby/
```

with whatever other options the bridge should run with. An older helper needs [the usual update](#updating) first; the page
says so and offers it.

- **The link** is the file `bridge.json` in `%LOCALAPPDATA%\VRLobbyHelper`: the full paths of Node and of `lobby-bridge.js`,
  the options, the folder they were given in, the port, and where the bridge keeps its pairing token (not the token itself).
  `--unlink-helper` removes it.
- **Before it starts anything**, the helper checks the file: full paths on a drive of this PC that exist, a program named
  `node.exe` or `node`, a script named `lobby-bridge.js`, a port from 1024 to 65535, options that are text and of sane size.
  A file that fails is reported to the page, never run.
- **It starts** Node directly, without a shell and without a window. What the bridge's window would show goes to
  `bridge.log` beside the link, at most 256 KB and new at every start, without the token.
- If something answers on the bridge's port already, for example a bridge you started by hand, no other is started, and
  the helper never stops it.
- **It stops** the bridge it started when you turn the agent off, and whenever it stops itself: at the end of the
  session, before restarting for an update, and with Ctrl+C. If the helper is killed, the bridge notices that its input
  was closed and ends too. A helper run by hand without `-ExitAfterIdle` keeps the bridge until you turn the agent
  off or close the helper.

**What the page can do with it.** It can say "start the linked bridge" and "stop it", nothing else. It never learns the command.
On success it gets the bridge's address and its pairing token, over the connection the helper has already accepted: from the
paired origin, or from another allowed one that presented the helper's token. Such a page can already move and click your
mouse, so little is added by what the token opens: changing the
room, and speaking to an agent that listens there. The bridge still checks origin and token itself.

**What that rests on.**

- A program running as you can change the link file, as it can change the helper itself.
- **The helper updates itself from the site**, so whoever can publish to that site could already change what it does on your
  PC, and that now includes this. See [Updating](#updating) for turning it off.
- Sites under the same `<owner>.github.io` share the paired origin. They could ask for the bridge, just as they could use
  the mouse. Someone in that position could also send requests to an agent that is listening.
- The link and the token have the permissions of your profile folders, which other ordinary users cannot read.

**Messages**, as JSON text over the page's WebSocket:

| Direction | Message |
|---|---|
| Helper → page | `hello` has `bridge: true` when a link file is there |
| Page → helper | `{ "t": "bridge", "on": true }` or `{ "t": "bridge", "on": false }`. Any other field is ignored |
| Helper → page | `{ "t": "bridge", "on", "ok", "running", "started", "url", "token", "message" }`. One answer to each request, up to about 15 s later; a second `on` while the bridge is starting is answered together with the first, and `off` cancels an `on` that waits |

`on` repeats what was asked. `running`: something answers on the port. `started`: it is the helper's own bridge, so it ends with the
helper. `url` is `ws://127.0.0.1:<port>/page`; it and `token` are empty unless `ok`. `message` says what is wrong, without any
path. In the answer to `off`, `running` and `started` are always false and say nothing about a bridge started by hand. With
`-DryRun`, `ok` is true and `running` false: nothing was started.

## How the pointer is mapped

- **Shared window:** Chrome labels a window capture with its native window handle; the agent
  maps the screen onto that window's on-screen rectangle and brings it to the front on click.
- **Shared monitor:** matched to a monitor by resolution when that is unambiguous, otherwise
  `-Monitor`, otherwise the primary monitor.
- **Shared browser tab:** cannot be mapped to desktop pixels, so it is not controllable.

## Safety

- Listens on `localhost` only; nothing on your network can reach it.
- The paired `-TrustedOrigin` may connect without a token (note: HTTP `Origin` has no path, so sibling sites on the same `<owner>.github.io` origin share that origin); any other allowed origin must present the token.
- Releases any held mouse button when the page disconnects or stops sharing.
- The lobby bridge: [what the page can do with it, and what that rests on](#the-lobby-bridge-of-your-ai-agent).
- Only your own page talks to the agent; your friend's clicks are never sent to your PC.
- **Chrome 147+ Local Network Access (LNA):** Connecting `ws://localhost:47800` from HTTPS GitHub Pages triggers a client-side LNA permission prompt in Chrome — approve it on the 2D monitor (it may be hidden in single-window VR view).
- **Window focus (`SetForegroundWindow`):** Windows restricts background processes from forcing a window to the foreground; if the shared window is occluded behind Chrome, clicks may fail to focus it — keep the shared window visible/unoccluded (or share the monitor).
- **Unsigned `.cmd` / VBScript caveat:** The setup `.cmd` embeds base64 PowerShell and writes a `start-helper.vbs` launcher (`wscript.exe` → hidden PowerShell), which can trigger SmartScreen/Defender heuristics on download; note that VBScript/`wscript.exe` is also deprecated on Windows 11.
- Windows does not let a normal process send input to an elevated (administrator) window. To
  control one, run the agent from an elevated PowerShell.
