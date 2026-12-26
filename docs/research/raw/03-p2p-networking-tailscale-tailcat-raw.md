# Raw Research Reference: P2P Networking, Tailscale / Tailcat, Browser Security, Serverless Signaling & Native ARM64 WebRTC

**Scope:** Cross-platform private multiplayer VR application (2–4 friends) connecting a native Linux aarch64 VR app on **Valve Steam Frame** (SteamOS `holo`, Snapdragon 8 Gen 3 / Adreno 750, non-root user `steamos`) with **Windows web browser clients** served from static **GitHub Pages (`https://`)**, with **zero perpetually online servers**.

**Target Workloads:**
1. Low-latency 6DoF avatar pose & state sync (~30–90 Hz).
2. High-quality real-time multi-party voice chat (with echo cancellation).
3. Real-time desktop/window video + system audio streaming (browser → VR headset and/or peer-to-peer).

**Research Date:** 2026-12-26

---

## 1. Steam Frame Baseline (Verified On-Device)

### 1.1 Steam Frame Hardware & OS Constraints
Source: hardware-verified Steam Frame notes.

| Property | Observed Value | Architectural Impact |
|---|---|---|
| Hostname / LAN IP | `<hostname>.local`, DHCP LAN IP | Standard local interface exists on LAN (`eth`/`wlan`), distinct from Tailscale |
| OS User & Privileges | `steamos` — **no root / no passwordless sudo** | App and networking daemons must operate strictly in userspace without `/dev/net/tun` creation or privileged port binding (`<1024`) |
| OS & Rootfs | SteamOS aarch64 (`holo`), read-only rootfs, A/B updates | Persistent binaries/state must live under `/home/steamos/.local/` or app bundle; kernel-level `systemd-sysext` installs risk breaking across SteamOS updates |
| SoC / GPU / Driver | **Qualcomm Snapdragon 8 Gen 3 (SM8650) / Adreno 750 / Mesa Turnip**, SteamVR, Proton 11.0 (ARM64) + FEX | Hardware video decode/encode uses Linux V4L2 stateful M2M (`iris`) rather than desktop VA-API/NVDEC; graphics use Vulkan 1.4 via Mesa Turnip |
| Existing Remote Stack | SSH user `steamos`; optional remote-exec server (`systemd --user`, `Linger=yes`); Steam client CEF CDP on `127.0.0.1:8080` (PCVR `appid 250820`) | `127.0.0.1:8080` exposes full Steam client DevTools control (critical security implication under userspace Tailscale) |


### 1.2 Existing Tailscale Deployment on Steam Frame
Sources:
Sources: hardware-verified Steam Frame Tailscale install notes and setup script.

**Installation layout (verified 2026-09-25 on SteamOS `0.3.0`, build `20260922.6101926`, Tailscale `1.102.4`):**
- There is no Tailscale Flatpak and the rootfs is read-only.
- Static official arm64 tarball (`tailscale_${VERSION}_arm64.tgz`, SHA-256 checked against `https://pkgs.tailscale.com/stable/?mode=json`) installed under `/home/steamos`:
  - `~/.local/share/tailscale/<version>/{tailscale,tailscaled}`
  - `~/.local/share/tailscale/current` (symlink to active version)
  - `~/.local/share/tailscale/state/` (node key and state)
  - `~/.local/bin/tailscale` (wrapper passing `--socket="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/tailscale/tailscaled.sock"`)
  - `~/.config/systemd/user/tailscaled.service`
- `loginctl enable-linger` succeeded via polkit without sudo so the daemon starts at boot.
- Detached restart uses `systemd-run --user --quiet --on-active=3 --timer-property=AccuracySec=100ms --unit=tailscaled-restart --collect systemctl --user restart tailscaled.service` (`AccuracySec=100ms` is required because systemd's default 1-minute timer slack delayed restarts by up to 60 s).
- LAN direct performance verified: `tailscale ping` to the Frame → direct peer path on the local LAN, `20 ms`.
- **Unverified:** off-LAN reachability, clean first-install path with current script, and post-reboot auto-start (inferred from linger + `WantedBy=default.target`).

**Exact `systemd --user` unit:**
```ini
[Unit]
Description=Tailscale (userspace networking, no root)
After=network-online.target

[Service]
RuntimeDirectory=tailscale
ExecStart=%h/.local/share/tailscale/current/tailscaled --tun=userspace-networking --statedir=%h/.local/share/tailscale/state --socket=%t/tailscale/tailscaled.sock --port=41641
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

**Critical Operational Findings from `--tun=userspace-networking`:**
1. **No outbound proxy configured:** Neither `--socks5-server=127.0.0.1:1055` nor `--outbound-http-proxy-listen=127.0.0.1:1055` is currently passed to `tailscaled`. Even if enabled, Tailscale's userspace SOCKS5/HTTP proxies handle outbound TCP cleanly, whereas generalized raw application-level UDP packet forwarding through userspace proxies is restricted/unsupported.
2. **No kernel `tailscale0` TUN device:** Because `--tun=userspace-networking` uses Tailscale's internal `netstack` (gVisor) rather than `/dev/net/tun`, the OS kernel has **no `100.x.y.z` network interface**. Consequence: any native WebRTC ICE agent running on Steam Frame will **never enumerate or bind a `100.x.y.z` host candidate**.
3. **Loopback exposure security hazard (`docs/tailscale.md` lines 64–88):** In userspace mode, `tailscaled` forwards inbound tailnet TCP connections directly to the Frame's **loopback (`127.0.0.1`)**. Every listening loopback port is therefore exposed to the entire tailnet (and to any external user granted node-sharing access unless blocked by Tailscale ACLs). Verified from Mac on 2026-09-25:

| Port | Service | Normal Binding | Risk if Node Is Shared with Friends |
|---|---|---|---|
| `22` | `sshd` | LAN | SSH login surface |
| `8080` | Steam client DevTools (`steamwebhelper` CDP) | **Loopback only** | **Critical:** Full remote control of Steam client and Steam account session |
| `27062` | SteamVR `vrserver` | **Loopback only** | **High:** Local VR runtime control/injection |
| `5555` | Lepton ADB | LAN | **Critical:** Unauthenticated shell into Android subsystem |
| `3389` | `xrdp` | LAN | Remote desktop login surface |

Documented mitigations in `docs/tailscale.md`:
- `tailscale set --shields-up` blocks **all** inbound connections (verified to block both standard SSH and Tailscale SSH `--ssh`).
- Tailnet ACL policy tagging the Frame (e.g., `tag:frame`) and permitting only specific ports (e.g., `tag:frame:22` or `tag:frame:<app-port>`).
- Kernel-mode Tailscale (`systemd-sysext`) avoids loopback forwarding, but requires root/sudo and may not survive SteamOS updates.

---

## 2. Deep Dive: Tailcat, Tailcatchat, Tailcat-rs & Tailscale Primitives

### 2.1 `tailscale/tailcat` — Official Accountless Data-Plane Tool & Go Library
Sources:
- `https://tailscale.com/blog/tailcat` — *"Tailcat: Tailscale without Tailscale, by Tailscale"* (published **August 31, 2026**)
- `https://github.com/tailscale/tailcat` (Go package `github.com/tailscale/tailcat`)
- `https://tailscale.github.io/tailcat/` (official browser WebAssembly demo)
- `https://tailcat.dev/` & `https://tailcat.dev/derpmap.json`

**Architecture & Mechanics:**
- **Concept:** `netcat`-like encrypted bidirectional byte stream & port-forwarding tool/library operating directly over Tailscale's open-source data plane (**WireGuard + `magicsock` NAT traversal + DERP relays**) with **zero control plane, zero Tailscale accounts, zero SSO/login flows, zero coordination servers, zero tailnets, and zero IP address management**.
- **Out-of-Band Addressing (`tc...`):**
  - Instead of a coordination server, a listener emits a ~140-character capability string starting with `tc...` (`tc+base64(...)`).
  - Internal structure: **base64-encoded CBOR** containing:
    1. Server's WireGuard public key
    2. Path-discovery (`disco`) key
    3. Pre-shared key (PSK)
    4. Designated home DERP region
  - **Security model:** Capability-based — anyone possessing the `tc...` string can connect; treat it like a password/secret. Exchangeable manually, over chat, in URL fragments (`#invite=tc...`), QR codes, or DNS TXT records.
- **Userspace Execution:** Runs completely in userspace using an embedded **gVisor TCP/IP stack**. Requires **no root/admin privileges**, creates **no TUN interface**, and modifies **no OS routing tables or DNS settings**. Ideal for Steam Frame (`steamos` user, read-only rootfs).
- **NAT Traversal & DERP Bootstrap:**
  - Endpoints bootstrap through an encrypted **DERP (Designated Encrypted Relay for Packets)** server using the default public map (`https://tailcat.dev/derpmap.json`) or a self-hosted `cmd/derper` instance.
  - Between **native peers**, `magicsock` uses DERP as the side channel for `disco` probes and NAT hole-punching, upgrading seamlessly to a direct peer-to-peer **WireGuard UDP** tunnel whenever NAT permits (falling back to DERP otherwise).
- **Multi-Client Admission:** The Go library supports accepting multiple clients and exposes hooks such as `Server.AllowClient` (plus CLI flags) to control client admission dynamically. Note: GitHub issues in `tailscale/tailcat` highlight security considerations around open/unauthenticated listeners reachable over DERP if admission checks or PSK secrecy are lax.
- **DERP Rate Limits (CRITICAL):** Tailscale operates free public DERP relays at `tailcat.dev/derpmap.json`, explicitly **rate-limited**. Tailcat's own throughput-benchmark tooling explicitly avoids shared public DERP relays because running bulk transfers over them would *"mostly measure its rate limit while crowding out everyone else."*
- **Browser WebAssembly (`js/wasm`) Mode:**
  - Tailcat compiles to `js/wasm` (demonstrated live at `https://tailscale.github.io/tailcat/`, which interoperates with the native CLI for text/file transfer).
  - **Hard Browser Constraint:** Because browsers forbid raw UDP sockets, **browser-side Tailcat WASM cannot perform `magicsock` UDP hole-punching**. All browser Tailcat streams remain **strictly relayed over DERP via WebSockets/HTTPS**.

### 2.2 `tailscale/tailcatchat` — Official Static GitHub Pages + Tailcat WASM + WebRTC Blueprint
Source: `https://github.com/tailscale/tailcatchat`

Tailscale published `tailcatchat` as an open-source reference architecture for serverless browser-to-browser (and by extension browser-to-native) real-time media apps hosted on static sites like GitHub Pages:
- **Zero-build static frontend:** Plain HTML, CSS, and vanilla JS suitable for GitHub Pages.
- **Go WASM Bridge:** A small Go WASM module imports `github.com/tailscale/tailcat` and exposes E2E-encrypted streams directly to JavaScript.
- **Server-Blind Invite Mechanism:**
  - Host creates a room and shares `https://example.github.io/tailcatchat/#invite=tc…`.
  - Because the `tc...` secret lives strictly in the **URL fragment (`#...`)**, browsers **never transmit it in HTTP requests** to GitHub Pages.
  - When a joining peer opens the link, the page spins up a local Tailcat listener, adds the host as a peer, and transmits its own listener address back to the host over the initial encrypted Tailcat control stream (manual copy/paste fallback also supported).
- **Logical Port Multiplexing over Tailcat:**
  - Port `100`: Peer handshake
  - Port `101`: Text chat messages
  - Port `102`: File transfers (drag-and-drop, inline image previews)
  - Port `103`: Push-to-talk voice notes
- **WebRTC Escalation for Live Media (Key Pattern):**
  - Because browser Tailcat is DERP-relayed (rate-limited, higher latency, TCP-over-WSS), `tailcatchat` **does NOT send live voice/video/screen-share over Tailcat**.
  - Instead, it uses Tailcat's encrypted control stream solely as the **WebRTC signaling plane** to exchange SDP offers/answers and ICE candidates, opening direct **WebRTC DTLS-SRTP** connections for live voice, video meetings, and screen sharing.
  - Uses a public STUN server for direct path discovery. **Explicit limitation documented in `tailcatchat`:** it ships with **no built-in TURN server**, so live WebRTC media can fail behind strict corporate or symmetric NATs even while DERP-relayed Tailcat text/file streams remain connected.

### 2.3 `spullara/tailcat-rs` — Standalone Rust + WASM Implementation
Source: `https://github.com/spullara/tailcat-rs`

- Independent Rust implementation of Tailcat's WireGuard + NAT traversal + DERP userspace stack (no Tailscale account, control plane, daemon, or root required).
- Provides native Rust library/CLI (including built-in SSH/SFTP services), multi-language bindings (e.g., Swift/iOS), and a **`wasm32-unknown-unknown` target via `wasm-bindgen`** for browser integration (communicating over DERP wrapped in WebSockets).
- Listener loops support concurrent/asynchronous multi-stream connection acceptance, making it directly embeddable if the Steam Frame native VR app is written in Rust (avoiding a Go sidecar binary or `cgo` shared library).

### 2.4 Full Tailscale Primitives (`serve`, `funnel`, `tsnet`, Node Sharing, MagicDNS)

#### `tailscale cert`, MagicDNS & `*.ts.net` TLS
- Every tailnet gets a domain `<tailnet>.ts.net` (e.g., `tail12345.ts.net` or `yak-bebop.ts.net`).
- MagicDNS runs a local split-horizon resolver at `100.100.100.100`, resolving `<node>.<tailnet>.ts.net` to the node's `100.64.0.0/10` (RFC 6598 CGNAT) IP.
- Enabling **MagicDNS** + **HTTPS Certificates** in the Tailscale Admin Console lets nodes provision valid, publicly trusted **Let's Encrypt** TLS certificates via `tailscale cert <node>.<tailnet>.ts.net` (or automatically via `tailscale serve`, `tailscale funnel`, and `tsnet.Server.ListenTLS`).
- **Caveats:**
  - Machine hostnames (`<node>.<tailnet>.ts.net`) are logged in **public Certificate Transparency (CT) logs** when certs are issued.
  - Frequently destroying and recreating ephemeral nodes triggers **Let's Encrypt duplicate-certificate rate limits** over rolling windows. (Keep a stable node identity/state dir on the Frame rather than minting new machine names per lobby!)

#### `tailscale serve` vs. `tailscale funnel` (Compatibility with Frame's Userspace Mode)
- Both `tailscale serve` (private to tailnet) and `tailscale funnel` (public internet) run TLS-terminating HTTP/TCP reverse proxies inside `tailscaled` and **work under `--tun=userspace-networking`** because they proxy incoming overlay streams straight to local `127.0.0.1:<port>` listeners.
- **`tailscale funnel` hard constraints:**
  - **Allowed ports ONLY:** TCP **`443`**, **`8443`**, and **`10000`**. No arbitrary TCP ports, and **NO UDP** (rules out QUIC / WebTransport / raw WebRTC media through Funnel).
  - **Automatic TLS termination:** `tailscaled` terminates TLS by default; raw TCP pass-through requires `--tcp` or `--tls-terminated-tcp` (which disables HTTP path routing).
  - **Bandwidth caps:** Funnel traffic traverses Tailscale's edge/DERP relay infrastructure and is subject to **non-configurable bandwidth limits** — suitable for KB-sized WebRTC signaling / lobby JSON, **unsuitable for high-bitrate video streaming**.
- **Split-Horizon DNS with Funnel + MagicDNS:**
  - Public DNS (`1.1.1.1` / `8.8.8.8`) resolves `frame.<tailnet>.ts.net` → **Tailscale's public Funnel edge proxy IP** (public IPv4/IPv6).
  - MagicDNS (`100.100.100.100`) on devices *inside* the tailnet intercepts `frame.<tailnet>.ts.net` → returns Frame's private **`100.x.y.z`** WireGuard IP.
  - Benefit: Internal tailnet traffic stays directly on the WireGuard mesh (no hairpinning through Funnel), while external friends without Tailscale seamlessly reach the exact same `https://`/`wss://` URL via public Funnel edge nodes.

#### Tailscale Node Sharing
- Allows sharing a single node from Tailnet A with specific external Tailscale users (Tailnet B) without exposing Tailnet A's other devices.
- Shared nodes are **quarantined by default** (visible only to the recipient user, not the recipient's broader tailnet).
- **FQDN & Cert ownership:** The shared node retains the *owner's* MagicDNS name (`frame.<owner-tailnet>.ts.net`) and the owner's Let's Encrypt certificate validates cleanly in the recipient's browser.
- **Limitations:** Shared nodes have restrictions on exit-node/subnet-router features, and sharing a node running `--tun=userspace-networking` exposes **all loopback ports** unless restricted by owner ACLs.

#### Embedded `tsnet` (Go Package `tailscale.com/tsnet`)
- Embeds a completely separate, isolated userspace Tailscale node inside an application binary (no root, no TUN, no sharing of host `tailscaled` loopback ports).
- Supports `ListenTLS` (automatic `*.ts.net` Let's Encrypt cert) and `ListenFunnel`.
- **Difference from `tailcat`:** `tsnet` still requires a Tailscale account, tailnet, and auth key/login flow (control plane), whereas `tailcat` requires none.

---

## 3. Browser Security Constraints Deep Dive (GitHub Pages HTTPS ↔ Steam Frame)

### 3.1 Secure Contexts & Mixed Content
- GitHub Pages enforces `https://<user>.github.io/...`, satisfying the **Secure Context** requirement mandated by:
  - `navigator.mediaDevices.getUserMedia()` (microphone/voice)
  - `navigator.mediaDevices.getDisplayMedia()` (desktop/window video + audio)
  - WebXR Device API
  - WebTransport API
  - WebCrypto API (`crypto.subtle` for E2E signaling encryption)
- **Mixed Content blocks:** From an `https://` origin, connecting to `http://100.x.y.z`, `ws://100.x.y.z`, `http://<host>.local`, or `ws://<host>.local` is **blocked**.
- **Self-signed certs on `wss://`:** Browsers reject untrusted certificates on background `fetch()` and `WebSocket` upgrades without showing a click-through prompt (users would have to manually visit `https://<ip>:<port>` in a separate tab first — unacceptable UX).
- **Valid CA TLS:** `wss://<node>.<tailnet>.ts.net` using Tailscale's Let's Encrypt cert passes both Mixed Content and TLS validation cleanly.

### 3.2 Chromium Local Network Access (LNA) — 2025–2026 Rollout (Superseding PNA)
This is one of the most important browser security changes affecting `https://*.github.io` ↔ Tailscale architectures.

**Spec Evolution (PNA → LNA):**
- **Private Network Access (PNA / CORS-RFC1918)** originally required private servers to opt in via CORS preflight headers (`Access-Control-Request-Private-Network: true` / `Access-Control-Allow-Private-Network: true`). Google put server-side PNA preflights on hold because retrofitting headers into legacy routers/IoT/local daemons proved impractical.
- **Local Network Access (LNA)** replaced PNA with a **client-side user permission prompt** model restricted to secure (`https://`) contexts. Relying solely on `Access-Control-Allow-Private-Network: true` is deprecated/insufficient.

**Chromium Rollout Timeline (2025–2026):**
| Milestone | Date | Behavior |
|---|---|---|
| **Chrome 142** | Late 2025 | Broad LNA rollout for `fetch()` / XHR from public origins to local/private networks; shows user prompt (*"Look for and connect to any device on your local network"*). |
| **Chrome 145** | Early 2026 | Split LNA into two granular permissions: **`local-network`** (intranet / RFC 1918 / CGNAT) and **`loopback-network`** (`127.0.0.1`, `localhost`, `::1`; UI phrasing *"Access other apps and services on this device"*). |
| **Chrome 147** | **April 2026** | Extended LNA enforcement to **WebSockets (`ws://`/`wss://`)** and **WebTransport**. |
| **2026 (progressive)** | 2026 | LNA enforcement extending to **WebRTC** (gating public sites from probing local IP ICE candidates without user consent, affecting P2P tools like Microsoft eCDN). |
| **Chrome 156** | Mid–late 2026 | Temporary enterprise opt-out (`LocalNetworkAccessRestrictionsTemporaryOptOut`) scheduled for phase-out. |

**Chromium Address Space Classification & Tailscale `100.64.0.0/10`:**
- **Public:** Public internet IPs — includes **Tailscale Funnel public ingress IPs** and **public Tailcat DERP relays**.
- **Local:** RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), **RFC 6598 CGNAT (`100.64.0.0/10` — Tailscale `100.x.y.z` addresses)**, `.ts.net` (when resolved by MagicDNS to `100.64.x.x`), `.local`.
- **Loopback:** `127.0.0.0/8`, `::1`, `localhost`.

**Concrete Impact by Architecture:**
1. **`https://<user>.github.io` → `wss://frame.<tailnet>.ts.net` over Tailscale (`tailscale serve` / node sharing):**
   - MagicDNS resolves to `100.x.y.z` (**Local**). Crossing **Public → Local** triggers LNA!
   - **WebSocket Prompt Quirk:** Unlike `fetch()`, `new WebSocket(...)` has no `targetAddressSpace` option and historically fails to surface the interactive browser permission prompt cleanly, causing silent socket errors / `TypeError: Failed to fetch` style rejections unless the user already granted the site **Local network** permission (via Site Information sliders icon → *Access other devices on your local network* → Allow → Reload) OR the app triggers the prompt first with a CORS-enabled `fetch("https://frame.<tailnet>.ts.net/health")` inside a user click handler before opening `wss://`.
   - Dev/Enterprise controls (not usable for consumer friends): `chrome://flags/#local-network-access-check`, enterprise policies `LocalNetworkAccessAllowedForUrls`, `LocalNetworkAccessBlockedForUrls`, `LocalNetworkAccessRestrictionsTemporaryOptOut`.
2. **`https://<user>.github.io` → `wss://frame.<tailnet>.ts.net` over `tailscale funnel` (non-Tailscale friend):**
   - Public DNS resolves to Tailscale's **Public** edge IP. Crossing **Public → Public** triggers **NO LNA prompt**!
   - Note: For the *owner* or any friend who *does* have Tailscale active on that tailnet, MagicDNS split-horizon resolves the same hostname to `100.x.y.z` (Local), so the app should still include the pre-flight `fetch()` helper to handle both paths cleanly.
3. **`https://<user>.github.io` → `tailcat` WASM (or Nostr/MQTT public relays):**
   - Connects to public DERP / relay IPs over HTTPS/WSS (**Public → Public**) → **NO LNA prompt**.

### 3.3 WebRTC ICE Candidate Gathering, Tailscale `100.64.x.x`, and Chrome mDNS Obfuscation
| Browser State | ICE Host Candidate Output | Can Resolve Across Tailscale? |
|---|---|---|
| **Before / without `getUserMedia` permission** | Chrome replaces local/private interface IPs (including `100.64.0.0/10`) with random UUID mDNS names (e.g., `1f4712db-ea17-4bcf-a596-105139dfd8bf.local`). | **NO.** mDNS operates strictly over link-local multicast (`UDP 5353`), which does **not** route across Tailscale's L3 WireGuard mesh. |
| **After `getUserMedia` permission granted** | Chrome lifts mDNS masking and exposes raw host interface IPs (e.g., `192.168.x.x`, Windows Tailscale TUN `100.x.y.z`). | **Still fails with Frame's userspace Tailscale** (see below). |

**Overrides / Chrome Controls:**
- `chrome://flags/#enable-webrtc-hide-local-ips-with-mdns`
- `WebRtcIPHandlingPolicy` (extensions/policies)
- Enterprise `WebRtcLocalIpsAllowedUrls`

**Why WebRTC Media Should NOT Be Tunneled Over Tailscale Here:**
1. **Steam Frame has no `tailscale0` TUN interface:** Because Frame runs `tailscaled --tun=userspace-networking`, Frame's native WebRTC ICE stack cannot discover or bind a `100.x.y.z` socket at all.
2. **Double encryption & MTU penalty:** Even if both sides ran kernel TUN interfaces, wrapping DTLS-SRTP + SCTP inside WireGuard UDP encrypts every media packet twice and shrinks effective payload MTU (WireGuard overhead / 1280-byte Tailscale MTU vs ~1200-byte WebRTC SRTP packets, risking fragmentation).
3. **Redundant NAT traversal:** Tailscale (`magicsock` + STUN + DERP) and WebRTC (`ICE` + STUN + TURN) implement nearly identical UDP hole-punching mechanisms. Direct WebRTC ICE over standard UDP connects peer-to-peer on LAN and most consumer NATs with lower latency and zero VPN requirement for friends.

---

## 4. Transport Architecture Analysis & Disqualified Alternatives

### 4.1 Why WebRTC (`RTCPeerConnection`) Is the Required Media + Pose Transport
A single `RTCPeerConnection` per peer pair (full mesh for 2–4 peers = at most 3 peer connections per participant) natively handles all three workloads over one ICE/DTLS-secured UDP path:

1. **6DoF Avatar Pose Sync (30–90 Hz):**
   - Channel: `pc.createDataChannel("pose", { ordered: false, maxRetransmits: 0 })` (unreliable, unordered SCTP over DTLS/UDP).
   - Zero head-of-line blocking: dropped pose packets are silently skipped in favor of the next frame (~11–33 ms later).
   - Bandwidth: ~48–80 bytes/packet (head quat+pos, left/right hand quat+pos, sequence uint16, timestamp uint32) × 60–90 Hz ≈ **3–7.5 KB/s (~24–60 kbps)** per peer.
2. **Reliable Lobby & Control Events:**
   - Channel: `pc.createDataChannel("control", { ordered: true })` for join/leave, avatar metadata, screen-share state, mute flags.
3. **Real-Time Voice Chat:**
   - `getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })` → Opus `MediaStreamTrack` (~32–64 kbps per peer).
   - Browser handles acoustic echo cancellation (AEC), noise suppression (NS), automatic gain control (AGC), NetEQ jitter buffering, and packet-loss concealment (PLC) out of the box.
4. **Real-Time Desktop/Window Video + System Audio Streaming:**
   - `getDisplayMedia({ video: { frameRate: { ideal: 30, max: 60 } }, audio: true })` → H.264 / VP9 / AV1 video track + Opus audio track added dynamically to the existing `RTCPeerConnection` via SDP renegotiation (or pre-negotiated inactive transceivers to minimize renegotiation glitches).
   - Browser natively uses GPU hardware encoding (NVENC/QuickSync on Windows), adaptive bitrate / Google Congestion Control (GCC / TWCC), NACK/PLI keyframe recovery, and A/V lip sync.
   - *Browser note:* Chromium (Chrome/Edge) supports both tab audio and full Windows system audio in `getDisplayMedia`; Firefox has limited system-audio capture support.

**Full-Mesh Bandwidth Scaling (2–4 Friends):**
- Voice + 6DoF poses for 4 peers (3 outgoing connections each): ~3 × (64 + 60) kbps ≈ **~370 kbps** upstream per peer (negligible).
- 1 active 1080p30/60 screen share at 3–5 Mbps to 3 peers: **9–15 Mbps** upstream for the sharer (comfortable on modern cable/fiber).
- If all 4 peers share screens simultaneously: each uploads 3× stream (~9–15 Mbps) and Steam Frame decodes 3 concurrent hardware streams (must verify SM8650 V4L2 multi-instance decode headroom and Frame power/thermal budget).

### 4.2 Disqualified / Rejected Transport Alternatives (Detailed Evidence)

| Alternative | Capabilities | Exact Reasons Disqualified for Primary Media/Pose Transport |
|---|---|---|
| **WebTransport (HTTP/3 over QUIC)** | Baseline across Chrome, Edge, Firefox, Safari; 1-RTT/0-RTT handshake; reliable streams + unreliable datagrams with zero HoL blocking; native QUIC connection migration. | 1. **Strictly client→server:** Browsers cannot listen for incoming WebTransport or perform P2P ICE hole-punching. Requires a publicly reachable UDP/443 server. **Tailscale Funnel does NOT forward UDP**, and Frame's userspace `tailscaled` cannot cleanly forward raw inbound UDP.<br>2. **Zero built-in media stack:** Requires manually building capture → WebCodecs encode/decode (Opus/H.264) → packetization → jitter buffer → PLC → AEC → congestion control → A/V sync in JS/WASM.<br>3. Subject to Chrome 147+ LNA if aimed at `100.64.x.x`. |
| **Raw WebSockets (`wss://`) over Tailscale `serve` / `funnel`** | Trivial browser API; works cleanly through userspace `tailscaled` (`serve`/`funnel`) with valid `*.ts.net` certs. | 1. **TCP head-of-line (HoL) blocking:** A single lost packet stalls all subsequent 60–90 Hz poses and audio/video frames until TCP retransmission completes — fatal for real-time VR comfort and voice.<br>2. **No built-in media engine** (manual WebCodecs + AEC).<br>3. **`tailscale funnel` bandwidth caps** throttle HD video streaming.<br>*Retained ONLY as a signaling/lobby transport.* |
| **`tailcat` WASM for Media / Poses** | Zero-account E2E WireGuard + gVisor TCP over DERP in browser WASM (`github.com/tailscale/tailcat`). | 1. **Browser is relay-only over DERP WebSockets** (no raw UDP in browser → TCP HoL blocking + relay latency).<br>2. **Strict rate limits on public `tailcat.dev` DERP servers** (Tailscale explicitly warns against bulk bandwidth usage).<br>3. **No media engine** (Tailscale's own `tailcatchat` drops down to WebRTC for live voice/video/screen-share).<br>*Retained ONLY as a signaling/lobby transport.* |
| **Iroh (`n0-computer/iroh`)** | Excellent Rust P2P QUIC stack; compiles to `wasm32-unknown-unknown` via `wasm-bindgen`. | 1. **Browser WASM defaults to Relay-only mode** (WebSocket/HTTP upgrade through Iroh relays) due to lack of browser raw UDP.<br>2. Direct browser-to-native requires `iroh-webrtc-transport` (which wraps WebRTC `RTCDataChannel` anyway) or `web-transport-iroh` (client-server HTTP/3).<br>3. **Data streams only:** Does not expose WebRTC `MediaStream` tracks; still forces hand-rolled WebCodecs/AEC/jitter buffers. |
| **libp2p (`js-libp2p` / `rust-libp2p`)** | Supports WebRTC-Direct v2 (certhash deterministic SDP, avoiding deprecated SDP munging), Circuit Relay + WebRTC DataChannel hole-punching, and WebTransport (QUIC + WT + Noise = 3 RTT). | 1. **Binary byte streams only:** Noise-encrypted multiplexed streams do not integrate with browser `RTCPeerConnection` MediaStreams (audio/video/AEC/display capture).<br>2. WebRTC-Direct requires a publicly reachable server UDP port (not P2P behind NAT).<br>3. Heavy protocol/dependency complexity for a 2–4 friend private lobby. |
| **Media over QUIC (MoQ / `draft-ietf-moq-transport`)** | Pub/sub tracks & objects over WebTransport/QUIC; CDN-friendly relay fan-out (Cloudflare etc.) for sub-second broadcast scale. | 1. **Wrong topology:** Built for 1-to-thousands CDN-relayed broadcast, not serverless 2–4 peer P2P.<br>2. **Client-server relay dependency:** Requires always-on MoQ relay infrastructure.<br>3. **Evolving IETF draft** + requires manual WebCodecs/browser audio plumbing. |
| **Manual Copy-Paste / QR Compressed SDP** | Zero infrastructure; works completely offline/LAN. | 1. **Combinatorial UX collapse for 2–4 peers:** Full mesh needs $N(N-1)/2$ separate offer→answer round-trips (6 copy-paste cycles for 4 friends).<br>2. **No trickle ICE** (slow candidate gathering timeouts).<br>3. **Breaks dynamic renegotiation:** Starting/stopping desktop screen-share or reconnecting requires another manual copy-paste round-trip. |
| **Sharing Host `tailscaled` Node Directly Without ACL Hardening** | Zero extra daemon on Frame; reuses existing `frame.<tailnet>.ts.net`. | **Security disqualifier:** Frame's `--tun=userspace-networking` forwards inbound tailnet TCP connections to `127.0.0.1`, handing invited friends direct access to Steam DevTools (`:8080`), SteamVR `vrserver` (`:27062`), and unauthenticated Lepton ADB (`:5555`). |

---

## 5. Native WebRTC & Hardware Video Stack on Steam Frame (Linux aarch64)

### 5.1 Snapdragon 8 Gen 3 (SM8650) Linux Multimedia Architecture
- **Video Processing Unit (VPU):** Mainline Linux on SM8550/SM8650 transitions from the legacy `venus` driver to the rewritten **`iris` V4L2 Stateful Memory-to-Memory (M2M)** driver, exposing standard `/dev/video*` device nodes.
- **Supported HW Codecs:** H.264, HEVC (H.265), VP9, with AV1 iteratively integrated.
- **GPU / Rendering:** Adreno 750 runs **Vulkan 1.4** via Mesa **Turnip** (+ Zink for OpenGL-over-Vulkan). Mainline Vulkan Video queue support on Adreno lags behind V4L2 `iris`, making **V4L2 `iris` + DMA-BUF import into Vulkan/OpenXR** the mature zero-copy path.
- **Audio / DSP Watch-out:** On mainline Snapdragon Linux trees, Qualcomm Hexagon DSP blobs/routing can have quirks; verify SteamOS PipeWire echo-cancellation / headset mic-capture latency directly on Frame hardware.

### 5.2 Native WebRTC Library Comparison for ARM64 Linux

| Library | Language / Architecture | ARM64 Build & Runtime Footprint | Hardware Video Decode/Encode Integration (SM8650 V4L2 `iris`) | Built-in Audio/Media Pipeline | Notes & Trade-offs |
|---|---|---|---|---|---|
| **GStreamer `webrtcbin` (via `gstreamer-rs` or C++)** | C (`gst-plugins-bad` / `rswebrtc`) + idiomatic Rust bindings | Medium (reuses system/bundled GStreamer) | **Best.** Native `v4l2codecs` / `v4l2slcodec` / `gst-plugins-good` V4L2 elements (`v4l2h264dec`, `v4l2h265dec`, `v4l2h264enc`) pass DMA-BUF hardware surfaces zero-copy to RTP payloaders or Vulkan/OpenXR sinks without CPU RAM copies. | Full (`rtpjitterbuffer`, `opusenc`/`opusdec`, `webrtcdsp` AEC, dynamic pad negotiation) | Cleanest end-to-end solution when hardware video decoding on ARM64 Linux is a first-class requirement. Example pipeline pattern: `webrtcbin ! rtph264depay ! h264parse ! v4l2h264dec ! appsink` (or Vulkan/DMA-BUF sink). |
| **`str0m`** (`github.com/algesten/str0m`) | Pure Rust, **Sans-I/O** state machine | **Best** (tiny binary, zero C++ build, no Tokio/async runtime coupling, minimal CPU/RAM overhead) | **BYO media pipeline.** `str0m` handles ICE, DTLS, SRTP, RTCP (TWCC/NACK/PLI), and SCTP DataChannels purely as packet/byte state transitions; feed RTP frames to/from GStreamer `appsrc`/`appsink` or FFmpeg V4L2 M2M. | BYO (`opus` crate + jitter buffer) | Best pure-Rust networking core for a custom OpenXR/Vulkan VR engine; pairs cleanly with a lightweight GStreamer or V4L2 decode pipeline. |
| **`libdatachannel`** (`github.com/paullouisageneau/libdatachannel`, Rust `datachannel-rs`) | Lightweight C++17 (CMake) | **Excellent** (tiny footprint, easy ARM64 cross-compile) | **BYO media pipeline.** Delivers RTP/H.264/Opus packets via callbacks; requires custom FFI glue to V4L2/GStreamer/FFmpeg. | BYO | Best lightweight C++ alternative to `str0m`; supports both DataChannels and SRTP media tracks. |
| **`webrtc-rs`** | Pure Rust port of Go `pion/webrtc` | Moderate–Heavy (large Tokio async dependency tree, higher RAM/binary bloat) | **BYO media pipeline** (verbose sample/track APIs). | BYO | Generally outperformed and out-maintained by `str0m` on resource-constrained ARM64 targets. |
| **LiveKit `webrtc-sys` (Google `libwebrtc` / `libjingle`)** | C++ monolith with Rust FFI | **Worst.** Notoriously slow, fragile ARM64 Linux Cargo cross-compiles; huge RAM/disk build footprint. | **Rigid.** Internal Linux V4L2 hooks are hard to customize and do not trivially expose zero-copy DMA-BUF frames into an external Vulkan/OpenXR renderer. | **Best-in-class** (Google AEC3, NetEQ, GCC bandwidth estimation built in) | Avoid unless Google's internal AEC3/NetEQ cannot be matched by PipeWire/`webrtcdsp` and C++ build/copy overhead is acceptable. |

---

## 6. Serverless Signaling & NAT Traversal (Zero Perpetually Online Servers)

### 6.1 Ephemeral Signaling Options Compared

#### Option A: `tailcat` WASM (Browser) ↔ Native `tailcat` (Steam Frame) — The `tailcatchat` Pattern
- **Account / Infra requirements:** Zero Tailscale account; zero always-on server; zero friend installs. Uses Tailscale's free public DERP relays (`https://tailcat.dev/derpmap.json`) strictly during signaling.
- **Browser security:** Public-to-public WSS to DERP → **zero Mixed Content, zero Chrome LNA prompt**.
- **Flow:**
  1. Steam Frame native app starts an ephemeral Tailcat listener (`github.com/tailscale/tailcat` Go sidecar/c-shared lib OR `spullara/tailcat-rs` embedded in Rust).
  2. Generates invite link `https://<user>.github.io/<repo>/#invite=tc...` (URL fragment never leaks to GitHub Pages).
  3. 1–3 Windows friends click the link in Chrome/Edge; browser loads Tailcat WASM module, dials the Frame's `tc...` listener over DERP, authenticates, and exchanges WebRTC SDP offers/answers + trickle ICE candidates for the full 2–4 peer mesh.
  4. Once direct WebRTC peers connect, Tailcat stays idle (or handles dynamic renegotiation when someone toggles screen-sharing).
- **Trade-offs:** Larger initial browser download (WASM module — Go WASM is typically several MB compressed; `tailcat-rs` Rust WASM is much smaller); depends on `tailcat.dev` public DERP uptime (overrideable via custom derpmap if ever needed).

#### Option B1: Ephemeral `tailscale funnel` on Steam Frame (Host-Only Tailscale)
- **Account / Infra requirements:** Requires the host's Frame to have Tailscale + MagicDNS + HTTPS Certs + Funnel enabled in tailnet policy. **Friends need ZERO installs and ZERO accounts.**
- **Browser security:** Public DNS resolves `frame.<tailnet>.ts.net` to Tailscale's **public Funnel edge IP** → **zero Chrome LNA prompt** for external friends; valid Let's Encrypt cert → **zero Mixed Content**.
- **Flow:**
  1. When the VR app opens a lobby, it binds an ephemeral local WebSocket signaling server on `127.0.0.1:<port>` guarded by a random per-lobby secret token (256-bit).
  2. App invokes `~/.local/bin/tailscale funnel --bg --https=8443 http://127.0.0.1:<port>` (using allowed ports `443`, `8443`, or `10000`) and tears it down (`tailscale funnel --https=8443 off`) when the lobby closes!
  3. Invite URL: `https://<user>.github.io/<repo>/#host=frame.<tailnet>.ts.net:8443&token=<secret>`.
  4. Browser opens vanilla `new WebSocket("wss://frame.<tailnet>.ts.net:8443/signal")` (zero WASM payload, ~50 lines of JS), authenticates with `<secret>`, exchanges SDPs/ICE for all 2–4 peers, and upgrades to direct WebRTC.
- **Caveats:**
  - Only the host (or another Tailscale Funnel user) can host lobbies.
  - `frame.<tailnet>.ts.net` appears in public Certificate Transparency logs (already true once HTTPS certs are enabled).
  - For users *on* the host's own tailnet, MagicDNS split-horizon resolves `frame.<tailnet>.ts.net` to `100.x.y.z`, triggering Chrome's one-time LNA prompt — handle cleanly by calling `fetch("https://frame.<tailnet>.ts.net:8443/ping")` on click before `new WebSocket(...)`.

#### Option B2: Ephemeral `tailscale serve` or Embedded `tsnet` (Tailscale-Required)
- Friends install Tailscale on Windows + accept node share (or join tailnet).
- **Security requirement:** Must NOT expose Frame's main userspace `tailscaled` without ACL port tagging; alternatively embed an isolated `tsnet.Server` (`ListenTLS`) inside the Frame app so host loopback ports (`:8080`, `:27062`, `:5555`) are unreachable.
- **UX friction:** Friend install + account + node-share acceptance + Chrome LNA prompt for `100.64.0.0/10` on `wss://`.

#### Option C: Decentralized Public Relays (`trystero` / Nostr NIP-01 / MQTT-over-WSS)
- Source: `https://trystero.dev/`
- **Strategies supported by Trystero:**
  - **`@trystero-p2p/nostr` (default):** Connects to 5 public Nostr relays in parallel; relays only see SHA-256 hash of `(appId, roomId)`; payloads E2E-encrypted with **AES-256-GCM** (optional password derived via WebCrypto **PBKDF2-SHA256**).
  - **`@trystero-p2p/torrent`:** Public WebTorrent WebSocket trackers.
  - **`@trystero-p2p/mqtt`:** Public MQTT-over-WebSocket brokers (with redundancy) or custom broker.
  - Others: `@trystero-p2p/ipfs`, Firebase, Supabase, `@trystero-p2p/ws-relay`.
- **Native Steam Frame interop:** Because Trystero is a browser JS library, the native Frame app must speak the same wire format over WSS. Rather than tracking Trystero's internal JS protocol quirks, either:
  - Implement a tiny (~100-line) shared **Nostr NIP-01 ephemeral event (kind `20000`–`29999`) + AES-256-GCM** signaling protocol used identically by both the static GitHub Pages client and the native Rust/C++ Frame client over 3–5 public Nostr relays in parallel, OR
  - Match Trystero's open-source JSON+AES-GCM envelope over Nostr/MQTT.
- **Pros:** Zero Tailscale dependency, zero WASM bundle, zero Chrome LNA prompt, *any* peer (browser or Frame) can host a lobby.
- **Cons:** Relies on public third-party relay availability/rate-limiting (mitigated via 3–5 parallel relays).

### 6.2 Symmetric NAT & Zero-Server TURN Fallback (Cloudflare Realtime TURN)
Direct WebRTC ICE + public STUN (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`) succeeds across most consumer NATs (~80–85%), **but fails** when either peer is behind symmetric NAT / strict CGNAT (cellular hotspots, strict ISP/campus firewalls).

**Cloudflare Realtime TURN Specifications:**
- **Free Tier:** **1,000 GB (1 TB)/month** shared outbound egress across Cloudflare Realtime (TURN + SFU).
- **Overage:** **$0.05/GB** outbound egress; **ingress is free**.
- **Free STUN:** `stun:stun.cloudflare.com:3478` (unlimited).
- **Credential Generation API:**
  ```http
  POST https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
  Authorization: Bearer <TURN_KEY_API_TOKEN>
  Content-Type: application/json

  { "ttl": 14400 }
  ```
  Returns `{ "iceServers": [ ... ] }` suitable for direct injection into `new RTCPeerConnection({ iceServers })`.

**Zero-Backend Static Hosting Credential Pattern (Host-Minted TURN):**
- **Never** embed `TURN_KEY_API_TOKEN` in static GitHub Pages JS/HTML.
- Standard pattern uses a Cloudflare Worker (`wrangler secret put`) to mint short-lived credentials for static sites.
- **Zero-Worker Variant for This Project:** Because the native Steam Frame app runs privately on the host's headset whenever a lobby is open, store `TURN_KEY_ID` + `TURN_KEY_API_TOKEN` locally in Frame's user config (`0600`), let the Frame app call Cloudflare's REST endpoint once when creating a lobby (`ttl: 14400`), and send the temporary `iceServers` object to authenticated browser peers over the E2E-encrypted signaling channel!
- **Result:** 100% static GitHub Pages, zero Cloudflare Workers, zero always-on servers, zero leaked credentials, and 1 TB/month global anycast TURN fallback for symmetric NATs.

---

## 7. Concrete Reference Patterns & Code Snippets

### 7.1 Browser LNA-Safe Signaling Pre-Flight (When Targeting `*.ts.net`)
If a GitHub Pages app connects to `wss://frame.<tailnet>.ts.net:8443/signal` and the user might be on the tailnet (where MagicDNS resolves to `100.64.x.x` → Chrome 147+ LNA), trigger LNA cleanly via `fetch()` inside a click handler before opening `WebSocket`:

```javascript
async function connectSignaling(hostPort, roomToken) {
  // 1. Trigger Chrome LNA permission prompt cleanly via fetch() if MagicDNS resolves to 100.64.x.x
  //    (No prompt fires for non-tailnet Funnel users because public DNS resolves to a public IP.)
  const probe = await fetch(`https://${hostPort}/health`, {
    method: 'GET',
    mode: 'cors',
  });
  if (!probe.ok) throw new Error(`Signaling host unreachable: ${probe.status}`);

  // 2. Open WebSocket after LNA permission (if needed) is granted
  const ws = new WebSocket(`wss://${hostPort}/signal`);
  ws.addEventListener('open', () => {
    // Authenticate in-band rather than putting roomToken in URL query logs
    ws.send(JSON.stringify({ type: 'auth', token: roomToken }));
  });
  return ws;
}
```
*(Ensure the Frame's signaling HTTP server returns `Access-Control-Allow-Origin: https://<user>.github.io` on `/health`.)*

### 7.2 WebRTC PeerConnection Setup (Unreliable Poses + Voice + Screen Share)
```javascript
const pc = new RTCPeerConnection({
  iceServers: hostProvidedIceServers // e.g., stun.cloudflare.com:3478 + ephemeral Cloudflare TURN
});

// 1. Unreliable, unordered DataChannel for 30–90 Hz 6DoF poses (zero HoL blocking)
const poseChannel = pc.createDataChannel('pose', {
  ordered: false,
  maxRetransmits: 0,
});
poseChannel.binaryType = 'arraybuffer';

// 2. Reliable DataChannel for lobby state / UI events
const ctrlChannel = pc.createDataChannel('control', { ordered: true });

// 3. Voice chat (also lifts Chrome mDNS host-candidate obfuscation once granted)
const micStream = await navigator.mediaDevices.getUserMedia({
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  video: false,
});
for (const track of micStream.getTracks()) pc.addTrack(track, micStream);

// 4. Optional on-demand desktop/window video + system audio capture
async function startScreenShare() {
  const displayStream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30, max: 60 } },
    audio: true, // Chromium supports tab + system audio
  });
  // Prefer H.264/VP9 via transceiver.setCodecPreferences() to match Frame V4L2 iris HW decode
  for (const track of displayStream.getTracks()) pc.addTrack(track, displayStream);
}
```

### 7.3 Ephemeral `tailscale funnel` Lifecycle Commands on Steam Frame
```sh
# Start ephemeral public HTTPS/WSS tunnel ONLY while lobby is open (userspace tailscaled)
~/.local/bin/tailscale funnel --bg --https=8443 http://127.0.0.1:18443

# Verify active Funnel config
~/.local/bin/tailscale funnel status

# Tear down immediately when lobby closes
~/.local/bin/tailscale funnel --https=8443 off
```
*(Requires HTTPS Certificates + Funnel ACL nodeAttr enabled once in the Tailscale Admin Console.)*

---

## 8. Recommended Architecture Summary

| Tier | Signaling Plane | Media & 6DoF Data Plane | NAT Fallback | Best When |
|---|---|---|---|---|
| **Primary A (Zero-Account / Publishable)** | **Tailcat WASM ↔ Native Tailcat** (`tailcatchat` pattern, `#invite=tc...` URL fragment) | **WebRTC Full Mesh** (2–4 peers: Opus voice, H.264/VP9 `getDisplayMedia`, unreliable `RTCDataChannel` poses) | Public STUN + optional host-minted **Cloudflare Realtime TURN** (1 TB/mo free) | Anyone should be able to host a lobby with zero Tailscale account and zero friend installs |
| **Primary B (Simplest JS, Host-Hosted)** | **Ephemeral `tailscale funnel`** on Frame (`wss://frame.<tailnet>.ts.net:8443`, started/stopped per lobby) | Same **WebRTC Full Mesh** | Same STUN + host-minted **Cloudflare Realtime TURN** | The host's Steam Frame is always host; avoids WASM payload entirely; zero Chrome LNA prompt for friends |
| **Primary C (Zero Tailscale Dependency)** | **Nostr NIP-01 ephemeral events** over 3–5 public WSS relays with AES-256-GCM (`#room=<secret>`) | Same **WebRTC Full Mesh** | Same STUN + optional TURN | Want zero Tailscale involvement, tiny JS client, and browser-hosted lobbies without a headset present |
| **Native Frame WebRTC Engine** | — | **GStreamer `webrtcbin` (`gstreamer-rs`)** OR **`str0m` (Rust) + GStreamer/V4L2 `iris` HW decode** | Standard ICE/STUN/TURN | Minimizes CPU/battery on Snapdragon 8 Gen 3 by decoding desktop H.264/VP9 via V4L2 `iris` zero-copy into Vulkan/OpenXR |

---

## 9. Annotated Bibliography (External Sources Examined)

### External Repositories, Specifications & Documentation
4. **Tailscale Blog — Tailcat announcement (Aug 31, 2026):** `https://tailscale.com/blog/tailcat`
   - Confirmed "Tailcat" is an official Tailscale open-source tool/Go package ("Tailscale without Tailscale"), using WireGuard + `magicsock` + DERP in userspace without a control plane, accounts, or root.
5. **Tailscale Tailcat repository:** `https://github.com/tailscale/tailcat`
   - Confirmed ~140-char `tc...` base64-CBOR capability format (WireGuard pubkey, disco key, PSK, DERP region), embedded gVisor TCP/IP stack, `Server.AllowClient` admission hook, WASM support, and rate-limited public DERP warnings.
6. **Tailcat Browser WASM Demo & Default DERP Map:** `https://tailscale.github.io/tailcat/` | `https://tailcat.dev/` | `https://tailcat.dev/derpmap.json`
   - Confirmed browser WASM interoperability with CLI and DERP-only browser transport limitation (no raw UDP in browser).
7. **Tailscale Tailcatchat repository:** `https://github.com/tailscale/tailcatchat`
   - Proved the static GitHub Pages + Go WASM Tailcat bridge + `#invite=tc...` server-blind URL fragment + logical port multiplexing (`100` handshake, `101` text, `102` files, `103` voice notes) + WebRTC DTLS-SRTP media escalation pattern, including the explicit lack of built-in TURN fallback on strict NATs.
8. **Rust Tailcat implementation (`tailcat-rs`):** `https://github.com/spullara/tailcat-rs`
   - Confirmed standalone Rust + `wasm32-unknown-unknown` (`wasm-bindgen`) Tailcat implementation with concurrent async stream handling and DERP-over-WebSocket WASM support.
9. **Tailscale Docs (Userspace Networking, MagicDNS, HTTPS Certs, Node Sharing, Serve, Funnel):** `https://tailscale.com`
   - Confirmed `100.64.0.0/10` (RFC 6598 CGNAT), MagicDNS `100.100.100.100` split-horizon DNS vs Funnel public edge IP, Let's Encrypt CT log exposure & rate limits, Funnel strict TCP port restrictions (`443`, `8443`, `10000`) + non-configurable relay bandwidth caps, Node Sharing quarantine & owner FQDN retention, and `--tun=userspace-networking` SOCKS5/HTTP TCP proxy + raw UDP limitations.
10. **ChromeStatus / Chrome Developers / Chrome Enterprise Docs (Local Network Access & WebRTC mDNS):** `https://chromestatus.com/`, `https://developer.chrome.com/`, `https://chromeenterprise.google/`
    - Confirmed replacement of server-side PNA (`Access-Control-Allow-Private-Network`) by client-side LNA prompts: Chrome 142 (late 2025, `fetch`/XHR), Chrome 145 (`local-network` vs `loopback-network` split), Chrome 147 (April 2026, WebSockets & WebTransport), Chrome 156 (`LocalNetworkAccessRestrictionsTemporaryOptOut` phase-out), classification of `100.64.0.0/10` CGNAT as local space, WebSocket prompt quirks, and WebRTC mDNS `.local` masking behavior with vs. without `getUserMedia` permission (`chrome://flags/#enable-webrtc-hide-local-ips-with-mdns`, `WebRtcIPHandlingPolicy`, `LocalNetworkAccessAllowedForUrls`).
11. **WebRTC / WebTransport / Media over QUIC analyses (ForaSoft, Cloudflare, IETF `draft-ietf-moq-transport`):**
    - Confirmed WebTransport baseline cross-browser availability (including Safari), lack of built-in media/WebCodecs/AEC plumbing, client-server topology, and MoQ's CDN-relay pub/sub broadcast focus.
12. **Native Rust/C++ WebRTC & Linux ARM64 Snapdragon VPU sources:**
    - `str0m` (`https://github.com/algesten/str0m`): Sans-I/O pure-Rust WebRTC stack, minimal ARM64 overhead.
    - `libdatachannel` (`https://github.com/paullouisageneau/libdatachannel`): lightweight C++ WebRTC + media stack.
    - GStreamer `webrtcbin` (`freedesktop.org`) + FOSDEM / Qualcomm / Arch Linux Snapdragon 8 Gen 3 (`SM8650`) Linux multimedia reports: confirmed mainline transition from `venus` to V4L2 Stateful M2M `iris` driver (`/dev/video*`, H.264/HEVC/VP9/AV1), Mesa Turnip Vulkan 1.4, and zero-copy GStreamer `v4l2codecs` pipelines.
13. **Iroh & libp2p browser transport docs:** `https://www.iroh.computer/`, `iroh-webrtc-transport`, `web-transport-iroh`, `https://libp2p.io/`, `js-libp2p`, `rust-libp2p`
    - Confirmed Iroh browser WASM relay-only default and WebRTC-DataChannel wrapping, and libp2p WebRTC-Direct v2 (certhash, replacing deprecated SDP munging), Circuit Relay, and lack of WebRTC MediaStream audio/video abstractions.
14. **Trystero serverless WebRTC signaling:** `https://trystero.dev/`
    - Confirmed zero-server signaling strategies (`@trystero-p2p/nostr` default with 5 parallel relays, SHA-256 room hashing, AES-256-GCM + PBKDF2-SHA256; `@trystero-p2p/torrent`, `@trystero-p2p/mqtt`, `@trystero-p2p/ipfs`, `@trystero-p2p/ws-relay`).
15. **Cloudflare Realtime TURN & STUN:** `https://www.cloudflare.com/` (`stun:stun.cloudflare.com:3478`, `https://rtc.live.cloudflare.com/v1/turn/keys/<KEY_ID>/credentials/generate-ice-servers`)
    - Confirmed 1,000 GB (1 TB)/month free shared egress tier, $0.05/GB overage, free ingress, unlimited free STUN, and ephemeral credential API design.
