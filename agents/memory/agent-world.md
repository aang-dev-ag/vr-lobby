# Agent world (2026-12-27)

What it is and how it works is in [docs/AGENT-WORLD.md](../../docs/AGENT-WORLD.md). This note holds the traps. Unless
it says otherwise, a point was read from the code.

- **Two things are called "agent".** In `web/src/main.ts`, `agent*` identifiers mean the desktop helper
  (`tools/desktop-agent`, mouse input). The players' AI agent uses `ai*` there and `agentLink` in `world/`.
- **Some definitions exist twice, by hand.** `web/` must not import from `tools/`. Change together:

  | Defined in | Repeated in | Compared by |
  |---|---|---|
  | Asset limits, `web/src/world/types.ts` | `bridge/crates/vr-lobby-bridge/src/assets.rs`, some in `assets/tools.json` | `assets/assetOps.test.ts` covers the page's side only |
  | Limits of entities and physics, `types.ts` | `bridge/crates/vr-lobby-bridge/assets/tools.json` | Nothing |
  | All of `types.ts` that is on the wire | `protocol/schema.json` | `messages.test.ts` |
  | Limits of rule sets, `web/src/world/rules/types.ts` | `assets/tools.json`, in the schema and in prose | Only that its four examples load, by `examples.test.ts` |
  | Page protocol, `bridge/crates/bridge-proto` | `web/src/world/bridgeV2.ts` (generated: `export_schema`), `agentLink.ts`, `agentChat.ts` | `export_schema --check` in Bridge CI, `tsc` |
  | Panel format, its limits and `formatValue`, `bridge/crates/agent-ui` | `web/src/agentUi/types.ts` | `protocol/agent-ui-vectors.json`, loaded by the tests of both |
- **Before changing `worldStore.ts`**, know that `random changes on both sides` in `worldStore.test.ts` (seeded) is what
  guards that both sides end up equal. Run `pnpm exec vitest run src/world` in `web/`. A changed rule has to change
  `protocol/world.md` §4–§5 as well: it is normative.
- **The docs are tested.** `examples.test.ts` compares the guide with `protocol/examples/` and runs both;
  `exampleBackend.test.ts` compares its code with `docs/WORLD-PHYSICS.md`. An edit to one side alone fails `pnpm test`.
  In the guide, a `json` block with an `op` and a line of the form `api <op> '…'` are carried out too; an op the test does
  not know (`screenshot`, `asset_list`) must be written in another form.
- **Seats are not around the origin.** Both players sit near `z = 1.7` to `1.95` and face -Z (`spatialTemplate.ts`). Things
  between them belong near `z = 1.1`, not at the origin.
- **Rule scripts: the frame's policy is the guard, not the shim.** `world/rules/workerShim.js` only hides names for a
  clearer error. After changing `scriptSource.ts`, `frameSandbox.ts` or the shim, run
  `web/scripts/check-rules-sandbox.mjs` (needs Playwright; not part of `pnpm test`). `FRAME_SCRIPT_HASH` has to match the
  frame's script; `scriptSource.test.ts` shows the right one. Playwright's `request` event also fires for a request that
  the policy then blocks: count at a server. All attempts failed in headless Chromium 159 on 2026-12-27.
- **A script runs behind the page.** Two bugs seen in the browser on 2026-12-27 came from that, neither in the unit tests
  of the time: a slow worker was sent the lagging shown pose and started again from it, and a pose on its way took a thing
  back out of the friend's hand between their claim and their `grab` event.
- A full `pnpm test` hung on 2026-12-27 during the build. Cause found the same day with the Node inspector: two stores
  answered each other's `world_hello` for ever in `worldStore.test.ts`. The store now takes one hello per channel, and
  the hang has not been seen since. A vitest worker at 100 % CPU for minutes means a loop of that kind, not slowness.
- **The friend's dynamic bodies are simulated here too, since 2026-12-27** (`predictable`, `reconcile`, `readPredicted`
  and `claimTouch` in `worldRuntime.ts`; rules in `protocol/world.md` §2, §3 and §6). Before, they were kinematic and played
  back 100 ms late, which the guest felt as delay on everything the host's agent had spawned. Only the unit tests have
  run it, with packets that arrive at once: unverified on two real machines, under real latency, and for stacks of
  bodies with mixed owners. Known weak points: a hit on a body within 300 ms of losing it is mostly undone by its
  owner's packets; with nearly equal speeds both sides or neither may report the `contact`. For this, `setPose` of
  `simple` puts a moving dynamic body a part of a substep ahead of the pose given, so that `readBody` shows that pose;
  the runtime therefore calls `setVelocity` before `setPose`.
- **Assets (`web/src/world/assets/`), traps:**
  - Two tabs of one origin share IndexedDB, so a 2-tab test shows no transfer at all unless one tab gets a database of its
    own (wrap `IDBFactory.prototype.open` in an init script). They also share the "agent on" setting: a tab that is
    reloaded takes the bridge from the other. Both seen in headless Chromium.
  - `world` and `world-assets` are not ordered against each other. Chunks may come before their `world_asset_meta`.
  - The room has no environment map, so a fully metallic glTF material would be nearly black; `modelLoader.ts` caps it.
  - three.js add-ons are excluded from the `three` chunk in `vite.config.ts`, or the GLTFLoader would be downloaded by
    everybody. After touching it, look for `modelLoader-*.js` in the build output.
  - WebGL ignores `flipY` for an `ImageBitmap`; it has to be turned over when it is made.
- **Bridge started by the helper (`world/helperBridge.ts`), traps:**
  - `bridge` in `desktop-agent.ps1` was written without Windows. `tools/desktop-agent/TESTING-bridge.md` was carried out once
    (2026-12-27, Windows 11, Windows PowerShell 5.1, steps 1 to 9; reported from that PC). PowerShell 7, an installed
    helper and a real page are unchecked. Run the checklist again after changing that part.
  - `quit` ends the bridge along with the helper. A tab whose agent was taken over by another tab therefore disconnects
    without `quit`, or it would take the other tab's bridge away. The helper serves one page at a time; others wait.
  - The page keeps the helper by a stored flag (`vr-lobby.ai.fromHelper`), not by whether the bridge answers: after a reload
    the bridge does, and would vanish 2 minutes later with the helper.
  - A bridge that runs but refuses the page must count as a failure, not as a reason to ask again: the helper answers at
    once, so that would loop without a pause.
  - The quoting of arguments exists twice: `ConvertTo-WinArgument` in the script and `tools/lobby-bridge/test/winArgument.js`.
  - In Playwright, `vrlobby-helper://` can be caught by wrapping the `src` setter of `HTMLIFrameElement`.
- **Agent sessions and the conversation (added 2026-12-27)**, design in `docs/AGENT-WORLD.md` §9:
  - The bridge owns both: ids (`a1`, …), names, who took a request, and the chat log (200 lines, in memory). A restart
    of the bridge starts again at `a1` with an empty log, so an id the page remembers can then mean another session.
  - An agent that ends without closing its MCP session stays in the list for 5 minutes (`silent` after 1). Seen in a
    headless run: two agents called "Builder", one of them dead from the run before. When scripting a test, take the
    last one of a name, or end sessions with `terminateSession()`.
  - Since 2026-12-28 every listed session also has a puppet (`agentBodies.ts`), so a dead "Builder" from a run before
    stands in the room for those 5 minutes too.
  - In `agentLink.ts`, state, count and list are all set before `onStatus` or `onAgents` is called. `main.ts` drops the
    chosen agent when the link is `connected` and the list lacks it, so a callback that saw the new state with the old
    list would drop it on every reconnect.
  - Checked on 2026-12-27 in headless Chromium against the real bridge and two MCP clients: addressing, "received by",
    names on captions, an agent leaving, the log after a reload; and with `iwer` (emulated Quest 3 controllers): the two
    wrist-menu buttons and the panel in the room. Not on a headset: whether the panel is readable and well placed.
- **Worktrees for subagents started from an old `main` on 2026-12-27**, not from the branch being worked on. They had to be
  fast-forwarded by hand. In a new worktree, compare `git log -1` with the branch before the first edit (reported by the
  integrating session).
- **Merged by hand on 2026-12-27**, when three features were built in parallel (from the merge commits `7c5029f` and
  `134a2d5`): `main.ts`, `index.html`, `style.css`, `agentLink.ts` and its test in `web/`; `bridge.js`, `pageLink.js`,
  `protocol.js`, `tools.js` and `test/bridge.test.js` in the bridge; `examples.test.ts`, `run-example.js`, `protocol/world.md`,
  `schema.json` and the guide. One op was lost from a list in the process and put back in `83bbcd1`. If something is missing
  that a feature's own tests do not notice, look there first.
- **Saved games (2026-12-27).** `rules_load` with `save` goes through `savedGames.ts`, not straight to the host: `main.ts`
  hands the agent link a wrapper. The bridge passes `/api/<op>` arguments on unchecked, so a page that knows `save` works
  with an older bridge over HTTP; the MCP tool only has it once the bridge runs the new `rulesTools.js`. The game's source
  and assets live in `localStorage` (`vr-lobby.saved-games.v1`), about 5 MB per origin in Chromium, hence the 3 million
  character limit. A saved game starts in an empty room: the set must spawn everything itself and tag it.
- **The hosted agent (ACP) and its panel (2026-12-27)**, design and what is decided: `docs/ACP-AGENT-UI.md`.
  - `@agentclientprotocol/sdk` 2.16.1 has no `ClientSideConnection`, whatever examples say. A client is
    `client({ name }).onRequest(…).connect(stream)`. It checks messages strictly against its schema, so `src/acp/host.js` takes
    `session/update` off the stream first. Read from the installed package.
  - Node 20's `node --test` runs every `.js` below `test/`, fixtures too. `test/fixtures/acp-mock-agent.js` therefore exits
    when `NODE_TEST_CONTEXT` is set, and a test that starts it has to take that variable away (`stripEnv`).
  - `/mcp` needs no token: a loopback `Host` and no `Origin` are all it asks for. The hosted agent's own session is told
    from others by `?acp=<random>` in the address it is given. Only that session has `ui_check` and `ui_screenshot`; to call
    them in a test, take the address from the mock's `session` command.
  - The permission classifier fails closed (2026-12-27, after a review): a `rawInput` field that is not on the lists in
    `src/acp/permissions.js` makes the player be asked. An agent whose harmless edits are always asked about probably sends a
    new field name (or a `diff`, or text in `content`); add the name there only if it can neither name a file nor run anything.
  - Killing the agent's process group is not over when its leader has exited: descendants that ignore SIGTERM live on in it.
    `host.js` signals `-pid` until the group is empty. A killed orphan nobody collects still answers `kill(pid, 0)`.
  - The agent is started in a process group of its own, so Ctrl-C does not reach it: whoever starts a bridge with `acp` has
    to call `bridge.close()`. After `SIGKILL` of the bridge the mock agent was gone too, as its stdin closed (seen on Linux).
  - The bridge writes files by way of short-lived dot-files; whatever watches the workspace has to ignore those.
  - Windows: Node starts no `.cmd` (such as `npx`) without a shell, so `src/acp/launch.js` finds the program itself and gives a shim to cmd.exe,
    refusing characters it cannot make safe. Process trees end with `taskkill`, which has to come before the program leaves. From
    documentation and unit tests on Linux; **not run on Windows** as of 2026-12-27.
  - A restart makes a new `createAcpHost`; the panel (`ui/`) is made once. Turn and question numbers are shared (`counters`), since a page
    takes a question id it knows for answered. The MCP address changes with every process.
  - The page relies on two things (2026-12-27): every `agent_restart` gets an `agent` frame, and `agent_reply` with `done` comes before the `say` of
    the same answer.
  - The session id is written down only after the first prompt was answered: a loaded session gets no introduction, so an empty one
    would never learn the rules. It is taken out while `session/load` runs, so that one the agent dies of is not tried for ever.
  - See-through panels draw with render orders 18–21 (the agent's panel 18), the wrist menu with 22, lasers with 23. Read from the code
    on 2026-12-27; the menu lay over the panel in a headless run.
  - A permission question ignores presses that begin within 400 ms of its appearing or of the panel or drawer opening on it
    (`agentUi/askGuard.ts`). An automated press has to wait. The bridge gives options ids of its own (`o1`, …) and question ids start
    again at `p1` with the bridge.
  - The question must never be cut silently: it may carry 8 lines of 200 characters, and the end of a command is what matters.
    `layout.ts` wraps all of it; only beyond 32 lines is the middle left out, with a line that says so.
  - Layout remembers sizes per pass (`Pass.sizes`): a `row` measures each child twice, which without it doubles at every level. The worst
    panel of the review went from 424 ms to 6 ms in Node on 2026-12-27.
  - **Real page against real bridge, 2026-12-27**, headless Chromium, production build, bridge CLI with the mock agent: chooser and drawer,
    streamed answer, countdown from the seeded recipe, Start, Undo, Keep, reload, Allow and Reject, a request refused while busy (since 2026-12-27 it waits instead, in a queue of 20 in `hosted.js`: bridge tests only, not seen in a headset),
    Stop, prompt, toggle, slider and spawn buttons, a refused toggle that snaps back, a long command shown to its end, `ui_screenshot`, `lobby_screenshot` without the panel, restart of the bridge
    with a running timer, a crashed agent; in emulated VR: panel from the wrist menu, Pause and Start by ray, a question that opens by itself.
    Later the same day, by the web session, in headless Chromium with an emulated headset: live update with the panel open, a rewrite while a
    slider is held included. Not covered: a headset, a real agent, a friend in the room, speech to the hosted agent (the bridge's tests have it).
  - Captions and the open panel in VR: an answer of `acp` that the panel shows in full gets no caption, every other caption is placed above
    the panel (2026-12-27, seen in headless Chromium with an emulated headset).
  - **Real ACP agents, run on 2026-12-27** in a container: Claude, Codex, OpenCode and Pi start and answer `initialize` (table in
    `docs/ACP-AGENT-UI.md`, "Real agents"). None has used a tool, asked a permission or written a widget; whether they ask for every
    MCP tool is unknown. `node src/acp/spike.js <agent> "<prompt>"` tries one.
  - **Testing the Claude adapter can spend a real account's quota.** With an empty `HOME`, a clean environment and no proxy it still found the
    account of the container it ran in and answered (seen 2026-12-27). Run it only where that is wanted.
  - **Permission modes (2026-12-27).** The bridge keeps a hosted agent in a mode that asks (`src/acp/modes.js`, `host.js`), and gives it up if it
    cannot. What agents call their modes says little: OpenCode's `build` allows everything unless configured (seen with
    `opencode debug agent build`, which needs no account and no model), Codex's default `agent` has a reviewer decide (its source), Pi's
    "modes" are levels of thinking and it never asks (its source). Claude's adapter tells the mode twice, as `modes` and as a config option,
    and reports a change only through the option (its source); the mock's `--mode-both` does the same. No real agent was asked to change its mode yet.
  - `session/set_mode` has an empty answer. An update that follows an answer closely is handled before the SDK resolves the answer, so
    `host.js` reads modes off the stream, in order, and not from the awaited result.
  - Auto-approve is a switch of the bridge, not a mode: `agent_auto_approve` from the page and `src/hostCommands.js` for speech are the only ways
    to it, and nothing of the agent's may become a third. Its place in the panel's header is fixed, so that a press meant for Stop or ✕ never
    lands on it. Seen in headless Chromium and an emulated headset, with the scripted agent.
  - OpenCode without an account offers free hosted models and takes prompts (from its `session/new` answer, 2026-12-27).
  - **OpenCode isolation (2026-12-27):** `agents.json` marks `opencode` with `isolate: "opencode"`; `src/acp/isolation.js` builds a bridge-owned `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR` (default `<config-dir>/opencode-isolated`), keeps only `PATH`/locale (plus Windows system vars), drops all other inherited env, applies only explicit `askEnv`/provider env (isolation path flags cannot be overridden), and sets `OPENCODE_CONFIG_PROJECT_DISABLE`/`OPENCODE_DISABLE_PROJECT_CONFIG` and `OPENCODE_DISABLE_CLAUDE_CODE(_SKILLS)`. OpenCode therefore loads no user `~/.config/opencode`, `~/.claude`, `~/.agents`, global skills/MCP; the process gets the bridge's injected `vr-lobby` MCP server only. On macOS the one shared item is auth: `<isolated XDG_DATA_HOME>/opencode/auth.json` is symlinked to the user's real `~/.local/share/opencode/auth.json` when present (no link when absent; linked on a later launch once it appears). Custom commands matching `opencode`/`opencode-ai` and NPM/bun launchers are detected too; `acp-relay` profiles normalize the same way and pass isolation to their child spawn. Verified by unit env/auth-symlink tests plus a mock ACP launch checking `HOME`/`OPENCODE_CONFIG_DIR`/secrets and the auth link; actual OpenCode `acp` was smoke-tested separately.
- **Universal ACP providers, `config.json`, `acp-relay`, and in-VR selectors (2026-12-27):**
  - `tools/lobby-bridge/src/config.js` loads `port`, `origins`, `workspace`, `stt`, `mcp`, `defaultProvider`, and `providers` (`stdio` | `relay` | `ws` | `http`) from `--config <file>` or `<config-dir>/config.json` (CLI flags override).
  - `tools/lobby-bridge/bin/acp-relay.js` + `src/acp/relay.js` multiplexes ACP JSON-RPC, local loopback `/mcp` tunneling (auto-selecting HTTP vs `bin/lobby-bridge-mcp-stdio.js` from `initialize`'s `agentCapabilities.mcpCapabilities.http` so `pi-acp` works identically to OpenCode/Antigravity), and workspace sync (`sync_flush` before `ui_check`/`ui_screenshot`/`afterTurn`, `syncPush` after `Undo`/`fs/write_text_file`) over a single bearer-authenticated WebSocket with zero SSH.
  - `src/acp/options.js` reads ACP v1 `configOptions` (`category: 'model'` and `category: 'thought_level'`, plus legacy `models`). Note: OpenCode names its effort option `id: "effort"`, while Antigravity and `pi-acp` use `id: "thought_level"`. `pi-acp` returns 126 models, so both `WristMenu` (`drawer: 'agent'`) and `AgentPanel` (host-owned picker overlay) paginate.
  - Switching providers shares `ui/` + `state.json` while isolating `.session.<id>.json` and per-provider chat history buckets (`chat_history` resent on switch). Legacy single-`--acp-agent` mode does not emit `providers` to keep older frame-order tests unchanged.
- **`AbortSignal.timeout()` does not keep Node alive** (its timer is unref'd). A test that waits only for it ends as "cancelled" with "Promise
  resolution is still pending"; `transcribe.js` had that until 2026-12-27 (seen on Node 22.24).
- **Shared scripts (2026-12-27).** `rules_load` with `shared: true` makes the friend's page run a copy of a script
  (`rules/sharedScript.ts`, the `copies` map in `rulesHost.ts`, `world_script` and `world_script_end` in `protocol/world.md`
  §8, the security row in `docs/AGENT-WORLD.md` §12). Traps:
  - The two messages do not go through the store: `main.ts` hands a message to the assets, then to the rules host, then to
    the store, and the host sends through `peer.sendWorld` itself. The store only knows the types so as to drop them
    quietly. A page from before warns "unknown world message" in its console for each and goes on.
  - The script is sent from `update()` (when `sendDue`), not from `load()`, and again on every false → true of
    `peerReady`. A new host starts with "no friend", so a live update or `rebuildWorld` on the home page sends it again and
    the friend's copy starts over, while the home copy resumes.
  - `world.shared` is true at home whether or not the friend's page can run a copy. A game has to find out by an event of
    its own (a hello from the copy, repeated) and keep its single-page path.
  - A copy and a set of the page's own agent may have the same name; the drawer's rows are keyed `own:` and `copy:`.
  - `PART_UNITS` and the 64 parts: the worst 64 KiB script (control characters, which JSON escapes twice) takes about 35
    messages; `sharedScripts.test.ts` checks the bad cases. `scriptMaxParts` is in `schema.json` and `messages.test.ts`.
  - Run with the unit tests only (two stores wired together, the inline sandbox): no two real pages, no real sandbox on
    the friend's side, no headset. `check-rules-sandbox.mjs` covers the policy, which did not change.
- **Unverified as of 2026-12-27:** any headset, WebXR, a real peer connection between two machines, any AI agent, a real
  speech model, browsers other than Chromium, models from real authoring tools, frame times of the engines outside one
  Node run and the cost of a screenshot on a real GPU. A headless Chromium run on 2026-12-27 (two tabs, software
  rendering, real bridge, emulated VR for one grab) passed; `docs/AGENT-WORLD.md` §13 lists what it covered.

- **Hosted Claude agent on Windows, 2026-12-27** (bridge started from Node with a scripted page, not a headset): `--acp-agent claude` starts through `npx` and `cmd.exe`, three requests sent at once ran in order, the room's tools asked nothing, a shell command asked once and not at all with auto-approve on. `session/list` answers `{ sessionId, cwd, title, updatedAt }` for the workspace; switching conversations (`session_open`, or by voice) restarts the agent with the chosen id in `.session.json` and each kept its own memory. The page's chooser and the voice commands were not tried in a browser or headset.

- **One Claude Code conversation in two programs does not sync, 2026-12-27** (two `claude-agent-acp` processes on one session id, in a scratch folder): each keeps its own copy in memory, neither saw the other's turns, and a third that loaded it afterwards had one side's turns only (the other's were not in what it recalled). So the chooser lists the bridge's workspace only, though `session/list` without `cwd` returns every local session, the desktop app's included. Offering those would need a fork per client, or the user's word that the app does not have it open. Not tried against the desktop app itself. The list on the VR panel was seen in `preview.html` (samples `conversation-list`, `conversation-named`), not in a headset.

- **Several conversations at once, 2026-12-27**: `hosted.js` keeps up to 4 "slots", each an ACP host process with its own session and queue; one is in front and gets the page's frames, the others only change their row's `state` in `sessions` and make the lobby say "… is done" / "… asks for permission". Run with the real Claude adapter from a scripted page: one conversation waited on a permission question while another answered from its own memory, and the question was answered after switching to it. Not tried: the page's list in a browser, a headset, four at once, memory use (each slot is an `npx` adapter plus a Claude process), two slots editing `ui/` in the same moment. There is no idle timeout yet: a slot lives until it is the one evicted or the bridge stops (docs/VR-SESSION-MANAGER.md §3 is not built).

- **Conversation windows in VR, 2026-12-27**: `web/src/world/chatWindow.ts` replaced `chatPanel.ts`: one window per open conversation (`sessions.open`, lines by `convo`), every message whole, scrolled with the stick, moved by its bar, pressed to talk to it (`session_open` with `key`). They and the agent's panel share the scene's one panel pointer through `scene/panelStack.ts`. Tried with a mouse in `src/world/chatWindowPreview.html` (draw, scroll, drag, select) and with unit tests; not in a headset, and not against a live bridge in a browser. Windows are local to the player: nothing of them is sent to the friend. A caption is still cut at 500 characters and the line under the agent's name on its panel is one line; the whole answer is in the window.

- **A folder and panel per new conversation; notices; history, 2026-12-27**: a conversation started as new runs in `<workspace>/conversations/<stamp>-<hex>/` with its own `createUiHost`; `hosted.js` asks `session/list` for the workspace and each such folder (12 newest) and remembers where each session lives. Seen with the real Claude adapter from a scripted page: a widget written in a new conversation showed only while that one was in front, and `session/load` replayed the earlier turns, which became `past` lines with the bridge's own prefix removed. Replies go to the page as `say` with `reply: true`; the page shows "… replied in …" unless the window is in view (`ChatWindows.looksAt`), which was not tried in a headset. The bridge restarts into the last conversation of the workspace itself, not into a folder one. The panel in VR does not open by itself when a conversation first writes a widget.

- **Archive and the provider merge, 2026-12-27**: `origin/main` gained providers (`provider_select`, `agent_config`, relay/ws/http transports) built on the one-process `hosted.js`; it was merged into the slot version by hand: a slot keeps the provider it was made with, and `selectProvider` closes every slot. Archiving is the bridge's own (`.archived.json` in the workspace, `session_archive`), since ACP has no such call; it was tried with the mock agent and the panel preview only, not with a real agent, the flat page's buttons or a headset. Since 2026-12-28 the bridge does not start in an archived conversation (`toResume` in `hosted.js`; archiving also forgets `.session.json`): it starts a new one. It still never restarts into a folder conversation, so after a restart the player gets the last workspace-root conversation or a blank one, not the one they were last in. Tried with the mock agent in tests only.

- **Shared conversation windows, 2026-12-27**: a window is shown to the other player only after its owner presses the button in its bar (`ChatWindows.sharedKeys`); `ChatShareSender` sends `chat_window` control messages (protocol/README.md) and `FriendChatWindows` draws them read-only at the same scene coordinates, on the assumption that both pages use one room frame, as avatars and world objects do. Seen in `chatWindowPreview.html?friend` with a mouse; not tried between two pages or in a headset. The flat page has no share button, and the agent's widget panel is not shared.

- **Window grip and shared scrolling, 2026-12-27**: a window's size is its text width in letters' heights and its rows (`ChatWindow.resize`, limits in `packets.ts`), not a scale, so text stays the same size and wraps anew. `chat_window` carries `size` and `up`; a reader's scroll goes back as `chat_scroll` and the owner's window is the one that counts. The other player gets the latest 40 lines, and the 40 before the oldest they have whenever the owner's window shows a message within 20 of it (`older: true`, merged by line `id` in `mergeLines`). Seen in the preview page with a mouse, not in a headset.
- **Conversations and the Claude desktop app (added 2026-12-27)**, `tools/lobby-bridge/src/acp/desktop.js` and `toDesktop`, `comeBack`, `watchDesktop` in `hosted.js`. Seen by hand on Windows 11 with Claude Code 2.1.358:
  - `claude --desktop --resume <id>` opens a conversation the adapter made as the same session in the app (same id, same file), and un-archives it there if it was archived. It refuses without a terminal ("can't run non-interactively"), so it is run through `cmd /c start`; its exit code is 0 when the app took it and 1 otherwise, and `start` does not hand that on, hence the wrapper file.
  - It also refuses while any process has the session open, the adapter's included: the slot is parked first.
  - A session that is open in the app does not notice a turn made elsewhere in the same conversation; one that was archived and opened again reads it from the file. Archiving ends the app's process. After un-archiving, the app has no process until something is said there.
  - `~/.claude/sessions/<pid>.json` lists every running session with `sessionId` and `entrypoint` (`claude-desktop` for the app, `sdk-ts` for the adapter). Not documented: if a hand-off stops coming back, look there first.
  - An agent that is started again for a conversation tells its whole past (`onPast`); `park` marks it told, and after a return only what follows the player's last request here is recorded.
  - The tests give `createHosted` a stand-in (`acp.desktop`) and `desktop: null` by default, so that none of them looks at the computer's own app.
- Project folders (`--acp-project`, `projects` in `config.json`): the agent keeps its workspace as `cwd`, because the panel, `fs/*`, the conversation folders and the edits allowed without asking all hang on it; the player's folders go in ACP `additionalDirectories` instead, only to an agent whose `sessionCapabilities.additionalDirectories` says it takes them. `decidePermission` lets reads and searches there through (`readDirs`) and never an edit. The first prompt then names the folders, so `ownWords` finds its end by `FIRST_PROMPT_END`, not by its whole text.
