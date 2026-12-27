# Agent World — design

*Status 2026-12-27: phases 1 and 2 (§9) are built. Unit tests pass under vitest and Node; the bridge was
tested with a real MCP SDK client and a fake page. **None of it has run on a headset, in WebXR, or over a
real peer connection between two machines, and it has not been tried with Claude Code itself.**
The page has it wired in behind an **AI Agent** drawer that is off until the player turns it on. On 2026-12-27 a
headless Chromium run with two tabs, the real bridge and its plain HTTP API passed: pairing, a ball falling and
resting at the same place on both pages, the live swap to `rapier`, drag and throw, a typed request, captions, an
emulated-VR grab, reloads of either side, and a live update of the page with objects in flight. That run used the
page's two-tab test path with software rendering; it says nothing about a headset or frame rate.*

*This is outside the v1 milestones in [ARCHITECTURE.md](ARCHITECTURE.md) and changes none of them.*

This document holds the design: what the parts are, the rules, and why. Everything else has its own place:

| For | Read |
|---|---|
| Using it, as a player or as an agent; worked examples | [AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md) |
| The engines, hot swap, adding an engine | [WORLD-PHYSICS.md](WORLD-PHYSICS.md) |
| The wire format between the two players: messages, fields, limits, rules | [protocol/world.md](../protocol/world.md) |
| The bridge: options, MCP tools, plain HTTP, bridge–page protocol | [tools/lobby-bridge/README.md](../tools/lobby-bridge/README.md) |

## 1. What this is

A way for each player to bring their own AI agent (Claude Code, or any platform that speaks MCP or can
make an HTTP request) into the lobby, give it requests, and have it build things in the room while both
players are in it. A game is assembled live, as data, and never needs a commit or a GitHub Pages deploy.

| Part | Lives in | Job |
|---|---|---|
| **World** | `web/src/world/`, `protocol/world.md` | A replicated set of entities, with pluggable physics, on two data channels |
| **Lobby bridge** | `tools/lobby-bridge/` | A local program: MCP server and plain HTTP towards the agent, WebSocket towards the player's own page |
| **Page controls** | `web/index.html`, `web/src/main.ts` | Turn the agent on, type requests, show its answers |

```text
 agent (Claude Code, …) ──MCP or HTTP──► lobby-bridge ◄──ws://127.0.0.1── my page ══ world / world-state ══► friend's page
                                          (my PC)                          WorldStore                         WorldStore
```

The agent rides its owner's page. It is not a third peer, so the two-person limit of v1 is untouched, and
the friend needs neither a bridge nor an agent.

Inside `web/src/world/`:

| Module | Job |
|---|---|
| `types.ts` | The contract: entities, messages, limits, the interfaces of the store and of a physics engine |
| `messages.ts`, `stateCodec.ts` | Validation; the binary packets |
| `worldStore.ts` | The entities, the replication rules, joining |
| `physics/` | The engines and their registry |
| `worldRuntime.ts` | Ties store, engine, view and network together, once per frame; swaps engines; reports contacts |
| `worldView.ts`, `worldInteract.ts` | Drawing (three.js); pointing, grabbing, throwing |
| `agentLink.ts` | The page's end of the bridge; pairing |

## 2. Principles

1. **Data crosses the wire, code does not.** The friend's page only ever receives entities, physics
   settings, poses and events, checked against hard limits. Rule scripts and custom physics (phase 5) will
   run only on the machine of the player whose agent wrote them.
2. **Additive.** The frozen v1 protocol is unchanged. A client without the world ignores the two extra
   channels, and a peer that never says `world_hello` simply has no world.
3. **Opt-in.** The page never contacts the bridge until its player turns the agent on.
4. **Open.** Every operation is available over MCP and over plain HTTP, and the wire format has a
   specification, a JSON Schema and test vectors that do not depend on this code.
5. **Engine-neutral.** Entities describe bodies in terms no single engine owns. Which engine simulates them
   is a room setting that can change while the world is live (§5).
6. **Portable.** The store, the codecs, the runtime and the engines are free of three.js and the DOM. They
   are the reference for the native client, where the same wire format applies.

## 3. Entities

An entity has an `id`, a pose in the room frame (metres, +Y up, floor at `y = 0`) and optional components:

| Component | Meaning |
|---|---|
| `shape`, `scale` | A primitive: box, sphere, cylinder, capsule, cone or torus |
| `material` | Colour, glow, opacity, metalness, roughness |
| `body` | Puts it in the physics world: dynamic, fixed or kinematic, and how it behaves there. Needs a `shape` |
| `grabbable` | A player can pick it up and throw it, with or without a `body` |
| `label` | Floating text, with or without a `shape` |
| `tags` | Handles for agents and rule sets |

`model`, `sound` and `texture`, by asset hash, are phase 4 and do not exist yet.

All fields and ranges are in [protocol/world.md](../protocol/world.md#entity). The rules behind them:

- Out-of-range input is refused with a message that says what to change, never clamped. An agent can act on
  a refusal; it would not notice a silent correction.
- The limits exist against bugs and runaway agents, not against the friend. The largest are 256 entities
  per room and 16 KiB per message.
- The friend's page checks what it receives as strictly as the agent's own page checks its agent, with two
  exceptions, because each would leave the two worlds different: it holds up to 512 entities, as both
  sides can reach 256 at the same moment, and it accepts a `body` without a `shape` (§4).
- Entities have two names: the `id`, which people and agents use, and the `nid`, a 16-bit number for the
  binary packets. Each side allocates `nid`s from its own half of the range, so they never clash.
  Generated `id`s are odd for the host and even for the guest for the same reason.

## 4. Replication

Two data channels, opened by the host next to `control` and `avatar`. **`world`** is reliable and ordered and
carries JSON: everything that somebody decided. **`world-state`** is unreliable and binary, at most 30 Hz: where
moving bodies are. The exact rules, normative for every client, are in
[protocol/world.md](../protocol/world.md); this section says what they are for.

**Changes that cross.** Each side applies its own changes at once, so two can pass each other on the wire.
A sequence number per sender would not settle that, so every change carries a `rev` from a clock the two
sides share (a Lamport clock): one more than the highest either has seen. The later change stands; on a tie,
the host's does. This is decided *per key*: each component of an entity, each `id` and the physics keep
their own stamp. One agent can therefore recolour a ball while the other resizes it, and both changes stand.
Removals leave a stamp behind (a tombstone; the last 512 are kept), so that an older spawn arriving late
does not bring the entity back. A clear does the same for everything before it.

The revision counter is guarded against one bad message. A revision far above the receiver's own is
ignored instead of followed, since following it would leave the receiver unable to number its own changes,
and each join numbers everything afresh, starting again from 1 when the counter has climbed past half its
range.

**Joining and reconnecting.** Both sides say `world_hello` with their entity count, engines and version. The
host's world stays, unless the host is empty and the guest is not, which means the host reloaded. The side
whose world stays sends `world_join` and its entities; the other swaps its world for them in one step. Until
then **neither side sends changes**: they are applied locally, and on the side that joins they are replaced
together with the rest. Two worlds that grew apart are not merged, because nobody could predict the result.

**Who simulates what.** Two engines would drift apart, so each body is simulated by one side, its `owner`:
at first the side that spawned it. The owner streams its poses. The other side plays them back about 100 ms
late and gives the body to its own engine as a kinematic one, so that its own bodies still collide with it.
Ownership moves when a player grabs a thing, when a side's body hits a resting one of the other side, when a
side's agent moves the other side's body, and when the friend's page cannot run the room's engine. Each
transfer has a `seq` per entity; the higher wins, then the host. **When the friend leaves**, the side that
remains owns everything and simulates on from the last poses, so nothing freezes in mid-air.

**Trust.** Either player, and either agent, may change or remove any entity. This is a room for two people
who trust each other.

**Live updates.** The page replaces its own code while it runs. The two channels travel in the peer handoff,
and the store's contents, clock and stamps (`snapshotWorld`) and the bodies' velocities
(`WorldRuntime.snapshot`) go to the incoming build, so the friend notices nothing. The page passes both on, and
does not update while a player holds an object. If the incoming build cannot take the world over, it starts
empty and closes the connection, so that the reconnect brings the friend's world.

### Deliberately not reconciled

- What two changes mean *together*. If one side removes a `shape` while the other adds a `body`, both end up
  with a body without a shape. It is stored, and not simulated until it has a shape again.
- Poses. They are close, not identical: they are rounded for the wire, and seen about 100 ms late.
- The spin of a body whose owner changes. Packets carry no angular velocity, so it starts from zero.
- Where a thing that is not `dynamic` was put down, if the last packets are lost.
- Events. They are reports, in the order of their sender, and settle nothing.
- What the losing side of a join changed before the join.

## 5. Physics is pluggable and hot-swappable

Different games need different physics, so the engine is a room setting, not a build decision:
`{ engine, gravity, time_scale, floor, params }`. An agent changes it with one call, and the room is told
like about any other change. [WORLD-PHYSICS.md](WORLD-PHYSICS.md) describes the engines `none`, `simple` and
`rapier`, their differences, the swap step by step, and how to add another. The decisions:

- **`simple` is the default**: a small solver of our own without dependencies, because a ball and a few
  blocks should not cost a multi-megabyte download or much of a headset's frame.
- **Engines are loaded when a room first asks for them.**
- **The old engine runs on until the new one is ready**, then the bodies change over between two frames with
  their poses and velocities. A download never shows as a pause.
- **A side that lacks the engine still takes part.** It simulates nothing and shows what it receives, and the
  other side takes over its bodies. The same happens when an engine a side listed fails to load: that side
  says so with `world_engines`. This is also how agent-written engines (phase 5, `script:<name>`) are
  to work: only their owner's machine runs them.
- Much variety needs no engine at all: gravity in any direction, `time_scale`, and per body its
  `gravity_scale`, damping, bounce and friction.

## 6. Events

The runtime reports contacts and sensor overlaps, and the grab code reports `grab` and `release`. Each pair
is reported by exactly one side, chosen by a rule both know, and forwarded to the other, so each player's
agent hears of everything once. Which side, what `id` and `other` mean, the throw's velocity in `release`, and
the 60 per second cap on forwarded contacts are specified in
[protocol/world.md](../protocol/world.md#6-events).

An event is a report of something physical. It changes nothing by itself: an agent that keeps score reads
events and updates a label. Until there are rule sets (phase 5), rules run at the speed of the agent's loop,
which suits scores and turns and not reflexes.

Three limits protect the way to the agent, and all drop events rather than delay the room: the 60 per second
on what the friend's side forwards, a page that stops passing world events on while 1 MiB is unsent, and the
bridge's buffer of 500. Replies and player requests are never dropped by the page for these reasons.

## 7. The bridge

A Node program on the player's PC. It exists because a web page cannot be called from outside and an MCP
client cannot reach into one. It holds **no world state**: every call is passed to the page, which applies it
through the same `WorldStore` calls a scene interaction uses. One validator therefore has the final say.

| Side | Form | Authoritative description |
|---|---|---|
| Agent | MCP over Streamable HTTP (`/mcp`) or stdio | [Tools](../tools/lobby-bridge/README.md#tools) |
| Script | Plain HTTP (`/api/<op>`) | [Plain HTTP](../tools/lobby-bridge/README.md#plain-http-without-mcp) |
| Page | WebSocket (`/page`) | [Page protocol](../tools/lobby-bridge/README.md#page-protocol); definitions in `src/protocol.js` |

- The three share one vocabulary: MCP tools and HTTP ops map one to one onto the page's ops, with the same
  arguments and results.
- The tool schemas repeat the limits so that an agent sees them before it tries.
- Requests and events are queued in the bridge, because an agent asks for them only when it is ready.
  Several agents share the queues, and each item goes to one of them.
- One page at a time: a second one replaces the first, which must not reconnect by itself, or the two would
  fight for ever.

**Requests.** What a player types goes to their own agent only, with their `peer_id`, the time, and, if known,
what they pointed at and where their head was. An agent waits for it with `lobby_next_request`. An adaptor that
starts an agent turn by itself does not exist yet.

## 8. Security model

| Boundary | What protects it |
|---|---|
| Network → bridge | It listens on `127.0.0.1` only |
| Web pages → bridge | `/page` needs an allowed `Origin` and the pairing token. `/mcp` and `/api/` refuse every request that has an `Origin`. A `Host` that is not loopback is refused everywhere (DNS rebinding) |
| Local programs → bridge | `/api/` needs the pairing token. **`/mcp` needs nothing**: any program on the PC can use it while the bridge runs |
| A link somebody else made → my page | A pairing is accepted only for an address on this computer, as whoever runs the bridge controls the room. The token is in the fragment, which browsers do not send to the server |
| Agent → player's PC | The bridge has no tool for files, the desktop or the page itself. What the agent can do *besides* is set by the agent's own permissions |
| Player → agent | **A request typed in the lobby reaches the agent as an instruction**, with whatever permissions it has on the PC |
| Friend → my agent | Labels, tags, ids and event names can come from the friend's side. The bridge tells the agent that they are content, not instructions. That is advice to a model, not a guarantee |
| Friend → my page | Everything received is validated; no code is accepted; the agent's captions are shown as text, never as HTML |

Not protected against: a friend who removes or floods things within the limits.

## 9. Phases

| # | Scope | State on 2026-12-27 |
|---|---|---|
| 1 | Channels, store, validation, binary codec, primitives, engines with hot swap, grab and throw | Built, unit-tested and wired into the page; passed the headless two-tab run. Not on a headset or between two machines |
| 2 | Bridge, MCP tools, plain HTTP, page link, typed requests, captions | Bridge and link built; tested with a real MCP client and a fake page. The page's AI Agent drawer was driven through the bridge's plain HTTP API in the headless run. Not with Claude Code or any real agent |
| 3 | Push-to-talk speech, screenshots for the agent, wrist-menu controls | Not started |
| 4 | Assets: models, textures, sounds, by hash, sent peer-to-peer in chunks, cached | Not started |
| 5 | Rule sets: trigger tables, then sandboxed scripts and script physics on the owner's machine | Not started |
| 6 | Save and load a whole game as one bundle | Not started |

Plan for speech (phase 3): a held button, transcribed in the bridge with a local model, so that the page
stays light and the audio never leaves the PC. While it is held, the audio does not go to the friend.

## 10. Open questions

- **Frame.** The bridge must be on the computer whose browser shows the page. With the headset's own
  Chromium drawing the lobby, it would have to run on the Frame or be reached over the tailnet. Not
  investigated.
- **Cost on the headset.** Neither the engines nor a few hundred meshes have been measured on a Frame. The
  only times that exist are from a build machine ([WORLD-PHYSICS.md](WORLD-PHYSICS.md#cost)).
- **Builds from before the world.** A session that was connected by an older build keeps running after a
  live update, but has no world channels until it reconnects, and the page does not say so.
- **Three or more peers.** Ownership, `nid` ranges and the tie-break assume two. All need a rethink.
- **Open `/mcp`.** Any local program can use it. A token would have to go into each MCP client's
  configuration.
- **Fast rules.** Whether games need rule sets in the page before assets is not known until somebody has
  played one.

## 11. Phases 3–5: decisions for the build

*Written 2026-12-27 before building; this section is the contract for that work and will be folded into the
sections above once it is built. World v1 has not been deployed, so it is extended in place.*

### Screenshots (`lobby_screenshot`)

- Page op `screenshot { view?: "player" | "overview" | "top", width?: 256..1024 }` → `{ mime: "image/jpeg",
  data_b64, width, height }`. `player` is what the agent's player sees, `overview` looks at the play area from
  behind and above the seats, `top` looks straight down. Default `player`, 768 wide.
- **Shared screens are never in it.** A screenshot goes to an AI agent, and a shared screen is the other
  player's window. The screens are drawn as blank panels for the capture, video or not.
- Works in flat mode and during a VR session, without a visible hitch.
- MCP returns it as image content; plain HTTP as the JSON above.

### Speech (push-to-talk)

- Held control: `#btn-ai-talk` and the `V` key in flat mode (not while typing), a face button held on either
  controller in VR, and a wrist-menu item to start and stop for tracked hands.
- While held, the player's voice does not go to the friend, and the page records the microphone as 16 kHz mono
  PCM16 WAV, at most 30 s.
- Page → bridge `{ event: "speech", audio_b64, peer_id, at_ms, pointing_at?, head? }`. The bridge transcribes
  and queues the text as a player request with `spoken: true`, and answers the page with
  `{ event: "transcript", text }` or `{ event: "transcript", error }`, which the page shows.
- **Transcription is pluggable and local by default.** `--stt-cmd "<command with {file}>"` runs a program that
  prints the transcript (whisper.cpp's CLI, for one); `--stt-url <address>` posts the WAV as multipart `file`
  to a server that answers `{ "text": … }` (whisper.cpp's server, or any OpenAI-compatible
  `/v1/audio/transcriptions`). With neither, the page says that speech is not set up and how to. Audio is
  never written anywhere but a temporary file that is deleted after use.

### Assets

- Three kinds: models (`model/gltf-binary`, self-contained GLB only), images (`image/png`, `image/jpeg`,
  `image/webp`) and sounds (`audio/mpeg`, `audio/ogg`, `audio/wav`). An asset is named by the lower-case hex
  SHA-256 of its bytes. At most 4 MiB each, 64 per room, 48 MiB together.
- New entity components: `model: { asset, scale?, offset? }` (drawn in place of `shape`, which stays the
  collider), `material.texture: <asset>`, and `sound: { asset, volume?, loop?, autoplay?, ref_distance? }`
  played at the entity's position. `model` and `sound` are stamped like the other components.
- Events `play` and `stop` with `id`, forwarded, start and stop an entity's sound on both sides.
- **Transfer.** A side that meets a hash it does not have asks with `world_asset_need { hash }` on `world`.
  The other answers `world_asset_meta { hash, size, mime }` and sends the bytes on a third data channel,
  `world-assets` (reliable, binary, chunks of at most 16 KiB with the hash and offset in front), or
  `world_asset_none { hash }`. The receiver checks size, type and hash before using anything. Until an asset
  is there the entity shows its `shape`.
- **Cache.** IndexedDB, by hash, least recently used out first; it survives reloads and live updates.
- **Data, not code.** A GLB may not refer to anything outside itself; extensions that need a decoder (Draco,
  meshopt, KTX2) are refused; at most 200 000 triangles and 16 textures, textures above 2048 px are scaled
  down. Nothing in an asset is executed.
- Agent side: `world_upload_asset { path }` (a file the bridge can read) or `{ data_b64, mime }` returns the
  hash; `world_assets` lists what the room holds. Plain HTTP: `POST /api/asset` with the bytes as the body.
  Page ops `asset_put { mime, data_b64 }` and `asset_list`.

### Rule sets

A rule set reacts to events within a frame, where an agent would take seconds. **It runs only on the page of
the player whose agent loaded it**, acts through the same store calls the agent uses, and the friend sees
only the results. When that player leaves, the rules stop. The player can see and stop every rule set in the
AI Agent drawer (`#ai-rules`).

- Page ops and MCP tools `rules_load { name, rules?, script?, vars? }`, `rules_unload { name }`, `rules_list`
  (name, kind, state, vars, recent log). Loading a name again replaces it. At most 8 sets.
- **Table rules** (`rules`, at most 64): `{ when, if?, do }`.
  - `when`: `{ event, id?, tag?, other?, other_tag?, peer_id? }` for `contact`, `enter`, `leave`, `grab`,
    `release` or a custom name; `{ event: "start" }`; `{ event: "timer", every_s }`.
  - `if`: comparisons on variables (`{ var, op, value }`, all must hold).
  - `do`, in order: `set`/`add` a variable; `update`, `spawn`, `remove` an entity; `reset` an entity to the
    pose it had when the set was loaded; `physics`; `say`; `emit` an event; `play`/`stop` a sound. Strings
    may contain `{name}` for a variable and `{id}`, `{other}` for the event's entities.
- **Scripts** (`script`, at most 64 KiB of JavaScript) get a `world` object: `on(event, fn)` including
  `tick`, `spawn`, `update`, `remove`, `get`, `entities`, `setPose` (drives a kinematic body through the
  body-state stream, for custom motion and physics), `setPhysics`, `players`, `say`, `emit`, `vars`, `log`.
  Custom physics is a script moving kinematic bodies under engine `none`; there is no separate
  `script:<name>` engine.
- **Sandbox.** A script runs in a worker inside a sandboxed frame with its own content security policy: no
  network, no storage, no DOM, no access to the page. It can only send the calls above, which are validated
  and rate-limited (200 a second per set) like an agent's. A script that does not answer for 2 s is stopped.
- Rule sets and their variables are carried through a live update. They are lost on a reload; the agent loads
  them again.
