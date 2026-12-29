# Rust Lobby Bridge — Clean-Sheet v2 Backbone Plan

> **Legacy bridge (2026-12-29).** This plan is of `bridge/` (protocol v2), kept as an alternative during the
> transition. For the strict forwarder-only bridge see [MINIMAL-BRIDGE-PLAN.md](MINIMAL-BRIDGE-PLAN.md).

*Created: 2026-12-27. Redesigned as clean-sheet v2: 2026-12-28 (dropped Node wire compatibility; incorporated ACP ecosystem research, streaming STT protocol research, MacBook/Windows endpoint audit, and live Windows 11 hardware probes).*

*Companion to [IDEAS.md](IDEAS.md) (`IDEA-02`), [2026-12-28-idea02-windows-probes.md](probes/2026-12-28-idea02-windows-probes.md), [AGENT-WORLD.md](AGENT-WORLD.md), [AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md), [ACP-AGENT-UI.md](ACP-AGENT-UI.md), [SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md), [FRAME-PARITY-PLAN.md](FRAME-PARITY-PLAN.md), [protocol/world.md](../protocol/world.md), and [protocol/agent-ui.md](../protocol/agent-ui.md).*

This document defines the **clean-sheet v2 architecture** for `vr-lobby-bridge`: a single cross-platform Rust binary (plus a thin Windows GUI tray launcher `vr-lobby-bridge-tray.exe`) that replaces the deprecated, removed Node.js `tools/lobby-bridge/` package and provides a durable, standards-based backbone for VR client control, hosted & remote ACP coding agents, streaming speech-to-text, cross-machine video forwarding, and unprivileged self-updates.

---

## 1. Vision, Clean-Sheet Principles & Non-Goals

### No Backwards Compatibility — Clean Cutover
The Node.js bridge in `tools/lobby-bridge/` (including its custom `/page` v1 JSON frames, custom JSON-muxed `acp-relay`, custom `stt-relay`, `config.json`, and `VRLobbyHelper` `bridge.json` / `--from-helper` launch glue) was built rapidly to prove feasibility. **Zero backwards compatibility is required.** Everyone installs the new Rust binary and completely retires `tools/lobby-bridge/` in a single coordinated cutover (`bridge/` + `web/` + `frame/`).

### Single Rust Binary, Two First-Class Roles
1. **VR Node (`vr-lobby-bridge tray` / `serve`, plus Windows `vr-lobby-bridge-tray.exe`):**
   - Runs in **user space** on the VR PC (Windows/Linux) or Steam Frame inside the interactive desktop session (zero Session 0 isolation, zero UAC).
   - Serves `/v2/page` (VR clients), `/v1/listen` (streaming STT), `/v2/video/*` (video forwarding), and `/mcp` (`rmcp` Streamable HTTP).
   - Owns authoritative `UiState` / `UiRuntime` / per-turn Keep/Undo snapshots, runs local stdio ACP agents **or** dials outbound to one or more remote `endpoint` hosts, and supervises out-of-process `vr-lobby-moonlight`.
2. **Remote Endpoint (`vr-lobby-bridge endpoint`, plus `service install` and optional macOS menu-bar tray):**
   - Runs on a **MacBook, Linux workstation, or dedicated compute host (`IDEA-20`)** as **one binary, one `config.toml`, one port (`47820`), and one `launchd` / `systemd --user` service** installed outside any git checkout (`~/.local/bin/vr-lobby-bridge`).
   - Forwards local ACP agents, streaming/batch STT, and optional future video streams to the VR Node (and Steam Frame) with **zero hardcoded DHCP IPs** (mDNS/Bonjour `_vr-lobby._tcp.local.` + Tailscale MagicDNS + optional `rustls` TLS).

### Reuse Standards & Crates Before Inventing (`IDEA-18`)
- **ACP & Remote Multiplexing:** Adopt official **`agent-client-protocol 5.10.0`** (`process`, `stdio`) + **`agent-client-protocol-http 5.10.0`** (`client`, `server`) + **`rmcp 3.17.0`** + **`yamux 0.14.1`**.
  - *Why not an off-the-shelf Rust remote ACP relay?* None exists today that serves multiple stdio agents with reverse MCP tunneling across current real coding agents:
    - `sacp` / `sacp-proxy` are deprecated and merged into `agent-client-protocol` 5.x.
    - `storytold/craft-libs` (`craft-agent`, `craft-ai-core`) is **not ACP** (invokes CLIs directly against a local MCP panel).
    - Community relays (`acp-ws-bridge`, `acp-bridge`, `opencode-acp-bridge`, `acpx`, `acp-cli`) are narrow single-purpose shims without auth, multi-agent serving, or reverse MCP tunneling.
    - `agent-client-protocol-polyfill` (`McpOverAcpPolyfill::http()`) **cannot be relied on alone today**: it enforces stateless **MCP `2026-07-28`** (rejecting older MCP revisions with `-32022`), rejects stdio-only MCP agents like `pi-acp` (`mcpCapabilities.http == false`), and caps responses at `1 MiB` (`MAX_TERMINAL_BYTES`).
- **Speech-to-Text (STT):** Adopt standard **Deepgram Streaming WebSocket (`WS /v1/listen`)** as our single canonical streaming wire protocol, paired with 4 standard upstream adapters (**Deepgram**, **OpenAI Realtime**, **OpenAI Batch**, and **Wyoming** via `wyoming 0.2.1`). Keep ML inference out of the default bridge binary; offer an optional out-of-process **`vr-lobby-stt`** sidecar (`parakeet-rs` / `sherpa-onnx 2.0.4`) exposing `/v1/listen` + `/v1/audio/transcriptions`.
- **Video Forwarding:** Keep **`vr-lobby-moonlight`** (`sidecars/moonlight/`, GPL-3.0-or-later) strictly out-of-process over Windows Named Pipe / Unix socket, feeding **`str0m 0.26.0`** ICE-Lite loopback WebRTC (primary) + optional WebCodecs binary WS fallback.

### Hard Security & Hygiene Invariants
- **Zero GPL-3.0 linkage inside MIT `bridge/`** (`cargo-deny` enforced per `IDEA-04`).
- **Zero secrets in config files, `launchd` plists, CLI argv, or log files:** store credentials in OS Keychain / Windows Credential Manager (`keyring 4.2.0`), `0600` secret files, or env vars. Pairing tokens are **never** written to logs — displayed only via interactive TTY `vr-lobby-bridge pair` or tray **Copy Pairing Link**.
- **Fail-closed ACP permissions & asking-mode enforcement:** unknown `rawInput` fields, unrecognized modes, and remote local-disk edits always prompt the player in VR.
- **Safe defaults:** VR Node binds `127.0.0.1` by default; `endpoint` refuses non-loopback binds without mandatory Bearer auth (and refuses `Origin` headers on `/mcp`).

### Non-Goals
- **No Node bridge wire/config backwards compatibility** (no mixed Rust↔Node `acp-relay`, no legacy `/page` v1, no `config.json` migration layer, no `bridge.json` helper launching).
- **No embedded JS runtime** (`--stt-module` is permanently dropped).
- **No ML runtime DLLs/C++ toolchains inside default `vr-lobby-bridge`** (keeps binary tiny and `IDEA-05` updates fast).
- **No full OS agent sandboxing in M0–M3 v1** — per-provider `sandbox` hooks are reserved for `IDEA-19` (`strands-agents/box` on Linux/macOS/WSL2, restricted token/AppContainer on Windows).
- **No P2P room wire changes** — `protocol/world.md` and `protocol/schema.json` stay untouched.

---

## 2. Clean-Sheet Review of Experimental Conflicts & Communication Seams

Reviewing `tools/lobby-bridge/`, the MacBook ↔ Windows live setup, and `web/` exposed 12 conflicting or ad-hoc experimental designs. Each is replaced cleanly in v2:

| # | Experimental Node Wart / Conflict | Clean-Sheet v2 Backbone Resolution |
|---|---|---|
| **1** | **Unversioned monolithic `/page` JSON union** duplicated by hand across `protocol.js`, `agentLink.ts`, `agentChat.ts`, and `frame/` | Versioned **`/v2/page`** with explicit `hello` / `welcome` handshake (`protocol_version: 2`, `client_kind`, negotiated `capabilities`), domain-namespaced messages (`world`, `acp`, `ui`, `video`, `sys`), and **generated schema + TS types** from `vr-lobby-bridge-proto` → `protocol/bridge-v2.schema.json`. |
| **2** | **Base64 WAV stuffed into `/page` JSON** & STT tightly coupled to AI agent prompts | Dedicated binary **`WS /v1/listen`** (Deepgram streaming protocol) completely decoupled from `/v2/page`; `web/` routes live partials & finals via `SpeechTarget` (`IDEA-12`), tagging agent voice prompts `source: "voice"` on `/v2/page`. |
| **3** | **Conflicting `VRLobbyHelper` bridge launcher** (`desktop-agent.ps1` `bridge.json`, `--from-helper`, `helperBridge.ts`, `ConvertTo-WinArgument` dual copy) vs. always-on tray app | **Retire helper-launched bridges completely.** Drop `link-helper`, `unlink-helper`, `--from-helper`, `bridge.json`, `helperBridge.ts`, and `ConvertTo-WinArgument` sync. `vr-lobby-bridge` owns its own user-space lifecycle (`HKCU\Run`, tray icon, single-instance mutex, self-update). `desktop-agent.ps1` remains only as a temporary Windows mouse/shelf/mic-game shim until `IDEA-01` replaces it. |
| **4** | **Custom Node `acp-relay` JSON mux** + **two separate Mac `launchd` services** running straight out of a dev git checkout | Single **`vr-lobby-bridge endpoint`** daemon (`GET /info`, `WS /bridge` via `yamux 0.14`, standard `/agents/{id}/acp` via `AcpHttpServer`, `/v1/listen` + `/v1/audio/transcriptions` STT), installed outside git via `vr-lobby-bridge service install`. |
| **5** | **Disk-edited `ui/`** forcing `syncTree`, `pathMap`, `fs.watch`, `1s` stat poll, `sync_flush`, `O_NOFOLLOW`, and read-only seed hacks | **Pure MCP `ui_*` tools** (`ui_get_guide`, `ui_list_recipes`, `ui_get_recipe`, `ui_get_panel`, `ui_put_widget`, `ui_delete_widget`, `ui_put_layout`, `ui_screenshot`) owned atomically on the VR Node with per-turn Keep/Undo snapshots. Zero `syncTree`, zero `pathMap`, zero `fs.watch`, zero disk auto-allow needed to build VR panels! |
| **6** | **Tangling external MCP agents, REST `Script`, 4-slot ACP, and `say` `reply: true` overload** | Unified session/conversation model (`convo_id`, `provider_id`, per-conversation `UiState`), cleanly separating `convo_message` from `room_caption` and isolating external MCP callers in `external_agents`. |
| **7** | **17 bespoke REST `/api/*` routes duplicating MCP** | Replace with a single generic `POST /v2/world/op/{op}` + `POST /v2/asset` (plus `vr-lobby-bridge run-example <file.json>` driving `/mcp` directly). |
| **8** | **Brittle raw `OPENCODE_CONFIG_CONTENT` overrides** + **Windows `symlink_file` `ERROR_PRIVILEGE_NOT_HELD (1314)`** (silently failing when Developer Mode is off) | First-class **`[[agents.extra_mcp]]` merging** inside `isolation.rs` (attaches local endpoint MCP servers like a local T3 Code MCP server cleanly alongside bridge-enforced `permission: {"*": "ask"}`), Windows **`std::fs::hard_link`** auth sharing (Probe 1 A7 verified unprivileged live sync, atomic copy cross-volume fallback), and clean `launchd` `PATH` / binary discovery. |
| **9** | **Plaintext secrets in JSON configs, `launchd` plists, and startup logs** | Mandatory OS Keychain / Windows Credential Manager (`keyring 4.2.0`) or `0600` `secret_file` / env refs, plus a hard **never-log-tokens** invariant. |
| **10** | **Hardcoded DHCP LAN IPs scattered across configs & plists** | Bind `0.0.0.0` / named interface (`en0`) / auto Tailnet IP with **mDNS/Bonjour (`_vr-lobby._tcp.local.`)** + Tailscale MagicDNS + optional `rustls` TLS. |
| **11** | **Unbounded multi-slot ACP memory** (`MAX_OPEN = 4`, never idle-evicted) | Configurable **slot idle TTL** (`slot_idle_timeout_min = 30`) that parks idle background ACP processes to session storage while preserving history & UI panel, resuming transparently on next turn. |
| **12** | **Undocumented Claude Desktop handoff** (`~/.claude/sessions/<pid>.json` + `cmd /c start`) | Isolated opt-in adapter behind `[features].claude_desktop_handoff = false`, cleanly detachable as `IDEA-07` matures. |

---

## 3. Workspace Layout, Binaries & Audited Crate Stack

### 3.1 Binaries & CLI Surface

- **`vr-lobby-bridge`** (standard **console** subsystem on Windows so `--stdio`, `mcp-stdio`, `pair`, `endpoint`, and `stt-check` have clean redirected stdin/stdout pipes without `AttachConsole` breakage).
- **`vr-lobby-bridge-tray.exe`** (Windows-only thin sibling binary compiled with `#![windows_subsystem = "windows"]`, sharing `vr_lobby_bridge` library code — launched by `HKCU\...\Run` and shortcuts for **zero console window flash**).
- **`vr-lobby-moonlight`** (standalone GPL-3.0-or-later executable from `sidecars/moonlight/`, supervised out-of-process with its own `LICENSE.moonlight`).

```text
vr-lobby-bridge
  tray [--mode node|endpoint]   Run with system tray / macOS menu-bar UI (Windows default via vr-lobby-bridge-tray.exe)
  serve [flags]                 Run headless VR Node (/v2/page, /v1/listen, /v2/video/*, /mcp, optional --stdio)
  endpoint [flags]              Run unified remote endpoint (MacBook / Linux / IDEA-20: /info, /bridge, /agents/{id}/acp, /v1/listen)
  mcp-stdio --url <url>         Built-in rmcp stdio <-> Streamable HTTP proxy (for stdio-only agents like pi-acp)
  service <install|uninstall|status|restart>
                                Manage single user-level launchd / systemd --user / HKCU\Run autostart entry
  pair [--new-token]            Print pairing link / token to interactive TTY ONLY (never written to logs)
  config <init|check|path|edit> Seed, validate, locate, or open config.toml in the user's default editor
  providers <list|add|remove|test|default>
                                Manage local and remote ACP/endpoint providers in config.toml
  stt-check <url|cmd> <wav>     Probe streaming (/v1/listen, /v1/realtime, wyoming) or batch STT target
  video <list|info|pair|apps|start|stop|status>
                                Manage Moonlight / forwarded video sources
  run-example <file.json>       Execute an Agent World example against /mcp
  update [--check]              Verify & install signed GitHub Release update (bridge-v<semver>, .old swap on Win)
```

*(Removed Node-era commands/flags: `link-helper`, `unlink-helper`, `--from-helper`, `acp-relay`, `stt-relay`, `--stt-module`.)*

### 3.2 Standalone Cargo Workspace (`bridge/`)

Matches `sidecars/moonlight/` (`edition = "2024"`, `resolver = "3"`, independent of `frame/`'s Linux/Vulkan/PipeWire/OpenAL deps and `panic = "abort"` profile). Path dependency on `frame/crates/proto` pulls pure-Rust `WORLD_MAX_*` constants with zero OS/media deps.

```text
bridge/
  Cargo.toml                         # [workspace] members = ["crates/*"]
  Cargo.lock
  crates/
    agent-ui/                        # vr-lobby-agent-ui (pure Rust: serde, serde_json, indexmap)
      src/{lib,schema,compose,format}.rs
      tests/vectors.rs               # All 284 vectors from ../../../protocol/agent-ui-vectors.json
    bridge-proto/                    # vr-lobby-bridge-proto (pure Rust + ../../../frame/crates/proto)
      src/{lib,v2_page,discovery,stt,video}.rs
      src/bin/export_schema.rs       # Emits protocol/bridge-v2.schema.json + TS definitions
    updater/                         # vr-lobby-updater (shared with frame/crates/update)
      src/{lib,verify,tar_install,win_swap}.rs
    vr-lobby-bridge/                 # Library + console CLI bin + Windows GUI tray launcher bin
      assets/                        # Compiled via include_str!
        agents.json                  # 8 catalog entries (opencode, claude, codex, pi, cursor, copilot, qwen, antigravity)
        seed/{AGENTS.md,recipes/*.md}
      src/
        lib.rs
        main.rs                      # clap CLI dispatch; stderr/rotating log (NEVER logs secrets)
        bin/tray_win.rs              # #![cfg_attr(windows, windows_subsystem = "windows")] calling run_tray()
        config.rs                    # config.toml (comment-preserving, hot-reload, node + endpoint schemas)
        config_store.rs              # Thin atomic-write + toml_edit adapter seam (IDEA-18)
        secrets.rs                   # keyring 4.2 (CredMan/Keychain/Secret Service) + DPAPI + 0600 secret_file + env
        security.rs                  # pairing token, constant-time compare, Host/Origin/TLS/Bearer guards
        discovery.rs                 # mDNS/Bonjour (_vr-lobby._tcp.local.) advertise + browse
        service.rs                   # `service install|uninstall|status|restart` (launchd, systemd --user, HKCU\Run)
        hub.rs                       # BridgeHub actor: sessions, external agents, chat(200), RequestQueue(50), EventRing(500)
        page_link.rs                 # /v2/page WS actor (hello/welcome handshake, domain routing, 4401/4409)
        http.rs                      # axum 0.8 router + optional tokio-rustls
        assets.rs                    # MIME sniffer, bounded local reader, remote path-upload refusal
        tray/
          mod.rs                     # TrayController <-> Tokio channels, status badges, node & endpoint menus
          win32.rs                   # Pure Win32 hidden HWND, tray-icon + muda, WM_QUERYENDSESSION, AssocQueryStringW, CreateMutexW
          macos.rs                   # Menu-bar tray (tray-icon + muda) for Mac endpoint/tray mode
          linux.rs                   # Optional tray / XDG autostart helper
        endpoint/
          mod.rs                     # EndpointServer: single-port GET /info, WS /bridge, /agents/{id}/acp, /v1/listen
          yamux_mux.rs               # yamux 0.14 over WS: Stream 0 ACP ByteStreams + Reverse Streams 1..N MCP HTTP/TCP
          acp_http.rs                # Standard agent-client-protocol-http AcpHttpServer mount (~20 LOC)
          resolver.rs                # Resilient agent binary discovery (PATH + configurable search globs)
        mcp/
          mod.rs                     # rmcp 3.17 server, ?acp=<nonce> & Bearer auth, 32-session LRU
          room_tools.rs              # 17 world_*/rules_*/lobby_* tools
          ui_tools.rs                # Hosted-only pure-MCP ui_* authoring tools + ui_screenshot
          stdio_proxy.rs             # `mcp-stdio` subcommand (rmcp stdio <-> Streamable HTTP)
        stt/
          mod.rs                     # SttRouter: exposes WS /v1/listen + POST /v1/audio/transcriptions
          adapters/
            deepgram.rs              # WS /v1/listen passthrough
            openai_realtime.rs       # WS /v1/realtime?intent=transcription (ga|beta|vllm + 16->24kHz resample)
            openai_batch.rs          # POST /v1/audio/transcriptions (buffers PCM16 <=30s -> WAV on Finalize)
            wyoming.rs               # wyoming 0.2.1 Sans-I/O TCP client
            cmd.rs                   # Legacy --stt-cmd escape hatch (0700 tempdir, 0600 WAV, RAII)
          check.rs                   # `stt-check` subcommand
        acp/
          mod.rs
          transport.rs               # Generic AsyncRead+AsyncWrite AcpTransport (LocalStdio | YamuxBridge | RemoteHttpWs)
          host.rs                    # AcpHost over agent-client-protocol 5.10 + lenient raw session/update layer
          catalog.rs                 # Embedded agents.json (8 entries) + custom command resolution
          argv.rs                    # Shell-free command splitter preserving Windows backslashes
          launch.rs                  # POSIX setpgid/-pid; Windows Job Objects + safe .cmd quoting
          modes.rs                   # SessionModes (modes + configOptions), asking-mode enforcement
          options.rs                 # SessionOptions (model + effort/thought_level selectors)
          isolation.rs               # OpenCode isolation + Windows hard_link auth + first-class extra_mcp merge
          permissions.rs             # Fail-closed rawInput classifier, readDirs (projectDirs), McpToolRecognizer
          session_store.rs           # .session.<id>.json persistence
          desktop.rs                 # Optional feature-flagged Claude Desktop handoff adapter
          text.rs                    # clean_line, clean_text, char-boundary-safe clip
        ui/
          mod.rs                     # UiHost: atomic per-conversation store (no fs.watch / no syncTree)
          runtime.rs                 # state.json atomic persistence, UTC deadline timers, whitelisted actions
          changes.rs                 # Per-turn snapshot Keep/Undo store
        hosted.rs                    # Multi-slot HostedCoordinator (MAX_OPEN=4 + slot_idle_timeout_min)
        host_commands.rs             # Voice-only host commands (triggered only when source == "voice")
        video/
          mod.rs                     # VideoForwarder actor: sources registry, consumer fan-out, stats
          moonlight_supervisor.rs    # Out-of-process vr-lobby-moonlight (Job Object/pgid, Named Pipe/Unix sock)
          h264.rs                    # Multi-slice AU framing (first_mb_in_slice==0), SPS/PPS cache, select_h264_pt
          webrtc_out.rs              # str0m 0.26 ICE-Lite loopback (+ Phase 2 remote fan-out) + PLI
          ws_webcodecs.rs            # Optional /v2/video/ws binary fallback
        update.rs                    # CLI/tray wrapper around vr-lobby-updater
      tests/
        fixtures/acp_mock_agent.rs   # Native Rust mock ACP agent
        *.rs                         # Clean-sheet v2 unit & integration suites
```

### 3.3 Audited Crate Stack (`2026-12-28`) & `IDEA-18` Reuse Notes

| Concern | Crate(s) (verified) | License | Role / Notes |
|---|---|---|---|
| ACP SDK & Remote HTTP/WS | **`agent-client-protocol 5.10.0`** (`process`, `stdio`), **`agent-client-protocol-http 5.10.0`** (`client`, `server`) | Apache-2.0 | Official runtime, `ByteStreams`, `AcpHttpServer` + `HttpClient`. (Ignore superseded `agent-client-protocol-tokio` and deprecated `sacp`.) |
| MCP SDK | **`rmcp 3.17.0`** (`server`, `client`, `macros`, `transport-streamable-http-*`, `transport-io`, `transport-async-rw`, `tower`) | Apache-2.0 | Official Rust MCP SDK powering `/mcp`, `mcp-stdio`, and pure-MCP `ui_*` tools. |
| Stream Multiplexing | **`yamux 0.14.1`** | MIT OR Apache-2.0 | Multiplexes ACP `ByteStreams` + reverse MCP HTTP/TCP streams over 1 outbound WS (`/bridge`) with flow control & zero base64 JSON overhead. |
| Streaming STT Protocol | **`wyoming 0.2.1`** | MIT / Apache-2.0 | Lightweight pure-Rust Sans-I/O Wyoming client; Deepgram `/v1/listen` & OpenAI `/v1/realtime` are ~100–150 LOC each over `tokio-tungstenite` (no heavy SDK crates needed). |
| WebRTC Video | **`str0m 0.26.0`** (`rust-crypto`) | MIT OR Apache-2.0 | Matches `frame/crates/net`; ICE-Lite loopback verified with Chrome `159` (Probe 3). |
| HTTP / WS / TLS | `axum 0.8.9`, `hyper 1`, `tower-http`, `tokio-tungstenite`, `reqwest` (`rustls-tls`), `tokio-rustls` | MIT / Apache-2.0 | Pure-Rust TLS everywhere; zero OpenSSL. |
| System Tray & Menu | **`tray-icon 0.29.0`** + **`muda 0.22.3`** (+ `open 5.4.5` non-Win) | MIT OR Apache-2.0 | Pure-Win32 hidden `HWND` loop verified in Probe 1 A1 — **zero `winit`**. |
| Discovery | `mdns-sd` | MIT OR Apache-2.0 | Pure-Rust mDNS/Bonjour (`_vr-lobby._tcp.local.`) eliminating hardcoded DHCP IPs. |
| Config & Schema Gen | `toml_edit 0.25`, `serde 1`, `serde_json 1`, `indexmap 2`, `schemars` (+ `ts-rs` or JSON-Schema→TS) | MIT / Apache-2.0 | Comment-preserving `config.toml`; single-source-of-truth v2 protocol schema & TS bindings. |
| Secrets | **`keyring 4.2.0`** | MIT OR Apache-2.0 | Windows Credential Manager, macOS Keychain, Linux Secret Service (Probe 1 A8 verified zero-UAC CredMan/DPAPI). |
| OS / Update / CLI | `windows-sys 0.59+` (incl. `Win32_Graphics_Gdi`), `libc 0.2`, `self_update 1.4.0`, `ed25519-dalek`, `sha2`, `subtle`, `clap 4`, `tracing` | MIT / Apache-2.0 | `vr-lobby-updater` shared with `frame/crates/update`. |

*`storytold/craft-libs` (`IDEA-18`) audit:* `craft-atomic` passed Windows 11 NTFS tests in Probe 1 A4, but `craft-libs` is currently Git-only with 278 crates in one monorepo (cold Cargo git clones take several minutes), and `craft-agent`/`craft-ai-core` are unrelated to ACP. Keep atomic saves and `toml_edit` behind the tiny `config_store.rs` seam so CI builds stay fast until `craft-libs` publishes to crates.io.

---

## 4. Core Architecture, User-Space Tray App & Unified Remote Endpoint

### 4.1 Single-Owner Tokio Actor Topology

```text
  ┌──────────────────────────┐  TrayCmd / TrayStatus (PostMessageW / CFRunLoop wakeup)
  │ TrayController (OS Main) │◄────────────────────────────────────────────────────┐
  │ - Win32 HWND (no winit)  │                                                     │
  │ - macOS menu-bar mode    │                                                     ▼
  │ - Single-instance mutex  │                                      ┌──────────────────────────┐
  └──────────────────────────┘                                      │        BridgeHub         │
                                                                    │ - external & hosted info │
  ┌──────────────────────────┐     mpsc + oneshot                   │ - chat(200) / RequestQ   │
  │ /v2/page   /mcp  /v2/*   │─────────────────────────────────────►│ - EventRing(500)         │
  │ /v1/listen /bridge       │                                      └───┬──────────┬─────────┬─┘
  │ /agents/{id}/acp (axum)  │                                          │          │         │
  └───────────┬──────────────┘                              PCM16 WS    │  ACP/UI  │  H.264  │
              ▼                                                         ▼          ▼         ▼
  ┌──────────────────────────┐   ┌─────────────────────┐  ┌──────────────────┐  ┌───────────────────────┐
  │   PageLink / Endpoint    │   │      SttRouter      │  │ HostedCoordinator│  │    VideoForwarder     │
  │ - /v2/page WS handshake  │   │ - /v1/listen canon  │  │ - <=4 ACP slots  │  │ - Moonlight Job/Pipe  │
  │ - yamux mux + AcpHttpSrv │   │ - 4 std adapters    │  │ - idle park TTL  │  │ - multi-slice H.264   │
  └──────────────────────────┘   └─────────────────────┘  │ - pure MCP ui_*  │  │ - str0m + WebCodecs   │
                                                          └──────────────────┘  └───────────────────────┘
```

- Zero locks held across `.await`; every actor owns its state and communicates over bounded channels.
- Config directories stay standard via `directories::BaseDirs` (NOT `ProjectDirs`): `%APPDATA%\vr-lobby-bridge` (Windows), `~/Library/Application Support/vr-lobby-bridge` (macOS), `$XDG_CONFIG_HOME/vr-lobby-bridge` (Linux).

### 4.2 User-Space Tray App (`Windows Primary, macOS/Linux Parity`)
Running inside the interactive user session (zero elevation / zero UAC) avoids **Windows Session 0 Isolation**, giving native access to `%USERPROFILE%`, `%APPDATA%`, `%LOCALAPPDATA%`, `PATH`, SSH keys, Credential Manager / DPAPI, GUI text editors, tray notifications, optional desktop handoff, and unprivileged `%LOCALAPPDATA%` self-updates.

- **Pure Win32 shell (`src/tray/win32.rs`):** `tray-icon 0.29` + `muda 0.22` on a hidden `HWND` (`CreateWindowExW`, `GetMessageW`/`DispatchMessageW`, **zero `winit`**, Probe 1 A1 verified). Handles `WM_QUERYENDSESSION`/`WM_ENDSESSION` to reap ACP & Moonlight Job Objects and flush `UiState` before logoff/shutdown.
- **Single-instance guard:** `CreateMutexW("Local\\vr-lobby-bridge-<sha256(config_dir)>")` on Windows (Probe 1 A2 verified); `flock` lockfile on Unix. Duplicate launch signals the active instance and exits `0`.
- **Menu layout & icon badges** (`idle`, `paired`, `working`, `waiting-permission`, `video-active`, `error`):
  1. Status line (disabled header: role, bind, connected clients / active slots / streams)
  2. **Open Config File** — seeds commented `config.toml` if absent; on Windows queries Win32 **`AssocQueryStringW(ASSOCF_NONE, ASSOCSTR_EXECUTABLE, ".toml", "open", ...)`** (Probe 1 A4 verified — honors per-user Windows 11 `UserChoice` handlers such as Zed/VS Code, unlike empty `cmd /c assoc .toml`), falling back to **`notepad.exe <path>`** when unassociated. Uses `open` on macOS and `xdg-open` on Linux.
  3. **Reload Config** — validates `config.toml` with dotted-key errors, hot-reloads safe sections (`providers`, `agents`, `stt`, `projects`, `video.sources`, `features`, `origins`) without dropping live `/v2/page` or `/bridge` connections when bind/port are unchanged, retains last-good config on error, and surfaces native notifications.
  4. **Copy Pairing Link / Copy Endpoint URL** (never logs tokens).
  5. **Open Logs** (bounded rotating log directory).
  6. **Endpoints / Video Sources ▸** (discovered mDNS endpoints + Moonlight sources, live `res @ fps`, Start/Stop/Pair).
  7. **Check for Updates** (`vr-lobby-updater`, `IDEA-05`).
  8. **Start at Login** (`CheckMenuItem` toggling `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` `"%LOCALAPPDATA%\VRLobbyBridge\vr-lobby-bridge-tray.exe"`, macOS `LaunchAgent`, or Linux XDG autostart / `systemd --user`).
  9. **Restart** / **Quit** (clean Job Object / pgid teardown & flush).

### 4.3 Unified Remote Endpoint Mode (`vr-lobby-bridge endpoint` — MacBook / Linux / `IDEA-20`)

Replaces separate Node `acp-relay` + `stt-relay` scripts running out of a dev checkout with **one binary, one `config.toml`, one port (`47820`), and one OS user service** installed outside any git repository (`~/.local/bin/vr-lobby-bridge`):

- **Zero-hardcoded-IP networking & discovery:**
  - Binds `0.0.0.0` (with mandatory Bearer auth), a named interface (e.g., `en0`), or auto-detected Tailnet IP — never requiring a static DHCP IPv4 address.
  - Advertises **`_vr-lobby._tcp.local.`** (a DNS-SD service name has at most 15 bytes, so not `-endpoint`) via mDNS/Bonjour on LAN (`mdns-sd`) and supports **Tailscale MagicDNS** (`<node>.<tailnet>.ts.net`) over WAN, with optional `rustls` TLS (`wss://` / `https://`).
  - VR Nodes can discover nearby LAN endpoints automatically in config/tray or connect by `<endpoint-host>.local:47820` / MagicDNS name.
- **Single-port route map (`:47820`):**
  - `GET /info` (authenticated) — advertises bridge version, configured ACP agent profiles, STT protocol/model capabilities, and optional video capabilities in one health probe.
  - `GET /bridge` (WS, authenticated) — **`yamux 0.14`** multiplexed tunnel for `vr-lobby-bridge ↔ vr-lobby-bridge` (ACP `ByteStreams` + reverse MCP HTTP/TCP).
  - `GET | POST | DELETE /agents/{id}/acp` (authenticated) — standard **`agent-client-protocol-http` `AcpHttpServer`** for third-party ACP clients (Zed, `acp-cli`, etc.).
  - `GET /v1/listen` (WS, authenticated) — canonical Deepgram streaming STT proxy to the endpoint's local STT backend (e.g., Apple Silicon `mlx-audio`, `WhisperLiveKit`, thin Swift `FluidAudio` wrapper, or `cmd` fallback).
  - `POST /v1/audio/transcriptions` (HTTP, authenticated) — standard OpenAI batch STT endpoint.
  - *(Reserved M6+)* `/v2/video/*` for pushing screen shares from the MacBook/Linux host to VR.
- **First-class macOS & Linux lifecycle:**
  - `vr-lobby-bridge service install|uninstall|status|restart` writes **one** clean `~/Library/LaunchAgents/dev.vrlobby.bridge.plist` (`KeepAlive`, rotated logs in `~/Library/Logs/vr-lobby-bridge/`, **zero secrets in plist** — loaded from macOS Keychain via `keyring`), or `~/.config/systemd/user/vr-lobby-bridge.service` on Linux.
  - Optional macOS menu-bar UI (`vr-lobby-bridge tray --mode endpoint`) with live connected clients, running ACP agents, STT activity, **Open Config File**, **Reload Config**, **Copy Endpoint URL**, **Check for Updates**, **Start at Login**, **Restart / Quit**.
- **Resilient agent binary resolution & `extra_mcp`:**
  - Captures clean user `PATH` (Homebrew, `~/.local/bin`, tool bins) so `launchd` finds installed CLIs reliably, and supports configurable executable search globs/patterns so tool-managed versioned binaries survive upgrades without editing configs.
  - First-class `[[agents.extra_mcp]]` attaches local endpoint MCP servers (e.g., a local T3 Code MCP server on `http://127.0.0.1:<port>/mcp`, `IDEA-07`) cleanly inside OpenCode isolation alongside bridge-enforced `permission: {"*": "ask"}` — zero hand-written `OPENCODE_CONFIG_CONTENT` JSON.

### 4.4 Unified `config.toml` Examples

**Windows VR Node (`%APPDATA%\vr-lobby-bridge\config.toml`):**
```toml
schema_version = 1
role = "node"

[node]
bind = "127.0.0.1:47810"
origins = ["https://<owner>.github.io/vr-lobby/", "http://localhost:5173"]
# allow_native_client = false          # opt-in for Steam Frame /v2/page without Origin
# tls_cert = ""                        # optional WSS/HTTPS
# tls_key = ""
projects = []                          # up to 4 extra folders (read auto-allow, edits ask)
slot_idle_timeout_min = 30

[tray]
auto_reload_config = false
check_updates_on_start = true

[stt]
protocol = "deepgram"                  # deepgram | openai-realtime | openai-batch | wyoming | cmd
url = "ws://<endpoint-host>.local:47820/v1/listen"
secret_ref = "keyring:endpoint_token"
# dialect = "ga"                       # openai-realtime: ga | beta | vllm
# sample_rate = 16000                  # auto-resamples to 24000 for OpenAI Cloud

[[providers]]
id = "mac-opencode"
name = "OpenCode (Mac)"
endpoint = "ws://<endpoint-host>.local:47820"
agent = "opencode"
secret_ref = "keyring:endpoint_token"
# model = ""
# effort = "medium"

[[providers]]
id = "local-codex"
name = "Codex (Local)"
command = "codex"
# sandbox = "none"                     # IDEA-19 seam

default_provider = "mac-opencode"

[video]
default_mode = "webrtc"                # webrtc (primary) | webcodecs (fallback)
playout_delay_hint_ms = 0

[[video.sources]]
id = "secondary-pc"
label = "Laptop"
kind = "moonlight"                     # moonlight | relay
host = "<secondary-host>.local"
width = 1920
height = 1080
fps = 60
bitrate_kbps = 20000
app = "Desktop"

[features]                             # IDEA-06 static feature flags
video_forwarder = true
claude_desktop_handoff = false
# t3_orchestrator = false              # IDEA-07 (default OFF)
# eye_tracking_osc = false             # IDEA-17 (default OFF)
```

**MacBook / Linux Remote Endpoint (`~/Library/Application Support/vr-lobby-bridge/config.toml`):**
```toml
schema_version = 1
role = "endpoint"

[endpoint]
bind = "interface:en0:47820"           # or "0.0.0.0:47820" / "tailscale:47820"
mdns = true                            # advertises _vr-lobby._tcp.local.
secret_ref = "keyring:endpoint_token"  # mandatory for non-loopback binds
# tls_cert = ""
# tls_key = ""
extra_path = ["/opt/homebrew/bin", "~/.local/bin"]

[stt]
protocol = "openai-realtime"           # e.g. Blaizzy/mlx-audio, WhisperLiveKit, or cmd fallback
url = "ws://127.0.0.1:8000/v1/realtime?intent=transcription"
# cmd = "/path/to/fluidaudiocli transcribe {file}"   # transitional fallback only

[[agents]]
id = "opencode"
catalog = "opencode"                   # auto-enables OpenCode isolation
# command_glob = "~/.local/tools/opencode-*/opencode acp"
ask_mode = "build"
[[agents.extra_mcp]]
name = "t3-code"
url = "http://127.0.0.1:<port>/mcp"    # merged cleanly alongside permission: ask

[[agents]]
id = "antigravity"
catalog = "antigravity"
ask_mode = "default"

[[agents]]
id = "pi"
catalog = "pi"
```

---

## 5. Native-Rust ACP, Pure-MCP Agent UI & `/v2/page` Protocol

### 5.1 Native Transport (`yamux 0.14` over WS + Standard `AcpHttpServer`)

The VR Node initiates an outbound WebSocket to `GET /bridge` on the endpoint (zero inbound ports needed on the VR PC). Wrapping that single WS in **`yamux::Connection`** handles all MCP spec versions (`2024-11-05` through `2026-07-28`), HTTP & stdio MCP agents, SSE streaming, backpressure, and large screenshots with **zero custom JSON mux framing or base64 encoding**:

- **Stream 0 (VR Node → Endpoint):** raw ACP JSON-RPC NDJSON fed directly into **`agent_client_protocol::ByteStreams`** (`AsyncRead + AsyncWrite`).
- **Reverse Streams 1..N (Endpoint → VR Node):** endpoint binds an ephemeral loopback listener `127.0.0.1:0` and hands it to the remote agent (auto-switching Streamable HTTP vs built-in `vr-lobby-bridge mcp-stdio` shim based on `initialize`'s `agentCapabilities.mcpCapabilities.http`). Every TCP/HTTP connection from the remote agent opens a reverse `yamux` stream piped directly into the VR Node's `rmcp 3.17` `hyper`/`tower` service.
- **Parallel standard endpoint (`GET|POST|DELETE /agents/{id}/acp`):** mounted via `agent-client-protocol-http::AcpHttpServer` (~20 LOC) for generic ACP clients.
- **Future-proof transport seam:** keeping `AcpTransport` over generic `AsyncRead + AsyncWrite` stream pairs lets us swap in **`quinn` / `iroh` QUIC** later (zero-config hole-punching without Tailscale) or **native MCP-over-ACP** once coding agents actually ship MCP `2026-07-28`.
- **Lenient ACP framing:** intercept raw JSON-RPC `session/update` and `session/request_permission` frames before typed SDK dispatch so future unknown variants never crash a session.

### 5.2 Pure-MCP `ui_*` Agent UI Authoring (Eliminating `syncTree`, `pathMap` & `fs.watch`)

Rather than mirroring files between MacBook and Windows disks, all VR Agent UI authoring flows through **hosted-only MCP tools** on the VR Node's `rmcp 3.17` server:

| Tool | Purpose |
|---|---|
| `ui_get_guide` / `ui_list_recipes` / `ui_get_recipe` | Reads embedded `AGENTS.md` and recipe docs directly (no seeded read-only files required on remote hosts) |
| `ui_get_panel` | Returns current composed `PanelDoc`, `state`, validation errors, and `refused_actions` (replaces `ui_check`) |
| `ui_put_widget(id, doc)` / `ui_delete_widget(id)` | Validates via `vr-lobby-agent-ui` (284-vector rules), writes atomically to the VR Node's per-conversation panel store, records per-turn snapshot, and pushes live update to VR immediately |
| `ui_put_layout(doc)` | Validates and atomically updates panel layout |
| `ui_screenshot(width)` | Captures the panel as seen in VR (`2/s` cap) |

**What vanishes immediately:** `syncTree.js`, `pathMap.js`, `fs.watch`, `1s` stat poll, `sync_flush` barriers, `O_NOFOLLOW`, read-only seed file attributes, and symlink traps. Remote agents advertise **`fs: { readTextFile: false, writeTextFile: false }`** — requiring **zero** local disk write auto-approvals to author VR panels! *(Fallback note: if empirical testing later finds a specific agent strongly prefers file editing, a small optional file-sync stream can live on `yamux` — do not pay that complexity up front.)*

### 5.3 Multi-Slot Conversations, Isolation, Permissions & Safety
- **Multi-slot concurrency + idle parking:** up to `MAX_OPEN = 4` live ACP processes (`convo_id`), with **`slot_idle_timeout_min = 30`** parking idle background slots cleanly to session storage and resuming transparently when selected.
- **Per-conversation panel & archive:** each conversation owns its isolated `UiState`/panel and Keep/Undo snapshots inside the VR Node's store; `.archived.json` (`MAX_ARCHIVED = 500`) hides archived sessions without deleting them.
- **OpenCode isolation (`isolation.rs`):** bridge-owned `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR`, stripped inherited env, `OPENCODE_CONFIG_PROJECT_DISABLE`/`OPENCODE_DISABLE_CLAUDE_CODE(_SKILLS)`, **Windows `std::fs::hard_link`** auth sharing (Probe 1 A7 fix for `ERROR_PRIVILEGE_NOT_HELD (1314)` when Developer Mode is off; atomic copy fallback across volumes), Unix `symlink`, and first-class **`extra_mcp` merging**.
- **Process-tree teardown (`launch.rs`):** Windows **Job Objects** (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, Probe 1 A5 verified `16 ms` graceful / `4 ms` crash reap) + safe `.cmd`/`.bat` arg validation (`raw_arg`); POSIX `setpgid`/`-pid` reaping loop.
- **Fail-closed permissions (`permissions.rs`) & asking-mode guard (`modes.rs`):** never trusts `toolCall.title`; checks `kind`, `locations`, allowlisted `rawInput` keys, `readDirs` (for up to 4 `projectDirs` passed via `additionalDirectories`), `McpToolRecognizer` trait (read-vs-write split seam for `IDEA-07`, `world_upload_asset` excluded from auto-allow), `8 × 200` char middle-elided detail lines, `5 min` / `30 s` timeouts, `SessionModes` + `SessionOptions` (`model` / `effort` / `thought_level`).
- **Voice host commands & auto-approve:** two-step `agent_auto_approve` (`allow_once` only, resets on restart & `30 s` without page); `host_commands.rs` executes only on `/v2/page` prompts explicitly tagged `source: "voice"`.
- **Optional Claude Desktop handoff (`desktop.rs`):** gated behind `[features].claude_desktop_handoff = false`.

### 5.4 Versioned `/v2/page` Protocol & Single-Source-of-Truth Schema
- Explicit `hello` / `welcome` handshake negotiating `protocol_version: 2`, `client_kind` (`web` | `frame`), and feature capabilities (`video_webrtc`, `video_webcodecs`, `streaming_stt`, `mcp_ui_tools`).
- Clean domain-namespaced messages (`world`, `acp`, `ui`, `video`, `sys`) — eliminating `say` `reply: true` overloading by separating `convo_message` from `room_caption`.
- `vr-lobby-bridge-proto`'s `export_schema` binary emits `protocol/bridge-v2.schema.json` and TypeScript bindings directly for `web/` (and is imported natively by `frame/`), closing the manual duplication gaps tracked in `agents/memory/agent-world.md`.
- Replaces 17 bespoke REST routes with `POST /v2/world/op/{op}` + `POST /v2/asset` (and `vr-lobby-bridge run-example <file.json>`).

---

## 6. Standard Streaming Speech-to-Text Architecture (`IDEA-02` + `IDEA-12`)

### 6.1 Canonical Streaming Wire Protocol: Deepgram `WS /v1/listen`

Both the local VR Node (`ws://127.0.0.1:47810/v1/listen`) and remote Endpoint (`ws[s]://<host>:47820/v1/listen`) expose standard **Deepgram Streaming WebSocket (`/v1/listen`)**:
- **Raw binary PCM16 frames** at native **16 kHz mono** (`32 KB/s`, zero base64 `+33%` overhead, zero 16→24 kHz resample on local paths).
- **First-class replaceable partials (`is_final: false`)** + committed segments (`is_final: true`, `speech_final: bool`) + exact push-to-talk **`{"type":"Finalize"}` → `from_finalize: true`**.
- **Standard browser WS auth:** `new WebSocket(url, ["token", bridgeToken])` (no token in URL query strings).
- **`web/` integration:** reuses `web/src/audio/clipRecorder.ts`'s existing `AudioWorklet` (already clones the live mic track to avoid Steam Frame AEC conflicts and hear room-muted users), streaming `64–100 ms` `Int16Array` chunks directly to `/v1/listen` and sending `{"type":"Finalize"}` on PTT release. Live partials & finals go straight to `web/`'s `SpeechTarget` router (`IDEA-12`: VR textbox caret / drag-select replace / shared desktop / agent prompt tagged `source: "voice"`).
- **Transparent batch fallback:** when the configured upstream backend is batch-only, `SttRouter` buffers incoming PCM16 (capped at `30 s` / `960 KB`), wraps a 44-byte WAV on `Finalize`, calls the batch backend, and returns a single `{ is_final: true, speech_final: true, from_finalize: true }` message. **`web/` only ever implements one streaming client.**

### 6.2 Four Standard Upstream Adapters (~400 LOC, Zero ML Bloat)

| `protocol` | Wire Standard | Supported Backends | Notes |
|---|---|---|---|
| **`deepgram`** | `WS /v1/listen` (native passthrough) | Deepgram Cloud (`Nova-3`), `QuentinFuxa/WhisperLiveKit`, remote `vr-lobby-bridge endpoint`, optional Swift `FluidAudio` wrapper | Lowest friction & lowest latency (~130–300 ms). |
| **`openai-realtime`** | `WS /v1/realtime?intent=transcription` | OpenAI Cloud (`gpt-4o-transcribe` / `gpt-live-transcribe`), `speaches`, Apple Silicon **`Blaizzy/mlx-audio`**, **`vLLM`** (Voxtral Realtime), `WhisperLiveKit` | `dialect = "ga" \| "beta" \| "vllm"` handles upstream schema drift; auto 16→24 kHz resample for OpenAI Cloud. |
| **`openai-batch`** | `POST /v1/audio/transcriptions` | Groq (`whisper-large-v3-turbo`), `whisper.cpp` `whisper-server`, OpenAI, `speaches`, `mlx-audio` | Universal batch fallback (transparently buffered by `SttRouter`). |
| **`wyoming`** | Raw TCP via **`wyoming 0.2.1`** | `OHF-Voice/wyoming-faster-whisper` (incl. `sherpa-onnx` streaming Parakeet TDT), `wyoming-one` | Tailnet/LAN only (no auth/TLS on Wyoming itself). |
| **`cmd`** *(escape hatch)* | One-shot CLI `{file}` | Transitional local CLIs (e.g. `fluidaudiocli transcribe {file}`) | `0700` RAII tempdir, `0600` WAV, Job/pgid kill; `--stt-module` dropped permanently. |

### 6.3 Target Topologies & Optional `vr-lobby-stt` Sidecar

| Host | Recommended Turnkey STT Server | Protocol to `vr-lobby-bridge` | Expected Final Latency |
|---|---|---|---|
| **Local Windows VR PC** | Optional future `vr-lobby-stt` sidecar (`parakeet-rs` Nemotron 0.6B / `sherpa-onnx 2.0.4` Moonshine v2), `wyoming-one`, `speaches`, or `whisper-server` | `/v1/listen`, `wyoming`, or `/v1/audio/transcriptions` | ~130–350 ms (stream) / ~300–600 ms (batch) |
| **Remote Apple Silicon MacBook** | Stock **`Blaizzy/mlx-audio`** or **`WhisperLiveKit`** (`mlx-whisper`); or optional ~150 LOC Swift wrapper on **`FluidAudio`** (`Parakeet EOU 120M` / `Nemotron 0.6B` ANE — note upstream `fluidaudiocli` has no built-in server) | `/v1/realtime` (`mlx-audio`) or `/v1/listen` (`WhisperLiveKit` / wrapper) | ~130–300 ms |
| **Dedicated Linux/GPU Host (`IDEA-20`)** | **`vLLM`** (Voxtral Realtime), **`WhisperLiveKit`** (CUDA), **`speaches`** (CUDA), or **`wyoming-faster-whisper`** (streaming Parakeet) | `/v1/realtime`, `/v1/listen`, or `wyoming` | ~100–250 ms |
| **Cloud APIs** | Deepgram Nova-3, OpenAI, Groq | `/v1/listen`, `/v1/realtime` (24 kHz), `/v1/audio/transcriptions` | ~150–400 ms |

*Why ML inference stays out of default `vr-lobby-bridge`:* embedding `ort` / `sherpa-onnx` / `whisper-rs` adds 15–80 MB of runtime binaries, Windows `/MT` vs `/MD` CRT hazards, GPU provider DLL fragility, and slower CI/self-updates while still losing to Apple Silicon ANE/MLX. Keep an optional standalone **`vr-lobby-stt`** binary following the exact same out-of-process pattern as `vr-lobby-moonlight`.

---

## 7. Cross-Machine Video Stream Forwarder (`IDEA-02` + `IDEA-01`)

### 7.1 Topology & GPL-3.0 Isolation Boundary
- `vr-lobby-moonlight(.exe)` (`sidecars/moonlight/`, GPL-3.0-or-later) stays strictly **out-of-process**, supervised inside a Windows Job Object / POSIX pgid by MIT `vr-lobby-bridge`.
- **Cross-platform IPC (`sidecars/moonlight/src/ipc.rs`):** Unix domain socket on Linux/macOS/Steam Frame; **Windows Named Pipe** (`\\.\pipe\vr-lobby-moonlight-<sha256(config_dir)>`, current-user DACL) on Windows (Probe 2 verified `sidecars/moonlight` builds cleanly on `x86_64-pc-windows-msvc` and queried live Apollo `7.1.431.-1` once `tokio::net::UnixStream` is gated on `cfg(unix)` and `libc` moves to Unix target deps).
- Wire framing keeps `[u32 be len][u8 tag][payload]` with reserved additive tags for Opus stereo screen audio ([SCREEN-AUDIO-ARCHITECTURE.md](SCREEN-AUDIO-ARCHITECTURE.md)) and Moonlight `ControlPacket` input (`IDEA-01`).

### 7.2 H.264 Framing, Delivery & Friend Re-Share (Probe 3 Verified on Windows 11 + Chrome `159`)
- **Multi-slice AU grouping (mandatory Probe 3 trap fix):** zero-latency encoders (`x264 -tune zerolatency`, NVENC sliced mode) emit multiple slice NALs per frame; AU boundaries must check **`first_mb_in_slice == 0`** (MSB `0x80` of the byte after the NAL header) plus SPS/PPS/SEI/AUD boundaries.
- **Profile matching & SPS/PPS cache:** reuse `select_h264_tx_params` (`6400xx` High → `pt=118`, `4d00xx` Main → `pt=116`/`39`, `42e0xx` Constrained Baseline → `pt=108` on Chrome `159`), prepending cached SPS/PPS to IDR-only frames.
- **Primary — `str0m 0.26` ICE-Lite Loopback WebRTC (`127.0.0.1` UDP):**
  - Probe 3 measured `1920×1080 @ 60 fps`: **`0.42–0.49 ms`** avg decode (`0` drops) for Baseline & High; **`2×` simultaneous 1080p60** tracks at **`0.68–0.77 ms`** (`0` drops); **`1/1` RTCP PLI → IDR recovery**; **`playoutDelayHint = 0`** cut 2× jitter buffer **`60.05 → 34.09–35.81 ms`** (`−43%`).
  - Feeds directly into `VirtualScreen.setStream(stream)` and natively supports synchronized stereo Opus audio.
- **Optional fallback — WebCodecs (`VideoDecoder`) over binary WS (`/v2/video/ws`):**
  - Probe 3 measured `supportHw: true`, `hasMstg: true`, `120/120` HW frames (`0` errors), **`0.41–0.44 ms`** avg decode, **`13–15 ms`** first frame.
- **Two-phase friend re-share:**
  - **Phase 1 MVP:** pass the `str0m`-received `MediaStreamTrack` to `WebRTCPeer.setScreenShareTrack(track)` with `contentHint = 'detail'` and `degradationPreference = 'maintain-resolution'` (Probe 3 showed untuned Chrome re-encode costs **`12.02–13.28 ms/frame`** and ramps down to `480×270`/`640×360`).
  - **Phase 2 zero-transcode:** fan out raw H.264 `AssembledAu` frames inside `VideoForwarder` directly to multiple `str0m` WebRTC consumers (local Chrome + remote friend / Steam Frame).
- **Signaling:** clean `video` domain frames on `/v2/page` (`sources`, `start`, `stop`, `offer`, `answer`, `keyframe`).

---

## 8. Security Boundaries & Backlog Integration Seams

### 8.1 Security Boundaries

| Surface | Local VR Node (`127.0.0.1`) | Remote Endpoint (`endpoint`, opt-in `:47820`) |
|---|---|---|
| `/v2/page` WS | Loopback `Host`, strict `Origin`, pairing token (`4401`) | Optional `--allow-native-client` (Origin-less Frame only w/ valid token) + optional `wss://` |
| `/v1/listen` WS & `/v1/audio/transcriptions` | Loopback + `Sec-WebSocket-Protocol: ["token", <k>]` / Bearer | Mandatory Bearer auth (`keyring` / `0600` file), optional TLS, `30 s` / `2 MiB` batch caps |
| `/mcp` HTTP | Loopback, no `Origin`, `?acp=<nonce>` gates `ui_*` | Reached over `yamux` reverse tunnel (zero inbound ports on VR Node); `world_upload_asset` `path` refused remotely |
| `/bridge` (`yamux` WS) & `/agents/{id}/acp` | N/A | Mandatory Bearer auth, catalog agent allowlist, optional TLS, mDNS LAN discovery |
| `/v2/video/*` & Sidecar IPC | Loopback UDP/WS; Named Pipe current-user DACL / Unix `0700` | Phase 2 authenticated peer WebRTC only |
| Secrets & Logs | `keyring` / CredMan / DPAPI / `0600` files | Same; **pairing & relay tokens are never written to log files or `launchd` plists** |

### 8.2 Backlog Seams (`IDEA-01` .. `IDEA-21`)
- **`IDEA-01` (Moonlight input & multi-device):** reserved `DaemonToSidecar` IPC tags + multi-`source_id` `VideoForwarder`.
- **`IDEA-05` (Signed auto-update):** shared `bridge/crates/updater/` crate reused by `frame/crates/update`.
- **`IDEA-06` (Config engine & feature flags):** `[features]` table + validated hot-reload in `TrayController`.
- **`IDEA-07` (T3 Code MCP orchestrator):** first-class `[[agents.extra_mcp]]` allowlist + read/write split in `permissions.rs` `McpToolRecognizer`.
- **`IDEA-08` (Core vs pluggable split):** isolated actor channels so optional subsystem crashes never drop `/v2/page`.
- **`IDEA-10` (Shared VR HTML board / `lavish-axi`):** extensible `rmcp` tool router + `VideoForwarder` sink abstraction for future offscreen Chromium streams.
- **`IDEA-12` (Universal VR STT):** `/v1/listen` streaming partials/finals decoupled from AI agent prompts.
- **`IDEA-13` (Freefall desktop control):** optional MCP/WS hook behind `[features]`.
- **`IDEA-17` (Steam Frame eye tracking):** opt-in UDP OSC listener slot behind `[features].eye_tracking_osc = false`.
- **`IDEA-18` (Reuse before reinventing):** adopted `agent-client-protocol`, `rmcp`, `yamux`, `wyoming`, `tray-icon`/`muda`, `str0m`; `config_store.rs` seam for `toml_edit`/atomic writes.
- **`IDEA-19` / `IDEA-20` / `IDEA-21` (Sandboxing, dedicated host, Tailscale IaC):** reserved per-provider `sandbox` hook (e.g. `strands-agents/box`) + unified `vr-lobby-bridge endpoint` running identically on MacBook, Linux, or dedicated compute host (`tailscale:<port>` bind + `0600`/keychain auth).

---

## 9. Packaging, Self-Update & Clean-Sheet Build Plan (M0–M7)

### 9.1 Release Matrix (`.github/workflows/release-bridge.yml`, tag `bridge-v*`)

| Target Triple | Runner | Archive | Bundled Binaries |
|---|---|---|---|
| `x86_64-pc-windows-msvc` | `ubuntu-24.04` (cross, `cargo-xwin`) | `.zip` | `vr-lobby-bridge.exe`, `vr-lobby-bridge-tray.exe`, `vr-lobby-moonlight.exe` *(GPL-3.0, separate `LICENSE.moonlight`)* |
| `aarch64-unknown-linux-gnu` | `ubuntu-22.04-arm` | `.tar.gz` | same (**Steam Frame**, `glibc <= 2.39`, zero `libssl`) |

No Windows on ARM, Intel Mac or x86-64 Linux builds: nothing of ours runs on them (2026-12-28).
No macOS build or CI either (2026-12-28): GitHub's macOS runners never picked up a job for this
repository. A Mac builds its own from source.

Artifacts: per-target archive, `SHA256SUMS`, and Ed25519 `SHA256SUMS.sig` (`secrets.VR_LOBBY_RELEASE_SIGNING_KEY`).

### 9.2 Shared Unprivileged Self-Update (`bridge/crates/updater/`, `IDEA-05`)
- Reused by `frame/crates/update` (`.tar.gz` + POSIX `MoveAll` + `systemctl --user` / `launchd` restart) and `vr-lobby-bridge update`.
- **Windows (`%LOCALAPPDATA%\VRLobbyBridge\`, zero UAC):** `.zip` extraction → SHA-256 + Ed25519 verify → stop ACP/Moonlight Job Objects → rename running `.exe` files to `.old` → place staged v2 binaries → `--version` smoke-check (rollback from `.old` on failure) → spawn v2 with `--cleanup-old` → exit v1 → v2 deletes `.old` with backoff (verified in Probe 1 A6).

### 9.3 Clean-Sheet Phased Milestones (M0–M7)

| Milestone | Scope & Key Deliverables | Exit Criteria |
|---|---|---|
| **M0: Workspace, v2 Schema & Foundations** | Create `bridge/` (`vr-lobby-agent-ui`, `vr-lobby-bridge-proto`, `vr-lobby-bridge`), `export_schema` emitting `protocol/bridge-v2.schema.json` + TS types, `config.toml` + `config_store.rs`, `secrets.rs` (`keyring 4.2`), `security.rs` (never-log-tokens), embedded `agents.json` (8 entries) + `seed/*`, 3-OS CI + `cargo-deny` GPL gate. | All **284 vectors** in `protocol/agent-ui-vectors.json` pass; `bridge-v2.schema.json` generates cleanly; `clippy -D warnings` clean on Linux, macOS, Windows. |
| **M1: Core VR Node (`/v2/page`, `/mcp`, Pure-MCP `ui_*`)** | `BridgeHub`, `PageLink` (`/v2/page` `hello`/`welcome` handshake), `rmcp 3.17` `/mcp` + `--stdio` + `mcp-stdio` (17 room tools + pure-MCP `ui_*` tools + `ui_screenshot`), `UiHost`/`UiRuntime`/`ChangeSessions` (atomic per-conversation store, UTC timers, Keep/Undo, zero `fs.watch`/`syncTree`), `assets.rs`, `POST /v2/world/op/{op}`, `POST /v2/asset`, `run-example` CLI. | Integration tests pass for `/v2/page` handshake, 32-session LRU, drop-safe `lobby_next_request` + progress ticks, pure-MCP `ui_*` validation/Keep/Undo, and all 8 `examples/*.json`. |
| **M2: Standard Streaming STT (`/v1/listen` + 4 Adapters)** | `SttRouter` exposing `WS /v1/listen` + `POST /v1/audio/transcriptions` with upstream adapters (`deepgram`, `openai-realtime` `ga`/`beta`/`vllm` + 16→24 kHz resample, `openai-batch` w/ transparent 30 s buffering, `wyoming 0.2.1`, `cmd` fallback) + `stt-check`. | Streaming & batch mock-server tests pass across all 4 protocols + `web/` `clipRecorder.ts` live PCM16 partial/final smoke test. |
| **M3: Hosted ACP Engine & Multi-Slot Conversations** | `agent-client-protocol 5.10` behind `AcpTransport` + lenient `session/update` layer, Windows Job Objects + POSIX `setpgid`/`-pid` + safe `.cmd`, multi-slot `HostedCoordinator` (`MAX_OPEN = 4` + `slot_idle_timeout_min`), fail-closed `permissions.rs` (`readDirs`, `McpToolRecognizer`), `modes.rs`, `options.rs`, `isolation.rs` (Windows `hard_link` + `extra_mcp` merge), `host_commands.rs` (`source == "voice"`), optional feature-flagged `desktop.rs`, native Rust `acp_mock_agent`. | All native `acp_mock_agent` suites green (multi-slot, idle parking, permissions, modes, `extra_mcp`, isolation, Keep/Undo, auto-approve, voice host commands); Playwright Chromium E2E passes. |
| **M4: Unified Remote Endpoint Mode (`endpoint` + `service`)** | Single-port `axum` `endpoint` (`GET /info`, `WS /bridge` via `yamux 0.14` ACP + reverse MCP tunnel, `AcpHttpServer` on `/agents/{id}/acp`, `/v1/listen` + `/v1/audio/transcriptions`), mDNS/Bonjour (`mdns-sd`) + MagicDNS + optional `rustls` TLS, `service install|uninstall|status|restart` (`launchd` / `systemd --user`), resilient binary resolver. | `yamux` reverse-MCP + `AcpHttpServer` integration tests pass; **live MacBook ↔ Windows 11 end-to-end verified** with 1 binary, 1 port, 1 `launchd` service, zero hardcoded IP, and `extra_mcp` merging. |
| **M5: User-Space Tray App & Self-Update (`IDEA-05`)** | `tray/win32.rs` (`tray-icon 0.29` + `muda 0.22` pure Win32, `vr-lobby-bridge-tray.exe`), macOS menu-bar tray mode, `CreateMutexW`/`flock`, `HKCU\Run` / `LaunchAgent`, **Open Config File** (`AssocQueryStringW` → `notepad.exe`), **Reload Config** with validation rollback, shared `vr-lobby-updater` (Windows `.old` swap + rollback). | Tray mutex, `HKCU\Run`, `AssocQueryStringW` fallback, hot-reload rollback, and updater `.zip`/`.old`/rollback tests pass on real Windows 11 & macOS. |
| **M6: Cross-Machine Video Stream Forwarder** | `sidecars/moonlight` Windows Named Pipe IPC + `cfg(unix)` `libc`. `VideoForwarder`, Job Object supervisor, multi-slice H.264 (`first_mb_in_slice == 0`), `str0m 0.26` ICE-Lite loopback WebRTC (`select_h264_pt`, `playoutDelayHint = 0`, PLI→IDR), optional `/v2/video/ws` WebCodecs fallback, `/v2/page` video wiring + Phase-1 re-share (`maintain-resolution`) + Phase-2 multi-consumer fan-out design. | Live Apollo `1080p60` → `vr-lobby-moonlight.exe` → Named Pipe → `vr-lobby-bridge` → Chrome `web/` with `0` drops and PLI recovery; clean Job Object reap on Quit/crash. |
| **M7: Clean Cutover, Releases & Node Retirement** | Cut over `web/` (`agentLink.ts` → generated `/v2/page` types, remove `helperBridge.ts`, wire `/v1/listen` streaming STT & video) and `frame/` (`vr-lobby-bridge-proto`), write `protocol/bridge-v2.md`, move `examples/` & update `examples.test.ts`/`assetOps.test.ts`, ship `.github/workflows/release-bridge.yml`, soak on Windows 11 + MacBook + Steam Frame, **delete `tools/lobby-bridge/`** and remove bridge-launch glue from `desktop-agent.ps1`. | `web/`: `pnpm test && pnpm typecheck && pnpm build`; `bridge/`, `frame/`, `sidecars/moonlight/`: tests + `clippy -D warnings` green; `bridge-v0.1.0` signed release artifacts verified. |

---

## 10. Verification Strategy, Decisions & Risks

### 10.1 Clean-Sheet Rust Verification Matrix
Instead of chasing 1-to-1 parity with retired Node files, verify every v2 contract directly:
- **Protocol & UI contracts:** all 284 `protocol/agent-ui-vectors.json` vectors; generated `protocol/bridge-v2.schema.json` / TS bindings CI drift check; `protocol/schema.json` `x-constants` check.
- **Core VR Node & pure-MCP `ui_*`:** `/v2/page` `hello`/`welcome` handshake, drop-safe `lobby_next_request` + 10 s progress ticks, 32-session LRU, `ui_put_widget`/`ui_put_layout`/`ui_delete_widget`/`ui_get_panel`/`ui_screenshot`, Keep/Undo snapshots, `run-example` across all 8 `examples/*.json`.
- **Hosted ACP & isolation:** native `acp_mock_agent` suites covering multi-slot (`MAX_OPEN = 4`), `slot_idle_timeout_min` parking/resume, fail-closed permissions + `readDirs`, asking-mode revert guard, `model`/`effort` options, OpenCode isolation + Windows `hard_link` + `extra_mcp` merging, voice-only `source: "voice"` host commands, auto-approve confirm flow, and Job Object / `pgid` crash reaping.
- **Remote endpoint (`yamux` + `AcpHttpServer`):** streaming ACP over `yamux` Stream 0, reverse HTTP/SSE MCP across Streams 1..N (both HTTP and `mcp-stdio` agents, large screenshots, client disconnect cleanup), standard `AcpHttpServer` client smoke test, Bearer auth refusal, mDNS announcement, and resilient binary resolution.
- **Streaming STT (`/v1/listen`):** mock-server tests for `deepgram`, `openai-realtime` (`ga`/`beta`/`vllm` + 16→24 kHz resample), `openai-batch` (30 s buffer + WAV wrap on `Finalize`), `wyoming 0.2.1` TCP, and `cmd` escape hatch, plus live `web/` `clipRecorder.ts` partial/final test.
- **Tray, Self-Update & Video:** Windows 11 mutex, `HKCU\Run`, `AssocQueryStringW` fallback, config hot-reload rollback, `never-log-tokens` assertion, `vr-lobby-updater` `.zip`/Ed25519/`.old` swap/rollback, Named Pipe IPC, multi-slice H.264 AU framing, `str0m` profile-matching + PLI recovery, and WebCodecs WS fallback.
- **Full E2E & Hardware Soak:** Playwright Chromium E2E (`web/` prod build + `vr-lobby-bridge` + `acp_mock_agent`) plus real Windows 11 ↔ MacBook ↔ Steam Frame soak.

### 10.2 Decisions (`D1–D16`)

| # | Decision | Status / Choice | Rationale |
|---|---|---|---|
| **D1** | Workspace layout | **Settled:** standalone `bridge/` | Parallel to `web/`, `frame/`, `sidecars/`; shares `vr-lobby-proto` cleanly. |
| **D2** | Backwards compatibility with Node bridge | **Settled:** **None** (clean cutover) | Retire `tools/lobby-bridge/`, Node `acp-relay`, `stt-relay`, `config.json`, `bridge.json` together. |
| **D3** | Remote ACP transport | **Settled:** `yamux 0.14` over WS (`/bridge`) + standard `AcpHttpServer` (`/agents/{id}/acp`) | Works across all MCP versions & stdio-only agents today without unstable `McpOverAcpPolyfill` blockers; `AsyncRead+AsyncWrite` seam enables future QUIC/`iroh`. |
| **D4** | Agent UI authoring for remote & local agents | **Settled:** Pure MCP `ui_*` tools | Eliminates `syncTree`, `pathMap`, `fs.watch`, `sync_flush`, and remote disk write auto-approvals. |
| **D5** | Canonical STT protocol & ML placement | **Settled:** Deepgram `WS /v1/listen` + 4 standard upstream adapters; optional `vr-lobby-stt` sidecar | Binary PCM16, replaceable partials, native PTT `Finalize`, browser subprotocol auth; keeps core binary lean. |
| **D6** | MacBook / Linux remote endpoint topology | **Settled:** Single `vr-lobby-bridge endpoint` binary, 1 port (`47820`), 1 `launchd`/`systemd` service, mDNS + MagicDNS | Eliminates dual LaunchAgents, git-tree execution, hardcoded DHCP IPs, and plist secrets. |
| **D7** | `VRLobbyHelper` bridge launching | **Settled:** Retire helper bridge launching (`link-helper`, `--from-helper`, `helperBridge.ts`) | Eliminates lifecycle conflict with always-on user-space tray app. |
| **D8** | Windows tray shell & subsystem split | **Settled (Probe 1 A1):** Pure Win32 `HWND` + `tray-icon 0.29` + `muda 0.22` + sibling `vr-lobby-bridge-tray.exe` | Zero `winit`, zero console flash, clean redirected stdio pipes on `vr-lobby-bridge.exe`. |
| **D9** | Video forwarder transport to Chrome `web/` | **Settled (Probe 3):** `str0m 0.26` ICE-Lite loopback WebRTC (`playoutDelayHint = 0`) + optional WebCodecs WS fallback | `0.42–0.49 ms` HW decode 1080p60 (`0` drops), `1/1` PLI recovery, direct `VirtualScreen.setStream()` fit. |
| **D10** | Windows `vr-lobby-moonlight` IPC | **Settled (Probe 2):** Named Pipe (`\\.\pipe\vr-lobby-moonlight-<hash>`) + `cfg(unix)` `libc` | Only `UnixStream` blocked Windows MSVC build; live Apollo `7.1.431.-1` query passed. |
| **D11** | `config.toml` & `craft-libs` reuse | **Settled (Probe 1 A4):** `config.toml` behind thin `config_store.rs` seam (`toml_edit 0.25` + atomic writer) | Avoids cloning 278-crate Git-only `craft-libs` monorepo while staying easy to swap later. |
| **D12** | OpenCode `auth.json` on Windows | **Settled (Probe 1 A7):** `std::fs::hard_link` first on Windows (atomic copy cross-volume), `symlink` on Unix | Fixes `ERROR_PRIVILEGE_NOT_HELD (1314)` when Developer Mode is off. |
| **D13** | Self-update | **Settled:** Shared `vr-lobby-updater` crate w/ Windows `.old` swap + rollback | Probe 1 A6 verified unprivileged NTFS self-update. |
| **D14** | Idle ACP slot policy & Claude Desktop handoff | **Settled:** `slot_idle_timeout_min = 30` idle parking; `desktop.rs` behind `[features].claude_desktop_handoff = false` | Prevents unbounded RAM across 4 slots and keeps undocumented Claude Desktop hook opt-in. |
| **D15** | REST `/api/*` replacement | **Settled:** Single `POST /v2/world/op/{op}` + `POST /v2/asset` + `run-example` CLI | Removes 17 duplicated hand-maintained REST routes. |
| **D16** | Permanent `examples/` path | **Settled:** `protocol/examples/` | Data that `web/`, `frame/` and `bridge/` all test against. |

### 10.3 Key Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **mDNS blocked across VLANs / Tailnet** | `<endpoint-host>.local` may not resolve off-LAN. | Support Tailscale MagicDNS and explicit host/IP fallback alongside mDNS; surface live endpoint probe errors in tray status & `GET /info`. |
| **OpenAI Realtime dialect drift** | OpenAI GA, Beta, vLLM, and Mistral differ in event names and sample rates (`24 kHz` vs `16 kHz`). | Isolate dialect handling in `stt/adapters/openai_realtime.rs` (`ga` \| `beta` \| `vllm`) with automatic resampling; prefer Deepgram `/v1/listen` as canonical wire format. |
| **`yamux` backpressure or stalled stream** | Large screenshots or slow SSE streams could contend on one WS connection. | Configure generous per-stream `yamux` windows, enforce bounded timeouts/body caps, and keep ping/pong heartbeats (`15 s`) with clean session teardown. |
| **`agent-client-protocol` API churn / strict enum rejection** | New upstream `session/update` variants could fail deserialization. | Intercept raw JSON-RPC frames before typed dispatch; isolate SDK behind `AcpTransport`. |
| **Multi-slice H.264 & browser re-share tax** | Bad AU splitting breaks decoding; untuned re-share costs `12–13 ms/frame` and scales to `480×270`/`640×360`. | Enforce `first_mb_in_slice == 0` AU boundaries; set `contentHint = 'detail'` + `maintain-resolution` in Phase 1; build Phase 2 direct `str0m` fan-out. |
| **Windows SmartScreen on unsigned `.exe`** | Unsigned downloads trigger SmartScreen warnings. | Evaluate code signing (e.g., SignPath OSS) alongside SHA-256/Ed25519 verification (`IDEA-05`). |
| **Clean cutover coordination** | Dropping backwards compatibility requires updating `web/` and `frame/` together with `bridge/`. | Generate `bridge-v2.schema.json` + TS types in M0; keep `tools/lobby-bridge/` intact on `main` until M7 soak passes, then switch in one clean cutover. |
