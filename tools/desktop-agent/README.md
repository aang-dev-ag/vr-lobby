# Desktop input agent

A web page cannot move your mouse. To let you click and scroll the window or monitor you are
sharing from inside the lobby, a small helper runs on the **Windows PC whose desktop is being
shared**. The page sends it pointer events over a WebSocket on `localhost`; it injects them as
real mouse input with `SendInput`. The helper is paired with the web page and lives for one session only: nothing stays installed
or running afterwards.

## Setup (recommended)

1. On the lobby page open **Desktop Control** and click **Download helper**.
2. Run the downloaded `vr-lobby-helper-setup.cmd`. Windows may warn that the file is from
   the internet and unsigned ("More info" → "Run anyway").
3. **Share Steam Window** and click on your screen.

What the setup does, for the current Windows user only (no administrator rights):

- copies the helper to `%LOCALAPPDATA%\VRLobbyHelper` and starts it hidden
- pairs it with the site the installer was downloaded from: that exact origin may connect
  without a token. A browser always reports a page's true origin to the helper, so other
  websites cannot connect. The page connects only while you are sharing a screen.
- adds nothing to Windows startup

When the session is over the helper stops and deletes itself (files and folder): about
2 minutes after the page disconnects, i.e. after you stop sharing or close the page. A page
reload or live update reconnects well within that time. If no page ever connects it gives up
after 10 minutes. Run the downloaded file again next time you want to click.

To stop it sooner, run `uninstall.cmd` in `%LOCALAPPDATA%\VRLobbyHelper`, or run the setup
file with the argument `uninstall`, which also deletes the folder.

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
| `-RemoveOnExit` | With `-ExitAfterIdle`: also delete the installed copy when stopping (what the setup uses) |
| `-DryRun` | Log what would be injected without touching the mouse |

## Using it

- **VR:** aim a controller (or a tracked hand) at a shared screen. Trigger or pinch = left click
  (hold to drag), grip = right click, right stick up/down = scroll.
- **Flatscreen:** click, right-click and scroll directly on a controllable screen. Dragging
  anywhere else still looks around.
- **Only you** can control your screen. Your friend sees it and can point at it, but their
  clicks are never sent to your PC.

Pointer only: the keyboard is not forwarded.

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
