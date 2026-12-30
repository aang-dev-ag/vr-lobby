# vr-lobby-bridge protocol v2

What goes between a lobby client and [`vr-lobby-bridge`](../bridge/README.md). Normative for behaviour;
the shape of every frame is generated from the Rust types in
[`bridge/crates/bridge-proto`](../bridge/crates/bridge-proto/src) into
[`bridge-v2.schema.json`](bridge-v2.schema.json) and [`web/src/world/bridgeV2.ts`](../web/src/world/bridgeV2.ts).
There is no compatibility with the deprecated, removed JavaScript/Node bridge's protocol.

Nothing here goes to the friend. World data (entities, patches, physics, assets, rule sets) is
described by [world.md](world.md) and the panel an agent writes by [agent-ui.md](agent-ui.md); the
bridge passes world data through without looking inside.

## 1. Addresses

A VR node listens on `127.0.0.1:47810`.

| Address | For | What |
|---|---|---|
| `WS /v2/page` | the lobby client | JSON text frames, §3 |
| `WS /v1/listen` | the lobby client | speech to text, §5 |
| `WS /v2/video/ws?source=<id>` | the lobby client | pictures to decode itself, §6 |
| `/mcp` | agents on this computer | MCP (streamable HTTP) |
| `POST /v1/audio/transcriptions` | programs | OpenAI-style upload, `{ "text": … }` back |
| `POST /v2/world/op/{op}`, `POST /v2/asset` | scripts | one world op, one asset |
| `GET /v2/video`, `POST /v2/video/{id}/{start\|stop}` | the command line | the video sources |

## 2. Who may connect

The pairing token is 32 random bytes in base64url. `vr-lobby-bridge pair` prints it in a link,
`<lobby page>#agent=<ws address of /v2/page with ?token=>`; a client takes the token out of the
address before it connects.

- A WebSocket sends it as the subprotocols `token, <token>` (the server answers with `token`), or
  in an `Authorization: Bearer <token>` header. `?token=` is read too, for clients that can do
  neither.
- A browser must have an `Origin` the node is configured with and a loopback `Host`. A client
  without an `Origin` needs `node.allow_native_client`, and is refused with HTTP 401 before the
  upgrade when its token is wrong.
- A page with a wrong token is let through the handshake and closed with 4401, because a browser
  cannot see why a handshake failed.
- `/mcp`, `/v2/world` and `/v2/asset` refuse any request with an `Origin` or a `Host` other than
  loopback. `/v2/world` and `/v2/asset` also need the token.

| Close code | Meaning | The client then |
|---|---|---|
| 4400 | no `sys.hello` of protocol 2 within 10 s | stops: it is the wrong program |
| 4401 | wrong token | asks to be paired again |
| 4409 | another lobby client connected | stops, or the two would take turns for ever |
| any other | | connects again, waiting longer each time |

## 3. `/v2/page`

Every frame is a JSON object with a `type` of the form `domain.name`. A frame is at most 8 MiB. One
client is connected at a time; a new one replaces it.

The client sends `sys.hello { protocol_version: 2, client_kind: "web" | "frame", capabilities,
client_version? }` first. The bridge answers `sys.welcome { protocol_version, server_version,
capabilities }`, then `acp.agents`, `acp.chat_history`, the hosted agent's frames if it has one
(`acp.providers`, `acp.agent`, `ui.change`, `ui.panel`, `acp.sessions`) and, if there is a video
source, `video.sources`.

Capabilities of the bridge: `mcp_ui_tools`, `streaming_stt` (speech is set up), `hosted_agent`,
`video_webrtc`, `video_webcodecs` (there is a video source), `request_picture` (a request may carry a picture),
`request_pictures` (or several),
`personas` (the `persona.*` frames),
`settings` (the page may see and change the configuration),
`links` (the bridge fetches web/local links for reader panels and opens `http(s)` links in the desktop browser);
`convo_control` (`acp.cancel` accepts `key` and `pause`, `acp.restart` accepts `key`, and `acp.resume` is supported);
`script_approval` (the bridge asks its player about a script with `script.prompt`, [§3.2](#32-the-question-about-a-script));
`agent_tasks` (`acp.agents` lists only the sessions that have named themselves or used a tool, and an agent may have
`task { status: "working" | "finished", thread? }`, which it or the agent that started it said with `lobby_task`);
`puppet_voices` (the `voice.*` frames, with which the player chooses a puppet's voice on the page, [§3.3](#33-a-puppets-voice)).
Unknown names are ignored.

`agent_tasks` was added on 2026-12-29 without a new number: it changes which agents are listed and adds an optional
field, and no frame. A page from before reads the list as it always did and ignores `task`; a page that knows it
reads `task` where it is there, so with a bridge from before it shows every session that connected, as that bridge
lists them.

Who may speak (`lobby_lead`, 2026-12-29; several sessions and the hosted agent can lead at once) is between the
bridge and its agents only: no frame and no field of this protocol changed for it. A request said to a task's puppet is the same `acp.request` with `to` as before, and a
`lobby_say` that is refused sends the page nothing.

A frame the bridge cannot use is answered with `sys.error { code, message }`; the connection stays.

### Bridge → client

| `type` | What |
|---|---|
| `sys.welcome`, `sys.error` | above |
| `sys.op { id, op, args }` | do something and answer with `sys.result` of the same `id` |
| `sys.settings { facts, settings, problem? }` | the configuration, [§3.1](#31-settings) |
| `acp.agents { count, agents }` | the agent sessions that have shown themselves, and whenever one changes |
| `acp.chat_history { messages }` | the conversation so far |
| `acp.convo_message { message }` | a new line, or one that changed (same `id`) |
| `acp.convo_reply { convo, agent, text }` | a turn of the hosted agent ended with an answer, which is in the chat |
| `acp.providers`, `acp.agent`, `acp.reply`, `acp.sessions` | the hosted agent, [agent-ui.md §7](agent-ui.md) |
| `ui.change`, `ui.panel` | its panel, [agent-ui.md](agent-ui.md) |
| `video.sources`, `video.offer`, `video.state` | §6 |
| `link.result { id, ok, kind?, title?, final_url?, body?, truncated?, error? }` | answer to `link.fetch` (`kind`: `markdown`, `html`, `text`, `video`, `image`) |
| `persona.offers`, `persona.state`, `persona.prompt`, `persona.borrow`, `persona.lent`, `persona.notice` | personas, [PERSONAS.md §6](../docs/PERSONAS.md#6-page-to-bridge) |
| `script.prompt { prompt? }` | ask the player whether a script may run; none: no script waits, [§3.2](#32-the-question-about-a-script) |
| `voice.state { state }`, `voice.sound { sound }` | the voices and who has which; the sample that was asked for, [§3.3](#33-a-puppets-voice) |

`op` is one of `spawn`, `update`, `remove`, `clear`, `get`, `set_physics`, `room_caption`,
`asset_put`, `asset_list`, `play_sound`, `screenshot`, `rules_load`, `rules_unload`, `rules_list`,
`window_help`, `window_show`, `window_patch`, `window_close`, `window_list`, `world_build`,
`ui_screenshot`, `speak`, and the puppet ops `puppet_list`, `puppet_spawn`, `puppet_move`, `puppet_look`,
`puppet_remove`, `puppet_grab`, `puppet_release`, `puppet_throw`, `puppet_reach`, `puppet_catch` and
`puppet_sense`. `room_caption { text, agent, convo? }` shows words to both players. `speak { audio_b64, mime, agent,
convo? }` plays what an agent just said from where its body is. The puppet ops move heads in the room
([world.md §8](world.md#puppets)). Where no puppet is named the caller's own body is meant, and two arguments say
whose that is, in theirs and in `screenshot`'s: `by`, the id of the agent that calls, and for the hosted agent
`convo`, its conversation. `by` was added on 2026-12-28 without a new protocol number, as neither end needs it: a
page from before does not look at it, and a page that gets none (an older bridge) takes the only agent that
connected by itself, or else the one its player last talked to.

The `window_*` ops and `world_build` were added on 2026-12-29, also without a new number: a page from before
answers each with an error saying that it does not know it and may need a reload. `window_show` carries `by`, so
that what the player presses in the window is sent to that agent. What these ops take is in
[COMMON-UI.md](../docs/COMMON-UI.md); the language of `code` is described by the page itself (`window_help`,
`world_build` without `code`), so it is never newer than the page that reads it.

The client has 5 s to answer an op, 30 s for `asset_put` and 15 s for `puppet_move`,
`puppet_grab` and `puppet_release`, which answer when the puppet has got there. An agent is told `timeout` after that, and
that the op may still be carried out.

### Client → bridge

| `type` | What |
|---|---|
| `sys.hello` | above |
| `sys.result { id, ok, result?, error? }` | the answer to a `sys.op`; `error` is `{ code, message }` |
| `sys.settings_get`, `sys.settings_set { key, value }`, `sys.reload` | the configuration, [§3.1](#31-settings) |
| `world.notice { change }` | something that happened in the world, [world.md](world.md) |
| `acp.request { request }` | something the player typed or said |
| `acp.wake { wake }` | a rule set asks an agent to take a turn (`world.wake`): `{ text, rules, peer_id, at_ms, convo?, to? }`. The agent is told it is not the player's; the chat line and `lobby_next_request` carry `rules`. `peer_id` is that of the player who last acted in the set, else the page's own |
| `acp.cancel`, `acp.restart`, `acp.resume`, `acp.permission_answer`, `acp.auto_approve`, `acp.session_browse`, `acp.session_open`, `acp.session_archive`, `acp.session_desktop`, `acp.provider_select`, `acp.config` | the hosted agent, [agent-ui.md §7](agent-ui.md) |
| `ui.input`, `ui.change_action` | the panel, [agent-ui.md](agent-ui.md) |
| `video.start`, `video.stop`, `video.answer`, `video.keyframe`, `video.pointer`, `video.keyboard` | §6 |
| `link.fetch { id, url, allow_local? }`, `link.open { url }` | sent only to a bridge that advertises `links`; older pages ignore `links` |
| `persona.people`, `persona.ask`, `persona.answer`, `persona.revoke`, `persona.start`, `persona.stop`, `persona.say`, `persona.lend`, `persona.borrowed` | [PERSONAS.md §6](../docs/PERSONAS.md#6-page-to-bridge) |
| `script.answer { answer }` | the player pressed a button of the question about a script, [§3.2](#32-the-question-about-a-script) |
| `voice.get`, `voice.set { puppet, voice? }`, `voice.sample { id, voice? }` | the player's choice of a puppet's voice, [§3.3](#33-a-puppets-voice) |

The `persona.*` frames were added on 2026-12-29 without a new number: each end sends them only to one that named
`personas` in its capabilities (the page in `sys.hello`, the bridge in `sys.welcome`).

`acp.resume`, `key`/`pause` on `acp.cancel`, `key` on `acp.restart`, and `paused` on `HostedAgent` and `OpenConvo` were
added on 2026-12-29 without a new number: a page sends them only to a bridge that names `convo_control` in
`sys.welcome`, falling back to focusing the conversation and sending bare `acp.cancel`, `acp.restart`, or a
continue prompt to older bridges.

`request` is `{ text, peer_id, at_ms, pointing_at?, head?, to?, source?, picture?, more_pictures? }`. `peer_id` is that
of the player who said or pressed it, which the page sets: the friend's where they pressed a window of this player's.
This bridge does not tell its hosted agent who that was; the Minimal Bridge's page does. `text` is at most
100 000 characters. `to` is the id of one agent; without it, whichever asks first, and with a hosted
agent always that one (`acp`). `source` is `typed` or `voice`: a spoken one may be misheard, and may
as a whole be a command for the lobby itself ([agent-ui.md](agent-ui.md)).

`picture` is `{ mime: "image/jpeg", data_b64 }`, at most 2 MiB of base64: what the player saw.
The client sends it only to a bridge that says `request_picture`, since one
from before would drop it unsaid, so the protocol keeps its number. The hosted agent gets it as an
image of its prompt, another one as an image beside the result of `lobby_next_request`. The chat line
of such a request has `picture: true`. A command for the lobby uses no picture.

`more_pictures` is up to 3 further pictures of the same form, after `picture`, in the order the player
attached them. It was added on 2026-12-29 without a new number: the client sends it only to a bridge that
says `request_pictures`, and to an older one sends one picture a request.

### 3.1 Settings

A bridge with the capability `settings` answers `sys.settings_get` with
`sys.settings { facts: [{ label, value }], settings: [{ key, label, value, options: [{ value, name }] }], problem? }`.
A client that did not ask is sent one only after a change or reload, and a page from before ignores it, so the protocol
keeps its number; a bridge from before is never asked. The bridge words everything, so a client shows settings added
later.

`sys.settings_set` writes one of the offered values to `config.toml` and reads it again; any other key or value is
refused. `sys.reload` reads the file again. Both are answered with `sys.settings`, with `problem` where the file or the
change was not taken. A configured agent, and the voice of `[tts]`, can be offered to personas or taken back; each
persona still needs its owner's approval ([PERSONAS.md](../docs/PERSONAS.md)). Commands, addresses, secrets, folders,
origins, offered MCP servers, whether a screen's mouse may be used and auto-approve cannot be changed this way, and no
address, host name or folder is shown.

### 3.2 The question about a script

A script that is not sandboxed and did not come from the bridge's own computer does not run until the bridge's player
approves exactly it ([BRIDGE-EXTENSIONS.md](../docs/BRIDGE-EXTENSIONS.md#which-scripts-run)). The bridge asks through
the page:

- `script.prompt { prompt: { id, name, extension, origin, runtime, hash, waiting } }`: the one question that is up.
  `id` is 32 hex characters the bridge made at random for this question on this connection; `name` is the file
  (`extensions/<folder>/<file>`), `origin` where it came from in the bridge's words, `runtime` its language, `hash`
  the SHA-256 of its text in hex, `waiting` how many more wait behind it. The same `id` sent again is the same
  question (only `waiting` may differ). `script.prompt { prompt: null }` or no `prompt`: nothing is asked.
- `script.answer { answer: { id, hash, runtime, run } }`: the player pressed **Run it** (`run: true`) or **Do not
  run it** (`false`). `id`, `hash` and `runtime` are those of the question that was shown.

The client words and draws the question itself, in a window no agent can make, change, cover or press, and sends an
answer only from a press of the player on one of its two buttons. It sends none by itself, on a timer, or for a
question it did not show. Closing the window sends nothing; the bridge asks again on the next connection. Nothing of
the question or the answer goes to the friend.

The bridge takes an answer only over the connection it sent the question on, only once, only with the `id`, `hash`
and `runtime` it sent, for a yes no sooner than one second after the question, and only if the script is unchanged.
Any other `script.answer` is dropped without an error frame, ends the question that is up, and has it asked again
under a new `id`. After an answer the bridge sends the next question or `prompt: null`.

Added on 2026-12-29 without a new number, behind the capability `script_approval`, which each end names if it knows
the two frames: the page in `sys.hello`, the bridge in `sys.welcome`. A bridge sends `script.prompt` only to a page
that named it, so with an older page the script waits, blocked. A page listens to `script.prompt` and sends
`script.answer` only with a bridge that named it; an older bridge never asks. An older page that were sent the frame
would ignore it (it does not know the type), and an older bridge that were sent an answer would say `sys.error` and
change nothing.

### 3.3 A puppet's voice

With `[tts]`, a puppet can have a voice of its own ([bridge README](../bridge/README.md#voices)). An agent gives it
one with the `puppet_voice` tool; these frames are the same choice for the player, made in the page's Voices window.

- `voice.state { state: { available, voices, usual?, puppets, problem? } }`: `available` says whether a puppet can be
  given a voice here (there is a `[tts]` that takes a voice's name). `voices` are the names of `tts.voices`, the usual
  one first; empty where none are listed, and then any name is tried. `usual` is the voice of whoever has none of
  their own. `puppets` maps a puppet's id to its voice, for those that have one. `problem` says in words why the last
  `voice.set` was not taken. The bridge knows names only: what accent a voice has and who speaks, the page reads off
  the name ([`voices/describe.ts`](../web/src/world/voices/describe.ts)).
- `voice.get` asks for `voice.state`.
- `voice.set { puppet, voice? }` gives that puppet the voice, or without `voice` the usual one again; answered with
  `voice.state`. A name that is not one of `voices` (where there are any), or not 1 to 64 letters, digits, `-` and
  `_`, is refused in `problem` and changes nothing. The bridge does not ask whether the puppet exists: the page
  names its own puppets, and a voice goes with its puppet as before.
- `voice.sample { id, voice? }` asks for a short sentence in that voice (without `voice`, the usual one), which the
  bridge fixes itself, so that a page cannot have anything else said this way. It is answered with
  `voice.sound { sound: { id, audio_b64?, mime?, error? } }`: the sound for the page to play where it likes (it plays
  it from the puppet's head and passes it to the friend as any puppet's voice), or `error` in words. One sample is
  made at a time. One asked for meanwhile waits, and a newer one takes its place: the one that waited is answered
  with an `error`, so that presses do not pile up. An answer goes only to the connection that asked.

The bridge keeps a puppet's voice only while it runs and the puppet stands, as before. What the player chose for good
is the page's to remember and to say again with `voice.set` after a reload or a restart of the bridge.

Added on 2026-12-29 without a new number, behind the capability `puppet_voices`, which each end names if it knows
the frames: the page in `sys.hello`, the bridge in `sys.welcome`. A page sends `voice.*` only to a bridge that named
it; with an older bridge its Voices window says that the bridge has to update, and shows the voices of
`sys.settings` to read where there are any. A bridge sends `voice.state` by itself (when the page connects, when an
agent uses `puppet_voice`, when the configuration is read again) only to a page that named it, and to any page in
answer to `voice.get` and `voice.set`; an older page sends neither and is told nothing. An older bridge that were
sent a `voice.*` frame would say `sys.error` and change nothing.

## 4. Constants

In `x-constants` of the schema and as constants of `bridgeV2.ts`: the paths, the close codes,
`max_request_chars` 100 000, `max_say_chars` 500, `max_chat_messages` 1000.

## 5. `/v1/listen`: speech

Deepgram's streaming protocol. The client sends PCM16 little-endian mono at 16 kHz in binary frames
of at most 1 MiB, and `{"type":"Finalize"}` when push-to-talk is let go (`CloseStream` and
`KeepAlive` are taken too). The query may carry `language`; `encoding`, `sample_rate` and `channels`
are refused if they say anything else than the above.

The bridge sends `Results { is_final, speech_final, from_finalize, channel: { alternatives:
[{ transcript }] } }`: final results are joined, a partial replaces the partial before it, and the
one with `from_finalize` is the last of a recording. Or `Error { code, message }`.

A recording has **no length limit**. The client keeps what it recorded until the result marked
`from_finalize` arrives: after an `Error` or a lost link it sends the whole recording again on a new
connection, and drops what it had received for it. The words are then sent to the agent as an
`acp.request` with `source: "voice"`, or, where the player dictated into a text field, typed there
(on a forwarded screen with `video.keyboard`, §6).

## 6. Forwarded video

The sources of `[[video.sources]]` are listed in `video.sources` as `{ id, label, width, height,
fps, state, pointer }`, with `state` one of `idle`, `starting`, `live`, `error`.

1. The client sends `video.start { source_id }`.
2. The bridge sends `video.offer { source_id, sdp }`; the client answers `video.answer`. The bridge
   is an ICE-lite peer with one H.264 track and a candidate for each of its computer's own
   addresses. It ignores packets from anywhere else, so only a browser on the node's computer can
   watch.
3. `video.state { source_id, state, detail? }` follows the stream. `video.keyframe` asks for a
   keyframe, `video.stop` ends it.
4. While `pointer` is true, `video.pointer { source_id, action, u, v, button?, dy? }` moves the
   mouse of the computer that is shown: `action` is `move`, `down`, `up` or `scroll`; `u` and `v`
   are 0 to 1 from the picture's top left; `button` is `left` (the default), `right` or `middle`;
   `dy` is in notches of the wheel, up positive. It is taken only from the page that watches the
   source. `pointer` becomes true when the stream is live, unless the source has `control = false`
   or the host does not let the bridge use its mouse (Apollo gives each paired device its own
   permissions). The bridge lets go of held buttons when the page stops watching.
5. While a source says `keyboard`, `video.keyboard { source_id, action, text?, count? }` types on
   that computer what the player dictated: `action` is `text` (types `text`), `erase` (Backspace,
   `count` times) or `clear` (Ctrl+A, then Backspace). The bridge takes at most 2000 characters or
   presses at once and turns control characters into spaces, so nothing presses Enter. It is taken
   as `video.pointer` is, with `control = false` refusing both. A bridge from before this says no
   `keyboard` and is never sent the message, so the protocol keeps its number.

A client that would rather decode itself (WebCodecs) opens `/v2/video/ws?source=<id>` instead: a
text frame `{"type":"config","codec":…}`, then one binary frame per picture: its time in
microseconds (u64, big endian), a byte that is 1 for a keyframe, and the picture in Annex B form.
The client sends the text `keyframe` to ask for one.

There is no sound, and the picture is not passed on to friends by the bridge (the web client
re-shares it like any shared screen).

## 7. An endpoint

`vr-lobby-bridge endpoint` (port 47820) runs agents and speech for a node on another computer. The
node opens every connection, with `Authorization: Bearer <token>`; no request with an `Origin` is
taken.

| Address | What |
|---|---|
| `GET /info` | name, version, `protocol_version`, the agents, the speech-to-text and text-to-speech backends |
| `WS /bridge?agent=<id>[&auto=1]` | starts that agent and carries it: a [yamux](https://github.com/hashicorp/yamux) stream over the WebSocket. The first stream, opened by the node, is ACP, one message a line; every stream the endpoint opens after it is one connection of the agent to the node's `/mcp` |
| `/agents/{id}/acp` | ACP over HTTP or WebSocket, for other clients |
| `WS /v1/listen`, `POST /v1/audio/transcriptions` | §5 |
| `POST /v1/audio/speech` | text to speech in the shape of OpenAI's API: JSON `{input, voice?, response_format?: "wav"}` with an `input` of at most 600 characters, other fields ignored, answered with the sound (`Content-Type` says which kind) or `{error: {code, message}}`. A node that asks an endpoint without it gets 404 and says nothing aloud |

It is advertised over mDNS as `_vr-lobby._tcp.local.`.
