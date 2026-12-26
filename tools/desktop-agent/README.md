# Desktop input agent

A web page cannot move your mouse. To let you click and scroll the window or monitor you are
sharing from inside the lobby (and, only if you opt in, let your friend do it), run this small
helper on the **Windows PC whose desktop is being shared**. The page sends it pointer events
over a WebSocket on `localhost`; it injects them as real mouse input with `SendInput`.

## Run it

Nothing to install: it runs on the Windows PowerShell that ships with Windows.

```powershell
powershell -ExecutionPolicy Bypass -File tools\desktop-agent\desktop-agent.ps1
```

It prints a token. In the lobby page open **Desktop Control**, paste the token, and click
**Connect Agent** (the page remembers both). Then **Share Steam Window** as usual.

| Option | Meaning |
|---|---|
| `-Port 47800` | Localhost port (the page's agent address must match) |
| `-Token <secret>` | Use a fixed token instead of a fresh random one each run |
| `-AllowedOrigin https://example.com` | Allow a page origin other than GitHub Pages / localhost |
| `-Monitor 2` | Which monitor to control when a whole screen is shared and it can't be matched by resolution |
| `-DryRun` | Log what would be injected without touching the mouse |

## Using it

- **VR:** aim a controller (or a tracked hand) at a shared screen. Trigger or pinch = left click
  (hold to drag), grip = right click, right stick up/down = scroll.
- **Flatscreen:** click, right-click and scroll directly on a controllable screen. Dragging
  anywhere else still looks around.
- **Your friend** can only drive your screen while **Let friend control my screen** is ticked
  on *your* page. It is off by default, and unticking it takes effect immediately.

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
