# Agent world (2026-12-27)

What it is and how it works is in [docs/AGENT-WORLD.md](../../docs/AGENT-WORLD.md). This note holds the traps. Unless
it says otherwise, a point was read from the code.

- **Two things are called "agent".** In `web/src/main.ts`, `agent*` identifiers mean the desktop helper
  (`tools/desktop-agent`, mouse input). The players' AI agent uses `ai*` there and `agentLink` in `world/`.
- **Some definitions exist twice, by hand.** `web/` must not import from `tools/`. Change together: the limits in
  `web/src/world/types.ts` and `tools/lobby-bridge/src/tools.js` (no test compares these two), and the page protocol in
  `tools/lobby-bridge/src/protocol.js` and `web/src/world/agentLink.ts`. `protocol/schema.json` also repeats the limits;
  `messages.test.ts` does compare those.
- **Before changing `worldStore.ts`**, know that `random changes on both sides` in `worldStore.test.ts` (seeded) is what
  guards that both sides end up equal. Run `pnpm exec vitest run src/world` in `web/`. A changed rule has to change
  `protocol/world.md` §4–§5 as well: it is normative.
- **The docs are tested.** `examples.test.ts` compares the guide with `tools/lobby-bridge/examples/` and runs both;
  `exampleBackend.test.ts` compares its code with `docs/WORLD-PHYSICS.md`. An edit to one side alone fails `pnpm test`.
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
- **Unverified as of 2026-12-27:** any headset, WebXR, a real peer connection between two machines, Claude Code as the
  agent, frame times of the engines outside one Node run. A headless Chromium run on 2026-12-27 (two tabs, software
  rendering, real bridge, emulated VR for one grab) passed; `docs/AGENT-WORLD.md` lists what it covered.
