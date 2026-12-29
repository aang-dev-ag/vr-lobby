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
cargo fmt -p vr-lobby-minimal-bridge-proto -p vr-lobby-minimal-bridge --check   # not --all: that reformats frame/
cargo clippy --locked --all-targets -- -D warnings
cargo nextest run --locked                                                      # or: cargo test --locked
cargo deny check
cargo run --locked -p vr-lobby-minimal-bridge-proto --bin export_schema         # --check in CI
node ../scripts/check-minimal-bridge.mjs --cargo
```

## Sandboxed Claude Code on Windows

The Minimal Bridge runs Claude Code isolated from your normal Claude Code and Claude Desktop data:
only `vr-lobby` MCP tools, workspace-confined `Read`/`Write`/`Edit`/`Glob`/`Grep`, and MCP servers
added inside the sandbox's own `CLAUDE_CONFIG_DIR` are available. Shell, web, subagents, skills,
hooks, auto-memory, and project `.claude/` / `.mcp.json` files are disabled by default.

1. Install Node.js 22+.
2. Create an existing workspace folder, e.g. `mkdir $HOME\vr-lobby-workspace`.
3. Sign in once **inside the sandbox config dir** (leaves your default Claude Code and Claude Desktop untouched):
   ```powershell
   $cfg = "$(vr-lobby-minimal-bridge config path | Split-Path)\claude-isolated\config"
   $env:CLAUDE_CONFIG_DIR = $cfg
   npx -y @agentclientprotocol/claude-agent-acp --cli auth login
   ```
   (On macOS/Linux: `CLAUDE_CONFIG_DIR="$HOME/Library/Application Support/vr-lobby-minimal-bridge/claude-isolated/config" npx -y @agentclientprotocol/claude-agent-acp --cli auth login`.)
4. Optional — add a sandbox-only MCP server (for example `t3-code`):
   ```powershell
   $env:CLAUDE_CONFIG_DIR = $cfg
   npx -y @agentclientprotocol/claude-agent-acp --cli mcp add --transport http --scope user t3-code http://127.0.0.1:3773/mcp
   ```
5. Run `vr-lobby-minimal-bridge config init`, then edit the config (`vr-lobby-minimal-bridge config path`):

```toml
[features.mcp_ingress]
enabled = true

[[features.executables]]
id = "claude"
kind = "stdio-lines"
command = "npx -y @agentclientprotocol/claude-agent-acp"
cwd = "~/vr-lobby-workspace"
clean_env = true
env_paths = { CLAUDE_CONFIG_DIR = "claude-isolated/config", HOME = "claude-isolated/home", USERPROFILE = "claude-isolated/home", APPDATA = "claude-isolated/appdata", LOCALAPPDATA = "claude-isolated/local-appdata", TMPDIR = "claude-isolated/tmp", TMP = "claude-isolated/tmp", TEMP = "claude-isolated/tmp", npm_config_cache = "claude-isolated/npm-cache" }
```

6. Run `vr-lobby-minimal-bridge config check`, start `vr-lobby-minimal-bridge serve`, then run
   `vr-lobby-minimal-bridge pair` in a terminal and open the printed link in Chrome.
7. Allow Chrome's local network access prompt when connecting to `127.0.0.1:47815`, then turn the agent on.

## Sandboxed OpenCode

To match the same isolation for OpenCode, point `env_paths` at `opencode-isolated/`, symlink only
your `auth.json` into `opencode-isolated/xdg/data/opencode/auth.json`, and deny all tools except
workspace file tools, `vr-lobby_*`, and any MCP server defined inline inside `OPENCODE_CONFIG_CONTENT`:

```toml
[[features.executables]]
id = "opencode"
kind = "stdio-lines"
command = "opencode acp"
cwd = "~/.local/share/vr-lobby/workspace"
clean_env = true
env_paths = { HOME = "opencode-isolated/home", USERPROFILE = "opencode-isolated/home", XDG_CONFIG_HOME = "opencode-isolated/xdg/config", XDG_DATA_HOME = "opencode-isolated/xdg/data", XDG_CACHE_HOME = "opencode-isolated/xdg/cache", XDG_STATE_HOME = "opencode-isolated/xdg/state", TMPDIR = "opencode-isolated/tmp", TMP = "opencode-isolated/tmp", TEMP = "opencode-isolated/tmp", npm_config_cache = "opencode-isolated/npm-cache", OPENCODE_CONFIG_DIR = "opencode-isolated/config" }
env = { OPENCODE_DISABLE_PROJECT_CONFIG = "1", OPENCODE_CONFIG_PROJECT_DISABLE = "1", OPENCODE_DISABLE_CLAUDE_CODE = "1", OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = "1", OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = "1", OPENCODE_DISABLE_AUTOUPDATE = "1", OPENCODE_CONFIG_CONTENT = "{\"permission\":{\"*\":\"deny\",\"read\":\"allow\",\"glob\":\"allow\",\"grep\":\"allow\",\"edit\":\"ask\",\"write\":\"ask\",\"vr-lobby_*\":\"allow\",\"external_directory\":\"deny\"},\"agent\":{\"build\":{\"permission\":{\"*\":\"deny\",\"read\":\"allow\",\"glob\":\"allow\",\"grep\":\"allow\",\"edit\":\"ask\",\"write\":\"ask\",\"vr-lobby_*\":\"allow\",\"external_directory\":\"deny\"}}}}" }
```

Add any sandbox-only MCP server (e.g. `t3-code`) under `"mcp"` in `OPENCODE_CONFIG_CONTENT` and
whitelist its prefix (e.g. `"t3-code_*": "ask"`) before `"external_directory": "deny"`.
