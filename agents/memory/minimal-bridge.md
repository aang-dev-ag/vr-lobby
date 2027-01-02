# Minimal Bridge (2026-12-29)

`minimal-bridge/` is the lobby's only bridge, and it only forwards; the page's link to it is `web/src/minimalBridge/`, and the product logic is in `web/src/agents/`, `persona/`, `agentUi/` and `speech/`.
The legacy `bridge/` it replaced was removed on 2026-12-30. Plan
and reasons: [docs/MINIMAL-BRIDGE-PLAN.md](../../docs/MINIMAL-BRIDGE-PLAN.md), wire:
[protocol/minimal-bridge-v1.md](../../protocol/minimal-bridge-v1.md). Unless a point says otherwise, it is taken from
the plan's audit of the legacy bridge and its research, not measured on this code.

## State (2026-12-29)

- Waves 0 to 3 are in: the protocol and workspace (F0), and in `web/src/minimalBridge/` transport, federation and
  storage (W1), the MCP server and room tools (W2), the ACP client (W3), the agent's panel (W4), speech, voice
  commands and link reader (W5), personas and video (W6), and the adapter that makes them one `AgentLink` (I2:
  `adapter.ts`, `hosts.ts`, `pageOps.ts`, `bridgeConfigView.ts`, `personaStage.ts`, `lobbyCommands.ts`).
  `web/src/agents/bridgeLink.ts` loads them at the first `connect`, with a dynamic `import()`: there is no other
  client and no routing by URL.
- Run end to end with `web/scripts/check-minimal-bridge-e2e.mjs` (2026-12-30, Windows 11, headless Chromium: passed;
  set `CHROME`, and `MINIMAL_BRIDGE_BIN` or `CARGO_TARGET_DIR`). Seen there before the Assistant came by itself: what was typed or said into an empty
  room was listed and nobody took it (the hub queues it for whichever guest asks first; the "Nobody is in the room to
  hear you" notice in `hosts.ts` is not reached, as `control()` is null without a hosted agent). That still holds
  for everything that is not the owner's own words (the friend, a window's text, a wake): only those call the
  Assistant (`assistant/summon.ts`). Words the link queues while the adapter chunk still loads are sent later
  without the own-words mark, so they call nobody. No headset.
- Answers are spoken sentence by sentence while they are written (`web/src/agents/host/replyVoice.ts`, 2027-01-02, no
  real voice server tried). Said once whole instead: greetings, turns in which personas talk to each other, and a turn
  the page was reloaded in. Every voice goes through one queue (`web/src/speech/ttsClient.ts`), also a persona's own.
- Not carried over from the legacy bridge: there is no `puppet_voice`, on purpose ([AGENT-LAYERS.md](../../docs/AGENT-LAYERS.md): a voice is a persona's or
  the player's; `voice_set` is the one exception, an agent's own choice for as long as the page lasts); personas are offered no MCP tools (the manifest does not say which endpoint
  speaks MCP).

## T3 Code (2026-12-30, T3 Code 0.1.19-nightly.20261229)

- `/mcp` takes only a token whose subject is `mcp-client`: a plain `t3 auth session issue` token gets 401 (tried).
  Its OAuth has `authorization_code` only, no refresh, 30 days (read in its server code). `--subject mcp-client` on the
  CLI works, and such a token with `orchestration:read` is refused a write with `capability_denied` (tried, through a
  Minimal Bridge and the page's watcher). The bridge drops an `authorization` header of the page's, so the token is the endpoint's `secret_ref`.
- A thread is writable by a token only within the token's access. `session issue` gives approval-required, so a
  full-access thread answers `runtime_mode_escalation_denied` (tried 2026-12-30). Full access comes only from the
  approval on T3's own page (`scripts/t3-lobby-token.mjs`), which is the user's to give: do not mint it another way.
- `t3_thread_read` gives `thread.status`, `latestRunId`, `activeRunId` and `pendingRequestCount`; `t3_thread_list`
  has no `pendingRequestCount`.
- `about()` for a conversation's first prompt runs before the persona host knows it: ask `acp.instanceOf(convo).id`
  (persona id, or `plain:<agent>`), not `personas.of`.

## Video sidecar (2026-12-29)

- `cargo bundle` (`crates/xtask`) puts the bridge and `vr-lobby-moonlight` in `target/bundle`; the bridge runs the
  sidecar beside it unless `features.video.executable` names another. Install both from one bundle.
- A Sunshine or Apollo host on Windows presses all characters of a text packet before releasing any (read in Apollo's
  source), so the sidecar sends one character a packet.

## Tray (2026-12-30)

- `minimal-bridge-tray/` runs `serve --exit-with-stdin` and updates with `crates/updater`. No macOS releases, so Update Now fails on a Mac. Menu clicks were not tried by hand,
  and nothing was run on Windows.

## Page

- An HTTPS page may use `ws://127.0.0.1` but not `ws://` or `http://` to another LAN or tailnet host. Reach such a host
  over `wss://` with a trusted certificate, or through a `ws`/`http` endpoint of the local bridge.
- `index-*.js` has a 200 KiB gzip ceiling (`web/perf-budgets.json`): everything in `src/minimalBridge/`, `src/speech/` and the `host/` folders is behind a
  dynamic `import()`.
- Audio resampling, WAV encoding, pause detection and HTML-to-Markdown go in Workers or AudioWorklets (1.5 ms of page
  work a frame).
- A persona names agents and voices by ids of letters, digits, - and _, at most 24 (`persona/messages.ts`), and drops
  an offer that does not fit without a word. Offers through a second bridge are `mac-bridge/opencode`, so they go
  through `offerId` (`personaStage.ts`). Found by the player 2026-12-29: tests used plain ids only.
- History, panels, behaviors, pictures, approvals and instance notes (`memories`) go in IndexedDB (`vr-lobby.minimal-bridge.v1`): `localStorage`
  has about 5 MiB for the whole origin and `savedGames.ts` already uses it.

- The Assistant's pick (2026-12-30): its agent, model and effort are `prefs.agent`, `prefs.model` and `prefs.effort`,
  the fields the agent in use always had, so a page one version back reads the agent and ignores the rest.
  `selectProvider` drops model and effort when the agent changes. A model that is kept counts as offered while the
  agent lists none (`offerCatalog.ts` fallback), so it is checked against the offers before it is kept. The
  Assistant's instructions are in its version: changing `ASSISTANT_INSTRUCTIONS` asks every owner again and leaves
  their Assistant unrestored after a reload ("Needs your OK"), so reword it only for a reason.
- The entry chunk had about 300 bytes left (2026-12-30). A window of the Personas panel that is rarely opened is
  fetched when opened: `loadAssistantPage` in `persona/view.ts`, which the controller calls and then draws again.
- The friend's behaviors (2026-12-31): `behaviors.ts` asks for them through `agents/friendBehaviors.ts`, a door in the
  main bundle that loads `mcp/behaviorExchange.ts` with the first question; that opens the storage itself, so a page
  with no bridge connected answers too. Unit tests only, not two real browsers.
- The games folder (2026-12-31, `games/folderReader.ts`): the first user of `fs.list`, which needs a version 3 connection. A failure that
  is not a `WorldError` means the bridge did not answer, and what was read before stays; only the bridge's fixed text "not a folder
  in the allowed folders" counts as "there is no such folder" (keep it). Relative paths with `/` are found under a root on
  Windows too (tried with Rust's `canonicalize` and `join`, the calls `file_read.rs` makes). Unit tests with a stand-in only.
- `rules_load` runs unasked, but with a `path` it reads a file, so `permissions.ts` asks. OpenCode is given its
  permissions by tool name alone (`launch.ts`), so there it runs unasked, within the bridge's `roots`.

- Coming back after a reload (2026-12-30): the page asks for each instance again (`persona.start`, `quiet`) once the
  link is up; the record's `standing` says who was in the room, `acp/comeback.ts` puts the one in front back and holds
  what is said until it is there. Traps: `beforeunload` disposes everything, so nothing on that path may put an
  instance away, and a storage write that is chained behind another is lost (ask for it at once). `exec.list` answers
  come out of order.

- Servers that run only while used (2026-12-30, `endpointServers.ts`): a `stdio-bytes` executable with an endpoint's
  id is that endpoint's program. The page starts it when the bridge answers "could not connect to the endpoint" (a
  fixed text of the bridge's: keep it), ends it after 5 unused minutes, and takes it up again after a reload
  (`exec.list`, `exec.attach`). No bridge change: it was at 7,811 of 7,850 lines. Tried with the page's code in Node
  against bridge 0.1.4 and a copy of `glados-wyoming` on Windows 11: 0.5 s from start to answer; a connect to a port
  nothing listens on takes Windows 2 s, so it is skipped where the page knows the program is stopped. Not seen in a
  headset; Piper and an `http` engine not tried. The speech hosts get `servers.transport`; the offer catalog keeps the
  plain one, so that listing voices starts nothing.

## Bridge

- A reload must not kill a running agent turn: `stdio-lines` processes outlive the socket for a grace time and are
  taken up with `exec.attach`.
- Windows: npm's programs are `.cmd` files. Look them up along `PATH` with `PATHEXT`, never in the working directory
  (the agent can write there), and do not go through `cmd /c`.
- Killing a parent leaves grandchildren (`npx`, `node`, the agent): a Job Object with `KILL_ON_JOB_CLOSE` on Windows,
  a process group on Unix. The bridge's plan records a 4 to 16 ms reap on Windows 11.
- `str0m` ICE-lite must listen on every local IPv4 address, not only `127.0.0.1`: Chrome with microphone permission
  probes from the LAN adapter's address, and Windows drops that to loopback. Accept only packets from this machine.
- Unix socket paths are limited to about 100 bytes: bind the sidecar's in a short temporary folder.

## Size and genericness (2026-12-30)

- The user wants the bridge (and the PC helper) generic, so that later features are web updates only: forward a
  device or program whole (any key, any pointer button, bytes, datagrams), not the one use the page has today.
- Approved by the user on 2026-12-30: the total ceiling of `crates/vr-lobby-minimal-bridge/src/` goes from 6,500 to at
  most 8,000 code lines for that work (set to 7,750, then raised to 7,850 on 2026-12-30 for bounded/deduplicated
  endpoint secret reads). The 500-line cap per file stands.
- Not yet tried against a real Sunshine host, real Windows (helper) or a headset: sound, touch, gamepads, `pty` on
  Windows, AV1/H.265.
- A release archive's `FILES` lists what the tray installs, so a release may add a file. A tray older than that
  installs the known names only.
- "Screen sound" (2026-12-30; rules of 2026-12-31), `docs/SCREEN-AUDIO-ARCHITECTURE.md` §5. A host captures the
  Windows default device, which is the headset the lobby plays on (seen in Apollo 0.4.6's log on the owner's PC,
  `audio_sink` and `virtual_sink` empty), so a PC's screen sound holds the lobby. The owner had a feedback loop with
  both sharing, and decided: rules in the page, no capture that leaves the browser out for now, never mute the tab.
  The rules (`web/src/audio/pcSound.ts`, `screenSounds.ts`): a page either sends its PC's sound or plays the
  friend's PC sound, never both (who: `pc_sound` claims in `screens`, last explicit choice, host on a tie); one sound
  per PC; the page that is not heard turns the arriving PC sound down to a tenth while its own lobby plays a voice
  or a short sound that the other's plays too (own talk by `TalkFade`, an agent voice that plays now, a single
  world sound, chime, announcer), plus a tail from the connection's statistics, for 10 s at most. The sender does
  not cut, except for a friend whose page is older.
- **Never count what goes on and on as "the room sounds", and never silence fully.** The first build did both
  (any microphone level over a low mark, looping world sounds, window videos, `here` screens; gain 0), and on the
  owner's setup neither player heard the other's PC at all (2026-12-31): in a real room one of those is always
  on. Loops and videos heard twice are accepted. To tell why a PC is not heard, read `screens.pc_sound_detail`
  (Settings > Sound, `settings_get`): holder, sent and received level and bytes, what turns it down, both builds;
  each page tells the other in `pc_sound.heard` whether it hears it.
- A sound section of the peer connection is never closed again: its track is taken out and put back
  (`screenChannel.ts` `syncSound`). Do not go back to `direction = 'inactive'` and a renegotiation for sound on/off.
- A new source of lobby sound that both pages play has to say so (`web/src/ui/roomPlaying.ts`, `roomPlays` or
  `roomPlaysWhile`), or the friend of a sharer hears it twice.
- Checked in headless Chromium only (`scripts/check-screen-sound.mjs`: marker tones for each PC, each voice and a
  room sound, 30 s with one sharer and with both, take-overs without a lost frame, the build before on the other
  side). Not with a real Sunshine or Apollo host or a headset: the 450 ms allowed for the capture path
  (`CAPTURE_MS`) is an estimate; the checklist is in `docs/SCREEN-AUDIO-ARCHITECTURE.md` §6a.

## Dependencies (seen with `cargo deny check`, 2026-12-29)

- The `keyring` crate's Linux default (`zbus`) builds `toml_edit`, which is banned. The bridge uses `keyring-core` with
  the Apple, Windows and Linux kernel-keyring stores. The Linux one does not survive a reboot.
- `deny.toml` is not to be loosened; `scripts/check-minimal-bridge.mjs` refuses wrappers, skips and exceptions.

## Traps found while building it (seen in the code and its tests)

- `keyring-core`'s Linux kernel-keyring store does not survive a reboot: a secret has to be set again.
- `file_read` (R4) expands `~` itself, in the path asked for and in `roots`, looks for a relative path below each root, and refuses, with one answer, a missing file and one outside the roots. The page does not know the home
  folder or an agent's `cwd`, so a relative path in a link, meant from there, cannot be read.
- A video socket frame starts with a 9-byte header (protocol §7); do not feed it to a decoder whole.
- The panel's guide is `panel_help` with `name: "guide"`. There is no `ui_get_guide` or `ui_put_widget`, and prompts
  must not name them.
- A conversation's key (`c<n>`) is never given twice (`prefs.conversations`): chat lines, the panel, pictures and the
  body's place are filed under it, and a reopened conversation keeps it. Records with `persona` are persona instances:
  `Records.of` leaves them out, so they are not listed or opened as the agent's own.
- `persona.*` frames between the page and its own persona host carry instance fields the legacy protocol lacks
  (`web/src/persona/instances.ts`); the types in `agents/linkFrames.ts` are kept by hand since 2026-12-30.
  `put_away` in `persona.state` is how the window knows of instances.
- Moving another agent's body needs the owner's yes (`moveGate.ts`, `AGENT-LAYERS.md` §5). A new tool that moves a
  puppet sets `moves: true` in its `run`; a new script op that does goes into `MOVING` (`agents/body/agentBodies.ts`). A rule
  set's owner is `RuleSet.by`, taken from the `by`/`convo` of `rules_load`: whoever loads one for an agent passes both.
- `sessions.can` false makes the page (`frontOf`, `talkables`) treat the hosted agent as one without conversations and
  give the agent program itself a body. Keep it true under `personasOnly` (2026-12-30, seen with `debug_get`: a
  lone persona's agent that was still starting left a second puppet for the 8 s grace).
- The `prefs` store is one record with several writers. Change it only with `updatePrefs` (`storage.ts`), which reads,
  changes and writes in turn; writing a cached copy back loses the others' fields.
- `federation.dispose()` removes the remotes only: whoever made the primary transport disposes it.
- After another tab upgrades the database (`versionchange`), the storage stays closed and every call rejects.
- The hosted agent's MCP sessions are known by `?tag=`; one without a tag is an outside agent and gets no `panel_*`.
- **The in-page hub keeps the legacy hub's rules for agents (2026-12-29, `web/src/agents/host/mcp/sessions.ts`).** A
  session is listed, and so gets a puppet, only from its first tool call (`hub.caller`); `agent_set_task` and
  `agent_set_lead` are there with the same answers, several sessions can lead, and the hosted agent leads with them
  (`HostedControl.handOver` in `hosts.ts`, its note in `acp/prompts.ts`). Not ported: a session whose stream closed
  leaving after 20 s, as the page is not told about streams, only `mcp.session_close`. Tested in
  `mcp/leads.test.ts`; not seen in a headset.

## Looking into the running page (`debug_get`, 2026-12-30)

- A coding agent on a computer of either bridge adds `http://127.0.0.1:47815/mcp` (Streamable HTTP, no token, no
  `?tag=`), or `vr-lobby-minimal-bridge mcp-stdio --url http://127.0.0.1:47815/mcp`. On the computer of a further
  bridge it reaches the page through the forwarding one, while the page is connected (tried 2026-12-30: `initialize`
  and `tools/list` were answered by the page).
- Call `debug_get`: it changes nothing and makes no puppet, which most other tools do. Then `since: <next>` for what
  came after. The log is the page's memory (300 events, `web/src/diag/debugLog.ts`): a reload or live update empties
  it, so read it before reloading.
- Record new events with `debugEvent`, on changes only, and nothing that was said or written, or opens something.

## Screen sound "from the screen" (2026-12-30, removed 2026-12-31)

- With `mute_host_audio`, Apollo makes "Steam Streaming Speakers" the Windows default for as long as the stream runs.
  The owner then heard nothing at all, the friend's voice included (seen: Apollo's log and the Windows default).
- The mode, its `?screen-sound=room` switch and `lobbyOutput.ts` are removed from the page. The page never sends
  `mute_host_audio` and never calls `setSinkId`: nothing may change a Windows audio device. The bridge and the
  sidecar still accept the flag. Do not bring it back without the owner asking.
- Agents not heard: look first at Room, Persona voices (`vr-lobby.agentVoices` in `localStorage`, off until the player
  turns it on). The page now leaves a "Lobby:" line in the conversation when a line is muted, has no voice or fails.


## Settings hold at once (2026-12-31, owner's request; rules in `docs/CONFIG.md`)

- There is no "reload". The old button only connected the socket again, which started every stream and agent link
  anew and so happened to apply everything; the bridge itself reads `config.toml` only as it starts.
- `savePrefs` in `adapter.ts` is the one place a preference changes: it tells `video.prefsChanged`. Speech, voices and
  offers read `prefs()` each time. A new preference that something running depends on is told there too.
- A forwarded screen's sound is asked of the bridge whenever it can send it (`audio: true`), on or off: the sidecar
  negotiates sound with the host either way (`sidecars/moonlight/src/main.rs`), the flag only forwards it. The
  setting decides whether the picture carries `audio`. Do not go back to asking only when on: turning it on would
  need a new stream.
- A stream asked for anew (`restart` in `videoAdapter.ts`) keeps its picture in `state.pictures` until the new track
  comes, so the screen keeps its id, place and video section to the friend (`replaceTrack`, no negotiation). The
  sound's section is renegotiated once when sound goes and once when it comes (`net/screenChannel.ts`, unchanged).
- Model and effort chosen during a turn wait in `AcpSession.setConfig` and are asked for at the turn's end.
- Checked with unit tests only: not with a real Sunshine or Apollo host, two machines or a headset.

## Permission modes of a hosted agent (2026-12-31)

- One control, one name: **Permissions**. Nothing in the code is called auto-approve any more but what reads old
  records: `prefs.auto_approve` and `StoredApproval.auto_approve` (on counts as the mode `auto`, where the agent has
  one), and the constant `auto_approve: false` in `personaDigest`, which keeps every approval given before standing. A
  recipe has no such field: `readPersona` drops it. `putAway === null` in the persona views means "no state from the
  bridge yet", not an older bridge.

- The page answers no permission question for the player any more (it used to answer `allow_once` while Auto-approve
  was on). The owner picks one of the agent's own modes (`web/src/agents/host/acp/modeChoice.ts`, kept per agent in
  `prefs.permission_modes`, per persona on the owner's approval as `mode`), and `session.ts` keeps the session in it:
  default asking; a mode the agent does not offer, refuses or leaves is put back to asking, with a note on the panel.
- Read in `@agentclientprotocol/claude-agent-acp` 0.120.1 (SDK 0.3.355, Claude Code 2.1.355), not tried with a real
  session: modes are `default` ("Manual"), `acceptEdits`, `plan` always; `auto` unless settings say
  `disableAutoMode: "disable"` (top level or under `permissions`); `bypassPermissions` only without
  `permissions.disableBypassPermissionsMode: "disable"`, without `allowDangerouslySkipPermissions: false` in the
  session's `_meta.claudeCode.options`, and not as root. Decided once, at session creation. `dontAsk` is never offered.
- So `sandbox.ts` no longer sets `disableAutoMode`, and keeps `defaultMode: "default"`: without it a session would
  start in `auto`. Both bypass locks stay; the picker lists what the agent offers, so bypass does not appear.
- `set_mode auto` on a model without auto support lands in `acceptEdits` (the adapter's fallback) and says so with
  `current_mode_update`. The page treats landing elsewhere as refused and goes back to asking.
- The old switch is gone from the panel too (2026-12-31, with the legacy bridge): `acp.agent` always has `permissions`.
