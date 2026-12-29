# vr-lobby-minimal-bridge

The strict, forwarder-only alternative to [`bridge/`](../bridge/README.md): it gives the lobby page what a web browser
cannot do itself, and nothing else. Plan: [docs/MINIMAL-BRIDGE-PLAN.md](../docs/MINIMAL-BRIDGE-PLAN.md). Protocol:
[protocol/minimal-bridge-v1.md](../protocol/minimal-bridge-v1.md).

**Status (2026-12-29): implemented end-to-end across `minimal-bridge/` and `web/src/minimalBridge/`.** Guardrail limits:
`<= 500` code lines per `.rs` file, `<= 6,500` total code lines in `crates/vr-lobby-minimal-bridge/src/`, zero
`#[allow(...)]`.

## Scope

Two rules, checked by [`scripts/check-minimal-bridge.mjs`](../scripts/check-minimal-bridge.mjs):

1. **It only forwards**: the authenticated loopback or TLS link and OS secrets, allowlisted programs, the inbound
   `/mcp` JSON-RPC, allowlisted `http`/`ws`/`tcp` endpoints, the Moonlight sidecar with WebRTC and input, and opt-in
   raw `web_fetch`, `open_url` and `file_read`. No product logic, UI state, prompts, schemas, audio processing or HTML
   parsing: those are `web/src/minimalBridge/`'s.
2. **`config.toml` declares capabilities only**: which features are on, the URLs, protocols or programs behind them,
   and the host's security boundaries.

It listens on port `47815`, so that it can run beside the legacy bridge on `47810`.

## Layout

- `crates/minimal-bridge-proto`: the wire types and their TypeScript and JSON Schema export.
- `crates/vr-lobby-minimal-bridge`: the program. `src/contracts.rs` is what its modules share.

All dependencies of the planned modules are already declared. `keyring` itself is not among them: its default Linux
store pulls in a banned crate, so the platform stores are used with `keyring-core`, and on Linux that is the kernel
keyring, which does not outlive a reboot.

## Build and test

```sh
cargo build
cargo fmt -p vr-lobby-minimal-bridge-proto -p vr-lobby-minimal-bridge -p xtask --check   # not --all: that reformats frame/
cargo clippy --locked --all-targets -- -D warnings
cargo nextest run --locked                                                      # or: cargo test --locked
cargo deny check
cargo run --locked -p vr-lobby-minimal-bridge-proto --bin export_schema         # --check in CI
node ../scripts/check-minimal-bridge.mjs --cargo
```

## Video

The bridge runs [`vr-lobby-moonlight`](../sidecars/moonlight) for it: started, watched and ended with the bridge. It is
GPL-3.0, so it stays a program of its own.

```sh
cargo bundle    # builds both, into target/bundle
```

Copy what is in `target/bundle` into one folder. With `features.video.executable` left out, the bridge runs the sidecar
beside it.

## Local Claude Code on Windows

1. Install Node.js 22+ and sign in once by running `claude` in a terminal.
2. Create an existing workspace folder, e.g. `mkdir $HOME\vr-lobby-workspace`.
3. Run `vr-lobby-minimal-bridge config init`, then edit the config (`vr-lobby-minimal-bridge config path`):

```toml
[features.mcp_ingress]
enabled = true

[[features.executables]]
id = "claude"
kind = "stdio-lines"
command = "npx -y @agentclientprotocol/claude-agent-acp"
cwd = "~/vr-lobby-workspace"
```

4. Run `vr-lobby-minimal-bridge config check`, start `vr-lobby-minimal-bridge serve`, then run
   `vr-lobby-minimal-bridge pair` in a terminal and open the printed link in Chrome.
5. Allow Chrome's local network access prompt when connecting to `127.0.0.1:47815`, then turn the agent on.
