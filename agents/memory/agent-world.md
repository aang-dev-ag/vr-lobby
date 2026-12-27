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
- A full `pnpm test` hung once while files were being edited at the same time. Reported by a build agent on 2026-12-27,
  never reproduced or explained. If it happens to you, run test files on their own, and write here what you find.
- **Unverified as of 2026-12-27:** any headset, WebXR, a real peer connection between two machines, Claude Code as the
  agent, frame times of the engines outside one Node run. TODO(integration): what the headless-browser check covered.
