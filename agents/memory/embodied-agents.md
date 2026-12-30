# Puppets and embodied agents (2026-12-28)

Design, status and plan: [docs/EMBODIED-AGENTS.md](../../docs/EMBODIED-AGENTS.md). This note holds the traps. Read from
the code unless it says otherwise.

- **One thing, three names.** Players and agents read "puppet" (and "body" for one that is an agent's). The code and
  the wire say *actor* (`world_actor`, `Actors`, `actorView.ts`), from before puppets were split from conversations.
  And `body` in an entity is its physics body (`WorldBody`); `'body'` as a `WindowPart` in `ui/window.ts` is the
  window's content area.
- **A puppet is not an entity** and never goes through `worldStore.ts`, which returns early on its two messages.
  `main.ts` hands them to `Actors.handleMessage` before anything else sees them.
- **A puppet knows nothing of agents.** Which one is whose body is kept by `AgentBodies` (`world/agentBodies.ts`):
  an agent's id (`a1`) or the key of an open conversation of the hosted agent (`c1`) to the puppet's id; `Actors` only
  carries the mark `agent`. Since 2026-12-28 the page makes a body for every agent that can be talked to, once a
  frame from the bridge's lists (`syncBodies` in `main.ts`); nobody asks for one. Whose body a tool call means is
  decided in two places that must agree: the bridge adds `by` (the caller's id) and `convo` (the hosted agent's
  slot) to the puppet ops, `screenshot` and `speak` (`own_args` in `mcp/puppets.rs`, `of_caller` in `voice/mod.rs`),
  and `bodyOfCaller` looks it up. A bridge from before `by` sends none: keep that fallback until no such bridge runs.
- **Whom the talk button is for** is settled once, at the press, by `address` (in `main.ts`, asked by
  `world/talkControl.ts`), with `talkAim.ts`: pointer on a body, else the faced body (VR only), else the last one. `unavailable` refuses a press
  that faces the friend's agent, before anything is recorded. What the strip says comes from the `heard` it returns, kept by
  `talkControl.ts`; do not read `aiTarget` for it afterwards, as that may have changed by the time the text is sent.
- **The wrist list is kept on purpose** (`vr-lobby.talkPick`, `nextTalkPick`), as the way back until the player has
  tried facing in a headset. `docs/EMBODIED-AGENTS.md` §3a says what to take out then. Do not remove it unasked.
- **Puppets through a live update (2026-12-28).** Bodies are handed over with ids and places (`aiAgent.bodies` in
  the handoff, `AgentBodies.snapshot`/`restore`) and the friend is *not* told they are gone, since the new build
  spawns them under the same ids. Puppets that are nobody's body are lost, and for those the friend *is* told (the
  cleanup beside `actors.dispose()`); before, the friend kept them as ghosts. The friend's puppets are handed over
  too (`aiAgent.theirs`), because nothing re-sends them: a new `Actors` starts empty and the friend tells of a
  puppet only when it changes. For the page that did forget (it updated from a build without this), every page
  re-sends each puppet every 5 s (`ACTOR_RETELL_MS`). All three were found by running `check-agent-puppets.mjs`,
  not by reading. `restore` runs at the first frame, not at construction: `Actors`' `onChange` reaches code that
  is not initialised yet while `main.ts` is still mounting.
- **A voice must never play without a place** (the player, 2026-12-28: it is then heard inside the head). `headOf`
  in `main.ts` therefore never answers null: no body means where the body would stand. `AgentVoice` still has its
  branch for null; do not make it reachable again.
- **`main.ts` is at oxlint's `max-lines`.** New logic for bodies or talk goes into `agentBodies.ts` or `talkAim.ts`,
  which are pure and tested; `main.ts` gets the one line that calls it.
- **A body looks at its player while they hold the talk control, by itself** (2026-12-28, the owner asked for it and
  for nothing more: not at other times, an always-look script was tried and not wanted). An agent or a script has
  nothing to do for it and should not script it. It is a layer in `Actors` (`setGaze`, `gaze.under`), not a
  `lookAt`: `lookAt`, `moveTo`, `setPose` and throws during it go on underneath, and the head turns to that when the
  control is let go. So while it is held, `actor.rot` (what `puppet_list`, `world_get`, a script's `world.puppet` and
  the picture from its eyes use) is the look at the player, not what the agent asked for. Anything new that writes a
  puppet's `rot` has to write `gaze.under` when there is a gaze. `main.ts` says every frame who is spoken to
  (`eyeContact.update` in the frame loop, before `actors.update`: the body settled at the press, `talk.spokenTo`); nothing is remembered, so it ends with the talk, the body or the agent.
  The friend's page is told nothing new: it sees the turn in `world_actor`, whatever its build. Scripts still have
  no event for the talk control. Seen in two headless pages with the IWER emulator, not in a headset.
- **Three ways in, one place.** Agents' ops (`puppetOps`), scripts' calls (`puppetAct`) and the player's button
  (`callBody`, which only moves a body) are all in `main.ts` and all end in `Actors`. A new ability has to be added to the first two, to
  `PUPPET_OPS` in `scriptSet.ts`, to `world.puppet` in `workerShim.js`, to `bridge/crates/vr-lobby-bridge/assets/tools.json`,
  and to the handlers in `bridge/crates/vr-lobby-bridge/src/mcp/puppets.rs` / `src/mcp/room.rs` and the guide.
- **Limits and names exist twice**: `WORLD_MAX_ACTORS`, the name length and the states in `web/src/world/types.ts` and
  `protocol/schema.json` (compared by `messages.test.ts`); speed and the 32 in `actors.ts` vs. `bridge/crates/vr-lobby-bridge/assets/tools.json`
  (while `bridgeV2Parity.test.ts` checks `captureTypes.ts` views against `tools.json`).
- **`puppet_move`, `puppet_grab` and `puppet_release` may take 12 s**; the bridge gives those ops 15 s where the
  default is 5. A longer wait in `actors.ts` needs a longer one in `bridge/crates/vr-lobby-bridge/src/mcp/puppets.rs`.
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
- **`world.wake` puts a script's words to an agent**, so it is fenced against runaway scripts and mistaken
  authorship (not against the friend, whose shared script's copy wakes too): only a puppet that is a body, six a minute for a
  conversation (`wakeAgent` in `main.ts`), signed with who last acted in the set, and marked as not the player's all the way (`rules` on the request, on the
  chat line, and in the hosted agent's context line). Keep all four when touching it. On 2026-12-28 a language model
  (`claude -p` with `--mcp-config` pointing at the bridge and `--strict-mcp-config`) played example 9 from the wakes
  alone: that is how to test an agent here without the hosted (ACP) path.
- **The headless test browser draws about 13 frames a second** (measured 2026-12-28). What the page does per frame
  (catching) works there; what a script does per tick gets a third of its chances, so a script that misses there may
  be fine on a real machine. Step the clock (`page.clock`) for anything that has to be exact.
- **They are called behaviors, not skills**: the player asked on 2026-12-28, so that a puppet's scripts kept by name
  are not mixed up with an agent's own skills. Keep the word out of tool names, files and docs for this.
- **A built-in behavior is tested from `web/`** (`examples.test.ts` runs `bridge/crates/vr-lobby-bridge/assets/behaviors/*.js`
  in the script sandbox with a made-up puppet), and its two header lines (`// about:`, `// vars:`) are read by
  `bridge/crates/vr-lobby-bridge/src/behaviors.rs` and by that test. Run `pnpm test` in `web/` after touching one.
- **Voices are muted by default, with one switch for all** (`vr-lobby.agentVoices` in local storage, `setVoices` in
  `main.ts`): the player asked for that on 2026-12-28 when asking for a voice both players hear. It mutes the
  player's own agents too; whether that is wanted was my reading, not said.
- **`VoiceShare` is not in the handoff of a live update**, and no hello comes twice. So `world_voice_hears` is
  repeated every 5 s and `adoptHandoff` calls `voiceShare.peerJoined()`; before 2026-12-28 a page that had updated
  itself never sent its puppets' voices to the friend again until the two reconnected (seen with two headless
  Chromium pages and `applyUpdate()`, not in a headset; nobody listened). Anything else a page learns from one
  message of the friend's needs the same thought.
- **A muted page is sent no voice**: `world_voice_hears` gates `world_voice`. Keep that when touching
  `voiceShare.ts`: it is the listener's own switch, and saves sending what is not played.
- **A puppet's voice of its own lives in the bridge only** (`bridge/crates/vr-lobby-bridge/src/voice/`, tool
  `puppet_voice`), on purpose: the bridge makes the sound, and this way the page protocol did not change, so an older
  page still works. The bridge finds the speaker's body with the existing `puppet_list` op. A voice name becomes part
  of a command or a request: keep `is_voice_name` strict.
- **The Voices window (2026-12-29)**: `web/src/world/voices/` (`voicePicker.ts` is the door in the main bundle,
  `pickerWindow.ts` and `pickerView.ts` are fetched on first opening; `describe.ts` reads accent and gender off a
  name, `knownVoices.json` holds what a name does not say, each with its source). The owner asked for it twice
  (2026-12-28 and 29) after a panel an agent had drawn in one conversation was gone: it has to stay a lobby
  feature, not something an agent draws. Traps:
  - **The bridge still keeps voices by puppet id and forgets them.** What lasts is the page's
    `vr-lobby.puppetVoices` (by `Talkable.home`), which `syncVoices` (`choices.ts`) tells the bridge again twice a
    second when the bridge or a body is new. It runs on a timer, not in the frame. After the page sent a
    `voice.set` it does not read the bridge's state as an agent's choice for 2.5 s (`SETTLE_MS`): the answer may
    not be there yet.
  - **A sample is only played while the player has voices on**, and is not sent to the friend otherwise. Keep
    that: the window must not unmute, and a friend must not be sent what the player cannot hear.
  - **Samples to the friend go one after another** (`shareSample` in `roomVoices.ts`): the friend's page queues
    what it gets per puppet and has no message to cut one off, so the sender waits for the one before and sends
    only the newest that waited. Cutting off at the friend's would need a field in `world_voice`, whose schema
    allows none (`additionalProperties: false`), so a new peer protocol number.
  - **Gender is never guessed.** `amy` and `alan` are not marked: Piper's `voices.json` has no gender, and their
    model cards and datasets say none (looked up 2026-12-29). Add a line with a source to `knownVoices.json`.
  - `main.ts` gave its voice block to `world/roomVoices.ts` to stay under its line limit; new voice code goes there.
  - `web/scripts/check-voice-picker.mjs` runs the window against a locally built bridge with a stand-in speech
    program (reload and bridge restart included). Nobody has heard a real voice through it or tried it in a
    headset; the wrist menu's Agent page got one more row, and its three rows of model choices are 62 px high now.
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
  button of a window in VR, pointing at a body while talking, a hosted agent with several conversations. Two players
  and a live update were run on 2026-12-28 by `web/scripts/check-agent-puppets.mjs` (two headless pages, IWER, stand-in
  bridges): a body per agent on both pages, facing, the friend's agent, the list, leaving and returning, and the same
  against the build before. Facing has **not** been tried in a headset: the cone (25°), the range (4 m) and the places
  beside the player are reasoned from the room's size, not felt.
- In a picture that is not from a puppet's eyes, names and speech plates are turned to the camera by calling
  `actorView.update` from `faceLabels`; a new kind of plate has to be turned there too.
- **A body's place outlives the page and the bridge** (`world/bodyPlaces.ts`, localStorage, per seat). It goes by
  `Talkable.home` (`convo:<session id>`, or `agent:<name>`), never by `key`: a restarted bridge numbers `c1`… anew.
  The bridge reopens what was open (`.open.<provider>.json` in the workspace), all but the front one parked. Puppets
  that are nobody's body are still only in page memory. Seen in headless Chromium with the real bridge and
  `acp_mock_agent`, 2026-12-29; not on the headset.
- **A body owns its conversation window (2026-12-29)**: `world/agentWindows.ts` ties icon, touch (`bodyTouch.ts`), the
  window (`chatWindow.ts`, `chatWindowImpl.ts`; keyed like `AgentBodies`: `c1`, `a1`, `acp`), traces and the panel to a body; `main.ts` only
  wires it. The friend's page accepts only `c1`-style or empty window keys (`CHAT_WINDOW_KEY`), so `sharedKey` maps the
  others to `''`. Icon, touch, open and close were seen in IWER (emulator), not on a headset. To place an emulated
  controller at a room point, `touchIcon` in `scripts/check-agent-puppets.mjs` solves the tracking-to-room transform
  from `windows.tips` in the diag.
- **A session is an agent of the room from its first tool call, not from connecting (2026-12-29, `hub/tasks.rs`,
  docs/EMBODIED-AGENTS.md §3c).** Read from the code: a client such as Claude Code keeps a `GET` stream to `/mcp`
  open for as long as it runs, so a session that only connected counted as heard from, was never `silent`, and stood
  in the room as "Agent N", "working". Do not list a session at `initialize` again. A test that expects an agent in
  `list_agents` has to call `hub.appear` (or a tool) first.
- **How a task stands is said, not guessed**: `lobby_task` sets `AgentInfo.task`, and the page goes by it before
  `listening` and `silent`. The bridge knows nothing of the program the task's agent runs in; what its window shows
  is what was said through `lobby_task`. Not seen in a headset.
- **Who may speak is decided in `Hub::may_say` and nowhere else (2026-12-29, the owner's rule: only the agent that
  leads speaks unasked, a task speaks when spoken to).** It applies only while a session has called `lobby_lead`;
  without one, nothing is restricted, which is what keeps the lobby's own agent and a single agent in a
  `lobby_next_request` loop as they were. Do not add another tool that shows or says something for an agent
  without asking it. A request said to a task carries `at`, and `hand_over_late` (every 5 s, from `recount`) moves
  it to the leads after a minute with `for_task`.
- **Leads are a set (2026-12-29), and the hosted agent is one of them whenever a session leads.** It has no
  `lobby_lead` (`NOT_HOSTED`) and is not in `State.agents`, so `led()` is never true for it; what is said to nobody
  reaches it in `Hub::deliver` before the queue. What is handed over goes to it through `HostedControl::hand_over`
  (a prompt with a note naming whose puppet was addressed, amending the line that is there instead of adding one),
  and only without a hosted agent into the queue, addressed to nobody with `for_task`, where leads alone take it.
  `HostedControl` is never called with the hub's lock held: hand-overs are collected (`ForHosted`) and passed on
  after it is released. A lead's own untaken speech is handed over only if it never called `lobby_next_request`
  (`Agent.asked`) and another lead takes requests. Tested in the hub and over MCP; not seen in a headset.

