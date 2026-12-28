# Rust Lobby Bridge — Architecture and Migration Plan

*Created: 2026-12-27. Companion to [AGENT-WORLD.md](AGENT-WORLD.md), [AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md), [ACP-AGENT-UI.md](ACP-AGENT-UI.md), [FRAME-PARITY-PLAN.md](FRAME-PARITY-PLAN.md), [protocol/world.md](../protocol/world.md), and [protocol/agent-ui.md](../protocol/agent-ui.md).*

This document defines the architecture, protocol compatibility, local/remote topology, packaging, and phased migration plan for replacing the Node.js [`tools/lobby-bridge/`](../tools/lobby-bridge/) package with a single, self-contained, cross-platform Rust binary (`vr-lobby-bridge`).

---

## 1. Goals, Non-Goals & Guiding Principles

### Goals
1. **Preserve all high-level functionality and wire contracts** of `tools/lobby-bridge/`:
   - Browser (`web/`) and native Steam Frame (`frame/`) `/page` WebSocket protocol (all 15 ops, events, close codes `4401`/`4409`, multi-agent sessions, chat log, hosted ACP frames, and Agent UI panel frames).
   - Full MCP room toolset (17 room tools + 2 hosted-only panel tools) over Streamable HTTP (`/mcp`), `--stdio`, and stdio proxy (`mcp-stdio`), plus plain HTTP `/api/*` REST routes.
   - ACP-hosted coding agent lifecycle, fail-closed permission classifier, asking-mode enforcement, auto-approve switch & voice host commands, `UiWorkspace` live-reload & validation (100% parity with `protocol/agent-ui-vectors.json`), `UiRuntime` state/timers/actions, and per-turn `ChangeSessions` (Keep/Undo).
   - Push-to-talk speech transcription (WAV validation, hallucination/timestamp stripping, local CLI, HTTP servers, relay, and probe tool).
2. **Make Local and Remote operation first-class** across **ACP**, **MCP**, **Speech (STT)**, and the **VR Client Link (`/page`)** inside the same binary—eliminating ad-hoc SSH tunnels, port-forward scripts, and multi-script installs.
3. **Eliminate the Node.js runtime dependency for the bridge itself:** ship one static/low-dependency native executable per platform (Windows x64/ARM64, macOS Apple Silicon/Intel, Linux x64/ARM64 incl. Steam Frame) with all static assets (`agents.json`, `AGENTS.md`, `recipes/*.md`) embedded at compile time.
4. **Design idiomatically in Rust:** use Tokio actors/channels, `CancellationToken`, RAII cleanup, POSIX process groups / Windows Job Objects, and pure-Rust TLS (`rustls`, zero OpenSSL)—do **not** port Node.js implementation artifacts (`AsyncLocalStorage`, `WeakMap`, manual UTF-16 surrogate slicing, or `taskkill` races).
5. **Share normative Rust protocol crates with `frame/`:** extract pure-Rust crates for Agent UI validation and the `/page` wire contract so the Rust bridge and Steam Frame's upcoming Wave 3 / P7 integration share one tested source of truth.

### Non-Goals
- **No embedded JavaScript runtime for `--stt-module`:** arbitrary in-process JS module loading is dropped (replaced cleanly by declarative HTTP adapter flags and out-of-process `--stt-cmd` scripts; see §5.3).
- **No rewriting the Windows desktop input helper (`tools/desktop-agent/desktop-agent.ps1`) in Rust:** keep the PowerShell helper scoped as-is; only bump it (`$ProtocolVersion = 8`) to launch the native bridge `.exe` directly alongside legacy Node links during transition.
- **No agent OS sandboxing in v1:** as documented in `docs/ACP-AGENT-UI.md` §6.4, ACP permissions remain advisory; the bridge enforces its own `fs/*`, `ui/`, and tool boundaries fail-closed. (OS sandbox wrappers such as `bwrap`/`sandbox-exec`/restricted tokens remain an optional future flag.)
- **No peer-to-peer wire changes:** `protocol/world.md` and `protocol/schema.json` are untouched; the bridge remains local to one player's side (or their own LAN/Tailnet).

### Guiding Principles
- **Secure by default, opt-in for remote:** listening binds to `127.0.0.1` by default; any non-loopback listener requires explicit opt-in flags and mandatory Bearer authentication (refusing to start without credentials, mirroring `stt-relay`'s current rule).
- **Fail closed on ambiguity:** unknown `rawInput` fields in ACP permission requests, unrecognized permission modes, symlinks inside `ui/`, and non-loopback `Host` headers all fail closed.
- **Resilient to upstream protocol evolution:** `session/update` notifications and incoming ACP requests are intercepted/parsed leniently so unknown future ACP variants never crash a session (carrying forward the `@agentclientprotocol/sdk` lesson recorded in `agents/memory/agent-world.md`).
- **Zero secrets in process arguments or logs:** tokens and API keys flow through `0600` files, environment variables, or HTTP headers—never CLI argv (visible to other OS users) and never `bridge.log`.

---

## 2. Inventory of Current Functionality (Carry Over vs. Redesign)

| Current Node Artifact | Responsibility & Key Limits | Rust Equivalent & Redesign Notes |
|---|---|---|
| `bin/lobby-bridge.js` | CLI entry, `--port` (`47810`), `--origin`, `--stdio`, `--pair`, `--new-token`, `--config-dir`, `--link-helper`, `--unlink-helper`, `--from-helper <log>` (`256 KiB` cap), `--stt-*`, `--acp-*` | Single binary `vr-lobby-bridge` with `clap` 4 subcommands: `serve`, `pair`, `link-helper`, `unlink-helper`, `mcp-stdio`, `acp-relay`, `stt-relay`, `stt-check`, `providers`, `update`. Preserves legacy config dir (`vr-lobby-bridge/token`). |
| `bin/lobby-bridge-mcp-stdio.js` + `src/acp/mcpStdio.js` | Stdio ↔ Streamable HTTP MCP proxy; reads `LOBBY_MCP_QUERY` from env; captures `protocolVersion`; terminates session on EOF | `vr-lobby-bridge mcp-stdio --url <url>` subcommand. Extended to support authenticated remote HTTPS/HTTP `/mcp` via `LOBBY_MCP_TOKEN` env var (never argv). |
| `bin/stt-relay.js` + `src/relay.js` | HTTP multipart WAV server (`POST /inference`, `2 MiB` body cap, default port `8090`, mandatory `LOBBY_STT_KEY` on non-loopback) invoking `--stt-cmd` | `vr-lobby-bridge stt-relay` subcommand on `axum`. Adds optional TLS (`--tls-cert`/`--tls-key`), `/v1/audio/transcriptions` alias, and optional upstream HTTP forwarding. |
| `bin/stt-check.js` | CLI WAV normalizer (arbitrary RIFF/WAVE chunks → canonical 44-byte 16 kHz mono PCM16 header) + HTTP probe | `vr-lobby-bridge stt-check <target> <file.wav>` subcommand. Tests either an HTTP URL or a local `--stt-cmd` directly. |
| `src/bridge.js` | HTTP/WS server (`/page`, `/mcp`, `/api/*`), `MAX_SESSIONS = 32` LRU eviction, `AGENT_SILENT_MS = 60s`, `AGENT_QUIET_MS = 300s`, `MAX_CHAT_MESSAGES = 200`, `8 MiB` WS/MCP caps, `256 KiB` API cap, `Script` (`api`) synthetic agent | `axum` 0.8 + `rmcp` v3 `StreamableHttpService` + `BridgeHub` Tokio actor. Replaces `AsyncLocalStorage` caller-abort tracking with request-scoped `CancellationToken`s. |
| `src/pageLink.js` | Single active `/page` WS, close `4409` on takeover, `id`-correlated RPC (`5s` default timeout, `30s` asset put), `page_gone` on disconnect | `PageLink` Tokio task + `oneshot` pending map (`HashMap<u64, PendingOp>`). Strict `8 MiB` frame cap, `perMessageDeflate` disabled. |
| `src/queues.js` | `RequestQueue` (FIFO, cap `50`, targeted `to` or broadcast, abort-safe waiters) + `EventRing` (cap `500`, `dropped`/`remaining`) | `queues.rs` inside `BridgeHub`: `VecDeque` + `oneshot` waiters cancelled cleanly on HTTP/MCP drop so no request is ever lost. |
| `src/protocol.js` | Source of truth for `/page` JSON frames, 15 `PageOps`, 13 `API_OPS`, `CLOSE_BAD_TOKEN=4401`, `CLOSE_REPLACED=4409`, limits (`MAX_REQUEST_CHARS=4000`, `MAX_SAY_CHARS=500`, `MAX_AGENT_NAME_CHARS=24`), validators | Extracted into shared pure-Rust crate **`vr-lobby-bridge-proto`** (also consumed by `frame/crates/rules/src/bridge.rs`). |
| `src/security.js` | Loopback `Host` check, `--origin` parser (no wildcards), SHA-256 + `timingSafeEqual` token check, `0700`/`0600` token persistence | `security.rs`: `subtle::ConstantTimeEq` over SHA-256 digests (`sha2`), `0700`/`0600` POSIX perms, opt-in non-loopback + TLS policy enforcement. |
| `src/tools.js` + `src/rulesTools.js` | 17 room MCP tools (`world_*`, `lobby_*`, `rules_*`; `lobby_set_name` omitted for hosted; `lobby_next_request` 10 s progress notifications) + 2 hosted-only panel tools (`ui_check`, `ui_screenshot`) | `mcp/tools.rs` + `mcp/rules_tools.rs` using `rmcp` v3 `#[tool_router]` + `schemars` strict schemas (`additionalProperties: false`). Adds optional hosted-only `ui_read`/`ui_write`/`ui_delete` for generic remote ACP endpoints. |
| `src/assets.js` | `MAX_ASSET_BYTES=4 MiB`, `MAX_ASSETS=64`, `MAX_ASSETS_BYTES=48 MiB`, 7 MIME types + magic-byte sniffer, absolute-path bounded file read, raw binary `POST /api/asset` | `assets.rs`: reuses limit constants from `vr-lobby-proto`; disables `path`-based reads for remote `/mcp` callers (forcing `data_b64`). |
| `src/transcribe.js` | 16 kHz mono PCM16 WAV check (`≤ 30s`), `cleanTranscript`, serial execution + `3` waiting (`stt_busy`), `60s` timeout, `--stt-cmd`, `--stt-url`, `--stt-module` | `stt/`: preserves `--stt-cmd` (RAII `tempfile::TempDir` `0700` + `0600` WAV) and `--stt-url` (`reqwest` + `rustls`, no redirects). **Drops `--stt-module`**; adds declarative HTTP format/header/response flags. |
| `src/hosted.js` | Ties ACP host + `UiHost` + page/chat; `?acp=<nonce>` session isolation; `MAX_WAITING=20` queue; restart backoff (2 fails in `60s` → manual Restart only); `ui_screenshot` (`2/s` cap); `UNASKED_ROOM_TOOLS` (17 tools, excluding `world_upload_asset`); caption suppression if `lobby_say` used | `hosted.rs` Tokio coordinator actor. Extended to drive either local ACP, direct remote ACP, or `acp-relay`, plus provider switching & `configOptions` forwarding. |
| `src/acp/*` (`host.js`, `modes.js`, `permissions.js`, `workspaceFs.js`, `sessionStore.js`, `launch.js`, `catalog.js`, `argv.js`, `naming.js`, `text.js`) + `agents.json` | ACP v1 client, strict/lenient stream filtering, `SessionModes` (`modes` + `configOptions`), fail-closed `decidePermission`, `WorkspaceFs` (`128 KiB` write / `1 MiB` read / `2 MiB` & `1000` entries `ui/` cap), `.session.json`, Windows `.cmd` safe launch + `taskkill`, POSIX `-pid` kill loop, `agents.json` (7 entries) | `acp/` module using `agent-client-protocol` + lenient `session/update` envelope. **Redesigned teardown:** Windows Job Objects (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` via `windows-sys`) & POSIX `setpgid` + `-pid` reaping. `agents.json` embedded via `include_str!`. |
| `src/hostCommands.js` | Voice-only host commands (`auto approve on/off`, `turn on/off`, `enable/disable`) | `host_commands.rs`: exact Unicode normalization + phrase matching; never applied to typed text. |
| `src/ui/*` (`schema.js`, `compose.js`, `runtime.js`, `changes.js`, `workspace.js`, `index.js`, `seed/*`) | `PanelDoc` validation/composition (passing 284 vectors in `protocol/agent-ui-vectors.json`), `fs.watch` + `1s` stat poll, `state.json` + deadline timers (`250ms` floor, `8` timers), whitelisted actions (`20/s`, `8` invokes in flight), `.snapshots/pending.json` Keep/Undo, `AGENTS.md` + 6 `recipes/*.md` | Validation/composition/formatting extracted into shared crate **`vr-lobby-agent-ui`**; watcher (`notify` + `1s` fallback), `UiRuntime`, `ChangeSessions`, and embedded `seed/*` (`include_str!`) in bridge `ui/` module. |
| `src/helperLink.js` | Writes `%LOCALAPPDATA%\VRLobbyHelper\bridge.json` (`HELPER_VERSION=7`), validates options before writing | `helper_link.rs`: writes native binary link (`version: 2`, `bin` instead of `node`+`script`) targeting helper `$ProtocolVersion = 8`. |
| `examples/` (`01`–`08`, `assets/`, `run-example.js`, `keep-score.js`) | Worked Agent World scenes, tested by `web/src/world/examples.test.ts` and `frame/crates/rules/tests/{table,sandbox}_tests.rs` | Keep JSON/asset fixtures intact (shared path; see §9 & §10) and optionally offer `vr-lobby-bridge run-example` or retain lightweight fixtures without needing Node in production. |

---

## 3. Binary & Workspace Layout

### 3.1 Single Binary & Subcommands (`vr-lobby-bridge`)

Binary name: **`vr-lobby-bridge`** (matching `vr-lobby-daemon`, `vr-lobby-xr`, `vr-lobby-update`, `vr-lobby-moonlight`). Release archives can also include or document a short `lobby-bridge` symlink/alias if desired.

Running `vr-lobby-bridge` with flags directly (e.g. `vr-lobby-bridge --origin ...`) may default to `serve` (or use `serve` explicitly) so muscle memory and helper args stay concise.

```text
vr-lobby-bridge
  serve [flags]           Start the lobby bridge (HTTP /mcp, /api/*, WS /page, optional --stdio, ACP, STT)
  mcp-stdio --url <url>   Stateless stdio <-> Streamable HTTP MCP proxy (local or authenticated remote)
  acp-relay [flags]       Remote ACP host relay (multiplexed WS: ACP + reverse MCP tunnel + ui/ sync)
  stt-relay [flags]       Remote STT HTTP server (multipart WAV -> local --stt-cmd or upstream URL)
  stt-check <target> <wav> Probe a local --stt-cmd or remote --stt-url with a canonicalized WAV file
  pair [flags]            Print pairing token and lobby pairing URL(s) (with --new-token, --tailnet)
  link-helper [serve-args] Windows: validate flags and register this binary in %LOCALAPPDATA%\VRLobbyHelper\bridge.json
  unlink-helper           Windows: remove bridge.json from the helper folder
  providers <subcmd>      Manage named local/remote ACP and STT providers in config.toml (list|add|remove|test|default)
  update [flags]          Optional: check/install signed GitHub Release update (bridge-v<semver>)
```

### 3.2 Cargo Workspace Placement & Crate Sharing with `frame/`

Three options were evaluated against the repository's existing Rust structure (`frame/Cargo.toml` and `sidecars/moonlight/Cargo.toml`):

| Option | Pros | Cons |
|---|---|---|
| **A. Add to `frame/Cargo.toml`** | Single Cargo workspace and `Cargo.lock` for all Rust code. | **Disqualifying:** `frame/` depends on Linux/SteamOS-only system libraries (`ash`, `libpipewire`, `libopenal`, `libxcb`, `rquickjs` bindgen), uses `panic = "abort"`, and `.github/workflows/release-frame.yml` runs `cargo build --release --locked --workspace` on `ubuntu-24.04-arm`. Putting Windows/macOS bridge crates (`axum`, `rmcp`, `agent-client-protocol`, `windows-sys`) in `frame/` slows Frame releases and makes Windows/macOS builds awkward. |
| **B. Completely separate `tools/lobby-bridge-rs/` with no shared crates** | Zero coupling to `frame/`. | Duplicates `/page` protocol types (already in `frame/crates/rules/src/bridge.rs`) and duplicates `PanelDoc` validation/formatting when `frame/` builds Wave 3 / P7 (`ACP-AGENT-UI`). |
| **C. Standalone workspace `bridge/` + pure-Rust shared crates (Recommended)** | Matches the repo's existing standalone-workspace precedent (`sidecars/moonlight/`); builds fast on Windows/macOS/Linux with zero Vulkan/PipeWire/OpenAL deps; allows `frame/` to depend on shared pure-Rust protocol crates via path dependencies (`../../bridge/crates/...`) and `bridge/` to read world/asset limit constants from `../frame/crates/proto`! | Two `Cargo.lock` files to keep tidy (already the case with `frame/` + `sidecars/moonlight/`). Path crates shared across workspaces must keep minimal, pure-Rust dependencies (`serde`, `serde_json`, `anyhow`). |

**Recommendation (Option C):** Create a standalone Cargo workspace at **`bridge/`** (with `edition = "2021"`, `resolver = "2"`, matching `frame/` and `sidecars/moonlight/`, or `edition = "2024"` once the repo MSRV is bumped), structured as:

```text
bridge/
  Cargo.toml                       # [workspace] members = ["crates/*"]
  Cargo.lock
  crates/
    agent-ui/                      # vr-lobby-agent-ui (pure Rust, zero async/OS deps)
      Cargo.toml                   # serde, serde_json, indexmap (for deterministic key order)
      src/
        lib.rs
        schema.rs                  # PanelDoc, Widget, Layout, LIMITS, validate_widget, validate_layout
        compose.rs                 # compose(), ValidCache last-valid fallback, warnings
        format.rs                  # format_value() (JS-compatible rounding), sanitize_text()
      tests/
        vectors.rs                 # Runs all 284 vectors from ../../../protocol/agent-ui-vectors.json
    bridge-proto/                  # vr-lobby-bridge-proto (pure Rust, zero async/OS deps)
      Cargo.toml                   # serde, serde_json, vr-lobby-proto (path = "../../../frame/crates/proto")
      src/
        lib.rs
        page.rs                    # BridgeMessage, PageMessage, PageOps (all 15 ops), AgentInfo, ChatMessage,
                                   # HostedAgent, Permission, Change, close codes 4401/4409, additive remote fields
        pairing.rs                 # parse_bridge_address, parse_agent_fragment, tailnet host validation
        wav.rs                     # 16 kHz mono PCM16 canonical 44-byte WAV validator & RIFF re-packer
    vr-lobby-bridge/               # Main binary crate (plus library root for integration tests)
      Cargo.toml
      assets/                      # Compiled into binary via include_str!
        agents.json
        seed/
          AGENTS.md
          recipes/*.md
      src/
        main.rs                    # clap CLI dispatch, logging setup (--from-helper 256 KiB bounded log)
        config.rs                  # config.toml + providers registry + env/CLI layering + exact OS config dirs
        security.rs                # token file (0600), constant-time compare, Host/Origin/TLS guards
        hub.rs                     # BridgeHub actor: sessions, agents, chat log (200), RequestQueue, EventRing
        page_link.rs               # /page WS handler + PageLink RPC correlator (5s/30s timeouts, 4401/4409)
        http.rs                    # axum router (/page, /mcp, /api/*), body caps, optional tokio-rustls
        api.rs                     # Plain REST /api/* (17 routes) + Script (api) synthetic agent
        assets.rs                  # Asset MIME sniffer, local bounded reader, remote path-upload block
        mcp/
          mod.rs                   # rmcp v3 server wiring, ?acp=<nonce> & remote Bearer auth, 32-session LRU
          tools.rs                 # 14 core world/lobby tools + hosted-only ui_* tools
          rules_tools.rs           # rules_load, rules_unload, rules_list (verified against web examples test)
          stdio_proxy.rs           # `mcp-stdio` subcommand (local + remote auth)
        stt/
          mod.rs                   # SttService serial queue (1 active + 3 waiting, 60s timeout) + clean_transcript
          cmd.rs                   # Local --stt-cmd (0700 tempdir, 0600 WAV, RAII drop, tree kill)
          http.rs                  # --stt-url flexible HTTP adapter (multipart | raw-wav, json | text, headers)
          relay.rs                 # `stt-relay` subcommand (axum + optional TLS)
          check.rs                 # `stt-check` subcommand
        acp/
          mod.rs                   # AcpTransport trait (LocalStdio | RemoteHttpWs | RelayTunnel)
          host.rs                  # AcpHost state machine, lenient session/update interceptor, turns, timeouts
          catalog.rs               # Embedded agents.json loader + custom command resolution
          argv.rs                  # Shell-free command splitter preserving Windows backslashes
          launch.rs                # Cross-platform spawn: POSIX setpgid/-pid; Windows Job Objects + safe .cmd quoting
          modes.rs                 # SessionModes (modes + configOptions), asking-mode enforcement, thinking filter
          permissions.rs           # Fail-closed rawInput classifier, extensible MCP tool recognizer, detail formatting
          workspace_fs.rs          # fs/read_text_file & fs/write_text_file confined to cwd / ui/
          session_store.rs         # .session.json persistence keyed by SHA-256(provider/cmd + cwd)
          naming.rs                # name_of_command, name_of_agent
          text.rs                  # clean_line, clean_text, clip (char-boundary safe)
          relay_proto.rs           # Multiplexed WS wire protocol for `acp-relay`
          relay_server.rs          # `acp-relay` subcommand server (remote ACP + local MCP shim + ui/ sync)
          relay_client.rs          # Local bridge client side of `acp-relay`
        ui/
          mod.rs                   # UiHost coordinator (workspace + runtime + changes)
          workspace.rs             # Embedded seeding (0444), symlink-safe reads, notify + 1s fallback poll
          runtime.rs               # state.json atomic persistence, deadline timer scheduler, whitelisted actions
          changes.rs               # .snapshots/pending.json Keep/Undo with skipped-path safety
        hosted.rs                  # HostedCoordinator: BridgeHub <-> AcpHost <-> UiHost, 20-req queue, restart breaker
        host_commands.rs           # Voice-only auto-approve command parser
        helper_link.rs             # Windows helper bridge.json v2 writer + installed version check
        update.rs                  # Optional self-update (bridge-v<semver>, Ed25519 + SHA256SUMS)
      tests/
        fixtures/
          acp_mock_agent.rs        # Native Rust mock ACP agent binary (replaces acp-mock-agent.js)
        *.rs                       # Unit + integration suites mirroring all 16 Node test files
```

**Why `vr-lobby-proto` is safe to import from `bridge/`:** `frame/crates/proto/Cargo.toml` depends *only* on `anyhow`, `serde`, and `serde_json` (with optional `tokio`). Importing it in `vr-lobby-bridge-proto` gives the bridge compile-time access to `WORLD_MAX_*` and `WORLD_ASSET_*` constants without pulling in a single Linux/Vulkan/audio dependency. When `frame/` later implements Wave 3 / P7, `frame/crates/ui` and `frame/crates/rules` can depend on `vr-lobby-agent-ui` and `vr-lobby-bridge-proto` directly—eliminating all Rust-side duplication.

---

## 4. Core Architecture & Module Design

### 4.1 Concurrency & Actor Ownership Model (Tokio)

Node.js relies on single-threaded event-loop interleaving; in Rust, naive `Arc<Mutex<Everything>>` invites deadlocks across `.await` points. Instead, state is partitioned into **four single-owner Tokio actors** communicating via bounded `mpsc` channels and `oneshot` replies:

```text
  ┌─────────────────────────┐     axum HTTP/WS (multi-task, rustls optional)
  │ /page WS   /mcp  /api/* │──────────────────────────────────────────────┐
  └───────────┬─────────────┘                                              │
              │ mpsc                                                       ▼
              ▼                                                ┌───────────────────────┐
  ┌───────────────────────┐     oneshot RPC + events           │      BridgeHub        │
  │     PageLink Task     │◄──────────────────────────────────►│ - known agents        │
  │ - active WS sink/strm │                                    │ - chat VecDeque(200)  │
  │ - pending op map      │                                    │ - RequestQueue(50)    │
  │ - 5s / 30s timeouts   │                                    │ - EventRing(500)      │
  └───────────────────────┘                                    │ - MCP session table   │
                                                               └─────┬───────────┬─────┘
                                                                     │           │
                       mpsc (speech wav)                             │           │ mpsc (requests,
              ┌──────────────────────────────────────────────────────┘           │ ui_input, perm,
              ▼                                                                  │ cancel, restart)
  ┌───────────────────────┐                                                      ▼
  │      SttService       │                                    ┌───────────────────────┐
  │ - Semaphore(1)        │                                    │   HostedCoordinator   │
  │ - max 3 waiting       │                                    │ - AcpHost (transport) │
  │ - 60s timeout + RAII  │                                    │ - UiHost (workspace,  │
  └───────────────────────┘                                    │   runtime, changes)   │
                                                               │ - 20-req queue        │
                                                               └───────────────────────┘
```

Key Rust concurrency patterns:
- **Zero lock held across `.await`:** `BridgeHub` runs in a single `tokio::select!` loop handling commands, periodic 30 s agent-activity sweeps, and cancellation notifications. Queries (`list_agents`, `drain_events`, `push_request`) complete in microseconds with zero lock contention.
- **Request-scoped cancellation for `lobby_next_request`:** Instead of Node's `AsyncLocalStorage`, each HTTP `/mcp` or `GET /api/next_request` handler attaches a drop guard / `CancellationToken` that cancels on client disconnect or MCP `notifications/cancelled`. When `RequestQueue` pops a waiter whose `oneshot` receiver has dropped, it immediately skips it and checks the next waiter—guaranteeing a player request is never delivered to a dead caller.
- **Ordered ACP stream handling:** The ACP transport reader task processes incoming NDJSON/WS lines strictly in arrival order before dispatching notifications and RPC responses, preserving the invariant from `host.js` that `current_mode_update` / `config_option_update` notifications emitted adjacent to `session/set_mode` responses are absorbed in exact wire order.
- **Dedicated stdin-EOF watcher for `--from-helper`:** On Windows, `tokio::io::stdin()` uses a background blocking pool that can stall process exit. In `--from-helper` mode, spawn a tiny `std::thread` reading `std::io::stdin()` until `Ok(0)` or `Err(_)`, which triggers a root `CancellationToken` for graceful shutdown (closing ACP Job Objects, deleting temp WAVs, flushing `state.json`) well within the helper's `3000 ms` exit timeout.

### 4.2 Crate Stack

Aligning with `frame/Cargo.toml`, `sidecars/moonlight/Cargo.toml`, and verified Rust ecosystem crates:

| Concern | Crate(s) | Notes |
|---|---|---|
| Async runtime | `tokio` 1 (`rt-multi-thread`, `macros`, `net`, `io-util`, `process`, `sync`, `time`, `signal`, `fs`) + `tokio-util` (`CancellationToken`) | Matches `frame/`. |
| HTTP & WebSockets | `axum` 0.8 (`ws`, `multipart`), `tower-http` (`limit`), `tokio-tungstenite` 0.30 (`rustls-tls-webpki-roots`), `reqwest` (`rustls-tls`, `multipart`, `stream`) | Pure-Rust TLS everywhere; zero `libssl`. |
| Optional TLS Server | `tokio-rustls` + `rustls-pemfile` (optional `rcgen` if self-signed dev certs are desired) | Used only when `--tls-cert`/`--tls-key` is passed for remote modes. |
| MCP SDK | `rmcp` v3 (`server`, `client`, `macros`, `transport-io`, `transport-child-process`, `transport-streamable-http-server`, `transport-streamable-http-client-reqwest`) + `schemars` | Official Rust MCP SDK; integrates directly with `axum` Router. |
| ACP SDK | `agent-client-protocol` (`agent-client-protocol-schema`, `agent-client-protocol-http`) | Official Rust ACP SDK; wrapped behind an internal `AcpTransport` adapter with lenient `serde_json::Value` handling for `session/update` & `request_permission`. |
| Serialization & Config | `serde` 1, `serde_json` 1, `toml` 0.8, `indexmap` 2 | `indexmap` preserves deterministic property order in normalized `PanelDoc` JSON. |
| CLI & Logging | `clap` 4 (`derive`), `tracing` + `tracing-subscriber` (`env-filter`) | Logs strictly to `stderr` (never `stdout`, protecting `--stdio` & `mcp-stdio`); custom bounded `256 KiB` file writer for `--from-helper <log>`. |
| Filesystem & Watching | `notify` (v7/v8), `tempfile` 3, `directories`, `which` | `notify` + `1s` metadata signature fallback; `tempfile` for `0700` speech dirs. |
| Crypto & Security | `sha2` 0.10, `hex` 0.4, `base64` 0.22, `subtle` 2, `rand` 0.8/0.9, `ed25519-dalek` 3 | Constant-time token checks; matches `frame/` crypto primitives. |
| OS Process Control | `libc` 0.2 (Unix `setpgid`/`killpg`), `windows-sys` (`Win32_System_JobObjects`, `Win32_System_Threading`, `Win32_Foundation`) | Clean process-tree teardown on all platforms. |
| Self-Update (optional) | `self_update` 1.4 (`rustls`, `github`, `archive-tar`, `archive-zip`, `checksums`) | Reuses `frame/crates/update` verification design. |

### 4.3 Embedded Assets & Configuration Compatibility

- **Embedded assets (`include_str!`):** `agents.json`, `seed/AGENTS.md`, and all 6 files in `seed/recipes/*.md` are compiled into `vr-lobby-bridge`. A unit test verifies every JSON block in `AGENTS.md` and `recipes/*.md` validates cleanly (preserving `test/ui.vectors.test.js`).
- **Config directory compatibility (important trap):** `directories::ProjectDirs` appends an extra org/qualifier folder on macOS (`com.org.app`) and `Roaming/<org>/<app>/config` on Windows. To preserve 100% compatibility with existing pairing tokens written by Node `src/security.js`, compute `default_config_dir()` explicitly using `directories::BaseDirs`:
  - Windows: `%APPDATA%\vr-lobby-bridge`
  - macOS: `~/Library/Application Support/vr-lobby-bridge`
  - Linux: `$XDG_CONFIG_HOME/vr-lobby-bridge` (fallback `~/.config/vr-lobby-bridge`)
- **Configuration files in `<config-dir>/`:**
  - `token` (`0600`): 32 random bytes base64url (identical to Node—existing paired browsers stay paired across migration!).
  - `config.toml` (`0600`, optional): structured defaults for origins, port, remote bind/TLS, STT settings, and named ACP/STT `[providers.<name>]` entries.
  - Precedence: **CLI flags > environment variables (`LOBBY_*`) > `config.toml` > built-in defaults**.
  - Secrets (`LOBBY_STT_KEY`, `LOBBY_RELAY_KEY`, `LOBBY_MCP_TOKEN`, provider Bearer tokens) are referenced by `token_env = "ENV_VAR"` or `token_file = "/path/to/secret"` in `config.toml`, never stored in world-readable files or passed via argv.

---

## 5. Local & Remote Matrix (First-Class Design)

Every subsystem is designed symmetrically for **local** (single VR PC) and **remote** (multi-machine LAN/Tailnet, e.g., Windows VR PC + Mac dev machine, or Steam Frame standalone headset + home workstation) operation—using only `vr-lobby-bridge` subcommands and zero SSH wrappers.

| Capability | Local Mode (Default) | Remote Mode (Opt-In, First-Class) |
|---|---|---|
| **ACP Agent** | Local stdio subprocess (`agents.json` catalog or custom command) with POSIX process groups / Windows Job Objects | **(A) `acp-relay` subcommand** (multiplexed WS: ACP + reverse MCP tunnel + `ui/` sync — zero SSH); **(B) Direct remote ACP** (`ws`/`wss` or Streamable `http`/`https` via `agent-client-protocol-http` + Bearer/headers) |
| **MCP Tools** | Loopback Streamable HTTP `http://127.0.0.1:47810/mcp`, `--stdio`, and `mcp-stdio` proxy | **(A) Tunneled MCP** through `acp-relay` (zero inbound ports on VR PC); **(B) Authenticated remote `/mcp`** (`--mcp-bind` + mandatory Bearer token + optional TLS, with `path` uploads disabled); **(C) Remote `mcp-stdio --url https://...`** |
| **Speech (STT)** | Local CLI (`--stt-cmd`) with `0700`/`0600` temp WAV or local HTTP daemon (`--stt-url http://127.0.0.1:...`) | Remote HTTP (`--stt-url` + `LOBBY_STT_KEY`, declarative multipart/raw-wav/header options) + built-in **`stt-relay`** (with optional TLS) + **`stt-check`** |
| **VR Client (`/page`)** | Loopback WS `ws://127.0.0.1:47810/page?token=...` (browser `Origin` allowlist + loopback `Host`) | Opt-in **`--page-bind <ip:port>`** (Tailnet/LAN) + optional **`--tls-cert`/`--tls-key` (`wss://`)** + **`--allow-native-client`** (for Steam Frame `vr-lobby-daemon` without browser `Origin` header) |

### 5.1 ACP (Local & Remote)

#### Internal Transport Abstraction
`AcpHost` drives ACP v1 against an abstract `AcpTransport` trait (`send(Value)` / `recv() -> Option<Value>` / `close()`), so permission checks, asking-mode guards, turn queues, `UiHost`, and `ChangeSessions` behave identically across local and remote backends:

1. **Local Stdio (`LocalStdioTransport`):**
   - Resolves catalog names (`opencode`, `claude`, `codex`, `pi`, `cursor`, `copilot`, `qwen` from embedded `agents.json`) or splits custom commands via `argv::split_command_line` (preserving Windows backslashes like `C:\Tools\agent.exe`, unlike POSIX-only `shlex`).
   - Strips all `LOBBY_*` environment variables before applying catalog `askEnv` (when not `--acp-allow-auto-mode`).
   - **Process-tree teardown:**
     - **POSIX:** `pre_exec` calls `setpgid(0, 0)`; `close()` signals `-pid` with `SIGTERM`, polls group liveness (`kill(-pid, 0)`) up to `kill_grace_ms` (`2s`), escalates to `SIGKILL`, and bounds orphan wait (`500 ms`), matching `host.js`.
     - **Windows:** creates an unnamed **Job Object** (`CreateJobObjectW`) configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, spawns the child suspended (or assigns immediately via `AssignProcessToJobObject`), and calls `TerminateJobObject` on shutdown. Even if the bridge crashes or is killed by Task Manager, the Windows kernel automatically terminates the entire agent process tree (`npx.cmd` → `node.exe` → child shells) with zero race conditions!
     - **Windows `.cmd`/`.bat` shims:** resolves executable via `PATH`/`PATHEXT` (never `cwd` for bare names, preventing workspace hijacking). If the resolved target is `.cmd`/`.bat`, validates every argument against `UNSAFE = [%^&|<>"!\x00-\x08\x0A-\x1F\x7F]` and launches via `%COMSPEC% /d /s /c "..."` with `raw_arg` (Rust `CommandExt::raw_arg`), preserving exact safety parity with `src/acp/launch.js`.

2. **Remote Option A — Built-in `acp-relay` Subcommand (Recommended Remote Path, Zero SSH):**
   Designed for the common VR setup: Windows VR PC running the lobby browser (or Steam Frame headset), while the user's coding agents (`claude`, `codex`, `opencode`) live on a Mac or Linux workstation on the same LAN or Tailnet.

   ```text
   VR PC (or Steam Frame)                            Remote Workstation (Mac / Linux)
   ┌─────────────────────────────────┐               ┌───────────────────────────────────┐
   │ vr-lobby-bridge serve           │  1 WSS / WS   │ vr-lobby-bridge acp-relay         │
   │  ├─ /page  ◄──► VR Client       │  (Bearer key) │  ├─ Local ACP subprocess (stdio)  │
   │  ├─ UiHost (authoritative state │◄─────────────►│  ├─ Localhost ephemeral /mcp      │
   │  │   & .snapshots/ Keep/Undo)   │  3 mux lanes: │  │   (or mcp-stdio shim)          │
   │  └─ McpServer (room + ui_*)     │   1. acp      │  └─ Remote workspace mirror       │
   └─────────────────────────────────┘   2. mcp      │     (AGENTS.md, recipes/, ui/)    │
                                         3. ui_sync  └───────────────────────────────────┘
   ```

   - **Server (`vr-lobby-bridge acp-relay`):**
     - Flags: `--host <ip>` (default `127.0.0.1`), `--port <n>` (default `47820`), `--tls-cert` / `--tls-key`, `--allow-agent <catalog-name>` (allowlist of agents the relay permits launching, or `--agent <spec>` fixed single agent; **never lets a remote caller execute arbitrary shell commands unless explicitly opted in with `--allow-custom-command`**!), `--workspace-root <dir>`.
     - Refuses to bind non-loopback without `LOBBY_RELAY_KEY` (constant-time Bearer auth).
     - Serves `GET /relay/v1` WebSocket upgrade (one active session per workspace slot, configurable max).
   - **Three multiplexed channels over one WebSocket** (tagged JSON envelope `{ "ch": "acp" | "mcp" | "ui_sync" | "ctrl", ... }`, max frame `8 MiB`):
     1. **`acp` channel:** Bidirectional raw ACP JSON-RPC frames between local `AcpHost` and remote agent subprocess. Local `AcpHost` retains full control over `session/request_permission` (rendered in VR), asking-mode enforcement, turn timeouts, and auto-approve!
     2. **`mcp` channel (reverse tunnel):** `acp-relay` binds an ephemeral loopback HTTP port `127.0.0.1:0/mcp` (protected by a per-process nonce) and hands that to the remote ACP agent's `session/new` `mcpServers` (or via `vr-lobby-bridge mcp-stdio` if the agent lacks HTTP MCP). Every MCP call from the remote agent is tunneled *back* over the `mcp` WS lane into the local bridge's `McpServer` (with hosted-agent privileges, and with `world_upload_asset` `path` restricted or explicitly opted in to read from the remote host if enabled). **Zero inbound ports on the VR PC and zero SSH tunnels.**
     3. **`ui_sync` channel:** On attach, the local bridge sends `AGENTS.md`, `recipes/*.md`, and current `ui/` files to `acp-relay` (which writes them into its local workspace with symlink-safe atomic writes). While a turn runs, `acp-relay` watches `ui/` (via `notify` + end-of-turn scan) and streams file create/update/delete deltas (`≤ 64 KiB`/file, `≤ 2 MiB` total, ignoring dotfiles) back to the local bridge. The local `UiHost` validates, live-reloads, runs `ui_check`, and keeps authoritative `state.json` and `.snapshots/` (Keep/Undo). On Undo, local `UiHost` restores `ui/` and pushes the restored snapshot back over `ui_sync`. It provides an explicit `flush` barrier RPC invoked before `ui_check`, `ui_screenshot`, and `endTurn` so a remote agent editing `ui/` with its own tools never races against file sync. `acp-relay` also translates paths between its local workspace root and the bridge's workspace root on `session/new`, `session/load`, `fs/*`, `session/request_permission`, and `session/update`, keeping cross-OS combinations (Windows ↔ macOS/Linux) transparent.
   - **Resilience:** Heartbeat ping/pong (`15s`); on transient network drop, `acp-relay` holds the running agent session for a configurable grace window (`30s`) before tearing down the subprocess Job Object/process group cleanly.

3. **Remote Option B — Direct Standard Remote ACP Endpoint (`ws://`, `wss://`, Streamable `http://`, `https://`):**
   - For connecting directly to a third-party/hosted ACP server speaking standard ACP over HTTP/SSE or WebSocket (`agent-client-protocol-http`).
   - Configured via `--acp-url <url>` (plus `LOBBY_ACP_TOKEN` Bearer auth or custom headers in `config.toml`).
   - **Workspace & tools strategy when talking to a generic remote ACP server:**
     - If the remote ACP server honors ACP `clientCapabilities.fs.{readTextFile, writeTextFile}`, `fs/*` requests execute directly against the local bridge's `WorkspaceFs` (exact same live-reload & Undo!).
     - Because some remote ACP agents only invoke their own tools rather than client `fs/*`, the bridge can optionally register three bounded hosted-only MCP tools (`ui_read`, `ui_write`, `ui_delete` — enabled automatically for direct remote ACP or via `--acp-ui-mcp-tools`), enforced through the exact same `WorkspaceFs` guards (`ui/` only, active turn only, `128 KiB` file / `2 MiB` tree cap, atomic write).
     - `mcpServers` passed in `session/new` uses the bridge's opt-in remote `/mcp` URL (if configured with `--mcp-public-url` + Bearer header) or omits MCP if no reachable URL exists (logging a clear actionable warning).

#### Lenient ACP Framing Layer
Because `agent-client-protocol-schema` (like `@agentclientprotocol/sdk`) enforces typed enums that may reject newer agent updates, the bridge intercepts raw JSON-RPC frames at the transport boundary before handing typed requests to the SDK:
- `session/update` notifications are routed directly to a resilient `serde_json::Value` handler that extracts known variants (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `current_mode_update`, `config_option_update`) and ignores unknown variants without error.
- `session/request_permission` and `fs/*` requests are likewise inspected from raw JSON so unrecognized fields fail closed into a user permission prompt instead of causing a JSON-RPC deserialization error.

#### Multi-Provider Registry, Hot-Switching & ACP `configOptions`
Players often want to switch between a fast local/free agent (`opencode`), a strong remote workstation agent (`mac-claude` via `acp-relay`), or switch models inside a session:
- `config.toml` defines named `[providers.<id>]` blocks (local command, `acp-relay` URL, or direct ACP URL, plus optional `ask_mode`, `auto_modes`, `workspace`, `env`).
- CLI: `vr-lobby-bridge serve --acp-provider mac-claude` and `vr-lobby-bridge providers list|add|remove|test|default`.
- **Additive, backward-compatible `/page` extensions** (older web/Frame clients safely ignore unknown keys):
  - In `agent` event (`Bridge → Page`): optional `provider?: string`, `providers?: Array<{ id, name, transport: "local" | "relay" | "remote" }>`, and `config_options?: Array<{ id, name, category?, current, options: Array<{ value, name }> }>` (exposing non-mode ACP `configOptions` such as `category == "model"` or thinking level!).
  - New `Page → Bridge` events:
    - `{ "event": "agent_switch_provider", "provider": "<id>" }` — cleanly stops the current ACP host (preserving `ui/`, `state.json`, pending changes, and monotonic `counters`), starts the selected configured provider (never accepts arbitrary commands from the page!).
    - `{ "event": "agent_set_config", "config_id": "<id>", "value": "<val>" }` — calls `session/set_config_option`; if `config_id` is a permission-mode selector, it is **rejected** unless the target value passes `classify_mode == Asking` (never allowing the page or a panel to weaken the asking-mode guard).

### 5.2 MCP (Local & Remote)

1. **Local Streamable HTTP (`/mcp`):**
   - Mounted on `axum` using `rmcp` v3 `StreamableHttpService`.
   - Enforces loopback `Host`, rejects any request containing an `Origin` header (`403`), caps body at `8 MiB` (`2 * MAX_ASSET_BYTES`), caps active sessions at `32` (evicting the oldest idle session with `open == 0`).
   - Hosted agent isolation: recognizes `?acp=<nonce>` (or `X-Lobby-Acp-Nonce` header on `acp-relay` tunnel) via constant-time comparison against the current process's 24-byte random nonce. Only that session gets `ui_check` and `ui_screenshot` (and omits `lobby_set_name`, returning immediate guidance on `lobby_next_request`).
2. **Local `--stdio` Mode:**
   - `vr-lobby-bridge serve --stdio` runs `rmcp` `transport-io` connected directly to `BridgeHub` alongside `/page` and `/mcp`, redirecting all logs to `stderr` and terminating cleanly on stdin EOF.
3. **`mcp-stdio` Proxy Subcommand:**
   - `vr-lobby-bridge mcp-stdio --url http://127.0.0.1:47810/mcp` (or `https://host:port/mcp`).
   - Reads `LOBBY_MCP_QUERY` (appended to URL query, keeping `?acp=<nonce>` off process argv) and `LOBBY_MCP_TOKEN` (sent as `Authorization: Bearer <token>` for remote `/mcp`).
   - Speaks newline-delimited JSON-RPC on stdin/stdout, forwards over Streamable HTTP/SSE, tracks `Mcp-Session-Id` and `MCP-Protocol-Version` from the `initialize` response, returns JSON-RPC `-32000` errors on upstream failure instead of hanging, and sends `DELETE` to terminate the session on EOF.
4. **Opt-In Remote Authenticated `/mcp`:**
   - Enabled via `--mcp-bind <ip:port>` (or `--allow-remote-mcp` with shared bind) + mandatory `LOBBY_MCP_TOKEN` (or dedicated `mcp-token` file, separate from `/page` pairing token) + optional `--tls-cert`/`--tls-key`.
   - Still rejects `Origin` headers (never callable from browsers).
   - **Security invariant for remote MCP callers:** `world_upload_asset` with `path` is refused (`invalid: path uploads are only allowed for local agents; pass data_b64 with mime`) so a remote MCP caller cannot probe or exfiltrate files on the VR PC's filesystem.
5. **Plain HTTP REST (`/api/*`):**
   - Retains all 17 routes (`POST /api/{spawn,update,remove,clear,get,set_physics,say,asset_list,play_sound,screenshot,rules_load,rules_unload,rules_list}`, `POST /api/asset`, `GET /api/{assets,events,next_request}`) with Bearer pairing token auth, exact status-code mapping (`400`/`401`/`404`/`409`/`500`/`503`/`504`), `Cache-Control: no-store`, `256 KiB` JSON cap, `4 MiB` binary asset cap, and `Script` (`api`) synthetic agent listing.
6. **Tool Schema & Limit Parity:**
   - All 17 room tools + 2 hosted panel tools preserve exact names, strict schemas (`additionalProperties: false`), `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `lobby_next_request` 10-second `notifications/progress` ticks, and `rules_load`'s full inline language & 4 worked examples (keeping compatibility with `web/src/world/examples.test.ts`!).

### 5.3 Speech / STT (Local & Remote)

1. **Shared Pipeline (`stt/mod.rs`):**
   - Strict WAV validation (`vr-lobby-bridge-proto::wav`): base64 length ≤ `1_280_060`, exact 44-byte canonical RIFF/WAVE header, PCM format `1`, mono `1`, `16_000 Hz`, `16`-bit, data size `> 0`, even, ≤ `30 s` (`960_044` bytes total).
   - `clean_transcript`: strips Whisper-style `[00:00.000 --> 00:02.000]` timestamps, collapses control chars & whitespace, treats sound-only brackets/parens (`[BLANK_AUDIO]`, `(music)`) as empty (`stt_empty`), clamps to `4000` chars.
   - Concurrency: `Semaphore(1)` for serial recognition + atomic counter rejecting above `3` waiting (`stt_busy`), `60 s` per-recording timeout (`stt_timeout`), `256 KiB` output cap.
2. **Local CLI (`--stt-cmd "<cmd>"`):**
   - Parsed without a shell (`parse_command` validating `{file}` appears in an arg and never in `argv[0]`).
   - Creates `tempfile::Builder::new().prefix("lobby-speech-").tempdir()` (`0700` on Unix) and writes `speech.wav` (`0600`, `create_new(true)`). RAII drop guarantees deletion even on panic/timeout/shutdown.
   - Strips `LOBBY_STT_KEY` (and all `LOBBY_*`) from child env; hides console window on Windows (`CREATE_NO_WINDOW`); kills child process tree on timeout/cancel.
3. **Local or Remote HTTP (`--stt-url <url>`):**
   - Uses `reqwest` (`rustls-tls`, `redirect::Policy::none()`), rejects embedded URL username/password, sends `Authorization: Bearer $LOBBY_STT_KEY` when set.
   - Default mode matches `whisper.cpp` / OpenAI `/v1/audio/transcriptions`: multipart field `file` (`speech.wav`, `audio/wav`) + optional `model` (`--stt-model`), expecting 2xx JSON `{"text":"..."}` ≤ `256 KiB`.
4. **Clean Replacement for `--stt-module` (No Embedded JS Runtime):**
   - Instead of loading arbitrary JS inside the bridge, provide declarative HTTP customization flags (also configurable in `config.toml`):
     - `--stt-format multipart|raw-wav` (default `multipart`; `raw-wav` posts raw `Content-Type: audio/wav` bytes—covering the `README.md` custom-recognizer example directly).
     - `--stt-response json|text` (default `json`) and `--stt-json-path <dot.path>` (default `text`, e.g., `result.transcript`).
     - `--stt-header "Name: Value"` (repeatable; supports `env:VAR_NAME` expansion in `config.toml` for custom API key headers like `X-API-Key`).
   - For truly exotic protocols/SDKs, users write a tiny standalone script/program and invoke it via `--stt-cmd` (isolated out-of-process, with no access to the bridge's pairing token or memory).
5. **Built-In `stt-relay` Subcommand:**
   - `vr-lobby-bridge stt-relay --host <lan-or-tailnet-ip> --port 8090 --stt-cmd "..." [--tls-cert ... --tls-key ...]`
   - Accepts `POST /inference` (and `/v1/audio/transcriptions`), `2 MiB` body cap, mandatory `LOBBY_STT_KEY` Bearer check for any non-loopback `--host`.
   - Returns `200 {"text":""}` on `stt_empty`, `400` on `invalid`, `401` on bad key, `413` on oversize, `503` on `stt_busy`, `504` on `stt_timeout`, `500` on command failure—100% wire-compatible with the Node `stt-relay`.
   - Optional `--tls-cert`/`--tls-key` resolves the plaintext-LAN caveat in `REMOTE-SPEECH.md` when desired.
6. **Built-In `stt-check` Subcommand:**
   - `vr-lobby-bridge stt-check <url-or-cmd> <file.wav> [--stt-model <name>]`
   - Re-packs valid non-canonical 16 kHz mono PCM16 WAV files (stripping extra RIFF chunks like macOS `afconvert`'s `FLLR` chunk) into the exact 44-byte header, runs transcription, and prints latency + cleaned transcript.

### 5.4 VR Client Link (`/page` — Local & Remote)

1. **Local Default (Unchanged Security Posture):**
   - Binds `127.0.0.1:47810`. Validates `Host` is loopback (`127.0.0.1`, `localhost`, `[::1]`).
   - Requires `Origin` header matching `--origin` allowlist (default: `http://{localhost,127.0.0.1}:{5173,4173}`).
   - Upgrades WS before validating `?token=` so invalid tokens receive close code **`4401`** (which browsers can distinguish from an unreachable port). Takeover closes the prior socket with **`4409`**.
2. **Remote / Steam Frame Support (Opt-In):**
   - `frame/crates/rules/src/bridge.rs` already supports connecting `AgentLink` over Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, `*.ts.net`, `ws://` and `wss://`), whereas the Node bridge was hardcoded to `127.0.0.1` and required an `Origin` header.
   - New opt-in flags on `vr-lobby-bridge serve`:
     - `--page-bind <ip:port>` (default `127.0.0.1:<port>`): allows binding to a Tailscale IP or LAN interface. Validates `Host` against the bound address / configured `--public-host` (still blocking DNS rebinding).
     - `--allow-native-client`: accepts `/page` connections that omit the `Origin` header (such as Steam Frame's `vr-lobby-daemon`), **only** when a valid pairing token is supplied. Browser connections (which always send `Origin`) are still strictly verified against `--origin`.
     - `--tls-cert <pem> --tls-key <pem>`: serves `wss://` (and `https://`) via `tokio-rustls`, enabling encrypted LAN/Tailnet links and allowing HTTPS browsers on remote devices (e.g., standalone headset browsers or secondary PCs) to connect without mixed-content blocking.
   - **Minimal Client Updates Needed (Additive Only):**
     - `frame/crates/rules/Cargo.toml`: enable `rustls-tls-webpki-roots` on `tokio-tungstenite` if `wss://` is used; later (Wave 3 / P7) extend `bridge.rs` with `vr-lobby-bridge-proto` for hosted ACP + chat frames.
     - `web/src/world/agentLink.ts`: keep `parseAgentFragment` (`#agent=...`) strictly **loopback-only** (never allow an untrusted URL link to point a browser at a remote bridge). Optionally allow manual pairing of `wss://` (or Tailnet) addresses in the AI Agent drawer behind an explicit user confirmation checkbox.

---

## 6. Agent UI Workspace, Runtime, Permissions & Safety

### 6.1 `UiWorkspace` & `PanelDoc` (`vr-lobby-agent-ui`)
- **Seeding:** On start, ensures `<workspace>/ui` and `<workspace>/ui/widgets` are **real directories** (`symlink_metadata().file_type().is_dir()`, never following symlinks—refusing if a symlink sits in place of `ui/`, replacing a symlink in place of host-owned `recipes/`). Writes embedded `AGENTS.md` and `recipes/*.md` atomically (`0444`). On Windows, atomic rename over a read-only regular file clears the read-only attribute on the verified non-symlink target before renaming (mirroring `workspace.js`).
- **Watching & Reading:** Uses `notify::RecommendedWatcher` on `ui/` and `ui/widgets/` with `150 ms` debounce **plus** a `1000 ms` metadata-signature poll (`inode/file-index + size + mtime` across `ui/`, `ui/widgets/`, `layout.json`, and `*.json`, ignoring dotfiles) so missed OS events or recreated directories are always caught. Reads use `O_NOFOLLOW` on Unix (`OpenOptionsExt::custom_flags`) and `symlink_metadata` checks everywhere, capped at `MAX_WIDGET_FILES = 32` and `64 KiB` per file, stripping UTF-8 BOM.
- **Validation & Composition (`vr-lobby-agent-ui`):**
  - Enforces every limit in `protocol/agent-ui.md` §6 (`8` widgets, `64` nodes/widget, depth `12`, `16` children, `2000` text chars/widget, `16` actions/panel, `64 KiB` file/composed doc, `16 KiB` / `256` keys state, `8` timers, `86_400 s` max timer).
  - Rebuilds normalized structs with fixed key order (`IndexMap` / explicit struct field order), refusing any unknown property with `<file>: <path>: unknown property (...)` (capped at `24` errors + `and N more`).
  - Preserves `ValidCache` last-valid fallback per file, layout fallback to 1-per-row in ID order, and timer-key ownership warnings.
  - **Numeric & text parity trap:** Rust's `f64::round()` rounds half away from zero (`(-0.5_f64).round() == -1.0`), whereas JavaScript's `Math.round(-0.5) == -0` (`+ 0` → `0`). `vr-lobby-agent-ui::format::format_value` MUST implement JS-compatible rounding (`js_round(x) = (x + 0.5).floor()`, matching `frame/crates/proto/src/packets.rs`), normalize `-0.0` to `0`, and match `decimal1` / `percent` / `duration` / `text` (max 3 decimals) against all 80 format vectors in `protocol/agent-ui-vectors.json`.
  - `sanitize_text` strips the exact §3 ranges (`U+0000..=001F` except `\n` when `keep_newlines=true`, `U+007F..=009F`, `U+200B..=200F`, `U+202A..=202E`, `U+2060..=2069`, `U+FEFF`).

### 6.2 `UiRuntime` (State Store, Timers & Whitelisted Actions)
- **State persistence:** Flat `BTreeMap<String, Scalar>` persisted atomically to `<workspace>/state.json` (`0600`) with `200 ms` write debounce. Corrupt or oversized files are renamed to `state.json.corrupt` and reset cleanly. Unused keys and stopped timers not referenced by the active `PanelDoc` are evicted when reaching `256` keys / `16 KiB` / `8` timers.
- **Deadline timers:** Stored as UTC millisecond deadlines (`deadline: Option<i64>`), clamped on load to `now + 86_400_000 ms`, so timers continue running across page disconnects and bridge restarts. One `tokio::time::sleep_until` task computes the earliest next whole-second transition across active timers with a `250 ms` floor (`TICK_FLOOR_MS`, max 4 Hz) and sleeps indefinitely when no timers are running.
- **Action dispatch:** Clients send only `{ revision, widget, node, value? }`. Stale `revision` triggers a full `ui` resync; valid controls execute their declared action from the current composed `PanelDoc`:
  - `timer.{start,pause,reset}`, `state.{set,add,toggle}`, `prompt` (`2000 ms` rate limit, never queued when busy), `world.invoke` (only the 7 whitelisted ops: `play_sound`, `spawn`, `update`, `remove`, `say`, `rules_load`, `rules_unload`; `≤ 8 KiB` args; max `8` in flight), `agent.cancel`.
  - Slider values are clamped to `[min, max]`, stepped, and rounded to 12 significant digits (matching JS `toPrecision(12)`).
  - Rate-limited to `20` inputs/second; refused inputs trigger a state-only `ui` frame (snapping back optimistic toggles/sliders in VR) and append to a `20`-entry `refused_actions` ring returned by `ui_check`.

### 6.3 `ChangeSessions` (Keep / Undo)
- Before each ACP turn, snapshots `<workspace>/ui/` (skipping dotfiles, symlinks, files `> 64 KiB`, beyond `64` files / `1 MiB` / depth `4` / `256` entries) and persists `<workspace>/.snapshots/pending.json` (`0600`, `version: 1`, `4 MiB` load cap) so pending changes survive bridge restarts.
- After the turn ends (whether `end_turn`, `cancelled`, or `error`), diffs disk against the snapshot, ignoring anything covered by `skipped`, and generates the exact `Change` struct (`label` ≤ `80` chars, `changes` ≤ `32`).
- **Keep** deletes `pending.json`; a new prompt implicitly keeps any pending change.
- **Undo** restores files atomically (multi-pass up to `8` passes, removing newly added non-dotfile entries up to `5000` entries, restoring file modes masked to `(mode & 0o666) | 0o600`, never touching `skipped` paths or `.git`, and never reverting `state.json` timers). In `acp-relay` mode, Undo pushes restored `ui/` files back over `ui_sync`.

### 6.4 Fail-Closed Permission Classifier, Modes & Auto-Approve
- **Permission classifier (`acp/permissions.rs`):**
  - Never trusts `toolCall.title` or option display names. Evaluates only `kind`, `locations`, `rawInput`, `content`, and trusted adapter metadata.
  - **Fail-closed `rawInput` check:** `read`/`search` in `cwd` and `edit` in `ui/` (unless `--acp-ask-edits`) are auto-allowed (`allow_once`) *only* when every key in `rawInput` belongs to the known-harmless sets (`PATH_KEYS`, `TEXT_KEYS` [edits only], `PATTERN_KEYS` [non-edits only], `SETTING_KEYS`), every path passes `is_plain_path` (no `$`, `%`, `` ` ``, `*`, `?`, `{`, `}`, leading `~`/`@`, URI schemes, or control chars) and `locate_inside` (canonicalized real path, dangling symlinks refused), and total paths ≤ `64`. One unknown field → ask the player.
  - **Extensible MCP tool recognition:** Retains `_meta.claudeCode` verification (`mcpServer.name == "vr-lobby"`, `mcpServer.source == "dynamic"`, `toolName == "mcp__vr-lobby__<tool>"`) behind an extensible `McpToolRecognizer` trait/table so future ACP adapters (Codex, OpenCode, or standard ACP MCP metadata once standardized) can be added cleanly. Still explicitly excludes `world_upload_asset` from `UNASKED_ROOM_TOOLS` (and asks for all room tools with `--acp-ask-tools`).
  - **Detail formatting:** Max `8` lines × `200` chars; commands & args first (middle-elided with `…(N characters not shown)…`, never truncating the tail), then addresses, files, `cwd`, and remaining fields; overflow summarized in the final `not shown: ...` line.
  - Timeouts: `5 min` with a connected page, `30 s` without a page; never auto-allows on timeout.
- **Asking-mode guard (`acp/modes.rs`):**
  - Tracks both `modes` (`session/set_mode`) and `configOptions` (`category == "mode"` or known mode IDs), ignoring thinking-level-only lists (`off`..`max`, e.g., Pi).
  - Enforces an asking mode after `session/new`, `session/load`, and every `current_mode_update`/`config_option_update`. Refuses to deliver prompts (status `error`, code `mode`) if it cannot enforce one or if the agent reverts > `5` times in `60 s`—unless `--acp-allow-auto-mode` is explicitly set.
- **Auto-approve & Voice Host Commands:**
  - Switchable **only** by the player via `/page` `agent_auto_approve` (two-step confirmation `c1`, `c2`… with `60 s` expiry, optional `permission_id` piggyback) or spoken phrases matched by `host_commands.rs` (`auto approve on/off`, etc.—where spoken `on` only raises confirmation, never enables immediately). Never reachable from MCP tools, panel actions, or typed requests.
  - Answers `allow_once` only (never `allow_always`; still asks if no `allow_once` option exists), logs every auto-approved action, resets on bridge/agent restart and after `30 s` with no connected page.

### 6.5 Security Boundaries Summary (Local vs. Remote)

| Surface | Local Mode | Remote Mode |
|---|---|---|
| `/page` WS | `127.0.0.1` only, loopback `Host`, strict `Origin` allowlist, pairing token (`4401`) | Opt-in `--page-bind`, `--public-host` check, pairing token (`4401`), `--allow-native-client` for Origin-less native clients only, optional `wss://` TLS |
| `/mcp` HTTP | `127.0.0.1` only, no `Origin`, no token (local trust); `?acp=<nonce>` gates `ui_*` | **(a) `acp-relay` tunnel:** authenticated by `LOBBY_RELAY_KEY` + ephemeral loopback nonce; **(b) Direct `--mcp-bind`:** mandatory `LOBBY_MCP_TOKEN` Bearer auth, no `Origin`, `path` asset uploads disabled |
| `/api/*` REST | `127.0.0.1` only, no `Origin`, pairing token Bearer auth | Disabled on non-loopback binds by default (opt-in `--allow-remote-api` + TLS) |
| `acp-relay` | N/A | Mandatory `LOBBY_RELAY_KEY` on non-loopback, catalog/explicit agent allowlist (arbitrary commands disabled by default), optional TLS, `ui/` sync symlink-free & size-capped |
| `stt-relay` | `127.0.0.1` only | Mandatory `LOBBY_STT_KEY` on non-loopback, `2 MiB` body cap, canonical WAV validation before invoking `--stt-cmd`, optional TLS |
| `WorkspaceFs` | Reads inside `cwd`; writes only inside `ui/` during active turn (`128 KiB`/`2 MiB`/`1000` entries) | Identical (runs locally via ACP `fs/*` or remote `ui_*` MCP tools; in `acp-relay`, relay enforces the same `ui/` bounds on its side too) |

---

## 7. Installation, Packaging & Windows Helper Integration

### 7.1 Zero-Node Installation & Cross-Platform Release Matrix

Add `.github/workflows/release-bridge.yml` triggered by tags `bridge-v*` (independent of `frame-v*` in `.github/workflows/release-frame.yml` and GitHub Pages deploys):

| Target Triple | Runner | Archive Format | Primary Use Case |
|---|---|---|---|
| `x86_64-pc-windows-msvc` | `windows-latest` | `.zip` | Windows VR PCs (browser + Windows helper) |
| `aarch64-pc-windows-msvc` | `windows-11-arm` (or cross) | `.zip` | Windows ARM64 laptops |
| `aarch64-apple-darwin` | `macos-14` | `.tar.gz` | Apple Silicon Macs (`acp-relay`, `stt-relay` + FluidAudio, local dev) |
| `x86_64-apple-darwin` | `macos-15-intel` (or cross) | `.tar.gz` | Intel Macs |
| `x86_64-unknown-linux-gnu` | `ubuntu-24.04` | `.tar.gz` | Linux VR PCs & remote dev servers (`glibc <= 2.39`) |
| `aarch64-unknown-linux-gnu` | `ubuntu-24.04-arm` | `.tar.gz` | **Steam Frame** (`glibc <= 2.39`, zero `libssl`) & ARM64 Linux servers |

Release artifacts mirror `release-frame.yml`:
- Per-target archive containing `vr-lobby-bridge` (`.exe` on Windows) + `README.md` + `LICENSE`.
- `SHA256SUMS` covering all archives.
- `SHA256SUMS.sig` (Ed25519 signature over `SHA256SUMS` using `secrets.VR_LOBBY_RELEASE_SIGNING_KEY`).
- Zero native `.so`/`.dll` runtime dependencies beyond standard OS libraries (`glibc <= 2.39` on Linux, UCRT/Win32 on Windows, `libSystem` on macOS).

Optional user install paths:
- Direct download & unpack from GitHub Releases (single executable—drop in `PATH` or run directly).
- Thin curl/PowerShell installer scripts that verify `SHA256SUMS` and place `vr-lobby-bridge` in `~/.local/bin` or `%LOCALAPPDATA%\VRLobbyBridge\bin`.
- `vr-lobby-bridge update` (optional, Phase M6) reusing `self_update` + Ed25519 verification from `frame/crates/update` (`bridge-v<semver>` tags).

### 7.2 Windows Helper Integration (`tools/desktop-agent/desktop-agent.ps1`)

Today, `desktop-agent.ps1` (`$ProtocolVersion = 7`) expects Node in `bridge.json`:
```json
{ "node": "C:\\Program Files\\nodejs\\node.exe", "script": "C:\\...\\lobby-bridge.js", "args": [...], "cwd": "...", "port": 47810, "tokenFile": "..." }
```
and `Get-BridgeLink` enforces `node.exe`/`node` + `lobby-bridge.js` before invoking `ProcessStartInfo($Link.node)` with `@($Link.script) + @($Link.arguments) + @('--from-helper', $log)`.

#### Migration to Helper `$ProtocolVersion = 8`
1. **Bump `$ProtocolVersion = 8`** in `tools/desktop-agent/desktop-agent.ps1` and **`AGENT_LATEST_VERSION = 8`** in `web/src/screen/desktopAgent.ts` (keep `AGENT_BRIDGE_VERSION = 7` so existing v7 helpers continue working for Node bridges until updated).
2. **Native link format (`bridge.json` v2) written by `vr-lobby-bridge link-helper`:**
   ```json
   {
     "version": 2,
     "bin": "C:\\Users\\<user>\\AppData\\Local\\VRLobbyBridge\\vr-lobby-bridge.exe",
     "args": ["serve", "--origin", "https://<owner>.github.io/vr-lobby/"],
     "cwd": "C:\\Users\\<user>",
     "port": 47810,
     "tokenFile": "C:\\Users\\<user>\\AppData\\Roaming\\vr-lobby-bridge\\token"
   }
   ```
3. **Dual-format `Get-BridgeLink` & `Start-Bridge` in `desktop-agent.ps1`:**
   - If `$doc.version -eq 2` (or `$doc.bin` is present):
     - Validate `$doc.bin`, `$doc.cwd`, `$doc.tokenFile` with `Test-LocalPath` (drive-letter local path, length `≤ 1024`, exists on disk).
     - Restrict filename allowlist to **`vr-lobby-bridge.exe`** or **`lobby-bridge.exe`** (case-insensitive)—preserving the helper's security boundary that a tampered `bridge.json` cannot launch `cmd.exe` or arbitrary binaries.
     - Keep identical bounds (`port` `1024..65535`, `≤ 100` args, `≤ 8192` chars/arg, no NUL bytes, total command line `≤ 30_000` chars, `bridge.json ≤ 64 KiB`).
     - Launch `$Link.bin` directly (`UseShellExecute = $false`, `CreateNoWindow = $true`, `RedirectStandardInput = $true`) with `@($Link.arguments) + @('--from-helper', $log)` quoted via `ConvertTo-WinArgument`.
   - Else fall back to existing v1 Node validation (`$doc.node` + `$doc.script`) so users who haven't switched yet are unaffected during transition.
4. **Clean shutdown on Windows:**
   - `Stop-Bridge` closes `$process.StandardInput`, then waits `3000 ms` before `Kill()`.
   - `vr-lobby-bridge serve --from-helper <log>` detects stdin EOF immediately, closes `/page`, terminates any hosted ACP Job Object (`TerminateJobObject`), deletes temp speech WAVs, flushes `state.json`, and exits `0` in `< 200 ms` (preventing orphaned ACP agents or un-flushed state).
   - `vr-lobby-bridge link-helper` checks `installedHelperVersion()` in `desktop-agent.ps1` and warns clearly if `< 8` ("Update the helper from the lobby page to version 8").
5. **Preserve quoting invariant:** Mirror `ConvertTo-WinArgument` tests from `tools/lobby-bridge/test/helperLink.test.js` + `winArgument.js` into a Rust test that also parses `tools/desktop-agent/desktop-agent.ps1` directly, ensuring the PowerShell quoting function never drifts.

### 7.3 Background Service Templates (Unattended Relays & Steam Frame)

Ship optional copy-paste service templates in docs (never auto-installed without consent):
- **macOS `launchd` (`~/Library/LaunchAgents/dev.vrlobby.relay.plist`):** runs `vr-lobby-bridge stt-relay` and/or `vr-lobby-bridge acp-relay` bound to the Mac's Tailscale IP, loading `LOBBY_STT_KEY` / `LOBBY_RELAY_KEY` from a `0600` file via `--key-file`.
- **Linux `systemd --user` (`vr-lobby-acp-relay.service`, `vr-lobby-stt-relay.service`, `vr-lobby-bridge.service`):** `EnvironmentFile=%h/.config/vr-lobby-bridge/relay.env` (`0600`), `Restart=on-failure`, `KillMode=control-group`.
- **Steam Frame (optional):** `vr-lobby-bridge` (`aarch64-unknown-linux-gnu`) can run locally on the Steam Frame itself alongside `vr-lobby-daemon`, talking locally to `ws://127.0.0.1:47810/page` while delegating heavy ACP/STT work over Tailnet to a home Mac/PC running `acp-relay` + `stt-relay`!

---

## 8. Phased Migration Plan (Milestones M0–M6)

Each milestone is independently buildable, testable, and shippable. The Node bridge in `tools/lobby-bridge/` remains untouched and runnable side-by-side through M5 until full parity is proven in M6.

| Milestone | Scope & Key Deliverables | Exit Criteria / Parity Gates |
|---|---|---|
| **M0: Workspace, Shared Protocol Crates & CI** | Create `bridge/` Cargo workspace (`vr-lobby-agent-ui`, `vr-lobby-bridge-proto`, `vr-lobby-bridge` CLI skeleton). Port `schema.rs`, `compose.rs`, `format.rs` (JS rounding), `page.rs`, `pairing.rs`, `wav.rs`, `config.rs`, `security.rs`. Embed `agents.json`, `AGENTS.md`, `recipes/*.md`. Add CI check job (Linux, macOS, Windows). | `cargo test` passes all **284 vectors** in `protocol/agent-ui-vectors.json`, all seeded `AGENTS.md`/`recipes/*.md` JSON checks, `clippy -D warnings` clean on all 3 OSes, `token` file interop verified against Node. |
| **M1: Core Bridge Server (MCP, `/page`, `/api/*`, Assets)** | Implement `BridgeHub`, `PageLink`, `RequestQueue`, `EventRing`, `axum` server, `rmcp` v3 `/mcp` (32-session LRU, cancellation-safe `lobby_next_request` + 10 s progress), `--stdio`, `mcp-stdio`, all 17 room tools, all 17 `/api/*` REST routes, `assets.rs` sniffer/upload, `pair`. | Ported parity tests for `bridge.test.js` (24), `queues.test.js` (8), `security.test.js` (4), `assets.test.js` (8). All 8 `examples/*.json` run cleanly against a real headless Chromium `web/` page and `frame/` `AgentLink` test. |
| **M2: Speech / STT (Local & Remote)** | Implement `SttService` (1 active + 3 waiting, `60s` timeout, `clean_transcript`), `--stt-cmd` (RAII `0700`/`0600` temp WAV), flexible `--stt-url` (`multipart`/`raw-wav`, `json`/`text`, headers, no redirects), `stt-relay` (with optional TLS), `stt-check`. | Ported parity tests for `speech.test.js` (21) + new tests for raw-wav/custom headers + TLS `stt-relay`. Live cross-machine check (`stt-check` & `serve --stt-url` ↔ `stt-relay` on macOS/Linux). |
| **M3: Agent UI Host (`UiWorkspace`, `UiRuntime`, `ChangeSessions`)** | Implement `UiWorkspace` (`notify` + `1s` poll, symlink guards, atomic `0444` seeding), `UiRuntime` (`state.json`, deadline timers, whitelisted actions, rate limits, `refused_actions`), `ChangeSessions` (`.snapshots/pending.json`, Keep/Undo), `ui_check` & `ui_screenshot` (`2/s` cap). | Ported parity tests for `ui.vectors.test.js` (12), `ui.workspace.test.js` (9), `ui.runtime.test.js` (16), `ui.changes.test.js` (12), `ui.host.test.js` (7). |
| **M4: Local ACP Host & Full Hosted-Agent Parity** | Implement `AcpHost` (`agent-client-protocol` + lenient `session/update`), `launch.rs` (POSIX `setpgid`/-pid + Windows Job Objects + safe `.cmd` quoting), `WorkspaceFs`, `SessionStore`, fail-closed `permissions.rs`, `modes.rs`, `host_commands.rs`, `HostedCoordinator` (20-req queue, restart breaker, auto-approve). Build native Rust `acp-mock-agent` test fixture. | Ported parity tests for `acp-units.test.js` (20), `acp.test.js` (29), `acpModes.test.js` (15), `acpBridge.test.js` (27), `autoApprove.test.js` (8). Full Playwright headless Chromium E2E against `web/` production build passes (mirroring the 2026-12-27 E2E checklist). |
| **M5: First-Class Remote ACP, Remote MCP & Remote `/page`** | Implement `acp-relay` server & client (multiplexed WS: `acp` + reverse `mcp` tunnel + `ui_sync`), direct remote ACP (`ws`/`wss`/Streamable HTTP) + optional `ui_read`/`ui_write`/`ui_delete` tools, opt-in authenticated remote `/mcp` (blocking `path` asset reads), opt-in remote `/page` (`--page-bind`, `--allow-native-client`, `tokio-rustls`), `providers` subcommand + additive `/page` provider/config-option switching. | Automated integration tests for `acp-relay` (streaming, permissions, Undo over sync, reverse MCP, disconnect cleanup), direct remote ACP, authenticated remote `/mcp` & `mcp-stdio`, and TLS `/page`. Real cross-machine LAN/Tailnet matrix verified (PC ↔ Mac, Steam Frame ↔ PC). |
| **M6: Windows Helper v8, Release Packaging & Cutover** | Update `tools/desktop-agent/desktop-agent.ps1` (`$ProtocolVersion = 8`, dual-format `bridge.json`) & `web/src/screen/desktopAgent.ts` (`AGENT_LATEST_VERSION = 8`). Implement `link-helper`/`unlink-helper` + `--from-helper` stdin-EOF shutdown + optional `update` subcommand. Add `.github/workflows/release-bridge.yml`. Migrate cross-repo test paths (`examples/`, `assetOps.test.ts`, `examples.test.ts`). Update docs. After bake-in & Windows checklist verification, retire Node `tools/lobby-bridge/`. | Ported `helperLink.test.js` (11) + Windows 11 PowerShell 5.1 & 7 `TESTING-bridge.md` checklist passes with native `.exe`. `web/`: `pnpm test && pnpm typecheck && pnpm build` green; `frame/`: `cargo test` green; `bridge/`: `cargo test && clippy -D warnings` green; tagged `bridge-v0.1.0` dry-run release artifacts verified. |

---

## 9. Testing & Contract Parity Strategy

### 9.1 Full Node Test Suite Parity Map (16 Test Files / 231 Tests)

Every behavioral contract currently covered by `tools/lobby-bridge/test/*.test.js` (16 `*.test.js` files covering 231 named tests, plus `winArgument.js` — 240 total test cases reported by `npm test`) must have an explicit Rust counterpart before M6 cutover:

| Node Test File | Tests | Rust Parity Target |
|---|---|---|
| `ui.vectors.test.js` | 12 | `bridge/crates/agent-ui/tests/vectors.rs` (all 284 `agent-ui-vectors.json` vectors + `AGENTS.md`/recipes validation + fuzz/depth resilience) |
| `ui.workspace.test.js` | 9 | `bridge/crates/vr-lobby-bridge/tests/ui_workspace.rs` (seeding, symlinks, `notify` + poll, dotfile ignore) |
| `ui.runtime.test.js` | 16 | `bridge/crates/vr-lobby-bridge/tests/ui_runtime.rs` (fake clock/timers, `state.json` persistence/corruption, eviction, rate limits, actions) |
| `ui.changes.test.js` | 12 | `bridge/crates/vr-lobby-bridge/tests/ui_changes.rs` (snapshots, skipped paths, labels, multi-pass Undo, restart persistence) |
| `ui.host.test.js` | 7 | `bridge/crates/vr-lobby-bridge/tests/ui_host.rs` (full `UiHost` frame cadence, stale revision resync, Keep/Undo) |
| `bridge.test.js` | 24 | `bridge/crates/vr-lobby-bridge/tests/bridge.rs` (real `rmcp` HTTP + stdio clients, `/api/*`, `/page` WS, 32-session LRU, multi-agent chat) |
| `queues.test.js` | 8 | `bridge/crates/vr-lobby-bridge/tests/queues.rs` (FIFO, targeted `to`, abort-safe waiters, `forget`, `EventRing`) |
| `security.test.js` | 4 | `bridge/crates/vr-lobby-bridge/tests/security.rs` (loopback `Host`, `Origin`, constant-time token, `0600` perms, plus new remote/TLS rejection tests) |
| `assets.test.js` | 8 | `bridge/crates/vr-lobby-bridge/tests/assets.rs` (MIME sniffing, size/extension checks, `POST /api/asset`, plus remote `path` denial) |
| `speech.test.js` | 21 | `bridge/crates/vr-lobby-bridge/tests/speech.rs` (WAV checks, `clean_transcript`, `--stt-cmd`, `--stt-url`, `stt-relay`, `stt-check`, raw-wav/headers) |
| `acp-units.test.js` | 20 | `bridge/crates/vr-lobby-bridge/tests/acp_units.rs` (`argv`, `naming`, `text`, `permissions`, `workspaceFs`, `launch` `.cmd` quoting, `catalog`) |
| `acp.test.js` | 29 | `bridge/crates/vr-lobby-bridge/tests/acp_host.rs` (all `acp-mock-agent` commands, process-tree cleanup, unknown `session/update`, `session/load`) |
| `acpModes.test.js` | 15 | `bridge/crates/vr-lobby-bridge/tests/acp_modes.rs` (`modes` + `configOptions`, Claude-style `--mode-both`, Pi thinking filter, revert loop) |
| `acpBridge.test.js` | 27 | `bridge/crates/vr-lobby-bridge/tests/acp_bridge.rs` (end-to-end hosted bridge + mock agent + fake page: queuing 20 reqs, restart breaker, `?acp=` nonce, `ui_check`/`ui_screenshot`) |
| `autoApprove.test.js` | 8 | `bridge/crates/vr-lobby-bridge/tests/auto_approve.rs` (confirm flow, `permission_id` piggyback, voice host commands, 30 s page-gone reset, `allow_once` only) |
| `helperLink.test.js` | 11 | `bridge/crates/vr-lobby-bridge/tests/helper_link.rs` (v2 `bridge.json`, `--from-helper` stdin EOF teardown of bridge + stubborn ACP child, `ConvertTo-WinArgument` sync check against `desktop-agent.ps1`) |

### 9.2 Cross-Repository Contract & Example Tests (Critical Invariants)

Codebase inspection revealed four cross-directory test dependencies that **must not break** during or after migration:
1. **`protocol/agent-ui-vectors.json`** (284 vectors): run by `web/` (`web/src/agentUi/`) AND `bridge/crates/agent-ui/tests/vectors.rs`.
2. **`protocol/schema.json` `x-constants`**: add a Rust test in `vr-lobby-bridge` asserting that all MCP tool schema limits and asset limits match `protocol/schema.json` and `vr-lobby-proto` constants.
3. **`web/src/world/assets/assetOps.test.ts`**: currently regex-parses `tools/lobby-bridge/src/assets.js` and `tools/lobby-bridge/src/tools.js` to verify limits match `web/src/world/types.ts`. When cutting over in M6, update `assetOps.test.ts` to check the Rust bridge's exported/generated schema or source constants (or a shared JSON constants test) so limit-drift protection is preserved.
4. **`web/src/world/examples.test.ts` & `frame/crates/rules/tests/{table_tests,sandbox_tests}.rs`**:
   - Both read `tools/lobby-bridge/examples/*.json` and `examples/assets/*.{glb,png,wav}`.
   - `web/src/world/examples.test.ts` also parses the 4 inline JSON rule examples from `rulesTools.js` (`LOAD_DESCRIPTION`) and verifies `docs/AGENT-WORLD-GUIDE.md` matches `examples/*.json`.
   - In M6, move `examples/` to a permanent path (e.g. `bridge/examples/` or `examples/agent-world/`) and update `examples.test.ts` to read the 4 rule examples from `bridge/crates/vr-lobby-bridge/src/mcp/rules_tools.rs` (or a dedicated embedded `rules_load_description.txt` file included via `include_str!`), keeping the doc-testing invariant 100% intact.

### 9.3 Native Rust Mock ACP Agent Fixture
- Compile `tests/fixtures/acp_mock_agent.rs` as a Cargo integration test helper binary (`CARGO_BIN_EXE_acp_mock_agent` or example binary) implementing the exact command vocabulary of `test/fixtures/acp-mock-agent.js` (`say`, `thought`, `tool`, `write`, `bigwrite`, `edit`, `mcp`, `mcptools`, `read`, `permission`, `alwaysonly`, `mode`, `refusemodes`, `permissions:2`, `slow`, `hang`, `crash`, `unknown`, `error`, `auth`, `echo`, `session`, `env`, `pid`, `offspring`, `late`, `stopwrite`, `--http`, `--stubborn`, `--noise`, `--modes`, `--mode-option`, `--mode-both`, `--set-mode`, `--sessions`, `--load`, `--fail-while`).
- Running `cargo test` becomes 100% Node-free, fast, and works natively on Windows, macOS, and Linux.
- Keep an opt-in (`#[ignore]`) real-agent probe command (`vr-lobby-bridge acp-probe <agent>`) for manual verification—documenting the `agent-world.md` warning that testing `claude-agent-acp` can consume real account quota even under an empty `HOME`.

### 9.4 End-to-End & Cross-Machine Verification Matrix
- **Playwright headless Chromium E2E (CI-runnable):** run `web/` production build (`vite preview`) against the compiled `vr-lobby-bridge` + `acp-mock-agent` covering: MCP client tools + `/api/*`, speech transcription, ACP chooser/drawer, streamed answer, countdown recipe, live update while slider held, Keep/Undo, reload, Allow/Reject permission + 400 ms `AskGuard`, auto-approve confirm + voice off, busy request queuing, `ui_screenshot`, `lobby_screenshot` (screens blanked), crash + Restart, and helper stdin-EOF shutdown.
- **Cross-Platform / Cross-Machine Manual Checklist (M5–M6):**
  - **Windows 11 (PowerShell 5.1 & PowerShell 7):** full `tools/desktop-agent/TESTING-bridge.md` updated for helper v8 + native `vr-lobby-bridge.exe` (quoting with spaces/backslashes, hidden window, Job Object cleanup on helper kill/quit/Ctrl+C, real `npx.cmd` ACP agent teardown).
  - **macOS Apple Silicon ↔ Windows/Linux VR PC:** `vr-lobby-bridge acp-relay` + `vr-lobby-bridge stt-relay` (FluidAudio) on Mac over Tailnet/LAN with TLS, driven from Windows Chrome VR lobby.
  - **Steam Frame (`aarch64-unknown-linux-gnu`) ↔ Home Workstation:** `vr-lobby-daemon` connected to remote `vr-lobby-bridge --page-bind <tailnet-ip> --allow-native-client` (or running `vr-lobby-bridge` on-device connected to workstation `acp-relay` + `stt-relay`), verifying all 8 `examples/*.json`, push-to-talk speech, and room screenshots.

---

## 10. Open Decisions & Risks

### Open Decisions to Confirm Before M0/M1

| # | Decision | Options | Recommendation |
|---|---|---|---|
| **D1** | **Workspace location & name** | `bridge/` (new top-level workspace) vs. `tools/lobby-bridge-rs/` (then rename to `tools/lobby-bridge/`) | **`bridge/`** (clean top-level parallel to `web/`, `frame/`, `sidecars/`; avoids confusing `git` history when removing Node `tools/lobby-bridge/`). |
| **D2** | **Plain REST `/api/*` retention** | Keep all 17 routes vs. drop in favor of MCP-only | **Keep.** Cheap in `axum`, required by `examples/run-example.js`, `docs/AGENT-WORLD-GUIDE.md` `curl` calls, and lightweight non-MCP scripts. |
| **D3** | **TLS policy for remote modes** | (a) Mandatory TLS on all non-loopback binds; (b) Plaintext allowed on Tailnet (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) + LAN with mandatory Bearer key & loud warning, plus optional `--tls-cert`/`--tls-key` | **(b)** matches Tailscale's WireGuard encryption (where cert provisioning is extra friction) while making TLS first-class via `--tls-cert`/`--tls-key` (and `tailscale cert`) whenever desired. |
| **D4** | **Dropping `--stt-module`** | Drop in favor of `--stt-format raw-wav` + `--stt-response text` + `--stt-header` + `--stt-cmd` scripts vs. embed QuickJS | **Drop `--stt-module`.** No JS runtime in the bridge; declarative HTTP flags cover REST APIs and `--stt-cmd` covers arbitrary scripts safely out-of-process. |
| **D5** | **Windows helper v8 dual-format lifetime** | Support both v1 (Node) and v2 (native `.exe`) in `desktop-agent.ps1` v8, then remove v1 in v9 after cutover | **Dual-format in v8.** Zero disruption during transition; trivial (~15 lines) in `Get-BridgeLink`. |
| **D6** | **Permanent home of `examples/`** | `bridge/examples/` vs. top-level `examples/` | **`bridge/examples/`** (or `protocol/examples/`); update `web/src/world/examples.test.ts` and `frame/crates/rules/tests/*.rs` in the same M6 commit. |
| **D7** | **Remote `/page` in `web/` (`agentLink.ts`)** | Keep `#agent=` loopback-only; add opt-in manual `wss://` (or Tailnet) setting in AI Agent drawer | **Yes.** Preserves anti-hijack safety for pasted links while unlocking remote browsers/headsets. |
| **D8** | **Self-update (`vr-lobby-bridge update`)** | Ship in M6 alongside `release-bridge.yml` vs. defer post-M6 | **Defer to M6-stretch** if needed to keep M6 tight; `release-bridge.yml` already produces `SHA256SUMS` + `SHA256SUMS.sig` from day one so `update` plugs in cleanly later. |

### Key Risks & Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **`agent-client-protocol` crate API churn or strict enum rejection** | Upstream ACP SDK updates or new agent `session/update` variants could fail deserialization. | Isolate the SDK behind our `AcpTransport` trait; intercept `session/update`, `session/request_permission`, and `fs/*` as `serde_json::Value` before typed dispatch, preserving the exact resilience proven in `src/acp/host.js`. |
| **`rmcp` v3 Streamable HTTP cancellation & session lifecycle nuances** | Dropping an HTTP connection during `lobby_next_request` must cancel the waiter immediately without losing a player request; `mcp-stdio` must send session `DELETE` on EOF. | Build explicit integration tests in M1 for mid-wait client drop, `notifications/progress` delivery, 32-session LRU eviction, and `mcp-stdio` clean termination. |
| **JS vs. Rust numeric & Unicode edge cases (`formatValue`, slider snapping, regexes)** | Subtle mismatches on `-0.5` rounding, `-0.0`, slider `toPrecision(12)`, or Unicode control/bidi stripping could break vector parity. | Implement explicit `js_round` helper (reusing the proven logic from `frame/crates/proto/src/packets.rs`) and gate M0 on 100% pass of all 284 vectors in `protocol/agent-ui-vectors.json`. |
| **Windows process management (`.cmd` shims, Job Objects, stdin EOF)** | `npx.cmd` launches child `node.exe` processes; improper teardown leaves zombie agents, and Tokio `stdin` can block shutdown on Windows. | Use Windows Job Objects (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), validate `.cmd`/`.bat` args strictly with `CommandExt::raw_arg`, use a dedicated OS thread for `--from-helper` stdin EOF detection, and run `TESTING-bridge.md` on real Windows 11 (PS 5.1 & 7) before M6 cutover. |
| **Filesystem watcher inconsistency across OSes (`notify`)** | FSEvents (macOS), ReadDirectoryChangesW (Windows), and inotify (Linux) coalesce events differently and miss replaced directories. | Retain the proven dual strategy from `workspace.js`: `notify` with `150 ms` debounce **plus** `1000 ms` stat-signature fallback poll and explicit post-`tool_call_update` / end-of-turn refreshes. |
| **`acp-relay` workspace sync races & security** | Large or symlinked files on a remote machine could bloat WS frames or escape `ui/`. | Enforce strict `symlink_metadata` + `64 KiB`/file + `2 MiB` total caps on *both* `acp-relay` and the local bridge; keep `state.json` and `.snapshots/` authoritative locally; require explicit agent allowlist on `acp-relay`. |
| **Dual-definition drift during side-by-side coexistence (M0–M5)** | Changes made to Node `tools/lobby-bridge/` during the migration could silently diverge from `bridge/`. | Freeze non-critical features on Node `tools/lobby-bridge/` after M1; share `protocol/agent-ui-vectors.json`, `protocol/schema.json`, and `vr-lobby-proto` constants in CI so any protocol change fails loudly if not mirrored. |
