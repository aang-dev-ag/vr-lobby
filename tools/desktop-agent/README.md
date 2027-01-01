# Desktop input agent (Experimental)

> **Experimental (Windows-only, outside core v1 milestones):** This optional helper sits outside the core M1–M4 milestones.

A web page cannot move your mouse. To let you click and scroll the window or monitor you are
sharing from inside the lobby, a small helper runs on the **Windows PC whose desktop is being
shared**. The page sends it pointer events over a WebSocket on `localhost`; it injects them as
real mouse input with `SendInput`. The helper is installed once and paired with the web page; the page starts it when you share a
screen and it stops by itself afterwards, so nothing runs between sessions. It also serves the [game shelf](#game-shelf). Only your own screen can be controlled; a friend's screen is view-only.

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
  websites cannot connect. The page connects only while you are sharing a screen or have the
  game shelf on.
- adds nothing to Windows startup

The helper stops as soon as you click **Stop Sharing** (and the game shelf is off). If the page just goes away (closed,
reloaded, live update) it waits about 2 minutes for it to reconnect and then stops. If it is
started and no page connects, it stops after 10 minutes.

## Updating

Press **Update helper** on the **Bridge** page of the wrist menu in VR (or **Game Shelf: update helper** on the page when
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
| `-SteamPath "D:\Steam"` | Steam's folder, when it is not where the registry says |
| `-DryRun` | Log what would be injected (and which game would be started) without doing it |

## Using it

- **VR:** aim a controller (or a tracked hand) at a shared screen. Trigger or pinch = left click
  (hold to drag), grip = right click, right stick up/down = scroll.
- **Flatscreen:** click, right-click and scroll directly on a controllable screen. Hovering alone
  does **not** move your physical Windows mouse (cursor updates send while in VR or while dragging/clicking/scrolling on the screen). Dragging anywhere else still looks around.
- **Only you** can control your screen. Your friend sees it and can point at it, but their
  clicks are never sent to your PC.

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
hidden games cannot be started from the lobby, nor can non-VR games you have not added yourself
unless your own page asked for every game (`{t:'library', all:true}`).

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

Helper version 10 also takes single keys, for the quick keys on the right wrist: `{t:'key', vk, down}`,
any Windows virtual-key code going down or coming up. What is still held is let go when the page goes.

## What else it takes

Helper version 10 also takes these. The page does not use all of them yet: they are there so that it
can without the helper being set up again. What the page does use, and since which version, is in
[helperMessages.ts](../../web/src/screen/helperMessages.ts).

| Message | What it does |
|---|---|
| `{t:'move_by', dx, dy}` | Moves the mouse by that many pixels, for games that read movement |
| `{t:'button', button, down}` | Without `u` and `v`: presses where the pointer is. `button` may be `x1` or `x2`, the side buttons |
| `{t:'scroll', dx, dy}` | `dx` turns the wheel sideways; `u` and `v` may be left out |
| `{t:'monitors'}` | Answered with `{t:'monitors', monitors:[{index, x, y, width, height, primary}]}` |
| `{t:'target', ..., monitor}` | Controls the monitor of that number, when two have the same size |
| `{t:'clipboard_get'}` | Answered with `{t:'clipboard', text, message}`: this PC's clipboard, up to 32,000 characters |
| `{t:'clipboard_set', text}` | Puts the text on this PC's clipboard |
| `{t:'library', all:true}` | Lists every installed game that is not hidden, each with `vr` true or false |

## How the pointer is mapped

- **Shared window:** Chrome labels a window capture with its native window handle; the agent
  maps the screen onto that window's on-screen rectangle and brings it to the front on click.
- **Shared monitor:** matched to a monitor by resolution when that is unambiguous, otherwise
  `-Monitor`, otherwise the primary monitor.
- **Shared browser tab:** cannot be mapped to desktop pixels, so it is not controllable.

## Safety

- Listens on `localhost` only; nothing on your network can reach it.
- The paired `-TrustedOrigin` may connect without a token (note: HTTP `Origin` has no path, so sibling sites on the same `<owner>.github.io` origin share that origin); any other allowed origin must present the token.
- Releases any held mouse button and key when the page disconnects or stops sharing.
- The clipboard is read only when your own page asks for it.
- Only your own page talks to the agent; your friend's clicks are never sent to your PC.
- **Chrome 147+ Local Network Access (LNA):** Connecting `ws://localhost:47800` from HTTPS GitHub Pages triggers a client-side LNA permission prompt in Chrome — approve it on the 2D monitor (it may be hidden in single-window VR view).
- **Window focus (`SetForegroundWindow`):** Windows restricts background processes from forcing a window to the foreground; if the shared window is occluded behind Chrome, clicks may fail to focus it — keep the shared window visible/unoccluded (or share the monitor).
- **Unsigned `.cmd` / VBScript caveat:** The setup `.cmd` embeds base64 PowerShell and writes a `start-helper.vbs` launcher (`wscript.exe` → hidden PowerShell), which can trigger SmartScreen/Defender heuristics on download; note that VBScript/`wscript.exe` is also deprecated on Windows 11.
- Windows does not let a normal process send input to an elevated (administrator) window. To
  control one, run the agent from an elevated PowerShell.
