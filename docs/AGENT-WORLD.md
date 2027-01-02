# Agent World — design

> **Which bridge (2026-12-30).** The only bridge is the [Minimal Bridge](MINIMAL-BRIDGE-PLAN.md), which only
> forwards. The MCP server with its tools, the queues, the chat, the agent's panel and the behaviors are the page's
> (`web/src/agents/host/`). §9, §10 and §12 say so. Elsewhere, where this design of 2026-12-27 has "the bridge"
> keep or decide something, read the page's part behind the bridge.

*Status 2026-12-27: phases 1 to 5 (§13) are built; saving a whole game (phase 6) is not. **None of it has run on a
headset, in real WebXR, or over a peer connection between two machines, and no AI agent has used it yet, Claude Code
included.** What has been checked, and how, is in §13.*

*This is outside the v1 milestones in [ARCHITECTURE.md](ARCHITECTURE.md) and changes none of them.*

*What §13 says was checked on 2026-12-27 was checked with the Node bridge of the time (`tools/lobby-bridge/`). It and
the Rust `bridge/` that followed it are removed.*

This document holds the design: what the parts are, the rules, and why. Everything else has its own place:

| For | Read |
|---|---|
| Using it, as a player or as an agent; worked examples | [AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md) |
| The engines, hot swap, adding an engine | [WORLD-PHYSICS.md](WORLD-PHYSICS.md) |
| The wire format between the two players: messages, fields, limits, rules | [protocol/world.md](../protocol/world.md) |
| The bridge: options and commands; the bridge–page protocol | [minimal-bridge/README.md](../minimal-bridge/README.md), [protocol/minimal-bridge-v1.md](../protocol/minimal-bridge-v1.md) |

## 1. What this is

A way for each player to bring their own AI agent (Claude Code, or any platform that speaks MCP or can
make an HTTP request) into the lobby, give it requests, and have it build things in the room while both
players are in it. A game is assembled live, as data, and never needs a commit or a GitHub Pages deploy.

| Part | Lives in | Job |
|---|---|---|
| **World** | `web/src/world/`, `protocol/world.md` | A replicated set of entities, with pluggable physics, models, pictures and sounds, on three data channels |
| **Lobby bridge** | `minimal-bridge/`, `web/src/agents/host/` | A local program that takes the agent's MCP calls and passes them to the player's own page over a WebSocket; the MCP server itself is in the page |
| **Rule sets** | `web/src/world/rules/` | Rules and scripts of an agent that run in its player's page |
| **Page controls** | `web/index.html`, `web/src/main.ts` | Turn the agent on, type or speak requests, show its answers, stop its rules |

```text
 agent (Claude Code, …) ─────MCP──────► lobby-bridge ◄──ws://127.0.0.1── my page ══ world, world-state, world-assets ══► friend's page
                                          (my PC)                          WorldStore                                       WorldStore
                                                                           rule sets
```

The agent rides its owner's page. It is not a third peer, so the two-person limit of v1 is untouched, and
the friend needs neither a bridge nor an agent.

Inside `web/src/world/`:

| Module | Job |
|---|---|
| `types.ts` | The contract: entities, messages, limits, the interfaces of the store and of a physics engine |
| `wire/`, `messages.ts`, `stateCodec.ts` | Each message and part of an entity as one schema; checking with them; the binary packets |
| `worldStore.ts` | The entities, the replication rules, joining |
| `physics/` | The engines and their registry |
| `worldRuntime.ts` | Ties store, engine, view and network together, once per frame; swaps engines; reports contacts |
| `worldView.ts`, `worldInteract.ts` | Drawing (three.js); pointing, grabbing, throwing |
| `assets/` | Checking, storing, sending, drawing and playing models, pictures and sounds (§7) |
| `rules/` | Rule sets: tables, scripts and their sandbox, the list in the drawer (§8) |
| `agentLink.ts` | The page's end of the bridge; pairing |
| `agentTalk.ts` | Push-to-talk (§10); the recorder is `web/src/audio/clipRecorder.ts` and `clip.ts` |
| `talkControl.ts` | Wires push-to-talk and dictation to the page, the controllers and the wrist menu |

Screenshots (§11) are drawn by `web/src/scene/sceneCapture.ts`.

## 2. Principles

1. **Data crosses the wire, code does not.** The friend's page only ever receives entities, physics
   settings, poses, events and asset files, checked against hard limits. Rules and scripts run only in the
   page of the player whose agent loaded them, and are never sent.
2. **Additive.** The frozen v1 protocol is unchanged. A client without the world ignores the three extra
   channels, and a peer that never says `world_hello` simply has no world.
3. **Opt-in, and visible.** The page never contacts the bridge until its player turns the agent on. It shows
   how many pictures of the room the agent took, which rule sets run, and offers a button to stop each.
4. **Open.** Every operation is available over MCP and over plain HTTP, and the wire format has a
   specification, a JSON Schema and test vectors that do not depend on this code.
5. **Engine-neutral.** Entities describe bodies in terms no single engine owns. Which engine simulates them
   is a room setting that can change while the world is live (§5).
6. **Portable.** The store, the codecs, the asset checks and transfer, the runtime and the engines are free of three.js and the DOM. They
   are the reference for the native client, where the same wire format applies.

## 3. Entities

An entity has an `id`, a pose in the room frame (metres, +Y up, floor at `y = 0`) and optional components:

| Component | Meaning |
|---|---|
| `shape`, `scale` | A primitive: box, sphere, cylinder, capsule, cone or torus |
| `material` | Colour, glow, opacity, metalness, roughness, and a `texture` around the `shape` |
| `model` | A 3D model drawn in place of the `shape`, which stays the collider |
| `sound` | A sound heard from where the entity is, with or without a `shape` |
| `audio_zone` | Per-listener volume/gain, audio effect profile, and opt-in outgoing `mute_mic` applied while inside the entity's `shape` (requires `shape`) |
| `body` | Puts it in the physics world: dynamic, fixed or kinematic, and how it behaves there. Needs a `shape` |
| `grabbable` | A player can pick it up and throw it, with or without a `body` |
| `label` | Floating text, with or without a `shape` |
| `tags` | Handles for agents and rule sets |

`model`, `sound` and `material.texture` name an asset by its hash (§7).

All fields and ranges are in [protocol/world.md](../protocol/world.md#entity). The rules behind them:

- Out-of-range input is refused with a message that says what to change, never clamped. An agent can act on
  a refusal; it would not notice a silent correction.
- The limits exist against bugs and runaway agents, not against the friend. The largest are 15 000 entities
  per room and 16 KiB per message.
- The friend's page checks what it receives as strictly as the agent's own page checks its agent, with two
  exceptions, because each would leave the two worlds different: it holds up to 30 000 entities, as both
  sides can reach 15 000 at the same moment, and it accepts a `body` without a `shape` (§4).
- Entities have two names: the `id`, which people and agents use, and the `nid`, a 16-bit number for the
  binary packets. Each side allocates `nid`s from its own half of the range, so they never clash.
  Generated `id`s are odd for the host and even for the guest for the same reason.

## 4. Replication

Three data channels, opened by the host next to `control` and `avatar`. **`world`** is reliable and ordered and
carries JSON: everything that somebody decided. **`world-state`** is unreliable and binary, at most 30 Hz: where
moving bodies are. **`world-assets`** is reliable and binary: the files of §7, kept apart so that a large one does
not hold up decisions. The exact rules, normative for every client, are in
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

**Who simulates what.** Two engines would drift apart, so one side decides where each body is, its `owner`:
at first the side that spawned it. The owner streams its poses. The other side simulates a `dynamic` body too
when it runs the same engine, so that the body moves there without delay, and corrects its copy with every
pose received. What is in the friend's hand, what a script moves, and everything on a side without the engine
is played back about 100 ms late, as a kinematic body that this side's bodies still collide with.
Ownership moves when a player grabs a thing, when a side's body hits a resting or slower one of the other side, when a
side's agent moves the other side's body or its script drives it, and when the friend's page cannot run the room's engine. Each
transfer has a `seq` per entity; the higher wins, then the host. **When the friend leaves**, the side that
remains owns everything and simulates on from the last poses, so nothing freezes in mid-air.

**Trust.** Either player, and either agent, may change or remove any entity, and both players use each other's games,
windows and agents. This is a room for people who trust each other
([the rule](../AGENTS.md#guardrail-the-two-players-trust-each-other)).

**Live updates.** The page replaces its own code while it runs. The three channels travel in the peer handoff,
and the store's contents, clock and stamps (`snapshotWorld`) and the bodies' velocities
(`WorldRuntime.snapshot`) go to the incoming build, so the friend notices nothing. The page passes both on, and
does not update while a player holds an object or talks to the agent. Assets stay in the browser's storage, and rule
sets are carried over (§8). If the incoming build cannot take the world over, it starts
empty and closes the connection, so that the reconnect brings the friend's world.

### Deliberately not reconciled

- What two changes mean *together*. If one side removes a `shape` while the other adds a `body`, both end up
  with a body without a shape. It is stored, and not simulated until it has a shape again.
- Poses. They are close, not identical: they are rounded for the wire, and seen late by the time a packet
  takes, or about 100 ms more where they are played back.
- Spin. Packets carry no angular velocity. A body simulated on both sides keeps the spin it has on each, also
  when its owner changes. One that was played back starts from zero.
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
  says so with `world_engines`.
- **Physics of an agent's own are a script, not an engine.** A script (§8) moves kinematic bodies through the same
  body-state stream as any moving thing, normally under the engine `none`. The friend's side needs to know nothing of
  it. An earlier plan for engines named `script:<name>` was dropped: it would have needed a second interface for the
  same result.
- Much variety needs no engine at all: gravity in any direction, `time_scale`, and per body its
  `gravity_scale`, damping, bounce and friction.

## 6. Events

The runtime reports contacts and sensor overlaps, and the grab code reports `grab` and `release`. Each pair
is reported by exactly one side, chosen by a rule both know, and forwarded to the other, so each player's
agent hears of everything once. Which side, what `id` and `other` mean, the throw's velocity in `release`, and
the 60 per second cap on forwarded contacts are specified in
[protocol/world.md](../protocol/world.md#6-events).

An event is a report. It changes nothing by itself: a rule set (§8) or an agent that keeps score hears it and updates
a label. Rule sets react within a frame; an agent's loop takes seconds. Three names differ. `play` and `stop` ask both
sides to start or stop an entity's sound (a side that hands its world over sends them for its loops, so that a
friend who joins or reloads hears the same), and `rules` tells the friend's page which rule sets run here.

Three limits protect the way to the agent, and all drop events rather than delay the room: the 60 per second
on what the friend's side forwards, a page that stops passing world events on while 1 MiB is unsent, and the
bridge's buffer of 500. Replies and player requests are never dropped by the page for these reasons.

## 7. Assets

Models (self-contained GLB), pictures (PNG, JPEG, WebP) and sounds (MP3, OGG, WAV) that an agent brings into a room
while it runs. Types, limits, chunk layout and transfer rules are in
[protocol/world.md](../protocol/world.md#7-assets). The decisions:

- **An asset is named by the SHA-256 of its bytes.** A name can mean only one thing, what arrives can be checked, a file
  that is uploaded twice is stored once, and an entity never points at an address on the internet.
- **Entities refer, files follow.** An entity with an unknown hash is valid. It shows its `shape` until the asset is
  there, or for good if it never comes. A page asks its peer for a file only when an entity in the room refers to it,
  at most two at a time, and serves only files that the room uses or its own agent uploaded.
- **Sending waits its turn.** All channels share one connection, so the sender keeps at most 128 KiB queued; otherwise
  the poses of players would wait behind a model.
- **Everything is checked before it is decoded**, on the uploading page and again on the friend's: size, hash, real
  type, triangles, meshes, pixels, seconds. A small file can describe something enormous.
- **An asset is data, not code.** A GLB that names any other file or address (`uri`) is refused, and so are extensions that
  need a decoder (Draco, meshopt, KTX2). The loader may open nothing but `blob:` addresses. Animations, lights and
  cameras in a model are ignored.
- **The cache** is the browser's IndexedDB, by hash, with the files that no entity uses going first. It is opened
  when the first asset or an agent appears, not on every visit. It survives reloads
  and live updates, so a file crosses the connection once. If the browser refuses storage, assets are kept in memory.
- The code that reads models is a separate download, made when the first model appears.
- Sounds go through the same audio context as the friend's voice, at the entity's position. A browser plays nothing
  before the player has clicked or pressed a key in the page.

An agent uploads with `asset_put` and gets the hash. A `spawn` or `update` from an agent or a rule set that names an
asset the room does not have is refused, because the agent can still correct it; the same from the friend is accepted,
because the file may be on its way.

## 8. Rule sets

A rule set is what makes a room a game: it reacts to events, keeps variables, and changes entities. It comes in two
forms. A **table** is a list of `{ when, if, do }` as plain data and covers scores, goals, turns, timers and respawning.
A **script** is JavaScript for what a table cannot say, above all motion. The language and the script API are described
in the [guide](AGENT-WORLD-GUIDE.md#rules-that-run-in-the-room).

**A set runs only in the page of the player whose agent loaded it**, unless it is a script loaded as shared (below). The alternative, running it on both sides, would
need the two worlds to be equal at every step, which they are not (§4), and would send code to the friend. As it is,
the set acts through the same store calls as the agent, and its results are replicated like any other change. Three
consequences:

- When that player leaves or reloads, the rules stop. What they built stays.
- A set hears the friend's events too, because they are forwarded. If both agents load the same game, both count.
- While the page draws no frames (a hidden tab), its rules pause.

**What the friend is told.** The names of the sets that run, in a `rules` event, which their page lists. The rules
themselves, the variables and the log never leave the page, but for the text and first variables of a shared script.
Events that a set emits are forwarded.

**Shared scripts** (`rules_load` with `shared: true`, scripts only; added 2026-12-27). A script that simulates what a
player holds or throws sees the friend's hand late: their pose crosses the network and a 100 ms playback buffer, the
script's answer does the same on the way back, and a thing they let go of waits 250 ms for the script to take it
(`DRIVE_YIELD_MS`). So the page that loaded such a script, its **home**, sends the friend's page the text and the first
variables, and that page runs a **copy** in its own sandbox with the same limits. The two are not kept equal, which
would be impossible for the reason above; instead the script is told which copy it is (`world.home`) and divides the
work itself: each copy simulates what its own player holds, the home copy builds the game and keeps the score, and they
talk through events. The copies share nothing but the world.

- *On the wire* ([protocol/world.md](../protocol/world.md) §8): `world_script` in parts of at most one message each, then
  `world_script_end` when the home set stops, is unloaded or replaced. Sent when the set is loaded and again whenever a
  friend appears, since a page that joins or reloads has nothing. A page from before this drops both messages as unknown
  and says nothing; the set then runs at its home alone, and `world.shared` is still `true` there, so a script must not
  take the other copy for granted.
- *The copy is a set of its own kind.* It is kept apart from the sets of the agent on its page: that agent's `rules_list`
  names it under `friend` like any other set of the friend's and shows nothing else, and a `rules_load` or `rules_unload`
  of the same name there means that agent's own set, which can exist next to the copy. So neither agent can replace or
  end the other's code by choosing a name. A page runs at most 16 copies.
- *The player decides.* The drawer lists the copy with a **Stop** button. Stopping ends that copy only. The page says so
  to the home side in an event, `rules-copy` (`data: { name, load, on, reason? }`, also sent with `on: true` when the copy
  runs), which the home page shows as `friend_copy` in `rules_list` and in the set's log, and which scripts hear. A
  stopped copy stays stopped until its home sends the script again: a new load, or the friends meeting again.
- *Lifetime.* The copy ends with its home set, with the connection, and when the page that runs it reloads. A live update
  of the page that runs it carries it over like a set of its own. A live update of the home page sends the script again,
  so the copy starts from the top with the first variables while the home copy resumes with its own.
- A saved game keeps `shared`, so it is shared again when the player starts it from the wrist menu.

**Lifetime.** A live update of the page carries sets, variables and logs over. A script starts again from the top with
`resumed: true` and its variables; whatever else it held is gone. A reload ends all sets. A set that the player stops
stays in the list as stopped, so that the agent can see it and ask before loading it again.

**Saved games** (`web/src/world/rules/savedGames.ts`). `rules_load` with `save` keeps the set's source, its first
variables and the files of the assets it names in the page's store, under a title. The menu's Assets tab has a
switch for each (48 at most), in folders (games, art, experiments and added ones, `assetFolders.ts`): pressing it puts the assets back and loads the set, or unloads it and removes the entities
that carry the game's tag. This is the one way a set outlives a reload, and it takes a press by the player: nothing
starts by itself. The save is checked before the set is loaded and written only after it loaded, so a set that does
not run is not kept. Saved games are local to the player whose agent saved them.

**Games as files** (`web/src/games/folder/`, behind the door `web/src/world/gamesFolder.ts`). A folder `games` that
the bridge may read is listed with the saved games; format and rules: [the guide](AGENT-WORLD-GUIDE.md#the-games-folder).
The page reads it with the bridge's `fs.list` and `fs.read`, checks it with the limits of `rules_load` and
`behavior_save`, and keeps the texts in IndexedDB (`mb.games`), so that a game is there without the bridge too.

**Limits.** 16 sets, 64 rules or 64 KiB of script each, 64 variables, 200 calls a second per set, and 8 rounds of rules
triggering rules within a frame. What is over is dropped and logged. The set goes on.

### The sandbox

A script is code that an AI wrote, perhaps after reading text from a stranger. It must not reach the page, which holds
the pairing token and the peer connection. That holds twice over for the copy of a shared script, which the *friend's*
agent wrote: it gets the same sandbox, made in the same way, and nothing else.

1. The page makes a hidden `<iframe sandbox="allow-scripts">` from a string. Without `allow-same-origin` it has an
   origin of its own: no storage, and no way into the page or back.
2. The frame's content security policy starts from `default-src 'none'` and allows one inline script, by its hash, and
   workers from `blob:`. That is what rules out the network and `eval`.
3. The one inline script starts a worker with the agent's code in it. A worker has no DOM, and an endless loop there
   does not hold up the page.
4. The worker and the page exchange only text over a message port. The page checks every message as it checks an
   agent's calls. The `world` object that a script sees is a convenience made inside the worker and guards nothing.

| Guaranteed by this | Not guaranteed |
|---|---|
| No request leaves the sandbox | That the script does something sensible: it may do whatever an agent's calls may do in the room |
| No access to page, storage, token or microphone | How much processor time or memory it uses before it is stopped |
| A script that does not answer for 2 s is stopped; one that floods the port is cut off | That it stops by itself. The player's **Stop** button does it at once |

**The watchdog blames only the script** (`pageWatch.ts`, `scriptSet.ts`). Every 500 ms the page asks each script a
question that only a worker whose event loop turns can answer. The 2 s are not wall-clock time: a look counts only
when the page's own timer came on time (one that is a second late is a stall of the page, and noted) and when a
*control*, a sandbox with no script in it that is asked down the same path, has answered; and they count from the
script's last message, which the shim also sends between the events of a long batch. So a blocked or paused page, a
hidden tab, a computer that slept or is too busy to run any worker, and a backlog of events stop no script. Three
bounds keep an endless loop from running on: 2 s of counted silence; 20 s without an answer for a script that keeps
sending; and a control that is silent for 30 s is given up, after which the timer alone counts. A script the watchdog
stops while a stall is on record, or together with another, is started again once (not again within 60 s), and
`rules_list` gives the stalls as `page_stalls`.

The policy is what guards, and browsers implement it. It was tested in Chromium 159 only
([`check-rules-sandbox.mjs`](../web/scripts/check-rules-sandbox.mjs)): every attempt to send a request, evaluate text,
open storage or reach the page failed, while the same attempts under an open policy got out. Other browsers, a
headset's included, have not been tested.

## 9. The bridge

A program on the player's PC. It exists because a web page cannot be called from outside and an MCP
client cannot reach into one. It holds **no world state** and knows no tool: every call is passed to the page, whose
MCP server (`web/src/agents/host/mcp/`) applies it
through the same `WorldStore` calls a scene interaction uses. One validator therefore has the final say.

| Side | Form | Authoritative description |
|---|---|---|
| Agent | MCP over Streamable HTTP (`/mcp`) or stdio (`mcp-stdio`) | [Tools](AGENT-WORLD-GUIDE.md#tools); definitions in `web/src/agents/host/mcp/tools*.ts` |
| Page | WebSocket (`/minimal/v1`) | [protocol/minimal-bridge-v1.md](../protocol/minimal-bridge-v1.md); definitions in `minimal-bridge/crates/minimal-bridge-proto` |

- The MCP tools map onto the page's ops (`web/src/agents/host/pageOps.ts`). There is no plain HTTP way in any
  more: it went with the earlier bridges.
- **Uploading by path makes the bridge read a file.** Without it an agent would have to write a model out as base64,
  token by token. It works only where that bridge's `config.toml` turns `[features.file_read]` on, for files within
  its `roots`; otherwise the agent sends `data_b64`. `rules_load` and `behavior_save` take the `path` of a script in the
  same way.
- **Speech is written down by the page**, through a program or server the bridge reaches (§10).
- The tool schemas repeat the limits so that an agent sees them before it tries.
- Requests and events are queued in the page's MCP server, because an agent asks for them only when it is ready.
  Several agents share the queues, and each item goes to one of them: a request to the agent the player chose, or, if
  they chose none, to the one that has waited longest.
- One page at a time: a second one replaces the first, which must not reconnect by itself, or the two would
  fight for ever.

**Requests.** What a player types or says to their own agent goes to it, and what either says facing an agent's body or
presses in its window goes to that agent. Each request has the `peer_id` of whoever it is from, `from` (`mine` or
`friend`, and their name), the time, and, if known, what they pointed at and where their head was. An agent waits for it with `chat_next`. Nothing can start a
turn of an agent that connects like this. The page can of one it hosts itself over ACP (a program of the bridge's `[[features.executables]]`), which gets requests as
prompts and can build a panel: [ACP-AGENT-UI.md](ACP-AGENT-UI.md).

**Several agents, and the conversation.** A player may have more than one agent session in the room, such as one that
builds and one that referees. Without more, a request went to whichever asked first, and an answer was a caption that
was gone after eight seconds: the player could neither choose nor read back.

- **The page names the sessions.** Each gets an id (`a1`, `a2`, …) and the name `Agent 1`, `Agent 2`, … until it names
  itself with `agent_set_name`. The list says whether each is waiting for a request now. A session is
  on it from its first tool call: one that only connected is nobody to the player (2026-12-29).
- **The player chooses whom to talk to**: in VR by facing that agent's puppet when they press the talk button (since
  2026-12-28, [EMBODIED-AGENTS.md §3a](EMBODIED-AGENTS.md#3a-every-agent-is-a-puppet)), on the page in a list, for
  what they type and what they say alike. The list is still behind the wrist menu's button. "Any agent" stays the
  list's default. A request for one agent is kept for it; if that agent leaves
  first, the request is marked as not delivered rather than handed to an agent the player did not choose.
- **The page keeps the conversation** (`web/src/agents/host/mcp/chat.ts`): what was asked, of whom, which agent received it, and what each agent said, in
  the browser's storage, so that it outlives a reload. The page shows it in the drawer; in VR each agent's puppet opens its own as a window in the room.
- What a rule set says is a caption only, not part of the conversation: it is not an answer from an agent.
- The friend sees a conversation's window too, unless its player switches it to private (2026-12-30).

## 10. Speech

Typing is hard in a headset, so a player can hold a control and speak. The page records, the bridge has the recording
written down, and the text becomes a request like a typed one, marked `spoken: true` because words may be misheard.

- **The friend hears it too** (since 2026-12-27; before, the voice track to the friend was silent while the control
  was held, which the players found odd in a shared room). The recording is made from a copy of the microphone track,
  so it also works for a player who has muted themselves, and the friend does not hear that player.
- **A chime says when to speak.** Two rising notes once the recorder runs, two falling ones when it stops. It is not
  mixed into the voice track: the speaker's page plays it and sends `world_talk`, at which the friend's page plays it
  too, from the speaker's mouth and with the falloff of their voice. A friend whose page is older, or has no world, hears none.
- **Transcription is pluggable, and nothing is built in.** The bridge's configuration names a program on this
  computer (`[[features.executables]]`) or a server (`[[features.endpoints]]`) that speaks one of a few common
  protocols, and the player picks one under **Bridge ▸ Configure**; the page does the rest
  (`web/src/speech/`). A model
  in the page would have cost every visitor a large download, and a fixed service would have sent voices to a third
  party by default. Without one the page says that speech is not set up.
- **Audio stays on the PC** with a program or a server there, as long as it does not send it on.
- The page keeps a
  recording until it has been written down, and sends it again after a failure.
- **Four controls** for four situations: a button on the page, the V key, a face button on a VR controller, and an item
  in the wrist menu for tracked hands, which have no button to hold.

The controls are in the
[guide](AGENT-WORLD-GUIDE.md#5-talk-instead-of-typing).

## 11. Screenshots

An agent that places things blindly gets them wrong. `picture_take` gives it a JPEG of the room, from the player's
eyes, from above and behind the seats, or straight down.

- The shared screens and videos in windows are in it, as the player sees them.
- Captions, the talk indicator and the player's own figure are left out as well, as they would be in the way, and so
  is the glow on what the player points at. The friend's avatar is in it.
- **The player is told, not asked.** The drawer counts the pictures and gives the time of the last. Turning the agent on
  is the consent; a question for every picture would make the tool useless in a headset.
- The picture is drawn right after a normal frame into a target of its own, on the page's renderer, also during a VR
  session. At most three a second.

The friend is not told that a picture was taken. It shows what the player sees anyway.

## 12. Security model

| Boundary | What protects it |
|---|---|
| Network → bridge | It listens on `127.0.0.1` only |
| Web pages → bridge | `/minimal/v1` needs an allowed `Origin` and the pairing token. `/mcp` refuses every request that has an `Origin`. A bridge bound to loopback refuses a `Host` that is not loopback (DNS rebinding). [protocol/minimal-bridge-v1.md](../protocol/minimal-bridge-v1.md) |
| Local programs → bridge | **`/mcp` needs nothing**: any program on the PC can use it while the bridge runs and the page is connected |
| A link somebody else made → my page | A pairing is accepted only for an address on this computer, as whoever runs the bridge controls the room. The token is in the fragment, which browsers do not send to the server |
| My page → helper → bridge | The page can say "start the linked bridge" or "stop it". What is started is in a file that only local programs write, and is checked before use; the page never learns it. The token goes only to a page the helper has accepted, which can already use the mouse. Not covered: other sites on the paired origin (the same `<owner>.github.io`), and whoever can publish the lobby's site, from which the helper updates itself. Both could already control the PC through the helper; they can now also start the bridge and speak to a listening agent |
| Agent → player's PC | The bridge reads files only where `[features.file_read]` is on, within its `roots` (§9), and starts only the programs its `config.toml` lists. It has no tool for the desktop or the page itself. What the agent can do *besides* is set by the agent's own permissions |
| Agent's script → page | The sandbox of §8 and a check of every message. A script crosses to the friend only when the agent loads it as shared (next row) |
| Friend's agent's script → my page | **A script that the friend's agent loads as shared runs in my page**, without my being asked. It runs in the sandbox of §8, as my own agent's scripts do, and every message from it is checked the same way. What that still rules out: any request to the network, storage, `eval` and imports, the page, the pairing token, the bridge, the microphone, the shared screens and the PC. What it can do: whatever a rule set can do in the room, which is what the friend's agent can already do from its own side through the replicated world (spawn, change, move and remove entities, set the physics, emit events, start sounds, wake an agent), with two additions: it can show me a caption (`world.say`), and it can do these things at once and as my side of the room, so entities it spawns are counted as made here. What it costs: my processor and memory, within the limits of any script (200 calls a second, stopped after 2 s without yielding or 20 errors in a row, cut off when it floods the port; 64 KiB of text, 8 copies). As for any script, the time it uses below those limits is not bounded, so a copy that keeps a core busy slows this PC until it is stopped. The drawer lists every copy with **Stop**, which ends it here at once; it starts again only when the friend's side sends it again. Nothing is shown in VR when one starts |
| Room → agent | A screenshot goes to the agent, and with it to whoever runs the agent's model. What is on the shared screens, the friend's included, and the friend's avatar and name can be in it |
| Voice → transcriber | Only while the player holds the control. A program is run without a shell. A key for a server is the bridge's (`secret_ref`): the bridge adds it and the page never has it |
| Player → agent | **A request typed or spoken in the lobby reaches the agent as an instruction**, with whatever permissions it has on the PC |
| Friend → my agent | Nothing, on purpose: the friend may talk to it, wake it and press buttons that reach it. The agent is told that it is them (the page stamps every request, press and wake with its player), and how it treats that is its own call. What it wants to run or change on my PC is still asked of me; in a turn of theirs it runs in a permission mode that asks less only where I chose one for them. Labels, tags, ids, event names and pictures are given to it as content, so that a sign in the room is not taken for a request |
| Friend → my page | Everything received is validated; no code is accepted but a shared script, which goes into the sandbox and nowhere else (row above); assets are checked before they are decoded, and nothing in them is run or fetched; the agent's captions are shown as text, never as HTML |

The friend is trusted: the rows about them keep a mistake or a broken script from taking the page down, and nothing more is
meant. Not protected against: a shared script that wastes processor time within its limits until it is stopped, a flaw in the browser's sandboxing of frames and workers, a flaw in the browser's own decoders for
pictures, sounds and WebAssembly, or an agent that shows something unwelcome.

## 13. Phases

| # | Scope | State on 2026-12-27 |
|---|---|---|
| 1 | Channels, store, validation, binary codec, primitives, engines with hot swap, grab and throw | Built |
| 2 | Bridge, MCP tools, plain HTTP, page link, typed requests, captions | Built |
| 3 | Push-to-talk speech, screenshots for the agent, wrist-menu control | Built |
| 3b | Named agent sessions, requests to one of them, the conversation kept and shown | Built |
| 4 | Assets: models, textures, sounds, by hash, sent peer-to-peer in chunks, cached | Built |
| 5 | Rule sets: tables, and sandboxed scripts that can also move things | Built |
| 6 | Save and load a whole game as one bundle | Not started. A game can be kept as a list of steps, as in the [examples](../protocol/examples/README.md), which an agent or a script plays back |

**What was checked.** Unit tests cover all phases, under vitest and Node. The rest was done on 2026-12-27 in headless
Chromium with software rendering, with two tabs joined by the page's two-tab test path and the real bridge driven over
plain HTTP:

| Part | Seen to work | Not checked |
|---|---|---|
| Phases 1 and 2 | Pairing, a ball falling and resting at the same place on both pages, the live swap to `rapier`, drag and throw, a typed request, captions, a grab in emulated VR, reloads of either side, a live update with objects in flight. The bridge also with a real MCP SDK client and a fake page | |
| Assets | Upload of a generated GLB, PNG and WAV; transfer to the other page, with exactly the files' bytes crossing and nothing before an entity needed them; model and texture in screenshots; the cache reused after a reload; a live update in mid-transfer; GPU memory back to its start after a clear | Models from real authoring tools; JPEG, WebP, MP3 and OGG in a browser; transparent textures; what a sound is like to hear |
| Started by the helper | With a stand-in for the helper, written in Node, that starts the real bridge from a real link: paired without a link, an op, reload, live update, the helper restarting for an update, a crashed bridge, a second tab, off; nothing linked, an old helper, a wrong `--origin`, Node missing; no contact for a player who never used the helper | Historical (retired in 2026-12-29 along with the Node bridge and helper launcher). Originally run on one Windows 11 PC with Windows PowerShell 5.1 (`tools/desktop-agent/TESTING-bridge.md`, removed): start in 0.8 s, quoting, every way of stopping, a hand-started bridge left alone, damaged links refused |
| Rule sets | A label changed by a table on both pages 54 to 152 ms after the `enter`, at frames of about 100 ms; a script's motion on both pages; an endless loop stopped after about 2.5 s, and a healthy script not stopped by a page that stands still or by a backlog of events (2026-12-31); the Stop button; a live update. The sandbox as in §8 | Browsers other than Chromium |
| Speech | With a stand-in for the transcriber: every hold arrived as a spoken request; an analyser on the friend's page read exactly 0 during each hold and normal levels before and after, for the button, the V key and the emulated VR button; muted; the 30 s limit; no recording left over | A real speech model; real controllers; tracked hands; touch; a `--stt-url` other than a local stub |
| Screenshots | A model, a texture and a label, in all three views, in flat mode and emulated VR | Shared screens and videos in a picture, except in a unit test; what a picture costs on a real GPU |
| All together | All eight examples in sequence; a rule and a script playing an uploaded sound and spawning a model on both pages; `setPose` moving a model; screenshots with a model, a texture, a label and a script's mover in them, also during a hold and a transfer; a spoken request that names the model pointed at, while a world sound plays on; live updates with a transfer in flight; reloads from the cache; a clear; emulated VR; a friend who reloads hearing a loop that was started by hand | The player with the agent reloading as host, which the two-tab transport cannot do |

None of it was checked on a headset, in real WebXR, between two machines, or with an AI agent. An emulator and software
rendering say nothing about comfort or frame rate.

## 14. Open questions

- **Frame.** The bridge must be on the computer whose browser shows the page. With the headset's own
  Chromium drawing the lobby, it would have to run on the Frame or be reached over the tailnet. Not
  investigated.
- **Cost on the headset.** Neither the engines, a few hundred meshes, large models nor a screenshot have been measured on
  a Frame. The
  only times that exist are from a build machine ([WORLD-PHYSICS.md](WORLD-PHYSICS.md#cost)).
- **Builds from before the world.** A session that was connected by an older build keeps running after a
  live update, but has no world channels until it reconnects, and the page does not say so. The same holds for
  `world-assets` in a session that was connected before assets existed.
- **Three or more peers.** Ownership, `nid` ranges and the tie-break assume two. All need a rethink.
- **Open `/mcp`.** Any local program can use it. A token would have to go into each MCP client's
  configuration.
- **Two agents, two sets.** Nothing stops both agents from loading rules for the same game, which then count twice.
  The friend's sets are listed by name, and it is left to the agents to notice.
- **Whose turn it is to run the rules.** A game ends when the player whose page runs it leaves. Handing a set over to
  the other side would mean sending code.
- **Saving a game** (phase 6): what a bundle holds, and where it is kept.
