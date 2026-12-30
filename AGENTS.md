# Working on vr-lobby

Shared memory for coding agents lives in [`agents/memory/`](agents/memory/README.md). Read its index
before starting, open the notes that bear on your task, and update them when you learn something
the code and git history do not show.

## Current Focus (2026-12-29)

- **Stabilize the web client (`web/`) first.** The native Rust Steam Frame client (`frame/`) is on the back burner until `web/` is solid.
- Do **not** proactively port features to `frame/`, enforce `frame/` parity, or block `web/` changes on `frame/` unless explicitly asked.
- **Lobby bridge is Rust-only (`bridge/`).** The previous JavaScript/Node-based lobby bridge (`tools/lobby-bridge/`, including its Node `acp-relay`, `stt-relay`, `config.json`, `/page` v1 protocol, and the desktop helper's `bridge.json` launcher) is **deprecated, removed, and no longer exists**. Do **not** reference, rely on, or attempt to recreate it.
- **Minimal Bridge migration is actively in progress ([docs/MINIMAL-BRIDGE-PLAN.md](docs/MINIMAL-BRIDGE-PLAN.md)).** An alternative, strict forwarder-only Rust bridge (`minimal-bridge/`, protocol `minimal/v1`) is being built alongside the existing `bridge/` (`vr-lobby-bridge`, protocol v2). **All follow-up sessions and parallel work happening before Minimal Bridge lands MUST already account for this new architecture:**
  - **Bridge sole responsibility:** Forward only operations impossible inside a web browser (authenticated loopback/TLS link & OS secret injection, allowlisted executable spawning, transparent inbound `/mcp` JSON-RPC forwarding, allowlisted `http`/`ws`/`tcp` forwarding, Moonlight sidecar + `str0m` WebRTC/input forwarding, and opt-in raw `web_fetch` / `open_url` / scoped `file_read`).
  - **Bridge config sole scope:** Declare only enabled features and the URLs, protocols, or executables backing them (plus minimal host security boundaries). How an agent is set up (variables, private folders, permission rules) is the page's (`web/src/minimalBridge/acp/launch.ts`, `page_env`). Never add UI labels, runtime model/voice/language/resolution preferences, or remote config mutation.
  - **Do not grow legacy `bridge/` with new application logic:** Keep changes to `bridge/` limited to urgent bug fixes or compatibility maintenance. Put new product logic, UI state, prompts, tool schemas, persistence, audio DSP, and settings in `web/` (structured so they work with or migrate cleanly into the future `web/src/minimalBridge/`), and do not add new coupling to legacy `bridge/` internals (Rhai scripting, remote packs/extensions, server-side `agent-ui` validation/runtime, server-side ACP orchestration/prompts/personas, HTML-to-Markdown, STT/TTS DSP, `endpoint`/`yamux`/mDNS clustering, tray/updater/service installer).
  - **Claude Desktop handoff is permanently eliminated:** Do not extend, wire new features into, or rely on Claude Desktop handoff.

## Guardrail: Minimal Bridge strict scope (`minimal-bridge/`)

`minimal-bridge/` exists so the Rust bridge never regrows into an application server. Two constraints are
non-negotiable ([docs/MINIMAL-BRIDGE-PLAN.md](docs/MINIMAL-BRIDGE-PLAN.md)):

1. **Forward only what a web browser cannot execute.** Allowed primitives: authenticated loopback/TLS link & OS secret
   injection, allowlisted executable spawning (lines, bytes or a terminal, with reconnectable grace TTL, and
   `oneshot-file`), transparent inbound `/mcp` (+ `mcp-stdio`) JSON-RPC forwarding, allowlisted
   `http`/`ws`/`tcp`/`udp` endpoint forwarding, `vr-lobby-moonlight` sidecar supervision + `str0m` WebRTC (picture and
   sound) and input forwarding, and opt-in raw `web_fetch` / `open_url` / scoped `file_read`.
2. **Config declares capabilities only.** `config.toml` lists only which features are enabled, their backing URLs,
   protocols, or executables, and minimal host security boundaries (`bind`, `origins`, `tls`, `secret_ref`, `cwd`,
   `roots`, `control`). Never add UI labels, runtime model/voice/language/resolution knobs, or remote config mutation.

**Never add to `minimal-bridge/`:** scripting engines (`rhai`), remote packs/extensions/overrides, `agent-ui`
validation/runtime/timers, ACP orchestration/prompts/permissions/modes/catalogs, Claude Desktop handoff, OpenCode
isolation hacks, Persona logic/approvals, room tool schemas (`tools.json`), chat/behavior/picture stores,
HTML-to-Markdown conversion, STT/TTS DSP or sentence splitting, two-role `endpoint`/`yamux`/mDNS clustering, tray
GUIs, self-updaters, or OS service installers. All of that belongs in `web/src/minimalBridge/` (or is eliminated).
The one exception to where it goes: the tray icon, with restart and a manual update, is a program of its own,
[`minimal-bridge-tray/`](minimal-bridge-tray/) (user's decision, 2026-12-30). It runs the bridge as a child; keep it
at that, and none of it in the bridge.

Enforced automatically by [`scripts/check-minimal-bridge.mjs`](scripts/check-minimal-bridge.mjs) (file cap `500` code
lines, crate banlist, total LOC ceiling, `cargo-deny`).

## Guardrail: versioned protocols, one version back

Everything ships continuously from `main` (the page to GitHub Pages, the lobby bridge and the communicator as GitHub
Releases),
with no stable channel, so the two ends of a connection are often on different builds. **A protocol at version N
must keep working with version N-1, and that compatibility is handled in code.** This covers every protocol between
programs that update separately: peer to peer, page to lobby bridge, page to desktop helper.

- A protocol has its own version number. Build and release numbers say nothing about compatibility.
- A change that N-1 code would reject or misread needs a new number. Check what the old code does with it; do not
  assume it ignores what it does not know.
- Each end states its version first (peers: `hello.version` in signaling) and the connection runs at the lower one,
  so the newer end does all the adapting. The first message must stay readable by N-1: only add fields to it.
- A peer older than N-1 is refused, with a message that says to update.
- Test N against N-1. Support for N-2 can go when N arrives.

Details for peers: [protocol/README.md](protocol/README.md#versioning).

## Guardrail: VR performance gate (>72 FPS)

Target **>72 FPS** (`<= 13.89 ms` @ 72 Hz, `<= 12.50 ms` @ 80 Hz VRLink, `< 2.0 ms` GPU fast-spin
work, `<= 1.5 ms/frame` JS page work) on the reference PC GPU (**NVIDIA GeForce RTX 3060 Laptop GPU,
6 GB / 75 W** driving SteamVR 80 Hz VRLink) and **>= 72 FPS** standalone on Steam Frame (Adreno 750 @
72 Hz).

[`web/perf-budgets.json`](web/perf-budgets.json) is the single source of truth for non-negotiable
numeric ceilings. **Do not loosen a budget ceiling to silence a regression** — optimize the code;
only revise a budget intentionally with measured headset/GPU evidence.

- **Tier 1 (`pnpm test` → [`web/src/perf/perfGate.test.ts`](web/src/perf/perfGate.test.ts)):**
  graphics profile / sky-baking / crisp-shader ceilings, zero idle churn invariants, and per-call
  CPU hot-path microbenchmarks.
- **Tier 2 (`pnpm check:perf` → [`web/scripts/check-perf.mjs`](web/scripts/check-perf.mjs), run
  after `pnpm build`):** headless Chromium WebXR benchmark (`synthwave` baked sky + 3 pinned panels +
  tracked hands) checking bundle size, sky baking, draw calls (`<= 60`), triangles (`<= 16,000`),
  textures (`<= 24`), geometries (`<= 60`), zero texture/geometry leaks, DOM churn
  (`LayoutCount`/`RecalcStyleCount` = `0`, `Nodes`/`LayoutObjects` delta `<= 2`), texture uploads
  (`<= 3/s`), canvas draws (`<= 4/s`), steady shader compiles (`0`), script ms/frame (`<= 15 ms`
  under SwiftShader), and zero console/page errors.

Context, measurements, and optimization rules: [agents/memory/performance-gate.md](agents/memory/performance-gate.md).

## Guardrail: build from the reusable components

Everything read or pressed in the room, and every usual object put into it, comes from a reusable component
([docs/UI-COMPONENTS.md](docs/UI-COMPONENTS.md): what there is, how to add one). **Use what there is. Where there is
none, build it as a component first, then use it.** Never draw a one-off element or shape a one-off object inside a
feature.

- Windows and notices: `web/src/ui/` (text, lists, controls, status, Markdown, HTML, video). Objects:
  `web/src/world/prototypes/`.
- A thing that can be moved uses the gizmo and declares its options there (`Movable`,
  [docs/UI-COMPONENTS.md](docs/UI-COMPONENTS.md#moving-a-thing-and-its-settings-the-gizmo)); never draw a handle or bar
  of its own.
- A component that players' agents could use also goes into the language they write (`window_show`, `world_build`).
- Some older elements still draw themselves; do not copy them. `web/src/ui/reuse.test.ts` fails on new hand drawing.
- This holds for agents working on this code, for subagents they start (say it in their task), and for the agents
  that run in the room, which are told the same by the bridge (under Minimal Bridge, the hosted agent's instructions
  live in `web/src/minimalBridge/acp/prompts.ts`, not in Rust).

## Guardrail: file length limits

The limits (`max-lines` in [`web/.oxlintrc.json`](web/.oxlintrc.json), `FILE_LINE_RATCHETS` and the default in
[`scripts/check-rust-bridge.mjs`](scripts/check-rust-bridge.mjs), and the `500` code-line cap with zero overrides in
[`scripts/check-minimal-bridge.mjs`](scripts/check-minimal-bridge.mjs)) exist to make us bring the code up to best practice
a piece at a time, as files are edited, instead of in one huge reorganization. **Crossing a limit means the
reorganization of that code is due now. Overcome the limit with best practices; never work around it.**

The only allowed way past a limit is to **spawn a subagent to reorganize the code into modules**:

- Its scope is the file **and everything connected to it**: the files that use its functionality and any other related
  or relevant code. All of it is reorganized to follow best practices, not only the file you were editing.
- Put this whole section in its task. When it is done, lower the file's limit to the new size, or remove its override.
- A subagent that hits a limit and cannot start one of its own reports it to its parent, which starts it.

**Never, under any circumstances:** join lines or otherwise compact code; delete comments or blank lines; raise a
limit, add an override or exclude a file without the user's approval (below); suppress the check or skip the hooks (`--no-verify`); or move an arbitrary
chunk elsewhere just to get the number down.

**The one exception: the user approves it.** If there is no rational way to get under the limit and modularizing the
file or code makes no sense, ask the user before touching the limit: name the file, its size and the new limit, and
say why splitting it would not make sense. Raise it only after they approve that specific increase. No answer is not
approval, and neither is an approval given earlier for something else or one from another agent. A subagent reports to
its parent, which asks the user.

In a big file that has its own higher limit, keep the same purpose in mind: new code goes where best practice puts it.

## Telling the players what changed

A **What's new** board stands in the room and lists the latest commits touching `web/` or `tools/desktop-agent/`
([web/src/changes/](web/src/changes/log.ts)). The subject line is the entry, so write it so a player can follow it.
Where there is something to try, add a trailer `Try: <one sentence for a player>`; where the commit's author
is not the player it is from, add `Player: <name>`. Trailers go in the last paragraph, beside `Co-Authored-By`.

## Guardrail: the two players trust each other

The room is for its owner and their friends, who trust each other fully. Malicious or annoying behavior of the friend
is not a design concern, in code, docs, comments or tool texts.

- **Open by default.** What is in the room (games, rule sets, windows, puppets, agents, personas) is seen and used by
  both players alike. No consent step, refusal, privacy default or rate limit because of the friend. Agents are not
  sensitive: the friend talks to them, wakes them, and presses the buttons that reach them.
- **Asked for or switched on by its owner, only what directly exposes something of theirs:** sharing their computer
  screen, microphone, clipboard, files or picture history; stored keys, tokens and pairing; control of their mouse and
  keyboard; and an agent running commands or changing files on their computer.
- **Everything that reaches an agent says who it is from.** Each of the two is named to it, by the name they gave
  themselves, and it is told which one it belongs to: a request, a press, a rule set's wake and a timer a press
  started. How it treats what the other player asks is the agent's to decide. The page stamps it at the source
  ([web/src/ui/guest.ts](web/src/ui/guest.ts)); a new way to reach an agent carries the stamp too, also where the
  answer comes later. Commands that run unasked for the friend are what their owner allowed for them.
- **Limits against slow frames, crashes, endless loops, full storage or old protocol versions stay.** Say that this is
  what they are for. The script sandbox and the bridge's tokens stay too: they are about broken code and the network.
- In doubt, choose the open option.

- What to build and the guardrails: [REQUIREMENTS.md](REQUIREMENTS.md)
- Reusable components of the room (UI and objects): [docs/UI-COMPONENTS.md](docs/UI-COMPONENTS.md)
- Platform traps and dated history: [NOTES.md](NOTES.md)
- Design and milestones: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Ideas backlog (candidates to probe, plan, and potentially execute): [docs/IDEAS.md](docs/IDEAS.md)
- Agent world (players' AI agents building in the room; assets, rule sets, speech, screenshots): design [docs/AGENT-WORLD.md](docs/AGENT-WORLD.md),
  use and examples [docs/AGENT-WORLD-GUIDE.md](docs/AGENT-WORLD-GUIDE.md), engines
  [docs/WORLD-PHYSICS.md](docs/WORLD-PHYSICS.md), wire format [protocol/world.md](protocol/world.md), bridge
  [bridge/README.md](bridge/README.md) and its protocol with the page [protocol/bridge-v2.md](protocol/bridge-v2.md)
  (the old JS/Node bridge in `tools/lobby-bridge/` is deprecated and removed; do not rely on it)
- Minimal Bridge (work in progress — strict forwarder-only alternative to legacy `bridge/`, browser-owned product logic, parallel implementation plan): [docs/MINIMAL-BRIDGE-PLAN.md](docs/MINIMAL-BRIDGE-PLAN.md)
- Minimal Bridge protocol: [protocol/minimal-bridge-v1.md](protocol/minimal-bridge-v1.md), workspace
  [minimal-bridge/README.md](minimal-bridge/README.md), memory [agents/memory/minimal-bridge.md](agents/memory/minimal-bridge.md)
- Puppets and embodied agents (heads in the room that agents and scripts move and see from; one can be an agent's body; steps towards agents
  that play games): design, status and research [docs/EMBODIED-AGENTS.md](docs/EMBODIED-AGENTS.md), wire format
  [protocol/world.md §8](protocol/world.md#puppets)
- Personas (custom agents the players set up together in VR, with the owner's approval): [docs/PERSONAS.md](docs/PERSONAS.md)
- Agents, personas, instances and puppets: the agreed layers they are being brought to, and in which order:
  [docs/AGENT-LAYERS.md](docs/AGENT-LAYERS.md)
- Hosted agent and its panel (the bridge runs an agent over ACP; the agent writes its own VR panel as JSON): design and
  status [docs/ACP-AGENT-UI.md](docs/ACP-AGENT-UI.md), contract [protocol/agent-ui.md](protocol/agent-ui.md)

## Setup (fresh clone, worktree, or cloud environment)

- Enable Git hooks once per clone or cloud session: `./scripts/install-hooks.sh` (sets `core.hooksPath=.githooks`, shared across local worktrees via `.git/config`; Claude Code / Claude Cloud runs it automatically on `SessionStart` via `.claude/settings.json`).
- Install dependencies in a fresh worktree or cloud container before checking/editing: `(cd web && pnpm install --frozen-lockfile)` (add `--offline` if cached) for `web/`.

Before pushing changes to `main`: run `node scripts/check-hygiene.mjs` from the repo root.
Before pushing changes to `web/`: `pnpm test && pnpm typecheck && pnpm lint && pnpm check:deps && pnpm build && pnpm check:perf` (run in `web/`).
Before pushing changes to `bridge/`: `cargo clippy --all-targets -- -D warnings && cargo test && cargo deny check` (run
there; format as [its README](bridge/README.md#build-and-test) says), `node scripts/check-rust-bridge.mjs` from the repo
root, and `pnpm test` in `web/` if you touched its protocol types, its limits, the examples or the guide, which are
tested from there.
Before pushing changes to `minimal-bridge/`: `cargo clippy --locked --all-targets -- -D warnings && cargo nextest run
--locked && cargo deny check` (in `minimal-bridge/`; without cargo-nextest, `cargo test --locked`), `node
scripts/check-minimal-bridge.mjs --cargo` from the repo root, and if protocol types changed, `cargo run -p
vr-lobby-minimal-bridge-proto --bin export_schema` and `pnpm test && pnpm typecheck && pnpm lint && pnpm check:deps &&
pnpm build` in `web/`.
Before pushing changes to `minimal-bridge-tray/` or `bridge/crates/updater/`: `cargo fmt -p
vr-lobby-minimal-bridge-tray --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked &&
cargo deny check` (in `minimal-bridge-tray/`).
Before pushing changes to `communicator/` (the owner's native Steam Frame voice client and panel,
[its README](communicator/README.md)): `cargo clippy --all-targets -- -D warnings && cargo test`, and the same through
`./build.sh` (ARM64 Linux), in `communicator/`; format with `cargo fmt -p <crate>`, never `--all`.
After changing the script sandbox (`web/src/world/rules/`): `node scripts/check-rules-sandbox.mjs` in `web/` (needs Playwright), which is not part
of `pnpm test`.
