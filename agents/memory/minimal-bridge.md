# Minimal Bridge (2026-12-29)

`minimal-bridge/` is the forwarder-only alternative to `bridge/`; its product logic is `web/src/minimalBridge/`. Plan
and reasons: [docs/MINIMAL-BRIDGE-PLAN.md](../../docs/MINIMAL-BRIDGE-PLAN.md), wire:
[protocol/minimal-bridge-v1.md](../../protocol/minimal-bridge-v1.md). Unless a point says otherwise, it is taken from
the plan's audit of `bridge/` and its research, not measured on this code.

## State (2026-12-29)

- Waves 0 to 3 are in: the protocol and workspace (F0), and in `web/src/minimalBridge/` transport, federation and
  storage (W1), the MCP server and room tools (W2), the ACP client (W3), the agent's panel (W4), speech, voice
  commands and link reader (W5), personas and video (W6), and the adapter that makes them one `AgentLink` (I2:
  `adapter.ts`, `hosts.ts`, `pageOps.ts`, `bridgeConfigView.ts`, `personaStage.ts`, `lobbyCommands.ts`).
  `web/src/world/bridgeRouter.ts` loads them only for a URL with `/minimal/v1` or `?bridge=minimal`.
- Not yet run end to end against `minimal-bridge/`.
- Not carried over from the legacy bridge: answers are spoken when the turn ends, not sentence by sentence as they are
  written; there is no `puppet_voice`, on purpose ([AGENT-LAYERS.md](../../docs/AGENT-LAYERS.md): a voice is a persona's or
  the player's); personas are offered no MCP tools (the manifest does not say which endpoint
  speaks MCP).

## T3 Code (2026-12-30, T3 Code 0.1.19-nightly.20261229)

- `/mcp` takes only a token whose subject is `mcp-client`: a plain `t3 auth session issue` token gets 401 (tried).
  Its OAuth has `authorization_code` only, no refresh, 30 days (read in its server code). `--subject mcp-client` on the
  CLI works, and such a token with `orchestration:read` is refused a write with `capability_denied` (tried, through a
  Minimal Bridge and the page's watcher). The bridge drops an `authorization` header of the page's, so the token is the endpoint's `secret_ref`.
- `t3_thread_read` gives `thread.status`, `latestRunId`, `activeRunId` and `pendingRequestCount`; `t3_thread_list`
  has no `pendingRequestCount`.
- `about()` for a conversation's first prompt runs before the persona host knows it: ask `acp.instanceOf(convo).id`
  (the persona id), not `personas.of`.

## Video sidecar (2026-12-29)

- `cargo bundle` (`crates/xtask`) puts the bridge and `vr-lobby-moonlight` in `target/bundle`; the bridge runs the
  sidecar beside it unless `features.video.executable` names another. Install both from one bundle.
- A Sunshine or Apollo host on Windows presses all characters of a text packet before releasing any (read in Apollo's
  source), so the sidecar sends one character a packet.

## Tray (2026-12-30)

- `minimal-bridge-tray/` runs `serve --exit-with-stdin` and updates with `bridge/crates/updater` (move that crate out
  before `bridge/` is deleted). No macOS releases, so Update Now fails on a Mac. Menu clicks were not tried by hand,
  and nothing was run on Windows.

## Page

- An HTTPS page may use `ws://127.0.0.1` but not `ws://` or `http://` to another LAN or tailnet host. Reach such a host
  over `wss://` with a trusted certificate, or through a `ws`/`http` endpoint of the local bridge.
- `index-*.js` has a 200 KiB gzip ceiling (`web/perf-budgets.json`): everything in `src/minimalBridge/` is behind a
  dynamic `import()`.
- Audio resampling, WAV encoding, pause detection and HTML-to-Markdown go in Workers or AudioWorklets (1.5 ms of page
  work a frame).
- A persona names agents and voices by ids of letters, digits, - and _, at most 24 (`persona/types.ts`), and drops
  an offer that does not fit without a word. Offers through a second bridge are `mac-bridge/opencode`, so they go
  through `offerId` (`personaStage.ts`). Found by the player 2026-12-29: tests used plain ids only.
- History, panels, behaviors, pictures, approvals and instance notes (`memories`) go in IndexedDB (`vr-lobby.minimal-bridge.v1`): `localStorage`
  has about 5 MiB for the whole origin and `savedGames.ts` already uses it.

## Bridge

- A reload must not kill a running agent turn: `stdio-lines` processes outlive the socket for a grace time and are
  taken up with `exec.attach`.
- Windows: npm's programs are `.cmd` files. Look them up along `PATH` with `PATHEXT`, never in the working directory
  (the agent can write there), and do not go through `cmd /c`.
- Killing a parent leaves grandchildren (`npx`, `node`, the agent): a Job Object with `KILL_ON_JOB_CLOSE` on Windows,
  a process group on Unix. The bridge's plan records a 4 to 16 ms reap on Windows 11.
- `str0m` ICE-lite must listen on every local IPv4 address, not only `127.0.0.1`: Chrome with microphone permission
  probes from the LAN adapter's address, and Windows drops that to loopback. Accept only packets from this machine.
- Unix socket paths are limited to about 100 bytes: bind the sidecar's in a short temporary folder.

## Dependencies (seen with `cargo deny check`, 2026-12-29)

- The `keyring` crate's Linux default (`zbus`) builds `toml_edit`, which is banned. The bridge uses `keyring-core` with
  the Apple, Windows and Linux kernel-keyring stores. The Linux one does not survive a reboot.
- `deny.toml` is not to be loosened; `scripts/check-minimal-bridge.mjs` refuses wrappers, skips and exceptions.

## Traps found while building it (seen in the code and its tests)

- `keyring-core`'s Linux kernel-keyring store does not survive a reboot: a secret has to be set again.
- `file_read` (R4) expands `~` itself, in the path asked for and in `roots`, and refuses a relative path ("the path
  must be absolute") and, with one answer, a missing file and one outside the roots. The page does not know the home
  folder or an agent's `cwd`, so a relative path in a link cannot be read.
- A video socket frame starts with a 9-byte header (protocol §7); do not feed it to a decoder whole.
- The panel's guide is `ui_recipes` with `name: "guide"`. There is no `ui_get_guide` or `ui_put_widget`, and prompts
  must not name them.
- A conversation's key (`c<n>`) is never given twice (`prefs.conversations`): chat lines, the panel, pictures and the
  body's place are filed under it, and a reopened conversation keeps it. Every record is a persona's instance; those
  without one are from older pages and are taken over as the Assistant's when loaded.
- Only what stood in the room when the page was loaded stands again (`standing()` in `acp/slots.ts`). Asking the
  records at any time brought back an instance in the middle of being put away: closing its session emits events while
  the record still says it stands (found by a test, 2026-12-30).
- `persona.*` frames between the page and its own persona host carry instance fields the legacy protocol lacks
  (`web/src/persona/instances.ts`); the types in `world/bridgeV2.ts` are generated from Rust and stay as they are.
  `put_away` in `persona.state` is how the window knows of instances: send a legacy bridge none of those fields.
- Moving another agent's body needs the owner's yes (`moveGate.ts`, `AGENT-LAYERS.md` §5). A new tool that moves a
  puppet sets `moves: true` in its `run`; a new script op that does goes into `MOVING` (`world/agentBodies.ts`). A rule
  set's owner is `RuleSet.by`, taken from the `by`/`convo` of `rules_load`: whoever loads one for an agent passes both.
- The `prefs` store is one record with several writers. Change it only with `updatePrefs` (`storage.ts`), which reads,
  changes and writes in turn; writing a cached copy back loses the others' fields.
- `federation.dispose()` removes the remotes only: whoever made the primary transport disposes it.
- After another tab upgrades the database (`versionchange`), the storage stays closed and every call rejects.
- The hosted agent's MCP sessions are known by `?tag=`; one without a tag is an outside agent and gets no `ui_*`.

## Only personas (2026-12-30)

The player's decision ([AGENT-LAYERS.md §0](../../docs/AGENT-LAYERS.md)): agents are not things to talk to, only what a
persona runs on. The Assistant is the default persona and always available. The legacy bridge's page is left as it is;
UI that differs asks `link.personasOnly`.

Reloading the page (checked 2026-12-30 in headless Chromium with the real bridge and a scripted agent):

- The bridge answers requests out of order: two `exec.list` calls can come back swapped. Nothing may rest on the
  order of answers; instances that stood are placed by the number in their key.
- A page going away has no time for one write after another. Records are all handed to storage at once, and who is
  in front is written when it changes, not after the 200 ms delay.
- Something said right after a load arrives before the page has sent `persona.people`. The persona host keeps the
  player's key in `prefs.own`, so that the one in front stands again and hears it instead of the Assistant.
- `node scripts/check-minimal-bridge-e2e.mjs` in `web/` covers standing again. No CI runs it: run it after changes to
  `minimalBridge/` (it needs `cargo build` in `minimal-bridge/` first).
