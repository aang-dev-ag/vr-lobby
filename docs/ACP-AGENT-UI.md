# ACP-Hosted Agents & Self-Authored VR UI — Research and Integration Plan

> **Which bridge (2026-12-29).** "The bridge" below is the legacy `bridge/` (v2). Under
> [Minimal Bridge](MINIMAL-BRIDGE-PLAN.md) it only spawns the agent: the ACP client, the panel and its state are the
> page's (`web/src/minimalBridge/`), and the handoff to Claude Desktop is gone.

> **Note (2026-12-29):** The bridge implementation now lives exclusively in [`bridge/`](../bridge/README.md) (Rust, protocol v2). The earlier Node bridge (`tools/lobby-bridge/`) referenced in the 2026-12-27 design notes below is deprecated and removed.

*Status, 2026-12-27: **M1–M3 are implemented** in the bridge (originally `tools/lobby-bridge/`, now replaced by `bridge/`) and the web client (`web/src/agentUi/`); see [Implementation status](#implementation-status). Companion to [AGENT-WORLD.md](AGENT-WORLD.md), [AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md), [ARCHITECTURE.md](ARCHITECTURE.md) and [FRAME-PARITY-PLAN.md](FRAME-PARITY-PLAN.md).*

## Implementation status

| Milestone | State on 2026-12-27 |
|---|---|
| M0, a real agent | **Partly.** Real adapters were started and answered `initialize`; see [Real agents](#real-agents-2026-12-27). No prompt with tools, a permission or a panel has gone through one. Everything else is tested against a scripted ACP agent (`tools/lobby-bridge/test/fixtures/acp-mock-agent.js`). |
| M1–M3, bridge | Implemented, with tests over a fake page. |
| M1–M3, web | Implemented in `web/src/agentUi/` and `web/src/world/agentLink.ts`. Not seen on a headset. |
| M4, native Frame | Not started. `frame/crates/ui`, `frame/crates/rules` and `docs/FRAME-PARITY-PLAN.md`, which this document cites, are **not in this tree**. |
| M5 | Not started. |

Where this document and [protocol/agent-ui.md](../protocol/agent-ui.md) differ, the contract holds: the shapes in §7.2 and §9 were a proposal. How to use it: [bridge README](../bridge/README.md#the-hosted-agent).

Decisions taken since:

- **A busy agent makes requests wait.** What the player types or says meanwhile is kept (at most 20) and becomes a turn of its own, in order, when the agent is idle; Stop ends the running turn only (§6.3). Until 2026-12-27 such a request was refused and marked `undelivered`, which lost spoken commands. A `prompt` button of the panel is still refused while busy.
- **A new prompt keeps a pending change.** Prompts are never blocked by one. Undo restores files, not state (§7.6).
- **`action` objects stay in the panel document** the client gets; it ignores them and sends node ids. The bridge runs only what its own copy declares.
- **The panel is private** to its player, and so is `ui_screenshot`: an MCP tool, not an op of `/api/`.
- **The agent keeps the name it was started with**: its own MCP session has no `lobby_set_name`, as the name stands in the host's part of the panel. That session is known by a random value in the `/mcp` address it is given, and does not count as a second agent.
- **`ui_check` and `ui_screenshot` exist only in the hosted agent's own MCP session**, as `/mcp` is open to every local program. The random value is not on a command line: the stdio shim gets it in its environment.
- **The permission classifier fails closed** (§6.4): edits in `ui/` and reads in the workspace are allowed without asking only if every field of the call is on a short list in `src/acp/permissions.js`.
- **`fs/write_text_file` writes only below `ui/`** (§6.5), only during a turn that was not stopped, and up to 2 MiB in all. A coding CLI may load settings from other files of its working directory.
- **An answer becomes a caption** unless the agent called `lobby_say` in that turn, was stopped or failed.
- **The session is loaded again** (§6.2) if the agent advertises `loadSession`: its id is kept in `.session.json` in the workspace, from the first prompt that was answered. One attempt per start, 30 s at most, then a fresh session; what the agent replays is dropped. If the agent dies of it, it is started once more without. `session/resume` is not used.
- **An agent that ended comes back only by the player** (§6.6): `agent_restart`, or a request, which becomes the first prompt. After two failed restarts within a minute, only `agent_restart`.
- **The agent is kept in a mode that asks** (§6.4), by the owner's decision: `src/acp/modes.js` tells asking modes from others and fails closed, `host.js` sets one after `session/new` and `session/load` and whenever the agent reports another, and gives the agent up if it cannot. Both forms of ACP v1 are used, `modes` and the config option of the category `mode`. `plan` counts as neither, since an agent in it cannot build.
- **Auto-approve is a switch of the player's, not a mode of the agent's** (§6.4): the bridge answers `allow_once` in their place. It is stored in `config.toml` (since 2026-12-29, by the owner's decision), takes a confirmation in the host's part of the panel, and can be said ("auto approve on"), which only brings up that confirmation. That is the legacy bridge. On the Minimal Bridge (2026-12-31) there is no such switch: the player picks one of the agent's own permission modes under **Permissions**, and the page answers no question in their place ([PERSONAS.md](PERSONAS.md), [protocol/agent-ui.md](../protocol/agent-ui.md) §7).
- **OpenCode is told to ask through its environment** (`askEnv` in `agents.json`), as its only mode that can build allows everything by default. It is also marked `isolate: "opencode"` and launched with a bridge-owned isolated `HOME`/`XDG`/`OPENCODE_CONFIG_DIR` plus a minimal allowlisted env, so user OpenCode config, skills, MCP servers and host env cannot leak into it; the bridge's session MCP server remains the only one it receives. On macOS only OpenCode's `auth.json` is shared, as a symlink from `<isolated XDG_DATA_HOME>/opencode/auth.json` to the user's real `~/.local/share/opencode/auth.json` when present (absent if the real file does not exist yet).
- **Its name** is `--acp-name`, the catalog's, `agentInfo` or the program's, in this order.

Known gaps:

- No real agent has used the room's tools, asked a permission or written a widget. Whether a real one asks for every MCP tool is unknown.
- Windows: the launch of `.cmd` files and `taskkill` are unit-tested on Linux only.
- Setting the mode was tried with the scripted agent only. For the real ones the modes are known from `session/new` (Claude, OpenCode) or from their source (Codex, Qwen Code); Copilot's and Cursor's are not known. Table: [bridge README](../bridge/README.md#the-hosted-agent).
- Pi asks for no permission at all, and has no mode in which it would.
- Codex in `read-only` may be asked about every edit, also of `ui/` if it says more about it than the classifier knows. How that feels is unknown.
- Auto-approve cannot be switched on the wrist menu; it is on the panel, which the `panel` button on the agent's window opens.
- A `prompt` button on the panel does not start an agent that is gone.
- There is no control for a fresh session: the file has to be deleted.
- ACP's `authenticate` is not offered: signing in is done in a terminal.
- A headset, and everything of M4 and M5.

### Real agents, 2026-12-27

In a Linux container with Node 22, through `createAcpHost`, with an empty home directory, a clean environment and no proxy given to them. All speak version 1.

| Agent, version | MCP over HTTP | `loadSession` | `agentInfo.title` or `name` | Without an account |
|---|---|---|---|---|
| `@agentclientprotocol/claude-agent-acp` 0.120.1 | yes | yes | Claude Agent | **Not seen: it found an account in the container all the same**, and answered the test prompt ("Hello!") in two pieces |
| `@agentclientprotocol/codex-acp` 2.18.0 | yes | yes | Codex | `session/new` fails with -32000: `auth_required` |
| `@zed-industries/codex-acp` 0.16.0 | yes | yes | Codex | The same |
| `opencode-ai` 1.19.6 | yes | yes | OpenCode | `session/new` works, with its maker's free models. The prompt got no answer within 30 s, nor did `session/cancel` within its 10 s of grace, so it was shut down |
| `pi-acp` 0.0.36 | no (stdio) | yes | pi ACP adapter | `session/new` fails: the program `pi` is not installed. Its message names the package to install |

- `@zed-industries/claude-code-acp`, `@zed-industries/claude-agent-acp` and `@zed-industries/codex-acp` are deprecated on npm in favour of the two of `@agentclientprotocol`; the catalog was changed.
- OpenCode, Codex and Pi were also started through the catalog's `npx` command; the Claude adapter only as an installed program.
- `close()` left no process of theirs behind, `npx` in between included.
- `session/load` was tried with OpenCode, in a second process: it replayed the earlier prompt before it answered, and none of it reached `onReply`.
- An empty home directory and environment do not keep the Claude adapter from an account. Do not take them for isolation when testing.
- Not verified: `cursor`, `copilot`, `qwen`; the stdio go-between with a real agent.

---

This document answers two linked questions:

1. **How do we bring an agent into the VR lobby through ACP** (Agent Client Protocol), instead of only through MCP polling?
2. **How does that agent modify its own user interface, and have the result appear inside the VR environment**, on both the web client and the native Steam Frame client?

The design steals the *principles* of [kunchenguid/baby-menu](https://github.com/kunchenguid/baby-menu) (v0.1.25, commit `d52a7f1`, MIT), not its Electron code. Research sources: baby-menu README, `docs/architecture.md`, `docs/configuration.md`, `docs/recipes.md`, `extensions/AGENTS.md`, `src/shared/contracts.ts`, `src/main/agent-runtime.ts`, `src/main/extension-module-compiler.ts`, `src/main/extension-change.ts`; ACP specification v1 (and v2 Preview) at agentclientprotocol.com; `@agentclientprotocol/sdk` 2.16.1 and `acpx` 0.27.4 on npm as of 2026-12-27.

---

## 1. Recommendation (short version)

- **Put the ACP client in `tools/lobby-bridge/`** (the existing Node program on the player's PC). The bridge already owns the PC-side session, the pairing token, speech transcription and the MCP tool server. It launches the agent subprocess, runs `initialize → session/new → session/prompt`, streams `session/update` back to the page, and answers `session/request_permission` and `fs/*`. VR clients stay thin WebSocket clients of the bridge; they never speak ACP themselves.
- **Keep MCP for what it already does.** `session/new` takes `mcpServers`; the bridge attaches its own MCP server so the ACP agent automatically gets `world_spawn`, `world_update`, `rules_load`, `lobby_screenshot`, speech, etc. ACP carries the conversation and authority; MCP carries the room tools.
- **The agent's UI is data, not code.** The agent edits JSON files in a small workspace (`ui/layout.json`, `ui/widgets/<id>.json`) plus reads bundled recipes. The bridge validates and composes them into one `PanelDoc`, then pushes it to the player's client. The web client renders it on a `Canvas2D` texture (Three.js mesh in VR); the native client renders the same document with the existing `vr-lobby-ui` canvas (`tiny-skia` + `fontdue`) and `LobbyDrawer`-style quad. No agent JavaScript runs in either renderer, and nothing new crosses the peer-to-peer wire in v1.
- **Borrow baby-menu's whole loop:** workspace-owned edits → live hot-mount → per-turn snapshot → **diff-derived Keep / Undo** in host-owned chrome → host-owned state, timers and capabilities → recipes as specs → the agent verifies its work by looking at the rendered result.
- **Private by default.** The panel belongs to the player whose agent authored it, like baby-menu's tray popover and like the existing `Userspace` vs `Worldspace` split in [research 02](research/02-prior-art-and-inspiration.md). Promoting a panel to a shared world object is a later, additive step.

---

## 2. Research: what baby-menu actually does

Baby Menu is an Electron menu-bar app with three processes (renderer, preload bridge, main). The agent works in a directory of **extensions**: `layout.tsx`, `<id>/widget.tsx`, `<id>/components.tsx`, optional `<id>/server.ts`, plus `recipes/*.html` and an `AGENTS.md`. Its mechanism, verified in source:

| Mechanism | How baby-menu does it | Principle |
|---|---|---|
| **Agent loop** | `BabyMenuAgentRuntime` wraps `acpx` (which uses `@agentclientprotocol/sdk`). Launches built-in clean-room Claude Code / Codex adapters or a custom ACP launch command from `agents.json` (`npx pi-acp`, `cursor-agent acp`, `copilot --acp --stdio`, `qwen --acp`, `npx -y opencode-ai acp`). One turn at a time, persistent file-backed session, `permissionMode: "approve-all"`. | **Bring the agent in over ACP and keep one continuous conversation.** |
| **Workspace** | Agent's `cwd` is the extension workspace (`~/.baby-menu/extensions`, or `extensions-dev/` in dev). `AGENTS.md` tells it to stay inside and explains the contract. | **Agent edits ordinary files in a bounded, owned workspace.** |
| **Contract + design system** | Extensions import *types only* from `@babymenu/contracts` and components from `@babymenu/ui` (a host-owned Radix/Tailwind kit). The host ships `babymenu-env.d.ts` into the workspace. | **Stable, typed contract and host-owned kit; the agent composes, it does not invent infrastructure.** |
| **Recipes** | `recipes/*.html` are self-contained specs for common widgets (quotas). The agent reads the matching recipe, inspects the real data source before writing, and verifies against that live source before reporting done. | **Specs, not prompts; live verification is part of "done".** |
| **Host compilation boundary** | Widget/layout modules may import only `react`, `react/jsx-runtime`, `@babymenu/ui`, and local files. The packaged compiler transpiles with TypeScript and rewrites those specifiers to host protocol modules; arbitrary npm imports are rejected. A failing layout falls back to the built-in column so the popover never blanks. | **The renderer executes a deliberately small, host-controlled language; failure degrades gracefully.** |
| **Renderer is unprivileged** | The renderer never touches git, the agent or the filesystem; everything goes through `window.babyMenu`. Widgets are renderer-only. | **One privileged host; the UI only reads snapshots and invokes named actions.** |
| **Privileged work elsewhere** | `server.ts` runs in the main process (shell, network, credentials) via `capabilities.invoke(extensionId, action, input)`. Shared SQLite store (`context.db` / `window.babyMenu.db`, plaintext, not for secrets). | **Capabilities are explicit, named and host-owned; state has one home.** |
| **Host-owned time** | `refreshView`/`viewRefreshIntervalMs` runs only while the popover is visible; `background` tasks run on a host-owned timer (≥60 s floor). Widgets never run their own polling loops. | **The host owns lifecycle and timing; views are renderers.** |
| **Live apply + change sessions** | Edits hot-reload immediately (Vite in dev; module registry + compiled cache packaged). A change session snapshots the workspace before a turn (or uses git, requiring a clean tree). After the turn, the bar is derived from the **actual file diff**, not the agent's prose: "Added the cpu extension", "Updated the layout". Keep commits/clears; Undo restores the snapshot in place. Failed turns with no file changes close cleanly; partial changes stay undoable. | **Live preview, but every turn is reversible based on real diffs.** |

What does **not** carry over unchanged:

- **Electron / React / Tailwind / Vite / webviews.** Steam Frame cannot run an Electron app, and neither client displays arbitrary DOM in VR. Agent-authored HTML/JS is not portable to the native renderer.
- **`permissionMode: "approve-all"`.** A VR player holding a controller cannot watch a terminal, and the room can contain text that is not a request. Workspace edits can be auto-approved (that is the feature); anything else should surface as a host-owned permission prompt.
- **`server.ts` as arbitrary privileged JS.** Baby Menu accepts it because the agent is already trusted on that machine; in VR, a button on a panel can be pressed by voice or by either player, so capabilities should be a fixed, declared vocabulary first (see §7.4). Arbitrary host-side actions can be added later behind an explicit, opt-in mechanism.
- **React module compilation.** The portable equivalent across TypeScript and Rust is a declarative UI document, not compiled TSX.

---

## 3. Research: what ACP gives us (and what it does not)

ACP is JSON-RPC 2.0 between a **Client** (editor, IDE, or here the bridge) and an **Agent** (a coding-agent subprocess). Verified from the v1 specification and the TypeScript SDK README (SDK 2.16.1 ships stable **ACP v1** by default; **ACP v2 is Preview** behind `/experimental/v2`):

| Area | ACP v1 baseline | Relevance to vr-lobby |
|---|---|---|
| **Transport** | stdio is the defined transport: the client spawns the agent; newline-delimited JSON-RPC on stdin/stdout; agent logs on stderr. A Streamable HTTP / WebSocket transport is an active RFD, not the baseline. | Host the ACP client in the bridge (PC) where agent CLIs are installed and authenticated. VR clients talk to the bridge over the existing `/page` WebSocket. |
| **Initialization** | `initialize` negotiates integer `protocolVersion`, `clientCapabilities`, `agentCapabilities`, `clientInfo`/`agentInfo`, `authMethods`. | Advertise only what we implement; check `agentCapabilities` before using `loadSession`, `http` MCP, etc. |
| **Session setup** | `session/new` with absolute `cwd` and `mcpServers` (stdio required to support; HTTP/SSE optional per `agentCapabilities.mcpCapabilities`). Optional `session/load`, `session/resume`, `session/close` if advertised. | Pass the agent workspace as `cwd`, and attach the bridge's MCP server via `mcpServers`. |
| **Prompt turn** | `session/prompt` with content blocks (text baseline; image/audio/embedded resource optional). Agent streams `session/update` notifications: `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, `available_commands_update`, `current_mode_update`, `usage_update`, `notice`, etc. Turn ends with a `stopReason` (`end_turn`, `max_tokens`, `cancelled`, …). `session/cancel` aborts. | A VR player prompt becomes a real turn (the bridge can also initiate turns). Streaming updates drive status, captions and the host chrome. |
| **Permissions** | `session/request_permission` (agent → client) with `toolCall` details and options (`allow_once`, `allow_always`, `reject_once`, `reject_always`); client answers selected option or `cancelled`. | Must be renderable in VR as host-owned controls; never auto-answered blindly. |
| **Client filesystem** | If `clientCapabilities.fs.readTextFile`/`writeTextFile` are advertised, the agent calls `fs/read_text_file` / `fs/write_text_file`; the **client** performs them and is responsible for checking paths against the session root set. | Ideal for confining edits to the UI workspace and capturing changes for diffs. |
| **Client terminals** | `terminal/create`, `output`, `wait_for_exit`, `kill`, `release` if `terminal: true`. | Advertise `terminal: false` initially; no terminal in VR. |
| **Elicitation** | `elicitation/create` if the client advertises form/URL modes; host renders the form. | Later: map simple ACP elicitation forms to the same host-owned panel primitives. |
| **Transports beyond stdio** | Custom transports allowed; remote Streamable HTTP/WebSocket is an RFD. | Not needed for v1; the bridge can spawn a local proxy if a remote ACP agent appears later. |

ACP's trust model is explicit and matters for our design:

- **ACP does not sandbox the agent.** The agent runs with whatever process permissions it is launched with; permission requests are advisory, and the agent implements its own tools. The client only controls operations *it* performs (`fs/*`, `terminal/*`).
- **Treat every agent-authored string, path, URI and diff as untrusted** for rendering: no scripts from agent content, no auto-fetching remote images/links, sanitize/sanitize Markdown, reveal hidden/bidi characters.
- **Agent CLI authentication is the agent's business** (the CLI is already logged in; `authMethods` may be returned). Failure messages should be bounded and actionable, as baby-menu does.

**The gap ACP leaves:** ACP standardizes the conversation and host-rendered control surfaces (tool calls, plans, permission prompts, elicitation, notices). It has **no method for an agent to author a persistent UI of its own**. That is exactly the layer baby-menu adds above ACP with its extension workspace; this plan adds the VR-portable equivalent.

---

## 4. What exists in vr-lobby today (integration points)

| Piece | Where | What it gives us | Gap for this plan |
|---|---|---|---|
| **Bridge** | Retired Node bridge (`tools/lobby-bridge/src/bridge.js`, replaced by [`bridge/`](../bridge/README.md)) | Node ≥20.3, loopback-only (`127.0.0.1`), token-paired `/page` WebSocket, MCP `/mcp` (Streamable HTTP or `--stdio`), plain HTTP `/api`, `RequestQueue` that MCP agents pull with `lobby_next_request`, speech → request via `--stt-cmd`/`--stt-url`, captions via `lobby_say`. One page at a time. | No ACP client, no agent process launched by the bridge, no file workspace, no host state/timers, no UI document or events. Requests are pull-only; the bridge cannot start an agent turn itself (noted as an open item in [AGENT-WORLD.md](AGENT-WORLD.md) §9). |
| **Web client** | [`web/src/world/agentLink.ts`](../web/src/world/agentLink.ts), `web/src/main.ts`, `web/src/world/captionPanel.ts`, `web/src/xr/wristMenu.ts`, `web/src/scene/lobbyScene.ts` | Bridge ops on `WorldStore`, typed `PageOps`/`BridgeMessage`/`PageMessage`; VR-visible surfaces built as Three.js meshes with `CanvasTexture` (`WristMenu` 960×1056, `CaptionPanel`, talk indicator, world labels); ray/pinch hit-testing in `LobbyScene`; HTML drawers exist only in flatscreen (`index.html`: `ai-drawer`, etc.). | No ACP chat stream, permission modal, host-state panel or agent-authored UI surface. VR cannot see the HTML `ai-drawer`. |
| **Native Frame client** | [`frame/crates/ui/`](../frame/crates/ui/) (`canvas.rs`, `input.rs`, `lobby_drawer.rs`, `wrist_menu.rs`, `overlays.rs`), `frame/crates/xr-app/src/main.rs`, `frame/crates/xr-app/src/vk_renderer.rs`, `frame/crates/rules/src/bridge.rs` | `vr-lobby-ui` already renders crisp RGBA8 canvases with `tiny-skia` + `fontdue` + embedded DejaVu, dirty hashes, hit regions, ray `aim`/`press`. `LobbyDrawer` is a 1280×860 canvas shown 0.8 m wide, 1.15 m ahead, 0.06 m below eye level; quads are uploaded as `DynamicTexture` and drawn in the main Vulkan pass. Bridge protocol types and boundary checks exist in `frame/crates/rules`, and `xr-app` handles bridge ops in its IPC loop. | No UI schema/renderer, no agent panel. Note: in the current tree the daemon side does not yet spawn `AgentLink` (the Frame bridge integration is tracked by [FRAME-PARITY-PLAN.md](FRAME-PARITY-PLAN.md)); and the bridge is loopback-only, so a native Frame needs a reachable, authenticated link (existing open question in [AGENT-WORLD.md](AGENT-WORLD.md) §14). |

Two existing invariants to preserve:

- **Data crosses the wire, code does not** ([AGENT-WORLD.md](AGENT-WORLD.md) §2). Our `PanelDoc` is validated JSON; both renderers are host code.
- **Duplicate protocol definitions are changed together** ([agents/memory/agent-world.md](../agents/memory/agent-world.md)). Page/bridge protocol changes must land in `tools/lobby-bridge/src/protocol.js`, `web/src/world/agentLink.ts`, `frame/crates/rules/src/bridge.rs`, and the docs/tests together.

---

## 5. Target architecture

```text
  VR player (web page / native Frame client)
    ├─ prompt: typed in drawer, or push-to-talk (existing speech path)
    ├─ agent panel: RGBA canvas texture in VR (agent widgets + host chrome)
    └─ panel input: controller ray / hand pinch / mouse → node id + value
                    │
                    │ existing WebSocket /page (token-paired, loopback or reachable link)
                    ▼
  tools/lobby-bridge (Node, on the PC where the agent CLI lives)
    ├─ AcpHost        launches agent; initialize; session/new(cwd=workspace, mcpServers=[vr-lobby])
    │                 session/prompt; session/cancel; session/update → page events
    │                 session/request_permission → host modal in VR → answer
    │                 fs/read_text_file + fs/write_text_file scoped to workspace
    ├─ UiWorkspace    ui/layout.json + ui/widgets/*.json; watcher; validator; composer → PanelDoc
    │                 per-turn snapshot; diff; Keep/Undo; ui_check / ui_screenshot tools
    ├─ UiRuntime      validated actions → host capabilities; state store; host-owned timers
    └─ existing MCP server (/mcp + new stdio shim) ── world ops, speech, screenshots, rules
                    │
                    ▼
        ACP agent subprocess (e.g. claude/codex adapter, opencode, pi, qwen, cursor, …)
          edits files in workspace (its own tools or client fs methods)
          calls MCP tools for the room
```

Key ownership decisions:

1. **The bridge owns the ACP connection, composition, state, timers, snapshots and capabilities.** Like baby-menu's main process, it is the only component that touches the agent, the filesystem or privileged operations.
2. **The clients own only rendering, hit-testing and input capture.** A client sends `{widget, node, value}`; the bridge looks up the node's declared action in the current composed doc (clients never send capability names or arbitrary ops), checks limits, runs it, and pushes a new state snapshot.
3. **One ACP session and one agent-authored panel per player in v1.** It was private to that player; since 2026-12-30 the friend sees a picture of it and presses that (§8.3), and receives none of its code or data.
4. **ACP host is opt-in.** Without `--acp-agent` (or the drawer setting) the bridge stays exactly as it is today: MCP-only, pull loop. When an ACP host is active, player prompts go to `session/prompt` instead of `RequestQueue`; `lobby_next_request` is no longer needed by that agent (the seeded `AGENTS.md` and first prompt say so), though MCP-only scripts remain compatible in bridge-only mode.

---

## 6. ACP host in the bridge

### 6.1 Launch and configuration

- New option: `--acp-agent "<launch command>"`, plus a small `agents.json` catalog (mirroring baby-menu's `name`, `label`, `launchCommand`, `installHint`) with common entries (`opencode`: `npx -y opencode-ai acp`, `claude`: bundled/clean-room adapter or installed CLI command, `codex`, `pi`: `npx pi-acp`, `cursor-agent acp`, `copilot --acp --stdio`, `qwen --acp`). The bridge splits the launch command into argv itself and spawns **without a shell**. Start with one verified agent; treat the catalog as config, not a security claim.
- Spawn with `cwd` = workspace directory. Other agents inherit the environment minus `LOBBY_*`; OpenCode, marked `isolate: "opencode"`, gets only an allowlisted process env (`PATH`/locale and Windows system paths), bridge-owned `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR` under `<config-dir>/opencode-isolated`, and explicit `askEnv`/provider env (see `src/acp/isolation.js`). On macOS its `<isolated XDG_DATA_HOME>/opencode/auth.json` is symlinked to the user's real `~/.local/share/opencode/auth.json` when that file exists. Log stderr to a bounded ring (shown in the drawer on error, never sent to the peer).
- Use `@agentclientprotocol/sdk`'s stable v1 client pinned to an exact version. *(Corrected 2026-12-27: 2.16.1 exports no `ClientSideConnection`. A client is built with `client({ name }).onRequest(method, parse, handler).connect(ndJsonStream(…))`. Its v1 validation is strict, so `host.js` reads `session/update` from the stream before the SDK does; otherwise an unknown variant would be an error.)*; or `acpx` if we decide to reuse its session store. The bridge's Node ≥20.3 baseline and no-build-step style favor the direct SDK in plain JS with JSDoc types.
- `initialize`: `protocolVersion: 1`, `clientInfo: {name: 'vr-lobby-bridge', version}`, `clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false }`. Do not advertise capabilities that are not implemented (no elicitation/plan/subagent claims in v1). If the agent answers with an unsupported protocol version, show a bounded error and stop.

### 6.2 Session setup and MCP attachment

`session/new` with:

- `cwd`: the workspace directory (e.g. `<config-dir>/agent/`), absolute.
- `mcpServers`: attach the bridge's own MCP tools so the ACP agent has the existing room vocabulary.
  - All agents must support **stdio** MCP, so add a thin mode to the bridge binary *(built as a program of its own, `bin/lobby-bridge-mcp-stdio.js`)*: `lobby-bridge --mcp-stdio --url http://127.0.0.1:<port>/mcp` that is an MCP stdio proxy to the running bridge's Streamable HTTP endpoint. `session/new` passes `{name: 'vr-lobby', command: process.execPath, args: [bridgeBin, '--mcp-stdio', ...], env: [...]}`.
  - If the agent advertises `agentCapabilities.mcpCapabilities.http`, pass `{type: 'http', name: 'vr-lobby', url: 'http://127.0.0.1:<port>/mcp', headers: []}` directly and skip the shim. *(Built: `?acp=<random>` is part of this url; the shim gets it as `LOBBY_MCP_QUERY` in `env`.)*
- **Session persistence:** remember the session id and whether the agent supports `loadSession`/`session/resume`. If it does, reopen the same session on bridge restart; if not (most bundled adapters in baby-menu mint fresh sessions), start a fresh session cleanly and rebuild the conversation instructions from `AGENTS.md`/onboarding prompt. Never silently retry into a loop: one retry max on resume failure, then fresh. *(Built 2026-12-29: every conversation that was open is open again after a restart; those not in front start no process until chosen.)*
- **Onboarding:** seed the workspace `AGENTS.md`, `recipes/`, and an empty `ui/` on first run (managed defaults refreshed on start, user/agent widgets never deleted — baby-menu's seeding rule). The first prompt of a fresh session states: edit only this workspace, the UI contract lives in `AGENTS.md`, read the matching recipe, use `ui_check`/`ui_screenshot` to verify, and that player requests arrive as ACP prompts. Do not depend on an agent's `systemPrompt` capability; it is optional in ACP and many agents read cwd `AGENTS.md` anyway.

### 6.3 Prompt routing and updates

- **Player → agent:** a `/page` request event (typed or transcribed speech) carries `text`, `peer_id`, `at_ms`, optional `pointing_at`, optional `head`, optional `spoken`. On the Minimal Bridge every prompt also ends with whom it is from, and whether that is the agent's owner ([PERSONAS.md §2](PERSONAS.md)). If the ACP session is idle, send `session/prompt` with `[{type: 'text', text}]` (optionally include the pointing target/head in a short context block if the agent supports it; v1 text is baseline and the agent can call `world_get`). If a turn is already running, reject with a visible "agent is busy" status and leave Cancel available (baby-menu's one-turn-at-a-time rule) — or keep one queued slot; decide in M0. *(Decided at first: refuse, no queue. Changed 2026-12-27: up to 20 requests wait and become turns in order; see the decisions at the top.)*
- **Cancel:** a host Stop control sends `session/cancel` and marks pending tool calls cancelled locally; the agent must answer the prompt with `stopReason: 'cancelled'`. Also resolve pending permissions with `cancelled`.
- **Update mapping** (host-owned UI, never agent-drawn):

| ACP `session/update` | Where it appears |
|---|---|
| `agent_message_chunk` | Streaming transcript in the AI drawer / host chrome; on `end_turn` the final text may also become a short caption (≤500 chars, same as `lobby_say`). |
| `agent_thought_chunk` | Optional dim status line; not persisted in history. |
| `tool_call`, `tool_call_update` | Compact activity line: title, kind, status; `locations` shown relative to workspace; diffs not used to infer Keep/Undo labels (the real file diff is). |
| `plan`, `plan_update`, `plan_removed` | Optional checklist in host chrome (advertise capability only if we render it). |
| `current_mode_update`, `config_option_update` | Not to be ignored: the agent may have left the mode in which it asks (§6.4). |
| `available_commands_update` | Optional; ignored. |
| `usage_update` | Optional status (tokens/cost). |
| `notice` | Host toast/status; only if we advertise `session.notices`. |
| Unknown/future variants | Ignore safely; never throw on an unknown `sessionUpdate`. |

### 6.4 Permission policy and VR prompts

`session/request_permission` requires an answer; in VR there is no terminal.

- **Default policy** (configurable in the drawer):
  - Auto-allow **reads/searches inside the workspace and edits inside `workspace/ui/`** (tool kind `read`/`search`/`edit`, with every path in `locations`, `rawInput` and `content` inside, and no field that is not known to be harmless). This is the baby-menu `approve-all` spirit, scoped to the thing the agent is supposed to modify, and every turn remains undoable.
  - **Ask the player** for `execute`, `delete`, `move`, writes outside `ui/` (including `AGENTS.md`), network/fetch tools, or anything whose details we cannot classify. The host renders a modal on the agent panel and in the flatscreen drawer: tool title (Agent-authored text, shown as plain text), kind, full command/paths (with zero-width/bidi control characters removed or revealed), and the agent's offered options mapped to host buttons by `kind` (`allow_once`, `allow_always`, `reject_once`, `reject_always`). Cancel → answer `outcome: 'cancelled'`.
  - Never auto-approve based only on the agent's `title` or option `name`; classify from `kind`, `locations` and `rawInput` where possible, otherwise ask.
- **When the page is disconnected**, a permission request is held briefly (e.g. 30 s) or cancelled; never auto-allowed. Pending requests are visible when the page reconnects.
- **The agent's mode.** An agent that decides for itself never asks. After `session/new` and `session/load`, and on every `current_mode_update` or `config_option_update`, a mode that is not known to ask is changed for one that is (`--acp-mode`, the catalog's `askMode`, else `default`, `ask`, `read-only`). The answer and later updates have to confirm it. Otherwise the turn is cancelled, the status is an error with the code `mode`, and no request is delivered. `--acp-allow-auto-mode` is the way out, and the agent then decides. An agent without modes is left as it is.
- **Auto-approve.** While the player's switch is on, what would be asked is answered `allow_once`, never `allow_always`. The rules for `ui/` and the workspace stay as they are. Only the host's part of the panel and of the drawer and the player's voice reach the switch. Rules: [protocol/agent-ui.md](../protocol/agent-ui.md) §7.
- **ACP honesty:** ACP permissions are advisory. Our `fs/*` checks and UI limits control what the bridge performs; an agent that ignores permission requests and uses its own shell still runs with its own OS permissions. Document this in the guide. Optional hardening later: launch the agent in a light OS sandbox (bubblewrap on Linux, sandbox-exec on macOS, restricted token on Windows) when available.

### 6.5 Filesystem capability

- Advertise `fs.readTextFile`/`fs.writeTextFile`. Resolve every requested path against the session root set at time of use (resolve symlinks, compare components, fail closed); reads reach the workspace, writes only its `ui/`; reject anything else with a typed error the agent can read.
- Writes: only during a turn that was not cancelled; size cap per file (128 KiB) and for all of `ui/` (2 MiB, 1000 entries); write atomically; feed the workspace watcher/snapshot; reject writes to `AGENTS.md` and `recipes/` (host-managed) and to everything else outside `ui/`.
- The same `ui/` write path is used whether the agent writes with the ACP client fs methods or with its own edit tools in `cwd`, so diffs and hot reload behave identically.

### 6.6 Errors, auth, lifecycle

- Bound all failure text: spawn failure (`ENOENT`/exit), `auth_required` (show the agent's install/sign-in hint), rate limits, timeout (idle guard, e.g. 5 minutes without updates → cancel with `timeout`), crashed process. Map to structured errors on the page event stream; never stream raw provider payloads.
- Health/status: `idle`, `starting`, `working`, `waiting-permission`, `error`, `stopped`; the drawer and wrist menu show it (same line as the current agent/bridge status).
- Switching agents restarts the session; closing the bridge cancels and terminates the child agent process (and a child spawned via stdio proxy exits with it).

---

## 7. Self-authored UI: workspace, contract and host runtime

### 7.1 Workspace layout

```text
<config-dir>/agent/                 # ACP session cwd; one per bridge/player
  AGENTS.md                        # host-managed: boundary, contract summary, rules, how to verify
  recipes/                         # host-managed, refreshed on start
    README.md
    countdown.md
    counter.md
    scoreboard.md
    soundboard.md
    world-buttons.md
  ui/                              # the only tree the agent edits
    layout.json                    # optional; default: stack every widget in id order
    widgets/
      <id>.json                    # one widget document each
  state.json                       # host-owned store (not edited by the agent)
  .snapshots/                      # host-owned per-turn snapshots (not visible to clients)
```

This mirrors baby-menu's `layout.tsx` + `<id>/widget.tsx` split and gives diff labels for free: "Added the timer widget", "Updated the layout", "Removed the kit widget".

### 7.2 Panel document (proposal, to be frozen as a schema)

The bridge composes `ui/*` into one validated `PanelDoc` sent to clients. It is deliberately a small, closed vocabulary that both renderers can implement identically in spirit and share test fixtures for.

```json
{
  "version": 1,
  "revision": 12,
  "title": "kitchen timer",
  "layout": { "type": "column", "gap": 16, "padding": 24, "widgets": ["timer"] },
  "widgets": [
    {
      "id": "timer",
      "title": "kitchen timer",
      "root": {
        "type": "column",
        "gap": 12,
        "children": [
          { "type": "row", "justify": "between", "children": [
            { "type": "label", "text": "KITCHEN TIMER" },
            { "type": "status", "bind": "timer.running", "on": "live", "off": "muted" }
          ]},
          { "type": "value", "bind": "timer.remaining", "format": "duration", "style": "display" },
          { "type": "progress", "bind": "timer.remaining", "max": { "bind": "timer.total" }, "tone": "live" },
          { "type": "row", "gap": 12, "children": [
            { "type": "button", "id": "start", "label": "start", "tone": "primary",
              "action": { "kind": "timer.start", "key": "timer", "seconds": 300 } },
            { "type": "button", "id": "reset", "label": "reset",
              "action": { "kind": "timer.reset", "key": "timer" } }
          ]}
        ]
      }
    }
  ],
  "state": { "timer.running": false, "timer.remaining": 300, "timer.total": 300 }
}
```

Proposed v1 vocabulary (keep it closed; extend only with recipes + both renderers + vectors):

- **Containers/layout:** `column`, `row` (gap, padding, `/justify`: start/center/between/end, optional `grow`/fixed `width`/`height`), `spacer`, `divider`.
- **Display:** `label` (caps style token), `text` (with `bind`/`format`), `value` (large numeric/temporal), `status` (dot + text, tone tokens), `badge`, `progress` (value/max), `table`/`list` (columns/rows, bound to an array of objects), `image` (an uploaded asset hash only — no URLs; optional/later), `icon` (host token set, optional).
- **Controls:** `button` (id, label, tone, declared action), `toggle` (bind + action on change), `slider` (numeric bind + action on commit, range/step). **Text input is deferred** (VR cannot type without a keyboard strategy; see §8.4).
- **Typography/layout constraints:** host theme tokens only (`ink`, `muted`, `live`, `warn`, `danger`, surfaces; font scale `label`, `body`, `title`, `display`). No arbitrary CSS, no HTML, no links that auto-open, no network fetch from a client. Limit text length and lines; wrap/truncate deterministically.
- **Bindings:** dot paths into `state` only (`"timer.remaining"`). No expressions, no arithmetic, no function calls in the document. `format` is one of a small closed set (`text`, `integer`, `decimal1`, `percent`, `duration`). Anything computed goes through host actions/timers or the agent.
- **Validation and limits (suggested):** ≤8 widgets, ≤64 nodes per widget, depth ≤12, ≤64 KiB composed doc, ≤500 chars per text node, ≤2 000 text chars per widget, ≤16 actions per panel, state JSON ≤16 KiB. Rejections include a precise message naming the field/path (matching the repo's "refuse with what to change" convention for agent-facing errors).

### 7.3 Layout file

`ui/layout.json` optionally chooses order / simple rows / columns / gaps, referencing widget ids. Missing or invalid layout falls back to the built-in single column that stacks every valid widget by id (baby-menu's layout-fallback rule). If every widget file is missing, clients show the host fallback panel ("Ask your agent to build a panel"), not a blank window.

### 7.4 Host state, timers and capabilities

- **State store:** one plaintext JSON object persisted atomically to `<config-dir>/agent/state.json` (like baby-menu's shared DB: not for secrets; bounded size; survives page reload, live updates and bridge restarts). Widgets can declare `defaults` merged on first load. State changes push a new full state snapshot with the current revision (small, bounded). A state update alone does not require re-sending the doc.
- **Actions** — a fixed vocabulary in v1:

| `kind` | Arguments | Effect |
|---|---|---|
| `timer.start` / `timer.pause` / `timer.reset` | `key`, optional `seconds` | Host-owned timer updates `state.<key>` (`running`, `remaining`, `total`); persisted by start time + deadline so a page reload/restart continues correctly. |
| `state.set` / `state.add` / `state.toggle` | `key`, `value` | Host store mutation (numbers/strings/bools only); broadcasts snapshot. |
| `prompt` | `text` | Starts a new ACP turn from a button (e.g. a "refresh" / "ask agent" control). Rate-limited; disabled while busy. |
| `world.invoke` | `op`, `args` | Forwards a **whitelisted** existing page op through the bridge to the player's page (`play_sound`, `spawn`, `update`, `remove`, `say`, `rules_load`, `rules_unload`); validation stays with the page's `WorldStore`. Omit `clear`, `screenshot`, `asset_put`, `set_physics` initially. |
| `agent.cancel` | — | Same as the host Stop control (agents may add their own stop button if useful). |

- **Host-owned time:** every timer lives in the bridge, one tick scheduler (e.g. 4 Hz max, only while at least one timer is running), floor 250 ms, max 8 timers. Widgets cannot declare their own intervals. Optional future: a `refresh` declaration in a widget that re-runs a built-in read-only capability on a host-owned interval (baby-menu's `refreshView`/`background` split), e.g. a clock or a world snapshot poll.
- **No arbitrary server JS in v1.** Adding a new capability is a bridge change + recipe + tests. If later we want baby-menu's `server.ts` model (host-side scripts for things like weather/CPU), run it in a worker with a narrow capability API, explicit per-action names, timeouts and user-visible list; never inside the VR client.
- **Error reporting:** a refused action produces a host status line / `notice` and a log the agent can read with `ui_check`; a failing action never crashes the panel or the bridge.

### 7.5 Recipes and `AGENTS.md`

- `recipes/*.md` are self-contained specs seeded read-only, baby-menu style: capability statement, exact JSON shape, binding/action examples, host limits, error/stale handling, and **acceptance checks** including "run `ui_check` and `ui_screenshot` after writing; confirm the rendered values match the state you expect".
- Suggested starter recipes: `countdown.md` (timer + progress), `counter.md` (state add/reset + button/toggle), `scoreboard.md` (state + prompt/world.invoke, optional), `soundboard.md` (buttons invoking `world.invoke` `play_sound` on existing entities), `world-buttons.md` (spawn/update/remove/ rules), `status-monitor.md` (host state + timer/platform data if a capability exists).
- `AGENTS.md` tells the agent: work only in `ui/`; read the recipe first; never put secrets in state; do not write HTML/JS/CSS; use only the documented tokens/nodes/actions; use `ui_check` and `ui_screenshot` to verify before reporting done; one change at a time; the host chrome (permissions, Keep/Undo, Stop) is not yours.

### 7.6 Live reload, validation and change sessions

- **Watch + compose:** the bridge watches `ui/` (fs events debounced ~150 ms, plus a check after every `session/update`/turn end so it also works with agents whose writes bypass notifications). On change: validate each widget/layout, compose the `PanelDoc`, bump `revision`, push a `ui_panel` event. **Live preview while the agent is still working**, as in baby-menu.
- **Invalid intermediate state:** if a file is mid-write or invalid, keep serving the last valid composed doc and show a small host error footer (and expose the same diagnostics to the agent through `ui_check`). Recover automatically on the next valid write.
- **Change session per turn:** before each `session/prompt`, snapshot the workspace `ui/` tree (paths → bytes + mode; ignore dotfiles; bounded by workspace limits, and what is beyond them is remembered as skipped and never deleted). After the turn's `session/prompt` resolves, diff the snapshot against disk and classify changes by path: created/updated/removed widget `<id>`, layout changed, other (e.g. notes). The host derives the Keep/Undo label from this diff only: `Added the timer widget`, `Updated the layout`, `Updated 2 widgets`, or nothing when files did not change. A failed turn still keeps partial changes available for Undo; a clean failed turn shows no bar. The bar is cleared/ignored when nothing changed on disk.
- **Keep** clears the pending snapshot; **Undo** restores the pre-turn tree atomically (write files, remove created ones, keep the workspace directory) and republishes the prior doc (if the workspace is a git repo owned by the user, never touch `.git`, matching baby-menu's snapshot safety). A pending change stays until Keep, Undo, or the next prompt (which implicitly keeps it and snapshots from the current state) — or, more strictly, block new prompts until resolved; pick in M3 *(picked: the next prompt keeps it)*. Keep the mechanics identical for both clients because both only see host events.
- **Agent verification tools (new MCP tools, visible to the hosted ACP agent via `mcpServers`, and to no other MCP client):**
  - `ui_check` → `{ ok, errors, warnings, widgets, node_count, limits }` validates the workspace now and returns the composed summary; does not need a page.
  - `ui_screenshot` → asks the connected page to render the panel and return a PNG/JPEG (256–1024 px wide, rate-limited, owner-only). Web: draw the panel canvas and `toBlob`; Frame: rasterize the same `vr-lobby-ui` surface offscreen and encode. Include a `ui_check`-style state summary alongside it so the agent can compare pixels with values. This is the VR equivalent of the agent looking at the widget in the tray popover, and it is why the panel renderer must be deterministic from the doc + state.
  - Existing `lobby_screenshot` keeps showing the room only (no panel, like captions are omitted today); `ui_screenshot` is the way to see the panel.

---

## 8. Display and interaction in VR

### 8.1 One panel, two renderers

- **Web (`web/src/agentUi/`):** validator, then the panel as elements of the shared library (`web/src/ui/`), which lays them out and draws them on an RGBA canvas. In flatscreen, the same canvas is shown in a DOM container in the AI drawer (plus host controls as DOM). In immersive VR, `AgentPanel` is a Three.js `PlaneGeometry` + `CanvasTexture` mesh, placed like `CaptionPanel`/`WristMenu` in world/rig space; host chrome (title/status/Keep-Undo/permission modal/Stop) is drawn onto the same canvas by host code, with the agent's widget tree confined to a content viewport below the chrome.
- **Native Frame (`frame/crates/ui/src/agent_panel.rs`):** serde types + the same validator rules for `PanelDoc`; layout with existing `Canvas` text measurement (`tiny-skia` + `fontdue`), RGBA8 surface with dirty hash; hit regions per interactive node; upload/upload-on-dirty like `LobbyDrawer`; draw as an inline textured quad (same path as `LobbyDrawer`/`CaptionPanel` in `xr-app`). `vr-lobby-ui` already has the primitives (`fill_rounded_rect`, text, progress, glyphs) and `input.rs` has ray/pinch arbitration.
- **Shared contract, not shared pixels:** add `protocol/agent-ui.md` (normative vocabulary, bindings, actions, limits), `protocol/agent-ui.schema.json`, and `protocol/agent-ui-vectors.json` (valid/invalid docs, expected composed docs, expected hit regions and action bindings). Web + Rust tests both load the vectors (like `protocol/test-vectors.json`), guarding the "definitions exist twice by hand" trap. Pixel-identical rendering is not required (different font stacks); same elements, actions, bounds invariants and legibility rules are.

### 8.2 Placement, host chrome and input

Since 2026-12-29 the panel is opened from its agent's window in the room, not from the wrist menu, and opens toward
that agent's body ([EMBODIED-AGENTS.md §3b](EMBODIED-AGENTS.md)).

- **Placement:** reuse the lobby drawer's pose (`0.8 m` wide, `1.15 m` ahead, `0.06 m` below eyes; height from the doc aspect, capped) so it feels part of the same room UI. Open it from the wrist menu (new target `agent_panel`), the lobby drawer AI tab, or the flatscreen AI drawer; closing hides it without stopping the agent. A later option: pin an agent panel into the room (persistent world pose) or attach it to a wrist.
- **Opening behavior:** normal edits update silently (with a small unread dot on the wrist menu target); a permission request brings the panel host modal forward immediately. Do not auto-pop the panel on every edit.
- **Host chrome is not agent-controlled:** header (agent name/status), Stop, Keep/Undo bar, permission modal, error footer, and a "panels are yours" marker are drawn from host state in a reserved frame. The agent's widget tree renders only inside the content rect and cannot cover or emulate host controls; hit-testing checks modal → host controls → content. Interactive hit regions carry the owning widget/node id; hover/press states are host-rendered.
- **Input mapping:** controllers ray + trigger press, tracked-hand pinch, and flatscreen mouse follow the existing raycast → UV → hit-region path (`WristMenu`/`LobbyDrawer` in web; `lobby_drawer.aim/press` + `input.rs` arbitration in xr-app). Add the panel to the priority order (e.g. modal/permission > wrist menu > agent panel > drawer/world, or panel below wrist menu so the wrist menu always works; test the arbitration). Sliders map ray drag to value; toggles/buttons fire on press; thumbstick scrolls tall content when aimed at the panel.
- **Text entry is host-owned and deferred:** player prompts keep using push-to-talk (A/B face buttons or wrist-menu talk) and the flatscreen input box. Agent widgets in v1 do not contain text fields; permission dialogs and panel controls use buttons/toggles/sliders only. A VR on-screen keyboard or system keyboard bridge can come later as a host primitive.

### 8.3 Privacy and screenshots

- **Both players see the panel** (changed 2026-12-30: the two trust each other; it was owner-local in v1). The friend is shown a picture of it and presses that, until the owner switches Shared off. Permission questions and auto-approve are the owner's to press. The panel document and state stay on the owner's side; nothing but the picture and the friend's presses crosses.
- **Room screenshots** (`lobby_screenshot`) omit captions/wrist menu; keep omitting the agent panel so the agent sees the room, not its own surface. `ui_screenshot` returns only the owner's panel surface, and its count is shown in the drawer next to room screenshot counts (consent already established by turning the agent/ACP host on).
- **Agent-authored text** is untrusted: rendered as plain text (or a tightly whitelisted Markdown subset — no HTML, no scripts, no auto-fetched images/links), truncated, with bidi/zero-width/control characters stripped or revealed. Images only by uploaded asset hash, never remote URLs (`Data crosses the wire, code does not`).

### 8.4 Legibility and performance

- Use the drawer's proven scale: 1024–1280 logical px across ~0.8 m at ~1.15 m. Host tokens set body text large (e.g. ≥28 logical px at 1024 wide, ~1° visual angle), hit targets ≥64×64 logical px (~5 cm) with hover/press feedback; one obvious primary value; avoid dense tables in v1. Add a legibility check to `ui_check` (e.g. warn on text below the minimum token).
- Re-render only when doc revision or visible state changes; dirty-hash the surface (existing `Canvas` dirty tracking / web key string) before GPU upload. The panel is one quad and one texture like `LobbyDrawer`; keep it out of friends' frame cost entirely.

---

## 9. Bridge ⇄ page protocol and Frame parity

Following the existing style (definitions in `tools/lobby-bridge/src/protocol.js`, mirrored in `web/src/world/agentLink.ts` and `frame/crates/rules/src/bridge.rs`, documented in the bridge README):

**Bridge → page events (new):**

| Event | Payload (bounded) | Meaning |
|---|---|---|
| `ui` | `{ panel: PanelDoc \| null, state, revision, errors? }` | Current composed agent panel + state snapshot; sent on connect, on doc/state change, and after reconnect. |
| `agent` | `{ status, name?, pending?: {permission…} \| null }` | Host chrome state: ACP agent name, idle/working/waiting-permission/error, pending permission request (toolCall summary + options). |
| `agent_reply` | `{ text, done }` or chunks | Transcript for the host drawer/caption (optional if we fold into `agent`; keep separate and bounded, strip when not visible). |
| `agent_change` | `{ changes: [...], canKeep, canUndo, label? }` | Diff-derived Keep/Undo bar state after a turn. |

**Page → bridge events (new):**

| Event | Payload | Meaning |
|---|---|---|
| `ui_input` | `{ revision, widget, node, value? }` | A press/toggle/slider on an agent widget; bridge looks up the declared action in the current doc and runs it (ignore stale revision with a fresh `ui` push). |
| `agent_cancel` | `{}` | Stop the current turn. |
| `permission_answer` | `{ id, optionId? }` (`optionId` omitted = cancelled) | Answer a pending `session/request_permission`. |
| `change_action` | `{ action: 'keep' \| 'undo' }` | Resolve the pending change session. |

Existing `request`, `speech`, `world` events and `lobby_next_request` stay unchanged; when ACP is active, `request`/speech route into `session/prompt` instead of `RequestQueue`.

**Bridge → page ops (new, using the existing request/reply path):**

- `ui_screenshot`: `{ width? }` → `{ mime, data_b64, width, height }` (the page draws its current panel canvas; used only by `ui_screenshot` MCP tool).

**Native Frame:** extend `BridgeMessage`/`PageMessage` in `frame/crates/rules/src/bridge.rs` for the new events/frames; relay `ui`/`agent` events over the existing daemon↔xr IPC channel to `vr-lobby-xr`, send `ui_input`/`agent_cancel`/`permission_answer`/`change_action` back; add the new page op (`ui_screenshot`) in the xr-app bridge-op handler (rasterize the panel surface). The daemon-side AgentLink wiring and bridge reachability are prerequisites tracked with [FRAME-PARITY-PLAN.md](FRAME-PARITY-PLAN.md): the bridge currently listens on loopback only and checks `Host`, so connecting the Steam Frame's native client will need an authenticated LAN/tailnet path (or the bridge running somewhere the Frame can reach) rather than blindly opening loopback.

---

## 10. Security, privacy and limits

| Boundary | Protection |
|---|---|
| VR client → bridge | Existing pairing token + allowed origins + loopback restriction; new events/ops validated as strictly as world ops (sizes, types, node ids against the current doc). |
| Bridge ↔ agent | ACP over child stdio; no shell for spawn; bounded stderr; single turn at a time; cancel/idle timeout; agent runs with its own OS permissions (documented, not sandboxed by ACP). |
| Agent → workspace | `cwd` workspace + `AGENTS.md` boundary; client `fs/*` checks canonical paths and root set; client writes only below `ui/`, during a turn, with caps per file and in all; snapshots make turns reversible. |
| Agent UI → VR clients | Declarative JSON only: no JS/HTML/CSS, no remote fetch, no dynamic expressions; closed node/action vocabulary; strict limits; plain-text rendering with control-character filtering. |
| Agent UI → host actions | Clients send only node ids; bridge maps to declared actions and runs a fixed capability allowlist with args validated + rate-limited; no arbitrary ops, no shell, no file reads; state plaintext, no secrets. |
| Permission prompts | Host-owned chrome outside the agent viewport; edits in `ui/` and reads in the workspace auto-allowed by default if understood in full, everything else asks in VR; no auto-allow from agent prose; pending requests never silently approved. |
| Friend / room → agent | Same trust model as existing Agent World: friend-authored labels/entities/pictures are content, not instructions; our panel edits are revertible and capabilities are explicit. Prompt injection remains a model-level risk (existing §12 caveat). |
| Privacy | The friend sees the panel's picture and presses it (§8.3); permission questions are the owner's. Room screenshots exclude the panel; `ui_screenshot` is owner-only and counted, and `ui_*` tools exist only for the hosted agent's own MCP session. |
| Failure containment | Invalid doc keeps last good panel; missing doc shows host fallback; action/timer errors logged, not fatal; agent crash/exit surfaces bounded error and can restart; orphan child cleaned up on bridge exit. |

Not protected against: a malicious agent binary itself, OS-level escape by an agent that ignores ACP permissions, or flaws in browser/GUI decoders. Those match the existing residual-risk list in [AGENT-WORLD.md](AGENT-WORLD.md) §12.

---

## 11. Alternatives considered

| Option | Why rejected for v1 |
|---|---|
| Ship baby-menu (Electron) in VR | Electron cannot run on Steam Frame; no path to compose an Electron window into an OpenXR multiview Vulkan pass; heavy. We take the pattern, not the app. |
| Agent writes React/HTML/CSS/JS, rendered in a VR webview or sandboxed iframe | Works only on `web/`; Steam Frame has no HTML engine in the 3D renderer. A webview-to-texture on Frame is a large native dependency, and ACP security guidance says do not run scripts from agent content. Deferred as a flatscreen-only experiment at most. |
| Agent writes JS evaluated on clients | Needs a JS engine and UI shim in Rust, duplicates sandbox work, and violates "data crosses the wire, code does not". The existing rule-script sandbox is for world logic, not rendering; do not reuse it for UI. |
| Agent draws UI using world entities only (boxes + labels + rules) | Works today, but every button is a physics/raycast entity, layout/text is painful, and it is shared/replicated by default. Good for world content, not for a personal control surface. Keep it available via MCP tools. |
| Only ACP elicitation/permission forms as "UI" | Standard ACP forms are host-rendered, transient and conversation-scoped; they cannot express a persistent, agent-owned panel that evolves with the user's needs. Use them later *inside* host chrome, not as the UI mechanism. |
| Put the ACP client inside the Frame app or the browser page | Agent CLIs and auth live on the PC; browser pages cannot spawn processes; Frame would need Node/agent CLIs and secrets. ACP's standard transport is stdio. Keep the host in the bridge. |
| Arbitrary host-side JS actions (`server.ts`) from day one | Powerful but expands the trusted execution surface for a feature whose main win is authoring UI. Start with a fixed capability vocabulary and add host-side actions later behind explicit opt-in and isolation. |

---

## 12. Phased plan

Each milestone ends with something visible in the room and tests that run without a headset; headset checks are called out where they are the only real proof.

### M0 — ACP spike (no UI yet)
- Script in the bridge (or a throwaway harness) that launches one real ACP agent, runs `initialize` → `session/new` (cwd = temp workspace; MCP stdio shim to the running bridge's `/mcp`) → `session/prompt`, prints `session/update` variants, exercises `session/request_permission` and `fs/write_text_file`, cancels a turn, and exits cleanly.
- Verify against at least one real installed agent CLI; record its `agentCapabilities` and update behavior. Decide the initial agent catalog entry.
- **Exit:** a typed prompt in a test page round-trips through `session/prompt` and the agent's MCP tools change the world; no SDK version surprises.

### M1 — ACP host in the bridge + chat/status surface
- `src/acp/` (client, session, updates, permissions, fs scoping, errors) + config/CLI (`--acp-agent`, `agents.json`) + MCP stdio proxy mode + new page events/ops for `agent`/`agent_reply`, cancel, permission answers.
- Prompt routing from `/page` requests and speech; busy/cancel/timeouts; transcript in the flatscreen `ai-drawer`; final reply as caption; host permission modal in flatscreen (simple) and pending state visible in the drawer; status on the existing bridge/agent line.
- Tests: mock ACP agent (like `acp-mock`, deterministic) covering initialize/session/prompt/cancel/permission/fs; a real-agent manual smoke; bridge Node tests.
- **Exit:** a player asks for something in the page, the ACP agent answers and can still use `world_spawn` etc.; permissions never silently approve `execute`.

### M2 — Declarative UI contract + web renderer + VR panel
- `protocol/agent-ui.md` + schema + test vectors; workspace seeding (`AGENTS.md`, `recipes/`) and watcher/composer/validator; `PanelDoc` events; `ui_input` action dispatch (timer/state first); `ui_check` MCP tool.
- Web: layout/measure/render to canvas; host chrome (title/status/Keep-Undo placeholder/Stop/permission modal/error footer); `AgentPanel` Three.js mesh in VR with ray/pinch hit-testing; drawer/AI tab + wrist menu entry; `ui_screenshot` op/tool (web) and renderer tests with vectors.
- Package: first recipes (`countdown`, `counter`, `world-buttons`) and an ACP agent run that creates a widget from a spoken request, hot-swaps it live, and verifies with `ui_check`/`ui_screenshot`.
- **Exit:** in headless Chromium + IWER (two tabs), asking for "a countdown timer with start and reset" produces a panel visible in VR, buttons drive host timers/state, speech and typed prompts work, and the friend receives nothing.

### M3 — Change sessions, Keep/Undo, richer host runtime
- Snapshot before each turn; diff classification and labels; `agent_change` events + Keep/Undo controls in web host chrome (flatscreen + VR); rollback republishes; partial changes after failed turns; no-change turns clear the bar.
- Persist state across reload/restart; timer deadline persistence; `prompt` and whitelisted `world.invoke` actions; busy/queue decision; error reporting (`ui_check` log diagnostics); rate limits and action validation tests.
- **Exit:** Undo restores the exact previous panel in VR; Keep survives reload; state survives page reload and bridge restart; two-turn flow labels match actual diffs.

### M4 — Native Frame parity
- `vr-lobby-ui::agent_panel` (types/validator/layout/render/hit regions) implementing the same vectors; upload/draw quad in `xr-app` like `LobbyDrawer`; input in the existing arbitration; daemon/AgentLink message wiring for the new events/ops (with the Frame bridge-reachability prerequisite resolved or explicitly scoped); `ui_screenshot` rasterization on Frame.
- **Exit:** shared fixtures pass in both vitest and Rust tests; the same panel renders and accepts presses on Frame in a smoke run; no change to the 72 fps budget without measurement.

### M5 — Optional extensions
- **Shared panels:** promote a panel (or a widget) to a world object (new optional entity component or a dedicated replicated data path), validated as data on the friend's client, visible to both and used by both. This is where a game control panel/scoreboard lives, still no code across the wire.
- **Host-side actions:** opt-in worker-isolated host scripts and a capability registry (e.g., local system stats, HTTP fetch with allowlists), with explicit names shown to the player; ACP elicitation forms mapped to host-rendered controls; richer primitives (text input + on-screen keyboard/Steam keyboard integration, images from uploaded assets, sparkline).
- **Hardening:** OS sandbox wrapper for the agent when available; ACP v2 entrypoint evaluation once it leaves Preview; bridge reachability story for Frame (tailnet/tunnel/TLS).

---

## 13. Open decisions and risks

| Question | Proposal / notes |
|---|---|
| Which ACP agent is the reference target for M0? | Pick one the user already has installed/authenticated (OpenCode/Claude/Codex/pi). The adapter must support `session/prompt` streaming and report `agentCapabilities` accurately; catalog is config-driven so others follow. |
| Auto-allow edits inside `ui/`? | Yes by default, with Keep/Undo as the safety net; expose "ask for every edit" in settings. Ask always for execute/outside. |
| Panel private or shared? | Private per player in v1 (matches baby-menu and the `Userspace` split); shared promotion is M5 and explicit. |
| Panel placement? | Open in front like the lobby drawer; later allow pinning or wrist attach. |
| Text input in widgets? | Deferred; prompts use the existing speech path / flatscreen input. Text fields need a VR keyboard decision first. |
| Host-side arbitrary actions? | Deferred past v1; fixed action allowlist first. |
| Frame bridge reachability | Must be solved alongside M4: loopback-only bridge + `Host` check cannot serve the native Frame across the LAN. Options: authenticated LAN/tailnet listener, a tunnel on the Frame side, or hosting the bridge on a machine both can reach. This is already an open question in [AGENT-WORLD.md](AGENT-WORLD.md) §14. |
| ACP v1 vs v2 Preview | Implement against stable **v1** (SDK default). Keep the update mapper tolerant of unknown variants so a v2 migration is mechanical; revisit when v2 is no longer Preview. |
| Snapshot resolution rule | Keep/Undo bar persists until acted on or implicit keep by the next prompt; verify with the UX that prompts are not blocked unexpectedly while a pending change exists. |
| Verification on hardware | All of M0–M4 can be checked in unit tests + headless Chromium/IWER and Rust container tests; real Frame rendering/input comfort, real agent CLI behavior, and text legibility at 1.15 m still need a worn headset run. |

---

## 14. References

- Baby Menu: <https://github.com/kunchenguid/baby-menu> (v0.1.25, `d52a7f1`), `docs/architecture.md`, `docs/configuration.md`, `docs/recipes.md`, `extensions/AGENTS.md`.
- Agent Client Protocol: <https://agentclientprotocol.com/> — v1 overview, initialization, session setup, prompt turn, tool calls, file system, transports, security; v2 overview/migration (Preview); TS SDK 2.16.1 README (`@agentclientprotocol/sdk`, stable v1 default, `experimental/v2` entrypoint); npm `acpx` 0.27.4.
- vr-lobby: [AGENT-WORLD.md](AGENT-WORLD.md), [AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md), [FRAME-PARITY-PLAN.md](FRAME-PARITY-PLAN.md), [bridge/README.md](../bridge/README.md), [protocol/world.md](../protocol/world.md).
