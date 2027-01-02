# Puppets and embodied agents (2026-12-28)

Design, status and plan: [docs/EMBODIED-AGENTS.md](../../docs/EMBODIED-AGENTS.md). This note holds the traps. Read from
the code unless it says otherwise.

- **One thing, three names.** Players and agents read "puppet" (and "body" for one that is an agent's). The wire
  says *actor* (`world_actor`), from before puppets were split from conversations, and so do the types of what is sent
  (`WorldActor`); the code around them says `Puppets`, `puppetView.ts`.
  And `body` in an entity is its physics body (`WorldBody`); `'body'` as a `WindowPart` in `ui/window.ts` is the
  window's content area.
- **A puppet is not an entity** and never goes through `worldStore.ts`, which returns early on its two messages.
  `main.ts` hands them to `Puppets.handleMessage` before anything else sees them.
- **A puppet knows nothing of agents.** Which one is whose body is kept by `AgentBodies` (`agents/body/agentBodies.ts`):
  an agent's id (`a1`) or the key of an open conversation of the hosted agent (`c1`) to the puppet's id; `Puppets` only
  carries the mark `agent`. Since 2026-12-28 the page makes a body for every agent that can be talked to, once a
  frame from the bridge's lists (`syncBodies` in `main.ts`); nobody asks for one. Whose body a tool call means is
  decided in two places that must agree: the page's MCP server adds `by` (the caller's id) and `convo` (the hosted agent's
  slot) to the ops (`callerArgs` in `web/src/agents/host/mcp/tools.ts`),
  and `bodyOfCaller` looks it up.
- **Whom the talk button is for** is settled once, at the press, by `address` (in `main.ts`, asked by
  `agents/talk/talkControl.ts`), with `talkAim.ts`: pointer on a body, else the faced body (VR only), else the last one. `unavailable` refuses a press
  that faces the friend's agent, before anything is recorded. What the strip says comes from the `heard` it returns, kept by
  `talkControl.ts`; do not read `aiTarget` for it afterwards, as that may have changed by the time the text is sent.
- **The wrist list is kept on purpose** (`vr-lobby.talkPick`, `nextTalkPick`), as the way back until the player has
  tried facing in a headset. `docs/EMBODIED-AGENTS.md` §3a says what to take out then. Do not remove it unasked.
- **Puppets through a live update (2026-12-28).** Bodies are handed over with ids and places (`aiAgent.bodies` in
  the handoff, `AgentBodies.snapshot`/`restore`) and the friend is *not* told they are gone, since the new build
  spawns them under the same ids. Puppets that are nobody's body are lost, and for those the friend *is* told (the
  cleanup beside `puppets.dispose()`); before, the friend kept them as ghosts. The friend's puppets are handed over
  too (`aiAgent.theirs`), because nothing re-sends them: a new `Puppets` starts empty and the friend tells of a
  puppet only when it changes. For the page that did forget (it updated from a build without this), every page
  re-sends each puppet every 5 s (`ACTOR_RETELL_MS`). All three were found by running a two-page script (`check-agent-puppets.mjs`, removed 2026-12-30),
  not by reading. `restore` runs at the first frame, not at construction: `Puppets`' `onChange` reaches code that
  is not initialised yet while `main.ts` is still mounting.
- **A voice must never play without a place** (the player, 2026-12-28: it is then heard inside the head). `headOf`
  in `main.ts` therefore never answers null: no body means where the body would stand. `AgentVoice` still has its
  branch for null; do not make it reachable again.
- **`main.ts` is just under the usual `max-lines` and only puts features together.** New logic for bodies or talk goes into `agentBodies.ts` or `talkAim.ts`,
  which are pure and tested, and what puppets can be asked into `puppetOps.ts`; `main.ts` gets the one line that calls it.
- **A body looks at its player while they hold the talk control, by itself** (2026-12-28, the owner asked for it and
  for nothing more: not at other times, an always-look script was tried and not wanted). An agent or a script has
  nothing to do for it and should not script it. It is a layer in `Puppets` (`setGaze`, `gaze.under`), not a
  `lookAt`: `lookAt`, `moveTo`, `setPose` and throws during it go on underneath, and the head turns to that when the
  control is let go. So while it is held, `actor.rot` (what `puppet_list`, `world_get`, a script's `world.puppet` and
  the picture from its eyes use) is the look at the player, not what the agent asked for. Anything new that writes a
  puppet's `rot` has to write `gaze.under` when there is a gaze. `main.ts` says every frame who is spoken to
  (`eyeContact.update` in the frame loop, before `puppets.update`: the body settled at the press, `talk.spokenTo`); nothing is remembered, so it ends with the talk, the body or the agent.
  The friend's page is told nothing new: it sees the turn in `world_actor`, whatever its build. Scripts still have
  no event for the talk control. Seen in two headless pages with the IWER emulator, not in a headset.
- **Three ways in, one place.** Agents' ops (`puppetOps` in `main.ts`), scripts' calls (`act` in `world/puppets/puppetOps.ts`,
  which also has what both are made of) and the player's button (`callBody`, which only moves a body) all end in
  `Puppets`. A new ability has to be added to the first two, to `PUPPET_OPS` in `scriptSet.ts`, to `world.puppet` in
  `workerShim.js`, to the tools in `web/src/agents/host/mcp/toolsPuppets.ts` and to the guide.
- **Limits and names exist twice**: `WORLD_MAX_ACTORS`, the name length and the states in `web/src/world/types.ts` and
  `protocol/world-messages.schema.json` (generated); speed and the 32 in `puppets.ts` vs. `web/src/agents/host/mcp/toolsPuppets.ts`
  (while `agents/host/mcp/schema.test.ts` checks `captureTypes.ts` views against the tool schema).
- **`puppet_move`, `puppet_grab` and `puppet_release` may take 12 s**; the page's MCP server gives those ops 15 s where the
  default is 5. A longer wait in `puppets.ts` needs a longer `MOVE_TIMEOUT_MS` in `web/src/agents/host/mcp/limits.ts`.
- **Hands hold things as a player does**: `Puppets` is given `world` (in `main.ts`), which ends in `WorldRuntime.grab`,
  `moveHeld` and `release`. So `puppets.update` runs **before** `world.runtime.step` in the frame, beside
  `world.interact.update`. The runtime knows one holder a side: who of player and puppets has a thing is kept apart by
  `WorldInteract.onGrab` (the player took it: `puppets.taken`) and `holdsEntity` (a puppet may not take it).
- **Catching is done by the page every frame** (`watch` in `puppets.ts`), on a standing order; neither agents nor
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
- **A built-in behavior is tested from `web/`** (`examples.test.ts` runs those of `web/src/agents/host/mcp/builtInBehaviors.ts`
  in the script sandbox with a made-up puppet). Run `pnpm test` in `web/` after touching one.
- **Voices are muted by default, with one switch for all** (`vr-lobby.agentVoices` in local storage, `setVoices` in
  `main.ts`): the player asked for that on 2026-12-28 when asking for a voice both players hear. It mutes the
  player's own agents too; whether that is wanted was my reading, not said.
- **Voices fade under talk and are paused by a button; they are no longer stopped by talk** (the owner, in VR,
  2026-12-31: "you're pausing and muting yourself every time we are talking ... really aggressive"). Do not bring the
  stop back. `VOICE_FADE` in `voiceFloor.ts` has every number; `TalkFade` must be fed every frame (a gap over 200 ms
  between two calls restarts the 0.35 s onset, which is how a test that stepped in big jumps failed). The fade is a
  second gain node per voice (`fade`), apart from the gaze one, so that turning the head during a fade does not cut
  it short. What is left of "agents wait" is only that an answer does not *begin* over talk (`talking` in
  `AgentVoice`, 8 s cap); whether the owner wants even that is not known, they spoke only of answers under way.
  The pause button is a `Tag` key in `puppetView.ts` beside the name, state in `voicePause.ts`, shared by
  `world_voice_pause` (optional message, no new protocol number: an older page drops it). The friend's side lets a
  held puppet go on if it is not re-said for 7 s, so a page that pauses the puppet of a friend on an old build sees
  it resume by itself. The fade on the listener's page follows the friend's voice as it arrives: a friend who holds
  the talk control with their voice chat off lowers agents on their own page only. Not heard or pressed in a
  headset.
- **Agents' voices leave through a limiter** (`audio/voiceLimiter.ts`, 2026-12-31), after the friend's agent
  reported a persona's voice clipping and loud near him (unverified, nobody measured it). Nothing in the chain was
  found to be wrong or doubled; what was missing was any ceiling: the two volumes multiply to 4, HRTF adds at the
  near ear, and an engine may hand over sound at full scale. The distance model does not boost under 1.5 m
  (`inverse` clamps to the reference distance). "Loud near him" is the design (recorded level within 1.5 m), not
  changed. A wave shaper cannot be told apart from a second gain in the test fakes: they make the limiter's gain
  right after its shaper and keep it apart.
- **`VoiceShare` is not in the handoff of a live update**, and no hello comes twice. So `world_voice_hears` is
  repeated every 5 s and `adopt` (`live/handover.ts`) calls `voiceShare.peerJoined()`; before 2026-12-28 a page that had updated
  itself never sent its puppets' voices to the friend again until the two reconnected (seen with two headless
  Chromium pages and `applyUpdate()`, not in a headset; nobody listened). Anything else a page learns from one
  message of the friend's needs the same thought.
- **A muted page is sent no voice**: `world_voice_hears` gates `world_voice`. Keep that when touching
  `voiceShare.ts`: it is the listener's own switch, and saves sending what is not played.
- **An agent's voice of its own is the page's** (`web/src/persona/host/agentVoices.ts`, tool
  `voice_set`): it is the agent's alone, changes no persona and lasts as long as the page.
- **The Voices window (2026-12-29)**: `web/src/agents/voices/` (`voicePicker.ts` is the door in the main bundle,
  `pickerWindow.ts` and `pickerView.ts` are fetched on first opening; `describe.ts` reads accent and gender off a
  name, `knownVoices.json` holds what a name does not say, each with its source). The owner asked for it twice
  (2026-12-28 and 29) after a panel an agent had drawn in one conversation was gone: it has to stay a lobby
  feature, not something an agent draws. Traps:
  - **It has no voices to choose from at present.** It asks a `VoiceLink` of the bridge link, and the Minimal
    Bridge client gives `NO_VOICE_LINK` (`web/src/agents/host/adapter.ts`; docs/AGENT-LAYERS.md §4 says what is
    meant to come). Only an earlier bridge had one. `syncVoices` and `SETTLE_MS` (`choices.ts`) were written
    for that bridge, which kept voices by puppet id and forgot them: what lasts is the page's
    `vr-lobby.puppetVoices` (by `Talkable.home`).
  - **A sample is only played while the player has voices on**, and is not sent to the friend otherwise. Keep
    that: the window must not unmute, and a friend must not be sent what the player cannot hear.
  - **Samples to the friend go one after another** (`shareSample` in `roomVoices.ts`): the friend's page queues
    what it gets per puppet and has no message to cut one off, so the sender waits for the one before and sends
    only the newest that waited. Cutting off at the friend's would need a field in `world_voice`, whose schema
    allows none (`additionalProperties: false`), so a new peer protocol number.
  - **Gender is never guessed.** `amy` and `alan` are not marked: Piper's `voices.json` has no gender, and their
    model cards and datasets say none (looked up 2026-12-29). Add a line with a source to `knownVoices.json`.
  - `main.ts` gave its voice block to `agents/voices/roomVoices.ts` to stay under its line limit; new voice code goes there.
  - Nobody has heard a real voice through it or tried it in a
    headset; the wrist menu's Agent page got one more row, and its three rows of model choices are 62 px high now.
- **What was heard** (2026-12-28, an earlier bridge): real sound from wyoming-piper, Kokoro-FastAPI and macOS `say`
  reached a stand-in page, directly and through an endpoint on the same computer. Nobody has listened to it in the
  lobby: where it seems to come from in a headset is untried. The Windows System.Speech recipe has not been run.
- **Traps of the engines:** Kokoro-FastAPI streams WAVs with a length of 0xFFFFFFFF (`web/src/speech/ttsClient.ts` has to cope with it; `ttsClient.test.ts`);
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
  and a live update were run on 2026-12-28 by a script removed since (`check-agent-puppets.mjs`: two headless pages, IWER, stand-in
  bridges): a body per agent on both pages, facing, the friend's agent, the list, leaving and returning, and the same
  against the build before. Facing has **not** been tried in a headset: the cone (25°), the range (7 m; until 2027-01-02 it was 4 m,
  which left the friend's seat out of reach of every new body) and the places
  beside the player are reasoned from the room's size, not felt.
- In a picture that is not from a puppet's eyes, names and speech plates are turned to the camera by calling
  `puppetView.update` from `faceLabels`; a new kind of plate has to be turned there too.
- **A body is only in the room its agent is in (2027-01-02)**: see [rooms.md](rooms.md).
- **A body's place outlives the page and the bridge** (`agents/body/bodyPlaces.ts`, localStorage, per seat). It goes by
  `Talkable.home` (`convo:<session id>`, or `agent:<name>`), never by `key`: keys (`c1`…) are numbered anew.
  The page keeps what it needs to open a conversation again (`web/src/agents/host/acp/records.ts`). Puppets
  that are nobody's body are still only in page memory. Seen in headless Chromium with the legacy bridge and
  its mock agent, 2026-12-29; not on the headset.
- **Windows hang over heads (the owner's decision, 2027-01-02)**: a conversation's window over its agent, a talk's between those
  who talk (`agents/talks/panels.ts`). `PuppetView.hangPanel` gives the place and hides the speech bubble for that frame, so the
  windows are updated before `puppetView.update`. Each page turns them to its own player: `over` in `chat_window`, `turns` in `screens`.
  A kept window without `moved` hangs, also one kept by an earlier build. Seen in a headless browser, not on a headset.
- **A body owns its conversation window (2026-12-29)**: `agents/body/agentWindows.ts` ties icon, touch (`bodyTouch.ts`), the
  window (`chatWindow.ts`, `chatWindowImpl.ts`; keyed like `AgentBodies`: `c1`, `a1`, `acp`), traces and the panel to a body; `main.ts` only
  wires it. The friend's page accepts only `c1`-style or empty window keys (`CHAT_WINDOW_KEY`), so `sharedKey` maps the
  others to `''`. Icon, touch, open and close were seen in IWER (emulator), not on a headset. To place an emulated
  controller at a room point, solve the tracking-to-room transform
  from `windows.tips` in the diag.
- **A session is an agent of the room from its first tool call, not from connecting (2026-12-29, now `web/src/agents/host/mcp/sessions.ts`,
  docs/EMBODIED-AGENTS.md §3c).** Read from the code: a client such as Claude Code keeps a `GET` stream to `/mcp`
  open for as long as it runs, so a session that only connected counted as heard from, was never `silent`, and stood
  in the room as "Agent N", "working". Do not list a session at `initialize` again. A test that expects an agent in
  the list has to call a tool first.
- **How a task stands is said, not guessed**: `agent_set_task` sets `AgentInfo.task`, and the page goes by it before
  `listening` and `silent`. The bridge knows nothing of the program the task's agent runs in; what its window shows
  is what was said through `agent_set_task`. Not seen in a headset.
- **Who may speak is decided in `maySay` (`sessions.ts`) and nowhere else (2026-12-29, the owner's rule: only the agent that
  leads speaks unasked, a task speaks when spoken to).** It applies only while a session has called `agent_set_lead`;
  without one, nothing is restricted, which is what keeps the lobby's own agent and a single agent in a
  `chat_next` loop as they were. Do not add another tool that shows or says something for an agent
  without asking it. A request said to a task carries `at`, and `handOverLate` moves
  it to the leads after a while with `for_task`.
- **Leads are a set (2026-12-29), and the hosted agent is one of them whenever a session leads.** It has no
  `agent_set_lead`, so `led()` is never true for it. What is handed over goes to it through `handOver` of the hosted
  control (`web/src/agents/host/hosts.ts`; a prompt with a note naming whose puppet was addressed),
  and only without a hosted agent into the queue, addressed to nobody with `for_task`, where leads alone take it.
  A lead's own untaken speech is handed over only if it never called `chat_next`
  (`asked`) and another lead takes requests. Tested in `mcp/leads.test.ts`; not seen in a headset.


## Whether a puppet is speaking (2026-12-31)

`state` follows the agent's turn only (`agentBodies.ts`: `working`, `asking`, else `idle`), and an answer is spoken
after the turn ends, so a body reads `idle` while it speaks (read from the code, not watched in a headset). Scripts
and agents get `speaking` and `voice` (`silent`, `queued`, `speaking`, `paused`) beside it, and the event
`puppet_voice`: `web/src/world/puppets/puppetSpeech.ts`, fed by `agentVoices.aloud` (words taken), the page's sound
(`AgentVoice.soundOf`), the muted `speak` op (length from the WAV header) and the friend's `world_voice_state`.
Unit tests only so far: not heard with a real voice engine, and not tried between two pages.

- **One body per agent across a reload (2026-12-31).** Three things made extra bodies, all in the page:
  (1) a tool call from a hosted agent's MCP session (it has a `tag`) that arrived before its conversation was back
  in the room was admitted as a guest, "Agent N", with a body that stayed; such a session is never a guest now, its
  call waits (`OWN_WAIT_MS`, `mcp/roomMcp.ts`) and is then refused. (2) Leaving the page closed every MCP session
  in the hub, so a thread's puppet was re-keyed and a plain agent's name was dropped, and the session that went on
  in the bridge came back as a second "Agent N"; the page no longer ends sessions when it leaves or when the bridge
  names them again, and keeps names by session (`agent_names` in the prefs). (3) A body taken away on purpose
  (`puppet_remove`, Put away on its window) was remembered only by that page; it is kept by `home` now
  (`bodyPlaces.ts`, `setAway`). Taking a persona's body away does not put the persona away: its conversation stays
  open, and Put away in Personas is what ends it.
- **Both players hear a line, together** (the owner, 2027-01-01: never out of step, never for one alone unless one has
  voices muted). The page whose agent speaks waits for the friend's page to have the sound, then begins both
  (`voiceCue.ts`, `world_voice_ready`/`world_voice_start`/`world_voice_echo`, optional messages without a new protocol
  number). Sound over 2 MiB, about 22 s at 48 kHz, was once silently kept from the friend: it is cut in pauses now
  (`speech/cutWav.ts`). An answer after several `chat_say` lines is spoken unless it repeats them (`repeats` in
  `hosts.ts`). The word to begin names a moment by the friend's clock (`WordTime`), and no voice piece is handed over
  while 64 KB wait on the `world` channel: on a slow line that word otherwise waited behind the next voice, and the
  friend heard the line over a second late (seen 2027-01-02, two pages over 1 MB/s). Measured in two headless pages on one machine (`scripts/check-voices-together.mjs`): within 60 ms, with
  frames of 140 ms. Not on two computers, in a headset, or with a real voice server.

## Personas that talk to each other (2027-01-02)

`conversation_start` and `conversation_say` (docs/PERSONAS.md §7). Why the call waits for the answer: with one turn per
line (the first version, `persona_say`), agents wrote "I told Carl and wait for him" after every line, whatever their
instructions and own notes said, and the page read it aloud. Traps: many agent programs give up on a tool after 60 s, so
a call ends after `CALL_MS` and is made again. A line bypasses the wake hub (its 6 a minute would cut a conversation
off) and has a limit of its own, `MAX_UNATTENDED`. The listener gets the words when the speaker begins to speak, so its
thinking overlaps the speech; the next speaker waits for silence in `persona_listen`, which relies on
`roomVoices.voiceOf`. The page on which a conversation began shows its panel to both; the other page only has it in its
menus. A page that draws nothing moves nobody, so the walk is waited for 13 s at most. `visit.ts` and the panels are
loaded on demand: the entry chunk is near its 200 KiB.

Speech with a pause in it arrives as two requests ("go to Carl and compliment him", 3 s later "initiate a conversation
with him"). While a request waited for the turn to end, a real persona held its conversation twice (2027-01-02), so a
player's words stop the turn now. What `claude-agent-acp` 0.120.1 sends its model after `session/cancel`, seen with a
pretend model: the stopped request, what it had written, "[Request interrupted by user]" and the new request, also when
it is stopped before the first model call. The owner wants causes fixed, and no check that refuses a repeat.

Real personas (Haiku, low effort) set `end: true` after 3 to 5 lines, often on a question, and then began another
conversation to go on (2027-01-02). The player took that for a limit. So one `end` is an offer, `Talk.leaving`, and the
second ends it; to the friend's page it goes as `closing`, which a page from before takes as an ordinary line.
A third persona that speaks to one in a conversation waits in a queue (`hold` in personaTalk.ts). The "hang on" is said by
the page, not the agent: a call that waits cannot take another line. To the friend's page it is a `tell` with `hold`; a
page from before takes it as the answer and may answer to it, which is added to the line that waits. Conversations of
more than two (`invite`, personaTalkState.ts): one has the word at a time, so nobody is woken for each line of the others.
The page of whoever has the word passes it on when that one is silent, leaves or is stopped.