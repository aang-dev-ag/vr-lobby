# Desktop input agent

A web page cannot move your mouse. To let you click and scroll the window or monitor you are
sharing from inside the lobby, a small helper runs on the **Windows PC whose desktop is being
shared**. The page sends it pointer events over a WebSocket on `localhost`; it injects them as
real mouse input with `SendInput`. The helper is installed once and paired with the web page; the page starts it when you share a
screen and it stops by itself afterwards, so nothing runs between sessions.

## One-time setup (recommended)

1. On the lobby page open **Desktop Control** and click **Download helper (one-time setup)**.
2. Run the downloaded `vr-lobby-helper-setup.cmd` once. Windows may warn that the file is from
   the internet and unsigned ("More info" → "Run anyway").
3. **Share Steam Window** and click on your screen.

From then on, **Share Steam Window** starts the helper by itself. The first time, the browser
asks **"Open VR Lobby Helper?"** — tick **"Always allow … to open links of this type"** and it
will not ask again. If you dismiss it, use **Desktop Control → Start helper**.

What the setup does, for the current Windows user only (no administrator rights):

- copies the helper to `%LOCALAPPDATA%\VRLobbyHelper`
- registers the link type `vrlobby-helper://` (under `HKCU\Software\Classes`). Opening such a
  link starts the helper hidden; the link's text is never passed to it, so a web page can ask
  for the helper to start but cannot give it instructions.
- pairs it with the site the installer was downloaded from: that exact origin may connect
  without a token. A browser always reports a page's true origin to the helper, so other
  websites cannot connect. The page connects only while you are sharing a screen or have the
  game shelf on.
- adds nothing to Windows startup

The helper stops as soon as you click **Stop Sharing** (and the game shelf is off). If the page just goes away (closed,
reloaded, live update) it waits about 2 minutes for it to reconnect and then stops. If it is
started and no page connects, it stops after 10 minutes.

To remove it, run `uninstall.cmd` in `%LOCALAPPDATA%\VRLobbyHelper` and delete the folder, or
run the setup file with the argument `uninstall`, which also deletes the folder.
If the site moves to a different address, download and run the setup again from the new one.

The installer is assembled by the web build from `setup-template.ps1` and `desktop-agent.ps1`.

## Running the script by hand

Nothing to install: it runs on the Windows PowerShell that ships with Windows.

```powershell
powershell -ExecutionPolicy Bypass -File tools\desktop-agent\desktop-agent.ps1
```

It prints a token. In the lobby page open **Desktop Control → Advanced**, paste the token, then
**Share Steam Window** as usual.

| Option | Meaning |
|---|---|
| `-Port 47800` | Localhost port (the page's agent address must match) |
| `-Token <secret>` | Use a fixed token instead of a fresh random one each run |
| `-TrustedOrigin https://example.com` | Exact page origin that may connect without a token (what the setup uses) |
| `-AllowedOrigin https://example.com` | Allow a page origin other than GitHub Pages / localhost |
| `-Monitor 2` | Which monitor to control when a whole screen is shared and it can't be matched by resolution |
| `-ExitAfterIdle 120` | Stop by itself this many seconds after the page disconnects (what the setup uses) |
| `-RemoveOnExit` | With `-ExitAfterIdle`: also delete the installed copy when stopping (not used by the setup) |
| `-SteamPath "D:\Steam"` | Steam's folder, when it is not where the registry says |
| `-DryRun` | Log what would be injected (and which game would be started) without doing it |

## Using it

- **VR:** aim a controller (or a tracked hand) at a shared screen. Trigger or pinch = left click
  (hold to drag), grip = right click, right stick up/down = scroll.
- **Flatscreen:** click, right-click and scroll directly on a controllable screen. Dragging
  anywhere else still looks around.
- **Only you** can control your screen. Your friend sees it and can point at it, but their
  clicks are never sent to your PC.

Pointer only: the keyboard is not forwarded.

## Game shelf

The same helper powers the lobby's **Game Shelf** (cartridges on the desk). While the shelf is
on, the page stays connected to the helper and asks it for three things:

- **Which Steam games are installed** on this PC: names and AppIDs, read from Steam's own
  `steamapps\appmanifest_*.acf` files in every Steam library folder. Steam's runtimes and tools
  (SteamVR, Proton, redistributables) and half-installed games are left out.
- **Their cover pictures**, from the covers Steam has already downloaded
  (`appcache\librarycache`). Nothing is fetched from the internet.
- **To start a game** (`steam://rungameid/<AppID>`), exactly as if you had clicked Play in Steam.
  The helper only starts AppIDs from its own installed list; a page cannot make it open
  anything else.

Your game list and small cover thumbnails are sent to your friend in the lobby, and only after
you press **Game Shelf**. Turning the shelf off removes your cartridges from their desk too.
A game is started on your PC only when its cartridge is pushed into the console **and** it is
installed on both PCs.

If Steam is installed somewhere the registry does not point to, run the script by hand with
`-SteamPath "D:\Steam"`. A helper installed before the game shelf existed does not know these
requests: the page says so, and running the downloaded setup once more replaces it.

## How the pointer is mapped

- **Shared window:** Chrome labels a window capture with its native window handle; the agent
  maps the screen onto that window's on-screen rectangle and brings it to the front on click.
- **Shared monitor:** matched to a monitor by resolution when that is unambiguous, otherwise
  `-Monitor`, otherwise the primary monitor.
- **Shared browser tab:** cannot be mapped to desktop pixels, so it is not controllable.

## Safety

- Listens on `localhost` only; nothing on your network can reach it.
- Every connection must present the token and come from an allowed page origin, so other
  websites open in your browser cannot use it.
- Releases any held mouse button when the page disconnects or control is revoked.
- A friend's input is forwarded by your own page, only while you have opted in.
- Windows does not let a normal process send input to an elevated (administrator) window. To
  control one, run the agent from an elevated PowerShell.
