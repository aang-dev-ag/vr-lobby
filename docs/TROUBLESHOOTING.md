# Windows WebXR, Voice & SteamVR Troubleshooting Runbook

Practical runbook and best practices captured while bringing up Milestone 1 (`web/`) on a **Windows PC** (**Chrome `159.0.8154.113`**, **SteamVR `2.19.7`**, **Steam Link / `vrlink`** to Steam Frame). Substitute your own hostnames, IPs and remote-forwarding tool where shown.

---

## 1. Verified Pre-Expansion M1 Baseline (`2026-12-26`, commit `8e27342`)

> **Note:** The live headset metrics below were captured on commit `8e27342` *before* the post-M1 web expansion (`28317d8`..`183a937`) and stabilization pass (unified `seat ∘ rigPose ∘ trackedHead` rig, locomotion, `~0.5 s` hold recalibration, hands, permanent lobby link, opt-in live updates). Re-verify those changes on Windows + headset before starting M2.

Confirmed both **in-headset** and via live **Chrome CDP + SteamVR logs**:

- **Headset confirmation:** Seat position is correct when centering with Steam Frame's centering button (facing both screens instead of standing between them), and spatialized WebRTC voice is audible across the 2-tab connection.
- **VR rendering & frame pacing (`557daf7` / `8e27342`):**
  - OpenXR runtime: `C:\Program Files (x86)\Steam\steamapps\common\SteamVR\steamxr_win64.json`
  - GPU: `NVIDIA GeForce RTX 3060 Laptop GPU` (ANGLE D3D11, `xrCompatible: true`)
  - Layer path: **`XRWebGLLayer`** (`6072×3036` swapchain @ `80.00 Hz`, `glError: 0`, `isContextLost: false`, zero console errors during VR)
  - `Co-Watch` seat 0 (`xrRigPose`): `{ position: [-0.62, 0, 1.95], yawRad: -0.14 }`, `localAvatarVisible: false`, `765` frames rendered
  - `Conversational` seat 0 (`xrRigPose`): `{ position: [-0.78, 0, 1.72], yawRad: -0.68 }`, `localAvatarVisible: false`, `831` frames rendered (~`80–82 Hz`)
  - Clean exit: `xrRigPose` resets to `{ position: [0, 0, 0], yawRad: 0 }`, `localAvatarVisible: true`, `isContextLost: false`, `glError: 0`
  - `driver_vrlink.txt` streaming window: `1,182` frames (`NotEncoded 1`, `NotDisplayed 1`, `DisplayedLate 1`)
- **Networking & voice (`8e27342`):**
  - Signaling: 2 tabs connected via `spullara/tailcat-rs` WASM (`#invite=tc...`) over public DERP (`wss://`), then post-connect `sdp`/`ice` relayed in-band over the reliable `"control"` DataChannel (`rtc_signal`)
  - Direct WebRTC: `audio/opus` 48 kHz (`minptime=10;useinbandfec=1`), **`4,189 / 4,190` bidirectional TX/RX packets** at `0–1 ms` RTT
  - `crbug/933677` sink check: `0.00000` (no `<audio>`) → **`0.40272`** (hidden muted `<audio>` sink)
  - STUN `srflx` gathering: succeeded on UDP via `stun.cloudflare.com:3478` / `stun.l.google.com:19302` with zero ICE errors
  - Windows audio routing: `Steam Streaming Microphone` / `Steam Streaming Speakers`
- **Automated unit checks (current HEAD):** `11/11` Vitest files (`80/80` tests), `tsc --noEmit`, and `vite build` clean.

### Not Yet Verified on Two Physical Machines
- **Symmetric NAT / CGNAT traversal:** Direct STUN (`host`/`srflx`) will not punch through symmetric NAT; supply ephemeral credentials in the **TURN Config** drawer until M4 automates Cloudflare Realtime TURN.
- **Interactive OS screen-share picker:** `getDisplayMedia()` picker clicks were not automated over CDP; start sharing in 2D Chrome before clicking **Enter VR**, or use SteamVR Dashboard → Desktop View (`visible-blurred`).
- **Native Steam Frame client (M2/M3):** Windows WebXR verified; native ARM64 `vr-lobby-daemon` + `vr-lobby-xr` comes next in M2.

---

## 2. Best-Practice Troubleshooting Workflow

Work from **lowest layer to highest layer** so you never guess at a silent browser failure.

### Step 1 — Serve as a Secure Context (`localhost`, not LAN HTTP)
Chrome disables `navigator.xr`, `getUserMedia`, `getDisplayMedia`, and `AudioWorkletNode` on plain `http://192.168.x.x:5173`. Even with `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, reverse-forwarding to `localhost` is cleaner and matches production HTTPS behavior:

```bash
# On the dev machine (leaves Vite running on 127.0.0.1:5173 and exposes http://localhost:5173 on the Windows PC)
# Use your remote-forwarding tool of choice, e.g. SSH remote forwarding:
ssh -R 127.0.0.1:5173:127.0.0.1:5173 <user>@<windows-host>
```

### Step 2 — Attach Remote Chrome DevTools Protocol (CDP)
On the Windows PC, Chrome `159` should run with remote debugging bound strictly to loopback (`--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --remote-allow-origins=*`, profile `%LOCALAPPDATA%\Google\ChromeDebug`). Forward port `9222` to the dev machine:

```bash
ssh -L 127.0.0.1:9222:127.0.0.1:9222 <user>@<windows-host>
curl -sS http://127.0.0.1:9222/json
```

Use a short Node script with native `WebSocket` to:
1. Enable `Runtime.enable`, `Log.enable`, and `Page.enable` **before** reproducing bugs so WebGL warnings, `CONTEXT_LOST_WEBGL`, 404s, and rejected promises are captured immediately.
2. Dispatch user-gated actions (`#btn-enter-vr`, `#btn-create`, `#btn-join`) via `Runtime.evaluate({ expression: '...', userGesture: true })` so Chrome preserves transient user activation.
3. Read live app diagnostics from **`window.__vrLobbyDiag()`**:
   - `buildId`, `inVR`, `xrFramesRendered`, `baseLayerName` (`"XRWebGLLayer"` expected on Chrome 159 + SteamVR)
   - `xrRigPose` (`position` + `yawRad`), `seatLocalHead`, `remoteAvatarPosition`, `headWorld`
   - `localHands`, `remoteHands` (`'skeleton' | 'controller' | 'hidden'` per hand)
   - `peerState`, `remoteVoicePeak`, `agentState`, `controllable`, `screenPositions`, `layout`, `backdrop`, `wristMenu`, `role`, `gameShelf`, `tools`, `wristMenuTarget`
   - `await window.__vrLobbyDiag().getTelemetry()` (`audioCodec`, `audioTxPackets`, `audioRxPackets`, `audioRxLevel`, `rttMs`, `candidatePair`, video stats)
   - `applyUpdate()` (manual trigger for live update)
4. Always exit test VR sessions cleanly (`#btn-enter-vr` click) so the headset isn't left stuck inside a test session.

### Step 3 — Inspect SteamVR, OpenXR & Chrome Permissions on the Windows PC
Run these PowerShell checks directly against the live Windows host:

```powershell
# 1. Confirm SteamVR owns OpenXR
Get-ItemProperty "HKLM:\SOFTWARE\Khronos\OpenXR\1" | Select-Object ActiveRuntime
# Expected: C:\Program Files (x86)\Steam\steamapps\common\SteamVR\steamxr_win64.json

# 2. Check Chrome saved VR & mic permissions (setting: 1 == Allow)
$p = Get-Content "$env:LOCALAPPDATA\Google\ChromeDebug\Default\Preferences" -Raw | ConvertFrom-Json
$p.profile.content_settings.exceptions.vr | ConvertTo-Json -Depth 4
$p.profile.content_settings.exceptions.media_stream_mic.PSObject.Properties |
  Where-Object { $_.Name -match "localhost|5173" } |
  ForEach-Object { "$($_.Name) => $($_.Value | ConvertTo-Json -Compress)" }

# 3. Inspect SteamVR session transitions (strip noisy ProblemAttribution lines)
$logdir = "$env:ProgramFiles (x86)\Steam\logs"
Get-Content "$logdir\vrserver.txt" | Where-Object { $_ -notmatch "ProblemAttribution" } | Select-Object -Last 60

# 4. Inspect Steam Link frame pacing & link bandwidth
Get-Content "$logdir\driver_vrlink.txt" -Tail 25

# 5. Inspect VR compositor exits / cumulative stats (written when Chrome PID disconnects)
Get-Content "$logdir\vrcompositor.txt" | Where-Object { $_ -notmatch "WaitForAcquire" } | Select-Object -Last 30
```

**What healthy `vrserver.txt` looks like:**
- `VRApplication_OpenXRInstance` connects when Chrome probes `navigator.xr`.
- `StartSceneApplicationTransitionFromProcess` → `VRApplication_OpenXRScene`.
- `vrlink: CreateSwapTextureSet: 6072x3036(27) 9` at `80.00 Hz` (no repeated stray `16x16` swapchains).
- On exit: `vrlink: DestroySwapTextureSet()` and transition back to `VRApplication_OpenXRInstance`.

### Step 4 — Verify WebRTC Audio & ICE Empirically (Never Assume Packets = Sound)
Two checks catch almost every silent-voice or NAT failure before bringing in a second person:
1. **Local loopback tone test:** Create two `RTCPeerConnection`s, feed a `440 Hz` `OscillatorNode` → `MediaStreamDestination`, route the remote track into `AudioContext.createMediaStreamSource()` → `AnalyserNode` → muted `GainNode` (to avoid blasting headphones), and measure peak amplitude both *without* and *with* a hidden muted `<audio>` element. If `without === 0` and `with > 0.01`, Chromium's `crbug/933677` pull-pipeline bug is active.
2. **Real 2-tab telemetry + STUN test:** Check `audioCodec === "audio/opus"` and monotonically rising `audioTxPackets` / `audioRxPackets` on **both** tabs, and verify a probe `RTCPeerConnection` gathers at least one `srflx` UDP candidate with zero `onicecandidateerror` events.

---

## 3. Symptom → Root Cause → Fix Reference

Every issue below occurred during real M1 bring-up on Windows and is fixed in the current baseline:

| Symptom | Confirmed Root Cause | Fix (and Commit) |
|---|---|---|
| All UI buttons dead over `http://<dev-ip>:5173` | Static `import { HeadAudio }` evaluated `class ... extends AudioWorkletNode` (throws `ReferenceError` on insecure HTTP origins); `vite dev` also set `Content-Encoding: gzip` on `/tailcat/main.wasm.gz`, causing double-gunzip. | Guarded dynamic `import()` for `HeadAudio`, magic-byte check (`\0asm` vs `1f 8b`) in `decodeWasmBytes()`, global error handlers, `#secure-banner` (`848cb22`). |
| Page loads on `localhost:5173` with `Error reading group undefined` | `LobbyScene` constructor called `buildEnvironment()` → `applyLayout('co-watch')` before `this.localScreen` and `this.remoteScreen` existed. | Moved `applyLayout('co-watch')` after screen creation and guarded `applyLayout()` (`7a87517`). |
| Clicking **Enter VR** looks dead (no VR prompt, no `vr` grant in Chrome `Preferences`) | (1) `btnEnterVR.onclick` awaited `voiceEngine.ensureContext()` before `requestSession()`, risking stalling/losing transient user activation. (2) SteamVR single-window Chrome capture hides Chrome's separate-HWND first-time **"Allow VR"** popup. | Called `enterVR()` / `requestSession()` **synchronously before any `await`**, kicked off `ensureContext()` in parallel, and added `#xr-banner` pending/warning/error feedback (`f0dc8ce`). Accept the very first prompt on the laptop screen or SteamVR full Desktop View. |
| `InvalidStateError: An attempt was made to use an object that is not, or is no longer, usable.` + `CONTEXT_LOST_WEBGL` | `three@0.188.0`'s `WebGLRenderer` omits `xrCompatible: true` when creating the WebGL2 context. Calling `gl.makeXRCompatible()` inside `setSession()` triggered `CONTEXT_LOST_WEBGL` and resolved before `webglcontextrestored`, so `new XRWebGLBinding(session, gl)` hit a lost context. | Exported `createXRCompatibleWebGL2Context()` to pass `xrCompatible: true` upfront, plus `ensureXRCompatibleContext()` waiting on `webglcontextrestored` as fallback (`557daf7`). |
| VR session opens (`Exit VR`) but renders **0 frames** (`Avatar: 0/0 pps`) | Chrome `159` on SteamVR `2.19.7` rejects `requiredFeatures: ['layers']` (`NotSupportedError`) and omits `'layers'` from `enabledFeatures`, yet still exposes `XRWebGLBinding.prototype.createProjectionLayer`. Three.js blindly uses `XRProjectionLayer`, which never fires `requestAnimationFrame` without `'layers'`. | Exported `withThreeXRLayersFallback()` to temporarily hide/restore `XRWebGLBinding.prototype.createProjectionLayer` around `setSession()` when `'layers'` is absent, forcing **`XRWebGLLayer`** (`557daf7`). |
| `NotSupportedError: No runtimes supported the requested configuration` after SteamVR restart | Chrome's utility process `--utility-sub-type=device.mojom.XRDeviceService` stayed bound to the previous `vrserver` pipe after `vrserver` restarted. | Kill **only** the stale `XRDeviceService` PID (Chrome respawns it without closing tabs) or restart Chrome, then retry **Enter VR** (the first click after respawn may emit one transient `CONTEXT_LOST_WEBGL` before succeeding). |
| Second/background tab stuck showing `Enter VR (no XR)` | Chrome returns `isSessionSupported('immersive-vr') === false` while `document.hidden === true`. | Replaced one-shot check with `refreshVRSupport()` re-run on `visibilitychange` (`557daf7`). |
| Opus packets flow cleanly (`tx/rx > 0`), yet remote voice is **completely silent** | Chromium bug **`crbug/933677`**: `AudioContext.createMediaStreamSource(remoteStream)` outputs `0.00000` unless a `<audio>` element is also pulling the stream. | Created a hidden **muted** `<audio autoplay>` sink inside `SpatialVoiceEngine.attachRemoteTrack()` (`0.00000` → `0.40272`) with `AnalyserNode` peak metering (`8e27342`). |
| Voice/renegotiation breaks on 2 real machines or after idle Tailcat DERP close | Guest added an audio transceiver before host offer; late mic didn't flip `recvonly`→`sendrecv`; glare wasn't handled; idle Tailcat stream closed after a few minutes and overwrote green WebRTC status. | Host-only initial audio transceiver, late-mic upgrade + renegotiation, Perfect Negotiation glare handling (`guest` polite), `rtc_signal` relay over reliable `"control"` DataChannel, keep green WebRTC status on idle signaling close (`8e27342`). |
| Centering with Steam Frame puts you **between the two screens** | `this.camera` wasn't parented under a seat-anchored `xrRig`, and later the rig didn't subtract the player's physical play-space offset. | Unified `seat ∘ rigPose ∘ trackedHead` transform (`recenterRig()` inverts both horizontal offset and eye height to `1.5 m`, so `xrRig.y = 1.5 - headY`), sent verbatim on the wire (`8e27342`, `28317d8`, `~0.5 s` hold recalibration in stabilization pass). |
| Need to rotate a permanent lobby link | Creator's `tailcat-rs` `privateKeyJSON` is persisted in `localStorage` (`vr-lobby.lobby`). | Click **Reset Link** in the HUD (or clear `vr-lobby.lobby` in browser site data) and press **Create Lobby** again. |
| Running page stays on old build after deploy | Updates wait until the player is idle (nothing held, typed, connecting, or the game list open), and are retried every 30 s. A build with a different `HANDOFF_CONTRACT` needs a reload, which the page does by itself only when no lobby, share or VR session is active. | Let go of everything for a couple of seconds; check the URL has no `?autoupdate=0`. Pages opened on a build from before automatic updates need one last **Apply Update** or reload. |
| Experimental `tools/desktop-agent` won't connect or clicks miss | Chrome 147+ Local Network Access (LNA) prompt on `ws://localhost:47800`; `SetForegroundWindow` blocked when shared window is occluded behind Chrome; UIPI blocks input to elevated windows. | Approve the LNA prompt on the 2D monitor, keep the shared window visible/unoccluded (or share the monitor), and run the agent elevated only if you must control an elevated window. |
| `/favicon.ico` 404 or `GL_INVALID_*` warnings | Missing favicon caused 404; manual `gl.generateMipmap` + `bindTexture(null)` collided with Three.js's state cache. | Added inline SVG favicon (`557daf7`) and switched `VideoTexture` to `generateMipmaps = true` (removing manual GL calls) (`557daf7`). |

---

## 4. Quick Checklist Before Testing With a Friend

1. Both machines run **Chrome or Edge** (with SteamVR set as active OpenXR runtime on VR PCs) over **HTTPS** or `http://localhost:<port>`.
2. On first VR entry on a new origin, accept Chrome's **"Allow VR"** popup on the 2D monitor or SteamVR **full Desktop View** (not single-window Chrome view).
3. Watch the HUD after connecting:
   - Green dot and the status `Connected: your friend is here` (said once their page sends poses or voice; before that it says that
     they are joining, and after 15 s at which step the join is stuck). `Connection log` in the dock, or History on the wrist menu's
     status page, lists what happened
   - `Avatar: ~29/~29 pps` (when both tabs/windows are foreground or in VR)
   - `Voice: opus <tx>/<rx>` incrementing ~50 packets/sec on both sides
   - `RTT` stable
4. If stuck connecting across two separate home networks (symmetric NAT / CGNAT), expand **TURN Config** and paste ephemeral TURN credentials (`turn:global.turn.cloudflare.com:3478?transport=udp`).
5. Always verify **headset audio device routing** — Steam Link switches Windows default audio to `Steam Streaming Speakers` / `Steam Streaming Microphone`.
