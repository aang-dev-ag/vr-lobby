# Puppets and embodied agents (2026-12-28)

Design, status and plan: [docs/EMBODIED-AGENTS.md](../../docs/EMBODIED-AGENTS.md). This note holds the traps. Read from
the code unless it says otherwise.

- **One thing, three names.** Players and agents read "puppet" (and "body" for one that is an agent's). The code and
  the wire say *actor* (`world_actor`, `Actors`, `actorView.ts`), from before puppets were split from conversations.
  And `body` in an entity is its physics body (`WorldBody`); `'body'` as a `WindowPart` in `chatWindow.ts` is the
  window's text area, where the button is `'embody'`.
- **A puppet is not an entity** and never goes through `worldStore.ts`, which returns early on its two messages.
  `main.ts` hands them to `Actors.handleMessage` before anything else sees them.
- **A puppet knows nothing of conversations.** Which one is a conversation's body is the map `bodies` in `main.ts`
  (window key to puppet id); `Actors` only carries the mark `agent`. Whose body a tool call means is decided in two
  places that must agree: the bridge adds `convo` (the hosted agent's slot) to `puppet_list`, `puppet_move`,
  `puppet_look` and `screenshot` (`who` in `bridge.js`), and `bodyOf` in `main.ts` looks it up, falling back to the
  lone window's body.
- **A body looks at its player while they hold the talk control, by itself** (2026-12-28, the owner asked for it and
  for nothing more: not at other times, an always-look script was tried and not wanted). An agent or a script has
  nothing to do for it and should not script it. It is a layer in `Actors` (`setGaze`, `gaze.under`), not a
  `lookAt`: `lookAt`, `moveTo`, `setPose` and throws during it go on underneath, and the head turns to that when the
  control is let go. So while it is held, `actor.rot` (what `puppet_list`, `world_get`, a script's `world.puppet` and
  the picture from its eyes use) is the look at the player, not what the agent asked for. Anything new that writes a
  puppet's `rot` has to write `gaze.under` when there is a gaze. `main.ts` says every frame who is spoken to
  (`syncEyeContact`, before `actors.update`); nothing is remembered, so it ends with the talk, the body or the agent.
  The friend's page is told nothing new: it sees the turn in `world_actor`, whatever its build. Scripts still have
  no event for the talk control. Seen in two headless pages with the IWER emulator, not in a headset.
- **Three ways in, one place.** Agents' ops (`puppetOps`), scripts' calls (`puppetAct`) and the player's button
  (`toggleBody`) are all in `main.ts` and all end in `Actors`. A new ability has to be added to the first two, to
  `PUPPET_OPS` in `scriptSet.ts`, to `world.puppet` in `workerShim.js`, to `tools.js`, and to the words in
  `rulesTools.js` and the guide.
- **Limits and names exist twice**: `WORLD_MAX_ACTORS`, the name length and the states in `web/src/world/types.ts` and
  `protocol/schema.json` (compared by `messages.test.ts`); speed, the 32 and the view `puppet` in `actors.ts` /
  `captureTypes.ts` and `tools/lobby-bridge/src/tools.js` (compared by nothing).
- **`puppet_move`, `puppet_grab` and `puppet_release` may take 12 s**; the bridge gives those ops 15 s where the
  default is 5. A longer wait in `actors.ts` needs a longer one in `tools.js`.
- **Hands hold things as a player does**: `Actors` is given `world` (in `main.ts`), which ends in `WorldRuntime.grab`,
  `moveHeld` and `release`. So `actors.update` runs **before** `world.runtime.step` in the frame, beside
  `world.interact.update`. The runtime knows one holder a side: who of player and puppets has a thing is kept apart by
  `WorldInteract.onGrab` (the player took it: `actors.taken`) and `holdsEntity` (a puppet may not take it).
- **Catching is done by the page every frame** (`watch` in `actors.ts`), on a standing order; neither agents nor
  scripts are fast enough. It takes a thing's speed from where it was a frame ago, not from the engine, so that it
  also sees what the friend's side simulates. A hand counts as free only with no `target`, and `watch` clears the
  targets it set itself (`catching`) at the top of every frame: a new reason for a hand to be somewhere must not be
  mistaken for one of those.
- **To film the room** the agents' screenshot is no use (3 a second, and it takes several frames). What worked on
  2026-12-28: Playwright's `page.clock` to step the page a frame at a time, `page.screenshot` after each, the page's
  panels hidden by a style, and for the camera a line in `lobbyScene.ts` before `renderer.render`, not committed.
- **`world.wake` puts a script's words to an agent**, so it is fenced: only a set at home (`set.home` in
  `rulesHost.ts`; the friend's copy of a shared script is refused), only a puppet that is a body, six a minute for a
  conversation (`wakeAgent` in `main.ts`), and marked as not the player's all the way (`rules` on the request, on the
  chat line, and in the hosted agent's context line). Keep all four when touching it. On 2026-12-28 a language model
  (`claude -p` with `--mcp-config` pointing at the bridge and `--strict-mcp-config`) played example 9 from the wakes
  alone: that is how to test an agent here without the hosted (ACP) path.
- **The headless test browser draws about 13 frames a second** (measured 2026-12-28). What the page does per frame
  (catching) works there; what a script does per tick gets a third of its chances, so a script that misses there may
  be fine on a real machine. Step the clock (`page.clock`) for anything that has to be exact.
- **They are called behaviors, not skills**: the player asked on 2026-12-28, so that a puppet's scripts kept by name
  are not mixed up with an agent's own skills. Keep the word out of tool names, files and docs for this.
- **A built-in behavior is tested from `web/`** (`examples.test.ts` runs `tools/lobby-bridge/behaviors/*.js` in the script
  sandbox with a made-up puppet), and its two header lines (`// about:`, `// vars:`) are read by `behaviors.js` and by
  that test. Run `pnpm test` in `web/` after touching one.
- **`node --test` runs every `.js` under `test/`, fixtures too.** A fixture that waits on standard input hangs the
  whole run (cost six minutes on 2026-12-28): `fake-tts.js` exits when started without arguments.
- **Voices are muted by default, with one switch for all** (`vr-lobby.agentVoices` in local storage, `setVoices` in
  `main.ts`): the player asked for that on 2026-12-28 when asking for a voice both players hear. It mutes the
  player's own agents too; whether that is wanted was my reading, not said.
- **`VoiceShare` is not in the handoff of a live update**, and no hello comes twice. So `world_voice_hears` is
  repeated every 5 s and `adoptHandoff` calls `voiceShare.peerJoined()`; before 2026-12-28 a page that had updated
  itself never sent its puppets' voices to the friend again until the two reconnected (seen with two headless
  Chromium pages and `applyUpdate()`, not in a headset; nobody listened). Anything else a page learns from one
  message of the friend's needs the same thought.
- **A muted page is sent no voice**: `world_voice_hears` gates `world_voice`. Keep that when touching
  `voiceShare.ts`; it is why a friend's agent cannot push sound at a player who did not ask for it.
- **A puppet's voice of its own lives in the bridge only** (`bridge/crates/vr-lobby-bridge/src/voice/`, tool
  `puppet_voice`), on purpose: the bridge makes the sound, and this way the page protocol did not change, so an older
  page still works. The bridge finds the speaker's body with the existing `puppet_list` op. A voice name becomes part
  of a command or a request: keep `is_voice_name` strict.
- **What was heard** (2026-12-28, the Rust bridge): real sound from wyoming-piper, Kokoro-FastAPI and macOS `say`
  reached a stand-in page, directly and through an endpoint on the same computer. Nobody has listened to it in the
  lobby: where it seems to come from in a headset is untried. The Windows System.Speech recipe has not been run.
- **Traps of the engines:** Kokoro-FastAPI streams WAVs with a length of 0xFFFFFFFF (the bridge fills it in);
  `say` needs `--data-format` to write a WAV and speaks an unknown voice in the system's voice with no error; where
  no wyoming-piper release fits the Python (3.15), pip installs an old one that does not start (2026-12-28).
- **Speeds of things exist only in `senses.ts`**: entities carry none, in the store or in a script's copy. Senses keep
  them for 3 s after a question (`SENSE_TRACK_MS`), so the first answer waits two frames.
- **Example 9's script is in three places** that a test compares: the `.json`, its quote in the guide, and the `js`
  block under it. Change the script in one string and write it to all three.
- **A script's call may now answer late.** `ScriptSet` posts a `results` message of its own when `act` returns a
  promise (`puppet_grab`, `puppet_release`). And the shim keeps the entity a result describes only for calls that are
  not `puppet_*`: a puppet has `id` and `pos` too, and once sat in a script's `world.entities()` as a ghost.
- **Balls roll for a long time** on the floor of the `simple` engine: a script that waits for one to lie still waits
  long. Seen on 2026-12-28 in the headless run; boxes come to rest.
- **`world.puppet` is in the worker's shim**, so after changing it run `web/scripts/check-rules-sandbox.mjs` (held on
  2026-12-28). A script's puppet calls count against its 200 calls a second.
- **Checked on 2026-12-28:** unit tests, the sandbox check, and runs in headless Chromium (software rendering, flat
  page, one player) against the real bridge with an MCP client: `puppet_spawn` and a picture from that puppet; a body
  given by the page's button, then `puppet_list`, `puppet_move_to` and `puppet_look_at` without an id; `puppet_remove`
  of a body refused; a script that spawned two puppets and steered one with `pose` every tick and one with `move`; all
  four in an `overview` picture, the body larger and lighter than the others. Hands: `puppet_grab` from the floor,
  carried, `puppet_release` with `at`, `puppet_throw` at a point 3.2 m off (first on the floor about 0.1 m short), and
  a script with which two puppets threw a box to each other six times in 14 s. **Not checked:** how the friend's
  puppets look (colour, hands), a headset, the `body`
  button of a window in VR, pointing at a body while talking, two players (the friend's view rests on unit tests of
  `Actors` alone), a hosted agent with several conversations, a live update (puppets are not in the handoff and are lost).
- In a picture that is not from a puppet's eyes, names and speech plates are turned to the camera by calling
  `actorView.update` from `faceLabels`; a new kind of plate has to be turned there too.
