# Traps in the Rust bridge (`bridge/`)

- Never `cargo fmt --all` in `bridge/`: it also reformats `frame/`. Name the packages (see `bridge/README.md`).
- Linting the Windows target from a Mac fails in `ring`'s build script (no Windows C headers). Clippy links nothing, so
  point `CC_x86_64_pc_windows_msvc` and `AR_x86_64_pc_windows_msvc` at stub scripts that only create their output files.
- `cargo deny check` refuses OpenSSL and copyleft: `native-tls` pulls in `openssl-sys` on Linux, and the `directories`
  crate pulls in MPL-2.0 `option-ext`.
- With reqwest's `rustls-no-provider`, a client built before `vr_lobby_bridge::init_tls()` panics.
- The `wyoming` crate (0.2.1) cannot build or parse a message that has data, so the framing is in `stt/wyoming.rs`.
- rmcp serves protocol 2026-07-28 statelessly (no session id); the server therefore offers nothing newer than
  2025-11-25, because agents are told apart by their session.
- The ACP SDK's `Client.v1()` builder checks the `initialize` protocol version itself and only says "Invalid request", so
  `acp/rpc.rs` uses the raw `Builder::new(Client)`. A lost connection has two errors: connection terminated, and incoming
  transport closed.
- `chrono` is flagged unmaintained (RUSTSEC-2026-0543), so `cargo deny` refuses it; use `time`.
- The mock agent makes HTTPS-capable MCP calls, so its `main` calls `init_tls()` too.
- A DNS-SD service name has at most 15 bytes. `mdns-sd` accepts a longer one in `register` and only logs an error later, so
  nothing is advertised; the endpoint's type is `_vr-lobby._tcp` for that reason.
- In a test, `current_exe()` is the test binary: set `HostedSetup::shim` to the bridge's, or an agent's stdio MCP server never
  starts.
- The tray has its own event loop per system (no winit). `muda` 0.22 menu handlers take an `Arc`; on Linux use
  `tray-icon`'s `ksni` feature, which needs no GTK (`ksni` is Unlicense, allowed for that crate only in `deny.toml`).
- `aws-lc-sys` is in the tree anyway: the ACP SDK's HTTP crate turns it on in `rustls`. `ring` is the installed provider.
- Video: `web/scripts/check-bridge-video.mjs` decodes the forwarder's WebRTC and WebCodecs output in Playwright's
  Chromium (`channel: 'chromium'`; H.264 works there, on macOS in hardware). str0m is ICE-lite and offers one
  `127.0.0.1` candidate; that connects also with the microphone granted, on macOS.
- The lobby page (`web/`) and `frame/` speak only this bridge's protocol (`protocol/bridge-v2.md`) as of 2026-12-28.
  `tools/lobby-bridge/` is kept for the way back until this one has run on Windows, a Mac–Windows pair and a headset.
- `frame/`'s daemon and XR app build on Linux only: an image of `frame/Dockerfile.dev`, with the repository mounted whole
  (`frame/crates/rules` depends on `bridge/crates/bridge-proto` by path). `vr-lobby-rules` also tests on macOS.
- No macOS job in CI or releases since 2026-12-28: GitHub's macOS runners never picked up a job for this repository, so
  the runs hung. Code under `cfg(target_os = "macos")` is compiled only by hand; after changing it, build and test on a Mac.
- `frame/` was not `rustfmt`-clean before the bridge work; `cargo fmt` there rewrites much unrelated code.
- Silence from a speech server after `Finalize` does not mean it has nothing to say: another bridge is quiet while its
  own program runs, and FluidAudio's CLI takes about 12 s to start after an idle spell (measured on a Mac, 2026-12-28).
  `stt/deepgram.rs` asks such a server to close and waits for that as long as for any backend.
- Hosted agents get no built-in tools (`acp/restrict.rs`, 2026-12-28). Check a change against the real program with a
  stand-in model server that logs the offered tools, as a unit test cannot tell what it honours. Seen that way:
  OpenCode 2.6.7 takes v1's `permission` in `OPENCODE_CONFIG_CONTENT` and ignores `OPENCODE_PERMISSION`;
  `claude-agent-acp` 0.120.1 takes `_meta.claudeCode.options.tools: []`. `pi-acp` 0.0.36 passes no MCP server to Pi.
  Test configs that start the mock agent need `unrestricted_tools = true`.
- Hosted sessions start with `auto_approve = true` by default (`ProviderSection.auto_approve`,
  `HostConfig.auto_approve`, 2026-12-28). `Host::page_connected(false)` only arms the 30 s
  `auto_approve_no_page` timer when `!config.auto_approve`, so a bridge running without a page does
  not disarm default-on auto-approve.
