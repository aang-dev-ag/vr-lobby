# Agent world (2026-12-27)

What it is and how it works is in [docs/AGENT-WORLD.md](../../docs/AGENT-WORLD.md). This note holds the traps. Unless
it says otherwise, a point was read from the code.

- **Two things are called "agent".** In `web/src/main.ts`, `agent*` identifiers mean the desktop helper
  (`tools/desktop-agent`, mouse input). The players' AI agent uses `ai*` there and `agentLink` in `world/`.
- **Some definitions exist twice, by hand.** `web/` must not import from `tools/`. Change together:

  | Defined in | Repeated in | Compared by |
  |---|---|---|
  | Asset limits, `web/src/world/types.ts` | `tools/lobby-bridge/src/assets.js`, some in `tools.js` | `assets/assetOps.test.ts` |
  | Limits of entities and physics, `types.ts` | `tools/lobby-bridge/src/tools.js` | Nothing |
  | All of `types.ts` that is on the wire | `protocol/schema.json` | `messages.test.ts` |
  | Limits of rule sets, `web/src/world/rules/types.ts` | `tools/lobby-bridge/src/rulesTools.js`, in the schema and in prose | Only that its four examples load, by `examples.test.ts` |
  | Page protocol, `tools/lobby-bridge/src/protocol.js` | `web/src/world/agentLink.ts`; agents and chat messages in `web/src/world/agentChat.ts` | Nothing |
  | Frames of the hosted agent, `protocol/agent-ui.md` §7 | `protocol.js` and the types it names in the bridge; `agentLink.ts` in `web/` | Nothing |
  | Panel format, its limits and `formatValue`, `tools/lobby-bridge/src/ui/schema.js` | `web/src/agentUi/types.ts` | `protocol/agent-ui-vectors.json`, loaded by the tests of both |
- **Before changing `worldStore.ts`**, know that `random changes on both sides` in `worldStore.test.ts` (seeded) is what
  guards that both sides end up equal. Run `pnpm exec vitest run src/world` in `web/`. A changed rule has to change
  `protocol/world.md` §4–§5 as well: it is normative.
- **The docs are tested.** `examples.test.ts` compares the guide with `tools/lobby-bridge/examples/` and runs both;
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
  - The bridge owns both: ids (`a1`, …), names, who took a request, and the chat log (200 lines, in memory). A restart
    of the bridge starts again at `a1` with an empty log, so an id the page remembers can then mean another session.
  - An agent that ends without closing its MCP session stays in the list for 5 minutes (`silent` after 1). Seen in a
    headless run: two agents called "Builder", one of them dead from the run before. When scripting a test, take the
    last one of a name, or end sessions with `terminateSession()`.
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
  - Windows cannot start `npx` (a `.cmd`) without a shell, and the bridge uses none. From Node's documentation; not tried.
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
    streamed answer, countdown from the seeded recipe, Start, Undo, Keep, reload, Allow and Reject, a request refused while busy,
    Stop, prompt, toggle, slider and spawn buttons, a refused toggle that snaps back, a long command shown to its end, `ui_screenshot`, `lobby_screenshot` without the panel, restart of the bridge
    with a running timer, a crashed agent; in emulated VR: panel from the wrist menu, Pause and Start by ray, a question that opens by itself.
    Not covered: a headset, a real agent, speech to the hosted agent, a friend in the room, live update with a panel open.
  - The caption of an answer lies over the open panel in VR for as long as it shows (seen in that run, left as it is).
  - **No real ACP agent has been run as of 2026-12-27**, only the mock. How real ones answer `initialize`, and whether they ask
    permission for every MCP tool, is unknown. `node src/acp/spike.js <agent> "<prompt>"` tries one.
- **Unverified as of 2026-12-27:** any headset, WebXR, a real peer connection between two machines, any AI agent, a real
  speech model, browsers other than Chromium, models from real authoring tools, frame times of the engines outside one
  Node run and the cost of a screenshot on a real GPU. A headless Chromium run on 2026-12-27 (two tabs, software
  rendering, real bridge, emulated VR for one grab) passed; `docs/AGENT-WORLD.md` §13 lists what it covered.
