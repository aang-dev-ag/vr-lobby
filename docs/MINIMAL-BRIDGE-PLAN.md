# Minimal Bridge — Strict Forwarder Architecture & Parallel Execution Plan

*Created: 2026-12-29. Alternative side-by-side reimplementation of [`bridge/`](../bridge/README.md) under strict thin-forwarder constraints.*

*Companion to [AGENTS.md](../AGENTS.md), [ARCHITECTURE.md](ARCHITECTURE.md), [AGENT-WORLD.md](AGENT-WORLD.md), [ACP-AGENT-UI.md](ACP-AGENT-UI.md), [PERSONAS.md](PERSONAS.md), [RUST-BRIDGE-GUARDRAILS.md](RUST-BRIDGE-GUARDRAILS.md), and [RUST-LOBBY-BRIDGE-PLAN.md](RUST-LOBBY-BRIDGE-PLAN.md).*

---

## 1. Charter & Non-Negotiable Constraints

**Minimal Bridge** (`minimal-bridge/`) is an alternative, clean-sheet Rust bridge built alongside the existing `bridge/` workspace (`vr-lobby-bridge`, protocol v2) so both can coexist during development, migration, and verification. Every design and code-review decision for `minimal-bridge/` must satisfy two hard invariants:

1. **Sole Responsibility — Native Forwarding Only:** The bridge forwards **only** capabilities that cannot execute inside a web browser environment (spawning allowlisted local executables, listening on loopback TCP for local MCP clients, connecting to non-CORS / raw-TCP / secret-authenticated endpoints, supervising the out-of-process GPL-3.0 `vr-lobby-moonlight` sidecar + loopback WebRTC, injecting OS secrets, and optional opt-in CORS-free raw fetch / desktop `open_url` / scoped read-only file access). **All application logic, orchestration, UI state, prompts, schemas, audio DSP, text processing, and social features live in `web/`.**
2. **Sole Configuration — Declarative Capability Manifest Only:** `config.toml` declares **only** which features are enabled on the bridge, which URLs/protocols or executables back each feature, and minimal host security boundaries (`bind`, `origins`, `tls`, `secret_ref`, allowed `cwd`/`roots`, Moonlight `control`). No UI preferences, no runtime stream/model/voice/language knobs, no persisted agent policy switches, and no remote config rewriting from the web page.

### Permanent Eliminations (Out of Scope for Minimal Bridge)
- **Claude Desktop Handoff (`claude --desktop --resume`, `~/.claude/sessions/<pid>.json`, `acp.session_desktop`, `conversation.desktop`) — completely eliminated** on both the minimal bridge and its web runtime.
- **No extension/plugin system, no embedded Rhai scripting VM, no remote signed packs (`pack/`), no `overrides/`, no `script.prompt` approval gate, and no `patches/smartstring` MPL workaround.** All product behavior ships directly with `web/`.
- **No `agent-ui` Rust crate, panel compiler, state store, timer loop, Keep/Undo snapshots, or bundled `AGENTS.md`/recipes.**
- **No hosted-agent orchestrator, multi-slot conversation manager, prompt engineering, `agents.json` catalog, ACP mode/permission classifier, or OpenCode-specific environment/auth-file hacks.**
- **No Persona engine, peer identity tracking, `approvals.json`, `[offers]`, or cross-player borrow/lend logic in Rust.**
- **No hardcoded VR room tool catalog (`assets/tools.json`), chat store (`hub.rs`), saved behaviors CMS (`behaviors/`), in-memory picture HTTP server (`/v2/pictures/`), `/v2/world/op/*` REST routes, or `run-example` CLI.**
- **No HTML-to-Markdown converter (`link_html.rs`), image sniffing/data-URI encoding, or `:line:col` slicing in Rust.**
- **No STT buffering/resampling/pause-detection/synthetic-partial polling and no TTS Markdown stripping/sentence splitting/playback pacing/puppet voice registry in Rust.**
- **No remote settings editor (`settings.rs`, `toml_edit`, `sys.settings_set`).**
- **No two-role `endpoint` daemon, `yamux` tunnel, third-party `AcpHttpServer` (`/agents/{id}/acp`), mDNS/Bonjour (`mdns-sd`), system tray GUI (`tray-icon`/`muda`), built-in self-updater (`updater`), or OS service installer (`service`/`autostart`).**
- **Changed 2026-12-30 (user's decision):** there is a tray icon with restart and a manual update after all, as a separate program (`minimal-bridge-tray/`) that runs the bridge as a child and installs signed releases (`release-minimal-bridge.yml`). The bridge itself still has neither.

---

## 2. Research Background & Audit Findings

### 2.1 Why the Existing Rust Bridge Overgrew (`bridge/` Audit, 2026-12-29)
An exhaustive audit of `bridge/crates/` measured **59,115 total lines** (**47,180** source/asset lines + **11,935** test lines across 4 crates and 169 Rust files), of which **~65–75% is application/product logic** that can run in `web/` or only exists to work around product logic having been compiled into Rust:

| Existing `bridge/` Subsystem | Total LOC | Why It Violates Minimal Bridge Constraints | Target Home |
|---|---:|---|---|
| `src/ext/`, `overrides.rs`, `host_commands.rs`, `assets/{commands,strings}.toml` | ~8,680 | Embedded Rhai VM, signed remote pack updater, phrase matcher, i18n strings, script approval gate — exists only because product logic was compiled into Rust. | `web/src/minimalBridge/` (phrase matcher + strings only; packs/Rhai/overrides deleted) |
| `src/hosted/`, `src/acp/` (except raw spawn/stdio), `assets/agents.json` | ~10,665 | 4-slot conversation manager, prompt engineering, 1,012-LOC permission classifier, 435-LOC mode heuristics, 8-agent catalog, OpenCode isolation, Claude Desktop handoff. | `web/src/minimalBridge/acp/` (Claude Desktop handoff deleted; Rust keeps raw `exec` only) |
| `assets/tools.json`, `hub.rs`, `mcp/{defs,room}.rs`, `behaviors.rs`, `pictures.rs`, `queues.rs`, `run_example.rs` | ~6,000 | 47 hardcoded VR tool schemas, 1,000-line chat store, agent liveness timers, JS behavior CMS, loopback picture HTTP cache, example runner. | `web/src/minimalBridge/mcp/` (Rust keeps transparent `/mcp` + `mcp-stdio` JSON-RPC forwarder only) |
| `crates/agent-ui/`, `src/ui/`, `mcp/ui_tools.rs`, `assets/seed/` | ~4,750 | Duplicates `web/src/agentUi/types.ts` schema/formatter in Rust; runs panel state store, 250 ms timers, and Keep/Undo snapshots. | `web/src/minimalBridge/agentUi/` (single TS source of truth) |
| `src/persona/`, `bridge-proto/src/persona.rs` | ~2,200 | Social multi-player Persona recipes, digest/approval store, friend chat & cross-player borrow relay, `[offers]` config hierarchy. | `web/src/minimalBridge/personas.ts` |
| `src/stt/` & `src/voice/` (domain/DSP layers) | ~3,575 | Unbounded audio buffers, 16→24 kHz resampling, silence-cut chunking, batch preview polling; Markdown stripping, sentence splitting, 15 chars/s pacing, puppet voices. | `web/src/minimalBridge/speech/` (Workers + AudioWorklets; Rust keeps generic `http`/`ws`/`tcp`/`exec` only) |
| `src/link.rs`, `src/link_html.rs` | ~1,739 | 795-LOC HTML-to-Markdown parser, readability extraction, `:line:col` slicing, data-URI encoding; also unconditionally enabled with no config toggle. | `web/src/minimalBridge/linkReader.ts` (opt-in raw `web_fetch` / `file_read` / `open_url` in Rust) |
| `src/settings.rs`, `src/config_store.rs` | ~807 | Hardcoded VR settings UI copy/dropdowns and runtime `toml_edit` mutation of `config.toml`. | Browser IndexedDB preferences + read-only capability manifest from bridge |
| `src/endpoint/`, `tunnel.rs`, `tray/`, `crates/updater/`, `service.rs`, `autostart.rs`, bloated `cli.rs` | ~5,500+ | Two-role cluster + `yamux` + third-party `AcpHttpServer` + mDNS + cross-platform GUI tray + self-updater + OS service manager + 15 CLI subcommands. | Eliminated from `minimal-bridge/` (see §3.4 for zero-`yamux` cross-machine forwarding) |

Dead/unimplemented stubs also identified in `bridge/crates/vr-lobby-bridge/src/config.rs` (must not be carried forward): `video.default_mode`, `video.playout_delay_hint_ms`, `SourceKind::Relay`, `features.t3_orchestrator`, `features.eye_tracking_osc`, and `providers[].sandbox`.

### 2.2 Verified Technical Constraints, Browser Physics & Accepted Trade-Offs
All of the following technical realities were verified against the codebase and explicitly accepted as design boundaries:

1. **Moonlight Video Must Keep `str0m` ICE-Lite WebRTC in the Bridge:**
   - `web/src/world/bridgeVideo.ts` relies on `RTCPeerConnection` delivering a hardware-decoded `MediaStreamTrack`, which `web/` both renders and **re-shares directly to the friend over WebRTC P2P**.
   - Dropping WebRTC for WebCodecs-only would require `MediaStreamTrackGenerator` (Chromium-only) or a GPU→canvas copy to re-share. Therefore, `minimal-bridge/` keeps `str0m` ICE-Lite WebRTC (and optional raw binary WS fallback) as legitimate native forwarding, while moving `width`, `height`, `fps`, `bitrate_kbps`, and `app` out of `config.toml` into runtime `video.start` arguments from `web/`.
2. **Page Reload Survival Requires Reconnectable `exec` Handles with Grace TTL:**
   - Because `web/` now owns ACP state and turns, immediately killing child processes on WebSocket close would abort in-flight agent turns on page reload or live update.
   - `minimal-bridge/` therefore gives every spawned `stdio-lines` executable an opaque `handle_id` with a bounded stdout/stderr ring buffer and a configurable grace TTL (default `60 s`) after WS disconnect so a reloaded page can call `exec.attach(handle_id)` and resume seamlessly.
3. **HTTPS Mixed Content Blocks `ws://` / `http://` to Other LAN/Tailnet Hosts:**
   - `web/` is hosted on HTTPS (GitHub Pages). Browsers allow `ws://127.0.0.1` (loopback exemption) but block `ws://macbook.local:47815` or `http://192.168.x.x:8880`.
   - Remote machines work in two ways: **(a)** serve WSS/HTTPS with a browser-trusted cert (e.g., Tailscale MagicDNS `macbook.example.ts.net` + `tailscale cert`), or **(b)** declare the remote host in the local loopback bridge's `[[features.endpoints]]` (`protocol = "ws"` / `"http"` / `"tcp"`), letting the local bridge proxy it over `127.0.0.1` without any custom `endpoint` role or `yamux`.
4. **Trust Boundary Shift to `web/`:**
   - Moving ACP permission classification, asking-mode checks, tool allowlists, and Persona approvals into `web/` means the bridge trusts the paired `web/` page to drive any capability declared in `config.toml`.
   - The bridge strictly enforces the **host boundary**: only allowlisted executables, URLs, protocols, Moonlight `control` flags, and `file_read` roots can be invoked; OS secrets (`keyring:`/`file:`/`env:`) are injected server-side and never sent to `web/`.
5. **WebXR Performance Gate (`>72 FPS`, `<= 1.5 ms/frame` JS) & Bundle Budget (`<= 200 KiB` Gzipped):**
   - `web/scripts/check-bundle.mjs` enforces `index-*.js <= 204,800 bytes` gzipped (`web/perf-budgets.json`). **All `web/src/minimalBridge/` code MUST live behind dynamic `import()`**, loaded only when connecting to a minimal bridge.
   - Audio DSP (16→24 kHz resampling, WAV encoding, pause detection) and HTML-to-Markdown parsing MUST execute off the WebXR render thread (in Web Workers / AudioWorklets).
6. **Browser Storage Quotas (`IndexedDB`, Not `localStorage`):**
   - `localStorage` is capped at ~5 MiB per origin (already shared with `savedGames.ts`). All migrated bridge persistence (chat history, agent UI panels/state/snapshots, saved behaviors, cached screenshots as `Blob`s, persona approvals, conversation archive/titles) MUST live in **IndexedDB** (`vr-lobby.minimal-bridge.v1`), with single-active-tab coordination.
7. **OS-Specific Features Handled Deliberately:**
   - **Claude Desktop handoff:** Permanently eliminated.
   - **OpenCode isolation:** Handled outside the bridge via user-configured wrapper script or `env` map in `[[features.executables]]` if desired.
   - **Local `path` asset uploads & local link reading:** Supported via optional opt-in `[features.file_read]` (`roots = [...]`, default `false`); agents can always send `data_b64` without it.
   - **Loopback picture HTTP URLs (`/v2/pictures/{id}`):** Replaced by inline MCP `ContentBlock::image` / `data_b64` from `web/`.
   - **Steam Frame (`frame/`):** Per `AGENTS.md`, `web/` is the sole focus; do not block on or port to `frame/`.

---

## 3. Target Architecture

### 3.1 Workspace & Directory Layout

```text
vr-lobby/
├── protocol/
│   ├── minimal-bridge-v1.md            # Normative spec for WS /minimal/v1 + binary /minimal/v1/stream/{id}
│   └── minimal-bridge-v1.schema.json   # Generated by minimal-bridge-proto export_schema
├── minimal-bridge/                     # Standalone Cargo workspace (edition 2024, resolver 3, MIT-only)
│   ├── Cargo.toml                      # Strict [workspace.lints] (deny unwrap/todo/dbg/disallowed_methods)
│   ├── Cargo.lock
│   ├── clippy.toml
│   ├── deny.toml                       # Bans copyleft, openssl-sys, native-tls, chrono, directories, rhai, etc.
│   ├── .config/nextest.toml
│   ├── README.md
│   └── crates/
│       ├── minimal-bridge-proto/       # #![forbid(unsafe_code)] wire types + TS/JSON-Schema export (~450 LOC)
│       │   └── src/{lib,v1,manifest,export}.rs + bin/export_schema.rs
│       └── vr-lobby-minimal-bridge/    # Single lean binary (~3,500–5,000 LOC total; every file <= 500 code LOC)
│           └── src/
│               ├── main.rs / lib.rs / cli.rs
│               ├── config.rs           # Declarative capability config only (read-only)
│               ├── paths.rs / secrets.rs / security.rs / tls.rs
│               ├── http.rs             # Axum server: /minimal/v1, /minimal/v1/stream/{id}, /mcp
│               ├── exec/               # process.rs, argv.rs, launch.rs, mod.rs (stdio-lines + oneshot-file)
│               ├── mcp/                # mod.rs (raw Streamable HTTP ingress), stdio_proxy.rs
│               ├── endpoints/          # mod.rs, http_proxy.rs, ws_proxy.rs, tcp_proxy.rs
│               ├── video/              # mod.rs, sidecar.rs, h264.rs, peer.rs (str0m), socket.rs
│               └── optional/           # web_fetch.rs (SSRF raw bytes), file_read.rs (roots-confined), open_url.rs
├── web/src/minimalBridge/              # Lazy-loaded via dynamic import(); zero growth to index-*.js
│   ├── wire.ts                         # Generated from minimal-bridge-proto
│   ├── transport.ts                    # /minimal/v1 WS + binary streams + multi-bridge federation + exec.attach
│   ├── storage.ts                      # IndexedDB store (chat, panels, behaviors, pictures, approvals, prefs)
│   ├── adapter.ts                      # Implements AgentLink surface so web/src/main.ts stays untouched/minimal
│   ├── mcp/                            # server.ts, tools.ts (derived from world/types.ts), sessions.ts, behaviors.ts, pictures.ts
│   ├── acp/                            # client.ts, slots.ts, modes.ts, options.ts, permissions.ts, prompts.ts
│   ├── agentUi/                        # validator.ts, composer.ts, runtime.ts, changes.ts, recipes.ts, tools.ts
│   ├── speech/                         # sttClient.ts, sttWorker.ts, wyoming.ts, ttsClient.ts, sentences.ts, spokenText.ts
│   ├── voiceCommands.ts                # Whole-utterance voice command matcher (no desktop handoff)
│   ├── linkReader.ts                   # Off-thread HTML-to-Markdown + line slicing + image validation
│   ├── linkWorker.ts                   # Web Worker for HTML-to-Markdown parsing
│   ├── personas.ts                     # Browser-owned persona approvals, slots & P2P borrow/lend
│   └── videoAdapter.ts                 # Adapts minimal video.* + browser-stored stream settings to BridgeVideo
└── scripts/
    └── check-minimal-bridge.mjs        # Strict anti-scope-creep & Rust guardrail sensor
```

### 3.2 Declarative `config.toml` Schema (Constraint 2 Enforcement)

```toml
schema_version = 1

[server]
bind = "127.0.0.1:47815"
origins = ["https://<owner>.github.io/vr-lobby/"]
# allow_no_origin = false              # true only on a remote machine dialed by another minimal-bridge over ws.*
# tls_cert = ""
# tls_key = ""

[features.mcp_ingress]
enabled = true

[[features.executables]]
id = "claude"
kind = "stdio-lines"                   # "stdio-lines" (NDJSON: ACP / stdio MCP) | "oneshot-file" (CLI STT / TTS)
command = "npx -y @agentclientprotocol/claude-agent-acp"
cwd = "~/.local/share/vr-lobby/workspace"
# extra_path = ["/opt/homebrew/bin", "~/.local/bin"]
# env = { NODE_NO_WARNINGS = "1" }
# env_secrets = { ANTHROPIC_API_KEY = "keyring:anthropic_key" }
# grace_ttl_s = 60                     # max 86400; keeps a running program alive across page reload

[[features.executables]]
id = "macos-say"
kind = "oneshot-file"
command = "say -v {voice} --data-format=LEI16@22050 -o {file} -f -"
allowed_placeholders = ["voice"]       # only slug values [A-Za-z0-9_-]{1,64} accepted

[[features.endpoints]]
id = "mac-bridge"
protocol = "ws"                        # "http" | "ws" | "tcp"
url = "ws://macbook.local:47815/minimal/v1"
secret_ref = "keyring:mac_bridge_token"
auth = "bearer"                        # "none" | "bearer" | "token" (Deepgram) | "ws-subprotocol"

[[features.endpoints]]
id = "piper-tts"
protocol = "tcp"
url = "tcp://127.0.0.1:10200"

[[features.endpoints]]
id = "kokoro-tts"
protocol = "http"
url = "http://127.0.0.1:8880/v1/audio/speech"

[[features.endpoints]]
id = "fluidvoice-stt"
protocol = "http"
url = "http://127.0.0.1:47733/v1/audio/transcriptions"

[features.video]
enabled = true
executable = "vr-lobby-moonlight"
identities_dir = "moonlight"

[[features.video.sources]]
id = "laptop"
host = "laptop.local"
control = true                         # host-enforced gate for pointer & keyboard input

[features.web_fetch]
enabled = false                        # raw public-IP-only HTTP GET (SSRF-checked)

[features.open_url]
enabled = false                        # OS default browser launch for http(s) URLs only

[features.file_read]
enabled = false                        # canonicalized read-only file access inside `roots`
roots = []
```

**Hard config rules:**
- `#[serde(deny_unknown_fields)]` on every struct.
- Secrets are **never** stored inline—only `keyring:<name>`, `file:<path>` (`0600` enforced on Unix), or `env:<VAR>`. Variables named by `env:` secret refs are stripped from every spawned executable unless explicitly mapped in `env_secrets`.
- No remote writes to `config.toml` exist anywhere in `minimal-bridge/`.

### 3.3 Minimal Protocol v1 (`/minimal/v1` + `/minimal/v1/stream/{id}`)

| Surface | Direction | Messages / Purpose |
|---|---|---|
| **Handshake** | Both | `hello { protocol: "minimal", version: 1, client_version? }` → `welcome { protocol: "minimal", version: 1, server_version, manifest }`. `manifest` lists enabled features and IDs (never raw secrets or internal URLs except opaque IDs, executable `kind` + `cwd`, `mcp_ingress` loopback URL + `mcp_stdio` shim path, endpoint `id` + `protocol`, video source `id` + `control`, and booleans for `web_fetch`/`open_url`/`file_read`). |
| **`exec` (stdio-lines)** | Both | `exec.spawn { req_id, id, args_extra?, cwd_subpath? }` → `exec.spawned { req_id, handle_id, cwd }`; `exec.attach { req_id, handle_id }` → replays buffered lines; `exec.write { handle_id, line }`; `exec.close { handle_id }`; `exec.list` → active handles; server emits `exec.stdout { handle_id, seq, line }`, `exec.stderr { handle_id, text }`, `exec.exited { handle_id, code?, signal? }`. |
| **`exec` (oneshot-file)** | Both | `exec.run { req_id, id, placeholders?, stdin_b64?, input_file_b64?, timeout_ms? }` → `exec.result { req_id, ok, stdout_b64?, output_file_b64?, stderr?, error? }`. (Handles both CLI STT `{file}` input and CLI TTS `{file}` output in one primitive!) |
| **`mcp_ingress`** | Both | Bridge emits `mcp.session_open { session_id, tag? }`, `mcp.request { session_id, call_id, payload }`, `mcp.notify { session_id, payload }`, `mcp.session_close { session_id }`, `mcp.cancel { call_id }`. Browser answers `mcp.response { call_id, payload }`, `mcp.notify_client { session_id, payload }`. |
| **`endpoints` (`http`)** | Both | `http.request { req_id, id, method, path_suffix?, query?, headers?, body_b64?, timeout_ms? }` → `http.response { req_id, ok, status?, headers?, body_b64?, error? }`. |
| **`endpoints` (`ws` / `tcp`)** | Both | `stream.open { req_id, id, path_suffix?, query?, subprotocols? }` → `stream.opened { req_id, stream_id }`. Browser opens binary WebSocket `/minimal/v1/stream/{stream_id}` (authenticated with the same pairing token) to exchange zero-base64 binary/text frames directly; `stream.close { stream_id }` ends it. |
| **`video` (Moonlight)** | Both | `video.start { source_id, width, height, fps, bitrate_kbps, app }` → `video.offer { source_id, sdp }` → `video.answer { source_id, sdp }`; `video.state { source_id, state, detail?, width?, height?, fps?, pointer, keyboard }`; `video.keyframe`, `video.stop`, `video.pointer`, `video.keyboard` (input rejected server-side if `control = false`). Optional WebCodecs binary WS at `/minimal/v1/video/{source_id}`. |
| **Optional (`web_fetch`, `open_url`, `file_read`)** | Both | `web.fetch { req_id, url }` → `web.fetched { req_id, ok, final_url?, content_type?, body_b64?, truncated?, error? }`; `url.open { url }`; `fs.read { req_id, path }` → `fs.read_result { req_id, ok, body_b64?, size_bytes?, error? }`. |

### 3.4 Zero-`yamux` Cross-Machine Architecture (MacBook + Windows VR PC)
No `role = "endpoint"` mode, no `yamux`, and no mDNS are needed:
1. Run the **same** `vr-lobby-minimal-bridge` binary on the MacBook (`bind = "0.0.0.0:47815"`, `allow_no_origin = true`, pairing token auth, `mcp_ingress.enabled = true`, MacBook `executables` & local STT/TTS `endpoints`).
2. **If MacBook has WSS (e.g., Tailscale HTTPS cert):** `web/` opens a second Minimal Bridge WS directly to `wss://macbook.example.ts.net:47815/minimal/v1`.
3. **If MacBook is plain LAN `ws://` (no TLS):** Windows minimal bridge declares one `[[features.endpoints]]` (`id = "mac-bridge"`, `protocol = "ws"`, `url = "ws://macbook.local:47815/minimal/v1"`, `secret_ref = "keyring:mac_token"`). `web/` opens a `stream.open` to `mac-bridge` and speaks `/minimal/v1` directly to the MacBook bridge inside that stream—automatically bypassing HTTPS mixed-content AND carrying reverse MCP JSON-RPC calls from MacBook ACP agents back to `web/`!

### 3.5 Side-by-Side Coexistence with Existing `bridge/`
- Existing `bridge/` stays on default port **`47810`** (`/v2/page`, `vr-lobby-bridge`) and remains untouched.
- Minimal Bridge uses default port **`47815`** (`/minimal/v1`, `vr-lobby-minimal-bridge`), with pairing link `#agent=ws%3A%2F%2F127.0.0.1%3A47815%2Fminimal%2Fv1%3Ftoken%3D...` (or explicit `?bridge=minimal`).
- In `web/`, `agentLink` inspects the configured bridge URL path:
  - `/v2/page` → existing v2 client (`web/src/world/agentLink.ts`, unchanged).
  - `/minimal/v1` → dynamically imports `web/src/minimalBridge/adapter.ts` (`import('../minimalBridge/adapter.ts')`), exposing the exact same `AgentLink` interface to `web/src/main.ts`.

---

## 4. Parallel Execution Blueprint (1 Orchestrator + Sub-Agents)

### 4.1 Orchestrator Thread Protocol
One dedicated **Orchestrator** thread coordinates all waves, never writes large feature modules inline, and enforces strict file-disjointness so parallel sub-agents never conflict:

1. **Pre-flight:** Verify hooks (`./scripts/install-hooks.sh`), web deps (`(cd web && pnpm install --frozen-lockfile)`), and baseline green (`node scripts/check-hygiene.mjs`).
2. **Wave Gating:** Never launch Wave `N+1` until all Wave `N` sub-agents return, their branches/worktrees are merged cleanly into the integration branch, and the Wave `N` gate commands pass.
3. **Sub-Agent Isolation:** Give every parallel author sub-agent an isolated workspace/worktree (`isolation: "worktree"` or `workspace: "share"`), an **explicit list of files it owns**, and an **explicit list of files it must not modify**.
4. **File-Length Rule Escalation:** Include the full `AGENTS.md` file-length guardrail in every sub-agent prompt. If any sub-agent reports crossing a limit (`500` code lines in `minimal-bridge/`, `1000` in `web/`), the Orchestrator spawns a dedicated modularization sub-agent—never compacts or raises limits.
5. **Re-Plan / Stop Triggers:** Pause and escalate to the user if:
   - Any Rust file in `minimal-bridge/` needs a crate on the anti-scope-creep banlist,
   - `index-*.js` gzip size exceeds `200 KiB` despite dynamic `import()`,
   - Headless WebXR `pnpm check:perf` regresses any budget in `web/perf-budgets.json`, or
   - Any `bridge/` v2 test or `bridgeV2Parity.test.ts` breaks.

### 4.2 Execution DAG & Waves

```text
[Wave 0: Founder / Contract Freeze]  (1 sequential agent or Orchestrator)
   ├── protocol/minimal-bridge-v1.md + minimal-bridge-proto + wire.ts
   ├── scripts/check-minimal-bridge.mjs + AGENTS.md / repo references
   └── web/src/minimalBridge/ interfaces (transport.ts, storage.ts types)
              │
      ┌───────┴──────────────────────────────────────────────┐
      ▼ (Parallel Wave 1: Rust minimal-bridge/)              ▼ (Parallel Wave 2: Web web/src/minimalBridge/)
   [R1] Core server/config/auth/secrets/CLI               [W1] Transport, federation & IndexedDB storage
   [R2] Executable forwarder (exec/)                      [W2] MCP ingress handler, tools, behaviors, pictures, chat
   [R3] Transparent MCP ingress + mcp-stdio               [W3] ACP client + multi-slot conversation manager
   [R4] Endpoints (http/ws/tcp) + web_fetch/file_read     [W4] Agent UI validator, runtime, timers, Keep/Undo
   [R5] Moonlight video + str0m WebRTC                    [W5] STT/TTS Workers, Wyoming, voice cmds, linkReader
              │                                           [W6] Personas engine + Video adapter
              └───────────────────────┬──────────────────────┘
                                      ▼
                    [Wave 3: Integration & Verification]
                       ├── Orchestrator wires http.rs + main.ts lazy adapter
                       └── [V1] Full Rust + Web + Chromium E2E + Perf Gate verifier
```

*(Note: Wave 1 and Wave 2 can run **concurrently** once Wave 0 freezes `minimal-bridge-proto` and `web/src/minimalBridge/wire.ts`, because Wave 1 touches only `minimal-bridge/` and Wave 2 touches only `web/src/minimalBridge/`!)*

---

### 4.3 Detailed Sub-Agent Work Packages

#### Wave 0 — Contract Freeze, Guardrail Sensor & Docs (`F0`)
- **Owned files:**
  - `protocol/minimal-bridge-v1.md`, `protocol/README.md`
  - `minimal-bridge/{Cargo.toml,clippy.toml,deny.toml,.config/nextest.toml,README.md}`
  - `minimal-bridge/crates/minimal-bridge-proto/**`
  - `protocol/minimal-bridge-v1.schema.json`, `web/src/minimalBridge/wire.ts`
  - `web/src/minimalBridge/contracts.ts` (shared TypeScript interfaces for W1–W6)
  - `scripts/check-minimal-bridge.mjs`, `scripts/check-hygiene.mjs`, `.githooks/pre-push`, `web/.dependency-cruiser.cjs`, `.github/workflows/minimal-bridge-ci.yml`
  - Documentation & `AGENTS.md` updates specified in §6.
- **Gate:** `cargo test` in `minimal-bridge/`, `export_schema --check`, `cargo deny check`, `node scripts/check-minimal-bridge.mjs --self-test`, `node scripts/check-hygiene.mjs`, `(cd web && pnpm typecheck && pnpm check:deps)`.

#### Wave 1 — Parallel Rust `minimal-bridge/` Sub-Agents (5 Parallel Agents)

| ID | Role | Owned Files (Disjoint) | Core Deliverables & Verification |
|---|---|---|---|
| **R1** | Core Server, Config, Security & CLI | `minimal-bridge/crates/vr-lobby-minimal-bridge/src/{main,lib,cli,config,paths,secrets,security,tls,http}.rs` + `tests/core.rs` | Strict `config.toml` parser (`deny_unknown_fields`), `keyring:`/`file:`/`env:` `Secret` (redacted `Debug`/`Display`), constant-time token compare, loopback `Host` + `Origin` guards, optional `tokio-rustls` (`ring` provider), `/minimal/v1` handshake & `manifest` generation, `/minimal/v1/stream/{id}` routing seam, minimal CLI (`serve`, `pair`, `config init\|check\|path`, `secret set\|new`, `mcp-stdio`, `video pair\|info\|apps`). |
| **R2** | Executable Forwarder (`exec`) | `minimal-bridge/crates/vr-lobby-minimal-bridge/src/exec/{mod,process,argv,launch}.rs` + `tests/exec.rs` | Shell-free argv splitter; safe `PATH`/`.cmd` lookup (never CWD!); Win32 Job Objects (`KILL_ON_JOB_CLOSE`) & Unix `setpgid`/`-pid` reaping; `stdio-lines` runner with `handle_id`, bounded stdout/stderr ring, `grace_ttl_s` survival across WS disconnect, and `exec.attach`; `oneshot-file` runner with `0700` RAII tempdir, `0600` temp file, slug-only `{placeholder}` validation, timeout kill. Strip all `env:` secret vars unless mapped in `env_secrets`. |
| **R3** | Transparent MCP Ingress & `mcp-stdio` | `minimal-bridge/crates/vr-lobby-minimal-bridge/src/mcp/{mod,stdio_proxy}.rs` + `tests/mcp.rs` | Loopback-only, no-`Origin` Streamable HTTP `/mcp` server accepting raw JSON-RPC requests/notifications and forwarding them verbatim to `web/` tagged with `session_id` + `?tag=`; propagate HTTP client disconnect via `mcp.cancel`; bounded body size (8 MiB for base64 assets); `mcp-stdio --url` stdio↔HTTP shim. Zero tool definitions or room state. |
| **R4** | Endpoints (`http`/`ws`/`tcp`) & Opt-In Fetch/FS/OpenURL | `minimal-bridge/crates/vr-lobby-minimal-bridge/src/endpoints/{mod,http_proxy,ws_proxy,tcp_proxy}.rs`, `src/optional/{mod,web_fetch,file_read,open_url}.rs` + `tests/endpoints.rs` | Allowlisted `http` forwarder (`reqwest` with `Policy::none()` redirects, `secret_ref` header injection, bounded body/timeout); allowlisted `ws` & raw `tcp` forwarders piped to `/minimal/v1/stream/{id}` with zero base64 overhead; opt-in `web_fetch` (strict public-IP SSRF resolver across every redirect hop, raw bytes + `Content-Type`, zero HTML parsing); opt-in `file_read` (canonicalized + symlink-checked strictly inside configured `roots`, raw bytes); opt-in `open_url` (`http://`/`https://` only). |
| **R5** | Moonlight Video & `str0m` WebRTC | `minimal-bridge/crates/vr-lobby-minimal-bridge/src/video/{mod,sidecar,h264,peer,socket}.rs` + `tests/video.rs` + `tests/fixtures/moonlight_mock_sidecar.rs` | Supervise `vr-lobby-moonlight` over `0700` Unix socket (short temp path `<100 B`) or Windows owner-only SDDL Named Pipe (`D:P(A;;GA;;;OW)`); bind every arg via `--opt=val` and `--` before `host`; validate runtime `width`/`height`/`fps`/`bitrate_kbps`/`app` from `video.start`; multi-slice H.264 AU assembly + SPS/PPS cache; `str0m` ICE-Lite WebRTC across all local IPv4 interfaces (loopback + LAN IPs, source-IP filtered to local host); optional `/minimal/v1/video/{id}` WebCodecs binary WS; enforce `control = true` for pointer/keyboard and release held buttons on disconnect; `video pair\|info\|apps` terminal helpers. |

#### Wave 2 — Parallel `web/src/minimalBridge/` Sub-Agents (6 Parallel Agents)

| ID | Role | Owned Files (Disjoint) | Core Deliverables & Verification |
|---|---|---|---|
| **W1** | Transport, Multi-Bridge Federation & IndexedDB | `web/src/minimalBridge/{transport,storage,federation}.ts` + `*.test.ts` | `/minimal/v1` WS client (`['token', token]` subprotocol), `/minimal/v1/stream/{id}` binary stream opener, `exec.attach` auto-recovery on reload, multi-bridge federation (connecting to secondary remote minimal bridges either directly via `wss://` or tunneled through primary bridge's `ws` endpoint), IndexedDB store (`vr-lobby.minimal-bridge.v1`) with stores for `chat`, `panels`, `behaviors`, `pictures`, `approvals`, `sessions`, `prefs` + unit tests. |
| **W2** | Browser MCP Server, Room Tools, Behaviors & Pictures | `web/src/minimalBridge/mcp/{server,tools,sessions,behaviors,pictures}.ts` + `*.test.ts` | Handles `mcp.request`/`mcp.notify`/`mcp.cancel` from bridge(s); derives room/puppet/window/rules tool JSON Schemas directly from `web/src/world/types.ts` & `captureTypes.ts` (zero parity drift!); owns external agent liveness registry, `lobby_next_request` long-poll queue, `world_events` ring, 1,000-line chat log in IndexedDB; built-in `follow`/`keeper` + CRUD `behavior_*` tools in IndexedDB; in-memory/IndexedDB `pictures` store + `lobby_get_picture` returning inline `data_b64`/image. |
| **W3** | Browser ACP Client & Multi-Slot Conversations | `web/src/minimalBridge/acp/{client,slots,modes,options,permissions,prompts}.ts` + `*.test.ts` | Full ACP v1 JSON-RPC client over `exec.*` (`stdio-lines`) and `http`/`ws` endpoints; lenient `session/update` parser; up to 4 concurrent slots with configurable idle parking, 20-request queue, pause/resume, archive/custom titles in IndexedDB, `exec.attach` reload recovery; asking-mode classifier & `auto_approve` switch; fail-closed `rawInput` permission classifier; onboarding/persona prompts + `ownWords` stripping. **Zero Claude Desktop handoff code.** |
| **W4** | Browser Agent UI Compiler, Runtime, Timers & Keep/Undo | `web/src/minimalBridge/agentUi/{validator,composer,runtime,changes,recipes,tools}.ts` + `*.test.ts` | Single-source-of-truth panel validator/composer reusing `web/src/agentUi/types.ts` and passing all **284 test vectors** from `protocol/agent-ui-vectors.json`; IndexedDB-backed scalar state store; UTC-deadline timers; button/toggle/slider dispatch with rate-limiting and `world.invoke` allowlist; per-turn diff Keep/Undo snapshots; bundled `AGENTS.md` + 5 recipes; 8 `ui_*` MCP tool handlers. |
| **W5** | STT/TTS Workers, Wyoming, Voice Commands & Link Reader | `web/src/minimalBridge/speech/{sttClient,sttWorker,wyoming,ttsClient,sentences,spokenText}.ts`, `web/src/minimalBridge/{voiceCommands,linkReader,linkWorker}.ts` + `*.test.ts` | Worker-backed STT client implementing `ListenStream` across all 5 backend types (Deepgram WS, OpenAI Realtime + 16→24 kHz Worker resample, OpenAI Batch WAV + pause-cut preview loop, Wyoming TCP over binary stream, CLI `oneshot-file`); TTS client (OpenAI HTTP, Wyoming TCP, CLI `oneshot-file`) + Markdown/URL stripper + streaming sentence splitter + playback pacing + per-puppet voices wired to `AgentVoice`; whole-utterance `voiceCommands.ts` (no desktop handoff); Worker-backed HTML-to-Markdown + image data-URI check + `:line:col` local slicer (`linkReader.ts`). |
| **W6** | Browser Personas Engine & Video Adapter | `web/src/minimalBridge/{personas,videoAdapter}.ts` + `*.test.ts` | Moves persona digest, IndexedDB approvals keyed by ECDSA peer key, owner prompt queue (using existing `web/src/approval/` tamper-resistant window set), up to 4 persona ACP slots, friend `say` routing, and cross-player voice/MCP borrowing relay into `web/` (replacing bridge `persona.*` frames); adapts minimal `video.*` frames + browser-stored resolution/fps/bitrate/app prefs to `BridgeVideo`. |

#### Wave 3 — Orchestrator Integration & End-to-End Verification (`V1`)
- **Orchestrator tasks:**
  1. Wire `minimal-bridge/crates/vr-lobby-minimal-bridge/src/http.rs` dispatch to R2–R5 modules.
  2. Create `web/src/minimalBridge/adapter.ts` implementing the `AgentLink` surface and add the thin URL-path router (`/v2/page` vs `/minimal/v1` dynamic `import()`) in `web/src/world/agentLink.ts` + `web/src/main.ts` (keeping `main.ts` edits minimal and below its line limit!).
  3. Update the wrist menu Bridge tab (`web/src/xr/menu/bridgePage.ts` / `web/src/world/bridgeSettings.ts`) to display the read-only capability manifest when connected to Minimal Bridge and route runtime knobs (video quality, STT language, TTS voice, persona lending) to browser IndexedDB preferences.
- **Verifier Sub-Agent (`V1`) tasks:**
  1. Build Rust mock-fixture integration tests + headless Chromium Playwright E2E tests covering: ACP stdio + page-reload `exec.attach`, tunneled second-bridge federation (MacBook→Windows simulation), inbound `/mcp` + `ui_*` Keep/Undo, Moonlight video WebRTC + `control = false` enforcement, STT/TTS (all protocols incl. mock Wyoming TCP), voice commands, Personas 2-tab P2P, and Link Reader.
  2. Run the full verification matrix:
     - `node scripts/check-hygiene.mjs`
     - `node scripts/check-minimal-bridge.mjs --cargo`
     - `(cd minimal-bridge && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo nextest run --locked && cargo deny check && cargo run --locked -p vr-lobby-minimal-bridge-proto --bin export_schema -- --check)`
     - `(cd bridge && cargo test --locked)` (confirming legacy v2 bridge untouched)
     - `(cd web && pnpm test && pnpm typecheck && pnpm lint && pnpm check:deps && pnpm build && pnpm check:perf)`

---

## 5. What to Pay Attention To & Best Practices (Pitfalls Playbook)

### 5.1 Rust & OS Pitfalls (`minimal-bridge/`)
- **Windows `.cmd` / `PATH` resolution:** npm-installed agents (`npx.cmd`) require `PATHEXT` lookup (`.com`, `.exe`, `.bat`, `.cmd`), and bare command names MUST be resolved strictly along `PATH`—**never** in `cwd` (which is agent-writable). Use `std::process::Command` directly (no `cmd /c` shell), and surface `InvalidInput` cleanly if an argument cannot be passed safely to a `.cmd` file.
- **Process-tree teardown:** Killing only the parent PID leaks grandchildren (`npx` → `node` → agent). Always assign a **Windows Job Object** with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (verified 4–16 ms reap on Windows 11) and POSIX **`setpgid(0, 0)` + `kill(-pid, SIGTERM/SIGKILL)`**.
- **Moonlight IPC sockets:** Unix domain socket paths are capped at ~100 bytes—always bind inside `tempfile::Builder::new().prefix("vrlmb").tempdir()` (`0700`), never inside the config dir. On Windows, create Named Pipes with explicit owner-only SDDL (`D:P(A;;GA;;;OW)`) and `reject_remote_clients(true)`. Always pass `--` before `host` and `--opt=val` for every flag to block option injection.
- **`str0m` WebRTC ICE-Lite on Windows:** Binding only `127.0.0.1` fails when Chrome has mic permission and probes from LAN adapter IPs (Windows blocks LAN-IP → `127.0.0.1`). Listen on every local IPv4 address via `if_addrs` and strictly drop UDP packets whose source IP is not one of this machine's own addresses (`from_here`).
- **Crate & license discipline:**
  - `rustls` with `ring` provider only—**ban `openssl-sys` and `native-tls`**.
  - Use `time`—**ban `chrono`** (RUSTSEC-2026-0543).
  - Resolve OS config dirs manually—**ban `directories`** (pulls MPL-2.0 `option-ext`).
  - **Ban `rhai`, `tray-icon`, `muda`, `mdns-sd`, `self_update`, `toml_edit`, `agent-client-protocol`, `agent-client-protocol-http`, `jsonschema`** in `minimal-bridge/deny.toml` and `scripts/check-minimal-bridge.mjs`.
  - Keep `minimal-bridge-proto` `#![forbid(unsafe_code)]`; every `unsafe { ... }` block in `vr-lobby-minimal-bridge` requires an adjacent `// SAFETY:` comment.
  - Zero production `.unwrap()`, `todo!()`, `unimplemented!()`, `dbg!()`, `std::env::set_var/remove_var`. Prefer Rust 2024 `#[expect(lint, reason = "...")]` over `#[allow(...)]`.
  - All tests must be process-isolated (`cargo nextest run` safe): ephemeral `:0` ports, `tempfile::tempdir()`, no shared env mutation.
- **Security hygiene:**
  - `Secret` must print `[redacted]` in `Debug`/`Display`; pairing tokens print to an interactive TTY only (`IsTerminal`), never to logs or pipes.
  - `http_proxy` and `web_fetch` must set `reqwest::redirect::Policy::none()` (with `web_fetch` manually checking DNS→IP against all private/loopback/link-local/CGNAT/ULA ranges on every hop and pinning the resolved `SocketAddr` via `.resolve()`).
  - `file_read` must canonicalize both `roots` and target path at time of use (`std::fs::canonicalize`) and check `path.starts_with(root)` + `metadata.is_file()` + bounded `Read::take(MAX_BYTES)`.

### 5.2 Web / TypeScript Pitfalls (`web/src/minimalBridge/`)
- **Dynamic `import()` mandatory for bundle budget:** `web/scripts/check-bundle.mjs` fails the build if `index-*.js` exceeds **200 KiB gzipped**. Keep `web/src/minimalBridge/` strictly behind dynamic `import()` and verify `pnpm build` reports unchanged `index-*.js` size.
- **WebXR `>72 FPS` (`<= 1.5 ms/frame` JS) budget:** Never run HTML-to-Markdown parsing, 16→24 kHz audio resampling, WAV encoding, or pause-energy scanning on the main thread. Put them in `sttWorker.ts` / `linkWorker.ts` (and reuse `AudioWorklet`). Never mutate DOM during idle XR ticks (`LayoutCount = 0`, `RecalcStyleCount = 0`).
- **Strict TypeScript & Oxlint rules:**
  - `exactOptionalPropertyTypes: true` (never assign `undefined` to optional properties unless typed `| undefined`; use conditional spreads `...(x !== undefined ? { x } : {})`).
  - `verbatimModuleSyntax: true` (always use `import type` for types).
  - `max-lines: 1000` (non-blank/non-comment), `complexity: 35`, `max-depth: 4`, `no-explicit-any: error`, `no-floating-promises: error`.
  - No circular value imports (`pnpm check:deps`). Keep `src/scene/`, `src/xr/`, `src/ui/`, `src/net/`, `src/protocol/` completely free of imports from `src/minimalBridge/`.
- **Reusable UI components (`docs/UI-COMPONENTS.md`):** Any new window, notice, or control (e.g., minimal-bridge connection/capability view or browser-owned settings controls) MUST use `web/src/ui/` components (`web/src/ui/reuse.test.ts` fails on hand drawing).
- **IndexedDB & multi-tab safety:** Store binary pictures as `Blob`/`Uint8Array` in IndexedDB, never base64 in `localStorage`. Guard against two tabs mutating the same IndexedDB records concurrently (pair with single-active-page `4409` semantics).
- **Keep legacy v2 green:** Do not break `web/src/world/bridgeV2Parity.test.ts` or `/v2/page` while `bridge/` remains active as the existing alternative.

### 5.3 Mandatory Sub-Agent Prompt Template (For Orchestrator Use)
Include this block verbatim in every Wave 1–3 sub-agent prompt:
- **Charter:** *"You are implementing part of Minimal Bridge (`docs/MINIMAL-BRIDGE-PLAN.md`). Hard constraints: (1) The Rust bridge ONLY forwards operations impossible in a web browser; zero product logic, UI state, prompts, schemas, DSP, or HTML parsing in Rust. (2) `config.toml` ONLY declares enabled features and their backing URLs/protocols/executables. Claude Desktop handoff is permanently eliminated."*
- **File ownership:** Explicitly list `OWNED_FILES` and `DO_NOT_TOUCH`.
- **Repo guardrails:** Include the full `Guardrail: build from the reusable components` and `Guardrail: file length limits` sections from `AGENTS.md` (strictly `<= 500` code lines per file in `minimal-bridge/`, `<= 1000` in `web/`).
- **Verification & handback:** Require running the package's exact lint/test/typecheck commands before returning, and reporting touched files, test output, and any blockers or design questions back to the Orchestrator.

---

## 6. Instructions for `AGENTS.md` and Repository References

When Wave 0 begins (or as soon as the Minimal Bridge branch opens), update the following files so **every future coding agent and CI check enforces the stricter Minimal Bridge boundaries automatically**:

### 6.1 [`AGENTS.md`](../AGENTS.md)
1. **Update `## Current Focus`:**
   - Add a bullet stating that **`minimal-bridge/`** (`vr-lobby-minimal-bridge`, protocol `minimal/v1`) is the strict, forwarder-only alternative to the legacy `bridge/` (`vr-lobby-bridge`, protocol v2), documented in [docs/MINIMAL-BRIDGE-PLAN.md](docs/MINIMAL-BRIDGE-PLAN.md).
   - State explicitly: **Do not add new product features to legacy `bridge/`** (only bug fixes or parity maintenance while migrating); new bridge-backed capabilities must fit the Minimal Bridge constraints and implement their product logic in `web/src/minimalBridge/`.
2. **Add new section `## Guardrail: Minimal Bridge strict scope (minimal-bridge/)`:**
   ```markdown
   ## Guardrail: Minimal Bridge strict scope (`minimal-bridge/`)

   `minimal-bridge/` exists so the Rust bridge never regrows into an application server. Two constraints are
   non-negotiable ([docs/MINIMAL-BRIDGE-PLAN.md](docs/MINIMAL-BRIDGE-PLAN.md)):

   1. **Forward only what a web browser cannot execute.** Allowed primitives: authenticated loopback/TLS link & OS secret
      injection, allowlisted executable spawning (`stdio-lines` with reconnectable grace TTL and `oneshot-file`),
      transparent inbound `/mcp` (+ `mcp-stdio`) JSON-RPC forwarding, allowlisted `http`/`ws`/`tcp` endpoint forwarding,
      `vr-lobby-moonlight` sidecar supervision + `str0m` WebRTC/input forwarding, and opt-in raw `web_fetch` / `open_url` /
      scoped `file_read`.
   2. **Config declares capabilities only.** `config.toml` lists only which features are enabled, their backing URLs,
      protocols, or executables, and minimal host security boundaries (`bind`, `origins`, `tls`, `secret_ref`, `cwd`,
      `roots`, `control`). Never add UI labels, runtime model/voice/language/resolution knobs, or remote config mutation.

   **Never add to `minimal-bridge/`:** scripting engines (`rhai`), remote packs/extensions/overrides, `agent-ui`
   validation/runtime/timers, ACP orchestration/prompts/permissions/modes/catalogs, Claude Desktop handoff, OpenCode
   isolation hacks, Persona logic/approvals, room tool schemas (`tools.json`), chat/behavior/picture stores,
   HTML-to-Markdown conversion, STT/TTS DSP or sentence splitting, two-role `endpoint`/`yamux`/mDNS clustering, tray
   GUIs, self-updaters, or OS service installers. All of that belongs in `web/src/minimalBridge/` (or is eliminated).

   Enforced automatically by [`scripts/check-minimal-bridge.mjs`](scripts/check-minimal-bridge.mjs) (file cap `500` code
   lines, crate banlist, total LOC ceiling, `cargo-deny`).
   ```
3. **Update `## Guardrail: file length limits`:**
   - Add `scripts/check-minimal-bridge.mjs` (`500` code-line cap, zero overrides) alongside `web/.oxlintrc.json` and `scripts/check-rust-bridge.mjs`.
4. **Update `## Guardrail: build from the reusable components`:**
   - Note in the final bullet that under Minimal Bridge, the hosted agent's instructions live in `web/src/minimalBridge/acp/prompts.ts` (not in Rust).
5. **Update the doc index & verification commands at the bottom of `AGENTS.md`:**
   - Add `[docs/MINIMAL-BRIDGE-PLAN.md](docs/MINIMAL-BRIDGE-PLAN.md)` and `[protocol/minimal-bridge-v1.md](protocol/minimal-bridge-v1.md)`.
   - Add: *"Before pushing changes to `minimal-bridge/`: `cargo clippy --locked --all-targets -- -D warnings && cargo nextest run --locked && cargo deny check` (in `minimal-bridge/`), `node scripts/check-minimal-bridge.mjs --cargo` from the repo root, and `pnpm test && pnpm typecheck && pnpm lint && pnpm check:deps && pnpm build` in `web/` if protocol types changed."*

### 6.2 Other Repository Files to Update / Add

| File | Exact Update |
|---|---|
| [`agents/memory/README.md`](../agents/memory/README.md) & new `agents/memory/minimal-bridge.md` | Add a table row for `minimal-bridge.md` ("Touching `minimal-bridge/` or `web/src/minimalBridge/`") and record verified traps (HTTPS mixed content, `exec.attach` TTL, Windows `.cmd`/Job Objects, `str0m` multi-interface ICE-Lite, dynamic `import()` bundle ceiling, Worker offloading, IndexedDB quota). |
| [`agents/memory/agent-world.md`](../agents/memory/agent-world.md) | Note that under Minimal Bridge, `web/src/minimalBridge/` is the single source of truth for tool schemas, agent UI, chat, and behaviors (no Rust duplication), and Claude Desktop handoff is eliminated. |
| [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) | Add `minimal-bridge/` and `web/src/minimalBridge/` to the §2 Monorepo Layout tree alongside legacy `bridge/`. |
| [`docs/RUST-LOBBY-BRIDGE-PLAN.md`](../docs/RUST-LOBBY-BRIDGE-PLAN.md) & [`bridge/README.md`](../bridge/README.md) | Add a top callout banner clarifying that `bridge/` is the legacy full-featured v2 implementation kept as an alternative during transition, and pointing to `docs/MINIMAL-BRIDGE-PLAN.md` for the strict forwarder-only bridge. |
| [`docs/BRIDGE-EXTENSIONS.md`](../docs/BRIDGE-EXTENSIONS.md), [`docs/PERSONAS.md`](../docs/PERSONAS.md), [`docs/ACP-AGENT-UI.md`](../docs/ACP-AGENT-UI.md), [`docs/AGENT-WORLD.md`](../docs/AGENT-WORLD.md) | Add brief top callouts distinguishing legacy `bridge/` (v2) ownership from Minimal Bridge (`web/src/minimalBridge/` ownership; extensions/Rhai/packs are v2-only; Claude Desktop handoff eliminated). |
| [`protocol/README.md`](../protocol/README.md) | Register `protocol/minimal-bridge-v1.md` and `protocol/minimal-bridge-v1.schema.json`. |
| New `scripts/check-minimal-bridge.mjs` | Zero-dependency sensor mirroring `scripts/check-rust-bridge.mjs` with stricter rules: `MAX_CODE_LINES = 500` (zero ratchets), total `vr-lobby-minimal-bridge/src/` code-line ceiling (`<= 6,000`), forbidden crate list (`rhai`, `tray-icon`, `muda`, `mdns-sd`, `self_update`, `toml_edit`, `agent-client-protocol`, `agent-client-protocol-http`, `jsonschema`, `openssl-sys`, `native-tls`, `chrono`, `directories`), forbidden domain terms/assets check (`assets/` dir forbidden in `minimal-bridge/`), zero non-test `.unwrap()`, documented `SAFETY:` on `unsafe`, `#![forbid(unsafe_code)]` on `minimal-bridge-proto`, and `--self-test`. |
| [`scripts/check-hygiene.mjs`](../scripts/check-hygiene.mjs) | Invoke `runMinimalBridgeScan` automatically whenever `minimal-bridge/Cargo.toml` exists. |
| [`.githooks/pre-push`](../.githooks/pre-push) | Trigger `minimal-bridge/` formatting, `check-minimal-bridge.mjs --cargo`, `clippy`, `test`, `export_schema --check`, and `cargo deny check` whenever `minimal-bridge/**`, `protocol/minimal-bridge-v1*`, or `frame/crates/proto/**` change. |
| [`web/.dependency-cruiser.cjs`](../web/.dependency-cruiser.cjs) | Add boundary rule keeping `src/scene/`, `src/xr/`, `src/ui/`, `src/net/`, and `src/protocol/` free of imports from `src/minimalBridge/`. |
| New `.github/workflows/minimal-bridge-ci.yml` | Dedicated CI workflow (`ubuntu-24.04-arm`, `windows-latest`, `cargo-deny`, `check-minimal-bridge.mjs --cargo`, `cargo nextest`) triggered on `minimal-bridge/**`, `protocol/minimal-bridge-v1*`, `web/src/minimalBridge/wire.ts`, and `scripts/check-minimal-bridge.mjs`. |
