# Agent world (2026-12-27)

What it is and how it works is in [docs/AGENT-WORLD.md](../../docs/AGENT-WORLD.md). This note holds the traps. Unless
it says otherwise, a point was read from the code.

- **The earlier bridges are removed:** the JavaScript/Node one (`tools/lobby-bridge/`, 2026-12-29) and the Rust
  `bridge/` (protocol v2, 2026-12-30). Do not rely on them or recreate them. Points below that are dated 2026-12-27
  or 2026-12-28 and speak of "the bridge" were seen with the Rust one; where the page does the same thing now, the
  point names the file.
- **Minimal Bridge:** `web/src/minimalBridge/` is the single source of truth for tool
  schemas, agent UI, chat and behaviors (nothing is repeated in Rust), and the handoff to Claude Desktop is gone. See
  [minimal-bridge.md](minimal-bridge.md).
- **Two things are called "agent".** In `web/src/main.ts`, `agent*` identifiers mean the desktop helper
  (`tools/desktop-agent`, mouse input). The players' AI agent uses `ai*` there and `agentLink` in `world/`.
- **Some definitions exist twice, by hand.** Change together:

  | Defined in | Repeated in | Compared by |
  |---|---|---|
  | Limits of entities, assets and screenshots, `web/src/world/types.ts`, `scene/captureTypes.ts` | The tool schemas, `web/src/minimalBridge/mcp/tools*.ts` (most import them) | `minimalBridge/mcp/schema.test.ts` |
  | The world's constants, `web/src/world/wire/limits.ts`, and its binary packets | `protocol/schema.json` | `messages.test.ts` |
  | Limits of rule sets, `web/src/world/rules/types.ts` | `web/src/minimalBridge/mcp/toolsRules.ts`, in the schema and in prose | Only that its four examples load, by `examples.test.ts` |
  | Bridge protocol, `minimal-bridge/crates/minimal-bridge-proto` | `web/src/minimalBridge/wire.ts` (generated: `export_schema`) | `export_schema --check` in CI, `tsc` |
  | Panel format, its limits and `formatValue`, `web/src/minimalBridge/agentUi/validator.ts` (strict) | `web/src/agentUi/types.ts` (tolerant) | `protocol/agent-ui-vectors.json`, loaded by the tests of both |
- **A world message or a part of an entity is one schema in `web/src/world/wire/`** (2027-01-01): type, check, error text and
  `protocol/world-messages.schema.json` come from it (`pnpm protocol:schema` writes the file). The same for the two pages'
  other messages in `web/src/protocol/`. How a field is added: `protocol/README.md`. A new field inside an entity makes
  the build before drop the message; one beside `type` does not.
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
  clearer error. The watchdog counts a script's silence only in time the page vouches for (`pageWatch.ts`: its
  timer on time, and a control sandbox with no script answering), never in wall-clock time; seen on 2026-12-31 in
  headless Chromium, the old 2 s wall-clock rule was not fooled by a blocked or frozen page but stopped every script
  at once on a backlog of events (2000 events at 5 ms each). What stopped the owner's scripts together was not
  reproduced; a computer too busy to run the workers is the guess, which only the control covers. After changing `scriptSource.ts`, `frameSandbox.ts` or the shim, run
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
- **Agent sessions and the conversation (added 2026-12-27)**, design in `docs/AGENT-WORLD.md` §9:
  - The page owns both (`web/src/minimalBridge/mcp/sessions.ts`, `chat.ts`): ids (`a1`, …), names, who took a
    request, and the chat log, which is kept in the browser.
  - An agent that ends without closing its MCP session stays in the list for 5 minutes (`silent` after 1). Seen in a
    headless run: two agents called "Builder", one of them dead from the run before. When scripting a test, take the
    last one of a name, or end sessions with `terminateSession()`.
  - Since 2026-12-28 every listed session also has a puppet (`agentBodies.ts`), so a dead "Builder" from a run before
    stands in the room for those 5 minutes too.
  - In `agentLink.ts`, state, count and list are all set before `onStatus` or `onAgents` is called. `main.ts` drops the
    chosen agent when the link is `connected` and the list lacks it, so a callback that saw the new state with the old
    list would drop it on every reconnect.
  - Checked on 2026-12-27 in headless Chromium against the legacy bridge and two MCP clients: addressing, "received by",
    names on captions, an agent leaving, the log after a reload; and with `iwer` (emulated Quest 3 controllers): the two
    wrist-menu buttons and the panel in the room. Not on a headset: whether the panel is readable and well placed.
- **Worktrees for subagents started from an old `main` on 2026-12-27**, not from the branch being worked on. They had to be
  fast-forwarded by hand. In a new worktree, compare `git log -1` with the branch before the first edit (reported by the
  integrating session).
- **Saved games (2026-12-27).** `rules_load` with `save` goes through `savedGames.ts`, not straight to the host: `main.ts`
  hands the agent link a wrapper. The MCP tool schema is in `web/src/minimalBridge/mcp/toolsRules.ts`. The game's source
  and assets live under the key `vr-lobby.saved-games.v1`, which `store/kept.ts` keeps in the page's database, a record
  per game (it was `localStorage`, about 5 MB per origin, hence the 3 million character limit, which was left as it is).
  A saved game starts in an empty room: the set must spawn everything itself and tag it.
- **Assets tab and folders (2026-12-31, the owner asked for a place to keep an agent's artwork).** The Games tab is
  called Assets; its section id is still `games` and no key changed. Art and experiments are saved games with a folder.
  Which folder a thing is in is kept beside the games (`vr-lobby.asset-folders.v1`, `world/rules/assetFolders.ts`), not
  in them, so the stored games did not change and nothing had to be migrated: unfiled things are in `games`, or in the
  folder their title names before a colon. Agents file with `save.in`; a game that is files with `in` in `game.json`.
  The folders are sub-tabs of Assets, not headings (the owner, the same day: "these need to be like sub-tabs"): a
  setting names its sub-tab with `sub`, which any tab can use (`settings/menuModel.ts` `tabShown`).
- **Games as files (2026-12-31).** `games/<folder>/game.json`, format in the guide ("The games folder"). The player's list of
  games is in the config window (All settings, Assets), not on the wrist itself, though tool texts say "wrist menu".
  A set that was on is on again after a reload (2026-12-31, the owner asked: "if the page reloads, my settings are
  preserved, all of them"): `keptRules.ts` keeps the host's own sets and `main.ts` restores them where there is no
  handoff; an errored script gets one more start, then stays stopped (docs/STORAGE.md §6). A live update restores a
  running set from the rules host's snapshot, and the list then needs the kept copy to show it. A game started from the folder is remembered (`started` in
  `savedGames.ts`), so that it can be stopped by its old tag after its files changed or went; a live update forgets that.
- **Games in the repository (2027-01-01).** `games/<folder>/` at the top holds games as files that come with the lobby
  (first: `bucket-blitz`, the owner asked for a ball-drop arcade machine). The page never reads them from there: a
  player copies them into their own games folder. `web/src/world/shippedGames.test.ts` loads and plays each. Traps
  met while writing one: a script's `setInterval` runs on real time, so drive anything a test must see from `tick`;
  a machine placed 1 m in front of a seat stands in the room's game table (top at 0.92 m), so build above that;
  seen in headless Chromium, not on a headset, and a hand on the button was only played by the unit test.
  Since the same day a game as files brings sounds, pictures and models with `assets` in `game.json`
  (`minimalBridge/games/gameFile.ts`; kept in the browser with the game, in base64, as the scripts are). The script
  names each by its hash, which `shippedGames.test.ts` compares with the files; a page older than this ignores
  `assets`, so a script should build without its sounds when a spawn with one is refused.
- **The hosted agent (ACP) and its panel (2026-12-27)**, design and what is decided: `docs/ACP-AGENT-UI.md`.
  - `/mcp` takes loopback connections with a loopback `Host` (`protocol/minimal-bridge-v1.md`). The hosted agent's own
    session is told from others by `?tag=` in the address it is given. Only that session has `panel_*` panel tools
    (`web/src/minimalBridge/agentUi/tools.ts`).
  - The permission classifier fails closed (`web/src/minimalBridge/acp/permissions.ts`): unknown fields in a
    tool call's `rawInput` cause the player to be asked.
  - Killing the agent's process group is not over when its leader has exited: descendants that ignore SIGTERM live on in it.
  - See-through panels draw with render orders 18–21 (the agent's panel 18), the wrist menu with 22, lasers with 23. Read from the code
    on 2026-12-27; the menu lay over the panel in a headless run.
  - A permission question ignores presses that begin within 400 ms of its appearing or of the panel or drawer opening on it
    (`agentUi/askGuard.ts`). An automated press has to wait. The page gives options ids of its own (`o1`, …) and questions `p1`, …
    (`web/src/minimalBridge/acp/permissions.ts`, `session.ts`).
  - The question must never be cut silently: it may carry 8 lines of 200 characters, and the end of a command is what matters.
    `agentUi/panelContent.ts` wraps all of it; only beyond 32 lines is the middle left out, with a line that says so.
  - Layout remembers sizes and text widths per pass (`ui/flex.ts`): a `row` measures each child twice, which without it doubles at every level. The worst
    panel of the review went from 424 ms to 6 ms in Node on 2026-12-27.
  - Captions and the open panel in VR: an answer of `acp` that the panel shows in full gets no caption, every other caption is placed above
    the panel (2026-12-27, seen in headless Chromium with an emulated headset).
  - **Testing the Claude adapter can spend a real account's quota.** With an empty `HOME`, a clean environment and no proxy it still found the
    account of the container it ran in and answered (seen 2026-12-27). Run it only where that is wanted.
  - **Permission modes (2026-12-27).** The page keeps a hosted agent in a mode that asks (`web/src/minimalBridge/acp/modes.ts`),
    and gives it up if it cannot. What agents call their modes says little: OpenCode's `build` allows everything unless configured,
    Codex's default `agent` has a reviewer decide, Pi's "modes" are levels of thinking and it never asks. Claude's adapter tells the mode
    twice, as `modes` and as a config option, and reports a change only through the option.
  - `session/set_mode` has an empty answer. An update that follows an answer closely is handled before the answer resolves, so
    modes must be read off the stream, in order, and not from the awaited result.
  - Which permission mode an agent runs in is the player's choice (**Permissions**), and nothing answers a question for them: the host chrome's picker and `web/src/minimalBridge/voiceCommands.ts`
    for speech ("auto mode on", "ask every time") are the only ways to it, and nothing of the agent's may become a third. Its place in the panel's header is fixed, so that a press meant for Stop or ✕ never
    lands on it.
  - OpenCode without an account offers free hosted models and takes prompts (from its `session/new` answer, 2026-12-27).
  - **Isolation:** the page sets an agent's variables and private folders when it starts it
    (`web/src/minimalBridge/acp/launch.ts`, with `page_env` in `config.toml`; `minimal-bridge/README.md`). On Windows
    `symlink_file` fails with `ERROR_PRIVILEGE_NOT_HELD (1314)` when Developer Mode is off (seen 2026-12-28).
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
  rendering, the bridge of the time, emulated VR for one grab) passed; `docs/AGENT-WORLD.md` §13 lists what it covered.

- **Hosted Claude agent on Windows, 2026-12-27** (legacy bridge, started from Node with a scripted page, not a headset): `--acp-agent claude` starts through `npx` and `cmd.exe`, three requests sent at once ran in order, the room's tools asked nothing, a shell command asked once and not at all with auto-approve on. `session/list` answers `{ sessionId, cwd, title, updatedAt }` for the workspace; switching conversations (`session_open`, or by voice) restarts the agent with the chosen id in `.session.json` and each kept its own memory. The page's chooser and the voice commands were not tried in a browser or headset.

- **One Claude Code conversation in two programs does not sync, 2026-12-27** (two `claude-agent-acp` processes on one session id, in a scratch folder): each keeps its own copy in memory, neither saw the other's turns, and a third that loaded it afterwards had one side's turns only (the other's were not in what it recalled). So the chooser lists the bridge's workspace only, though `session/list` without `cwd` returns every local session, the desktop app's included. Offering those would need a fork per client, or the user's word that the app does not have it open. Not tried against the desktop app itself. The list on the VR panel was seen in `preview.html` (samples `conversation-list`, `conversation-named`), not in a headset.

- **Several conversations at once, 2026-12-27** (legacy bridge; the page's `web/src/minimalBridge/acp/slots.ts` has the slots now, up to 8): it kept up to 4 "slots", each an ACP host process with its own session and queue; one is in front and gets the page's frames, the others only change their row's `state` in `sessions` and make the lobby say "… is done" / "… asks for permission". Run with the real Claude adapter from a scripted page: one conversation waited on a permission question while another answered from its own memory, and the question was answered after switching to it. Not tried: the page's list in a browser, a headset, four at once, memory use (each slot is an `npx` adapter plus a Claude process), two slots editing `ui/` in the same moment. There is no idle timeout yet: a slot lives until it is the one evicted or the bridge stops (docs/VR-SESSION-MANAGER.md §3 is not built).

- **Conversation windows in VR, 2026-12-27**: `web/src/world/chatWindow.ts` replaced `chatPanel.ts`: one window per open conversation (`sessions.open`, lines by `convo`), every message whole, scrolled with the stick, moved by its bar, pressed to talk to it (`session_open` with `key`). They and the agent's panel share the scene's one panel pointer through `scene/panelStack.ts`. Tried with a mouse in `src/world/chatWindowPreview.html` (draw, scroll, drag, select) and with unit tests; not in a headset, and not against a live bridge in a browser. Windows are local to the player: nothing of them is sent to the friend. A caption is still cut at 500 characters and the line under the agent's name on its panel is one line; the whole answer is in the window.

- **A folder and panel per new conversation; notices; history, 2026-12-27** (legacy bridge): a conversation started as new runs in `<workspace>/conversations/<stamp>-<hex>/` with its own panel state; `hosted/` asks `session/list` for the workspace and each such folder (12 newest) and remembers where each session lives. Seen with the real Claude adapter from a scripted page: a widget written in a new conversation showed only while that one was in front, and `session/load` replayed the earlier turns, which became `past` lines with the bridge's own prefix removed. Replies go to the page as `say` with `reply: true`; the page shows "… replied in …" unless the window is in view (`ChatWindows.looksAt`), which was not tried in a headset. The bridge restarts into the last conversation of the workspace itself, not into a folder one. The panel in VR does not open by itself when a conversation first writes a widget.

- **Archive and the provider merge, 2026-12-27** (legacy bridge): a slot keeps the provider it was made with, and selecting a provider closes every slot. Archiving is the bridge's own (`.archived.json` in the workspace, `acp.session_archive`), since ACP has no such call. Since 2026-12-28 the bridge does not start in an archived conversation (archiving also forgets `.session.json`): it starts a new one.

- **Who a request is from, 2026-12-30** (the owner's ask): every way into an agent is stamped with the player
  (`web/src/ui/guest.ts`). `guestActing()` is only true synchronously, so the stamp is stored where the answer comes
  later: on a queued prompt (`Waiting.player`; before, a friend's queued words ran as the owner's and got their
  permission mode), on a rule set (`actor`, its wake) and on a panel timer.

- **Shared conversation windows, 2026-12-27**: a window is shown to the other player until its owner makes it private (`ChatWindows.privateKeys`; before 2026-12-30 only once they shared it); `ChatShareSender` sends `chat_window` control messages (protocol/README.md) and `FriendChatWindows` draws them read-only at the same scene coordinates, on the assumption that both pages use one room frame, as avatars and world objects do. Seen in `chatWindowPreview.html?friend` with a mouse; not tried between two pages or in a headset. The flat page has no share button, and the agent's widget panel is not shared.

- **Window grip and shared scrolling, 2026-12-27**: a window's size is its text width in letters' heights and its rows (`ChatWindow.resize`, limits in `protocol/controlMessages.ts`), not a scale, so text stays the same size and wraps anew. `chat_window` carries `size` and `up`; a reader's scroll goes back as `chat_scroll` and the owner's window is the one that counts. The other player gets the latest 40 lines, and the 40 before the oldest they have whenever the owner's window shows a message within 20 of it (`older: true`, merged by line `id` in `mergeLines`). Seen in the preview page with a mouse, not in a headset.
- **Windows of a rule set (2026-12-30).** `world.window` in a script goes through `rules/setWindows.ts` to the ops of
  `roomUi.ts`; the windows close in `halt`, not in `dispose`, so that a live update does not close what the restarted
  script shows again. Both players see and press them. The calls of the friend's copy of a
  shared script succeed and open nothing, so that there is one of each in the room.
  Checked with unit tests and the brick-arch game's script run in Node; not on a headset.
- **`box3d` is a trial engine, page only, since 2026-12-31** (`box3dBackend.ts`, section in `docs/WORLD-PHYSICS.md`). Known
  from vitest under Node and one load of the built chunk in headless Chromium, not from a room or a headset. Things the
  binding `box3d.js` 0.1.1 does that its types do not say: `b3CreateHull` takes a flat `Float32Array` (an array of triples
  gives `null`); `b3CreateCylinder` and `b3CreateCone` stand on `y = 0`, not around it; events are off on a shape unless `enableSensorEvents` and
  `enableContactEvents` are set. Assumed from Box2D 3 and guarded against, not seen: `b3Body_SetType` makes the body's
  contacts anew, so begin events come a second time, and a kinematic body keeps the velocity `b3Body_SetTargetTransform`
  gave it until it is zeroed. No friction callback is exposed, so friction is the geometric mean.

## The agents' tools (2027-01-01)

- Names are the thing and then what is done with it (`picture_take`, `agent_set_name`). The old ones are mapped in
  `web/src/minimalBridge/mcp/oldNames.ts`; the table and the rules for a change are in
  [docs/TOOL-NAMES.md](../../docs/TOOL-NAMES.md). The page's own ops (`window_help`, `ui_screenshot`, `photo_frame`,
  `puppet_volume`) kept their names: panels that players saved call ops, not tools.
- All tools together went from 89,000 to about 25,000 characters. What was cut is in `help_read` (`mcp/help.ts`), not
  gone. A schema shows types, choices and ranges; an id's letters, the three numbers of a point and the fields inside
  `material`, `body` and so on are checked by the page alone (`world/messages.ts`, `rules/tableRules.ts`).
- `validate.ts` refuses a property that a schema does not name, so a table need not say `additionalProperties`.
- Not tried with a real agent: whether each reads the right manual before its first rule set or window.
