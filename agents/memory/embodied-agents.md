# Embodied agents (2026-12-28)

Design, status and plan: [docs/EMBODIED-AGENTS.md](../../docs/EMBODIED-AGENTS.md). This note holds the traps. Read from
the code unless it says otherwise.

- **Three words, three things.** `body` in an entity is its physics body (`WorldBody`). An agent's body is an *actor* in
  the code and on the wire (`world_actor`, `actors.ts`), `self_*` in the tools, and "body" only in what players read.
  `'body'` as a `WindowPart` in `chatWindow.ts` is the window's text area; the button is `'embody'`.
- **An actor is not an entity** and never goes through `worldStore.ts`, which returns early on its two messages.
  `main.ts` hands them to `Actors.handleMessage` before anything else sees them.
- **Whose body a tool call means** is decided in two places that must agree: the bridge adds `convo` (the hosted agent's
  slot) to `self_get`, `self_move`, `self_look` and `screenshot` (`who` in `bridge.js`), and `actorOf` in `main.ts` maps
  it to a window key, falling back to the lone window's body `''` (id `main` on the wire).
- **Limits and op names exist twice**: `WORLD_MAX_ACTORS`, the name length and the states in `web/src/world/types.ts`
  and `protocol/schema.json` (compared by `messages.test.ts`); speed and the view `self` in `actors.ts` /
  `captureTypes.ts` and `tools/lobby-bridge/src/tools.js` (compared by nothing).
- **`self_move` may take 12 s**; the bridge gives that op 15 s where the default is 5. A longer wait in `actors.ts`
  needs a longer one in `tools.js`.
- **Checked on 2026-12-28:** unit tests, and one run in headless Chromium (software rendering, flat page, one player)
  against the real bridge with an MCP client: body given by the page's button, `self_get`, `self_move_to`,
  `self_look_at`, `lobby_screenshot` with `self` (the crate it had turned to was in the middle of the picture) and
  `overview` (the body and what it said were in it). **Not checked:** a headset, the `body` button of a window in VR,
  pointing at a body while talking, two players (the friend's view rests on unit tests of `Actors` alone), a hosted
  agent with several conversations, a live update (bodies are not in the handoff and are lost).
- In a picture that is not from its eyes, names and speech plates are turned to the camera by calling
  `actorView.update` from `faceLabels`; a new kind of plate has to be turned there too.
