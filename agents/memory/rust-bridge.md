# Traps in the Rust bridge (`bridge/`)

- Never `cargo fmt --all` in `bridge/`: it also reformats `frame/`. Name the packages (see `bridge/README.md`).
- Tests that hold something against the clock run beside every other test on a shared CI runner (one took 300 ms
  against a limit of 250 ms on Windows, 2026-12-29; 60 ms on a developer's PC). Wait for a fact, not a sleep
  (`Scripts::running()`); hold the quickest of several runs against a limit of many times the usual; and know that
  anything that changes thread (a script call, reading a script) mostly measures the scheduler when the machine is
  busy: measured with 60 busy loops on 20 processors, forty scripts loaded in 1.5 s and a call took 25 ms on average.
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
  The old JavaScript/Node bridge (`tools/lobby-bridge/`) is deprecated and removed (2026-12-29); do not rely on it or recreate it — all bridge work lives in `bridge/`.
- `frame/`'s daemon and XR app build on Linux only: an image of `frame/Dockerfile.dev`, with the repository mounted whole
  (`frame/crates/rules` depends on `bridge/crates/bridge-proto` by path). `vr-lobby-rules` also tests on macOS.
- No macOS job in CI or releases since 2026-12-28: GitHub's macOS runners never picked up a job for this repository, so
  the runs hung. Code under `cfg(target_os = "macos")` is compiled only by hand; after changing it, build and test on a Mac.
- `frame/` was not `rustfmt`-clean before the bridge work; `cargo fmt` there rewrites much unrelated code.
- Silence from a speech server after `Finalize` does not mean it has nothing to say: another bridge is quiet while its
  own program runs, and FluidAudio's CLI takes about 12 s to start after an idle spell (measured on a Mac, 2026-12-28).
  `stt/deepgram.rs` asks such a server to close and waits for that as long as for any backend.
- Do not share one target or build folder between worktrees (`CARGO_TARGET_DIR`, `build.build-dir`) to save disk:
  Cargo 1.98 can judge another checkout's build fresh and run its code (tested 2026-12-29 on a toy workspace with a
  path dependency, the second checkout's files older than the first build). `bridge/Cargo.toml` keeps builds small instead.
- CI (2026-12-29, measured on GitHub's runners): a warm Windows test job spent 21 s in "Updating crates.io index"
  though every crate was in the cache (1 s on Linux). `CARGO_NET_OFFLINE` on a cache hit does not avoid it: the index that
  `Swatinem/rust-cache` restores lacks entries, and cargo then fails with "no matching package named `indexmap`".
  Only our own five crates compile on a warm run; dependencies do not. `Swatinem/rust-cache` keys on the lock file and
  each manifest's dependencies but not on profiles, hence the extra key made of the `[profile.*]` tables only.
- CI cache (measured 2026-12-29): one set of the six Rust caches is 2.7 GB of the repository's 10 GB, and each change
  of `Cargo.lock` makes a new set, hence `prune-caches` in `release-bridge.yml`. Compiled tests were kept as a nextest
  archive until then: 0.7 GB for each change of the sources, restored in 1 of about 25 releases. Do not bring it back.
- A slow publish step (15 to 50 s instead of 5) is GitHub's asset upload stalling on one of the two archives; signing
  and creating the release take about 1 s (release and asset timestamps, 2026-12-29).
- Try the release's build jobs without releasing: `gh workflow run release-bridge.yml --ref <branch>`.
- Tests run under cargo-nextest in CI and must pass under `cargo test` too. One test binds the default port 47810 if it
  is free (`tray.rs`, `a_first_run_writes_a_configuration_and_serves_it`); skip it on a computer where a bridge runs.
- Releases: the version is `0.2.<run number>` and the updater (`self_update` 1.4) picks the highest semver among newer
  releases, not the latest published. Publishing is serialized by a concurrency group with `queue: max` on the publish
  job alone; its first step skips a run when a higher `bridge-v0.2.N` tag exists or that tag's commit is not an
  ancestor of the run's commit. GitHub's default queue keeps one pending run per group and cancels the rest.
- Building on Windows with 16 jobs ran out of page file ("paging file is too small", os error 1455) on a PC with 32 GB
  and a nearly full disk (2026-12-29); `cargo test -j 4` got through. A test build is 3.6 GB.
- Script trust gate (2026-12-29, `ext/trust.rs`): built before anything can trigger it, at the owner's wish, so it is
  not forgotten later. Keep it fail-closed. A new `Runtime` must answer `confinement()`; one that says `Sandboxed`
  goes into the list in `ext/script/tests/sandbox.rs` with a pin of its own. A new source of extensions must pass an
  `Origin` to `ext::load_as`; a signed pack from `main` is `Elsewhere` (both players' agents push to `main`). The pin
  test reads `rhai_lang.rs` and `Cargo.toml` as text: changing how the engine is set up or the `rhai` features fails
  it on purpose.
- The fetch of the shared pack (`ext/pack/fetch.rs`) is one task per node, started in `http::start`. It must never be
  awaited by start-up, the page socket or a tool call: a page that connects only calls `hub.pack.nudge()`. Tests
  get no pack unless they call `hub.ext.set_pack` (the default setting is off), and a build without
  `VR_LOBBY_PACK_PUBKEY` (every local build) has none either.
- The owner approves a blocked script in the lobby (2026-12-29, the owner's decision: a pop-up, no terminal):
  `ext/ask.rs` asks through `script.prompt` and takes `script.answer`, the page draws it in `web/src/approval/`
  (the `approval` window set, as for personas). Keep these: `Asks::answer` is called from the page socket's reader
  in `http.rs` only; `ext/approve.rs` stays the only writer of `approved-scripts.toml`; never let auto-approve, an
  MCP tool, a script host function or a peer message answer it. `ext/tests/ask.rs` and
  `web/src/approval/scriptQuestion.test.ts` read the sources to pin that, and fail on a second caller. The gate can
  only be triggered in unit tests (`Extensions::read_as`, `cfg(test)`): the tests' runtime without a sandbox and
  their origin "elsewhere" are not in a release build. Not tried in a headset as of 2026-12-29. The page is the
  trusted part: a page changed on `main` could send the answer; the log line and tray notice are what tells the owner.
- **MCP protocol version "2026-07-28" is refused on purpose (looked at 2026-12-29).** Clients that try it first
  get "Unsupported protocol version" and open a second session with "2025-11-25"; that is two lines in the log and
  no fault. `rmcp` 3.17 already knows the newer version (`ProtocolVersion::V_2026_07_28`, its `NO_INITIALIZE`):
  it has no `initialize` and no sessions, and `McpSession::supported_protocol_versions` stops at 2025-11-25 because
  a session is what an agent of the room is (its id, its puppet, its place in `lobby_next_request`). Taking the
  newer version means giving agents an identity without sessions, not a newer library.
- Updates (2026-12-29): only the tray updates by itself (`tray/controller.rs`); `serve`, `endpoint` and the service
  do not. Until this change the tray looked once at start, installed only on a menu click and logged no result, so
  an installed bridge stayed behind without a trace (seen on the owner's PC: 0.2.59 while 0.2.62 was out). A build
  up to 0.2.62 needs one click to get past it. `Service::in_use` decides what an update waits for.
