# P2P Networking, Tailscale/Tailcat, Serverless Signaling & GitHub Pages Research Report

*Research track 03 · Completed 2026-12-26 · See [README.md](README.md) for cross-report reconciliations.*

**Target setup:** Native Linux aarch64 VR app on **Valve Steam Frame** (Snapdragon 8 Gen 3 / Adreno 750 / SteamOS `holo`, user `steamos`, no root/sudo) ↔ **Windows web browser client** loaded from static **GitHub Pages (`https://`)**, supporting 2–4 friends with (a) 30–90 Hz 6DoF poses, (b) real-time voice chat, and (c) desktop/window video + audio streaming, with **zero perpetually online servers**.

---

## 1. Clarification: "Tailcat" Is Real — and Tailscale on Steam Frame

### 1.1 What `tailcat` actually is
**"Tailcat" is NOT a typo.** It is an official open-source CLI tool and Go library created by Tailscale, announced on **August 31, 2026** as *"Tailscale without Tailscale, by Tailscale"*:
- **Official repo & blog:** `https://github.com/tailscale/tailcat` | `https://tailscale.com/blog/tailcat`
- **What it does:** Acts like encrypted `netcat` over Tailscale's open-source data plane (**WireGuard + `magicsock` NAT traversal + DERP relays**) while **completely omitting Tailscale's control plane, user accounts, login flows, tailnets, IP allocation, and root/TUN privileges**.
- **Addressing:** A listener generates a ~140-character capability string (`tc...`, base64-encoded CBOR containing WireGuard pubkey, disco key, PSK, and DERP region) shared out-of-band (URL fragment, chat, QR). Anyone with the string can connect (treat as a secret). Supports multiple clients (e.g., via `Server.AllowClient` hook in Go).
- **Userspace-only:** Uses an embedded gVisor TCP/IP stack; requires **zero root/sudo** and touches no OS routing tables or `/dev/net/tun`.
- **Browser WebAssembly (WASM) support:** Tailcat compiles to `js/wasm` (official demo: `https://tailscale.github.io/tailcat/`).
- **Official browser+WebRTC companion (`tailscale/tailcatchat`):** `https://github.com/tailscale/tailcatchat` is a static, no-build HTML/JS app (GitHub Pages compatible!) using a small Go WASM bridge for Tailcat. It puts the invite address in the URL fragment (`#invite=tc...`, never sent to GitHub Pages), multiplexes control/chat streams over Tailcat, and **uses Tailcat's encrypted stream as the WebRTC signaling channel** to spin up direct WebRTC voice/video/screen-share!
- **Community Rust port:** `https://github.com/spullara/tailcat-rs` provides native Rust + `wasm32-unknown-unknown` WASM bindings wire-compatible with Tailcat's data plane/DERP.
- **CRITICAL browser limitation of Tailcat:** Browsers cannot open raw UDP sockets, so **Tailcat-in-WASM cannot hole-punch to direct WireGuard UDP** — all browser Tailcat traffic stays relayed over Tailscale's **free, rate-limited public DERP relays** (`https://tailcat.dev/derpmap.json`, or self-hosted `derper`) via WebSockets. Tailscale's own docs warn against bulk/throughput traffic over the shared DERP relays. **Conclusion:** Tailcat WASM is *ideal* for E2E-encrypted signaling & lobby control, and *not* for HD screen-share or 90 Hz poses — pair it with direct WebRTC media/DataChannels (the exact `tailcatchat` architecture).

### 1.2 How Tailscale is currently installed on Steam Frame (and critical gotchas)
From verified Steam Frame Tailscale installation notes:
- SteamOS rootfs is read-only and `steamos` has no root/sudo, so Tailscale runs as a static arm64 binary (`~/.local/share/tailscale/current/tailscaled`) via `systemd --user` (`tailscaled.service`, `Linger=yes`) with **`--tun=userspace-networking`** (socket at `$XDG_RUNTIME_DIR/tailscale/tailscaled.sock`, CLI wrapper `~/.local/bin/tailscale`).
- **Four major architectural implications of `--tun=userspace-networking` on Steam Frame:**
  1. **No kernel `tailscale0` TUN interface:** Native apps on the Frame **do not see a `100.x.y.z` network interface**. A native WebRTC ICE stack on the Frame will *not* gather a `100.x.y.z` host candidate.
  2. **No arbitrary raw UDP forwarding:** Userspace `tailscaled` forwards inbound tailnet **TCP** connections to Frame's loopback (`127.0.0.1`), and outbound requires explicit SOCKS5/HTTP proxy flags (not currently enabled in `tailscale-on-frame.sh`). Arbitrary raw UDP datagrams (WebRTC RTP/SCTP, QUIC/WebTransport) do **not** cleanly route through userspace-networking mode.
  3. **Severe loopback-port exposure warning if sharing the node:** Because userspace `tailscaled` forwards inbound tailnet connections to loopback, **anyone with access to the Frame node can reach loopback-only services**: Steam client DevTools (`:8080`, full Steam account control), SteamVR `vrserver` (`:27062`), Lepton ADB (`:5555`, unauthenticated Android shell), `sshd` (`:22`), `xrdp` (`:3389`). Never share the Frame's main `tailscaled` node with friends without locking it down via Tailscale ACL tags (e.g., `tag:frame:<app-port>` only) — or isolate the app in its own `tsnet` or `tailcat` instance!
  4. **`tailscale serve` and `tailscale funnel` DO work in userspace mode:** Both terminate TLS and reverse-proxy HTTP/HTTPS/WSS TCP traffic to a local loopback port (`127.0.0.1:<port>`) without needing root or `/dev/net/tun`.

### 1.3 Tailscale primitives compared for Steam Frame

| Primitive | Needs Tailscale account/tailnet? | Needs root / TUN on Frame? | Friend needs Tailscale? | Browser transport | Loopback leakage risk? |
|---|---|---|---|---|---|
| **`tailcat`** (embedded Go / `tailcat-rs` + WASM) | **No** | **No** | **No** | WASM over DERP (WSS) | **None** (app-isolated) |
| **`tailscale funnel`** (via Frame's `tailscaled`) | Yes (host only) | No (userspace ok) | **No** (public HTTPS) | Native `https://` / `wss://` (ports 443, 8443, 10000 only) | Low (only funneled port is public) |
| **`tailscale serve`** (via Frame's `tailscaled`) | Yes (host + friends via tailnet/node-share) | No (userspace ok) | **Yes** | Native `https://` / `wss://` (`*.ts.net`) | **High** unless ACL-tagged! |
| **`tsnet`** (embedded Go Tailscale node in app) | Yes (host + friends, or `tsnet` Funnel) | **No** | Optional (Yes for tailnet, No for Funnel) | Native `https://` / `wss://` (`ListenTLS`) | **None** (isolated node) |

---

## 2. Deep Dive: Browser Security Constraints (GitHub Pages HTTPS ↔ Steam Frame)

### 2.1 Secure Context, Mixed Content & TLS
- GitHub Pages serves `https://<user>.github.io/...` (a **secure context**, strictly required for `getUserMedia`, `getDisplayMedia`, WebXR, and WebTransport).
- Connecting from an `https://` page to `http://100.x.y.z` or `ws://100.x.y.z` is **hard-blocked as Mixed Content** in all modern browsers.
- Using a self-signed TLS cert on `wss://100.x.y.z` fails silently on WebSocket handshakes (browsers refuse to show cert warnings on background `wss://` requests).
- **What DOES pass Mixed Content & TLS:** `wss://<node>.<tailnet>.ts.net` backed by Tailscale's automatic Let's Encrypt certificate (`tailscale serve`, `tailscale funnel`, `tailscale cert`, or `tsnet.ListenTLS`). Note: enabling HTTPS certs publishes `<node>.<tailnet>.ts.net` to public Certificate Transparency logs, and tearing down/recreating nodes repeatedly can trip Let's Encrypt rate limits.

### 2.2 Tailscale Node Sharing + MagicDNS + `*.ts.net`
- If a Windows friend installs Tailscale (with their own free Tailscale account) and the host shares a node via **Node Sharing**, the shared node keeps the host's MagicDNS FQDN (`<node>.<tailnet>.ts.net`) and its valid Let's Encrypt `*.ts.net` certificate works in the friend's browser.
- Shared nodes are quarantined by default (only the invited user can reach the shared node, not their whole tailnet).
- **Gotcha:** Don't share the host's main `frame` userspace `tailscaled` without strict ACL port restrictions (see §1.2 loopback exposure).

### 2.3 Chromium Local Network Access (LNA) — Major 2025–2026 Change!
- Chrome **deprecated Private Network Access (PNA)** (the old server-side `Access-Control-Allow-Private-Network: true` CORS preflight design) and replaced it with **Local Network Access (LNA)** — a **client-side user permission prompt** model:
  - **Chrome 142 (late 2025):** Enforced LNA prompts on `fetch()` / XHR from public origins to local/private networks (*"Look for and connect to any device on your local network"*).
  - **Chrome 145:** Split into two granular permissions (`local-network` vs `loopback-network`).
  - **Chrome 147 (April 2026):** Extended LNA enforcement to **WebSockets (`wss://`) and WebTransport**. WebRTC local-network enforcement is also progressively rolling out.
- **Tailscale `100.64.0.0/10` (RFC 6598 CGNAT) IS classified as "local" by Chromium!**
- **Impact on `https://<user>.github.io` → `wss://frame.<tailnet>.ts.net`:**
  - **If friend is on Tailscale (`tailscale serve` or tailnet node-share):** MagicDNS resolves `frame.<tailnet>.ts.net` to `100.x.y.z` (local address space). Opening `wss://` from GitHub Pages (public address space) hits the LNA check. **Practical quirk:** raw `new WebSocket(...)` handshakes historically struggle to surface the interactive LNA permission dialog cleanly compared to `fetch()`. **Workaround:** perform a tiny CORS-enabled `fetch("https://frame.<tailnet>.ts.net/ping")` on a user click first to trigger the one-time *"Allow local network access"* prompt, then open `wss://`.
  - **If friend is NOT on Tailscale (`tailscale funnel`):** Public DNS resolves `frame.<tailnet>.ts.net` to Tailscale's **public Funnel ingress IP** (public address space → **no LNA prompt at all!**). Meanwhile, devices *on* your tailnet get split-horizon resolution via MagicDNS to `100.x.y.z` (one-time LNA prompt, avoids hairpinning through Funnel).
  - **If using `tailcat` WASM:** The browser connects over HTTPS/WSS to Tailscale's **public DERP servers** (`tailcat.dev/derpmap.json`) → public-to-public → **zero LNA prompt!**

### 2.4 WebRTC ICE over Tailscale (`100.x.y.z`) & Chrome mDNS Obfuscation
- **Without `getUserMedia` permission:** Chrome hides private/local interface IPs (including `100.64.0.0/10`) behind random UUID `*.local` **mDNS** host candidates. Because mDNS multicast (`UDP 5353`) does **not** route across Tailscale's L3 WireGuard overlay, `.local` candidates cannot resolve remote Tailscale peers.
- **With `getUserMedia` permission granted** (which this app requests for voice chat anyway): Chrome disables mDNS obfuscation and exposes raw host interface IPs, including a Windows client's `100.x.y.z` Tailscale interface.
- **Why Tailscale-as-WebRTC-underlay still doesn't help here:**
  1. On Steam Frame (`--tun=userspace-networking`), there is **no `tailscale0` interface**, so Frame's native WebRTC cannot gather or bind a `100.x.y.z` UDP host candidate.
  2. Even with kernel TUN on both ends, tunneling WebRTC (DTLS-SRTP + SCTP) inside WireGuard adds double encryption and MTU overhead (1280-byte WireGuard MTU) with no latency win over direct WebRTC ICE UDP hole-punching. Use **direct WebRTC ICE over standard UDP** (with STUN + optional TURN fallback), and reserve Tailscale/Tailcat for signaling/control.

---

## 3. Transport & Native Stack Comparison

### 3.1 Browser ↔ Native Transport Options

| Transport | 6DoF Poses (30–90 Hz) | Browser Voice + AEC | Browser Screen Share (Video + Sys Audio) | Browser P2P NAT Traversal | Works with Static GitHub Pages? | Verdict |
|---|---|---|---|---|---|---|
| **WebRTC (`RTCPeerConnection`)** | **Excellent** — unreliable, unordered `RTCDataChannel` (`ordered: false, maxRetransmits: 0`), ~1–2 ms stack overhead | **Excellent** — built-in Opus, AEC, noise suppression, AGC, NetEQ jitter buffer | **Excellent** — `getDisplayMedia()` feeds hardware H.264/VP9/AV1 + system audio straight into SRTP with adaptive bitrate/congestion control | **Yes** (ICE + STUN; TURN fallback for ~15–20% strict NATs) | **Yes** (needs lightweight signaling) | **Clear winner** |
| **WebTransport (HTTP/3 QUIC)** | **Good** — unreliable QUIC datagrams, no HoL blocking | **Poor (DIY)** — no media engine; must hand-build WebCodecs + Opus + jitter buffer + AEC | **Poor (DIY)** — must hand-build WebCodecs capture/encode/packetize/congestion control | **No** — strictly client→server UDP/443; cannot hole-punch P2P; Tailscale Funnel does **not** carry UDP | Only if Frame has public UDP/443 (port-forwarded) or a relay server | **Not suitable** |
| **Raw WebSocket (`wss://`) over Tailscale/Funnel** | **Poor** — TCP head-of-line blocking causes latency spikes on any packet loss | **Poor (DIY)** — TCP HoL + manual WebCodecs/PCM | **Poor (DIY)** — TCP stalls, manual WebCodecs, Funnel bandwidth caps | Relayed (Funnel) or Tailscale WireGuard (`serve`) | **Yes** (with `funnel`/`serve`) | **Signaling / lobby RPC only** |
| **Tailcat WASM** | **Poor** — browser is forced onto rate-limited public DERP over WebSocket/TCP | **Poor** — rate-limited DERP + DIY media | **Unsuitable** — violates public DERP rate limits | Relayed via DERP in browser | **Yes** (GitHub Pages + WASM) | **Signaling / lobby control only** |
| **Iroh (`n0-computer/iroh`)** | Good native↔native; browser WASM is **relay-only** unless using `iroh-webrtc-transport` | **Poor (DIY)** — data streams only, no MediaStream | **Poor (DIY)** — data streams only | Relay-only in WASM (or wraps WebRTC DataChannel) | Yes (via Iroh relays) | **Wrong layer** (adds complexity without media) |
| **libp2p (`js-libp2p` / `rust-libp2p`)** | Okay via WebRTC DataChannel | **Poor (DIY)** — byte streams only; doesn't expose WebRTC MediaStreams | **Poor (DIY)** — byte streams only | WebRTC-Direct v2 (needs public server) or Circuit Relay | Yes (via public circuit relays) | **Overkill & lacks media** |
| **Media over QUIC (MoQ)** | Possible via datagrams | Evolving draft; requires WebCodecs | Built for CDN-relayed 1-to-many broadcast, requires WebCodecs | Client→relay server only | Needs MoQ relay infra | **Wrong topology** (CDN broadcast, not 2–4 peer P2P) |

**How the 3 workloads map cleanly onto a single WebRTC `RTCPeerConnection` per peer (full mesh for 2–4 peers = max 3 connections per peer):**
- **6DoF avatar poses (30–90 Hz):** Unreliable, unordered binary `RTCDataChannel` (`{ ordered: false, maxRetransmits: 0 }`) carrying compact ~40–80 byte pose structs (head + left/right hand transforms + timestamp/seq). ~3–7 KB/s per peer. *(Report 06 packs head + eye gaze + blink down to 19 B/pkt + 52 B/pkt optional face blendshapes.)*
- **Reliable lobby/state events** (join/leave, avatar config, screen-share toggle): Separate reliable `RTCDataChannel` (`{ ordered: true }`).
- **Voice chat:** Standard WebRTC Opus `MediaStreamTrack` (browser handles AEC/NS/AGC automatically; ~32–64 kbps per peer).
- **Desktop/window video + audio:** `navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30..60 }, audio: true })` added as an H.264/VP9/AV1 video track + Opus audio track on the existing `RTCPeerConnection` (renegotiated dynamically only when screen share starts/stops).

### 3.2 Native WebRTC Libraries for Steam Frame (Linux aarch64, Snapdragon 8 Gen 3)

> **Cross-report reconciliation — Steam Frame hardware verification ([05-steam-frame-window-share-and-codecs.md](05-steam-frame-window-share-and-codecs.md) §2.1):** While GStreamer `webrtcbin` is generally a strong Linux ARM64 option, hardware verification on Steam Frame shows stock GStreamer (`1.24.2`) `v4l2h264dec` **SIGSEGVs (exit 139)** after frame 1 (and lacks `pipewiresrc`), and stock `ffmpeg` (`n7.0`) `h264_v4l2m2m` / `hevc_v4l2m2m` encode also SIGSEGVs on `iris_encoder`. Therefore, prefer **`str0m` (Rust)** or **`libdatachannel` (C++/Rust)** paired with **direct Qualcomm `iris` V4L2 mplane ioctls** (proven in `framecorder/src/encoder.rs` & `moonlight-xr-steam-frame`) + DMABUF ↔ Vulkan import.

Steam Frame runs **SteamOS aarch64 (`holo`) on Qualcomm Snapdragon 8 Gen 3 / Adreno 750 / Mesa Turnip**. Mainline Linux hardware video decode/encode on SM8650 uses the **V4L2 stateful M2M `iris` driver** (`/dev/video*` — H.264, HEVC, VP9, AV1 decode; H.264/HEVC encode only), rather than desktop VA-API/NVDEC.

| Library (Lang) | ARM64 Build / Footprint | Hardware Video Decode/Encode on Frame (V4L2 `iris` / Vulkan) | Voice (AEC / Jitter Buffer) | Best Fit |
|---|---|---|---|---|
| **GStreamer `webrtcbin` via `gstreamer-rs` (or C++)** | Medium (uses system/bundled GStreamer) | **Generally good, but broken stock on Frame** — stock GStreamer 1.24.2 `v4l2h264dec` **SIGSEGVs** on Frame (see callout above & Report 05) | Good (`rtpjitterbuffer`, `opusdec`/`opusenc`; rely on PipeWire/OS AEC or GStreamer `webrtcdsp`) | Only if shipping a custom-patched GStreamer build; otherwise avoid on Frame |
| **`str0m` (Pure Rust, Sans-I/O)** | **Tiny / cleanest** (zero C++ build, async-runtime agnostic) | **BYO media pipeline** — wire RTP packets straight to/from **direct V4L2 mplane `iris`** (see `framecorder/src/encoder.rs`) + DMABUF→Vulkan | BYO (`opus` crate + simple jitter buffer; `str0m` handles TWCC/NACK/PLI/RTCP) | **Best if VR app is Rust and you want full control over networking + minimal deps + working `iris` HW video** |
| **`libdatachannel` (C++ / `datachannel-rs`)** | **Small & fast** (CMake C++, easy ARM64 cross-compile) | **BYO media pipeline** — gives raw RTP/H.264 frames via callbacks; wire straight to **direct V4L2 mplane `iris`** | BYO (Opus + jitter buffer) | **Best C/C++ lightweight alternative to `str0m`** |
| **`webrtc-rs` (Pure Rust)** | Heavy (large Tokio dep tree, higher RAM/CPU) | BYO media pipeline | BYO | Generally superseded by `str0m` for embedded/ARM64 |
| **LiveKit `webrtc-sys` (`libwebrtc` C++)** | **Very heavy** (huge binary, painful ARM64 Linux builds) | Rigid — `libwebrtc` doesn't trivially expose zero-copy V4L2 DMA-BUF frames into a custom OpenXR/Vulkan renderer | **Best-in-class** (Google AEC3 + NetEQ + GCC BWE built in) | Only if you need Google's built-in AEC3/NetEQ and accept C++ bloat + CPU/upload frame copy |

---

## 4. Zero-Perpetually-Online-Server Signaling Options (GitHub Pages Compatible)

| Option | Friend Installs Tailscale? | Host Needs Tailscale Account? | Chrome LNA Prompt? | Works for 2–4 Peer Mesh? | External Infra Dependency | Browser Payload / Complexity |
|---|---|---|---|---|---|---|
| **A. Tailcat WASM ↔ Native Tailcat** (`tailcatchat` pattern) | **No** | **No** | **No** (public DERP) | **Yes** (Frame runs ephemeral Tailcat server accepting 2–4 clients & relaying SDPs) | Tailscale public DERP (`tailcat.dev/derpmap.json`) | Medium (~few MB WASM; smaller with `tailcat-rs`) |
| **B1. Ephemeral `tailscale funnel` on Frame** | **No** | Yes (host's Frame) | **No** (public Funnel IP for non-tailnet friends) | **Yes** (Frame runs ephemeral WSS signaling server while lobby is open) | Tailscale Funnel (ports 443/8443/10000) | **Tiny** (vanilla JS `WebSocket`, ~50 lines) |
| **B2. Ephemeral `tailscale serve` / `tsnet` (tailnet-only)** | **Yes** (+ node share) | Yes (host + friends) | **Yes** (one-time prompt for `100.64.0.0/10`) | **Yes** | Tailscale coordination + DERP | **Tiny** (vanilla JS `WebSocket`) |
| **C. Serverless Public Relays (`trystero` / Nostr NIP-01 / MQTT-over-WSS)** | **No** | **No** | **No** | **Yes** (native pub/sub room with AES-256-GCM) | Public Nostr relays or MQTT brokers (use 3–5 in parallel for redundancy) | **Tiny** (~10 KB JS; ~100 lines Rust/C++ Nostr/MQTT client on Frame) |
| **D. Copy-Paste / QR Compressed SDP** | **No** | **No** | **No** | **Painful** ($N(N-1)/2$ round-trips + breaks on screen-share renegotiation) | **None** (100% airgapped/offline) | Tiny, but terrible UX |

### The Symmetric-NAT / TURN Reality Check (When Friends Don't Use Tailscale)
- Public STUN (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`) gets direct P2P WebRTC through **~80–85%** of home/consumer networks, but **fails** when either peer is behind symmetric NAT / strict CGNAT (mobile hotspots, restrictive university/office Wi-Fi). Notably, `tailscale/tailcatchat` itself documents that without TURN, WebRTC media fails on strict NATs even though Tailcat DERP chat stays up.
- **Zero-Always-On-Server TURN Solution (Host-Minted Ephemeral Cloudflare Realtime TURN):**
  - Cloudflare Realtime TURN offers **1,000 GB (1 TB)/month free egress** (and free unlimited `stun.cloudflare.com:3478`).
  - Normally a static site would need a Cloudflare Worker to hide `TURN_KEY_API_TOKEN`. **Better trick here:** because the Steam Frame native app is *already* running privately on the host's headset whenever a lobby is open, **the Steam Frame app itself** calls `POST https://rtc.live.cloudflare.com/v1/turn/keys/<KEY_ID>/credentials/generate-ice-servers` once per lobby (e.g., `ttl: 14400`), and hands the temporary, short-lived TURN credentials to authenticated browser peers over the E2E-encrypted signaling channel!
  - Result: **100% static GitHub Pages, zero Cloudflare Workers, zero always-on servers, zero leaked API keys, and global anycast TURN fallback** whenever symmetric NAT strikes.

---

## 5. Concrete Recommended Architectures

### Path 1 (Recommended Default): Tailscale-Optional — Zero Friend Installs, Static GitHub Pages
**Best UX:** Friend just opens a link in Chrome/Edge/Firefox on Windows, allows mic + screen share, and joins the VR lobby in seconds.

```text
Steam Frame (Native VR App, no root)                 Windows Browser (https://<user>.github.io/app/)
────────────────────────────────────                 ───────────────────────────────────────────────
1. Lobby opened -> Ephemeral signaling listener:
   • Choice 1a (zero-account, Tailscale-native):
     Embedded Tailcat server -> invite URL:
     https://<user>.github.io/app/#invite=tc...  ──► Browser loads Tailcat WASM, connects via DERP
   • Choice 1b (simplest JS, no WASM):
     `tailscale funnel 443 -> 127.0.0.1:<port>`  ──► Browser opens vanilla `wss://frame.<tailnet>.ts.net`
     with random lobby token in `#room=<token>`      (Funnel stops automatically when lobby closes!)
   • Choice 1c (zero Tailscale dependency):
     Nostr NIP-01 ephemeral events (3-5 relays)  ──► Browser connects via `trystero` / Nostr WSS
     with E2E AES-256-GCM key in `#room=<key>`

2. Over encrypted signaling channel:
   • Lobby roster (2–4 peers) + WebRTC SDP offers/answers + trickle ICE candidates
   • Frame optionally mints & distributes 4-hour Cloudflare Realtime TURN credentials (1 TB/mo free)

3. Direct P2P WebRTC full mesh (max 3 PeerConnections per peer for 4 friends):
   • MediaStream Audio (Opus, browser AEC)     ◄═══► Native WebRTC (`str0m` or `libdatachannel`)
   • MediaStream Video (getDisplayMedia H.264) ◄═══► Direct Frame V4L2 `iris` HW decode -> OpenXR texture
   • Unreliable DataChannel (30–90 Hz poses)   ◄═══► Compact binary pose packets (~5 KB/s/peer)
   • Reliable DataChannel (lobby/UI events)    ◄═══► JSON/CBOR control messages
```

**Between 1a (`tailcat`), 1b (`tailscale funnel`), and 1c (Nostr):**
- Pick **1b (`tailscale funnel`)** if the host is always on a Steam Frame and wants the **smallest, simplest implementation** (zero WASM bundle, plain `WebSocket`, instant signaling, Funnel starts/stops with the lobby, zero Chrome LNA prompt for friends).
- Pick **1a (`tailcat`)** if you want the app to be **publishable/usable by anyone without a Tailscale account**, following Tailscale's exact `tailcatchat` blueprint.
- Pick **1c (Nostr relays / `trystero`)** if you want **zero Tailscale dependency AND zero WASM bundle**, and want any browser friend to be able to host a lobby even without a Steam Frame present.

### Path 2 (Alternative): Tailscale-First / Strictly Private Tailnet
Use this only if all 2–4 friends already use Tailscale (or are willing to install it) and you want Tailscale ACL identity/auth gating the signaling endpoint:
- **Do NOT** reuse Frame's host `--tun=userspace-networking` daemon without locking it down via Tailscale ACL tags (otherwise friends get access to Steam DevTools `:8080`, `vrserver :27062`, ADB `:5555`). Better: embed an isolated **`tsnet`** node inside the Frame VR app (`tsnet.Server.ListenTLS`) with a narrow ACL tag, or lock the host node's ACLs strictly to the signaling port.
- Browser hits `fetch("https://<node>.<tailnet>.ts.net/ping")` first to trigger Chrome's one-time LNA permission prompt (`100.64.0.0/10`), then opens `wss://` for signaling, then establishes **direct WebRTC** for media + 6DoF poses (do not try to tunnel WebRTC media through userspace Tailscale).

---

## 6. Key Pitfalls & Assumptions to Confirm with the User

### Pitfalls to watch out for
1. **Frame loopback exposure on shared Tailscale nodes:** Sharing the host's existing userspace `tailscaled` node on a Steam Frame exposes `:8080` (Steam DevTools), `:27062` (SteamVR), and `:5555` (ADB) unless restricted via Tailscale ACLs or isolated via `tsnet`/`tailcat`.
2. **Tailcat WASM is DERP-relayed only:** Never pump 60 fps screen share or 90 Hz poses over Tailcat WASM — use Tailcat strictly for signaling/control, and WebRTC for real-time media/poses.
3. **Chrome 147+ LNA breaks silent `wss://*.ts.net`:** If using private `tailscale serve` (resolving to `100.x.y.z`), gate the WebSocket behind a user-initiated `fetch()` to cleanly prompt for Chrome's `local-network` permission.
4. **H.264 profile & screen-share codec matching:** Windows Chrome `getDisplayMedia()` defaults to VP8/VP9/AV1 or H.264 Constrained Baseline depending on SDP; negotiate **H.264** explicitly in SDP so Snapdragon 8 Gen 3's V4L2 `iris` hardware decoder/encoder handles both directions with minimal latency and battery drain (and verify `iris` V4L2 capabilities in Probe 4 — see [05-steam-frame-window-share-and-codecs.md](05-steam-frame-window-share-and-codecs.md)).
5. **Browser tab throttling & `getDisplayMedia` quirks:** Windows Chrome throttles `requestAnimationFrame` / timers in background tabs, and `getDisplayMedia` system audio capture works best on Chromium (Edge/Chrome) with "Share tab/system audio" checked (Firefox has limited system-audio screen capture).
6. **Funnel port & bandwidth caps:** `tailscale funnel` only allows TCP ports `443`, `8443`, `10000` and relays through Tailscale edge — totally fine for KB-sized WebRTC signaling, never for raw video.
7. **Full-mesh ceiling:** Full-mesh WebRTC scales effortlessly to **2–4 friends** (each peer uploads 1 voice stream + at most 1 active screen share × 3 peers). Beyond ~5–6 simultaneous video publishers, you'd need an SFU (which conflicts with the zero-server goal).

### Assumptions to confirm with the user
1. **Who hosts lobbies?** Is a Steam Frame always the host (making ephemeral `tailscale funnel` super clean), or should any friend/other Steam Frame user be able to host without a Tailscale account (favoring `tailcat` or Nostr)?
2. **Friend friction budget:** Are friends okay installing Tailscale (and accepting a node share + Chrome LNA prompt), or must it be pure "click GitHub Pages link in Chrome/Edge"?
3. **Native VR app stack/language:** Is the Steam Frame native app planned in **Rust**, **C++**, **Godot/OpenXR**, or **Unity**? (Directly determines `str0m` vs `libdatachannel` vs Godot WebRTC plugin.)
4. **Symmetric NAT / TURN requirement:** Do friends ever play from mobile hotspots / CGNAT / university Wi-Fi where STUN-only WebRTC fails? If yes, confirm whether host-minted free **Cloudflare Realtime TURN** (1 TB/mo free, zero always-on server) is acceptable.
5. **Simultaneous screen shares:** Will only 1 person share their desktop at a time (e.g., co-op/watch-together), or all 4 simultaneously (affects upload bandwidth and Frame V4L2 multi-instance hardware decode budget)?

---

## 7. Sources & References

### External URLs
- Tailcat official announcement (Aug 31, 2026): `https://tailscale.com/blog/tailcat`
- Tailcat repo & Go library: `https://github.com/tailscale/tailcat`
- Tailcat browser WASM demo & default DERP map: `https://tailscale.github.io/tailcat/` | `https://tailcat.dev/` (`https://tailcat.dev/derpmap.json`)
- Tailscale `tailcatchat` (static GitHub Pages + Tailcat WASM + WebRTC voice/video/screen-share reference): `https://github.com/tailscale/tailcatchat`
- Rust Tailcat implementation (native + WASM): `https://github.com/spullara/tailcat-rs`
- Trystero serverless WebRTC signaling (Nostr / BitTorrent / MQTT): `https://trystero.dev/`
- `str0m` Sans-I/O Rust WebRTC library: `https://github.com/algesten/str0m`
- `libdatachannel` C++ WebRTC library: `https://github.com/paullouisageneau/libdatachannel`
- Iroh P2P QUIC (and WASM/WebRTC/WebTransport notes): `https://www.iroh.computer/`
- Cloudflare Realtime TURN API & free STUN: `stun:stun.cloudflare.com:3478` | `https://rtc.live.cloudflare.com/v1/turn/keys/<KEY_ID>/credentials/generate-ice-servers`
- Chrome Local Network Access (LNA) rollout (Chrome 142/145/147, superseding PNA, covering `100.64.0.0/10` and WebSockets): `https://chromestatus.com/` & Chrome Developer / Enterprise policy docs (`LocalNetworkAccessAllowedForUrls`)
