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
